import { historyFor } from '../session/history';
import { dmTurns, handleDmReply } from '../card/dm-progress';
import { openDmMenu, takeDmAction } from './dm-menu';
import { handleDmModel } from './dm-model';
import { chatPanel, matchingSessionIndices, sessionPage, sessionQueryLimit } from '../card/chat-panel';
import { grantProject } from '../project/access';
import { projectPanel } from '../card/project-panel';
import { agentForRoute } from '../agent/codex/for-route';
import { desktopMessages } from '../agent/codex/desktop-queue';
import { beginLiveView, stopLiveView } from '../project/live-view';
import { HOSTS, ROUTES, hostForRoute, keyForRoute, requireRoute, refreshRemoteProjects, routeToken, routeForToken } from '../project/routes';
import { showRemoteProject } from '../project/remote-view';
import { projectDisplayName, projectLocation } from '../project/display';
import { randomBytes } from 'node:crypto';
import { syncTitles } from '../project/remote-sync';
import { projectTopic } from '../private-channel';
import { isPersonal, requireOwner, requireTestRoot, assertPrivateGroup } from '../private-test';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { AgentAdapter } from '../agent/types';
import type { ActiveRuns } from '../bot/active-runs';
import {
  accountCurrentCard,
  accountFailureCard,
  accountFormCard,
  accountSuccessCard,
} from '../card/account-cards';
import { configCancelledCard, configFormCard, configSavedCard } from '../card/config-card';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import {
  helpCard,
  projectFeedbackCard,
  projectWelcomeCard,
  projectsCard,
  sessionProgressCard,
  sessionDetailCard,
  sessionSearchCard,
  sessionsCard,
  taskDetailCard,
  tasksCard,
  presetsCard,
  statusCard,
  topicWelcomeCard,
  welcomeCard,
  workspacesCard,
} from '../card/templates';
import type { AppConfig, MessageReplyMode, TenantBrand } from '../config/schema';
import {
  getAgentStopGraceMs,
  getEnforceProjectRootSandbox,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getProjectRoots,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  isAdmin,
  secretKeyForApp,
} from '../config/schema';
import { setSecret } from '../config/keystore';
import { buildEncryptedAccountConfig, saveConfig } from '../config/store';
import { log, readRecentLogs, sanitizeLogsForDoctor } from '../core/logger';
import { renderCard } from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { isAlive, readAndPrune, resolveTarget } from '../runtime/registry';
import type { SessionStore } from '../session/store';
import { validateAppCredentials } from '../utils/feishu-auth';
import type { WorkspaceStore } from '../workspace/store';
import { createBoundChat, defaultChatName } from '../bot/group';
import { lookupMessageThreadId } from '../bot/thread';
import type { ProjectCatalog } from '../project/catalog';
import type { Project, ProjectBindingStore, SessionSummary } from '../project/types';
import type { SessionSyncManager } from '../session/sync';
import { JsonTaskStore } from '../task/store';
import type { TaskRecord } from '../task/types';
import { showProjectWorkbench } from '../project/workbench';
import { isWithinProjectRoots } from '../config/path-policy';
import type { PendingQueue } from '../bot/pending-queue';

export interface Controls {
  /** Restart the bridge in-process: disconnect WS, kill OMP runs, reload
   * config, reconnect with the new credentials. */
  restart(): Promise<void>;
  /** Stop this whole process gracefully (disconnect + exit). Used by /exit
   * when the user targets the receiving process itself. */
  exit(): Promise<void>;
  /** Path to the config file the bridge was started with. */
  configPath: string;
  /** The current app config (snapshot at startChannel time). */
  cfg: AppConfig;
  /** This process's short id in the registry. Used by /ps to highlight the
   * receiving process and by /exit to detect self-target. */
  processId: string;
}

export interface CommandContext {
  channel: LarkChannel;
  msg: NormalizedMessage;
  /**
   * Session scope string. For p2p / regular group it equals `msg.chatId`;
   * for topic groups it's `${chatId}:${threadId}` (so each topic gets its
   * own session / cwd / active-run). All handlers should read/write
   * session / workspace / activeRuns through this — never through
   * `msg.chatId` directly.
   */
  scope: string;
  /** Resolved chat mode for `msg.chatId`. Used by /status to surface the
   * scope semantic to the user (`topic` shows "话题独立 session"). */
  chatMode: 'p2p' | 'group' | 'topic';
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  agent: AgentAdapter;
  activeRuns: ActiveRuns;
  controls: Controls;
  /** Set when invoked from a CardKit 2.0 form submit. Keys are input `name`s. */
  formValue?: Record<string, unknown>;
  /** True when this invocation came from a card button click rather than a
   * text command. Determines whether to update the existing card vs send a
   * new one. */
  fromCardAction?: boolean;
  editAfter?: number;
  /** Project on a local DM button, and project for freshly rendered controls. */
  cardRoute?: string;
  localRoute?: string;
  panelSource?: boolean;
  projectCatalog?: ProjectCatalog;
  projectBindings?: ProjectBindingStore;
  sessionSync?: SessionSyncManager;
  taskStore?: JsonTaskStore;
  pending?: PendingQueue;
  /** Set after validating the owner's DM selection or private group binding. */
  remote?: { token: string; current: () => boolean };
}

type Handler = (args: string, ctx: CommandContext) => Promise<void>;

const handlers: Record<string, Handler> = {
  '/projects': handleProjects,
  '/sessions': handleSessions,
  '/tasks': handleTasks,
  '/task': handleTask,
  '/preset': handlePreset,
  '/project': handleProject,
  '/session': handleSession,
  '/welcome': handleWelcome,
  '/new': handleNew,
  '/reset': handleNew,
  '/cd': handleCd,
  '/ws': handleWs,
  '/status': handleStatus,
  '/sync': handleSync,
  '/help': handleHelp,
  '/account': handleAccount,
  '/config': handleConfig,
  '/stop': handleStop,
  '/timeout': handleTimeout,
  '/ps': handlePs,
  '/exit': handleExit,
  '/doctor': handleDoctor,
  '/reconnect': handleReconnect,
};

/**
 * Commands that can mutate credentials, lifecycle, filesystem reach, or
 * surface sensitive runtime state. Gated on the configured admin allowlist;
 * empty list = no restriction (every allowed user can run them — see
 * `isAdmin` in config/schema).
 */
const ADMIN_COMMANDS = new Set([
  '/account',
  '/config',
  '/exit',
  '/reconnect',
  '/doctor',
  '/cd',
  '/ws',
]);

function isAdminCommand(cmd: string): boolean {
  return ADMIN_COMMANDS.has(cmd.startsWith('/') ? cmd : `/${cmd}`);
}

// The personal bridge uses an allowlist for both typed commands and card actions.
// Project numbers always refer to the most recently displayed sorted list;
// buttons carry a stable, host-checked route index, including for legacy local cards.
interface Picker {
  projects?: { host: string; items: Project[] };
  sessions?: { cwd: string; items: SessionSummary[]; filter?: string; historyOnly?: boolean };
}
const pickers = new WeakMap<WorkspaceStore, Map<string, Picker>>();
const creating = new Set<string>();
const pageSize = 5;

function picker(ctx: CommandContext): Picker {
  let byChat = pickers.get(ctx.workspaces);
  if (!byChat) pickers.set(ctx.workspaces, byChat = new Map());
  let current = byChat.get(ctx.msg.chatId);
  if (!current) byChat.set(ctx.msg.chatId, current = {});
  return current;
}

function isDm(ctx: CommandContext): boolean {
  return ctx.chatMode === 'p2p' && !ctx.projectBindings?.findProjectByChat(ctx.msg.chatId);
}

