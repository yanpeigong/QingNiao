import type { HistoryPage, HistoryTurn } from '../../project/types';
import { liveAccess } from '../../project/access';
import { attachDesktopThread, desktopProject } from '../../project/desktop-membership';
import { dialogue, HISTORY_PAGE_SIZE, inProgress, legacyDialogue } from './history';
import { REMOTE_PROFILE, RemoteAccessError, type RemoteEndpoint } from './remote-endpoint';
import { requireTestRoot, serverOptionsFor, PROJECT_ROOTS } from '../../private-test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { log } from '../../core/logger';
import type { AgentModel } from '../types';
import { turnModel, visibleModel } from './models';
import { desktopMessages, type DesktopHandoff } from './desktop-queue';

export class ActiveWriterError extends RemoteAccessError {
  constructor(readonly threadId: string) { super(desktopMessages.conflict); }
}

export interface JsonRpcNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcServerRequest extends JsonRpcNotification {
  id: string | number;
}

interface JsonRpcResponse {
  id: string | number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

type NotificationHandler = (message: JsonRpcNotification) => void;
type ServerRequestHandler = (message: JsonRpcServerRequest) => void;

type Params = Record<string, unknown>;
type LocalThread = {
  id: string;
  name?: string | null;
  cwd: string;
  projectId?: string | null;
  forkedFromId?: string | null;
  path?: string | null;
  status?: { type?: string };
  source?: unknown;
  archived?: boolean;
  environments?: Array<{environmentId: string; cwd: string; runtimeWorkspaceRoots?: string[]}> | null;
  attachedToThreadId?: string | null;
  parentThreadId?: string | null;
  ephemeral?: boolean;
  historyMode?: string;
  turns?: unknown[];
  turnCount?: number;
  updatedAt?: number;
};
type ThreadResult = {
  thread: LocalThread;
  cwd: string;
  runtimeWorkspaceRoots: string[];
  approvalPolicy: string;
  approvalsReviewer: string;
  activePermissionProfile?: {id?: string};
  sandbox?: {type: string; networkAccess?: boolean; writableRoots?: string[]};
};
type ListResult = { data: LocalThread[]; nextCursor?: string | null };
const USER_SOURCES = ['cli', 'vscode', 'appServer'];

function checkedCwd(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('项目不在本机授权范围内。');
  return requireTestRoot(value);
}

function availableRoots(): string[] {
  const available = liveAccess()?.approvedLocalRoots() ?? PROJECT_ROOTS.filter((root) => {
    try { return checkedCwd(root) === root; } catch { return false; }
  });
  if (!available.length) throw new Error('本机没有可用的授权项目。');
  return available;
}

function permittedThread(thread: LocalThread, roots: string[], archived = false): boolean {
  return !!thread?.id && roots.includes(thread.cwd) &&
    (archived
      ? thread.archived !== false && (thread.archived === true || !!thread.path?.includes('/archived_sessions/'))
      : !thread.archived && !thread.path?.includes('/archived_sessions/')) &&
    typeof thread.source === 'string' && USER_SOURCES.includes(thread.source) &&
    (!thread.environments?.length || thread.environments.every((env) =>
      env.environmentId === 'local' && env.cwd === thread.cwd &&
      (!env.runtimeWorkspaceRoots || env.runtimeWorkspaceRoots.every((dir) => dir === thread.cwd))));
}

function directHistory(thread: LocalThread): boolean {
  return thread.attachedToThreadId == null && thread.parentThreadId == null && !thread.ephemeral;
}

function privatePolicy(cwd: string, remote?: RemoteEndpoint) {
  return {
    cwd, runtimeWorkspaceRoots: [cwd], permissions: remote ? REMOTE_PROFILE : 'bridge_private',
    approvalPolicy: 'on-request', approvalsReviewer: 'user',
  };
}

export class CodexAppServerClient {
  private readonly binary: string;
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private initialized = false;
  private starting?: Promise<void>;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private readonly notifications = new Set<NotificationHandler>();
  private readonly serverRequests = new Set<ServerRequestHandler>();

  // Only an app-server response that confirmed our policy can enable a turn.
  private readonly ready = new Map<string, {cwd: string; token?: string}>();
  private readonly fresh = new Set<string>();

  private readonly disconnectHandlers = new Set<() => void>();
  private ended = false;
  private sandboxVerified = false;

