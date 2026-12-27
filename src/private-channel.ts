import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomicFile } from './config/atomic-file';
import { paths } from './config/paths';
import type { Project, ProjectBindingStore, TopicBinding } from './project/types';
import { liveAccess } from './project/access';
import { RemoteEndpoint } from './agent/codex/remote-endpoint';
import { assertPrivateGroup, PrivateInbox, requireTestRoot } from './private-test';

// Constructing an endpoint checks the live desktop registry against the pinned
// host/directory pairs. It does not start SSH or open a Codex session.
export function matchesPrivateProject(project: Project | undefined, chatId: string): project is Project {
  if (!project || !chatId || project.chatId !== chatId) return false;
  try {
    const access = liveAccess();
    if (access?.autoAuthorize) {
      if (!project.registryToken) return false;
      const entry = access.require(project.cwd, project.registryToken);
      return entry.cwd === project.cwd && entry.host === (project.hostId ?? 'local') &&
        project.projectKey === entry.host + '::' + entry.root;
    }
    if (project.cwd.startsWith('ssh://')) {
      const endpoint = new RemoteEndpoint(project.cwd);
      return project.hostId === endpoint.host && project.projectKey === endpoint.host + '::' + endpoint.root;
    }
    return (!project.hostId || project.hostId === 'local') &&
      project.projectKey === 'local::' + requireTestRoot(project.cwd);
  } catch {
    return false;
  }
}


type GroupMessage = Pick<NormalizedMessage,'messageId'|'chatId'|'threadId'|'rootId'|'replyToMessageId'>;

// In Feishu a thread-enabled chat is still a "group". Incoming IM events
// usually have an omt_ id. Card callbacks only identify their carrier message.
// Treat the root message id as an alias, never as a different conversation.
export async function resolveProjectThread(
  channel: LarkChannel, project: Project, bindings: ProjectBindingStore, msg: GroupMessage,
) {
  let {threadId, rootId} = msg;
  if (!threadId && msg.messageId) {
    try {
      const result = await channel.rawClient.im.v1.message.get({path:{message_id:msg.messageId}});
      const item = result.data?.items?.[0];
      if (item && !result.code) {
        if ((item.chat_id && item.chat_id !== msg.chatId) ||
            (item.message_id && item.message_id !== msg.messageId) ||
            (rootId && item.root_id && item.root_id !== rootId)) return;
        threadId = item.thread_id || undefined;
        rootId ||= item.root_id || undefined;
      }
    } catch {
      // Network errors may leave only a trusted root_id from the IM event.
    }
  }
  if (!rootId && !threadId && msg.replyToMessageId) return;
  if (!threadId && rootId) {
    const existing = bindings.topicsForProject(project.projectKey).find(t =>
      t.chatId === msg.chatId && t.rootMessageId === rootId);
    threadId = existing?.topicId;
    if (!threadId && rootId !== msg.messageId) {
      try {
        const result = await channel.rawClient.im.v1.message.get({path:{message_id:rootId}});
        const item = result.data?.items?.[0];
        if (item && !result.code) {
          if ((item.chat_id && item.chat_id !== msg.chatId) ||
              (item.message_id && item.message_id !== rootId)) return;
          threadId = item.thread_id || undefined;
        }
      } catch { /* retain verified root alias */ }
    }
  }
  threadId ||= rootId || msg.messageId;
  if (!threadId) return;
  return {threadId,rootId};
}

// Feishu offers “reply to topic” on every bot card, including menus and
// confirmations. Only a new work topic can start a session this way. Bound
// topics have already been resolved separately and never enter this path.
export async function canStartTopic(channel:LarkChannel, msg:GroupMessage) {
  const root = msg.rootId;
  if (!root || root === msg.messageId) return !msg.replyToMessageId || root === msg.messageId;
  try {
    const result = await channel.rawClient.im.v1.message.get({
      path:{message_id:root},params:{card_msg_content_type:'raw_card_content'},
    });
    const item=result.data?.items?.[0];
    if (result.code!==0 || item?.chat_id!==msg.chatId || item.message_id!==root ||
        (item.thread_id && item.thread_id!==msg.threadId)) return false;
    const body=item.body?.content;
    return item.sender?.sender_type==='app' && item.msg_type==='interactive' &&
      !!body && !/history\.nav|Codex 对话历史/.test(body) && body.includes('当前位置：Codex 工作话题') && body.includes('新会话 · ');
  } catch { return false; }
}