function privateLabel(value: string): string {
  return truncateText(value.trim().replace(/[\r\n\t]+/g, ' ').replace(/[<>*_~\[\]`]/g, ' '), 64);
}

interface Choice { label: string; cmd: string; arg?: string }
function choiceRow(choices: Choice[]): object {
  // Feishu's SDK deduplicates the same action on the same message for 12h.
  // Give each freshly rendered button a different value. Re-deliveries of
  // an actual click keep their original value, so they still deduplicate.
  return { tag: 'action', actions: choices.map(({ label, cmd, arg }, index) => {
    const revision = randomBytes(6).toString('hex');
    const value = arg ? { revision, cmd, arg } : { revision, cmd };
    return {
      tag: 'button', type: index === 0 ? 'primary' : 'default',
      text: { tag: 'plain_text', content: label },
      value, behaviors: [{ type: 'callback', value }],
    };
  }) };
}

function pickerCard(
  title: string, intro: string, rows: { text: string; choices: Choice[] }[],
  nav: Choice[], page: number, count: number, cmd: string, host?: string, topControls=false,
): object {
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const heading = pages > 1 ? title + ' · 第 ' + (page + 1) + '/' + pages + ' 页' : title;
  const card = projectFeedbackCard(heading, intro) as { elements: object[] };
  for (const row of rows) {
    card.elements.push({ tag: 'hr' }, { tag: 'div', text: { tag: 'lark_md', content: row.text } }, choiceRow(row.choices));
  }
  const arrows: Choice[] = [];
  const pageArg = (target: number) => host ? host + ' ' + target : String(target);
  if (page + 1 < pages) arrows.push({ label: '下一页', cmd, arg: pageArg(page + 1) });
  if (page > 0) arrows.push({ label: '上一页', cmd, arg: pageArg(page - 1) });
  if (topControls) {
    // Feishu collapses long cards in the group feed. Keep the actions visible.
    card.elements.splice(1,0,choiceRow([...arrows,...nav]));
    return card;
  }
  if (nav.length || arrows.length) card.elements.push({ tag: 'hr' });
  if (nav.length) card.elements.push(choiceRow(nav));
  if (arrows.length) card.elements.push(choiceRow(arrows));
  return card;
}

function pageNumber(args: string, total: number): number {
  const requested = /^(?:page|refresh) (\d+)$/.exec(args);
  const page = Number(requested?.[1]);
  return Number.isSafeInteger(page) && page > 0 ? Math.min(page, Math.max(0, Math.ceil(total / pageSize) - 1)) : 0;
}

async function sendPicker(ctx: CommandContext, args: string, card: object) {
  // A new message is visible at the bottom of the DM even when the phone
  // keeps the old card in its local cache while the callback is pending.
  if (isDm(ctx) && ctx.fromCardAction && /^(?:hosts?|(?:page|refresh) \d+)$/.test(args)) {
    const sent = await ctx.channel.send(ctx.msg.chatId, { card: scopedCard(ctx, card) });
    if (!sent?.messageId) throw new Error('飞书没有返回列表卡片的消息编号');
    log.info('private','page-delivered',{method:'new-message'});
    return;
  }
  await sendCommandCard(ctx, card);
}

function selectedHost(ctx: CommandContext): string {
  return ctx.workspaces.selectedHost(ctx.scope) ?? 'local';
}

function hostLabel(host: string): string {
  return host === 'local' ? '本地 Mac' : host;
}

function hostName(input: string): string | undefined {
  const name = input.trim().toLowerCase();
  if (['本地', '本机', '本地 mac', 'mac'].includes(name)) return 'local';
  return HOSTS.find(host => host.toLowerCase() === name);
}

async function availableProjects(ctx: CommandContext): Promise<Project[]> {
  if (!ctx.projectCatalog) return [];
  return (await ctx.projectCatalog.list()).filter(p =>
    ROUTES.includes(p.cwd) && p.projectKey === keyForRoute(p.cwd));
}

async function currentProject(ctx: CommandContext): Promise<Project | undefined> {
  const bound = ctx.projectBindings?.findProjectByChat(ctx.msg.chatId);
  const cwd = bound?.cwd ?? (isDm(ctx) ? ctx.workspaces.cwdFor(ctx.msg.chatId) : undefined);
  if (bound?.cwd.startsWith('ssh://') && !refreshRemoteProjects()) return;
  const host = bound ? bound.hostId ?? 'local' : selectedHost(ctx);
  if (!cwd || !ROUTES.includes(cwd) || hostForRoute(cwd) !== host) return;
  const key = keyForRoute(cwd);
  const live = await ctx.projectCatalog?.get(key);
  if (!live || live.pending || live.cwd !== requireRoute(cwd) || live.projectKey !== key || (live.hostId ?? 'local') !== host ||
      (bound && (bound.chatId !== ctx.msg.chatId || bound.projectKey !== key))) return;
  if (!bound && (ctx.workspaces.cwdFor(ctx.scope) !== cwd || selectedHost(ctx) !== hostForRoute(cwd))) return;
  return live;
}

async function showLiveMenu(ctx:CommandContext, render:(fresh:boolean)=>Promise<{key:string;card:object}>) {
  const view=beginLiveView(ctx.channel);
  const first=await render(refreshRemoteProjects());
  if(!view.current()) return;
  const sent=await ctx.channel.send(ctx.msg.chatId,{card:first.card});
  if(!sent?.messageId) throw new Error('没有收到菜单卡片回执');
  let key=first.key;
  view.watch(async()=>{
    const next=await render(refreshRemoteProjects());
    if(!view.current() || key===next.key || !isDm(ctx) ||
       ctx.msg.senderId!==requireOwner(ctx.controls.cfg)) return;
    await ctx.channel.updateCard(sent.messageId,next.card);
    key=next.key;
  });
}

interface PanelState {
  groups?:boolean;
  list?:ChatList;
  // Highlight only. This is not a session binding or permission to send.
  selectedId?: string;
  version?: symbol;
  host:string;
  token?:string;
  rev:string;
  grant?: {
    owner: string;
    scope: string;
    version?: symbol;
    current: () => boolean;
  };
}
const panels=new WeakMap<WorkspaceStore,Map<string,PanelState>>();
function panelIndex(ctx:CommandContext) {
  let index=panels.get(ctx.workspaces);
  if(!index) panels.set(ctx.workspaces,index=new Map());
  return index;
}

// Feishu restores the card's pre-click state when the WebSocket ACK arrives.
// Allow that ACK to finish before patching the carrier message in a DM.
async function afterCardAck(ctx:CommandContext) {
  const wait=(ctx.editAfter??0)-Date.now();
  if(wait>0) await new Promise<void>(resolve=>setTimeout(resolve,wait));
}

// A chooser is always scoped to one verified owner DM. Keep the mapping
// between button positions and thread IDs on this Mac. A newer list cannot
// change the meaning of an older button or a delayed SSH response.
interface ChatList {
  items: SessionSummary[];
  historyOnly: boolean;
  page?: number;
  filter?: string;
}

async function chatIndex(ctx: CommandContext, project: Project, preview = false) {
  if (!preview) {
    try {
      return { items: await permittedSessions(ctx, project), historyOnly: false };
    } catch (err) {
      if (!ctx.remote || !ctx.agent.listHistorySessions || !ctx.remote.current() ||
          !(err instanceof Error) || err.name !== 'RemoteAccessError' || !/沙箱|权限配置/.test(err.message)) throw err;
    }
  }
  return { items: await historicalSessions(ctx, project), historyOnly: true };
}

function panelAgent(ctx: CommandContext, project: Project, current: () => boolean): CommandContext {
  const { cwd } = project;
  if (hostForRoute(cwd) === 'local') return { ...ctx, panelSource: true, localRoute: routeToken(cwd) };
  if (!refreshRemoteProjects() || !current()) throw Error('主机选择已变化');
  const agent = agentForRoute(ctx.agent, cwd);
  if (!agent || agent === ctx.agent) throw Error('远程通道不可用');
  return { ...ctx, agent, panelSource: true, remote: { token: routeToken(cwd), current } };
}

// First contact is a picker, never an implicit grant or a delayed prompt.
export async function offerDmProjects(ctx: CommandContext) {
  if (ctx.workspaces.cwdFor(ctx.scope) || !isDm(ctx) || ctx.msg.chatType !== 'p2p') return;
  await showChat(ctx, { note: '这条消息还没发给 Codex。选好项目和会话后，请重新发送。' });
}

async function showChat(ctx: CommandContext, options: {
  edit?: boolean; replaceMenu?: boolean; cwd?: string; list?: ChatList; note?: string;
  selectedId?: string; filter?: string; page?: number;
} = {}) {
  const owner = requireOwner(ctx.controls.cfg);
  if (!isDm(ctx) || ctx.scope !== ctx.msg.chatId || ctx.msg.threadId || ctx.msg.senderId !== owner) return;
  const desk = historyFor(ctx.channel);
  const existing = !options.edit && !ctx.fromCardAction ? desk.readerId(ctx.scope) : undefined;
  const active = ctx.workspaces.cwdFor(ctx.scope);
  const selectedId = options.selectedId ?? (active ? ctx.sessions.resumeFor(ctx.scope, active) : undefined);
  if (((!options.edit && !ctx.fromCardAction) || options.replaceMenu) && active) {
    if (ctx.activeRuns.has(ctx.scope) || (ctx.pending && !ctx.pending.idle(ctx.scope)))
      return reply(ctx, '请等待本轮结束后再切换会话。');
    clearPrivateSession(ctx);
    ctx.workspaces.browse(ctx.scope, active);
  }
  const view = beginLiveView(ctx.channel);
  const index = panelIndex(ctx);
  const version = ctx.workspaces.selectionVersion(ctx.scope);
  const host = selectedHost(ctx);
  const { cwd } = options;
  const current = () => view.current() && version === ctx.workspaces.selectionVersion(ctx.scope) &&
    selectedHost(ctx) === host && isDm(ctx) && ctx.msg.senderId === requireOwner(ctx.controls.cfg) &&
    (!cwd || ctx.workspaces.cwdFor(ctx.scope) === cwd);
  let id = options.edit || options.replaceMenu ? ctx.msg.messageId : (existing ?? '');
  const data = async () => {
    const fresh = refreshRemoteProjects();
    const projects = await availableProjects(ctx);
    const selected = cwd && projects.find(p => p.cwd === cwd && (p.hostId ?? 'local') === host);
    const token = selected ? routeToken(selected.cwd) : undefined;
    return { host: HOSTS.includes(host) ? host : 'local', hosts: HOSTS, projects, token, fresh, active,
      pending: selected ? selected.pending : undefined, groups: {}, note: options.note };
  };
  let input = await data();
  if (!current()) return;
  const render = async (list?: ChatList, flags: {loading?: boolean; unavailable?: boolean} = {}) => {
    if (!current()) return;
    if (list && host !== 'local' && !input.fresh) list = { ...list, historyOnly: true };
    const { rev, card, grantable } = chatPanel({ ...input, ...flags, sessions: list?.items,
      historyOnly: list?.historyOnly, page: list?.page, filter: list?.filter, selectedId });
    if (id) {
      await afterCardAck(ctx);
      if (!current()) return;
      try { await desk.patch(id, card, current); }
      catch { id = ''; }
    }
    if (!id && current()) {
      const sent = await ctx.channel.send(ctx.scope, { card });
      if (!sent.messageId) throw Error('飞书未返回面板编号');
      id = sent.messageId;
    }
    if (!current()) return;
    if (index.size >= 32 && !index.has(id)) index.delete(index.keys().next().value!);
    index.set(id, { rev, host: input.host, token: input.token, list, selectedId, version,
      grant: grantable ? { owner, scope: ctx.scope, version, current: view.current } : undefined });
    if (list && cwd) {
      const { items, filter, historyOnly } = list;
      picker(ctx).sessions = { cwd, historyOnly, filter,
        items: filter ? matchingSessionIndices(items, filter).map(i => items[i]!) : items };
    }
  };
  // Keep watching the catalog even when the host picker is folded. Never
  // reuse a list after its identity or authorization has changed.
  const display = async (list?: ChatList, unavailable = false) => {
    await render(list, { unavailable });
    let key = JSON.stringify(input);
    // A registry refresh can hide the old selection before the picker polls.
    // Only this still-visible picker may fall back to the project list.
    const removed = () => !!(cwd && input.token && id && view.current() && selectedHost(ctx) === host &&
      !ctx.workspaces.cwdFor(ctx.scope) && routeForToken(input.token) !== cwd);
    view.watch(async () => {
      if (!current() && !removed()) return;
      const next = await data();
      const nextKey = JSON.stringify(next);
      if ((!current() && !removed()) || nextKey === key) return;
      if (cwd && (next.token !== input.token || next.pending !== input.pending)) {
        await showChat({ ...ctx, msg: { ...ctx.msg, messageId: id } },
          { edit: true, note: '项目已变化，请重新选择。' });
        return;
      }
      input = next;
      await render(list, { unavailable });
      key = nextKey;
    });
  };
  if (!cwd || !input.token || input.pending) {
    if (cwd && !input.token) input.note = '项目已变化，请重新选择。';
    return display();
  }
  if (options.list) return display(options.list);
  if (host !== 'local') await render(undefined, { loading: true });
  if (!current()) return;
  let list: ChatList;
  try {
    const project = await currentProject(ctx);
    if (!current()) return;
    if (!project || project.cwd !== cwd || routeForToken(input.token) !== cwd) throw Error('项目已失效');
    const scoped = panelAgent(ctx, project, current);
    list = { ...await chatIndex(scoped, project), page: options.page, filter: options.filter };
  } catch {
    if (current()) await display(undefined, true);
    return;
  }
  await display(list);
}

async function chatAction(ctx: CommandContext, args: string, state?: PanelState) {
  const { scope, workspaces } = ctx;
  const host = selectedHost(ctx);
  const cwd = workspaces.cwdFor(scope);
  if (/^sessions [a-f0-9]{20}$/.test(args)) {
    if (ctx.activeRuns.has(scope)) return reply(ctx, '当前任务还在运行，结束后即可切换。');
    const version = workspaces.selectionVersion(scope);
    if (!await historyFor(ctx.channel).releaseCard(scope, ctx.msg.messageId, args.split(' ')[1]!)) return;
    if (version !== workspaces.selectionVersion(scope) || ctx.activeRuns.has(scope)) return;
    const selectedId = cwd ? ctx.sessions.resumeFor(scope, cwd) : undefined;
    if (cwd) {
      clearPrivateSession(ctx);
      workspaces.browse(scope, cwd);
    }
    return showChat(ctx, { edit: true, cwd, selectedId });
  }
  // Ignore a duplicate picker tap after that message has become a reader.
  if (historyFor(ctx.channel).hasCard(scope, ctx.msg.messageId)) return;
  const refresh = (note: string) => showChat(ctx, { edit: true, note });
  const match = /^(host|project|projects|page|retry|chat|create|grant|search|clear) ([a-f0-9]{10})(?::([A-Za-z0-9._-]+))?$/.exec(args);
  if (!match || (!match[3] && match[1] !== 'search')) return refresh('请选择项目。');
  const cmd = match[1]!, revision = match[2]!, arg = match[3] ?? '';
  // A delayed form submit must not replace the new panel, including after
  // switching away from a project and back to the same directory.
  if ((cmd === 'search' || cmd === 'clear') && (!state?.list || state.rev !== revision ||
      state.version !== workspaces.selectionVersion(scope))) return;
  if (cmd === 'grant') {
    // Selectors can be recovered after a restart. An authorization needs a
    // specific live prompt in the owner's DM, and can only be consumed once.
    const prompt = state?.grant;
    if (!state || !prompt || state.rev !== revision || !prompt.current() || prompt.scope !== scope ||
        prompt.owner !== requireOwner(ctx.controls.cfg) || prompt.owner !== ctx.msg.senderId ||
        prompt.version !== workspaces.selectionVersion(scope) || !workspaces.isBrowsing(scope) ||
        !cwd || host !== state.host || state.token !== arg)
      return reply(ctx, '授权卡片已失效，请重新发送「项目」并选择项目。');
    if (ctx.activeRuns.has(scope) || (ctx.pending && !ctx.pending.idle(scope)))
      return reply(ctx, '当前任务还在运行，请稍后再授权。');
    state.grant = undefined;
    try {
      if (!refreshRemoteProjects() || routeForToken(arg) !== cwd || hostForRoute(cwd) !== host)
        throw Error('项目已失效');
      grantProject(cwd, arg, prompt.owner);
    } catch {
      return refresh('授权未成功，请核对 Mac 上的项目后重新选择。');
    }
    return showChat(ctx, { edit: true, cwd, note: '已授权此项目。' });
  }
  if (state && state.rev !== revision) return refresh('面板已更新，请确认最新选择。');
  refreshRemoteProjects();
  if (ctx.activeRuns.has(scope) && !['page','retry'].includes(cmd))
    return reply(ctx, '当前任务还在运行，结束后即可切换。');
  // Only host and project selectors are usable without in-memory state,
  // e.g. from the owner's pinned message after restarting the service.
  if (cmd === 'host' || cmd === 'project') {
    const path = cmd === 'project' ? routeForToken(arg) : undefined;
    const next = path ? hostForRoute(path) : arg;
    if (!HOSTS.includes(next) || (cmd === 'project' && (!path || (state && state.host !== next))))
      return refresh('项目已变化，请重新选择。');
    const selectedId = path && path === cwd ? ctx.sessions.resumeFor(scope, cwd) ?? state?.selectedId : undefined;
    clearPrivateSession(ctx);
    picker(ctx).projects = undefined;
    workspaces.selectHost(scope, next);
    if (path) workspaces.browse(scope, path);
    return showChat(ctx, { edit: true, cwd: path, selectedId });
  }
  if (!state?.token || !cwd || host !== state.host || routeForToken(state.token) !== cwd)
    return refresh('请重新选择项目。');
  const selectedId = state.selectedId;
  if (cmd === 'projects' && state.token === arg) {
    clearPrivateSession(ctx);
    workspaces.browse(scope, cwd);
    return showChat(ctx, { edit: true, selectedId });
  }
  const list = state.list;
  if (cmd === 'retry' && state.token === arg)
    return showChat(ctx, { edit: true, cwd, selectedId, filter: list?.filter, page: list?.page });
  if (!list) return refresh('会话列表已更新，请重新选择。');
  if (cmd === 'search') {
    const input = ctx.formValue?.session_query;
    if (arg || typeof input !== 'string' || input.length > 2 * sessionQueryLimit ||
        Array.from(input).length > sessionQueryLimit) return;
    const filter = input.trim();
    return showChat(ctx, { edit: true, cwd, selectedId, list: { ...list, filter, page: filter ? 0 : undefined } });
  }
  if (cmd === 'clear' && state.token === arg && list.filter)
    return showChat(ctx, { edit: true, cwd, selectedId, list: { ...list, filter: undefined, page: undefined } });
  const pos = /^\d+$/.test(arg) ? Number(arg) : NaN;
  const { pages, visible } = sessionPage(list.items, list.filter, selectedId, list.page);
  if (cmd === 'page') {
    if (!Number.isSafeInteger(pos) || pos < 0 || pos >= pages) return;
    return showChat(ctx, { edit: true, cwd, selectedId, list: { ...list, page: pos } });
  }
  const creating = cmd === 'create' && arg === state.token && !list.historyOnly;
  const item = cmd === 'chat' && visible.includes(pos) ? list.items[pos] : undefined;
  if (!creating && (!item || item.cwd !== cwd || item.status === 'archived')) return;
  if (ctx.activeRuns.has(scope)) return;
  // Suspend delivery before waiting on a remote host. A new selection, even
  // for this same directory, invalidates the in-flight lookup.
  clearPrivateSession(ctx);
  workspaces.browse(scope, cwd);
  const version = workspaces.selectionVersion(scope);
  const current = () => version === workspaces.selectionVersion(scope) &&
    workspaces.cwdFor(scope) === cwd && selectedHost(ctx) === host && routeForToken(state.token!) === cwd;
  stopLiveView(ctx.channel);
  try {
    const project = await currentProject(ctx);
    if (!current()) return;
    if (!project || project.cwd !== cwd || ctx.activeRuns.has(scope)) throw Error('项目不可用');
    const scoped = panelAgent(ctx, project, current);
    if (creating) return await projectCommand(scoped, project, 'new', '');
    await privateSession(scoped, project, (list.historyOnly ? 'history ' : 'open ') + item!.threadId);
  } catch {
    if (current()) await reply(ctx, '暂时无法打开，消息尚未发送。请刷新会话列表后重试。');
  }
}

// The separate project group manager stays available via 项目群.
async function showHosts(ctx:CommandContext, host=selectedHost(ctx), token?:string, edit=false, note?:string) {
  if(!isDm(ctx)||ctx.scope!==ctx.msg.chatId||ctx.msg.senderId!==requireOwner(ctx.controls.cfg)) return;
  const view=beginLiveView(ctx.channel);
  const index=panelIndex(ctx);
  const render=async()=>{
    const fresh=refreshRemoteProjects();
    const projects=await availableProjects(ctx);
    if(!HOSTS.includes(host)) host='local';
    const groups:Record<string,string>={};
    for(const p of projects){
      const chat=ctx.projectBindings?.projectFor(p.projectKey)?.chatId;
      if(chat) groups[p.projectKey]=chat;
    }
    const active=ctx.workspaces.cwdFor(ctx.scope);
    const selected=projects.find(p=>p.cwd===active && hostForRoute(p.cwd)===host);
    if(!edit && selected && token===undefined) token=routeToken(selected.cwd);
    if(token && !projects.some(p=>hostForRoute(p.cwd)===host && routeToken(p.cwd)===token)) token=undefined;
    const target=active && (!active.startsWith('ssh://')||ctx.workspaces.remoteEnabled(ctx.scope,active))?active:undefined;
    const input={host,token,hosts:HOSTS,projects,groups,fresh,active:target,note};
    return {key:JSON.stringify(input),...projectPanel(input)};
  };
  const first=await render();
  if(!view.current()) return;
  let id=edit?ctx.msg.messageId:'';
  if(id) {
    await afterCardAck(ctx);
    if (!view.current()) return;
    try {await ctx.channel.updateCard(id,first.card);}
    catch {log.warn('private','panel-edit-fallback');id='';}
  }
  if(!id) {
    const sent=await ctx.channel.send(ctx.msg.chatId,{card:first.card});
    if(!sent.messageId) throw new Error('飞书未返回面板编号');
    id=sent.messageId;
  }
  if(index.size>=32 && !index.has(id)) index.delete(index.keys().next().value!);
  index.set(id,{host,token,rev:first.rev,groups:true});
  log.info('private','hosts-listed',{count:HOSTS.length,rows:ROUTES.filter(p=>hostForRoute(p)===host).length,selected:!!token,updated:edit&&id===ctx.msg.messageId});
  let key=first.key;
  view.watch(async()=>{
    const next=await render();
    if(!view.current()||next.key===key||!isDm(ctx)||ctx.msg.senderId!==requireOwner(ctx.controls.cfg))return;
    await ctx.channel.updateCard(id,next.card);
    index.set(id,{host,token,rev:next.rev,groups:true});
    key=next.key;
  });
}

// Project selection is a local change to this one card. A later explicit
// action is required before ordinary text can be dispatched to the target.
async function panelAction(ctx:CommandContext,args:string) {
  if(!ctx.fromCardAction||!isDm(ctx)||ctx.scope!==ctx.msg.chatId||
     ctx.msg.senderId!==requireOwner(ctx.controls.cfg)||ctx.msg.threadId) return;
  const parsed=/^(host|project|work|preview|group|refresh|inspect) ([a-f0-9]{10}):([a-zA-Z0-9._-]*)$/.exec(args);
  const state=panelIndex(ctx).get(ctx.msg.messageId);
  if (!state?.groups && !/^(?:work|preview|group) /.test(args))
    return await chatAction(ctx, args, state);
  if(!parsed) return showHosts(ctx,selectedHost(ctx),undefined,true,'面板已更新，请重新选择。');
  const cmd=parsed[1]!, rev=parsed[2]!, argument=parsed[3]!;
  refreshRemoteProjects();
  if(cmd==='refresh') return showHosts(ctx,state?.host??selectedHost(ctx),state?.token,true);
  if(state && state.rev!==rev) return showHosts(ctx,state.host,state.token,true,'请确认最新选择后再操作。');
  const cwd=routeForToken(argument);
  const host=cmd==='host'?argument:cwd?hostForRoute(cwd):state?.host;
  if(!host||!HOSTS.includes(host)||(cmd!=='host'&&(!cwd||(state&&state.host!==host)))) {
    return showHosts(ctx,selectedHost(ctx),undefined,true,'此项目已变化，请重新选择。');
  }
  if(ctx.activeRuns.has(ctx.scope) && cmd!=='group')
    return showHosts(ctx,state?.host??selectedHost(ctx),state?.token,true,'任务执行中，请等它结束后再切换。');
  if(cmd==='host'||cmd==='project') {
    if(host!==selectedHost(ctx)||ctx.workspaces.cwdFor(ctx.scope)!==cwd) {
      clearPrivateSession(ctx);
      ctx.workspaces.selectHost(ctx.scope,host);
      picker(ctx).projects=undefined;
    }
    return showHosts(ctx,host,cmd==='project'?argument:undefined,true);
  }
  if(host!==selectedHost(ctx))
    return showHosts(ctx,selectedHost(ctx),undefined,true,'主机已切换，请重新选择项目。');
  if(!state||state.token!==argument){
    return showHosts(ctx,host,argument,true,'请确认主机与项目后，再点一次操作按钮。');
  }
  if (cmd === 'inspect' && cwd) {
    clearPrivateSession(ctx);
    ctx.workspaces.browse(ctx.scope, cwd);
    return showChat(ctx, { edit: true, cwd });
  }
  const action=cmd==='group'?'open':cmd==='preview'||host==='local'?'use':'work';
  await chooseProject({...ctx,panelSource:true},argument,action);
  if(cmd==='group' && panelIndex(ctx).get(ctx.msg.messageId)?.rev===rev)
    await showHosts(ctx,host,argument,true);
}

function clearPrivateSession(ctx: CommandContext): void {
  historyFor(ctx.channel).clear(ctx.scope);
  ctx.pending?.cancel(ctx.scope);
  ctx.sessionSync?.stop(ctx.scope);
  ctx.sessions.clear(ctx.scope);
  picker(ctx).sessions = undefined;
}

async function privateProjects(ctx: CommandContext, args = ''): Promise<void> {
  if (!isDm(ctx)) return reply(ctx, '项目群只操作当前项目。请私聊机器人发送“项目”进行切换。');
  if (!ctx.projectCatalog) return reply(ctx, '暂时无法加载项目。');
  if (!args) return showChat(ctx);
  if (args === 'groups') return showHosts(ctx);
  refreshRemoteProjects();
  const state = picker(ctx);
  const directPage = /^\d+$/.test(args) ? Number(args) : undefined;
  const nav = /^(page|refresh) (?:(\S+) )?(\d+)$/.exec(args);
  const selecting = args.startsWith('host ') ? hostName(args.slice(5)) : hostName(args);
  if (selecting) {
    if (ctx.activeRuns.has(ctx.scope)) return reply(ctx, '请先等待当前任务完成或发送 /stop，再切换主机。');
    clearPrivateSession(ctx);
    ctx.workspaces.selectHost(ctx.scope, selecting);
    state.projects = undefined;
    args = 'host';
  } else if (directPage !== undefined) {
    args = 'page ' + (directPage - 1);
  } else if (nav) {
    // A legacy button with no host tag always means local. Never reinterpret
    // its page number as a page on the newly selected host.
    if ((nav[2] ?? 'local') !== selectedHost(ctx)) return reply(ctx, '这张卡片来自其他主机。请发送「项目」重新选择。');
    args = nav[1] + ' ' + nav[3];
  } else if (args !== 'bound') {
    return showChat(ctx);
  }
  const host = selectedHost(ctx);
  if (!HOSTS.includes(host)) return showChat(ctx);
  if (host !== 'local') {
    return showLiveMenu(ctx,async fresh=>{
      const items=(await availableProjects(ctx)).filter(p=>hostForRoute(p.cwd)===host);
      const page=pageNumber(args,items.length), start=page*pageSize;
      const rows=items.slice(start,start+pageSize).map((p,i)=>({
        text:'**'+(start+i+1)+'. '+privateLabel(p.name)+'** '+projectLocation(p)+
          (p.pending?' · 待授权':p.cwd===ctx.workspaces.cwdFor(ctx.scope)?' · 当前私聊':''),
        choices:p.pending?[{label:'查看授权',cmd:'project.use',arg:routeToken(p.cwd)}]:[
          ...(fresh ? [{label:'私聊使用',cmd:'project.work',arg:routeToken(p.cwd)}] : []),
          {label:'查看项目',cmd:'project.use',arg:routeToken(p.cwd)},
          {label:ctx.projectBindings?.projectFor(p.projectKey)?.chatId?'打开项目群':'创建项目群',cmd:'project.open',arg:routeToken(p.cwd)},
        ],
      }));
      const intro=!fresh?'本机项目登记表暂不可用，显示上次同步的清单。':
        !items.length?'此服务器当前没有已登记的项目。':
        items.some(p=>p.pending)?'新项目请点「查看授权」，核对主机和目录后按需授权。':
        '点「私聊使用」继续会话或新建任务。点「查看项目」仅浏览目录和会话标题。';
      const card=pickerCard('服务器 · '+hostLabel(host)+' · '+items.length,intro,rows,
        [{label:'刷新本页',cmd:'projects.refresh',arg:host+' '+page},{label:'切换主机',cmd:'projects'}],
        page,items.length,'projects.page',host);
      if(selectedHost(ctx)===host) state.projects={host,items};
      return {key:JSON.stringify([fresh,items]),card};
    });
  }
  stopLiveView(ctx.channel);
  if (!args.startsWith('page ') || state.projects?.host !== host) {
    const entries = (await availableProjects(ctx))
      .filter(p => hostForRoute(p.cwd) === host)
      .filter(p => args !== 'bound' || ctx.projectBindings?.projectFor(p.projectKey)?.chatId);
    const items = await sortProjectsByRecentSession(entries, ctx.agent);
    if (host !== selectedHost(ctx)) return;
    state.projects = {host, items};
  }
  const projects = state.projects.items;
  const pages = Math.max(1, Math.ceil(projects.length / pageSize));
  if (directPage !== undefined && (!Number.isSafeInteger(directPage) || directPage < 1 || directPage > pages))
    return reply(ctx, '项目列表共 ' + pages + ' 页，请发送「项目 1」到「项目 ' + pages + '」。');
  const page = pageNumber(args, projects.length);
  const start = pageSize * page;
  const rows = projects.slice(start, start + pageSize).map((p, i) => {
    const bound = ctx.projectBindings?.projectFor(p.projectKey)?.chatId;
    const arg = routeToken(p.cwd);
    return {
      text: '**' + (start + i + 1) + '. ' + privateLabel(p.name) + '** ' + projectLocation(p) +
        (p.pending ? ' · 待授权' : p.cwd === ctx.workspaces.cwdFor(ctx.msg.chatId) ? ' · 当前私聊' : ''),
      choices: p.pending ? [{ label: '查看授权', cmd: 'project.use', arg }] : [
        { label: '私聊使用', cmd: 'project.use', arg },
        { label: bound ? '打开项目群' : '创建项目群', cmd: 'project.open', arg },
      ],
    };
  });
  const title = '本地项目';
  const intro = projects.some(p => p.pending)
    ? '新项目请点「查看授权」，核对目录后按需授权。发 /use 序号 选择项目。'
    : '按最近使用排序。发「项目 2」跳到第 2 页，发 /use 序号 选择项目。';
  await sendPicker(ctx, args, pickerCard(title + ' · ' + projects.length, intro, rows,
    [{ label: '刷新本页', cmd: 'projects.refresh', arg: host + ' ' + page }, { label: '切换主机', cmd: 'projects' }],
    page, projects.length, 'projects.page', host));
  log.info('private', 'projects-listed', { count: projects.length, page });
}

async function viewRemote(ctx: CommandContext, project: Project, args: string): Promise<void> {
  const host = hostForRoute(project.cwd);
  if (!isDm(ctx) || host === 'local' || selectedHost(ctx) !== host || ctx.workspaces.cwdFor(ctx.scope) !== project.cwd) return;
  const work = showRemoteProject(ctx, project, args).catch(async () => {
    if (selectedHost(ctx) === host && ctx.workspaces.cwdFor(ctx.scope) === project.cwd)
      await reply(ctx, '暂时无法显示服务器 ' + hostLabel(host) + ' 的项目信息。请稍后发送 /sessions 重试，或发送「项目」切换主机。');
  });
  return acknowledgeCard(ctx, work);
}

async function acknowledgeCard(ctx: CommandContext, work: Promise<void>): Promise<void> {
  if (!ctx.fromCardAction) return work;
  // Release the Feishu action queue promptly if the SSH handshake is slow.
  // Delayed operations recheck the screen and DM before changing state.
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(resolve, 650);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// An existing read-only binding (including a saved binding from a previous
// release) must never turn into an execution target on its own. During a
// remote switch suspend input until the server confirms the live selection.
async function remoteCommand(
  ctx: CommandContext, project: Project, changeTarget: boolean,
  action: (scoped: CommandContext) => Promise<void>,
): Promise<void> {
  const { cwd } = project;
  const host = hostForRoute(cwd);
  const token = routeToken(cwd);
  const selected = () => isDm(ctx) && ctx.scope === ctx.msg.chatId &&
    ctx.msg.chatType === 'p2p' && !ctx.msg.threadId && ctx.msg.senderId === requireOwner(ctx.controls.cfg) && selectedHost(ctx) === host &&
    ctx.workspaces.cwdFor(ctx.scope) === cwd;
  if (host === 'local' || !selected()) return;
  if (changeTarget) {
    if (ctx.activeRuns.has(ctx.scope)) return reply(ctx, '请先等待任务完成或发 /stop。');
    ctx.pending?.cancel(ctx.scope);
    ctx.sessionSync?.stop(ctx.scope);
    ctx.workspaces.setCwd(ctx.scope, cwd);
  }
  const view = beginLiveView(ctx.channel);
  const current = () => view.current() && selected() && routeForToken(token) === cwd;
  const work = (async () => {
    try {
      if (!refreshRemoteProjects() || !current()) throw new Error('远程登记表不可用');
      const agent = agentForRoute(ctx.agent, cwd);
      if (!agent || agent === ctx.agent) throw new Error('远程通道不可用');
      await action({ ...ctx, agent, remote: { token, current } });
    } catch (error) {
      if (!view.current() || !selected()) return;
      if (changeTarget) ctx.workspaces.setCwd(ctx.scope, cwd);
      log.warn('private', 'remote-command-failed', { changeTarget });
      await reply(ctx, error instanceof Error && error.name === 'RemoteAccessError' ? error.message :
        '无法确认 ' + privateLabel(projectDisplayName(project)) +
        ' 的远程会话。请检查服务器连接，再点「私聊使用」重试。');
    }
  })();
  return acknowledgeCard(ctx, work);
}

function enableRemote(ctx: CommandContext, cwd: string): void {
  if (!ctx.remote) return;
  if (!refreshRemoteProjects() || !ctx.remote.current() || ctx.activeRuns.has(ctx.scope))
    throw new Error('远程项目或会话已切换');
  ctx.workspaces.enableRemote(ctx.scope, cwd);
}

// A thread identifier can exist on two machines. Bind the callback itself
// to the selected project, including CardKit forms and progress controls.
function scopedCard(ctx: CommandContext, card: object): object {
  const token = ctx.remote?.token;
  if (!token && !ctx.localRoute) return card;
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const button = value as Record<string, unknown>;
    if (typeof button.cmd === 'string') {
      if (ctx.localRoute && /^(sessions?|new|sync|status|tasks|archived)(\.|$)/.test(button.cmd)) {
        button.route = ctx.localRoute;
        return;
      }
      if (token && button.cmd !== 'remote.action' && /^(sessions?|new|sync|status|tasks)(\.|$)/.test(button.cmd)) {
        button.arg = [token, button.cmd, button.arg].filter(Boolean).join(' ');
        button.cmd = 'remote.action';
        button.revision ??= randomBytes(6).toString('hex');
      }
      return;
    }
    for (const child of Object.values(button)) visit(child);
  }
  visit(card);
  return card;
}

async function chooseProject(ctx: CommandContext, selection: string, action: 'open' | 'use' | 'work' | 'numberOrName'): Promise<void> {
  if (!isDm(ctx) || !ctx.projectCatalog || !ctx.projectBindings) return reply(ctx, '请私聊机器人发送“项目”选择项目。');
  const host = selectedHost(ctx);
  const version = ctx.workspaces.selectionVersion(ctx.scope);
  refreshRemoteProjects();
  const displayed = picker(ctx).projects;
  let cwd: string | undefined;
  if (action === 'numberOrName') {
    if (/^[1-9]\d*$/.test(selection)) {
      if (displayed?.host === host) cwd = displayed.items[Number(selection) - 1]?.cwd;
    } else if (selection) {
      const matches = (await availableProjects(ctx)).filter(p =>
        hostForRoute(p.cwd) === host && p.name.toLowerCase() === selection.toLowerCase());
      if (matches.length === 1) cwd = matches[0]!.cwd;
    }
  } else if (ctx.fromCardAction) cwd = routeForToken(selection);
  if (!cwd || !ROUTES.includes(cwd) || hostForRoute(cwd) !== host || host !== selectedHost(ctx))
    return reply(ctx, '请从当前主机的项目列表中选择项目。发送「项目」可切换主机。');
  if (action === 'work' && host === 'local') return reply(ctx, '此卡片已过期，请重新发送「项目」。');
  const key = keyForRoute(cwd);
  const entry = (await availableProjects(ctx)).find(p => p.projectKey === key && p.cwd === cwd);
  if (!entry || version !== ctx.workspaces.selectionVersion(ctx.scope) ||
      (ctx.fromCardAction && routeForToken(selection) !== cwd)) return reply(ctx, '项目已变化，请重新选择。');
  if (entry.pending) {
    if (action === 'open' || action === 'work') return reply(ctx, '请先在「项目」面板中授权此项目。');
    if (ctx.activeRuns.has(ctx.scope) || (ctx.pending && !ctx.pending.idle(ctx.scope)))
      return reply(ctx, '请等待当前任务完成后再切换项目。');
    clearPrivateSession(ctx);
    ctx.workspaces.browse(ctx.scope, cwd);
    return showChat(ctx, { edit: ctx.fromCardAction, cwd });
  }
  const project = await ctx.projectCatalog.get(key);
  if (!project || project.pending || project.cwd !== requireRoute(cwd) || project.projectKey !== key || host !== selectedHost(ctx))
    return reply(ctx, '项目已不可用，请重新发送“项目”。');
  if (action === 'open') {
    if ((project.hostId ?? 'local') !== host) return reply(ctx, '该项目的主机信息不匹配。');
    if (host !== 'local') {
      // The registry may contain additional read-only projects. Verify the
      // execution allowlist before creating any Feishu group for this route.
      if (!refreshRemoteProjects() || routeForToken(selection) !== cwd || hostForRoute(cwd) !== host)
        return reply(ctx, '服务器项目已改变，请重新选择项目。');
      try {
        const agent = agentForRoute(ctx.agent, cwd);
        if (!agent || agent === ctx.agent) throw new Error('未配置服务器代理');
      } catch {
        return reply(ctx, '这个项目尚未获准在服务器上执行任务，无法创建项目群。');
      }
    }
    // Refresh the panel only once the new binding has been saved.
    const opening = privateGroup(ctx, project);
    return ctx.panelSource ? opening : acknowledgeCard(ctx, opening);
  }
  if (ctx.activeRuns.has(ctx.scope)) return reply(ctx, '请先等待当前任务完成或发送 /stop，再切换项目。');
  stopLiveView(ctx.channel);
  if (ctx.workspaces.cwdFor(ctx.scope) !== cwd ||
      (host !== 'local' && (action === 'use' || !ctx.workspaces.remoteEnabled(ctx.scope,cwd)))) {
    clearPrivateSession(ctx);
    ctx.workspaces.setCwd(ctx.scope, cwd);
    log.info('private', 'dm-project-selected');
  }
  if (host !== 'local') {
    if (action === 'use') return viewRemote(ctx, project, '');
    return remoteCommand(ctx, project, true, scoped => privateSessions(scoped, project, '', true));
  }
  await privateSessions({...ctx,localRoute:routeToken(project.cwd)}, project, '');
}

async function privateGroup(ctx: CommandContext, project: Project): Promise<void> {
  const store = ctx.projectBindings;
  if (!store || !isDm(ctx)) return;
  const owner = requireOwner(ctx.controls.cfg);
  if (creating.has(project.projectKey)) return reply(ctx, '正在准备项目群，请稍候。');
  creating.add(project.projectKey);
  let step = 'create';
  try {
    const registered = store.projectFor(project.projectKey);
    if (registered && (registered.cwd !== project.cwd || registered.registryToken !== project.registryToken ||
        (registered.hostId ?? 'local') !== (project.hostId ?? 'local')))
      throw new Error('项目绑定的主机或路径已改变');
    const existing = registered?.chatId;
    const host = hostForRoute(project.cwd);
    const chatId = existing ?? (await createBoundChat({
      channel: ctx.channel, name: 'Codex · ' + (host === 'local' ? project.name : host + ' · ' + project.name),
      inviteOpenId: owner, threadMode: true, ownerOnly: true,
    })).chatId;
    step = 'verify';
    await assertPrivateGroup(ctx.channel, chatId, owner);
    if (project.registryToken && (!refreshRemoteProjects() || routeForToken(project.registryToken) !== project.cwd))
      throw new Error('项目登记已改变，请刷新项目列表。');
    if (!existing) {
      store.registerProjects?.([project]);
      await store.bindProject(project.projectKey, chatId);
      await store.flush();
    }
    const bound = store.projectFor(project.projectKey);
    if (!bound || bound.chatId !== chatId || bound.cwd !== project.cwd || bound.registryToken !== project.registryToken ||
        (bound.hostId ?? 'local') !== host || store.findProjectByChat(chatId)?.projectKey !== project.projectKey)
      throw new Error('项目群绑定不匹配');
    step = 'workbench';
    await showProjectWorkbench(ctx.channel, store, bound, null);
    await store.flush();
    const home = store.projectFor(project.projectKey)?.homeMessageId;
    if (!existing && home && ctx.channel.rawClient.im.v1.pin?.create) {
      try {
        await assertPrivateGroup(ctx.channel,chatId,owner);
        const pin = await ctx.channel.rawClient.im.v1.pin.create({data:{message_id:home}});
        if (pin.code !== 0) throw new Error('pin');
      } catch { log.warn('private','workbench-pin-unavailable'); }
    }
    log.info('private', 'group-ready', { existing: Boolean(existing) });
    await commandFeedback(ctx, '私人项目群已就绪',
      '[进入 Codex · ' + privateLabel(projectDisplayName(project)) + '](https://applink.feishu.cn/client/chat/open?openChatId=' +
      encodeURIComponent(chatId) + ')\n点群内「查看会话」或「新建话题」。发送「工作台」可随时打开菜单。', []);
  } catch (error) {
    const rawCode = (error as { response?: { data?: { code?: number } } })?.response?.data?.code;
    log.warn('private', 'group-unavailable', { step, code: typeof rawCode === 'number' ? rawCode : undefined });
    await commandFeedback(ctx, '项目群尚不可用',
      '创建、权限校验或工作台更新未完成。请先用私聊继续，可发送 /use ' + privateLabel(project.name) + '。',
      [{ text: '私聊使用', value: {
        cmd: project.cwd.startsWith('ssh://') ? 'project.work' : 'project.use', arg: routeToken(project.cwd),
      }, style: 'primary' }]);
  } finally {
    creating.delete(project.projectKey);
  }
}

async function permittedSessions(ctx: CommandContext, project: Project): Promise<SessionSummary[]> {
  if (!ctx.agent.listSessions) throw new Error('无法读取会话');
  const cwd = ctx.remote ? requireRoute(project.cwd) : requireTestRoot(project.cwd);
  const sessions = await ctx.agent.listSessions(cwd);
  if (ctx.remote && !ctx.remote.current()) throw new Error('已切换远程项目');
  return sessions
    .filter(s => s.cwd === cwd && s.status !== 'archived')
    .sort((a,b) => b.updatedAt - a.updatedAt);
}

// This index cannot grant execution access, even when a server has no working
// sandbox. Never promote cached remote titles to selectable sessions.
async function historicalSessions(ctx:CommandContext, project:Project) {
  if (!ctx.remote || !ctx.agent.listHistorySessions || !ctx.agent.readHistory)
    throw new Error('只读目录不可用');
  const cwd = requireRoute(project.cwd);
  const sessions = await ctx.agent.listHistorySessions(cwd);
  if (!ctx.remote.current()) throw new Error('已切换远程项目');
  return sessions.filter(s => s.cwd === cwd && s.status !== 'archived' && !s.parentThreadId)
    .sort((a,b) => b.updatedAt - a.updatedAt);
}

async function privateSessions(ctx: CommandContext, project: Project, args: string, enableWork = false): Promise<void> {
  const state = picker(ctx);
  const preview = !!ctx.remote && ctx.fromCardAction && args === 'history';
  if (preview) args = '';
  if (args === 'search' && !ctx.formValue) return await sendCommandCard(ctx, sessionSearchCard(projectDisplayName(project)));
  if (!args.startsWith('page ') || state.sessions?.cwd !== project.cwd) {
    const filter = (args === 'search' ? normalizeFormText(ctx.formValue?.session_search)
      : args.startsWith('refresh ') ? (state.sessions?.cwd === project.cwd ? state.sessions.filter : '')
      : args.startsWith('page ') ? '' : args.replace(/^search\s+/, ''))?.trim().toLowerCase();
    const forceReadOnly = preview || (!!ctx.remote && args.startsWith('refresh ') &&
      state.sessions?.cwd === project.cwd && !!state.sessions.historyOnly);
    const { items: sessions, historyOnly } = await chatIndex(ctx, project, forceReadOnly);
    if (isDm(ctx) && ctx.workspaces.cwdFor(ctx.scope) !== project.cwd) return;
    state.sessions = { cwd: project.cwd, filter, historyOnly, items: sessions.filter(s =>
      !filter || (s.name || s.preview.slice(0, 80)).toLowerCase().includes(filter)) };
  }
  const {items,historyOnly} = state.sessions;
  const page = pageNumber(args, items.length);
  const start = page * pageSize;
  const rows = items.slice(start, start + pageSize).map((s, i) => ({
    text: '**' + (start + i + 1) + '. ' + privateLabel(s.name || s.preview || '未命名会话') + '**\n' +
      sessionStatusText(s.status, s.activeFlags) + (currentThread(ctx, project) === s.threadId ? ' · 当前会话' : ''),
    choices: historyOnly ? [{label:'查看历史',cmd:'session.history',arg:s.threadId}] :
      [{ label: '继续此会话', cmd: 'session.open', arg: s.threadId },
      { label: '查看详情', cmd: 'session.detail', arg: s.threadId }],
  }));
  const nav: Choice[] = [{ label: '刷新本页', cmd: 'sessions.refresh', arg: String(page) }];
  if (!historyOnly) nav.push({ label: '搜索会话', cmd: 'sessions.search' },
    { label: isDm(ctx) ? '新会话' : '新建话题', cmd: 'new' });
  if (ctx.remote && isDm(ctx)) nav.push({ label: '切换主机', cmd: 'projects' });
  const prompt = historyOnly
    ? '只读目录 · 点「查看历史」阅读完整对话。可以开启同步，无法在此列表启动任务。'
    : ctx.remote && isDm(ctx)
    ? '「查看详情」可读完整历史。点「继续此会话」或发 /resume 序号。点「新会话」或发 /new 后，下一条需求会在此服务器执行。'
    : isDm(ctx)
    ? '「查看详情」可读完整历史。点「继续此会话」或发 /resume 序号。发 /new 新建会话，/archived 只读查看归档。'
    : '「查看详情」可读完整历史。点「继续此会话」后在工作话题内回复。';
  await sendPicker(ctx, args, pickerCard(projectDisplayName(project) + ' · ' + items.length + ' 个会话', prompt,
    rows, nav, page, items.length, 'sessions.page', undefined, !isDm(ctx)));
  if (enableWork && !historyOnly) enableRemote(ctx, project.cwd);
  log.info('private', 'sessions-listed', { direct: isDm(ctx), count: items.length, page });
}

function currentThread(ctx: CommandContext, project: Project): string | undefined {
  if (isDm(ctx)) {
    return ctx.workspaces.cwdFor(ctx.scope) === project.cwd ? ctx.sessions.resumeFor(ctx.scope, project.cwd) : undefined;
  }
  if (!ctx.projectBindings) return;
  return projectTopic(ctx.projectBindings, project, ctx.msg)?.codexThreadId;
}

async function privateSession(ctx: CommandContext, project: Project, args: string): Promise<void> {
  const [mode, target, extra] = args.split(/\s+/);
  const historyOnly = mode === 'history' && !!ctx.remote && !!ctx.fromCardAction;
  if (extra || !mode || (!historyOnly && !['open', 'detail', 'review', 'compact', 'fork'].includes(mode)))
    return reply(ctx, '此会话操作未开放。发 /sessions 查看可用会话。');
  const selected = mode === 'open' || mode === 'detail' || historyOnly ? target : currentThread(ctx, project);
  if (!selected || (target && target !== selected)) return reply(ctx, '请先选择当前项目的会话。');
  const version = ctx.workspaces.selectionVersion(ctx.scope);
  const index = historyOnly || (mode === 'detail' && ctx.remote && ctx.agent.listHistorySessions)
    ? await historicalSessions(ctx,project) : await permittedSessions(ctx, project);
  if (isDm(ctx) && version !== ctx.workspaces.selectionVersion(ctx.scope)) return;
  const summary = index.find(s => s.threadId === selected);
  if (!summary || (isDm(ctx) && ctx.workspaces.cwdFor(ctx.scope) !== project.cwd))
    return reply(ctx, '当前项目中没有这个未归档会话。请重新发送 /sessions。');
  const title = privateLabel(summary.name || summary.preview || '未命名会话');
  if (mode === 'detail' || historyOnly ||
      (ctx.panelSource && ctx.remote && summary.status === 'active' && ctx.agent.readHistory)) {
    if (ctx.agent.readHistory) {
      if (!await historyFor(ctx.channel).open(ctx,{project,session:selected,title,preview:true,historyOnly}))
        return reply(ctx,'暂时无法读取完整对话。请确认项目和会话仍可访问。');
      return;
    }
    if (!ctx.agent.readSession) return reply(ctx, '暂时无法读取会话。');
    const detail = await ctx.agent.readSession(selected);
    if ((ctx.remote && !ctx.remote.current()) || detail.cwd !== project.cwd ||
        detail.threadId !== selected || detail.status === 'archived') return;
    const card = sessionDetailCard(projectDisplayName(project), detail) as { elements: object[] };
    card.elements[card.elements.length - 1] = choiceRow([
      { label: '继续此会话', cmd: 'session.open', arg: selected }, { label: '返回会话列表', cmd: 'sessions' },
    ]);
    return await sendCommandCard(ctx, card);
  }
  if (ctx.activeRuns.has(ctx.scope) && (isDm(ctx) || mode !== 'open'))
    return reply(ctx, '请先等待当前任务完成或发 /stop。');
  // Older completion cards in a DM outlive project switches. Tie the action
  // explicitly to the selected thread and check that binding again on click.
  if (isDm(ctx) && ctx.fromCardAction && mode !== 'open' && !target) {
    const label = mode === 'review' ? '审查当前改动' : mode === 'compact' ? '压缩上下文' : '创建分支';
    return await commandFeedback(ctx, '确认操作', privateLabel(projectDisplayName(project)) + ' · ' + title,
      [{ text: label, value: { cmd: 'session.' + mode, arg: selected }, style: 'primary' }]);
  }
  if (mode === 'review' || mode === 'compact') {
    const operation = mode === 'review' ? ctx.agent.reviewSession : ctx.agent.compactSession;
    if (!operation || summary.status === 'active') return reply(ctx, '请在会话空闲时重试。');
    await operation.call(ctx.agent, selected);
    return reply(ctx, '已提交操作，请发 /sync 查看进度。');
  }
  let threadId = selected;
  let name = title;
  if (mode === 'fork') {
    if (!ctx.agent.forkSession) return reply(ctx, '暂不支持创建分支。');
    const forked = await ctx.agent.forkSession(selected, project.cwd);
    if (forked.cwd !== project.cwd || !forked.threadId || forked.status === 'archived') return;
    name = privateLabel(forked.name || title + ' · 分支');
    threadId = forked.threadId;
  }
  if (isDm(ctx)) {
    if (ctx.workspaces.cwdFor(ctx.scope) !== project.cwd || ctx.activeRuns.has(ctx.scope)) return;
    ctx.pending?.cancel(ctx.scope);
    ctx.sessionSync?.stop(ctx.scope);
    if (ctx.remote && summary.status === 'active')
      return reply(ctx,'此远程会话仍在运行。点「查看详情」再点「开启同步」可看进度，等任务结束后再继续。');
    enableRemote(ctx, project.cwd);
    historyFor(ctx.channel).clear(ctx.scope);
    ctx.sessions.set(ctx.scope, threadId, project.cwd);
    ctx.workspaces.setReady(ctx.scope, project.cwd);
    log.info('private', 'dm-session-selected');
    if (ctx.agent.readHistory) {
      const shown=await historyFor(ctx.channel).open(ctx,{project,session:threadId,title:name});
      if (shown) return;
      return reply(ctx,'已连接会话，但暂时未能显示历史。可以发送「历史」重新读取。');
    }
    return await commandFeedback(ctx, ctx.remote ? '已选中远程会话' : '已连接会话', '**' + privateLabel(projectDisplayName(project)) + ' · ' + name +
      '**\n继续在此私聊输入需求即可。请避免在手机和 Mac 同时操作同一会话。', [
        { text: '刷新进度', value: { cmd: 'sync' }, style: 'primary' },
        { text: '查看会话', value: { cmd: 'sessions' } },
      ]);
  }
  const key = project.projectKey + ':' + threadId;
  if (creating.has(key)) return reply(ctx, '正在连接会话，请稍候。');
  creating.add(key);
  try {
    await assertPrivateGroup(ctx.channel, ctx.msg.chatId, requireOwner(ctx.controls.cfg));
    if (ctx.remote && !ctx.remote.current()) return;
    const existing = ctx.projectBindings?.findTopicByThread(threadId, project.projectKey);
    if (existing) {
      if (existing.chatId !== ctx.msg.chatId || existing.createdBy !== ctx.msg.senderId)
        return reply(ctx, '无法确认原话题的归属。');
      if (ctx.agent.readHistory && existing.rootMessageId) {
        const shown=await historyFor(ctx.channel).open(ctx,{project,session:threadId,title:name,topic:existing});
        return commandFeedback(ctx, '会话已绑定',shown?
          '已将对话历史发送到原话题「'+name+'」。进入该话题查看和回复。':
          '未能读取历史，请在原工作话题里发送「历史」重试。',[]);
      }
      if (existing.rootMessageId) {
        await ctx.channel.send(existing.chatId, { markdown: '已定位「' + name + '」，回复本话题即可继续。' },
          { replyTo: existing.rootMessageId, replyInThread: true });
      }
      return commandFeedback(ctx, '会话已绑定', '请在本群原话题继续「' + name + '」。', []);
    }
    if (ctx.remote && summary.status === 'active')
      return reply(ctx, '此远程会话仍在运行。点「查看详情」再点「开启同步」可看进度，等任务结束后再继续。');
    await createSessionTopic(ctx, project, threadId, name);
    log.info('private', 'topic-connected');
    const topic=ctx.projectBindings?.findTopicByThread(threadId,project.projectKey);
    if (ctx.agent.readHistory && topic &&
        !await historyFor(ctx.channel).open(ctx,{project,session:threadId,title:name,topic}))
      return reply(ctx,'话题已创建，暂时未能显示历史。请在工作话题内发送「历史」重试。');
  } finally {
    creating.delete(key);
  }
}

async function showArchive(ctx: CommandContext, project: Project, args:string): Promise<void> {
  if (!ctx.agent.listArchivedSessions || !ctx.agent.readArchivedSession) return;
  const cwd = requireTestRoot(project.cwd);
  const all=(await ctx.agent.listArchivedSessions(cwd)).filter(t=>t.status==='archived' && t.cwd===cwd);
  if(args.startsWith('detail ') && ctx.fromCardAction){
    const target=all.find(t=>t.threadId===args.slice(7));
    if(!target) return reply(ctx,'归档列表已变化，请重新发送 /archived。');
    if (ctx.agent.readHistory) {
      const shown=await historyFor(ctx.channel).open(ctx,{project,session:target.threadId,
        title:privateLabel(target.name||target.preview||'归档会话'),archived:true});
      if (!shown) return reply(ctx,'无法读取归档对话，请重新打开归档列表。');
      return;
    }
    const detail=await ctx.agent.readArchivedSession(cwd,target.threadId);
    if(detail.cwd!==cwd || detail.status!=='archived' || detail.threadId!==target.threadId) return;
    const card=sessionDetailCard(projectDisplayName(project)+' · 归档只读',detail) as {elements:object[]};
    card.elements[card.elements.length-1]=choiceRow([{label:'返回归档列表',cmd:'archived'},{label:'查看未归档会话',cmd:'sessions'}]);
    return await sendCommandCard(ctx,card);
  }
  const page=pageNumber(args,all.length);
  const rows=all.slice(page*pageSize,(page+1)*pageSize).map(t=>({
    text:privateLabel(t.name || t.preview || '未命名会话'),
    choices:[{label:'只读查看',cmd:'archived.detail',arg:t.threadId}],
  }));
  return await sendPicker(ctx,args,pickerCard(projectDisplayName(project)+' · '+all.length+' 个归档会话',
    '这里只展示归档记录，不会切换当前会话。如需继续，请先在 Mac 的 Codex 中取消归档。',
    rows,[{label:'返回未归档会话',cmd:'sessions'}],page,all.length,'archived.page'));
}

async function privateSync(ctx: CommandContext, project: Project, args: string): Promise<void> {
  const sync = ctx.sessionSync;
  if (args === 'stop') {
    sync?.stop(ctx.scope);
    return reply(ctx, '已关闭自动刷新。');
  }
  const threadId = currentThread(ctx, project);
  if (!threadId || !sync || !ctx.agent.readSession) return reply(ctx, '请先选择会话或进入已绑定的话题。');
  if (!(await permittedSessions(ctx, project)).some(s => s.threadId === threadId))
    return reply(ctx, '当前项目中找不到此会话。');
  const read = async () => {
    if (currentThread(ctx, project) !== threadId) throw new Error('会话已切换');
    const detail = await ctx.agent.readSession!(threadId);
    if (detail.cwd !== project.cwd || detail.threadId !== threadId || detail.status === 'archived') throw new Error('会话不匹配');
    return detail;
  };
  let cardId = ctx.fromCardAction && isDm(ctx) ? ctx.msg.messageId : undefined;
  const auto = args === 'auto';
  const update = async (detail: import('../project/types').SessionDetail) => {
    if (currentThread(ctx, project) !== threadId) throw new Error('会话已切换');
    if (!isDm(ctx)) await assertPrivateGroup(ctx.channel, ctx.msg.chatId, requireOwner(ctx.controls.cfg));
    const following = auto || sync.isRunning(ctx.scope);
    const card = sessionProgressCard(projectDisplayName(project), detail, following) as { elements: object[] };
    const latest = ctx.taskStore?.latestForScope(ctx.scope);
    const buttons: Choice[] = [{ label: '刷新进度', cmd: 'sync' }];
    if (latest && latest.chatId === ctx.msg.chatId && latest.scope === ctx.scope && latest.cwd === project.cwd &&
        latest.createdBy === ctx.msg.senderId && latest.codexThreadId === threadId &&
        ctx.activeRuns.has(ctx.scope))
      buttons.push({ label: '停止任务', cmd: 'task.stop', arg: latest.taskId });
    buttons.push(following ? { label: '关闭自动刷新', cmd: 'sync.stop' } :
      { label: '开启自动刷新', cmd: 'sync.auto' }, { label: '查看状态', cmd: 'status' });
    card.elements[card.elements.length - 1] = choiceRow(buttons);
    scopedCard(ctx, card);
    if (cardId) {
      await afterCardAck(ctx);
      if (currentThread(ctx, project) !== threadId) return;
      await ctx.channel.updateCard(cardId, card);
    } else {
      const sent = await ctx.channel.send(ctx.msg.chatId, { card },
        { replyTo: ctx.msg.messageId, ...(!isDm(ctx) ? { replyInThread: true } : {}) });
      cardId = sent.messageId;
    }
  };
  const detail = await sync.refresh(read, async data => {
    if (ctx.remote && !ctx.remote.current()) return;
    await update(data);
  });
  if (ctx.remote && !ctx.remote.current()) return;
  const task = ctx.taskStore?.latestForScope(ctx.scope);
  if (task?.codexThreadId === threadId && task.cwd === project.cwd && ctx.taskStore)
    reconcileTaskFromSession(ctx.taskStore, ctx.scope, detail);
  if (auto && cardId) sync.start(ctx.scope, read, update, { intervalMs: 5_000, onError: () => sync.stop(ctx.scope) });
}

// Group actions are scoped by the verified chat binding, independently of the
// owner's current DM selection. Never activate or reuse the DM remote grant.
async function groupRemoteCommand(
  ctx: CommandContext, project: Project, cmd: string, args: string,
): Promise<void> {
  const { cwd, projectKey, hostId } = project;
  const token = routeToken(cwd);
  const chat = ctx.msg.chatId;
  const current = () => {
    const bound = ctx.projectBindings?.findProjectByChat(chat);
    return ctx.msg.chatId === chat && ctx.msg.senderId === requireOwner(ctx.controls.cfg) &&
      ctx.msg.chatType === 'group' && bound?.chatId === chat && bound.cwd === cwd &&
      bound.hostId === hostId && bound.projectKey === projectKey && routeForToken(token) === cwd;
  };
  if (!current()) return;
  const agent = agentForRoute(ctx.agent, cwd);
  if (!agent || agent === ctx.agent) throw new Error('项目没有可用的远程代理');
  const scoped = { ...ctx, agent, remote: { token, current } };
  try {
    await projectCommand(scoped, project, cmd, args);
  } catch (error) {
    if (!current()) return;
    log.warn('private', 'remote-group-command-failed', { cmd });
    const reason = error instanceof Error && error.name === 'RemoteAccessError'
      ? error.message : '服务器会话暂时不可用，请检查服务器连接。';
    if (cmd !== 'sessions') return reply(scoped, reason);
    // A cached title is for display only. Never turn its position into a
    // selectable session ID or retain the prior list for /resume.
    delete picker(ctx).sessions;
    const result = await syncTitles(cwd);
    if (!current()) return;
    const preview = result.titles?.items.slice(0, pageSize).map(privateLabel) ?? [];
    const source = result.status === 'offline' ? '上次同步' : '最近会话';
    const detail = preview.length ? '\n\n' + source + '（仅供预览）\n' + preview.join('\n') : '';
    await sendCommandCard(scoped, projectFeedbackCard(projectDisplayName(project),
      reason + detail, [{ text: '刷新会话', value: { cmd: 'sessions' }, style: 'primary' }]));
  }
}

async function dispatchPrivate(cmd: string, args: string, ctx: CommandContext): Promise<void> {
  const owner = requireOwner(ctx.controls.cfg);
  if (ctx.msg.senderId !== owner) return;
  const dm = isDm(ctx);
  if (dm) {
    if (ctx.scope !== ctx.msg.chatId || ctx.msg.chatType !== 'p2p') return;
  } else {
    const expectedScope = ctx.msg.threadId ? ctx.msg.chatId + ':' + ctx.msg.threadId : ctx.msg.chatId;
    if (ctx.msg.chatType !== 'group' || ctx.chatMode === 'p2p' || ctx.scope !== expectedScope ||
        !ctx.projectBindings?.findProjectByChat(ctx.msg.chatId)) return;
    await assertPrivateGroup(ctx.channel, ctx.msg.chatId, owner);
  }
  try {
    if (cmd === 'panel' && dm) return await panelAction(ctx,args);
    if (cmd === 'help') return reply(ctx, dm
      ? '发「项目」，选主机和项目。' + (ctx.controls.cfg.preferences?.autoAuthorizeCodexProjects === true
        ? '项目自动跟随 Codex，敏感操作仍需审批。' : '新项目请先核对主机和目录，点「授权此项目」。') +
        '点会话标题或「新会话」，在飞书底部直接输入。\n运行时直接发文字补充要求，发「停止」结束任务。\n发「菜单」切换项目、会话和模型，发「历史」重看记录，或用 /sessions 关键词 搜索。\n已启用网页版时，发「网页」配对，发「退出网页」断开。\n/status 查看进度 · /stop 停止任务 · /history stop 暂停同步\n需要独立的项目群时发「项目群」。'
      : '在工作话题里发「历史」查看对话并同步，/history stop 暂停同步。\n发「工作台」打开项目菜单，发「会话」选择已有会话，发「新建话题」开始新任务。在对应话题内回复需求。\n/status 查看状态 · /tasks 任务 · /stop 停止 · /sync 刷新\n切换项目请私聊机器人。');
    if (dm && (cmd === 'projects' || cmd === 'welcome')) return await privateProjects(ctx, args);
    if (dm && cmd === 'sessions' && !args && !ctx.fromCardAction && ['会话','切换会话','查看会话'].includes(ctx.msg.content.trim()))
      return showChat(ctx, {cwd:ctx.workspaces.cwdFor(ctx.scope)});
    if (cmd === 'use' && !ctx.fromCardAction) return await chooseProject(ctx, args, 'numberOrName');
    if (cmd === 'project' && args.startsWith('work ')) return await chooseProject(ctx, args.slice(5), 'work');
    if (cmd === 'project' && args.startsWith('use ')) return await chooseProject(ctx, args.slice(4), 'use');
    if (cmd === 'project' && args.startsWith('open ')) return await chooseProject(ctx, args.slice(5), 'open');
    // Stopping a still-running task must remain possible even if Codex no
    // longer lists the host. Only a typed command can use this shortcut.
    if (dm && cmd === 'stop' && !args && !ctx.fromCardAction) return await handleStop('',ctx);
    if ((cmd==='history'||cmd==='sync') && args==='stop' && !ctx.fromCardAction) {
      const paused=await historyFor(ctx.channel).pause(ctx.scope,ctx.msg.rootId);
      if(dm && cmd==='sync') stopLiveView(ctx.channel);
      const progress=ctx.sessionSync?.stop(ctx.scope);
      if(cmd==='history' && !paused && !progress) return reply(ctx,'当前话题或私聊没有开启历史同步。');
      return reply(ctx,'已停止当前会话的自动同步。');
    }
    if (dm && selectedHost(ctx) !== 'local') refreshRemoteProjects();
    if (dm && cmd === 'model' && (!ctx.fromCardAction || args.startsWith('select ')))
      return await handleDmModel(ctx, args);
    const project = await currentProject(ctx);
    if (!project) {
      if (dm && cmd === 'dm') return reply(ctx, '这条回复已失效，请发送「项目」重新选择。');
      if (dm) return await privateProjects(ctx);
      return reply(ctx, '项目绑定已失效，请在私聊中重新选择项目。');
    }
    if (!dm && (cmd === 'projects' || cmd === 'welcome'))
      return await sendCommandCard(ctx, projectWelcomeCard(project));
    const remote = hostForRoute(project.cwd) !== 'local';
    if (dm && cmd === 'menu' && !args && !ctx.fromCardAction) {
      if (ctx.workspaces.isBrowsing(ctx.scope) || (remote && !ctx.workspaces.remoteEnabled(ctx.scope, project.cwd)))
        return showChat(ctx, { cwd: project.cwd });
      return await openDmMenu(ctx, project);
    }
    if (dm && cmd === 'dm' && ctx.fromCardAction && !ctx.msg.threadId) {
      // Keep completed answers intact. Only the disposable menu can be
      // replaced by the next picker, task list or history reader.
      const menu = args.startsWith('menu ');
      const action = menu ? takeDmAction(ctx, project, args.slice(5)) ?? 'expired'
        : args.startsWith('reply ') ? await handleDmReply(ctx, args.slice(6)) : 'expired';
      if (!action) return;
      if (action === 'expired') return reply(ctx, '这条回复已更新或过期，请发送「菜单」或「历史」。');
      if (action === 'more') return await openDmMenu(ctx, project);
      if (action === 'projects' || action === 'sessions') {
        const target = action === 'sessions' ? project.cwd : undefined;
        return await showChat({ ...ctx, fromCardAction: menu }, { cwd: target, replaceMenu: menu });
      }
      ctx = { ...ctx, cardRoute: routeToken(project.cwd) };
      if (action === 'model') return await handleDmModel(ctx, '', true);
      if (action === 'new' && (ctx.activeRuns.has(ctx.scope) || (ctx.pending && !ctx.pending.idle(ctx.scope))))
        return reply(ctx, '请等待当前任务完成，或发送「停止」。');
      // Reuse the same checked local/SSH commands as the project picker.
      ctx = { ...ctx, panelSource: menu && action !== 'tasks', fromCardAction: menu };
      cmd = action;
      args = '';
      if (remote && menu && action === 'new') {
        cmd = 'remote';
        args = 'action ' + routeToken(project.cwd) + ' new';
      }
    }
    if (cmd==='history' && args.startsWith('nav ')) {
      const result=await historyFor(ctx.channel).navigate(ctx,project,args);
      if(result==='done') return;
      if(result==='more') return await openDmMenu(ctx, project);
      if(result==='expired') return reply(ctx,'这张历史卡已更新或失效。请使用最新卡片，或在原会话中发送「历史」。');
      // A preview never selects a project. Explicit resume uses exactly the
      // same account, host, directory and active-writer checks as the picker.
      if (remote) {cmd='remote';args='action '+routeToken(project.cwd)+' session.open '+result.resume;}
      else {cmd='session';args='open '+result.resume;}
    }
    if ((cmd==='history' && ['', 'current', 'auto'].includes(args)) ||
        (cmd==='sync' && args==='auto' && ctx.agent.readHistory && currentThread(ctx, project))) {
      if (dm && ctx.cardRoute && ctx.cardRoute!==routeToken(project.cwd))
        return reply(ctx,'项目已变更，请在当前会话中发送「历史」。');
      const topic=dm?undefined:projectTopic(ctx.projectBindings!,project,ctx.msg);
      const id=dm?ctx.sessions.resumeFor(ctx.scope,project.cwd):topic?.codexThreadId;
      if (!id) return reply(ctx,'请先点「继续此会话」，或在已开始工作的会话话题内发送「历史」。');
      const agent=remote?agentForRoute(ctx.agent,project.cwd):ctx.agent;
      ctx.sessionSync?.stop(ctx.scope);
      const shown=await historyFor(ctx.channel).open({...ctx,agent},{project,session:id,title:'当前会话',topic});
      if (!shown) return reply(ctx,'历史暂时不可用。请核对会话与连接后重新发送「历史」。');
      return;
    }
    if (dm && ctx.fromCardAction && (
      (ctx.cardRoute && ctx.cardRoute !== routeToken(project.cwd)) ||
      (!remote && (cmd==='new'||cmd==='reset'||(cmd==='session'&&args==='new')) && !ctx.cardRoute)
    )) return reply(ctx,'这张卡片与当前项目不匹配，请在项目面板重新选择。');
    if (dm && !remote) ctx = {...ctx,localRoute:routeToken(project.cwd)};
    if (remote) {
      if (dm && cmd === 'remote' && args.startsWith('page ')) return await viewRemote(ctx, project, args);
      if (cmd === 'remote' && args.startsWith('action ')) {
        const match = /^action (\S+) (sessions(?:\.(?:page|refresh|search|history))?|session\.(?:open|detail|history)|new|sync(?:\.(?:auto|stop))?|status|tasks)(?: (\S+))?$/.exec(args);
        if (!ctx.fromCardAction || !match || match[1] !== routeToken(project.cwd))
          return reply(ctx,'这张卡片属于另一个项目，请重新发送 /sessions。');
        const [verb, sub] = match[2]!.split('.');
        cmd = verb!;
        args = [sub, match[3]].filter(Boolean).join(' ');
      } else if (ctx.fromCardAction && !['task','tasks','sessions','status','sync'].includes(cmd) &&
          !(!dm && ((cmd === 'new' && !args) || (cmd === 'project' && args === 'status')))) {
        return reply(ctx, '此按钮没有绑定当前服务器项目，请重新发送 /sessions。');
      }
      if (cmd === 'sync' && args === 'stop') {
        if (dm) stopLiveView(ctx.channel);
        ctx.sessionSync?.stop(ctx.scope);
        return reply(ctx, '已停止当前卡片的自动同步。');
      }
      if (dm && cmd === 'sync' && (args === '' || args === 'auto') && !currentThread(ctx,project))
        return await viewRemote(ctx,project,args || 'sessions');
    }
    if (cmd === 'stop' && !args) return await handleStop('', ctx);
    if (cmd === 'tasks' && !args && ctx.taskStore) {
      const items = ctx.taskStore.list(Number.MAX_SAFE_INTEGER)
        .filter(t => t.chatId === ctx.msg.chatId && t.cwd === project.cwd && t.createdBy === owner &&
          (!t.projectKey || t.projectKey === project.projectKey)).slice(0, 8);
      return await sendCommandCard(ctx, tasksCard(items, dm ? 'privateDM' : 'privateGroup'));
    }
    if (cmd === 'task' && ctx.taskStore) {
      const [action, id] = args.split(' ');
      const item = id && ctx.taskStore.get(id);
      if (!item || item.chatId !== ctx.msg.chatId || item.cwd !== project.cwd || item.createdBy !== owner ||
          (item.projectKey && item.projectKey !== project.projectKey) || (dm && item.scope !== ctx.scope)) return;
      if (action === 'stop' && (item.scope !== ctx.scope || item.topicId !== ctx.msg.threadId ||
          ctx.taskStore.latestForScope(item.scope)?.taskId !== id))
        return reply(ctx, '该任务需要在对应的话题内停止，请确认当前任务。');
      if (action === 'stop' || action === 'detail') return await handleTask(args, ctx);
    }
    if (!remote) return await projectCommand(ctx,project,cmd,args);
    const creatingThread = (cmd === 'new' && !args) || (cmd === 'session' && args === 'new');
    const opening = cmd === 'session' && ctx.fromCardAction && /^open \S+$/.test(args);
    const changeTarget = creatingThread || opening || cmd === 'resume';
    if (!changeTarget && cmd !== 'sessions' && !(cmd === 'status' && !args) &&
        !(!dm && cmd === 'project' && args === 'status') &&
        !(cmd === 'session' && ctx.fromCardAction && /^(?:detail|history) \S+$/.test(args)) &&
        !(cmd === 'sync' && (args === '' || args === 'auto')))
      return reply(ctx,'服务器项目暂不支持该操作。发送 /sessions 选择会话，或发 /new 新建。');
    if (!dm) return await acknowledgeCard(ctx, groupRemoteCommand(ctx, project, cmd, args));
    return await remoteCommand(ctx,project,changeTarget,scoped => projectCommand(scoped,project,cmd,args));
  } catch {
    log.warn('private', 'command-error', { direct: dm });
    if (!dm) await assertPrivateGroup(ctx.channel, ctx.msg.chatId, owner);
    await reply(ctx, '暂时无法完成该操作，请刷新项目或会话列表后重试。');
  }
}

async function projectCommand(ctx: CommandContext, project: Project, cmd: string, args: string): Promise<void> {
  const dm = isDm(ctx);
  if (cmd === 'welcome') return await handleWelcome('', ctx);
  if (cmd === 'sessions') return await privateSessions(ctx, project, args);
  if (cmd === 'archived') return await showArchive(ctx,project,args);
  if (cmd === 'resume') {
    const list = picker(ctx).sessions;
    if (list?.cwd === project.cwd && list.historyOnly) return reply(ctx,'此列表仅供阅读。请先点「私聊使用」或重新打开可执行的会话列表。');
    const selected = list?.cwd === project.cwd && /^[1-9]\d*$/.test(args) ? list.items[Number(args) - 1] : undefined;
    if (!selected) return await privateSessions(ctx, project, '');
    return await privateSession(ctx, project, 'open ' + selected.threadId);
  }
  if (cmd === 'session' && args !== 'new') return await privateSession(ctx, project, args);
  if (((cmd === 'new' || cmd === 'reset') && !args) || (cmd === 'session' && args === 'new')) {
    if (!dm) {
      if (ctx.remote) await permittedSessions(ctx, project);
      // The first reply starts the Codex session and binds this Feishu topic.
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      return await sendCommandCard(ctx, topicWelcomeCard(project.name, '新会话 · ' + time, project.cwd, projectLocation(project)));
    }
    if (ctx.activeRuns.has(ctx.scope)) return reply(ctx, '请先等待任务完成或发 /stop。');
    const version = ctx.workspaces.selectionVersion(ctx.scope);
    if (ctx.remote) {
      // Verify the selected host and exact directory now. As on the Mac,
      // Codex creates the new thread only when the owner sends a prompt.
      await permittedSessions(ctx, project);
      if (version !== ctx.workspaces.selectionVersion(ctx.scope)) return;
      enableRemote(ctx, project.cwd);
    }
    ctx.pending?.cancel(ctx.scope);
    ctx.sessionSync?.stop(ctx.scope);
    historyFor(ctx.channel).clear(ctx.scope);
    ctx.sessions.clear(ctx.scope);
    ctx.workspaces.setReady(ctx.scope, project.cwd);
    if (ctx.panelSource) {
      if (ctx.agent.readHistory && await historyFor(ctx.channel).open(ctx, {
        project, session: '', title: '新会话', draft: true,
      })) return;
      const list = panelIndex(ctx).get(ctx.msg.messageId)?.list;
      return showChat(ctx, { edit: true, cwd: project.cwd, list, note: '已准备好新会话，直接发送第一条消息即可。' });
    }
    return await commandFeedback(ctx, '已准备新会话', '当前项目为 ' + privateLabel(projectDisplayName(project)) + '，请直接输入需求。', []);
  }
  if (cmd === 'sync' && ['', 'auto', 'stop'].includes(args)) return await privateSync(ctx, project, args);
  if ((cmd === 'status' && !args) || (cmd === 'project' && args === 'status')) {
    const id = currentThread(ctx, project);
    if (!dm && !id) {
      const count = ctx.projectBindings?.topicsForProject(project.projectKey).filter(t =>
        t.chatId === ctx.msg.chatId && t.createdBy === ctx.msg.senderId).length ?? 0;
      return await sendCommandCard(ctx, projectFeedbackCard('Codex · ' + projectDisplayName(project),
        '私人项目群 · 已连接 ' + count + ' 个话题。进入对应话题可查看会话进度。',
        [{ text: '查看会话', value: { cmd: 'sessions' } }, { text: '查看任务', value: { cmd: 'tasks' } }]));
    }
    const current = id ? (await permittedSessions(ctx, project)).find(s => s.threadId === id) : undefined;
    const label = current ? privateLabel(current.name || current.preview || '未命名会话') : '未绑定';
    const state = ctx.activeRuns.has(ctx.scope) ? '执行中'
      : dm && ctx.remote && !ctx.workspaces.remoteEnabled(ctx.scope, project.cwd) ? '只读浏览'
      : current ? sessionStatusText(current.status, current.activeFlags) : '空闲';
    return await sendCommandCard(ctx, projectFeedbackCard('Codex · ' + projectDisplayName(project),
      (dm ? '本人私聊' : '私人项目群') + ' · ' + state + '\n会话 · ' + label,
      [{ text: '查看会话', value: { cmd: 'sessions' } }, { text: '查看任务', value: { cmd: 'tasks' } }]));
  }
  await reply(ctx, '该操作未开放，请发 /help 查看可用命令。');
}

export async function tryHandleCommand(ctx: CommandContext): Promise<boolean> {
  const trimmed = ctx.msg.content.trim();
  const aliases: Record<string, string> = {
    '项目': '/projects', '我的项目': '/projects', '选择项目': '/projects', '项目群': '/projects', '开始': '/projects',
    '会话': '/sessions', '查看会话': '/sessions', '新建': '/session new', '新建会话': '/session new',
    '任务': '/tasks', '查看任务': '/tasks', '任务模板': '/preset',
    '状态': '/status', '当前状态': '/status', '停止': '/stop', '停止任务': '/stop',
    '帮助': '/help', '怎么用': '/help',
    '已归档': '/archived', '归档会话列表':'/archived', '同步': '/sync', '刷新进度': '/sync', '刷新 Codex 进度': '/sync',
  };
  // Thread groups also assign a thread ID to top-level messages. Exact
  // shortcuts in personal groups must still reach the project controls.
  const personal = isPersonal(ctx.controls.cfg);
  if (personal) {
    if (isDm(ctx)) {
      aliases['项目群'] = '/projects groups';
      aliases['切换项目'] = '/projects';
      aliases['切换会话'] = '/sessions';
      aliases['打开项目'] = '/projects';
      aliases['新会话'] = '/new';
      aliases['菜单'] = aliases['更多'] = '/menu';
      aliases['模型'] = aliases['切换模型'] = aliases['推理强度'] = '/model';
    }
    aliases['历史'] = '/history';
    aliases['对话历史'] = '/history';
    aliases['历史对话'] = '/history';
    aliases['查看历史'] = '/history';
    aliases['工作台'] = '/welcome';
    aliases['项目工作台'] = '/welcome';
    aliases['新建话题'] = '/session new';
  }
  const inProjectTopic = !personal && Boolean(
    ctx.msg.threadId && ctx.projectBindings?.findProjectByChat(ctx.msg.chatId),
  );
  const jump = isPersonal(ctx.controls.cfg) && isDm(ctx)
    ? /^项目\s*(?:第\s*)?(\d+)\s*页?$/.exec(trimmed.normalize('NFKC')) : null;
  const hostJump = isPersonal(ctx.controls.cfg) && isDm(ctx)
    ? /^项目\s+(.+)$/.exec(trimmed.normalize('NFKC')) : null;
  const normalized = jump ? '/projects ' + jump[1]
    : hostJump ? '/projects host ' + hostJump[1]
    : inProjectTopic || !Object.hasOwn(aliases, trimmed) ? trimmed : (aliases[trimmed] ?? trimmed);
  if (!normalized.startsWith('/')) return false;
  const parts = normalized.split(/\s+/);
  const cmd = parts[0] ?? '';
  const args = parts.slice(1).join(' ');
  if (isPersonal(ctx.controls.cfg)) {
    await dispatchPrivate(cmd.slice(1), args, ctx);
    return true;
  }
  const h = handlers[cmd];
  if (!h) return false;
  if (isAdminCommand(cmd) && !isAdmin(ctx.controls.cfg, ctx.msg.senderId)) {
    log.info('command', 'admin-deny', {
      cmd,
      sender: ctx.msg.senderId.slice(-6),
    });
    await reply(ctx, '❌ 此命令仅管理员可用。');
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd });
  }
  return true;
}

/** Invoke a named command handler (e.g. from a card button click). */
export async function runCommandHandler(
  name: string,
  args: string,
  ctx: CommandContext,
): Promise<boolean> {
  if (isPersonal(ctx.controls.cfg)) {
    await dispatchPrivate(name, args.trim(), ctx);
    return true;
  }
  const h = handlers[`/${name}`];
  if (!h) return false;
  if (isAdminCommand(name) && !isAdmin(ctx.controls.cfg, ctx.msg.senderId)) {
    log.info('command', 'admin-deny', {
      cmd: name,
      sender: ctx.msg.senderId.slice(-6),
      via: 'card',
    });
    // Card actions can't reply naturally (the `msg` is synthesized); the
    // click is silently denied. The button only renders for users who got
    // the original admin card in the first place, so this is an edge case.
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd: name });
  }
  return true;
}

/**
 * Send a plain markdown reply, swallowing any send error. Used by command
 * handlers where a failed reply shouldn't bubble up and crash the bot —
 * losing the message is better than dying.
 */
async function reply(ctx: CommandContext, markdown: string): Promise<void> {
  try {
    if (isPersonal(ctx.controls.cfg) && !isDm(ctx)) {
      await ctx.channel.send(ctx.msg.chatId, { markdown });
      return;
    }
    await ctx.channel.send(ctx.msg.chatId, { markdown }, { replyTo: ctx.msg.messageId });
  } catch (err) {
    log.fail('command', err, { step: 'reply' });
  }
}

/** In private thread groups edits to a collapsed root can be invisible.
 * Keep the workbench and session topics intact and post menus at the top level. */
async function sendCommandCard(ctx: CommandContext, card: object): Promise<void> {
  if (ctx.remote && !ctx.remote.current()) return;
  scopedCard(ctx, card);
  if (isPersonal(ctx.controls.cfg) && !isDm(ctx)) {
    const sent = await ctx.channel.send(ctx.msg.chatId, { card });
    if (!sent?.messageId) throw new Error('飞书没有返回项目群卡片的消息编号');
    return;
  }
  if (ctx.fromCardAction && !ctx.panelSource) {
    await afterCardAck(ctx);
    if (ctx.remote && !ctx.remote.current()) return;
    try {
      await ctx.channel.updateCard(ctx.msg.messageId, card);
      return;
    } catch (err) {
      log.warn('command', 'card-update-failed', { err: String(err) });
    }
  }
  await ctx.channel.send(ctx.msg.chatId, { card }, { replyTo: ctx.msg.messageId });
}

async function commandFeedback(
  ctx: CommandContext,
  title: string,
  detail: string,
  buttons: Array<{ text: string; value: Record<string, unknown>; style?: 'primary' | 'danger' | 'default' }>,
): Promise<void> {
  if (!ctx.fromCardAction) {
    await reply(ctx, detail);
    return;
  }
  const inProjectChat = Boolean(ctx.projectBindings?.findProjectByChat(ctx.msg.chatId));
  const home = inProjectChat
    ? { text: '返回项目工作台', value: { cmd: 'welcome' } as Record<string, unknown> }
    : { text: '返回项目列表', value: { cmd: 'projects' } as Record<string, unknown> };
  const resultButtons = ctx.msg.threadId ? buttons : [...buttons, home];
  await sendCommandCard(ctx, projectFeedbackCard(title, detail, resultButtons));
}

async function commandProgress(ctx: CommandContext, detail: string): Promise<void> {
  if (!ctx.fromCardAction) return;
  await sendCommandCard(ctx, projectFeedbackCard('正在处理', `↻ ${detail}`));
}

function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return `${homedir()}${p.slice(1)}`;
  return p;
}

async function handleNew(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim();
  if (!trimmed && ctx.fromCardAction && ctx.projectBindings?.findProjectByChat(ctx.msg.chatId))
    return handleSession('new', ctx);

  // /new chat [name]  — spin up a fresh group chat bound to a fresh session
  if (trimmed === 'chat' || trimmed.startsWith('chat ')) {
    const rawName = trimmed === 'chat' ? '' : trimmed.slice(5).trim();
    return handleNewChat(rawName, ctx);
  }

  if (ctx.activeRuns.desktopRunning(ctx.scope)) return reply(ctx, desktopMessages.stop);
  const wasRunning = ctx.activeRuns.interrupt(ctx.scope);
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, wasRunning ? '已中断当前任务并开始新会话。' : '已开始新会话。');
}

async function handleWelcome(_args: string, ctx: CommandContext): Promise<void> {
  const project = ctx.projectBindings?.findProjectByChat(ctx.msg.chatId);
  if (project && ctx.projectBindings && !ctx.fromCardAction) {
    await showProjectWorkbench(ctx.channel, ctx.projectBindings, project);
    return;
  }
  await sendCommandCard(ctx, project ? projectWelcomeCard(project) : welcomeCard());
}

async function handleProjects(args: string, ctx: CommandContext): Promise<void> {
  if (!ctx.projectCatalog || !ctx.projectBindings) {
    await reply(ctx, '当前 Bridge 尚未启用项目模式，请先在配置中将 agentBackend 设置为 codex。');
    return;
  }
  await commandProgress(ctx, '正在读取项目列表，请稍候。');
  const all = await sortProjectsByRecentSession(await ctx.projectCatalog.list(), ctx.agent);
  const onlyBound = args.trim() === 'bound';
  const projects = all
    .map((project) => ({ ...project, chatId: ctx.projectBindings?.projectFor(project.projectKey)?.chatId }))
    .filter((project) => !onlyBound || Boolean(project.chatId));
  const pageArg = args.trim().startsWith('page ') ? args.trim().slice(5) : args.trim();
  const page = pageArg ? Math.max(0, Number.parseInt(pageArg, 10) || 0) : 0;
  await sendCommandCard(ctx, projectsCard(projects, page));
}

/**
 * Project roots do not have a reliable filesystem "last used" timestamp.
 * Codex session activity is the useful recency signal, so keep projects with
 * the newest non-archived session at the top of the picker.
 */
async function sortProjectsByRecentSession(projects: Project[], agent: AgentAdapter): Promise<Project[]> {
  if (agent.listRecentSessions) {
    try {
      const latestByCwd = new Map<string, number>();
      for (const session of await agent.listRecentSessions()) {
        if (session.status === 'archived') continue;
        latestByCwd.set(session.cwd, Math.max(latestByCwd.get(session.cwd) ?? 0, session.updatedAt));
      }
      return projects
        .map((project, index) => ({ project, index, updatedAt: latestByCwd.get(project.cwd) ?? 0 }))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.index - b.index)
        .map(({ project }) => project);
    } catch (err) {
      log.warn('project', 'activity-sort-failed', { err: String(err) });
    }
  }
  if (!agent.listSessions) return projects;
  const ranked = await Promise.all(projects.map(async (project, index) => {
    if (project.pending) return { project, index, updatedAt: 0 };
    try {
      const sessions = await agent.listSessions!(project.cwd);
      const updatedAt = sessions
        .filter((session) => session.status !== 'archived')
        .reduce((latest, session) => Math.max(latest, session.updatedAt), 0);
      return { project, index, updatedAt };
    } catch (err) {
      log.warn('project', 'activity-sort-failed', { cwd: project.cwd, err: String(err) });
      return { project, index, updatedAt: 0 };
    }
  }));
  return ranked
    .sort((a, b) => b.updatedAt - a.updatedAt || a.index - b.index)
    .map(({ project }) => project);
}

async function handleProject(args: string, ctx: CommandContext): Promise<void> {
  const [action, ...rest] = args.trim().split(/\s+/);
  const projectKey = rest.join(' ');
  if (!ctx.projectCatalog || !ctx.projectBindings) {
    await reply(ctx, '当前 Bridge 尚未启用项目模式，请先在配置中将 agentBackend 设置为 codex。');
    return;
  }
  await commandProgress(ctx, '正在处理项目操作，请稍候。');
  if (action === 'sessions') {
    const project = await ctx.projectCatalog.get(projectKey);
    if (!project) return reply(ctx, '没有找到这个项目，请重新打开项目列表。');
    const existing = ctx.projectBindings.projectFor(project.projectKey);
    if (existing?.chatId && existing.chatId !== ctx.msg.chatId) {
      await reply(ctx, '这个项目已经绑定项目群。进入项目群后可直接新建话题开始；需要恢复历史对话时再点击“查看会话”。');
      return;
    }
    await openProject(project.projectKey, ctx);
    return;
  }
  if (action === 'status') {
    const current = ctx.projectBindings.findProjectByChat(ctx.msg.chatId);
    const project = projectKey ? await ctx.projectCatalog.get(projectKey) : current;
    if (!project) return reply(ctx, '没有找到这个项目，请刷新项目列表。');
    const binding = ctx.projectBindings.projectFor(project.projectKey);
    const topicCount = ctx.projectBindings.topicsForProject(project.projectKey).length;
    await commandFeedback(ctx, '项目状态', `项目：**${projectDisplayName(project)}**\n项目群：${binding?.chatId ? '已创建' : '未创建'}\n已绑定话题：${topicCount} 个`, [
      { text: '查看会话', value: { cmd: 'sessions' }, style: 'primary' },
    ]);
    return;
  }
  if (action !== 'open' || !projectKey) return handleProjects('', ctx);
  await openProject(projectKey, ctx);
}

async function openProject(projectKey: string, ctx: CommandContext): Promise<void> {
  if (!ctx.projectCatalog || !ctx.projectBindings) return;
  const project = await ctx.projectCatalog.get(projectKey);
  if (!project) return reply(ctx, '没有找到这个项目，请刷新后重试。');
  const current = ctx.projectBindings.projectFor(projectKey);
  if (current?.chatId) {
    await commandFeedback(ctx, '项目群已存在', '这个项目已经绑定项目群。进入项目群后，直接新建话题并发送需求即可开始 Codex 会话。', [
      { text: '查看会话', value: { cmd: 'project.sessions', arg: projectKey }, style: 'primary' },
    ]);
    return;
  }
  try {
    const isAssistant = project.kind === 'feishu-assistant';
    const created = await createBoundChat({
      channel: ctx.channel,
      name: `Codex · ${project.name}`,
      description: isAssistant
        ? 'Codex 飞书个人助理：Bridge 负责连接与上下文，Codex 负责理解和执行。'
        : `Codex 项目：${project.name}\n路径：${project.cwd}`,
      inviteOpenId: ctx.msg.senderId,
      threadMode: true,
    });
    ctx.projectBindings.registerProjects?.([project]);
    await ctx.projectBindings.bindProject(projectKey, created.chatId);
    const boundProject = ctx.projectBindings.projectFor(projectKey);
    if (boundProject) await showProjectWorkbench(ctx.channel, ctx.projectBindings, boundProject);
    await commandFeedback(ctx, '项目群已创建', `项目：**${projectDisplayName(project)}**\n项目群已经准备好。进入新群后，直接新建话题并发送需求即可开始；“查看会话”用于恢复历史对话。`, [
      { text: '查看会话', value: { cmd: 'project.sessions', arg: projectKey }, style: 'primary' },
    ]);
  } catch (err) {
    await reply(ctx, `创建项目群失败：${err instanceof Error ? err.message : String(err)}\n请确认应用有创建群和话题群权限。`);
  }
}

async function handleSessions(_args: string, ctx: CommandContext): Promise<void> {
  if (!ctx.projectBindings || !ctx.agent.listSessions) {
    await reply(ctx, '当前 Bridge 尚未启用 Codex 项目模式。');
    return;
  }
  const project = ctx.projectBindings.findProjectByChat(ctx.msg.chatId);
  if (!project) {
    await sendCommandCard(ctx, welcomeCard());
    return;
  }
  await commandProgress(ctx, '正在读取会话列表，请稍候。');
  const rawArgs = _args.trim();
  if (rawArgs === 'search' && !ctx.formValue) {
    await sendCommandCard(ctx, sessionSearchCard(projectDisplayName(project)));
    return;
  }
  const searchTerm = rawArgs === 'search'
    ? normalizeFormText(ctx.formValue?.session_search)
    : rawArgs.startsWith('search ') ? rawArgs.slice(7).trim() : undefined;
  if (rawArgs === 'search' && !searchTerm) {
    await sendCommandCard(ctx, sessionSearchCard(projectDisplayName(project)));
    return;
  }
  const cursor = rawArgs.startsWith('page ') ? rawArgs.slice(5).trim() : undefined;
  const page = ctx.agent.listSessionPage
    ? await ctx.agent.listSessionPage(project.cwd, cursor, searchTerm)
    : { sessions: await ctx.agent.listSessions(project.cwd) };
  await sendCommandCard(ctx, sessionsCard(projectDisplayName(project), page.sessions, page.nextCursor));
}

const TASK_PRESETS = [
  {
    id: 'review',
    name: '审查当前改动',
    description: '只检查问题，按严重性给出文件和行号，不直接修改文件。',
    prompt: '请审查当前未提交改动，按严重性列出问题，并给出文件与行号。不要直接修改文件。',
  },
  {
    id: 'test',
    name: '运行相关测试',
    description: '运行最小相关测试集，失败时先定位原因再修复。',
    prompt: '请运行与当前改动相关的最小测试集；如果失败，定位原因并修复，然后汇报测试结果。',
  },
  {
    id: 'check',
    name: '发布前检查',
    description: '检查类型、构建和关键测试，只汇报必要结论。',
    prompt: '请完成发布前检查：类型检查、构建和关键测试。只汇报必要结论；发现问题时修复并说明改动。',
  },
] as const;

async function handleTasks(_args: string, ctx: CommandContext): Promise<void> {
  if (!ctx.taskStore) {
    await reply(ctx, '任务中心尚未启用。');
    return;
  }
  await sendCommandCard(ctx, tasksCard(ctx.taskStore.list(20)));
}

async function handleTask(args: string, ctx: CommandContext): Promise<void> {
  if (!ctx.taskStore) {
    await reply(ctx, '任务中心尚未启用。');
    return;
  }
  const [action, taskId] = args.trim().split(/\s+/, 2);
  const target = taskId ? ctx.taskStore.get(taskId) : ctx.taskStore.latestForScope(ctx.scope);
  if (!target) {
    await reply(ctx, '没有找到这个任务。发送 `/tasks` 查看最近任务。');
    return;
  }
  if (action === 'stop') {
    if (ctx.activeRuns.desktopRunning(target.scope)) return reply(ctx, desktopMessages.stop);
    const stopped = ctx.activeRuns.interrupt(target.scope);
    const remote = target.cwd.startsWith('ssh://');
    if (stopped && !remote) ctx.taskStore.finish(target.taskId, 'cancelled', { summary: '已从飞书停止任务。' });
    // The stream owns the final edit, including any partial answer. A
    // delayed command acknowledgement must never overwrite that edit.
    const turn = dmTurns.get(ctx.channel);
    if (stopped && turn?.taskId === target.taskId && turn.progress?.owns(ctx.msg.messageId)) return;
    await commandFeedback(
      ctx,
      stopped ? '停止请求已发送' : '任务当前不在执行中',
      stopped ? (remote ? remoteStopMessage : '正在停止当前任务。') : `任务状态：${taskStatusLabel(target.status)}。`,
      [{ text: '返回任务', value: { cmd: 'tasks' }, style: 'primary' }],
    );
    return;
  }
  await sendCommandCard(ctx, taskDetailCard(target, !isPersonal(ctx.controls.cfg) || isDm(ctx)));
}

async function handlePreset(args: string, ctx: CommandContext): Promise<void> {
  const [action, presetId] = args.trim().split(/\s+/, 2);
  if (!action) {
    await sendCommandCard(ctx, presetsCard(TASK_PRESETS));
    return;
  }
  if (action !== 'use' || !presetId) {
    await reply(ctx, '用法：`/preset` 查看模板，或 `/preset use review` 使用模板。');
    return;
  }
  const preset = TASK_PRESETS.find((item) => item.id === presetId);
  if (!preset) {
    await reply(ctx, '没有找到这个模板，请发送 `/preset` 查看可用模板。');
    return;
  }
  if (!ctx.msg.threadId || !ctx.pending) {
    await reply(ctx, '请进入一个 Codex 话题后使用任务模板。');
    return;
  }
  if (ctx.activeRuns.has(ctx.scope)) {
    await reply(ctx, '当前任务仍在执行，请等待完成后再使用模板。');
    return;
  }
  const synthetic: NormalizedMessage = {
    // The queued message is internal, but its id is later used as the
    // reply target when the agent run publishes progress and the result.
    // Keep the real Feishu message id from the card action; a generated id
    // is not a valid open_message_id for the Feishu API.
    messageId: ctx.msg.messageId,
    chatId: ctx.msg.chatId,
    chatType: ctx.msg.chatType,
    threadId: ctx.msg.threadId,
    rootId: ctx.msg.rootId,
    senderId: ctx.msg.senderId,
    senderName: ctx.msg.senderName,
    content: preset.prompt,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
  };
  ctx.pending.push(ctx.scope, synthetic);
  await reply(ctx, `已下发“${preset.name}”，稍后会在当前话题执行。`);
}

function taskStatusLabel(status: TaskRecord['status']): string {
  const labels: Record<TaskRecord['status'], string> = {
    queued: '排队中',
    running: '执行中',
    waiting_approval: '等待确认',
    waiting_input: '等待输入',
    succeeded: '已完成',
    failed: '失败',
    cancelled: '已停止',
    stale: '需继续',
  };
  return labels[status];
}

async function handleSession(args: string, ctx: CommandContext): Promise<void> {
  if (!ctx.projectBindings || !ctx.agent.createSession || !ctx.agent.listSessions) {
    await reply(ctx, '当前 Bridge 尚未启用 Codex 项目模式。');
    return;
  }
  const project = ctx.projectBindings.findProjectByChat(ctx.msg.chatId);
  if (!project) return reply(ctx, '当前群还没有绑定项目，请先从“选择项目”开始。');
  await commandProgress(ctx, '正在打开会话并创建话题，请稍候。');
  const action = args.trim();
  let threadId: string;
  let title: string;
  if (action === 'new' || action === '') {
    const created = await ctx.agent.createSession(project.cwd);
    threadId = created.threadId;
    title = created.name ?? '新建会话';
  } else if (action.startsWith('open ')) {
    threadId = action.slice(5).trim();
    const found = (await ctx.agent.listSessions(project.cwd)).find((session) => session.threadId === threadId);
    if (!found) return reply(ctx, '没有找到这个会话，请刷新会话列表。');
    title = found.name ?? found.preview.slice(0, 40) ?? '未命名会话';
  } else if (action.startsWith('detail ')) {
    const threadIdToShow = action.slice(7).trim();
    const found = (await ctx.agent.listSessions(project.cwd)).find((session) => session.threadId === threadIdToShow);
    if (!found) return reply(ctx, '没有找到这个会话。');
    if (!ctx.agent.readSession || !ctx.fromCardAction) {
      return reply(ctx, `会话：**${found.name ?? '未命名'}**\n最近内容：${found.preview}\n状态：${sessionStatusText(found.status, found.activeFlags)}`);
    }
    const detail = await ctx.agent.readSession(threadIdToShow);
    await sendCommandCard(ctx, sessionDetailCard(projectDisplayName(project), detail));
    return;
  } else if (action.startsWith('archive ')) {
    const threadIdToArchive = action.slice(8).trim();
    const found = (await ctx.agent.listSessions(project.cwd)).find((session) => session.threadId === threadIdToArchive);
    if (!found) return reply(ctx, '没有找到这个会话，请刷新会话列表。');
    if (!ctx.agent.archiveSession) return reply(ctx, '当前 Codex 版本不支持归档会话。');
    await ctx.agent.archiveSession(threadIdToArchive);
    await commandFeedback(ctx, '会话已归档', `会话：**${found.name ?? found.preview.slice(0, 40) ?? '未命名会话'}**\n已从未归档列表中移除。`, [
      { text: '撤销归档', value: { cmd: 'session.unarchive', arg: threadIdToArchive }, style: 'primary' },
      { text: '查看会话', value: { cmd: 'sessions' }, style: 'primary' },
    ]);
    return;
  } else if (action.startsWith('unarchive ')) {
    const threadIdToRestore = action.slice(10).trim();
    if (!threadIdToRestore || !ctx.agent.unarchiveSession) return reply(ctx, '当前 Codex 版本不支持撤销归档。');
    let restored: import('../project/types').SessionSummary;
    try {
      restored = await ctx.agent.unarchiveSession(threadIdToRestore);
    } catch (err) {
      await commandFeedback(ctx, '撤销归档失败', operationError(err), []);
      return;
    }
    await commandFeedback(ctx, '已撤销归档', `会话：**${restored.name ?? restored.preview.slice(0, 40) ?? '未命名会话'}**\n已恢复到会话列表。`, [
      { text: '继续此会话', value: { cmd: 'session.open', arg: restored.threadId }, style: 'primary' },
      { text: '查看会话', value: { cmd: 'sessions' } },
    ]);
    return;
  } else if (action === 'review' || action.startsWith('review ')) {
    const target = action.slice(6).trim() || currentTopicThreadId(ctx);
    if (!target) return reply(ctx, '请在已连接的 Codex 话题中发起审查。');
    if (!ctx.agent.reviewSession) return reply(ctx, '当前 Codex 版本不支持自动审查。');
    try {
      await ctx.agent.reviewSession(target);
    } catch (err) {
      await commandFeedback(ctx, '代码审查启动失败', operationError(err), []);
      return;
    }
    await commandFeedback(ctx, '代码审查已启动', 'Codex 正在审查当前未提交改动。完成后可刷新进度查看结果。', [
      { text: '刷新进度', value: { cmd: 'sync' }, style: 'primary' },
    ]);
    return;
  } else if (action === 'compact' || action.startsWith('compact ')) {
    const target = action.slice(7).trim() || currentTopicThreadId(ctx);
    if (!target) return reply(ctx, '请在已连接的 Codex 话题中压缩上下文。');
    if (!ctx.agent.compactSession) return reply(ctx, '当前 Codex 版本不支持上下文压缩。');
    try {
      await ctx.agent.compactSession(target);
    } catch (err) {
      await commandFeedback(ctx, '上下文压缩启动失败', operationError(err), []);
      return;
    }
    await commandFeedback(ctx, '上下文压缩已启动', 'Codex 正在压缩当前会话历史，完成后仍会留在本话题。', [
      { text: '刷新进度', value: { cmd: 'sync' }, style: 'primary' },
    ]);
    return;
  } else if (action === 'fork' || action.startsWith('fork ')) {
    const sourceThreadId = action.slice(4).trim() || currentTopicThreadId(ctx);
    if (!sourceThreadId) return reply(ctx, '请在已连接的 Codex 话题中创建分支会话。');
    if (!ctx.agent.forkSession) return reply(ctx, '当前 Codex 版本不支持分支会话。');
    let forked: import('../project/types').SessionSummary;
    try {
      forked = await ctx.agent.forkSession(sourceThreadId, project.cwd);
    } catch (err) {
      await commandFeedback(ctx, '分支会话创建失败', operationError(err), []);
      return;
    }
    const source = (await ctx.agent.listSessions(project.cwd)).find((session) => session.threadId === sourceThreadId);
    const forkTitle = forked.name?.trim() || `${source?.name?.trim() || '当前会话'} · 分支`;
    await createSessionTopic(ctx, project, forked.threadId, forkTitle);
    return;
  } else {
    return handleSessions('', ctx);
  }

  const existing = ctx.projectBindings.findTopicByThread(threadId);
  if (existing) {
    await commandFeedback(ctx, '会话已经打开', '这个会话已经绑定了一个话题，请继续使用原话题。', [
      { text: '查看会话', value: { cmd: 'sessions' }, style: 'primary' },
    ]);
    return;
  }
  await createSessionTopic(ctx, project, threadId, title);
}

async function createSessionTopic(
  ctx: CommandContext,
  project: Project,
  threadId: string,
  title: string,
): Promise<void> {
  if (!ctx.projectBindings) throw new Error('项目绑定存储未启用');
  const card = scopedCard(ctx, topicWelcomeCard(project.name, title, project.cwd, projectLocation(project)));
  const root = await ctx.channel.send(ctx.msg.chatId, { card });
  if (!root?.messageId) throw new Error('飞书没有返回话题的消息编号');
  // `send()` returns the root message id (`om_...`), while topic messages
  // carry the separate Feishu thread id (`omt_...`). Persist the actual
  // thread id so inbound messages and card actions resolve the same binding.
  const topicId = await lookupMessageThreadId(ctx.channel, root.messageId) ?? root.messageId;
  await ctx.projectBindings.bindTopic({
    chatId: ctx.msg.chatId,
    topicId,
    rootMessageId: root.messageId,
    projectKey: project.projectKey,
    codexThreadId: threadId,
    createdBy: ctx.msg.senderId,
    updatedAt: Date.now(),
  });
  await ctx.projectBindings.flush();
  if (isPersonal(ctx.controls.cfg)) return;
  await commandFeedback(ctx, '话题已创建', `会话：**${title}**\n项目群中已出现以“项目名 · 会话名”命名的新话题。进入该话题后，直接发送需求即可。`, [
    { text: '查看会话', value: { cmd: 'sessions' }, style: 'primary' },
  ]);
}

function currentTopicThreadId(ctx: CommandContext): string | undefined {
  return ctx.msg.threadId
    ? ctx.projectBindings?.findTopic(ctx.msg.chatId, ctx.msg.threadId)?.codexThreadId
    : undefined;
}

function normalizeFormText(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  return text || undefined;
}

function operationError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sessionStatusText(status: string, activeFlags: string[] | undefined): string {
  if (activeFlags?.includes('waitingOnApproval')) return '等待确认';
  if (activeFlags?.includes('waitingOnUserInput')) return '等待输入';
  if (status === 'active') return '执行中';
  if (status === 'archived') return '已归档';
  return '空闲';
}

function truncateText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function handleNewChat(rawName: string, ctx: CommandContext): Promise<void> {
  const sourceCwd = ctx.workspaces.cwdFor(ctx.scope);
  const name = rawName || defaultChatName();

  let created;
  try {
    created = await createBoundChat({
      channel: ctx.channel,
      name,
      inviteOpenId: ctx.msg.senderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reply(ctx, `❌ 创建群失败：${msg}\n\n确认 bot 已开启 \`im:chat\` 权限。`);
    return;
  }

  // Inherit cwd from the originating chat so the new group starts in the
  // same workspace; otherwise it'll fall back to $HOME.
  if (sourceCwd) {
    ctx.workspaces.setCwd(created.chatId, sourceCwd);
  }

  // Welcome the user inside the new group with a hint about how to start.
  const welcome = sourceCwd
    ? `🎉 群已建好，cwd 继承自原群：\`${sourceCwd}\`\n\n@我 + 任意消息开始对话。`
    : '🎉 群已建好。\n\n@我 + 任意消息开始对话。';
  try {
    await ctx.channel.send(created.chatId, { markdown: welcome });
  } catch (err) {
    console.warn('[new-chat] welcome message failed:', err);
  }

  await reply(
    ctx,
    `✓ 已创建群 **${created.name}**，去新群里继续。`,
  );
}

async function handleCd(args: string, ctx: CommandContext): Promise<void> {
  const input = args.trim();
  if (!input) {
    await reply(ctx, '用法：`/cd <绝对路径>` 或 `/cd ~/xxx`');
    return;
  }
  if (!input.startsWith('/') && !input.startsWith('~')) {
    await reply(ctx, '请使用绝对路径，或 `~/xxx` 表示 home 下的子路径。');
    return;
  }
  const absolute = expandTilde(input);
  try {
    const st = await stat(absolute);
    if (!st.isDirectory()) {
      await reply(ctx, `路径不是目录：\`${absolute}\``);
      return;
    }
  } catch {
    await reply(ctx, `路径不存在：\`${absolute}\``);
    return;
  }
  if (getEnforceProjectRootSandbox(ctx.controls.cfg)) {
    const roots = getProjectRoots(ctx.controls.cfg);
    if (roots.length === 0 || !(await isWithinProjectRoots(absolute, roots))) {
      await reply(ctx, '安全策略不允许切换到项目根目录之外的路径，请先配置 `preferences.projectRoots`。');
      return;
    }
  }
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, absolute);
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, `✓ 已切换 cwd 到 \`${absolute}\`\n（session 已重置）`);
}

