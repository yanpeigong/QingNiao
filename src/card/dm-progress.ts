import { randomBytes } from 'node:crypto';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import type { CommandContext } from '../commands';
import { isProjectAllowed, isUserAllowed } from '../config/schema';
import { checkRecipient } from '../private-channel';
import { requireOwner } from '../private-test';
import { hostForRoute, keyForRoute, refreshRemoteProjects, requireRoute } from '../project/routes';
import type { Project } from '../project/types';
import {
  DIFF_LIMIT, caption, limited, needsPlainText, replyCard, replyView, runningCard, terminalStatus, type ReplyView,
} from './dm-reply';
import { initialState, visibleReply, type RunState } from './run-state';

type Target = {
  chatId: string;
  owner: string;
  project: Project;
  session?: string;
  selectionVersion?: symbol;
  grant?: symbol;
};

type Options = Target & {
  channel: LarkChannel;
  taskId: string;
  title: string;
  modelLabel?: string;
};

type Reply = Target & {
  view: ReplyView;
  revision: string;
  page: number;
  diffPage?: number;
  busy?: boolean;
  expires: number;
  timer?: ReturnType<typeof setTimeout>;
};

const REFRESH_MS = 500;
const TTL = 30 * 60_000;
const MAX_REPLIES = 12;
const replies = new WeakMap<LarkChannel, Map<string, Reply>>();
const revision = () => randomBytes(10).toString('hex');

// A personal connection has one owner DM. Web runs and group topics never
// register here, so plain text can steer only the current Feishu turn.
export const dmTurns = new WeakMap<LarkChannel, {
  taskId: string;
  version?: symbol;
  grant?: symbol;
  progress?: DmProgress;
}>();

// Keep pages only on the bridge. The card carries a random revision and a
// verb, never a path, session ID, executable prompt or hidden diff.
function remember(channel: LarkChannel, messageId: string, reply: Reply) {
  const entries = replies.get(channel) ?? new Map<string, Reply>();
  replies.set(channel, entries);
  const drop = (id: string) => {
    clearTimeout(entries.get(id)?.timer);
    entries.delete(id);
  };
  if (entries.has(messageId)) drop(messageId);
  if (entries.size >= MAX_REPLIES) drop(entries.keys().next().value!);
  entries.set(messageId, reply);
  reply.timer = setTimeout(() => drop(messageId), TTL);
  reply.timer.unref();
}

function current(ctx: CommandContext, reply: Reply, rev: string): boolean {
  const { scope, msg, workspaces, sessions, controls: { cfg } } = ctx;
  const { project: { cwd, projectKey, hostId = 'local' }, owner, session, grant } = reply;
  return replies.get(ctx.channel)?.get(msg.messageId) === reply &&
    Date.now() < reply.expires && reply.revision === rev && !!ctx.fromCardAction &&
    ctx.chatMode === 'p2p' && msg.chatType === 'p2p' && !msg.threadId && scope === msg.chatId && scope === reply.chatId &&
    msg.senderId === owner && requireOwner(cfg) === owner &&
    isUserAllowed(cfg, owner) && isProjectAllowed(cfg, projectKey, owner) &&
    !ctx.projectBindings?.findProjectByChat(scope) && !workspaces.isBrowsing(scope) &&
    workspaces.selectionVersion(scope) === reply.selectionVersion && workspaces.cwdFor(scope) === cwd &&
    (workspaces.selectedHost(scope) ?? 'local') === hostId &&
    !!session && sessions.resumeFor(scope, cwd) === session &&
    (hostId === 'local' ? !grant : !!grant && workspaces.remoteGrant(scope, cwd) === grant) &&
    requireRoute(cwd) === cwd && keyForRoute(cwd) === projectKey && hostForRoute(cwd) === hostId;
}

type ReplyAction = 'sessions' | 'new' | 'more' | 'expired' | undefined;

