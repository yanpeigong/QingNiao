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
import { attachDesktopThread, desktopProject } from '../../project/desktop-membership';

vi.mock('../../project/desktop-membership', () => ({
  desktopProject: vi.fn((cwd:string, ep:RemoteEndpoint) => ({
    cwd, hostId:ep.host, projectKind:'remote', projectId:'desktop-remote',
  })),
  attachDesktopThread: vi.fn(),
}));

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
  approvalsReviewer: 'user', permissions: ':workspace',
};
type Request = { id?: number; method: string; params: Record<string, unknown> };
type Scenario = 'normal' | 'writer' | 'offline' | 'disconnect' | 'account' | 'location' | 'unsafe' |
  'wrongProfile' | 'autoReviewer' | 'noApprovals' | 'wrongThread' |
  'historyIndex' | 'staleIndex' | 'changedAccount' | 'invalidCursor' | 'models' | 'staleModels' |
  'dialogue' | 'foreign' | 'missing' | 'busy' | 'approval' | 'activeTurn' | 'workspace' | 'untrustedTools';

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
        userId: this.scenario === 'account' ||
          (this.scenario==='changedAccount' && this.requests.some(m=>m.method==='thread/list' || m.method==='model/list')) ? 'someone-else' : 'u',
        workspaceRouting: { chatgptAccountId: this.scenario === 'workspace' ? 'another' : 'a' },
        account: { type: 'chatgpt' },
      });
      case 'thread/turns/list': return reply({
        data: this.scenario === 'activeTurn' ? [{ id: 'other-turn', status: 'inProgress' }]
          : this.scenario === 'dialogue' ? [{id:'turn',itemsView:'full',items:[
            {type:'userMessage',content:[{type:'text',text:'hello'}]},
            {type:'agentMessage',text:'answer'},
          ]}] : [],
        nextCursor: null,
      });
      case 'model/list':
        if (this.scenario === 'staleModels') mocks.live = false;
        return reply({ data: this.scenario === 'models' ? [{
          model: 'remote-mini', displayName: 'Remote Mini', isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low',
        }] : [], nextCursor: null });
      case 'mcpServerStatus/list': return reply({
        data: this.scenario === 'untrustedTools' ? [{ name: 'extra' }] : [], nextCursor: null,
      });
      case 'thread/list':
        if (this.scenario==='staleIndex') mocks.live=false;
        if (this.scenario==='invalidCursor') return reply({data:[],nextCursor:'repeated'});
        if (this.scenario==='historyIndex' && params.cursor==='older') return reply({
          data:[old,{...old,id:created,preview:'do not expose'}],nextCursor:null,
        });
        return reply({ data: [
          old, { ...old, id: 'other', cwd: '/other' }, { ...old, id: 'archived', archived: true },
          { ...old, id: 'helper', source: 'subAgent' }, { ...old, id: 'attached', attachedToThreadId: existing },
          ...(this.scenario==='historyIndex' ? [
            {...old,id:'child',parentThreadId:existing}, {...old,id:'transient',ephemeral:true},
            {...old,id:'archived-path',path:'/data/archived_sessions/session.jsonl'},
            {...old,id:'bad-env',environments:[{environmentId:'local',cwd:'/other'}]},
          ]:[]),
        ], nextCursor:this.scenario==='historyIndex' ? 'older' : null });
      case 'thread/read': return reply({ thread: {
        ...old,
        historyMode: ['dialogue','activeTurn'].includes(this.scenario) ? 'paginated' : undefined,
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
          ...policy, thread: this.scenario === 'wrongThread' ? {...thread,id:created} : thread,
          activePermissionProfile: { id: this.scenario === 'wrongProfile' ? 'bridge_private' : ':workspace' },
          approvalsReviewer: this.scenario === 'autoReviewer' ? 'auto_review' : 'user',
          approvalPolicy: this.scenario === 'noApprovals' ? 'never' : 'on-request',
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
          if (this.scenario === 'models') {
            for (const [turnId, diff] of [['wrong', '-old'], [turn.id, '+current']])
              this.send({ method: 'turn/diff/updated', params: { threadId, turnId, diff } });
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
  it('exposes only this turn’s diff through the optional preview callback', async () => {
    const { agent } = setup('models');
    const onTurnDiff = vi.fn();
    const events = await collect(agent.run({ cwd: route, prompt: 'test', onTurnDiff }));
    expect(onTurnDiff).toHaveBeenCalledExactlyOnceWith('+current');
    expect(JSON.stringify(events)).not.toContain('+current');
  });

  it('only lists models for the requested host and account without opening a writer', async () => {
    const { agent, spawn, requests, targets } = setup('models');
    await expect(agent.listModels!(second!.cwd)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    await expect(agent.listModels!(route)).resolves.toEqual([{
      model: 'remote-mini', displayName: 'Remote Mini', isDefault: true,
      efforts: ['low'], defaultEffort: 'low',
    }]);
    expect(targets).toEqual([[route, host, root]]);
    expect(requests.map(request => request.method)).toEqual([
      'initialize', 'initialized', 'account/read', 'mcpServerStatus/list',
      'account/read', 'model/list', 'account/read',
    ]);
  });

  it.each(['account', 'workspace', 'untrustedTools', 'changedAccount', 'staleModels'] as const)(
    'discards remote models on %s', async scenario => {
      const { agent, calls } = setup(scenario);
      await expect(agent.listModels!(route)).rejects.toThrow();
      expect(calls('model/list')).toHaveLength(['changedAccount', 'staleModels'].includes(scenario) ? 1 : 0);
      expect(calls('thread/start')).toHaveLength(0);
    },
  );

  it.each([existing, undefined])('sends choices only on a checked remote turn for %s', async sessionId => {
    const { agent, calls, localRun } = setup('models');
    const events = await collect(agent.run({
      cwd: route, prompt: 'test', sessionId, model: 'remote-mini', effort: 'low',
    }));
    expect(events.at(-1)).toMatchObject({ type: 'done' });
    expect(calls('model/list')).toHaveLength(1);
    expect(calls('turn/start')).toEqual([expect.objectContaining({
      ...policy, threadId: sessionId ?? created, model: 'remote-mini', effort: 'low',
    })]);
    expect(localRun).not.toHaveBeenCalled();
  });

  it.each([
    { model: 'other' }, { model: 'remote-mini', effort: 'high' }, { effort: 'low' },
  ])('rejects stale or invalid remote choices before creating a session for %j', async selection => {
    const { agent, calls, localRun } = setup('models');
    const events = await collect(agent.run({ cwd: route, prompt: 'test', ...selection }));
    expect(events).toEqual([expect.objectContaining({ type: 'error' })]);
    for (const method of ['thread/start', 'thread/resume', 'turn/start']) expect(calls(method)).toHaveLength(0);
    expect(localRun).not.toHaveBeenCalled();
  });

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

  it('lists the remote history index page by page without reading rollouts or granting execution', async()=>{
    const {agent,local,spawn,requests,calls}=setup('historyIndex');
    expect(agentForRoute(local,PROJECT_ROOTS[0]!).listHistorySessions).toBeUndefined();
    await expect(agent.listHistorySessions!(second!.cwd)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    const sessions=await agent.listHistorySessions!(route);
    expect(sessions.map(s=>[s.threadId,s.cwd,s.preview])).toEqual([[existing,route,''],[created,route,'']]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(calls('thread/list')).toHaveLength(2);
    expect(calls('thread/list')[1]?.cursor).toBe('older');
    for(const params of calls('thread/list')) {
      expect(params).toMatchObject({cwd:root,archived:false,currentAccountOnly:true,useStateDbOnly:true,
        sourceKinds:['cli','vscode','appServer']});
    }
    for(const [index,request] of requests.entries()) {
      expect(['initialize','initialized','mcpServerStatus/list','account/read','thread/list']).toContain(request.method);
      if(request.method==='thread/list') {
        expect(requests[index-1]?.method).toBe('account/read');
        expect(requests[index+1]?.method).toBe('account/read');
      }
    }
    // Explicit execution discovery must retain its independent sandbox check.
    await agent.listSessions!(route);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(calls('thread/start')).toEqual([expect.objectContaining({ephemeral:true})]);
  });

  it.each(['account','workspace','staleIndex','changedAccount','untrustedTools','invalidCursor'] as const)(
    'fails closed for %s when listing remote history',async scenario=>{
      const {agent,calls}=setup(scenario);
      await expect(agent.listHistorySessions!(route)).rejects.toThrow();
      for(const method of ['thread/read','thread/start','thread/resume','thread/turns/list','turn/start'])
        expect(calls(method)).toHaveLength(0);
      if(scenario==='changedAccount'||scenario==='staleIndex') expect(calls('thread/list')).toHaveLength(1);
      if(scenario==='account'||scenario==='workspace'||scenario==='untrustedTools') expect(calls('thread/list')).toHaveLength(0);
    });

  it('reuses an isolated, account-checked reader until closed, never opening or resuming a writer',async()=>{
    const {agent,localRun,spawn,calls}=setup('dialogue');
    try {
      await expect(agent.readHistory!(second!.cwd, existing)).rejects.toThrow();
      await expect(agent.readHistory!(route,existing,undefined,true)).rejects.toThrow();
      expect(spawn).not.toHaveBeenCalled();
      const page=await agent.readHistory!(route,existing);
      expect(page).toMatchObject({cwd:route,threadId:existing,turns:[
        {id:'turn',messages:[{role:'user',text:'hello'},{role:'assistant',text:'answer'}]},
      ]});
      const checked=calls('account/read').length;
      await agent.readHistory!(route,existing);
      expect(calls('account/read').length).toBeGreaterThan(checked);
      expect(spawn).toHaveBeenCalledTimes(1);
      await agent.closeHistory!();
      await agent.readHistory!(route,existing);
      expect(spawn).toHaveBeenCalledTimes(2);
      await expect(agent.readHistory!(route,'other')).rejects.toThrow();
      await agent.readHistory!(route,existing);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(calls('thread/turns/list')).toHaveLength(4);
      for(const args of calls('thread/list'))
        expect(args).toMatchObject({cwd:root,includedThreadIds:expect.any(Array),currentAccountOnly:true,archived:false});
      for(const method of ['thread/start','thread/resume','turn/start']) expect(calls(method)).toHaveLength(0);
      expect(localRun).not.toHaveBeenCalled();
    } finally {await agent.closeHistory!();}
  });

  it('expires the history transport on idle and does not reuse a stale host',async()=>{
    const {agent,spawn}=setup('dialogue');
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    try {
      await agent.readHistory!(route,existing);
      await vi.advanceTimersByTimeAsync(25_001);
      await agent.readHistory!(route,existing);
      expect(spawn).toHaveBeenCalledTimes(2);
      mocks.live=false;
      await expect(agent.readHistory!(route,existing)).rejects.toThrow();
      mocks.live=true;
      await agent.readHistory!(route,existing);
      expect(spawn).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      await agent.closeHistory!();
    }
  });

  it.each(['account','workspace','location','untrustedTools'] as const)('rejects %s before reading remote turns',async scenario=>{
    const {agent,calls}=setup(scenario);
    await expect(agent.readHistory!(route,existing)).rejects.toThrow();
    expect(calls('thread/turns/list')).toHaveLength(0);
    expect(calls('thread/read').some(args=>args.includeTurns)).toBe(false);
    expect(calls('thread/resume')).toHaveLength(0);
  });

  it.each([existing, undefined])('uses the project sandbox on open and turn for session %s', async sessionId => {
    vi.clearAllMocks();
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
    expect(calls('initialize')[0]?.capabilities).toMatchObject({ experimentalApi:true, requiredHumanApproval:true });
    expect(open).toMatchObject(policy);
    expect(open).not.toHaveProperty('projectId');
    if (sessionId) {
      expect(desktopProject).not.toHaveBeenCalled();
      expect(attachDesktopThread).not.toHaveBeenCalled();
    } else {
      expect(desktopProject).toHaveBeenCalledWith(root, expect.objectContaining({host,root}));
      expect(attachDesktopThread).toHaveBeenCalledWith(expect.objectContaining({
        hostId:host, cwd:root, projectId:'desktop-remote',
      }),created);
    }
    expect(calls('turn/start')).toEqual([expect.objectContaining({ ...policy, threadId })]);
    expect(localRun).not.toHaveBeenCalled();
  });

  it.each(['account', 'workspace', 'location', 'unsafe', 'foreign', 'missing', 'busy', 'activeTurn', 'offline',
    'untrustedTools', 'wrongProfile', 'autoReviewer', 'noApprovals', 'wrongThread'] as const)(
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