async function handleWs(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/);
  const sub = parts[0] ?? '';
  const name = parts.slice(1).join(' ').trim();
  switch (sub) {
    case '':
    case 'list':
      return handleWsList(ctx);
    case 'save':
      return handleWsSave(name, ctx);
    case 'use':
      return handleWsUse(name, ctx);
    case 'remove':
    case 'rm':
      return handleWsRemove(name, ctx);
    default:
      await reply(ctx, '用法：`/ws [list|save <name>|use <name>|remove <name>]`');
  }
}

async function handleWsList(ctx: CommandContext): Promise<void> {
  const named = ctx.workspaces.listNamed();
  const currentCwd = ctx.workspaces.cwdFor(ctx.scope);
  const card = workspacesCard(currentCwd, named);
  await ctx.channel.send(ctx.msg.chatId, { card }, { replyTo: ctx.msg.messageId });
}

async function handleWsSave(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws save <name>`');
    return;
  }
  const cwd = ctx.workspaces.cwdFor(ctx.scope);
  if (!cwd) {
    await reply(ctx, '当前 chat 未设置 cwd，先用 `/cd` 设置再保存。');
    return;
  }
  ctx.workspaces.saveNamed(name, cwd);
  await reply(ctx, `✓ 工作空间已保存：\`${name}\` → ${cwd}`);
}