export async function handleDmReply(ctx: CommandContext, arg: string): Promise<ReplyAction> {
  const messageId = ctx.msg.messageId;
  const reply = replies.get(ctx.channel)?.get(messageId);
  const match = /^([a-f0-9]{20}) (sessions|new|more|(?:diff|answer):(?:0|[1-9]\d{0,4}))$/.exec(arg);
  if (!match || !reply || reply.busy) return 'expired';
  const rev = match[1]!;
  const action = match[2]!;
  reply.busy = true;
  try {
    if (!current(ctx, reply, rev)) return 'expired';
    const wait = (ctx.editAfter ?? 0) - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    const { cwd, hostId = 'local', projectKey } = reply.project;
    if (!current(ctx, reply, rev) || (hostId !== 'local' && !refreshRemoteProjects())) return 'expired';
    const project = await ctx.projectCatalog?.get(projectKey);
    if (!project || project.pending || project.projectKey !== projectKey || project.cwd !== cwd ||
        (project.hostId ?? 'local') !== hostId || !current(ctx, reply, rev)) return 'expired';
    await checkRecipient(ctx.channel, ctx.scope);
    if (!current(ctx, reply, rev)) return 'expired';

    const viewingDiff = reply.diffPage !== undefined;
    if (action === 'sessions' || action === 'new' || action === 'more') {
      return viewingDiff ? 'expired' : action;
    }
    // Accept only a transition offered on this particular page.
    const diff = action.startsWith('diff:');
    const index = Number(action.split(':')[1]);
    const from = reply.diffPage ?? reply.page;
    if (diff === viewingDiff) {
      if (Math.abs(index - from) !== 1) return 'expired';
    } else if (index !== (diff ? 0 : reply.page)) return 'expired';
    const total = diff ? reply.view.diff.length : Math.max(1, reply.view.answer.length);
    if (index >= total) return 'expired';
    const page = diff ? reply.page : index;
    const diffPage = diff ? index : undefined;
    const token = revision();
    await ctx.channel.updateCard(messageId, replyCard(reply.view, token, page, diffPage));
    Object.assign(reply, { page, diffPage, revision: token });
  } catch {
    // An expired grant, missing card or failed patch never sends a new copy
    // of the answer or the diff to another message.
    return 'expired';
  } finally {
    reply.busy = false;
  }
}

/** One ordinary, non-rotating IM card per DM turn, including the final answer. */
export class DmProgress {
  private messageId?: string;
  private lastCard = '';
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: Promise<void>;
  private dirty = false;
  private finished = false;
  private state = initialState;
  private diff = '';
  private adjustments = 0;

  constructor(private readonly options: Options) {}

  owns(messageId: string) {
    return !!messageId && this.messageId === messageId;
  }

  acknowledge() {
    if (!this.messageId || this.finished || this.state.ui.statuses['Mac 接续']) return false;
    this.adjustments++;
    this.dirty = true;
    this.schedule();
    return true;
  }

  readonly onTurnDiff = (diff: string) => {
    if (!this.finished) this.diff = limited(diff, DIFF_LIMIT + 2);
  };

  private context(state: RunState) {
    const { project, title, session, modelLabel } = this.options;
    const text = caption(project, state.ui.title || title, state.sessionId ?? session,
      state.ui.statuses['Mac 接续'] ? 'Mac' : modelLabel);
    return this.adjustments ? text + ' · 已补充 ' + this.adjustments + ' 条' : text;
  }

  async start() {
    const { channel, chatId, taskId } = this.options;
    const card = runningCard(this.state, this.context(this.state), taskId);
    try {
      const sent = await channel.send(chatId, { card });
      this.messageId = sent.messageId;
      this.lastCard = JSON.stringify(card);
    } catch {
      // Keep consuming the run. Only the final answer needs a fallback IM.
    }
  }

  async update(state: RunState) {
    if (this.finished) return;
    this.state = state;
    this.dirty = state.terminal === 'running';
    this.schedule();
  }

  // Coalesce deltas even during a slow network write. Never queue a backlog
  // of stale frames that could overwrite the terminal card.
  private schedule() {
    if (this.finished || !this.messageId || !this.dirty || this.timer || this.writing) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.finished || !this.dirty) return;
      this.dirty = false;
      this.writing = this.patch().finally(() => {
        this.writing = undefined;
        this.schedule();
      });
    }, REFRESH_MS);
  }

  private async patch() {
    const { channel, taskId } = this.options;
    try {
      const card = runningCard(this.state, this.context(this.state), taskId);
      const rendered = JSON.stringify(card);
      if (rendered === this.lastCard) return;
      await channel.updateCard(this.messageId!, card);
      this.lastCard = rendered;
    } catch {
      // Transient failures can recover on the next delta or final update.
    }
  }

  async complete(state: RunState) {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.timer);
    await this.writing;
    const { channel, chatId, owner, project, session, selectionVersion, grant } = this.options;
    if (this.messageId) {
      const view = replyView(state, this.context(state), this.diff);
      const boundSession = state.sessionId ?? session;
      const token = boundSession ? revision() : undefined;
      try {
        await channel.updateCard(this.messageId, replyCard(view, token, 0));
        if (!token) return;
        remember(channel, this.messageId, {
          chatId, owner, project: { ...project }, session: boundSession, selectionVersion, grant,
          view, revision: token, page: 0, expires: Date.now() + TTL,
        });
        return;
      } catch {
        // Stop controls, approval details, raw exceptions, tool results and
        // diff contents are never interpolated into fallback messages.
      }
    }
    const raw = [terminalStatus(state), visibleReply(state)].filter(Boolean).join('\n\n');
    const text = raw.length > 4000 ? limited(raw, 4000) + '\n\n请在会话历史中查看完整回复。' : raw;
    await channel.send(chatId, needsPlainText(text)
      ? { post: { zh_cn: { title: '', content: [[{ tag: 'text', text }]] } } }
      : { markdown: text });
  }

  async fail(error: unknown) {
    await this.complete({ ...this.state, terminal: 'error', footer: null,
      errorMsg: error instanceof Error ? error.message : this.state.errorMsg });
  }
}
