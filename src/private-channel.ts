import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomicFile } from './config/atomic-file';
import { paths } from './config/paths';
import type { ProjectBindingStore } from './project/types';
import { assertPrivateGroup, PrivateInbox, requireTestRoot } from './private-test';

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
    if (typeof chat==='string' && this.inbox.message(owner,'p2p',chat)) this.dm=chat;
  }
  private remember(chatId:string,id?:string){
    if (!id) return;
    if(this.messages.size>=8192) this.messages.delete(this.messages.keys().next().value!);
    this.messages.set(id,chatId);
  }
  async check(chatId:string) {
    if (!chatId) throw new Error('缺少会话');
    if (this.inbox.card(this.owner,chatId)) return;
    const project=this.bindings?.findProjectByChat(chatId);
    if (!project || project.projectKey!=='local::'+requireTestRoot(project.cwd)) throw new Error('未绑定群聊');
    await assertPrivateGroup(this.io,chatId,this.owner);
    if(project.homeMessageId) this.remember(chatId,project.homeMessageId);
  }
  async message(msg:NormalizedMessage) {
    if (msg.senderId!==this.owner || !msg.chatId) return false;
    if(msg.chatType==='p2p') {
      if(!this.inbox.message(msg.senderId,msg.chatType,msg.chatId)) return false;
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
    try { await this.check(chat); } catch { return false }
    this.remember(chat,id);
    return true;
  }
  direct(chat:string){return this.inbox.card(this.owner,chat)}
}