async function handleWsUse(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws use <name>`');
    return;
  }
  const cwd = ctx.workspaces.getNamed(name);
  if (!cwd) {
    await reply(ctx, `未找到工作空间：\`${name}\``);
    return;
  }
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, cwd);
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, `✓ 已切换到 \`${name}\` (${cwd})\n（session 已重置）`);
}

async function handleWsRemove(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws remove <name>`');
    return;
  }
  if (!ctx.workspaces.removeNamed(name)) {
    await reply(ctx, `未找到工作空间：\`${name}\``);
    return;
  }
  await reply(ctx, `✓ 已删除工作空间：\`${name}\``);
}

async function handleStatus(_args: string, ctx: CommandContext): Promise<void> {
  const project = ctx.projectBindings?.findProjectByChat(ctx.msg.chatId);
  if (project) {
    const topic = ctx.msg.threadId ? ctx.projectBindings?.findTopic(ctx.msg.chatId, ctx.msg.threadId) : undefined;
    await sendCommandCard(ctx, statusCard({
        cwd: project.cwd,
        sessionId: topic?.codexThreadId,
        sessionStale: false,
        agentName: ctx.agent.displayName,
        scope: 'project',
        chatMode: ctx.chatMode,
        projectName: project.name,
        sessionTitle: topic ? '已绑定会话' : undefined,
        hideInternalIds: true,
      }));
    return;
  }
  const cwd = ctx.workspaces.cwdFor(ctx.scope) ?? homedir();
  const sess = ctx.sessions.getRaw(ctx.scope);
  const card = statusCard({
    cwd,
    sessionId: sess?.sessionId,
    sessionStale: Boolean(sess && sess.cwd !== cwd),
    agentName: ctx.agent.displayName,
    scope: ctx.scope,
    chatMode: ctx.chatMode,
  });
  await sendCommandCard(ctx, card);
}

