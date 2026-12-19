import { requireTestRoot, serverOptionsFor, PROJECT_ROOTS } from '../../private-test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { log } from '../../core/logger';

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
  cwd: string;
  path?: string | null;
  status?: { type?: string };
  source?: unknown;
  archived?: boolean;
  environments?: Array<{environmentId: string; cwd: string; runtimeWorkspaceRoots?: string[]}> | null;
  historyMode?: string;
  turns?: unknown[];
  turnCount?: number;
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
const PRIVATE_PROFILE = 'bridge_private';

function checkedCwd(value: unknown): string {
  if (typeof value !== 'string' || !value || !PROJECT_ROOTS.includes(value)) throw new Error('项目不在本机授权范围内。');
  return requireTestRoot(value);
}

function availableRoots(): string[] {
  const available = PROJECT_ROOTS.filter((root) => {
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

function privatePolicy(cwd: string) {
  return {
    cwd: checkedCwd(cwd), runtimeWorkspaceRoots: [cwd], permissions: PRIVATE_PROFILE,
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
  private readonly ready = new Map<string, string>();
  private readonly fresh = new Set<string>();

  constructor(binary = 'codex', readonly privateTest = false) {
    this.binary = binary;
  }

  async isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn(this.binary, ['--version'], { stdio: 'ignore' });
      child.once('error', () => resolve(false));
      child.once('exit', (code) => resolve(code === 0));
    });
  }

  async ensureStarted(): Promise<void> {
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

  // Archive access has dedicated read-only entry points. The ordinary request
  // path cannot select an archive by passing extra parameters to a write RPC.
  async listArchived(cwd: string, cursor?: string): Promise<ListResult> {
    if (!this.privateTest) throw new Error('归档浏览仅在私人版可用。');
    return this.listLocal({cwd: checkedCwd(cwd), cursor}, undefined, true);
  }

  async readArchived(cwd: string, threadId: string): Promise<{thread: LocalThread}> {
    if (!this.privateTest || !threadId) throw new Error('缺少可用的归档会话。');
    const thread = await this.existing(threadId, checkedCwd(cwd), true);
    return this.readLocal(thread, true);
  }

  private async listLocal(params: Params, onlyId?: string, archived = false): Promise<ListResult> {
    const roots = params.cwd === undefined ? availableRoots() : [checkedCwd(params.cwd)];
    const result = await this.rpc<ListResult>('thread/list', {
      cwd: roots.length === 1 ? roots[0] : roots, archived,
      sourceKinds: USER_SOURCES, modelProviders: [], currentAccountOnly: true, useStateDbOnly: true,
      sortKey: 'updated_at', sortDirection: 'desc', limit: params.limit ?? 100,
      ...(onlyId ? { includedThreadIds: [onlyId] } : {}),
      ...(params.cursor ? { cursor: params.cursor } : {}),
      ...(params.searchTerm ? { searchTerm: params.searchTerm } : {}),
    });
    const data = result.data.filter(t => (!onlyId || t.id === onlyId) && permittedThread(t, roots, archived));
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
    const cwd = requested === undefined ? undefined : checkedCwd(requested);
    const { data } = await this.listLocal({ cwd, limit: 1 }, id, archived);
    const indexed = data[0];
    if (!indexed) throw new Error(archived ? '该项目下未找到相应归档会话。' : '会话未在已授权的本地项目中找到，可能已归档。');
    const root = checkedCwd(indexed.cwd);
    const { thread } = await this.rpc<{thread: LocalThread}>('thread/read', {threadId: id, includeTurns: false});
    if (!permittedThread(thread, [root], archived) || thread.id !== id) throw new Error('会话目录或执行环境与授权项目不符。');
    return thread;
  }

  private async openLocal(method: string, params: Params, cwd: string): Promise<ThreadResult> {
    const result = await this.rpc<ThreadResult>(method, {...params, ...privatePolicy(cwd)});
    const {thread} = result;
    if (!permittedThread(thread, [cwd]) || result.cwd !== cwd ||
        (method === 'thread/resume' && thread.id !== params.threadId) ||
        result.runtimeWorkspaceRoots?.length !== 1 || result.runtimeWorkspaceRoots[0] !== cwd ||
        result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user' ||
        result.activePermissionProfile?.id !== PRIVATE_PROFILE ||
        result.sandbox?.type !== 'workspaceWrite' || result.sandbox.networkAccess !== false ||
        !result.sandbox.writableRoots?.every(root => root === cwd)) {
      throw new Error('Codex 未确认本地项目目录或私人版权限配置，已停止操作。');
    }
    this.ready.set(thread.id, cwd);
    if (method === 'thread/start') this.fresh.add(thread.id);
    return result;
  }

  private async readLocal(thread: LocalThread, archived = false): Promise<{thread: LocalThread}> {
    const threadId = thread.id;
    if (thread.historyMode !== 'paginated') {
      const result = await this.rpc<{thread: LocalThread}>('thread/read', {threadId, includeTurns: true});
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
      if (!cursor) latest = page.data.reverse();
      count += page.data.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return {thread: {...thread, turns: latest, turnCount: count}};
  }

  private async privateRequest(method: string, p: Params): Promise<unknown> {
    if (method === 'thread/list') return this.listLocal(p);
    if (method === 'model/list') return this.rpc(method, {});
    if (method === 'account/read') return this.rpc(method, {refreshToken: false});
    if (method === 'thread/start') {
      return this.openLocal(method, {
        serviceName: p.serviceName, threadSource: p.threadSource,
        ephemeral: p.ephemeral === true,
      }, checkedCwd(p.cwd));
    }
    if (typeof p.threadId !== 'string' || !p.threadId) throw new Error('缺少 Codex 会话标识。');
    const threadId = p.threadId;
    if (method === 'thread/name/set' && this.fresh.has(threadId)) {
      checkedCwd(this.ready.get(threadId));
      return this.rpc(method, {threadId, name: p.name});
    }
    if (method === 'turn/start' || method === 'turn/steer' || method === 'turn/interrupt') {
      const cwd = checkedCwd(this.ready.get(threadId));
      if (p.cwd !== undefined && p.cwd !== cwd) throw new Error('不能跨项目执行任务。');
      if (method === 'turn/interrupt') return this.rpc(method, {threadId, turnId: p.turnId});
      const args = {threadId, input: p.input, additionalContext: p.additionalContext};
      if (method === 'turn/steer') return this.rpc(method, {...args, expectedTurnId: p.expectedTurnId});
      this.fresh.delete(threadId);
      return this.rpc(method, {...args, clientUserMessageId: p.clientUserMessageId, model: p.model, ...privatePolicy(cwd)});
    }
    if (method === 'thread/resume' && this.fresh.has(threadId)) {
      // A new, empty thread may not be in the indexed history until its first turn.
      const cwd = checkedCwd(this.ready.get(threadId));
      if (p.cwd !== undefined && p.cwd !== cwd) throw new Error('不能跨项目恢复会话。');
      return {thread: {id: threadId, cwd}};
    }
    if (!['thread/resume', 'thread/read', 'thread/fork', 'thread/compact/start', 'review/start'].includes(method)) {
      throw new Error('私人版不开放此操作。');
    }
    const thread = await this.existing(threadId, p.cwd);
    if (method === 'thread/read') return p.includeTurns ? this.readLocal(thread) : {thread};
    if (thread.status?.type === 'active') throw new Error('该会话仍在执行，请等完成后继续。');
    if (method === 'thread/fork' || method === 'thread/resume') {
      return this.openLocal(method, {threadId, excludeTurns: true}, thread.cwd);
    }
    await this.openLocal('thread/resume', {threadId, excludeTurns: true}, thread.cwd);
    return this.rpc(method, method === 'review/start'
      ? {threadId, delivery: 'inline', target: {type: 'uncommittedChanges'}} : {threadId});
  }

  private async rpc<T>(method: string, params: unknown): Promise<T> {
    await this.ensureStarted();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, 120_000);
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
    const cwd = this.privateTest ? checkedCwd(availableRoots()[0]) : undefined;
    const child = spawn(this.binary, ['app-server', '--listen', 'stdio://', ...(cwd ? serverOptionsFor(cwd) : [])], {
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
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    void (async () => {
      for await (const line of rl) this.handleLine(line);
    })().catch((err) => log.fail('codex', err, { step: 'read' }));
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) log.warn('codex', 'stderr', { text: text.slice(0, 500) });
    });
    child.once('exit', (code, signal) => {
      this.initialized = false;
      this.ready.clear();
      this.fresh.clear();
      log.info('codex', 'app-server-exit', { code, signal });
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Codex app-server exited (${code ?? signal ?? 'unknown'})`));
        this.pending.delete(id);
      }
    });
    await this.requestBeforeInitialized('initialize', {
      clientInfo: { name: 'feishu_codex_bridge', title: 'Feishu Codex Bridge', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    this.write({ method: 'initialized', params: {} });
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
      log.warn('codex', 'non-json-stdout', { line: line.slice(0, 300) });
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
      if (error) entry.reject(new Error(error.message ?? 'Codex app-server request failed'));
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
      for (const handler of this.serverRequests) handler(request);
      return;
    }
    for (const handler of this.notifications) handler(notification);
  }
}