  constructor(binary = 'codex', readonly privateTest = false, readonly remote?: RemoteEndpoint) {
    this.binary = binary;
    if (remote && !privateTest) throw new Error('远程项目必须使用私人权限。');
  }

  onDisconnect(fn:()=>void) {
    this.disconnectHandlers.add(fn);
    return ()=>this.disconnectHandlers.delete(fn);
  }

  private root(value:unknown):string {
    if (!this.remote) return checkedCwd(value);
    if (value!==this.remote.root) throw new RemoteAccessError('远程目录不匹配。');
    return this.remote.root;
  }

  // A directory may be replaced and authorized again while a session or an
  // approval card is still open. Never reuse the old handle for its replacement.
  private recheck(cwd: string, token?: string) {
    if (this.remote) return this.remote.verify();
    const access = liveAccess();
    if (!access) { checkedCwd(cwd); return; }
    if (!token || access.require(cwd, token).host !== 'local')
      throw new Error('项目授权已变化，请重新选择。');
  }

  private readyCwd(threadId: string): string {
    const ready = this.ready.get(threadId);
    if (!ready) throw new Error('请重新选择会话。');
    this.recheck(ready.cwd, ready.token);
    return ready.cwd;
  }

  private async checkAccount() {
    if(!this.remote) return;
    this.remote.verify();
    this.remote.verifyAccount(await this.requestBeforeInitialized('account/read',{refreshToken:false}));
  }

  private async checkSandbox(cwd:string) {
    if (!this.remote || this.sandboxVerified) return;
    // An ephemeral empty thread proves that this host can enforce the
    // write-root, network and approval policy before enabling DM execution.
    const opened=await this.openLocal('thread/start',{ephemeral:true,threadSource:'user',serviceName:'feishu_codex_bridge'},cwd);
    this.ready.delete(opened.thread.id);
    this.fresh.delete(opened.thread.id);
    this.sandboxVerified=true;
  }