async function handleSync(args: string, ctx: CommandContext): Promise<void> {
  const binding = ctx.msg.threadId ? ctx.projectBindings?.findTopic(ctx.msg.chatId, ctx.msg.threadId) : undefined;
  if (!binding || !ctx.agent.readSession || !ctx.projectBindings || !ctx.sessionSync) {
    await reply(ctx, '当前消息不在已连接的 Codex 话题中，请进入对应话题后再刷新。');
    return;
  }
  const project = ctx.projectBindings.projectFor(binding.projectKey);
  if (!project) {
    await reply(ctx, '没有找到这个话题绑定的项目，请重新打开项目列表。');
    return;
  }

  const autoMode = args.trim() === 'auto';
  const stopMode = args.trim() === 'stop';
  if (stopMode) ctx.sessionSync.stop(ctx.scope);

  const update = async (detail: import('../project/types').SessionDetail): Promise<void> => {
    const running = ctx.sessionSync?.isRunning(ctx.scope) ?? false;
    const card = sessionProgressCard(projectDisplayName(project), detail, running);
    if (ctx.fromCardAction) {
      await ctx.channel.updateCard(ctx.msg.messageId, card);
    } else {
      await ctx.channel.send(ctx.msg.chatId, { card }, { replyTo: ctx.msg.messageId, replyInThread: true });
    }
  };
  const read = async (): Promise<import('../project/types').SessionDetail> => {
    const current = ctx.msg.threadId ? ctx.projectBindings?.findTopic(ctx.msg.chatId, ctx.msg.threadId) : undefined;
    if (!current) throw new Error('话题绑定已不存在');
    return ctx.agent.readSession!(current.codexThreadId);
  };

  try {
    const detail = await ctx.sessionSync.refresh(read, update);
    reconcileTaskFromSession(ctx.taskStore, ctx.scope, detail);
    if (autoMode) {
      ctx.sessionSync.start(ctx.scope, read, update, {
        intervalMs: 5_000,
        onError: (error) => log.warn('session-sync', 'poll-failed', { scope: ctx.scope, error: String(error) }),
      });
      await update(detail);
    }
  } catch (error) {
    log.fail('session-sync', error, { scope: ctx.scope });
    await reply(ctx, `同步 Codex 进度失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function reconcileTaskFromSession(
  taskStore: JsonTaskStore | undefined,
  scope: string,
  detail: import('../project/types').SessionDetail,
): void {
  const task = taskStore?.latestForScope(scope);
  if (!task) return;
  if (!taskStore) return;
  const status = detail.activeFlags?.includes('waitingOnApproval')
    ? 'waiting_approval'
    : detail.activeFlags?.includes('waitingOnUserInput')
      ? 'waiting_input'
      : detail.status === 'active'
        ? 'running'
        : task.status;
  taskStore.update(task.taskId, {
    codexThreadId: detail.threadId,
    status,
    summary: detail.preview,
    stage: status === 'running' ? 'Codex 会话执行中' : undefined,
  });
}

const remoteStopMessage = '已请求中断当前服务器任务。如果连接中断，请在服务器上的 Codex 核对任务状态。';

async function handleStop(_args: string, ctx: CommandContext): Promise<void> {
  if (ctx.activeRuns.desktopRunning(ctx.scope)) return reply(ctx, desktopMessages.stop);
  const cancelled = ctx.pending?.cancel(ctx.scope).length ?? 0;
  const ok = ctx.activeRuns.interrupt(ctx.scope);
  if (cancelled && !ok) return reply(ctx,'已取消尚未开始的任务。');
  const remote = isPersonal(ctx.controls.cfg) && (isDm(ctx) ? selectedHost(ctx) !== 'local'
    : ctx.projectBindings?.findProjectByChat(ctx.msg.chatId)?.cwd.startsWith('ssh://'));
  log.info('command', 'stop', { interrupted: ok });
  await commandFeedback(
    ctx,
    ok ? '停止请求已发送' : '当前没有执行中的任务',
    ok ? (remote ? remoteStopMessage : '正在等待 Codex 停止当前任务。')
      : isPersonal(ctx.controls.cfg) && !isDm(ctx)
      ? '当前话题没有执行中的任务。请在对应的话题内发送 /stop 或点进度卡上的「停止任务」。'
      : '当前聊天没有正在执行的任务。',
    [{ text: '刷新进度', value: { cmd: 'sync' }, style: 'primary' }],
  );
}

async function handleTimeout(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim().toLowerCase();
  const globalMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const globalMinutes = globalMs ? Math.round(globalMs / 60_000) : 0;
  const formatGlobal = (): string =>
    globalMinutes > 0 ? `${globalMinutes} 分钟` : '未启用';

  // /timeout — show effective value + source
  if (!trimmed) {
    const scopeMinutes = ctx.sessions.getIdleTimeoutMinutes(ctx.scope);
    const usage =
      '\n\n用法:\n- `/timeout 15` 当前 session 设 15 分钟\n- `/timeout off` 当前 session 关闭探活\n- `/timeout default` 清除 session 覆盖,回退全局\n\n_注:`/new` 会清掉当前 session 的覆盖,回到全局_';
    if (scopeMinutes !== undefined) {
      const effective =
        scopeMinutes > 0 ? `${scopeMinutes} 分钟` : '已关闭（当前 session）';
      await reply(ctx, `⏱ 当前 session 探活:${effective}\n全局默认:${formatGlobal()}${usage}`);
      return;
    }
    await reply(ctx, `⏱ 当前 session 探活:跟随全局(${formatGlobal()})${usage}`);
    return;
  }

  if (trimmed === 'default') {
    const cleared = ctx.sessions.clearIdleTimeoutOverride(ctx.scope);
    log.info('command', 'timeout-clear', { scope: ctx.scope, cleared });
    await reply(
      ctx,
      cleared
        ? `✅ 已清除 session 覆盖,回退到全局(${formatGlobal()})。`
        : `当前 session 本来就没设过覆盖,跟随全局(${formatGlobal()})。`,
    );
    return;
  }

  if (trimmed === 'off' || trimmed === '0') {
    ctx.sessions.setIdleTimeoutMinutes(ctx.scope, 0);
    log.info('command', 'timeout-off', { scope: ctx.scope });
    await reply(ctx, '✅ 已关闭当前 session 的探活。');
    return;
  }

  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 1 || n > 120) {
    await reply(ctx, '❌ 用法:`/timeout <1-120>` / `/timeout off` / `/timeout default`');
    return;
  }
  ctx.sessions.setIdleTimeoutMinutes(ctx.scope, n);
  log.info('command', 'timeout-set', { scope: ctx.scope, minutes: n });
  await reply(ctx, `✅ 当前 session 探活已设为 ${n} 分钟。`);
}

async function handlePs(_args: string, ctx: CommandContext): Promise<void> {
  const live = readAndPrune();
  log.info('command', 'ps', { count: live.length });
  if (live.length === 0) {
    await reply(ctx, '当前没有 bot 在运行(理论上不可能,你正在跟其中之一对话…)');
    return;
  }

  const rows: string[] = [
    '| # | ID | Bot | 启动 |',
    '|---|---|---|---|',
  ];
  for (const [idx, e] of live.entries()) {
    const ago = formatAgo(Date.now() - new Date(e.startedAt).getTime());
    const me = e.id === ctx.controls.processId ? ' ← 当前正在回复' : '';
    const bot = e.botName ? `${e.botName} (\`${e.appId}\`)` : `\`${e.appId}\``;
    rows.push(`| ${idx + 1} | \`${e.id}\`${me} | ${bot} | ${ago} |`);
  }
  const body = [
    `🧭 **当前有 ${live.length} 个 bot 在运行**`,
    '',
    rows.join('\n'),
    '',
    '用 `/exit <id|#>` 关掉某一个;`/exit ' + ctx.controls.processId + '` 关掉正在回复你的这个 bot。',
  ].join('\n');
  await reply(ctx, body);
}

async function handleExit(args: string, ctx: CommandContext): Promise<void> {
  const target = args.trim();
  if (!target) {
    await reply(
      ctx,
      '用法:`/exit <id|#>` —— `id` 是 `/ps` 显示的短 id,`#` 是序号。\n' +
        `当前正在回复你的是 \`${ctx.controls.processId}\`。`,
    );
    return;
  }
  const entry = resolveTarget(target);
  if (!entry) {
    await reply(ctx, `❌ 没找到匹配的 bot:\`${target}\`。发 \`/ps\` 看可选目标。`);
    return;
  }

  // Targeting ourselves — graceful disconnect + process.exit(0) via controls.
  if (entry.id === ctx.controls.processId) {
    log.info('command', 'exit-self', { id: entry.id });
    await reply(ctx, `👋 即将关闭当前 bot \`${entry.id}\`,再见。`);
    // Detach to give the reply send a chance to complete before we tear
    // down. controls.exit() awaits disconnect then process.exit().
    void (async () => {
      await new Promise((r) => setTimeout(r, 300));
      await ctx.controls.exit().catch(() => {});
    })();
    return;
  }

  // Targeting another process — SIGTERM and report back. We can't easily
  // wait for it to die without blocking the command handler; trust the
  // target's own signal handler to unregister + exit.
  log.info('command', 'exit-other', { id: entry.id, pid: entry.pid });
  try {
    process.kill(entry.pid, 'SIGTERM');
  } catch (err) {
    await reply(ctx, `❌ 关掉 bot \`${entry.id}\` 失败:${(err as Error).message}`);
    return;
  }
  // Brief grace before reporting.
  await new Promise((r) => setTimeout(r, 500));
  const stillAlive = isAlive(entry.pid);
  if (stillAlive) {
    await reply(
      ctx,
      `📨 已请求关闭 \`${entry.id}\`,但还在收尾。再发 \`/ps\` 复查一下。`,
    );
  } else {
    await reply(ctx, `✓ 已关闭 bot \`${entry.id}\`。`);
  }
}

function formatAgo(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s 前`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m 前`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h 前`;
  return `${Math.floor(ms / 86_400_000)}d 前`;
}

async function handleReconnect(_args: string, ctx: CommandContext): Promise<void> {
  log.info('command', 'reconnect');
  await reply(ctx, '⏳ 正在重连…');
  try {
    await ctx.controls.restart();
    log.info('command', 'reconnect-ok');
  } catch (err) {
    log.fail('command', err, { step: 'reconnect' });
    await reply(ctx, `❌ 重连失败:${err instanceof Error ? err.message : String(err)}`);
  }
}

const DOCTOR_INSTRUCTIONS = `你是 feishu-omp-bridge 的诊断助理。下面会给你两段输入:
1. 用户的故障描述
2. 最近的运行日志(JSON line 格式,旧→新)

日志字段含义:
- ts: ISO 时间戳
- level: info | warn | error
- phase: 模块阶段。常见值: ws(WebSocket), intake(消息入站), queue(去抖队列), flush(批处理), media(附件下载), prompt(prompt 组装), session(会话), agent(OMP 子进程), card(卡片渲染), comment(文档评论), cardAction(卡片回调), command(斜杠命令), sdk(飞书 SDK 内部)
- event: enter | exit | transition | fail | 各 phase 自定义事件
- traceId: 同一逻辑操作的串联 ID(同一条消息的多个日志会共享)
- chatId: 飞书聊天 ID(用 chatId 反查相关日志)

回复严格三段,markdown 标题用二级:

## 可能原因
1-3 条最有可能的原因,每条带具体日志的时间戳或 traceId 引用。

## 关键日志片段
3-5 条最重要的日志,直接贴 JSON 行原文,后跟一行说明为什么重要。

## 建议下一步
1-3 条具体可执行的动作(检查 X / 重启 Y / 等待 Z 之类)。

如果日志里没有任何相关线索,直接说"日志不足以判断,建议:"再列动作。回复要直接,不寒暄。`;

function buildDoctorPrompt(description: string, logs: string): string {
  const desc = description.trim() || '(用户没写描述,自行从日志找最显眼的异常。)';
  return `${DOCTOR_INSTRUCTIONS}

---

用户故障描述:
${desc}

最近的运行日志:
\`\`\`
${logs}
\`\`\``;
}

async function handleDoctor(args: string, ctx: CommandContext): Promise<void> {
  log.info('command', 'doctor', {
    hasDescription: args.trim().length > 0,
    chatMode: ctx.chatMode,
  });
  // Killing any in-flight run on this chat — /doctor is a "I'm stuck" call.
  ctx.activeRuns.interrupt(ctx.scope);

  const rawLogs = await readRecentLogs({ maxBytes: 60_000 });
  if (!rawLogs.trim()) {
    await ctx.channel.send(
      ctx.msg.chatId,
      { text: '没有找到日志文件 — bridge 可能刚启动或日志目录不可写。' },
      { replyTo: ctx.msg.messageId },
    );
    return;
  }
  // Scrub identifying / credential material before the logs (a) reach
  // model provider via the agent prompt, and (b) end up in any card payload
  // Lark may cache server-side.
  const logs = sanitizeLogsForDoctor(rawLogs);

  // In group / topic chats other members would see the result card. Ack
  // in-channel, deliver the actual analysis privately to the operator's
  // open_id (Lark auto-opens the p2p chat with the bot).
  const isP2p = ctx.chatMode === 'p2p';
  if (!isP2p) {
    await reply(ctx, '🔍 已收到诊断请求，分析结果将私信发给你。');
  }

  const prompt = buildDoctorPrompt(args, logs);
  const run = ctx.agent.run({
    prompt,
    cwd: homedir(),
    stopGraceMs: getAgentStopGraceMs(ctx.controls.cfg),
  });
  const handle = ctx.activeRuns.register(ctx.scope, run);

  try {
    if (isP2p) {
      // Streaming card path — operator is the only viewer in p2p.
      await ctx.channel.stream(
        ctx.msg.chatId,
        {
          card: {
            initial: renderCard(initialState),
            producer: async (ctrl) => {
              let state: RunState = initialState;
              const flush = (): Promise<void> => ctrl.update(renderCard(state));
              for await (const evt of handle.run.events) {
                if (handle.interrupted) break;
                // /doctor runs are session-less: skip 'system' so we don't
                // persist a doctor's sessionId over the user's real session.
                if (evt.type === 'system') continue;
                if (evt.type === 'usage') {
                  if (evt.costUsd !== undefined) {
                    log.info('agent', 'usage', { step: 'doctor', costUsd: Number(evt.costUsd.toFixed(4)) });
                  }
                  continue;
                }
                state = reduce(state, evt);
                await flush();
                // Don't wait for stdout to close — OMP can have a brief
                // post-terminal cleanup tail, which would leave the for-await stuck.
                if (state.terminal !== 'running') break;
              }
              state = handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
              await flush();
              await handle.run.stop();
            },
          },
        },
        { replyTo: ctx.msg.messageId },
      );
    } else {
      // Group / topic: buffer to completion, then DM the final card to the
      // operator. No live streaming — the group should see nothing past the
      // ack reply above.
      let state: RunState = initialState;
      for await (const evt of handle.run.events) {
        if (handle.interrupted) break;
        if (evt.type === 'system') continue;
        if (evt.type === 'usage') {
          if (evt.costUsd !== undefined) {
            log.info('agent', 'usage', { step: 'doctor', costUsd: Number(evt.costUsd.toFixed(4)) });
          }
          continue;
        }
        state = reduce(state, evt);
        if (state.terminal !== 'running') break;
      }
      state = handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
      await handle.run.stop();
      // Send a one-shot interactive card by open_id. Lark routes it to the
      // user's p2p chat with the bot (auto-creates it if needed); other
      // group members never see this payload.
      await ctx.channel.rawClient.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: ctx.msg.senderId,
          msg_type: 'interactive',
          content: JSON.stringify(renderCard(state)),
        },
      });
    }
  } catch (err) {
    log.fail('command', err, { step: 'doctor' });
  } finally {
    ctx.activeRuns.unregister(ctx.scope, run);
  }
}

