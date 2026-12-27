import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { AgentEvent, AgentUiResponse } from '../types';
import { dialogue } from './history';
import { quoted } from './private-approval';

// Only these fixed messages can cross the mobile error boundary.
export const desktopMessages = {
  conflict: '原会话正被占用。请在本人私聊或手机网页中单独发送一条纯文字，未发送本次消息。',
  model: 'Mac 原会话使用自己的模型。请切回「跟随 Codex」再发送，本次消息未发出。',
  busy: 'Mac 原会话还有任务或排队消息，请等处理完再发。本次消息未发出。',
  unavailable: '无法核对 Mac 原会话或消息队列，本次消息未发出。',
  long: '消息太长，无法在确认卡中完整显示。请分段发送，本次消息未发出。',
  declined: '已取消，本次消息未发送到 Mac。',
  expired: '确认已超时，本次消息未发送到 Mac。',
  withdrawn: 'Mac 未及时接收，已撤回这条排队消息。请在 Mac 打开原会话后再试。',
  unknown: '无法确认 Mac 上的执行状态，请先查看原会话，避免重复发送。',
  failed: 'Mac 已收到消息，但执行失败。请在 Mac 原会话中查看原因。',
  interrupted: 'Mac 上的这一轮已中断，消息未重发。',
  noAnswer: 'Mac 已完成这一轮，没有可显示的文字回复。请查看原会话。',
  stop: '这一轮由 Mac 执行，请在 Mac 原会话中停止。',
} as const;
const notices = new Set<string>(Object.values(desktopMessages));
export function desktopNotice(message?: string): string | undefined {
  return message && notices.has(message) ? message : undefined;
}

type Method = 'thread/queue/list' | 'thread/queue/add' | 'thread/queue/delete' | 'thread/turns/list';
type Rpc = <T>(method: Method, params: Record<string, unknown>) => Promise<T>;
type Item = { type: string; clientId?: string; phase?: string | null; content?: { type: string; text?: string }[] };
type Turn = { id: string; status: string; completedAt?: number | null; durationMs?: number | null; items?: Item[] };
type Submission = { id: string; clientUserMessageId: string };
const confirmationMs = 120_000;
const pickupMs = 30_000;

function running(turn: Turn) {
  // A different app-server reads an unfinished rollout as "interrupted"
  // until the writer persists its actual completion/interrupt timestamp.
  return turn.status === 'inProgress' ||
    (turn.status === 'interrupted' && turn.completedAt == null && turn.durationMs == null);
}

function failure(message: string): never { throw new Error(message); }

export class DesktopHandoff {
  private readonly abort = new AbortController();
  private pending?: {id: string; settle(accepted: boolean): void};
  private sent = false;
  get submitted() { return this.sent; }

  constructor(
    private readonly prompt: string,
    private readonly emit: (event: AgentEvent) => void,
    private readonly verify: () => void,
  ) {}

  respond(id: string, response: AgentUiResponse): boolean {
    if (!this.pending || id !== this.pending.id) return false;
    if ('cancelled' in response) this.pending.settle(false);
    else if ('decision' in response && (response.decision === 'accept' || response.decision === 'decline'))
      this.pending.settle(response.decision === 'accept');
    else return false;
    return true;
  }

  close() {
    this.abort.abort();
    this.pending?.settle(false);
  }

