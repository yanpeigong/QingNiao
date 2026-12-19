import { randomBytes, createHash } from 'node:crypto';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import type { AgentAdapter } from '../agent/types';
import { historyCard, historyPartCount } from '../card/history';
import { checkRecipient, projectTopic } from '../private-channel';
import { requireOwner } from '../private-test';
import { projectDisplayName } from '../project/display';
import { hostForRoute, keyForRoute, routeToken } from '../project/routes';
import type { HistoryPage, Project, TopicBinding } from '../project/types';
import type { CommandContext } from '../commands';
import { log } from '../core/logger';

type Position = { turn: number; part: number };
type View = {
  scope: string; chat: string; owner: string; dm: boolean; project: Project; title: string;
  agent: AgentAdapter; session: string; topic?: TopicBinding; preview: boolean; historyOnly: boolean; archived: boolean;
  valid: () => boolean; live: boolean; revision: string; id?: string;
  page?: HistoryPage; index: number; cursors: (string | undefined)[]; expanded?: Position;
  timer?: NodeJS.Timeout; busy: boolean; delayedUntil: number; failures: number;
  fingerprint?: string; waiting?: boolean; writing?: Promise<void>;
  previewScope?: string; nextCheck?: number; inline?: boolean;
};

export interface HistoryTarget {
  project: Project;
  session: string;
  title: string;
  preview?: boolean;
  historyOnly?: boolean;
  archived?: boolean;
  topic?: TopicBinding;
}

const views = new WeakMap<LarkChannel, HistoryDesk>();
export function historyFor(channel: LarkChannel) {
  let desk = views.get(channel);
  if (!desk) views.set(channel, desk = new HistoryDesk(channel));
  return desk;
}

function digest(page: HistoryPage) {
  return createHash('sha256').update(JSON.stringify([page.status, page.turns, !!page.nextCursor])).digest('hex');
}
const rev = () => randomBytes(10).toString('hex');
const POLL = 5_000;

// Keep only the currently displayed page in memory. Neither transcript nor
// cursors are sent as callback data. A message is useful only in its original
// verified chat, project and (for bound sessions) actual Feishu topic.
export class HistoryDesk {
  private readonly screens = new Map<string, View>();
  private closed = false;
  constructor(private channel: LarkChannel) { }

  private current(v: View) {
    try { return !this.closed && this.screens.get(v.scope) === v && v.valid(); }
    catch { return false; }
  }

  private dispose(v: View) {
    if (this.screens.get(v.scope) === v) this.screens.delete(v.scope);
    clearTimeout(v.timer);
    v.live = false;
    v.page = undefined;
    void v.agent.closeHistory?.().catch(() => { });
  }

  hasCard(chat: string, id: string) {
    return [...this.screens.values()].some(v => v.dm && v.chat === chat && v.id === id && !!v.revision && this.current(v));
  }

  // Returning from the history reader reuses the same DM card. Invalidate
  // the reader first, then let any already-issued patch finish before the
  // picker renders. Never redirect the DM to an old card's project.
  async releaseCard(chat: string, id: string) {
    const v = [...this.screens.values()].find(it => it.dm && it.chat === chat && it.id === id);
    if (!v) return;
    this.dispose(v);
    await v.writing?.catch(() => {});
  }

  clear(scope: string) {
    for (const key of [scope, scope + '#preview']) {
      const v = this.screens.get(key);
      if (v) this.dispose(v);
    }
  }

  close() {
    this.closed = true;
    for (const v of this.screens.values()) this.dispose(v);
  }

  async pause(scope: string, rootId?: string) {
    const targets = [...this.screens.values()].filter(v => v.live && (v.scope === scope ||
      (v.preview && (v.previewScope === scope || v.chat === scope ||
        (!!rootId && v.id === rootId && scope.startsWith(v.chat + ':'))))));
    for (const v of targets) await this.pauseView(v);
    return !!targets.length;
  }