async function handleHelp(_args: string, ctx: CommandContext): Promise<void> {
  const card = helpCard();
  await ctx.channel.send(ctx.msg.chatId, { card }, { replyTo: ctx.msg.messageId });
}

// ─── /account ─────────────────────────────────────────────────────────────

async function handleAccount(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showCurrent(ctx);
    case 'change':
      return showForm(ctx);
    case 'submit':
      return submitAccount(ctx);
    case 'cancel':
      return cancelAccount(ctx);
    default:
      await reply(ctx, '用法：`/account` 或 `/account change`');
  }
}

async function showCurrent(ctx: CommandContext): Promise<void> {
  // Current-status card has only a [更换凭据] button — never updated in-place,
  // so an inline card is sufficient (and avoids creating a managed card we'd
  // never re-touch).
  const card = accountCurrentCard({
    appId: ctx.controls.cfg.accounts.app.id,
    botName: ctx.channel.botIdentity?.name,
    tenant: ctx.controls.cfg.accounts.app.tenant,
  });
  await ctx.channel.send(ctx.msg.chatId, { card }, { replyTo: ctx.msg.messageId });
}

async function showForm(ctx: CommandContext): Promise<void> {
  const card = accountFormCard({ initialTenant: ctx.controls.cfg.accounts.app.tenant });
  if (ctx.fromCardAction) {
    await recallMessage(ctx, ctx.msg.messageId);
  }
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card);
}

