import { randomUUID } from 'node:crypto';
import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { agentForRoute } from '../agent/codex/for-route';
import type { AgentAdapter } from '../agent/types';
import type { ActiveRuns } from '../bot/active-runs';
import type { PendingQueue } from '../bot/pending-queue';
import { visibleReply, type RunState } from '../card/run-state';
import type { Controls } from '../commands';
import { getAgentBackend, isProjectAllowed, isUserAllowed } from '../config/schema';
import { requireOwner } from '../private-test';
import type { ProjectCatalog } from '../project/catalog';
import { hostForRoute, keyForRoute, refreshRemoteProjects, requireRoute, routeForToken, routeToken } from '../project/routes';
import type { SessionSummary } from '../project/types';
import type { CardTurn } from '../session/history';
import type { SessionStore } from '../session/store';
import type { JsonTaskStore } from '../task/store';
import type { WorkspaceStore } from '../workspace/store';
import { MobileError } from './server';

interface Dependencies {
  agent: AgentAdapter;
  controls: Controls;
  catalog: ProjectCatalog;
  activeRuns: ActiveRuns;
  taskStore: JsonTaskStore;
  pending: PendingQueue;
  workspaces: WorkspaceStore;
  sessions: SessionStore;
  direct(chat: string): boolean;
  submit(message: NormalizedMessage, turn: CardTurn): void;
}

interface Job {
  id: string;
  project: string;
  session?: string;
  prompt: string;
  status: string;
  reply: string;
  plan?: string[];
  changes?: string;
  hasDiff?: boolean;
  waiting?: boolean;
  desktop?: boolean;
  turnId?: string;
  finished: boolean;
  notice?: string;
  adjustments: string[];
}

function field(value: unknown, limit = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0'))
    throw new MobileError('输入格式不正确，请检查后重试。');
  return value.trim();
}

function readable(items: SessionSummary[], cwd: string) {
  return items.filter(s => s.cwd === cwd && s.status !== 'archived' && !s.parentThreadId)
    .sort((a,b) => b.updatedAt - a.updatedAt);
}

// One owner, one DM execution lane. Browsing never changes that lane.
// Only an explicit send may rebind it, after rechecking the live project
// and the server's writable session index.
export class MobileDesk {
  private job?: Job;
  private taskId?: string;
  private diff = '';
  private binding?: { version?: symbol; grant?: symbol };
  private readonly requests = new Set<string>();
  private readonly cursors = new Map<string, { project: string; session: string; value: string }>();
  private reader?: { project: string; agent: AgentAdapter; models?: import('../agent/types').AgentModel[] };
  private closed = false;
  constructor(private deps: Dependencies) {}

  close() {
    this.closed = true;
    this.diff = '';
    this.job = undefined;
    this.cursors.clear();
    void this.reader?.agent.closeHistory?.().catch(() => {});
  }