  private async pauseView(v: View) {
    v.live = false;
    clearTimeout(v.timer);
    await v.agent.closeHistory?.().catch(() => { });
    if (this.current(v) && v.page) await this.draw(v, '自动同步已暂停。').catch(() => { });
  }

  private async read(v: View, cursor?: string, background = false) {
    if (!this.current(v)) throw Error('会话已变更');
    // Idle polls do not publish to Feishu. Limit chat.get traffic while
    // idle. PrivateChannel still rechecks membership on every send/patch.
    if (!background || !v.nextCheck || Date.now() >= v.nextCheck) {
      await checkRecipient(this.channel, v.chat);
      v.nextCheck = Date.now() + 60_000;
    }
    if (!this.current(v)) throw Error('话题已变更');
    const page = await v.agent.readHistory!(v.project.cwd, v.session, cursor, v.archived);
    if (!this.current(v) || page.cwd !== v.project.cwd || page.threadId !== v.session ||
      (page.status === 'archived') !== v.archived) {
      this.dispose(v);
      throw Error('会话不匹配');
    }
    return page;
  }

  private async draw(v: View, notice?: string) {
    // Serialize patches so a slow background update cannot overwrite a tap.
    const previous = v.writing;
    const write = (async () => {
      if (previous) await previous.catch(() => { });
      await this.render(v, notice);
    })();
    v.writing = write;
    try { await write; } finally { if (v.writing === write) v.writing = undefined; }
  }