async function cancelAccount(ctx: CommandContext): Promise<void> {
  // Cancel = remove the form card. No follow-up message.
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
}

// Lark's client holds a local "form just submitted" state for a short
// window after the click that overrides any cardkit.card.update we issue.
// We always wait at least this long before flipping the form card to its
// terminal (success/failure) state. Empirically ~1s is enough; less than
// that and the update gets reverted to the form's pre-submit state.
const FORM_SETTLE_MS = 1000;

async function submitAccount(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const appId = String(fv.app_id ?? '').trim();
  const appSecret = String(fv.app_secret ?? '').trim();
  const tenant = (fv.tenant === 'lark' ? 'lark' : 'feishu') as TenantBrand;

  const formMsgId = ctx.msg.messageId;
  const channel = ctx.channel;
  const configPath = ctx.controls.configPath;
  const restart = ctx.controls.restart;

  // CRITICAL: detach the work from the cardAction handler. Lark's client
  // keeps the form locked while the handler is pending — if we await the
  // 2s settle window inline, the lock holds, and the moment we return the
  // client snaps the card back to its cached form state (overwriting any
  // update we made). Returning immediately lets the lock release; the
  // delayed updateManagedCard then sticks.
  const chatId = ctx.msg.chatId;
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    // Success path: in-place update. The card never accepts another submit
    // (success card has no form), so this is fine.
    const finishSuccess = async (card: object): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, card).catch((err) =>
        console.warn('[account] form update failed:', err),
      );
      forgetManagedCard(formMsgId);
    };

    // Failure path: leave the old form card as a static "❌ 校验失败" record
    // (in-place update to a non-form card so it stops responding to clicks),
    // then post a fresh managed form card below for retry. We can't reuse
    // the original card_id for the retry form because Lark's client locks
    // form interactions on it once submitted — even a re-rendered form on
    // the same card_id no longer fires cardActions.
    const finishFailure = async (errorMessage: string): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, accountFailureCard(errorMessage))
        .catch((err) => console.warn('[account] mark old form failed:', err));
      forgetManagedCard(formMsgId);
      // Don't prefill the secret on retry — pre-filled secrets can get
      // echoed back into the card payload and may persist in Lark's
      // server-side card cache. Keep appId prefilled (non-sensitive).
      const retry = accountFormCard({
        initialTenant: tenant,
        prefillAppId: appId,
      });
      await sendManagedCard(channel, chatId, retry).catch((err) =>
        console.warn('[account] post retry form failed:', err),
      );
    };

    if (!appId || !appSecret) {
      await finishFailure('App ID 或 App Secret 为空');
      return;
    }

    const result = await validateAppCredentials(appId, appSecret, tenant);
    if (!result.ok) {
      await finishFailure(result.reason ?? 'unknown');
      return;
    }

    // Encrypted-at-rest path: store the plaintext secret in the AES keystore,
    // and write config.json with an exec-provider SecretRef instead of the
    // raw secret. lark-cli's `config bind --source lark-channel` reads the
    // same SecretRef and goes through the exec protocol to retrieve the
    // plaintext into its own OS keychain — no plaintext on disk.
    let newCfg: AppConfig;
    try {
      newCfg = await buildEncryptedAccountConfig(
        appId,
        tenant,
        ctx.controls.cfg.preferences,
      );
      await setSecret(secretKeyForApp(appId), appSecret);
      await saveConfig(newCfg, configPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await finishFailure(`保存凭据失败：${msg}`);
      return;
    }

    await finishSuccess(accountSuccessCard({ appId, botName: result.botName, tenant }));

    // Give the user 1.5s to read the success state before we tear down the
    // WS and reconnect with new credentials.
    setTimeout(() => {
      void restart().catch((err) => {
        console.error('[account] restart failed:', err);
        process.exit(1);
      });
    }, 1500);
  })();
}

