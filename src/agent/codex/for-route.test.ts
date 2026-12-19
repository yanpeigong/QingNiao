import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_ROOTS } from '../../private-test';
import { remoteInfo, remoteProjects } from '../../project/routes';
import type { AgentEvent, AgentRun } from '../types';
import { CodexAdapter } from './adapter';
import { agentForRoute } from './for-route';
import { RemoteEndpoint } from './remote-endpoint';

// The suite uses only the temporary project manifests created by test/setup.ts.
// Never start a real SSH connection or local app-server, even on a routing bug.
const mocks = vi.hoisted(() => ({
  live: true,
  spawn: vi.fn(() => { throw new Error('unexpected process launch'); }),
}));
vi.mock('node:child_process', async original => ({
  ...await original<object>(), spawn: mocks.spawn, execFile: mocks.spawn,
}));
vi.mock('../../project/routes', async original => {
  const routes = await original<typeof import('../../project/routes')>();
  return {
    ...routes, refreshRemoteProjects: () => mocks.live,
    remoteInfo: (cwd?: string) => cwd === 'ssh://demo-a/newly-added'
      ? { host: 'demo-a', root: '/newly-added', label: 'New project', git: false }
      : routes.remoteInfo(cwd),
    routeToken: (cwd: string) => cwd === 'ssh://demo-a/newly-added' ? 'rextra' : routes.routeToken(cwd),
  };
});
vi.mock('../../project/remote-sync', () => ({ localAccount: () => 'u|a' }));

const [first, second] = remoteProjects();
const route = first!.cwd;
const { host, root } = remoteInfo(route)!;
const existing = '0197d87c-7f19-7100-9000-000000000001';
const created = '0197d87c-7f19-7100-9000-000000000002';
const old = {
  id: existing, source: 'vscode', cwd: root, name: 'Existing', archived: false,
  updatedAt: 123, status: { type: 'notLoaded' }, environments: null,
};
const policy = {
  cwd: root, runtimeWorkspaceRoots: [root], approvalPolicy: 'on-request',
  approvalsReviewer: 'user', permissions: 'bridge_private',
};
type Request = { id?: number; method: string; params: Record<string, unknown> };
type Scenario = 'normal' | 'writer' | 'offline' | 'disconnect' | 'account' | 'location' | 'unsafe' |
  'foreign' | 'missing' | 'busy' | 'approval' | 'activeTurn' | 'workspace' | 'untrustedTools';