  private async render(v: View, notice?: string) {
    if (!v.page || !this.current(v)) return;
    const wait = v.delayedUntil - Date.now();
    if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait));
    if (!this.current(v) || !v.page) return;
    const revision = rev();
    const card = historyCard({
      page: v.page, project: projectDisplayName(v.project), title: v.title,
      pageIndex: v.index, expanded: v.expanded, live: v.live, revision, preview: v.preview, historyOnly: v.historyOnly, direct: v.dm, inline: v.inline,
      notice: notice ?? (v.waiting ? '有新对话，点「回到最新」查看。' : undefined),
    });
    if (v.id) await this.channel.updateCard(v.id, card);
    else {
      const opts = v.topic ? { replyTo: v.topic.rootMessageId!, replyInThread: true } : undefined;
      const msg = await this.channel.send(v.chat, { card }, opts);
      if (!msg.messageId) throw Error('飞书未返回消息编号');
      v.id = msg.messageId;
    }
    v.revision = revision;
  }

  private schedule(v: View) {
    clearTimeout(v.timer);
    if (!this.current(v)) return this.dispose(v);
    if (!v.live || v.busy) return;
    const delay = Math.min(60_000, POLL * 2 ** Math.min(4, v.failures));
    v.timer = setTimeout(() => void this.poll(v), delay).unref();
  }

  private async poll(v: View) {
    if (!this.current(v)) return this.dispose(v);
    if (v.busy || !v.live) return;
    const revision = v.revision;
    try {
      const page = await this.read(v, undefined, true);
      if (!v.live || v.busy || !this.current(v) || revision !== v.revision) return;
      const next = digest(page);
      const recovered = v.failures > 0;
      if (next !== v.fingerprint || recovered) {
        const before = { page: v.page, cursors: v.cursors, waiting: v.waiting };
        try {
          if (v.expanded || v.index) {
            // Do not move the reader's place underneath a tap.
            if (!v.waiting || recovered) {
              v.waiting = true;
              await this.draw(v);
            }
          } else {
            v.page = page;
            v.cursors = [undefined];
            await this.draw(v);
            log.info('history', 'updated', { remote: v.project.cwd.startsWith('ssh://'), turns: page.turns.length });
          }
          v.fingerprint = next;
        } catch (err) {
          // If a patch fails the old revision still points at the old turns.
          if (this.current(v) && v.revision === revision) Object.assign(v, before);
          throw err;
        }
      }
      v.failures = 0;
    } catch {
      if (!this.current(v)) return this.dispose(v);
      if (!v.live || v.busy || revision !== v.revision) return;
      v.nextCheck = undefined;
      v.failures++;
      log.warn('history', 'poll-failed', { attempt: v.failures });
      // Never republish cached history when access could not be confirmed.
    } finally { this.schedule(v); }
  }

  async open(ctx: CommandContext, target: HistoryTarget) {
    const { project, session, topic } = target;
    const { agent, workspaces, sessions, projectBindings: bindings } = ctx;
    if (!agent.readHistory || this.closed || ctx.channel !== this.channel) return false;
    const cfg = ctx.controls.cfg;
    const owner = requireOwner(cfg);
    const chat = ctx.msg.chatId;
    const dm = ctx.chatMode === 'p2p';
    const preview = !!target.preview || !!target.archived || !!target.historyOnly;
    if (!chat || !session || ctx.msg.senderId !== owner || ctx.msg.chatType !== (dm ? 'p2p' : 'group') || (dm && (topic || ctx.scope !== chat || ctx.msg.threadId)) ||
      (!dm && !preview && !topic?.rootMessageId) || (topic && preview)) return false;
    const key = project.projectKey;
    const token = routeToken(project.cwd);
    const scope = preview ? chat + '#preview' : topic ? chat + ':' + topic.topicId : chat;
    const valid = () => {
      if (requireOwner(cfg) !== owner || keyForRoute(project.cwd) !== key || routeToken(project.cwd) !== token) return false;
      const bound = bindings?.findProjectByChat(chat);
      if (dm) return !bound && workspaces.cwdFor(chat) === project.cwd &&
        (workspaces.selectedHost(chat) ?? 'local') === hostForRoute(project.cwd) &&
        (preview || sessions.resumeFor(chat, project.cwd) === session);
      if (!bindings || !bound || bound.chatId !== chat || bound.cwd !== project.cwd || bound.projectKey !== key) return false;
      if (preview) return true;
      if (!topic || topic.createdBy !== owner || topic.chatId !== chat || topic.projectKey !== key) return false;
      const confirmed = projectTopic(bindings, bound, {
        chatId: chat, threadId: topic.topicId, rootId: topic.rootMessageId, senderId: owner,
      });
      return confirmed?.codexThreadId === session && confirmed.rootMessageId === topic.rootMessageId;
    };
    if (!valid()) return false;
    const old = this.screens.get(scope);
    if (old) this.dispose(old);
    // A pinned chooser can be hundreds of messages above the input field.
    // Replace that card, so opening a thread never requires scrolling down.
    const inline = dm && ctx.panelSource && ctx.fromCardAction && !!ctx.msg.messageId;
    const v: View = {
      scope, chat, owner, dm, project, title: target.title, agent, session, topic, preview, historyOnly: !!target.historyOnly,
      valid, live: !preview, archived: !!target.archived, revision: '', index: 0, cursors: [undefined],
      inline, id: inline ? ctx.msg.messageId : undefined,
      busy: true, delayedUntil: inline ? ctx.editAfter ?? 0 : 0, failures: 0
    };
    this.screens.set(scope, v);
    try {
      v.page = await this.read(v);
      v.fingerprint = digest(v.page);
      const notice = v.archived ? undefined : v.historyOnly ? '仅供阅读，此服务器暂不支持发送任务。' :
        preview ? '仅预览，未切换会话。' : dm ? '已连接，直接在下方发消息即可。' : '在本话题内回复即可继续。';
      try {
        await this.draw(v, notice);
      } catch (err) {
        if (!inline || !this.current(v)) throw err;
        // Feishu may reject edits to old cards. Fall back to the same
        // verified owner DM and bind future refreshes to the new receipt.
        v.inline = false;
        v.id = undefined;
        await this.draw(v, notice);
      }
      if (!this.current(v) || !v.page) return true;
      if (!preview) {
        const prior = this.screens.get(chat + '#preview');
        if (prior?.session === session) this.dispose(prior);
      }
      log.info('history', 'opened', { remote: project.cwd.startsWith('ssh://'), preview, turns: v.page.turns.length, more: !!v.page.nextCursor });
      return true;
    } catch (err) {
      const stale = this.closed || this.screens.get(scope) !== v;
      const stage = v.page ? 'card' : 'read';
      this.dispose(v);
      if (!stale) {
        const code = (err as { response?: { data?: { code?: number } } })?.response?.data?.code;
        log.warn('history', 'open-failed', { remote: project.cwd.startsWith('ssh://'), stage, code: typeof code === 'number' ? code : undefined });
      }
      return stale;
    } finally {
      v.busy = false;
      this.schedule(v);
    }
  }

  // The session id returned by resume is rechecked by the normal, explicit
  // session.open command. All other controls are strictly read-only.
  async navigate(ctx: CommandContext, project: Project, args: string): Promise<'done' | 'expired' | { resume: string }> {
    const matched = /^nav ([a-f0-9]{20}) (older|newer|latest|refresh|start|stop|back|resume|expand (\d+) (\d+))$/.exec(args);
    const v = [...this.screens.values()].find(it => it.id === ctx.msg.messageId);
    if (!ctx.fromCardAction || ctx.channel !== this.channel || !v?.page || !matched || !this.current(v) ||
      ctx.msg.senderId !== v.owner || ctx.msg.chatId !== v.chat || (ctx.chatMode === 'p2p') !== v.dm || ctx.msg.chatType !== (v.dm ? 'p2p' : 'group') ||
      v.project.projectKey !== project.projectKey || v.project.cwd !== project.cwd ||
      (v.topic && (ctx.msg.threadId !== v.topic.topicId || (ctx.msg.rootId && ctx.msg.rootId !== v.topic.rootMessageId)))) return 'expired';
    if (v.writing) await v.writing.catch(() => { });
    if (!this.current(v) || !v.page) return 'expired';
    if (v.busy) return 'done';
    const action = matched[2]!;
    if (v.revision !== matched[1]) return 'expired';
    if (v.preview && !v.dm) v.previewScope = ctx.scope;
    if (action === 'resume') {
      if (!v.preview || v.archived || v.historyOnly) return 'expired';
      return { resume: v.session };
    }
    v.busy = true;
    clearTimeout(v.timer);
    v.delayedUntil = ctx.editAfter ?? 0;
    const before = {
      index: v.index, cursors: v.cursors, page: v.page, expanded: v.expanded,
      waiting: v.waiting, live: v.live, fingerprint: v.fingerprint
    };
    try {
      if (action.startsWith('expand ')) {
        const turn = Number(matched[3]), part = Number(matched[4]);
        const item = v.page.turns[turn];
        if (!item || !Number.isSafeInteger(part) || part >= historyPartCount(item)) return 'expired';
        v.expanded = { turn, part };
      } else if (action === 'stop') {
        v.live = false;
        await v.agent.closeHistory?.().catch(() => { });
      } else if (action === 'back' && v.index > 0) v.expanded = undefined;
      else {
        let index = v.index;
        let cursor = v.cursors[index];
        if (action === 'older') {
          cursor = v.page.nextCursor;
          if (!cursor || v.cursors.slice(0, index + 1).includes(cursor)) return 'expired';
          index++;
        } else if (action === 'newer') {
          if (index === 0) return 'expired';
          cursor = v.cursors[--index];
        } else if (action === 'start') {
          if (v.archived) return 'expired';
          v.live = true;
        } else if (action === 'latest' || action === 'back') {
          index = 0;
          cursor = undefined;
        }
        const page = await this.read(v, cursor);
        v.index = index;
        v.cursors = [...v.cursors.slice(0, index), cursor];
        v.page = page;
        v.expanded = undefined;
        if (index === 0) {
          v.waiting = false;
          v.fingerprint = digest(page);
        }
      }
      await this.draw(v);
      log.info('history', 'navigation', { action: action.split(' ')[0], page: v.index });
    } catch {
      if (!this.current(v)) return 'expired';
      Object.assign(v, before);
      return 'expired';
    } finally {
      v.busy = false;
      this.schedule(v);
    }
    return 'done';
  }
}