  private async confirm(cwd: string, name?: string) {
    const id = randomUUID();
    const message = ['项目  ' + quoted(cwd), ...(name ? ['会话  ' + quoted(name)] : []),
      '消息  ' + quoted(this.prompt)].join('\n\n');
    if (message.length > 2600) failure(desktopMessages.long);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        this.emit({type:'ui_cancel', targetId:id});
        reject(new Error(desktopMessages.expired));
      }, confirmationMs);
      this.pending = {id, settle: accepted => {
        this.pending = undefined;
        clearTimeout(timer);
        if (accepted) resolve();
        else reject(new Error(desktopMessages.declined));
      }};
      this.emit({type:'ui_request', request:{
        id, method:'approval', title:'原会话已在 Mac 上打开', approvalScope:'desktop',
        message, decisions:['accept','decline'], timeout:confirmationMs,
      }});
    });
  }

  // No turn/start, queue/start, resume retry, or re-submission on uncertain delivery.
  // The only mutation after add can be withdrawing this exact still-pending submission.
  async run(threadId: string, cwd: string, existing: () => Promise<string | undefined>, rpc: Rpc) {
    const {signal} = this.abort;
    const clientId = randomUUID();
    let pendingId: string | undefined;
    let matchedId: string | undefined;
    const status = (text: string) => this.emit({type:'ui_status',status:{key:'Mac 接续',text}});
    const check = () => {
      signal.throwIfAborted();
      this.verify();
    };
    const turns = async (itemsView: 'notLoaded' | 'full', limit: number) => {
      const {data} = await rpc<{data: Turn[]}>('thread/turns/list', {
        threadId, limit, itemsView, sortDirection:'desc', deferImages:true,
      });
      if (!Array.isArray(data) || data.length > limit) throw Error();
      return data;
    };
    const checkIdle = async () => {
      check();
      const name = await existing();
      const [last] = await turns('notLoaded', 1);
      const queue = await rpc<{data: Submission[]; nextCursor?: string}>('thread/queue/list', {threadId, limit:1});
      check();
      if (!Array.isArray(queue.data) || !last || !['completed','failed','interrupted','inProgress'].includes(last.status))
        failure(desktopMessages.unavailable);
      if (running(last) || queue.data.length || queue.nextCursor) failure(desktopMessages.busy);
      return name;
    };
    const withdraw = async () => {
      const queuedSubmissionId = pendingId;
      pendingId = undefined;
      if (!queuedSubmissionId) return false;
      const result = await rpc<{deleted:boolean}>('thread/queue/delete', {threadId,queuedSubmissionId});
      return result.deleted === true;
    };
    try {
      const name = await checkIdle();
      check();
      await this.confirm(cwd, name);
      if (await checkIdle() !== name) failure(desktopMessages.unavailable);
      check();
      this.sent = true;
      status('正在交给 Mac 原会话，审批和停止请在 Mac 上操作');
      const {queuedSubmission} = await rpc<{queuedSubmission: Submission}>('thread/queue/add', {
        threadId, clientUserMessageId:clientId, input:[{type:'text',text:this.prompt,text_elements:[]}],
      });
      if (queuedSubmission?.clientUserMessageId !== clientId || !queuedSubmission.id) failure(desktopMessages.unknown);
      pendingId = queuedSubmission.id;
      const start = Date.now();
      while (Date.now() - start < 30 * 60_000) {
        check();
        await wait(matchedId ? 2000 : 1000, undefined, {signal});
        check();
        if (pendingId) {
          const {data} = await rpc<{data: Submission[]}>('thread/queue/list', {threadId,limit:10});
          if (data.some(row => row.id === pendingId && row.clientUserMessageId === clientId)) {
            if (Date.now() - start < pickupMs) continue;
            if (await withdraw()) failure(desktopMessages.withdrawn);
          }
          pendingId = undefined;
        }
        // Bind by a fresh message ID and then also by turn ID. Identical earlier
        // prompts and unrelated desktop replies must never count as a match.
        // Avoid repeatedly loading tool outputs or earlier conversations
        // while the desktop is working on a known turn.
        if (matchedId) {
          const current = (await turns('notLoaded', 3)).find(t => t.id === matchedId);
          if (current && running(current)) continue;
        }
        const recent = await turns('full', 3);
        const found = recent.find(turn => !!turn.id && (!matchedId || turn.id === matchedId) &&
          turn.items?.some(i => i.type === 'userMessage' && i.clientId === clientId &&
            i.content?.some(c => c.type === 'text' && c.text === this.prompt)));
        check();
        if (!found) {
          if (matchedId || Date.now() - start > pickupMs + 5000) failure(desktopMessages.unknown);
          continue;
        }
        if (!matchedId) {
          matchedId = found.id;
          this.emit({type:'ui_status',status:{key:'Mac 轮次',text:matchedId}});
          status('Mac 正在处理，审批和停止请在 Mac 上操作');
        }
        if (running(found)) continue;
        await existing();
        check();
        if (found.status === 'interrupted') failure(desktopMessages.interrupted);
        if (found.status === 'failed') failure(desktopMessages.failed);
        if (found.status !== 'completed') failure(desktopMessages.unknown);
        const items = found.items!.filter(i => i.type === 'agentMessage' && (i.phase == null || i.phase === 'final_answer'));
        const reply = dialogue({...found,items}).messages.map(m => m.text).join('\n\n');
        if (!reply) failure(desktopMessages.noAnswer);
        this.emit({type:'text',delta:reply});
        this.emit({type:'done',sessionId:threadId});
        return;
      }
      failure(desktopMessages.unknown);
    } catch (error) {
      if (pendingId && await withdraw().catch(() => false)) failure(desktopMessages.withdrawn);
      const notice = error instanceof Error && desktopNotice(error.message);
      failure(notice || (this.submitted ? desktopMessages.unknown : desktopMessages.unavailable));
    }
  }
}