// Exercise the real framing, response dispatch and stream handling. The only
// substituted part of the Codex client is the process returned by the endpoint.
class Wire extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;

  constructor(private scenario: Scenario, private requests: Request[]) {
    super();
    createInterface({ input: this.stdin }).on('line', line => this.handle(JSON.parse(line)));
    queueMicrotask(() => this.emit('spawn'));
  }

  kill() {
    this.killed = true;
    queueMicrotask(() => this.exit(0));
    return true;
  }

  exit(code: number) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdin.end();
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }

  send(message: unknown) {
    if (this.exitCode === null) this.stdout.write(JSON.stringify(message) + '\n');
  }

  handle(message: Request) {
    this.requests.push(message);
    const { id, method, params } = message;
    if (this.scenario === 'offline') {
      setImmediate(() => this.exit(255));
      return;
    }
    if (id === undefined || !method) return;
    const reply = (result: unknown) => this.send({ id, result });
    switch (method) {
      case 'initialize': return reply({ userAgent: 'fake-codex' });
      case 'account/read': return reply({
        userId: this.scenario === 'account' ? 'someone-else' : 'u',
        workspaceRouting: { chatgptAccountId: this.scenario === 'workspace' ? 'another' : 'a' },
        account: { type: 'chatgpt' },
      });
      case 'thread/turns/list': return reply({
        data: this.scenario === 'activeTurn' ? [{ id: 'other-turn', status: 'inProgress' }] : [],
        nextCursor: null,
      });
      case 'model/list': return reply({ data: [], nextCursor: null });
      case 'mcpServerStatus/list': return reply({
        data: this.scenario === 'untrustedTools' ? [{ name: 'extra' }] : [], nextCursor: null,
      });
      case 'thread/list': return reply({ data: [
        old, { ...old, id: 'other', cwd: '/other' }, { ...old, id: 'archived', archived: true },
        { ...old, id: 'helper', source: 'subAgent' }, { ...old, id: 'attached', attachedToThreadId: existing },
      ], nextCursor: null });
      case 'thread/read': return reply({ thread: {
        ...old,
        historyMode: this.scenario === 'activeTurn' ? 'paginated' : undefined,
        cwd: this.scenario === 'location' ? '/other' : root,
        status: { type: this.scenario === 'busy' ? 'active' : 'notLoaded' },
        turns: params.includeTurns ? [{ items: [{ type: 'agentMessage', text: 'prior answer' }] }] : [],
      } });
      case 'thread/resume':
      case 'thread/start': {
        if (method === 'thread/resume' && this.scenario === 'writer') {
          return this.send({ id, error: { code: -32600, message: 'thread test already has an active writer' } });
        }
        if (method === 'thread/resume' && this.scenario === 'missing') {
          return this.send({ id, error: { code: -32000, message: 'no rollout found' } });
        }
        const thread = method === 'thread/resume' ? old : {
          ...old, source: 'appServer', id: params.ephemeral ? 'probe' : created,
        };
        return reply({
          ...policy, thread, activePermissionProfile: { id: 'bridge_private' },
          sandbox: {
            type: 'workspaceWrite', writableRoots: this.scenario === 'foreign' ? ['/other'] : [root],
            networkAccess: this.scenario === 'unsafe',
          },
        });
      }
      case 'turn/start': {
        const threadId = params.threadId;
        const turn = { id: 'turn-1' };
        reply({ turn });
        setImmediate(() => {
          if (this.scenario === 'disconnect') return this.exit(255);
          if (this.scenario === 'approval') {
            this.send({
              id: 999, method: 'item/commandExecution/requestApproval',
              params: { threadId, turnId: turn.id, command: 'test', cwd: root,
                availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'] },
            });
            return;
          }
          this.send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, delta: 'answer' } });
          this.send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
        });
        return;
      }
      default: return reply({});
    }
  }
}

const clients: CodexAdapter[] = [];
function setup(scenario: Scenario = 'normal') {
  const local = new CodexAdapter({ privateTest: true });
  clients.push(local);
  const localRun = vi.spyOn(local, 'run');
  const requests: Request[] = [];
  const targets: string[][] = [];
  const spawn = vi.spyOn(RemoteEndpoint.prototype, 'spawn').mockImplementation(function (this: RemoteEndpoint) {
    targets.push([this.route, this.host, this.root]);
    return new Wire(scenario, requests) as unknown as ChildProcessWithoutNullStreams;
  });
  const agent = agentForRoute(local, route);
  const calls = (method: string) => requests.filter(m => m.method === method).map(m => m.params);
  const start = (sessionId?: string) => agent.run({ cwd: route, prompt: 'sample', sessionId });
  return { local, agent, requests, targets, localRun, spawn, calls, start };
}

async function collect(run: AgentRun) {
  const events: AgentEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
}

afterEach(async () => {
  mocks.live = true;
  await Promise.all(clients.splice(0).map(local => local.close()));
  vi.restoreAllMocks();
  expect(mocks.spawn).not.toHaveBeenCalled();
});