  async handle(chat: string, messageId: string, action: string, data: Record<string, unknown>, current: () => boolean) {
    const { controls, catalog, workspaces, sessions, activeRuns, pending, taskStore } = this.deps;
    const owner = requireOwner(controls.cfg);
    const guard = () => {
      if (this.closed || !current() || !this.deps.direct(chat) || !isUserAllowed(controls.cfg, owner) ||
          owner !== requireOwner(controls.cfg) || getAgentBackend(controls.cfg) !== 'codex')
        throw new MobileError('连接已失效，请重新配对。');
    };
    guard();
    if (action === 'ping') return {ok:true};
    if (action === 'projects') {
      const projects = await catalog.list();
      guard();
      const selected = workspaces.cwdFor(chat);
      const items = projects.filter(p => isProjectAllowed(controls.cfg, p.projectKey, owner) &&
        keyForRoute(p.cwd) === p.projectKey).map(p => ({
          id: routeToken(p.cwd), name: p.name, host: hostForRoute(p.cwd), pending: !!p.pending,
          selected: p.cwd === selected, session: p.cwd === selected && !p.pending ? sessions.resumeFor(chat,p.cwd) : undefined,
        }));
      return { projects: items };
    }
    // A desktop writer owns its turn. Never report a local interrupt as
    // having stopped it, even if a client still shows the old controls.
    if ((action === 'stop' || action === 'steer') && this.job?.desktop &&
        !this.job.finished && data.id === this.job.id)
      throw new MobileError('本轮由 Mac 执行，请在 Mac 上补充指令或停止。');
    // Stop must remain available if SSH or the desktop registry has gone away.
    if (action === 'stop') {
      const job = this.job;
      if (!job || job.finished || data.id !== job.id || !this.taskId ||
          taskStore.latestForScope(chat)?.taskId !== this.taskId || !activeRuns.has(chat) || !activeRuns.interrupt(chat))
        throw new MobileError('任务已结束或尚未连接。');
      job.status = '已请求停止';
      return { ok:true };
    }
    if (action === 'activity' && !this.job) return {job:null};
    const project = field(action === 'activity' ? this.job?.project : data.project);
    const cwd = routeForToken(project);
    const check = () => {
      guard();
      if (!cwd || !refreshRemoteProjects() || routeForToken(project) !== cwd || requireRoute(cwd) !== cwd ||
          !isProjectAllowed(controls.cfg, keyForRoute(cwd), owner)) throw new MobileError('项目已变更，请在飞书重新核对授权。');
    };
    if (!cwd) throw new MobileError('项目已变更，请刷新列表。');
    check();
    if (action === 'activity') return {job:this.job};
    if (action === 'diff') {
      const job = this.job;
      if (!job?.hasDiff || job.id !== data.id || job.project !== project || !job.session || job.session !== data.session)
        throw new MobileError('本轮改动已失效。');
      return { diff:this.diff.slice(0,65536).replace(/[\ud800-\udbff]$/, ''), truncated:this.diff.length > 65536 };
    }
    if (action === 'steer') {
      const job = this.job, task = taskStore.latestForScope(chat);
      const text = field(data.prompt, 6000);
      if (!job || job.finished || job.id !== data.id || job.project !== project || !job.session ||
          !task || task.taskId !== this.taskId || task.status !== 'running' || task.createdBy !== owner ||
          task.cwd !== cwd || task.chatId !== chat || task.topicId || task.codexThreadId !== job.session ||
          workspaces.isBrowsing(chat) || workspaces.cwdFor(chat) !== cwd || !this.binding ||
          this.binding.version !== workspaces.selectionVersion(chat) ||
          (cwd.startsWith('ssh://') && (!this.binding.grant || this.binding.grant !== workspaces.remoteGrant(chat, cwd))) ||
          sessions.resumeFor(chat,cwd) !== job.session || !activeRuns.has(chat))
        throw new MobileError('当前任务无法接收补充指令。');
      this.once(data.requestId);
      if (!await activeRuns.submitPrompt(chat,'steer',text).catch(() => false))
        throw new MobileError('未能确认补充指令，请检查任务进度。');
      job.adjustments.push(text);
      guard();
      return {ok:true};
    }

    const version = workspaces.selectionVersion(chat);
    const item = await catalog.get(keyForRoute(cwd));
    check();
    if (!item || item.pending || item.cwd !== cwd || item.projectKey !== keyForRoute(cwd) ||
        (item.hostId ?? 'local') !== hostForRoute(cwd)) throw new MobileError('请先在飞书授权该项目。');
    if (this.reader?.project !== project) {
      void this.reader?.agent.closeHistory?.().catch(() => {});
      const agent = agentForRoute(this.deps.agent, cwd);
      if (cwd.startsWith('ssh://') && agent === this.deps.agent) throw new MobileError('远程连接不可用。');
      this.reader = {project, agent};
    }
    const reader = this.reader;
    const { agent } = reader;
    if (action === 'sessions') {
      let items: SessionSummary[], readOnly = false;
      try { items = await agent.listSessions!(cwd); }
      catch (err) {
        if (!cwd.startsWith('ssh://') || !agent.listHistorySessions || !(err instanceof Error) ||
            err.name !== 'RemoteAccessError' || !/沙箱|权限配置/.test(err.message)) throw err;
        check();
        items = await agent.listHistorySessions(cwd);
        readOnly = true;
      }
      check();
      return {readOnly, sessions:readable(items,cwd).map(s => ({
        id:s.threadId, title:(s.name || s.preview || '未命名会话').slice(0,120),
        active:s.status === 'active', updated:s.updatedAt, branch:s.gitBranch,
      }))};
    }
    if (action === 'models') {
      const models = await agent.listModels?.(cwd) ?? [];
      check();
      reader.models = models;
      return {models};
    }
    if (action === 'history') {
      const session = field(data.session);
      const cursor = data.cursor === undefined ? undefined : this.cursors.get(field(data.cursor));
      if (data.cursor !== undefined && (!cursor || cursor.project !== project || cursor.session !== session))
        throw new MobileError('分页已过期，请刷新会话。');
      const page = await agent.readHistory!(cwd, session, cursor?.value);
      check();
      if (page.cwd !== cwd || page.threadId !== session || page.status === 'archived')
        throw new MobileError('会话已变更，请重新选择。');
      let next: string | undefined;
      if (page.nextCursor) {
        // Polling the latest page shouldn't evict the user's older pages.
        for (const [id, saved] of this.cursors) {
          if (saved.project === project && saved.session === session && saved.value === page.nextCursor) {
            next = id;
            break;
          }
        }
        if (!next) {
          if (this.cursors.size >= 256) this.cursors.delete(this.cursors.keys().next().value!);
          next = randomUUID();
          this.cursors.set(next, {project,session,value:page.nextCursor});
        }
      }
      return {turns:page.turns, next, active:page.status === 'active'};
    }
    if (action !== 'send') throw new MobileError('未知操作。');
    const prompt = field(data.prompt, 6000);
    const session = data.session === undefined ? undefined : field(data.session);
    const model = data.model === undefined ? undefined : field(data.model);
    const effort = data.effort === undefined ? undefined : field(data.effort);
    if (model || effort) {
      // SSH also revalidates on its execution connection. Reuse the visible
      // menu here to avoid opening an extra connection for explicit choices.
      const choices = (cwd.startsWith('ssh://') && reader.models) || await agent.listModels?.(cwd);
      const choice = choices?.find(m => m.model === model);
      check();
      if (!choice || (effort && !choice.efforts.includes(effort))) throw new MobileError('模型选项已变化，请重新选择。');
    }
    const list = readable(await agent.listSessions!(cwd),cwd);
    check();
    if (session && !list.some(s => s.threadId === session && s.status === 'idle'))
      throw new MobileError('会话正在使用或已移除，请刷新后重试。');
    if (version !== workspaces.selectionVersion(chat) || !pending.idle(chat) || activeRuns.has(chat) ||
        (this.job && !this.job.finished)) throw new MobileError('私聊中有其他操作，请确认当前会话后重试。');
    this.once(data.requestId);
    const host = hostForRoute(cwd);
    workspaces.selectHost(chat,host);
    workspaces.browse(chat,cwd);
    if (host !== 'local') workspaces.enableRemote(chat,cwd);
    if (session) sessions.set(chat,session,cwd);
    else sessions.clear(chat);
    workspaces.setReady(chat,cwd);
    const selection = workspaces.selectionVersion(chat);
    this.binding = {version:selection, grant:workspaces.remoteGrant(chat,cwd)};
    const job: Job = {id:randomUUID(), project, session, prompt, status:'正在连接…', reply:'', adjustments:[], finished:false};
    this.job = job;
    this.taskId = undefined;
    this.diff = '';
    const valid = () => {
      try {
        check();
        return this.job === job && !job.finished && selection === workspaces.selectionVersion(chat);
      } catch { return false; }
    };
    const message: NormalizedMessage = {
      chatId:chat, chatType:'p2p', senderId:owner, messageId, rawContentType:'text', content:prompt,
      resources:[], mentions:[], mentionAll:false, mentionedBot:false, createTime:Date.now(),
    };
    const turn: CardTurn = {
      web:true, model, effort, current:valid, ready:async () => valid(),
      onTurnDiff: diff => {
        if (this.job !== job || job.finished) return;
        job.hasDiff = !!diff;
        this.diff = diff.slice(0, 65537);
      },
      bind: id => { if (!job.finished && this.job === job) job.session = id; },
      progress: (taskId, status, state) => {
        if (this.job !== job || job.finished || (this.taskId && this.taskId !== taskId)) return;
        this.taskId = taskId;
        if (!job.desktop) job.status = status;
        if (state) this.update(job,state);
      },
      finish: async (notice, answer) => {
        if (job.finished) return;
        job.finished = true;
        job.waiting = false;
        job.notice = notice;
        if (answer) job.reply = answer;
      },
    };
    try { this.deps.submit(message,turn); }
    catch {
      job.finished = true;
      throw new MobileError('会话已变化，未能提交任务。请重新检查项目。');
    }
    return {job};
  }

  private once(value: unknown) {
    const key = field(value, 96);
    if (this.requests.has(key)) throw new MobileError('已收到这条请求，请查看进度。');
    if (this.requests.size >= 1024) this.requests.delete(this.requests.values().next().value!);
    this.requests.add(key);
  }

  private update(job: Job, state: RunState) {
    const relay = state.ui.statuses['Mac 接续'];
    if (relay) {
      job.desktop = true;
      job.status = relay;
      job.turnId ??= state.ui.statuses['Mac 轮次'];
    }
    job.waiting = !job.desktop && state.footer === 'waiting_input';
    job.plan = state.ui.widgets['执行计划']?.lines;
    job.changes = state.ui.statuses['代码改动'];
    job.reply = visibleReply(state);
  }
}