// Both aliases must agree. Check the reverse association as well so stale
// session data cannot silently cross a project, topic or owner boundary.
export function projectTopic(
  bindings: ProjectBindingStore, project: Project,
  msg: Pick<NormalizedMessage,'chatId'|'threadId'|'rootId'|'senderId'>,
): TopicBinding | undefined {
  const {chatId, threadId, rootId, senderId} = msg;
  const direct = threadId ? bindings.findTopic(chatId, threadId) : undefined;
  const legacy = rootId ? bindings.findTopic(chatId, rootId) : undefined;
  const alias = rootId && bindings.topicsForProject(project.projectKey).find(t =>
    t.chatId === chatId && t.rootMessageId === rootId);
  const binding = direct ?? legacy;
  if ((direct && legacy && direct.topicId !== legacy.topicId) || (alias && alias.topicId !== binding?.topicId))
    throw new Error('飞书话题标识冲突，已阻止跨话题操作。');
  if (!binding) return;
  const reverse = bindings.findTopicByThread(binding.codexThreadId,project.projectKey);
  if (binding.chatId !== chatId || binding.projectKey !== project.projectKey ||
      binding.createdBy !== senderId || !binding.codexThreadId ||
      (binding.topicId !== threadId && binding.topicId !== rootId) ||
      (binding.rootMessageId && rootId && binding.rootMessageId !== rootId) ||
      reverse?.chatId !== chatId || reverse.topicId !== binding.topicId)
    throw new Error('私人项目话题与会话不匹配。');
  return binding;
}

type Check = (chatId:string)=>Promise<void>;
const checks = new WeakMap<LarkChannel,Check>();
export async function checkRecipient(channel:LarkChannel,chatId:string) {
  await checks.get(channel)?.(chatId);
}
export class PrivateChannel {
  private inbox: PrivateInbox;
  private readonly messages = new Map<string,string>();
  private readonly dmFile = join(paths.appDir,'owner-dm.json');
  private dm?:string;
  readonly channel: LarkChannel;
  constructor(private io:LarkChannel,private owner:string,private bindings?:ProjectBindingStore) {
    this.inbox = new PrivateInbox(owner);
    // Keep Feishu's native client intact. Enforce the same recipient policy on
    // delayed sync, progress updates and failure replies as on the first reply.
    const send:LarkChannel['send'] = async (chat,content,opts) => {
      await this.check(chat);
      const sent=await io.send(chat,content,opts);
      this.remember(chat,sent.messageId);
      return sent;
    };
    const edit:LarkChannel['updateCard'] = async (msgId,card) => {
      const chatId=this.messages.get(msgId);
      if(!chatId) throw new Error('卡片来源未验证');
      await this.check(chatId);
      // SDK updateCard drops the response body, including nonzero Feishu codes.
      // Check it here so callers can fall back to a new card when editing fails.
      const result=await io.rawClient.im.v1.message.patch({
        path:{message_id:msgId}, data:{content:JSON.stringify(card)},
      });
      if (result?.code !== 0) throw new Error('飞书卡片更新失败 (' + (result?.code ?? 'unknown') + ')');
    };
    this.channel=new Proxy(io,{ get(target,key) {
      if(key==='send') return send;
      if(key==='updateCard') return edit;
      const val=Reflect.get(target,key,target);
      return typeof val==='function' ? val.bind(target) : val;
    }});
    checks.set(this.channel,chat=>this.check(chat));
  }
  async restore() {
    const saved=await readFile(this.dmFile,'utf8').catch(()=>null);
    if (!saved) return;
    const {owner,chat}=JSON.parse(saved);
    if (typeof chat==='string' && !this.bindings?.findProjectByChat(chat) &&
        this.inbox.message(owner,'p2p',chat)) this.dm=chat;
  }
  private remember(chatId:string,id?:string){
    if (!id) return;
    const known=this.messages.get(id);
    if (known && known!==chatId) throw new Error('卡片会话不匹配');
    if(this.messages.size>=8192) this.messages.delete(this.messages.keys().next().value!);
    this.messages.set(id,chatId);
  }
  async check(chatId:string) {
    if (!chatId) throw new Error('缺少会话');
    const project=this.bindings?.findProjectByChat(chatId);
    if (this.inbox.card(this.owner,chatId)) {
      if (project) throw new Error('私聊与群聊身份冲突');
      return;
    }
    if (!project) throw new Error('未绑定群聊');
    const { projectKey, cwd, registryToken } = project;
    await assertPrivateGroup(this.io,chatId,this.owner);
    const current=this.bindings?.findProjectByChat(chatId);
    if (!matchesPrivateProject(current,chatId) || current.projectKey!==projectKey || current.cwd!==cwd ||
        current.registryToken !== registryToken)
      throw new Error('群聊绑定或项目授权已失效');
    if(current.homeMessageId) this.remember(chatId,current.homeMessageId);
  }
  async message(msg:NormalizedMessage) {
    if (msg.senderId!==this.owner || !msg.chatId) return false;
    if(msg.chatType==='p2p') {
      if(this.bindings?.findProjectByChat(msg.chatId) || !this.inbox.message(msg.senderId,msg.chatType,msg.chatId)) return false;
      if(this.dm!==msg.chatId) {
        this.dm=msg.chatId;
        await writeAtomicFile(this.dmFile,JSON.stringify({owner:this.owner,chat:this.dm}));
      }
      return true;
    }
    if(msg.chatType!=='group' || !this.bindings?.findProjectByChat(msg.chatId)) return false;
    try { await this.check(msg.chatId); return true; } catch {return false}
  }
  async card(operator:string|undefined,chat:string,id:string) {
    if(operator!==this.owner || !id || !chat) return false;
    try {
      await this.check(chat);
      this.remember(chat,id);
    } catch { return false }
    return true;
  }
  direct(chat:string){return this.inbox.card(this.owner,chat)}
}