describe('private remote project routing', () => {
  it('keeps local execution separate and refuses stale, arbitrary and cross-host routes', async () => {
    const { agent, local, spawn } = setup();
    expect(agentForRoute(local, PROJECT_ROOTS[0]!)).toBe(local);
    expect(agent).not.toBe(local);
    expect(() => agentForRoute(local, 'ssh://unknown' + root)).toThrow();
    expect(() => agentForRoute(local, 'ssh://demo-a/newly-added')).toThrow();
    expect(() => agentForRoute(local, root)).toThrow();
    expect(remoteInfo(second!.cwd)?.root).toBe(root);
    await expect(async () => agent.listSessions!(second!.cwd)).rejects.toThrow();
    expect(() => agent.run({ cwd: second!.cwd, prompt: 'cross-host' })).toThrow();
    expect(() => agent.run({ cwd: route, prompt: 'image', imagePaths: ['/tmp/fixture.jpg'] })).toThrow();
    mocks.live = false;
    expect(() => agent.run({ cwd: route, prompt: 'stale authorization' })).toThrow();
    await expect(async () => agentForRoute(local, route).listSessions!(route)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('translates paths in both directions and only exposes this project’s active account history', async () => {
    const { agent, calls, targets } = setup();
    const sessions = await agent.listSessions!(route);
    expect(sessions.map(s => [s.cwd, s.threadId])).toEqual([[route, existing]]);
    expect(await agent.readSession!(existing)).toMatchObject({
      cwd: route, threadId: existing, recentActivity: [{ kind: '助手', text: 'prior answer' }],
    });
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(target).toEqual([route, host, root]);
    for (const params of calls('thread/list')) {
      expect(params).toMatchObject({ cwd: root, currentAccountOnly: true, archived: false });
    }
    await expect(agent.readSession!('other')).rejects.toThrow();
    expect(calls('thread/read').some(p => p.threadId === 'other')).toBe(false);
  });

  it.each([existing, undefined])('uses the project sandbox on open and turn for session %s', async sessionId => {
    const { start, calls, localRun } = setup();
    const events = await collect(start(sessionId));
    const threadId = sessionId ?? created;
    expect(events).toContainEqual(expect.objectContaining({ type: 'system', cwd: route, sessionId: threadId }));
    expect(events).toContainEqual({ type: 'text', delta: 'answer' });
    expect(events.at(-1)).toMatchObject({ type: 'done', sessionId: threadId });
    const opens = calls('thread/start').filter(p => !p.ephemeral);
    expect(opens).toHaveLength(sessionId ? 0 : 1);
    expect(calls('thread/resume')).toHaveLength(sessionId ? 1 : 0);
    const open = sessionId ? calls('thread/resume')[0] : opens[0];
    expect(open).toMatchObject(policy);
    expect(calls('turn/start')).toEqual([expect.objectContaining({ ...policy, threadId })]);
    expect(localRun).not.toHaveBeenCalled();
  });

  it.each(['account', 'workspace', 'location', 'unsafe', 'foreign', 'missing', 'busy', 'activeTurn', 'offline', 'untrustedTools'] as const)(
    'blocks a turn without fallback when encountering %s', async scenario => {
      const { start, calls, localRun } = setup(scenario);
      const events = await collect(start(existing));
      expect(events.at(-1)).toMatchObject({ type: 'error' });
      expect(calls('turn/start')).toHaveLength(0);
      expect(calls('thread/start').filter(p => !p.ephemeral)).toHaveLength(0);
      expect(localRun).not.toHaveBeenCalled();
    },
  );

  it('never takes over a thread held by another writer', async () => {
    const { start, calls } = setup('writer');
    const events = await collect(start(existing));
    expect(events.at(-1)).toMatchObject({type:'error',message:expect.stringContaining('占用')});
    expect(calls('turn/start')).toHaveLength(0);
    expect(calls('thread/start')).toHaveLength(0);
  });

  it('finishes a disconnected turn without replaying its prompt', async () => {
    const { start, calls, localRun } = setup('disconnect');
    const run = start(existing);
    const events = await collect(run);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
    expect(events.some(e => e.type === 'done')).toBe(false);
    expect(await run.waitForExit(100)).toBe(true);
    expect(calls('turn/start')).toHaveLength(1);
    expect(localRun).not.toHaveBeenCalled();
  });

  it('allows one single-turn approval and interrupts that exact remote turn', async () => {
    const { start, calls, requests } = setup('approval');
    const run = start(existing);
    const iterator = run.events[Symbol.asyncIterator]();
    let event = await iterator.next();
    while (!event.done && event.value.type !== 'ui_request') event = await iterator.next();
    if (event.done || event.value.type !== 'ui_request') throw new Error('missing approval');
    const { request } = event.value;
    expect(request.method).toBe('approval');
    expect(run.respondToUi!('999', { decision: 'accept' })).toBe(false);
    expect(run.respondToUi!(request.id, { decision: 'acceptForSession' })).toBe(false);
    expect(run.respondToUi!(request.id, { decision: 'accept' })).toBe(true);
    expect(run.respondToUi!(request.id, { decision: 'accept' })).toBe(false);
    expect(requests).toContainEqual({ id: 999, result: { decision: 'accept' } });
    await run.stop();
    await iterator.return?.();
    expect(calls('turn/interrupt')).toEqual([{ threadId: existing, turnId: 'turn-1' }]);
  });
});