  async isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn(this.binary, ['--version'], { stdio: 'ignore' });
      child.once('error', () => resolve(false));
      child.once('exit', (code) => resolve(code === 0));
    });
  }

  async ensureStarted(): Promise<void> {
    if (this.remote && this.ended) throw new RemoteAccessError('SSH 已断开，无法确认远程执行状态。请核对服务器后再试，任务不会自动重发。');
    if (this.initialized) return;
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    if (!this.privateTest) return this.rpc<T>(method, params);
    await this.ensureStarted();
    return this.privateRequest(method, (params ?? {}) as Params) as Promise<T>;
  }

  // A model picker is read-only. Scope it to the selected host without a
  // thread, a sandbox probe, or a shared cross-project catalog.
  async listModels(cwd: string): Promise<AgentModel[]> {
    const root = this.privateTest ? this.root(cwd) : undefined;
    const token = root && !this.remote ? liveAccess()?.token(root) : undefined;
    if (root) this.recheck(root, token);
    await this.ensureStarted();
    const models = new Map<string, AgentModel>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      await this.checkAccount();
      if (root) this.recheck(root, token);
      const page: { data: unknown[]; nextCursor?: string | null } = await this.rpc('model/list', {
        limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}),
      });
      await this.checkAccount();
      if (root) this.recheck(root, token);
      if (!Array.isArray(page?.data)) throw new Error('无法读取模型列表。');
      for (const item of page.data) {
        const entry = visibleModel(item);
        if (entry && !models.has(entry.model)) models.set(entry.model, entry);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (typeof cursor !== 'string' || !cursor || seen.has(cursor) || !page.data.length)
          throw new Error('模型列表分页无效。');
        seen.add(cursor);
      }
    } while (cursor);
    return [...models.values()];
  }

  // Archive access has dedicated read-only entry points. The ordinary request
  // path cannot select an archive by passing extra parameters to a write RPC.
  async listArchived(cwd: string, cursor?: string): Promise<ListResult> {
    if (this.remote || !this.privateTest) throw new Error('归档浏览仅在私人版可用。');
    return this.listLocal({cwd: checkedCwd(cwd), cursor}, undefined, true);
  }

  async readArchived(cwd: string, threadId: string): Promise<{thread: LocalThread}> {
    if (this.remote || !this.privateTest || !threadId) throw new Error('缺少可用的归档会话。');
    const thread = await this.existing(threadId, checkedCwd(cwd), true);
    return this.readLocal(thread, true);
  }

  // Isolated index for browsing. The ordinary request('thread/list') also
  // verifies a writable sandbox, which must never run for a history lookup.
  async listRemoteHistoryPage(cwd: string, cursor?: string): Promise<ListResult> {
    if (!this.privateTest || !this.remote) throw new RemoteAccessError('仅可浏览已授权服务器上的会话。');
    const root = this.root(cwd);
    this.remote.verify();
    await this.ensureStarted();
    await this.checkAccount();
    const page = await this.listLocal({cwd:root, cursor});
    await this.checkAccount();
    this.remote.verify();
    return {data:page.data.filter(directHistory), nextCursor:page.nextCursor};
  }

  // Dedicated read-only route. In particular, a missing rollout cannot trigger
  // thread/resume, and turn/item RPCs are never exposed to card callbacks.
  async readHistory(cwd: string, threadId: string, cursor?: string, archived = false): Promise<HistoryPage> {
    if (!this.privateTest || !threadId || (archived && this.remote))
      throw new Error('该会话不支持历史浏览。');
    const root = this.root(cwd);
    const token = !this.remote ? liveAccess()?.token(root) : undefined;
    this.remote?.verify();
    await this.ensureStarted();
    await this.checkAccount();
    const thread = await this.existing(threadId, root, archived);
    if (!directHistory(thread)) throw new Error('不能读取其他会话的附属记录。');
    const turns: HistoryTurn[] = [];
    let nextCursor: string | undefined;
    let active = thread.status?.type === 'active';
    if (thread.historyMode === 'paginated') {
      const seen = new Set<string>();
      nextCursor = cursor;
      do {
        this.recheck(root, token);
        if (nextCursor !== undefined) {
          if (!nextCursor || seen.has(nextCursor)) throw new Error('历史分页位置无效。');
          seen.add(nextCursor);
        }
        // Summary leaves out intermediate visible assistant messages.
        const limit = HISTORY_PAGE_SIZE - turns.length;
        const page: {data: unknown[]; nextCursor?: string | null} = await this.rpc('thread/turns/list', {
          threadId, cursor:nextCursor, deferImages:true, sortDirection:'desc', limit, itemsView:'full',
        });
        if (!Array.isArray(page.data) || page.data.length > limit ||
            (page.nextCursor != null && (typeof page.nextCursor !== 'string' || !page.nextCursor ||
              seen.has(page.nextCursor) || !page.data.length))) throw new Error('历史分页数据不完整。');
        if (nextCursor === undefined) active ||= inProgress(page.data[0]);
        for (const item of page.data) {
          const turn = dialogue(item);
          if (turn.messages.length) turns.unshift(turn);
        }
        nextCursor = page.nextCursor ?? undefined;
      } while (turns.length < HISTORY_PAGE_SIZE && nextCursor);
    } else {
      const {thread: loaded} = await this.readLocal(thread, archived);
      if (!Array.isArray(loaded.turns) || !directHistory(loaded)) throw new Error('无法读取历史轮次。');
      const page = legacyDialogue(loaded.turns, cursor);
      active ||= inProgress(loaded.turns.at(-1));
      turns.push(...page.turns);
      nextCursor = page.nextCursor;
    }
    // Recheck the owning account and directory after a potentially slow page.
    await this.checkAccount();
    const current = await this.listLocal({cwd:root,limit:1},threadId,archived);
    this.recheck(root, token);
    if (!current.data[0] || !directHistory(current.data[0]))
      throw new Error('会话授权或目录已变化，已停止读取。');
    return {
      cwd:root, threadId, turns, ...(nextCursor ? {nextCursor} : {}),
      status:archived ? 'archived' : active ? 'active' : 'idle',
      updatedAt: typeof thread.updatedAt === 'number' ? thread.updatedAt * 1000 : 0,
    };
  }

  private async listLocal(params: Params, onlyId?: string, archived = false): Promise<ListResult> {
    const roots = this.remote ? [this.root(params.cwd ?? this.remote.root)] :
      params.cwd === undefined ? availableRoots() : [checkedCwd(params.cwd)];
    const access = !this.remote ? liveAccess() : undefined;
    const tokens = access && roots.map(root => access.token(root));
    const result = await this.rpc<ListResult>('thread/list', {
      cwd: roots.length === 1 ? roots[0] : roots, archived,
      sourceKinds: USER_SOURCES, modelProviders: [], currentAccountOnly: true, useStateDbOnly: true,
      sortKey: 'updated_at', sortDirection: 'desc', limit: params.limit ?? 100,
      ...(onlyId ? { includedThreadIds: [onlyId] } : {}),
      ...(params.cursor ? { cursor: params.cursor } : {}),
      ...(params.searchTerm ? { searchTerm: params.searchTerm } : {}),
    });
    if (access && tokens) {
      const current = new Set(access.approvedLocalRoots());
      if (roots.some((root, i) => !current.has(root) || access.token(root) !== tokens[i]))
        throw new Error('项目授权已变化，请刷新会话列表。');
    }
    const data = result.data.filter(t => (!onlyId || t.id === onlyId) && (!this.remote || !t.attachedToThreadId) && permittedThread(t, roots, archived));
    if (archived) {
      // Revoke stale in-process handles if the desktop archived a loaded thread.
      for (const t of data) {
        this.ready.delete(t.id);
        this.fresh.delete(t.id);
      }
    }
    return {data, nextCursor: result.nextCursor};
  }

  // Restrict the DB lookup before any rollout is read. Check both the indexed
  // cwd and the actual thread's cwd, including immediately before resuming.
  private async existing(id: string, requested?: unknown, archived = false): Promise<LocalThread> {
    const cwd = requested === undefined ? this.remote?.root : this.root(requested);
    const { data } = await this.listLocal({ cwd, limit: 1 }, id, archived);
    const indexed = data[0];
    if (!indexed) throw new Error(archived ? '该项目下未找到相应归档会话。' : '会话未在已授权的本地项目中找到，可能已归档。');
    const root = this.root(indexed.cwd);
    const token = !this.remote ? liveAccess()?.token(root) : undefined;
    const { thread } = await this.rpc<{thread: LocalThread}>('thread/read', {threadId: id, includeTurns: false});
    this.recheck(root, token);
    if (!permittedThread(thread, [root], archived) || thread.id !== id) throw new Error('会话目录或执行环境与授权项目不符。');
    return thread;
  }

  // Queue input goes to an existing writer, never into the ordinary private
  // request allowlist. This path grants no turn/start or interrupt capability.
  async continueOnDesktop(conflict: ActiveWriterError, cwd: string, handoff: DesktopHandoff) {
    const {threadId} = conflict;
    if (this.remote || !this.privateTest || !threadId) throw conflict;
    const root = this.root(cwd);
    const token = liveAccess()?.token(root);
    const connection = this.child;
    const existing = async () => {
      this.recheck(root, token);
      const thread = await this.existing(threadId, root);
      if (!directHistory(thread) || thread.status?.type === 'active') throw conflict;
      this.recheck(root, token);
      return thread.name ?? undefined;
    };
    return handoff.run(threadId, root, existing, (method, params) => {
      if (this.child !== connection || params.threadId !== threadId) throw conflict;
      if (method !== 'thread/queue/delete') this.recheck(root, token);
      return this.rpc(method, params);
    });
  }

  private async openLocal(method: string, params: Params, cwd: string): Promise<ThreadResult> {
    this.root(cwd);
    const token = !this.remote ? liveAccess()?.token(cwd) : undefined;
    await this.checkAccount();
    const policy = privatePolicy(cwd, this.remote);
    if (method === 'thread/resume' && typeof params.threadId === 'string') this.ready.delete(params.threadId);
    // Only a new durable thread acquires membership. Never trust a card's
    // project ID or change the assignment of an existing conversation.
    const project = method === 'thread/fork' || (method === 'thread/start' && !params.ephemeral)
      ? desktopProject(cwd, this.remote) : undefined;
    if (project?.nativeId) {
      const { project: native } = await this.rpc<{project:{id:string; roots:{path:string}[]}}>(
        'project/read', {projectId:project.nativeId});
      if (native?.id !== project.nativeId || native.roots?.length !== 1 || native.roots[0]?.path !== cwd)
        throw new RemoteAccessError('Codex 项目与已授权的工作目录不一致，已停止创建会话。');
    }
    this.recheck(cwd, token);
    const result = await this.rpc<ThreadResult>(method, {
      ...params, ...policy,
      ...(method === 'thread/start' && project?.nativeId ? {projectId:project.nativeId} : {}),
    });
    this.recheck(cwd, token);
    const {thread} = result;
    if (!permittedThread(thread, [cwd]) || result.cwd !== cwd ||
        thread.attachedToThreadId || thread.parentThreadId || thread.status?.type === 'active' ||
        (method === 'thread/resume' && thread.id !== params.threadId) ||
        result.runtimeWorkspaceRoots?.length !== 1 || result.runtimeWorkspaceRoots[0] !== cwd ||
        result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user' ||
        result.activePermissionProfile?.id !== policy.permissions ||
        result.sandbox?.type !== 'workspaceWrite' || result.sandbox.networkAccess !== false ||
        !Array.isArray(result.sandbox.writableRoots) || !result.sandbox.writableRoots.every(root => root === cwd)) {
      throw new RemoteAccessError('Codex 未确认项目目录或私人版权限配置，已停止操作。');
    }
    if (project) {
      if (thread.ephemeral || (method === 'thread/fork' &&
          (thread.id === params.threadId || thread.forkedFromId !== params.threadId)))
        throw new RemoteAccessError('Codex 未确认新会话标识，已停止关联。');
      // Fork has no projectId parameter. Only the new fork may receive
      // metadata here, never its source or an existing resumed thread.
      if (method === 'thread/fork' && project.nativeId && thread.projectId == null) {
        const updated = await this.rpc<{thread: LocalThread}>('thread/metadata/update', {
          threadId:thread.id, projectId:project.nativeId,
        });
        if (updated.thread?.id !== thread.id || updated.thread.cwd !== cwd)
          throw new RemoteAccessError('无法核实新分支的项目归属。');
        thread.projectId = updated.thread.projectId;
      }
      if ((thread.projectId ?? undefined) !== project.nativeId)
        throw new RemoteAccessError('Codex 返回的项目归属不符，未发送任务。');
      await this.checkAccount();
      attachDesktopThread(project, thread.id);
    }
    this.ready.set(thread.id, { cwd, token });
    if (method === 'thread/start') this.fresh.add(thread.id);
    return result;
  }

  private async readLocal(thread: LocalThread, archived = false): Promise<{thread: LocalThread}> {
    const threadId = thread.id;
    const token = !this.remote ? liveAccess()?.token(thread.cwd) : undefined;
    if (thread.historyMode !== 'paginated') {
      const result = await this.rpc<{thread: LocalThread}>('thread/read', {threadId, includeTurns: true});
      this.recheck(thread.cwd, token);
      if (result.thread?.id !== threadId || !permittedThread(result.thread, [thread.cwd], archived)) throw new Error('会话项目已变更。');
      return result;
    }
    // Only recent activity is rendered. Older turns are counted without their items.
    let cursor: string | undefined;
    let latest: unknown[] = [];
    let count = 0;
    do {
      const page: {data: unknown[]; nextCursor?: string | null} = await this.rpc('thread/turns/list', {
        threadId, cursor, deferImages: true, sortDirection: 'desc',
        limit: cursor ? 100 : 12, itemsView: cursor ? 'notLoaded' : 'summary',
      });
      this.recheck(thread.cwd, token);
      if (!cursor) latest = page.data.reverse();
      count += page.data.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return {thread: {...thread, turns: latest, turnCount: count}};
  }

  private async privateRequest(method: string, p: Params): Promise<unknown> {
    if (this.remote) {
      if(!['thread/list','thread/read','thread/start','thread/resume','thread/name/set','turn/start','turn/steer','turn/interrupt','model/list'].includes(method))
        throw new RemoteAccessError('该远程操作未开放。');
      if (method!=='turn/interrupt') this.remote.verify();
    }
    if (method === 'thread/list') {
      if (this.remote) await this.checkSandbox(this.root(p.cwd));
      return this.listLocal(p);
    }
    if (method === 'model/list') return this.rpc(method, {});
    if (method === 'account/read') return this.rpc(method, {refreshToken: false});
    if (method === 'thread/start') {
      return this.openLocal(method, {
        serviceName: p.serviceName, threadSource: p.threadSource,
        ephemeral: p.ephemeral === true,
      }, this.root(p.cwd));
    }
    if (typeof p.threadId !== 'string' || !p.threadId) throw new Error('缺少 Codex 会话标识。');
    const threadId = p.threadId;
    if (method === 'thread/name/set' && this.fresh.has(threadId)) {
      this.readyCwd(threadId);
      return this.rpc(method, {threadId, name: p.name});
    }
    if (method === 'turn/interrupt') {
      // Revocation blocks all new work, but must not strand a running turn.
      const ready = this.ready.get(threadId);
      if (!ready || (p.cwd !== undefined && p.cwd !== ready.cwd)) throw new Error('不能跨项目停止任务。');
      return this.rpc(method, {threadId, turnId: p.turnId});
    }
    if (method === 'turn/start' || method === 'turn/steer') {
      await this.checkAccount();
      const cwd = this.readyCwd(threadId);
      if (p.cwd !== undefined && p.cwd !== cwd) throw new Error('不能跨项目执行任务。');
      const args = {threadId, input: p.input, additionalContext: p.additionalContext};
      if (method === 'turn/steer') return this.rpc(method, {...args, expectedTurnId: p.expectedTurnId});
      const selection = turnModel(p.model, p.effort);
      this.fresh.delete(threadId);
      return this.rpc(method, {
        ...args, clientUserMessageId: p.clientUserMessageId, ...selection, ...privatePolicy(cwd, this.remote),
      });
    }
    if (method === 'thread/resume' && this.fresh.has(threadId)) {
      // A new, empty thread may not be in the indexed history until its first turn.
      const cwd = this.readyCwd(threadId);
      if (p.cwd !== undefined && p.cwd !== cwd) throw new Error('不能跨项目恢复会话。');
      return {thread: {id: threadId, cwd}};
    }
    if (!['thread/resume', 'thread/read', 'thread/fork', 'thread/compact/start', 'review/start'].includes(method)) {
      throw new Error('私人版不开放此操作。');
    }
    const thread = await this.existing(threadId, p.cwd);
    if (method === 'thread/read') return p.includeTurns ? this.readLocal(thread) : {thread};
    if (thread.status?.type === 'active') throw new Error('该会话仍在执行，请等完成后继续。');
    if (this.remote && method==='thread/resume') {
      const latest=await this.rpc<{data:Array<{status:string}>}>('thread/turns/list',{
        threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded',deferImages:true,
      });
      if(latest.data[0]?.status==='inProgress') throw new RemoteAccessError('远端会话仍在运行，请先等它结束。');
    }
    if (method === 'thread/fork' || method === 'thread/resume') {
      return this.openLocal(method, {threadId, excludeTurns: true}, thread.cwd);
    }
    await this.openLocal('thread/resume', {threadId, excludeTurns: true}, thread.cwd);
    this.readyCwd(threadId);
    return this.rpc(method, method === 'review/start'
      ? {threadId, delivery: 'inline', target: {type: 'uncommittedChanges'}} : {threadId});
  }

  private async rpc<T>(method: string, params: unknown): Promise<T> {
    await this.ensureStarted();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.remote ? new RemoteAccessError('远程请求超时，执行状态未确认。请核对后再试，任务不会自动重发。')
          : new Error(`Codex app-server request timed out: ${method}`));
      }, this.remote ? 35_000 : 120_000);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.write({ method, id, params });
    });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ id, result });
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notifications.add(handler);
    return () => this.notifications.delete(handler);
  }

  onServerRequest(handler: ServerRequestHandler): () => void {
    this.serverRequests.add(handler);
    return () => this.serverRequests.delete(handler);
  }

  async close(): Promise<void> {
    if(this.remote) this.ended=true;
    this.initialized = false;
    this.ready.clear();
    this.fresh.clear();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Codex app-server connection closed'));
      this.pending.delete(id);
    }
    const child = this.child;
    this.child = undefined;
    if (child && this.privateTest) for (const notify of this.disconnectHandlers) notify();
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resolve();
        }, 1_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private async start(): Promise<void> {
    const cwd = this.privateTest && !this.remote ? checkedCwd(availableRoots()[0]) : undefined;
    const child = this.remote ? this.remote.spawn() : spawn(this.binary, ['app-server', '--listen', 'stdio://', ...(cwd ? serverOptionsFor(cwd) : [])], {
      ...(cwd ? { cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      // Do not leak the parent Codex/Desktop turn context into app-server.
      // Those variables can select a model for the calling desktop task and
      // make the bridge ignore the user's normal device configuration.
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !new Set([
          'CODEX_CI',
          'CODEX_SHELL',
          'CODEX_THREAD_ID',
          'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
        ]).has(key)),
      ),
    });
    this.child = child;
    const disconnected=(code?:number|null,signal?:string|null)=>{
      if(this.child!==child) return;
      this.child=undefined;
      this.initialized=false;
      this.ready.clear();
      this.fresh.clear();
      if(this.remote) this.ended=true;
      log.info('codex','app-server-exit',{code,signal});
      for (const [id,entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(this.remote
          ? new RemoteAccessError('无法连接远程 Codex，或连接已断开。请核对服务器状态后再操作。')
          : new Error('Codex app-server exited'));
        this.pending.delete(id);
      }
      for (const notify of this.disconnectHandlers) notify();
      if(child.exitCode===null && !child.killed) child.kill('SIGTERM');
    };
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line',line=>{if(this.child===child) this.handleLine(line);});
    rl.on('error',()=>disconnected());
    child.once('error',()=>disconnected());
    child.stdin.on('error',()=>disconnected());
    child.stderr.on('data', (chunk: Buffer) => {
      if (this.remote) return; // never log raw SSH diagnostics
      const text = chunk.toString('utf8').trim();
      if (text) log.warn('codex', 'stderr', { text: text.slice(0, 500) });
    });
    child.once('exit',disconnected);
    if(this.privateTest) child.stdout.once('end',()=>disconnected());
    await this.requestBeforeInitialized('initialize', {
      clientInfo: { name: 'feishu_codex_bridge', title: 'Feishu Codex Bridge', version: '0.1.0' },
      capabilities: { experimentalApi: true, ...(this.privateTest && { requiredHumanApproval: true }) },
    });
    this.write({ method: 'initialized', params: {} });
    if(this.remote) {
      await this.checkAccount();
      const status=await this.requestBeforeInitialized<{data:unknown[];nextCursor?:string}>('mcpServerStatus/list',{limit:100});
      if (!Array.isArray(status?.data) || status.data.length || status.nextCursor)
        throw new RemoteAccessError('服务器启用了额外的 MCP 工具，已停止连接。');
    }
    if(this.child!==child) throw new RemoteAccessError('远程连接已断开。');
    this.initialized = true;
  }

  private requestBeforeInitialized<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server initialization timed out: ${method}`));
      }, 30_000);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.write({ method, id, params });
    });
  }

  private write(message: Record<string, unknown>): void {
    if (!this.child || this.child.stdin.destroyed) throw new Error('Codex app-server is not running');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      if(!this.remote) log.warn('codex', 'non-json-stdout', { line: line.slice(0, 300) });
      return;
    }
    if ('id' in message && ('result' in message || 'error' in message)) {
      const id = message.id;
      if (typeof id !== 'number' && typeof id !== 'string') return;
      const entry = typeof id === 'number' ? this.pending.get(id) : undefined;
      if (!entry) return;
      this.pending.delete(id as number);
      clearTimeout(entry.timer);
      const error = message.error as { message?: string } | undefined;
      if (error && this.privateTest && /already has an active writer|another writer|thread is locked/i.test(error.message??'')) {
        const writer = /^(?:thread-store conflict: )?thread ([\w-]+) already has an active writer\.?$/i.exec(error.message ?? '');
        if (!this.remote && writer?.[1]) {
          entry.reject(new ActiveWriterError(writer[1]));
          return;
        }
        entry.reject(new RemoteAccessError('这个会话仍被其他 Codex 进程占用。请先在原客户端关闭该会话，或在飞书选择其他会话。未发送本次任务。'));
        return;
      }
      if (error && this.remote) {
        const sandbox=/bwrap|bubblewrap|sandbox helper|user namespace|landlock/i.test(error.message??'');
        entry.reject(new RemoteAccessError(sandbox
          ? '远程沙箱启动失败，本次操作已停止。请检查服务器的用户命名空间和 bubblewrap 配置。'
          : '远程 Codex 未能完成请求，请检查登录状态、项目权限和会话状态。'));
      }
      else if (error) entry.reject(new Error(error.message ?? 'Codex app-server request failed'));
      else entry.resolve(message.result);
      return;
    }
    if (typeof message.method !== 'string') return;
    const notification: JsonRpcNotification = {
      method: message.method,
      params: (message.params as Record<string, unknown> | undefined) ?? {},
    };
    if ('id' in message && (typeof message.id === 'number' || typeof message.id === 'string')) {
      const request = { ...notification, id: message.id };
      if (this.privateTest && (!this.serverRequests.size ||
          !(request.params?.threadId || request.params?.conversationId))) {
        this.write({ id: message.id, error: { code: -32601, message: 'Unsupported private client request' } });
        return;
      }
      for (const handler of this.serverRequests) handler(request);
      return;
    }
    for (const handler of this.notifications) handler(notification);
  }
}