async function recallMessage(ctx: CommandContext, messageId: string): Promise<void> {
  try {
    await ctx.channel.rawClient.im.v1.message.delete({
      path: { message_id: messageId },
    });
  } catch (err) {
    console.warn('[recall failed]', err);
  }
}

// ────────────── /config — preferences form ──────────────

async function handleConfig(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showConfigForm(ctx);
    case 'submit':
      return submitConfig(ctx);
    case 'cancel':
      return cancelConfig(ctx);
    default:
      await reply(ctx, '用法:`/config`');
  }
}

async function showConfigForm(ctx: CommandContext): Promise<void> {
  const ms = getRunIdleTimeoutMs(ctx.controls.cfg);
  const access = ctx.controls.cfg.preferences?.access ?? {};
  const card = configFormCard({
    messageReply: getMessageReplyMode(ctx.controls.cfg),
    showToolCalls: getShowToolCalls(ctx.controls.cfg),
    maxConcurrentRuns: getMaxConcurrentRuns(ctx.controls.cfg),
    runIdleTimeoutMinutes: ms ? Math.round(ms / 60_000) : 0,
    requireMentionInGroup: getRequireMentionInGroup(ctx.controls.cfg),
    allowedUsers: (access.allowedUsers ?? []).join(', '),
    allowedChats: (access.allowedChats ?? []).join(', '),
    admins: (access.admins ?? []).join(', '),
  });
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card);
}

async function cancelConfig(ctx: CommandContext): Promise<void> {
  if (ctx.fromCardAction) {
    const formMsgId = ctx.msg.messageId;
    void (async () => {
      await new Promise((r) => setTimeout(r, FORM_SETTLE_MS));
      await updateManagedCard(ctx.channel, formMsgId, configCancelledCard()).catch((err) =>
        log.warn('command', 'config-cancel-update-failed', { err: String(err) }),
      );
      forgetManagedCard(formMsgId);
    })();
  }
}

async function submitConfig(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const rawReply = String(fv.message_reply ?? '').trim();
  const messageReply: MessageReplyMode =
    rawReply === 'markdown' || rawReply === 'text' || rawReply === 'card'
      ? (rawReply as MessageReplyMode)
      : 'card';
  const rawTools = String(fv.show_tool_calls ?? '').trim();
  const showToolCalls = rawTools !== 'hide';
  // Parse max_concurrent_runs; invalid input falls back to current value.
  const rawMaxCC = String(fv.max_concurrent_runs ?? '').trim();
  const parsedMaxCC = Number(rawMaxCC);
  const maxConcurrentRuns =
    Number.isFinite(parsedMaxCC) && parsedMaxCC >= 1
      ? Math.min(50, Math.floor(parsedMaxCC))
      : getMaxConcurrentRuns(ctx.controls.cfg);
  // Parse run_idle_timeout_minutes. 0 disables; otherwise clamp 1-120.
  // Empty string keeps current value.
  const rawIdle = String(fv.run_idle_timeout_minutes ?? '').trim();
  const currentIdleMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const currentIdleMinutes = currentIdleMs ? Math.round(currentIdleMs / 60_000) : 0;
  let runIdleTimeoutMinutes: number;
  if (rawIdle === '') {
    runIdleTimeoutMinutes = currentIdleMinutes;
  } else {
    const parsedIdle = Number(rawIdle);
    if (!Number.isFinite(parsedIdle) || parsedIdle < 0) {
      runIdleTimeoutMinutes = currentIdleMinutes;
    } else if (parsedIdle === 0) {
      runIdleTimeoutMinutes = 0;
    } else {
      runIdleTimeoutMinutes = Math.min(120, Math.max(1, Math.floor(parsedIdle)));
    }
  }
  // Parse require_mention_in_group. Empty / unexpected keeps current.
  const rawRequireMention = String(fv.require_mention_in_group ?? '').trim();
  let requireMentionInGroup: boolean;
  if (rawRequireMention === 'yes') requireMentionInGroup = true;
  else if (rawRequireMention === 'no') requireMentionInGroup = false;
  else requireMentionInGroup = getRequireMentionInGroup(ctx.controls.cfg);

  // Parse access lists. Comma-separated; trim each, drop empties, dedupe.
  // Empty list = unrestricted (back-compat).
  const parseList = (raw: unknown): string[] => {
    return [...new Set(
      String(raw ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )];
  };
  const allowedUsers = parseList(fv.allowed_users);
  const allowedChats = parseList(fv.allowed_chats);
  const admins = parseList(fv.admins);

  // Self-lockout guard: if the submitter sets a non-empty admins list that
  // doesn't include themselves, they immediately lose the ability to reopen
  // /config. Refuse the submit and tell them what's wrong.
  if (admins.length > 0 && !admins.includes(ctx.msg.senderId)) {
    log.warn('command', 'config-lockout-refused', {
      kind: 'admins',
      sender: ctx.msg.senderId.slice(-6),
      proposedAdmins: admins.length,
    });
    await reply(
      ctx,
      `❌ 拒绝提交:你设置了非空的管理员列表,但其中不包含你自己的 open_id (\`${ctx.msg.senderId}\`)。这会立即把你自己锁出 /config。请把自己的 open_id 加进去再提交。`,
    );
    return;
  }

  // Symmetrical guard for chat allowlist: if the submitter restricts chats
  // but the chat they're currently in isn't on the list, every message
  // (including the next /config) is silently dropped at intake. Common
  // mistake: filling in *another* chat's id and forgetting the current one.
  //
  // Skipped for p2p: `allowedChats` is group-only (see intakeMessage), so
  // submitting from a DM never locks the submitter out regardless of the
  // chat list contents. Using `chatMode` not `msg.chatType` because card
  // submissions arrive with a synthesized msg that always has chatType='p2p'.
  if (
    ctx.chatMode !== 'p2p' &&
    allowedChats.length > 0 &&
    !allowedChats.includes(ctx.msg.chatId)
  ) {
    log.warn('command', 'config-lockout-refused', {
      kind: 'chats',
      currentChat: ctx.msg.chatId.slice(-6),
      proposedChats: allowedChats.length,
    });
    await reply(
      ctx,
      `❌ 拒绝提交:你设置了非空的群白名单,但其中不包含当前会话的 chat_id (\`${ctx.msg.chatId}\`)。提交后这个会话的消息会被 intake 静默丢弃,bot 不再响应。要么把当前 chat_id 加进白名单,要么清空"群白名单"留待空(=所有会话都响应)。`,
    );
    return;
  }

  const formMsgId = ctx.msg.messageId;
  const channel = ctx.channel;
  const configPath = ctx.controls.configPath;

  // Detach: same reason as account submit — Lark's client locks the form
  // while the cardAction handler is running. Wait out FORM_SETTLE_MS *after*
  // returning so the in-place card update sticks.
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    // In-place mutation — the cfg object is shared by reference with
    // runAgentBatch's reads, so this takes effect on the next message.
    ctx.controls.cfg.preferences = {
      ...(ctx.controls.cfg.preferences ?? {}),
      messageReply,
      // Mark the messageReply value as living in the new (post-0.1.27)
      // semantic — `text` now means real plain text, not the lightweight
      // markdown card. Set unconditionally on every submit so a user who
      // explicitly picks any option gets out of the legacy-coerce path.
      messageReplyMigrated: true,
      showToolCalls,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      // Empty arrays serialize fine but read identically to omitted ones
      // (isUserAllowed / isAdmin both treat length===0 as unrestricted).
      access: {
        allowedUsers,
        allowedChats,
        admins,
        ...(ctx.controls.cfg.preferences?.access?.projectUsers
          ? { projectUsers: ctx.controls.cfg.preferences.access.projectUsers }
          : {}),
      },
    };

    try {
      await saveConfig(ctx.controls.cfg, configPath);
    } catch (err) {
      log.fail('command', err, { step: 'config.save' });
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, configCancelledCard()).catch(() => {});
      forgetManagedCard(formMsgId);
      return;
    }

    log.info('command', 'config-saved', {
      messageReply,
      showToolCalls,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      allowedUsersCount: allowedUsers.length,
      allowedChatsCount: allowedChats.length,
      adminsCount: admins.length,
    });
    await waitForSettle();
    await updateManagedCard(
      channel,
      formMsgId,
      configSavedCard({
        messageReply,
        showToolCalls,
        maxConcurrentRuns,
        runIdleTimeoutMinutes,
        requireMentionInGroup,
        allowedUsers: allowedUsers.join(', '),
        allowedChats: allowedChats.join(', '),
        admins: admins.join(', '),
      }),
    ).catch((err) =>
      log.warn('command', 'config-save-update-failed', { err: String(err) }),
    );
    forgetManagedCard(formMsgId);
  })();
}
