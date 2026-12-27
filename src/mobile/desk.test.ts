import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentForRoute } from '../agent/codex/for-route';
import type { AgentAdapter, AgentRun } from '../agent/types';
import { ActiveRuns } from '../bot/active-runs';
import { PendingQueue } from '../bot/pending-queue';
import { initialState } from '../card/run-state';
import type { Controls } from '../commands';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { keyForRoute, refreshRemoteProjects, remoteProjects, routeToken } from '../project/routes';
import type { HistoryPage, Project, SessionSummary } from '../project/types';
import { SessionStore } from '../session/store';
import { JsonTaskStore } from '../task/store';
import { WorkspaceStore } from '../workspace/store';
import { MobileDesk } from './desk';
import { MobileError } from './server';

// Use the isolated local and SSH routes from test/setup.ts, with real
// selection, grant and task stores. No process or network transport is used.
vi.mock('../agent/codex/for-route', () => ({ agentForRoute: vi.fn() }));
vi.mock('../config/atomic-file', () => ({ writeAtomicFile: async () => {} }));
vi.mock('../project/routes', async original => ({
  ...await original<object>(), refreshRemoteProjects: vi.fn(),
}));

const owner = 'ou_owner', chat = 'oc_dm', messageId = 'om_pair';
const cwd = PROJECT_ROOTS[0]!;
const local: Project = { cwd, projectKey: keyForRoute(cwd), name: 'Mac', hostId: 'local' };
const remote = remoteProjects()[0]!;
const pendingProject = { ...remoteProjects()[1]!, pending: true };
const localId = routeToken(cwd), remoteId = routeToken(remote.cwd);
const send = { project: remoteId, session: 'idle', prompt: 'test', requestId: 'request-1' };

function host(project: Project) {
  const { cwd, hostId } = project;
  const base: SessionSummary = { threadId: 'idle', status: 'idle', cwd, updatedAt: 1, preview: 'First' };
  const items: SessionSummary[] = [
    base, { ...base, threadId: 'active', name: 'Second', status: 'active', updatedAt: 2 },
    { ...base, threadId: 'archived', status: 'archived' }, { ...base, threadId: 'child', parentThreadId: 'idle' },
    { ...base, threadId: 'foreign', cwd: pendingProject.cwd },
  ];
  const page: HistoryPage = {
    cwd, threadId: 'idle', status: 'idle', updatedAt: 10, nextCursor: 'server-secret',
    turns: [{ id: 'turn', messages: [{ role: 'assistant', text: 'last answer' }] }],
  };
  const agent = {
    id: 'codex', displayName: 'Codex', isAvailable: async () => true,
    run: vi.fn(() => { throw Error('unexpected execution'); }),
    listModels: vi.fn(async () => [{ model: 'model-' + hostId, displayName: 'Mini', isDefault: true, efforts: ['low'] }]),
    listSessions: vi.fn(async () => items),
    listHistorySessions: vi.fn(async () => [base]),
    readHistory: vi.fn(async () => page),
    closeHistory: vi.fn(async () => {}),
  } satisfies AgentAdapter;
  return { agent, items, page };
}

beforeEach(() => {
  vi.mocked(agentForRoute).mockReset();
  vi.mocked(refreshRemoteProjects).mockReset().mockReturnValue(true);
});

function fixture() {
  const mac = host(local), ssh = host(remote);
  vi.mocked(agentForRoute).mockImplementation((agent, path) => {
    if (path === remote.cwd) return ssh.agent;
    if (path === cwd) return agent;
    throw Error('unexpected route');
  });
  const projects = [local, remote, pendingProject];
  const catalog = {
    list: vi.fn(async () => projects),
    get: vi.fn(async (key: string) => projects.find(p => p.projectKey === key)),
  };
  const controls: Controls = {
    cfg: { accounts: { app: { id: 'demo', secret: 'test', tenant: 'feishu' } }, preferences: personalPreferences(owner) },
    configPath: '', processId: 'test', restart: vi.fn(), exit: vi.fn(),
  };
  const workspaces = new WorkspaceStore(), sessions = new SessionStore(), taskStore = new JsonTaskStore();
  workspaces.setCwd(chat, cwd);
  sessions.set(chat, 'previous', cwd);
  const activeRuns = new ActiveRuns(), pending = new PendingQueue(100, vi.fn());
  const submit = vi.fn<ConstructorParameters<typeof MobileDesk>[0]['submit']>();
  const current = vi.fn(() => true);
  const desk = new MobileDesk({
    agent: mac.agent, controls, catalog, workspaces, sessions, activeRuns, taskStore, pending,
    direct: id => id === chat, submit,
  });
  const call = (action: string, data: Record<string, unknown> = {}) =>
    desk.handle(chat, messageId, action, data, current);
  const run = {
    events: (async function* () {})(), stop: vi.fn(async () => {}),
    waitForExit: async () => true, submitPrompt: vi.fn(async () => true),
  } satisfies AgentRun;
  return { mac, ssh, catalog, controls, workspaces, sessions, taskStore, activeRuns, pending,
    submit, current, desk, call, run };
}

async function running(f = fixture(), project = remote) {
  const projectId = routeToken(project.cwd);
  const job = (await f.call('send', {...send, project:projectId})).job!;
  const turn = f.submit.mock.calls[0]![1];
  const { taskId } = f.taskStore.create({
    scope: chat, chatId: chat, sourceMessageId: messageId, createdBy: owner, cwd: project.cwd,
    projectKey: project.projectKey, title: 'test',
  });
  f.taskStore.update(taskId, { codexThreadId: send.session });
  f.activeRuns.register(chat, f.run);
  turn.progress(taskId, 'working');
  const steer = { id: job.id, project: projectId, requestId: 'correction', prompt: 'adjust' };
  return { ...f, turn, taskId, job, steer };
}

describe('mobile project browsing', () => {
  it('keeps browsing separate from the DM, hides paths and never falls back to a local agent for SSH', async () => {
    const f = fixture();
    const version = f.workspaces.selectionVersion(chat);
    const listed = await f.call('projects');
    expect(listed.projects).toMatchObject([
      { id: localId, selected: true, session: 'previous' },
      { id: remoteId, selected: false, host: remote.hostId },
      { id: routeToken(pendingProject.cwd), pending: true },
    ]);
    expect(JSON.stringify(listed)).not.toContain(cwd);
    expect(JSON.stringify(listed)).not.toContain(remote.cwd);
    await expect(f.call('sessions', { project: localId })).resolves.toMatchObject({
      readOnly: false, sessions: [{ id: 'active', title: 'Second', active: true }, { id: 'idle', title: 'First' }],
    });
    const choice = await f.call('models', { project: remoteId });
    expect(choice.models?.[0]?.model).toBe('model-' + remote.hostId);
    expect(f.mac.agent.closeHistory).toHaveBeenCalledOnce();
    expect(f.mac.agent.listModels).not.toHaveBeenCalled();
    expect(f.ssh.agent.listModels).toHaveBeenCalledWith(remote.cwd);
    expect(f.workspaces.selectionVersion(chat)).toBe(version);
    expect(f.workspaces.remoteEnabled(chat, remote.cwd)).toBe(false);
    expect(f.submit).not.toHaveBeenCalled();
    f.desk.close();
    expect(f.ssh.agent.closeHistory).toHaveBeenCalledOnce();
    await expect(f.call('projects')).rejects.toThrow(MobileError);
  });

  it('rechecks the paired owner, DM, host, grant and authentication across awaits', async () => {
    const f = fixture();
    await expect(f.desk.handle('oc_group', messageId, 'projects', {}, f.current)).rejects.toThrow(MobileError);
    await expect(f.call('sessions', { project: 'unknown' })).rejects.toThrow(MobileError);
    await expect(f.call('send', { ...send, project: routeToken(pendingProject.cwd) })).rejects.toThrow(MobileError);
    f.catalog.get.mockResolvedValueOnce({ ...remote, hostId: 'different-host' });
    await expect(f.call('models', send)).rejects.toThrow(MobileError);
    expect(agentForRoute).not.toHaveBeenCalled();
    vi.mocked(agentForRoute).mockReturnValueOnce(f.mac.agent);
    await expect(f.call('sessions', send)).rejects.toThrow(MobileError);
    expect(f.mac.agent.listSessions).not.toHaveBeenCalled();
    f.ssh.agent.listSessions.mockImplementationOnce(async () => {
      f.current.mockReturnValue(false);
      return f.ssh.items;
    });
    await expect(f.call('send', send)).rejects.toThrow(MobileError);
    f.current.mockReturnValue(true);
    f.catalog.list.mockImplementationOnce(async () => {
      f.controls.cfg.preferences = personalPreferences('ou_other');
      return [local];
    });
    await expect(f.call('projects')).rejects.toThrow(MobileError);
    expect(f.submit).not.toHaveBeenCalled();
  });

  it('reuses pagination handles while polling, separately for each project', async () => {
    const f = fixture();
    const first = await f.call('history', send);
    expect((await f.call('history', send)).next).toBe(first.next);
    expect((await f.call('history', { ...send, project: localId })).next).not.toBe(first.next);
  });

  it('binds opaque history cursors to their project and session and verifies each returned page', async () => {
    const f = fixture();
    const page = await f.call('history', send);
    expect(page.turns).toEqual(f.ssh.page.turns);
    expect(page.next).toBeTruthy();
    expect(JSON.stringify(page)).not.toContain('server-secret');
    for (const change of [{ project: localId }, { session: 'other' }])
      await expect(f.call('history', { ...send, ...change, cursor: page.next })).rejects.toThrow(MobileError);
    expect(f.mac.agent.readHistory).not.toHaveBeenCalled();
    expect(f.ssh.agent.readHistory).toHaveBeenCalledOnce();
    await f.call('history', { ...send, cursor: page.next });
    expect(f.ssh.agent.readHistory).toHaveBeenLastCalledWith(remote.cwd, 'idle', 'server-secret');
    for (const change of [{ cwd }, { threadId: 'other' }, { status: 'archived' as const }]) {
      f.ssh.agent.readHistory.mockResolvedValueOnce({ ...f.ssh.page, ...change });
      await expect(f.call('history', send)).rejects.toThrow(MobileError);
    }
  });

  it('permits a read-only index on sandbox failure but never uses it to start a task', async () => {
    const f = fixture();
    f.ssh.agent.listSessions.mockRejectedValue(Object.assign(Error('沙箱不可用'), { name: 'RemoteAccessError' }));
    await expect(f.call('sessions', send)).resolves.toMatchObject({ readOnly: true, sessions: [{ id: 'idle' }] });
    await expect(f.call('send', send)).rejects.toThrow();
    f.ssh.agent.listSessions.mockRejectedValueOnce(Error('offline'));
    await expect(f.call('sessions', send)).rejects.toThrow();
    expect(f.ssh.agent.listHistorySessions).toHaveBeenCalledOnce();
    expect(f.submit).not.toHaveBeenCalled();
  });
});

describe('mobile execution in the paired DM', () => {
  it.each([local, remote])('sends a new task to $hostId and exposes only visible progress', async project => {
    const f = fixture(), id = routeToken(project.cwd), model = 'model-' + project.hostId;
    expect(await f.call('activity')).toEqual({ job: null });
    const request = { project: id, prompt: '  first  ', model, effort: 'low', requestId: 'first' };
    const job = (await f.call('send', request)).job!;
    expect(job).toMatchObject({ project: id, prompt: 'first', finished: false });
    expect(f.sessions.getRaw(chat)).toBeUndefined();
    expect(f.workspaces.selectedHost(chat)).toBe(project.hostId);
    expect(f.workspaces.isBrowsing(chat)).toBe(false);
    expect(f.workspaces.remoteEnabled(chat, project.cwd)).toBe(project === remote);
    const [msg, turn] = f.submit.mock.calls[0]!;
    expect(msg).toMatchObject({ chatId: chat, chatType: 'p2p', senderId: owner, messageId, content: 'first' });
    expect(turn).toMatchObject({ web: true, model, effort: 'low' });
    expect(await turn.ready()).toBe(true);
    await expect(f.call('send', send)).rejects.toThrow(MobileError);
    turn.bind('created');
    turn.progress('task', 'waiting', {
      ...initialState, footer: 'waiting_input', reasoning: { content: 'private detail', active: false },
      blocks: [{ kind: 'text', content: 'working', streaming: true }],
      ui: { statuses: { 代码改动: '+1' }, widgets: { 执行计划: { key: '执行计划', lines: ['test'] } } },
    });
    const activity = await f.call('activity');
    expect(activity.job).toMatchObject({ session: 'created', waiting: true, plan: ['test'], changes: '+1', reply: 'working' });
    expect(JSON.stringify(activity)).not.toContain('private detail');
    await turn.finish(undefined, 'done');
    await turn.finish('late');
    expect(turn.current()).toBe(false);
    expect((await f.call('activity')).job).toMatchObject({ waiting: false, finished: true, reply: 'done' });
    await expect(f.call('send', request)).rejects.toThrow(MobileError);
    expect(f.submit).toHaveBeenCalledOnce();
  });

  it('rejects invalid input, stale choices, mismatched sessions and changes of selection before rebinding', async () => {
    const f = fixture();
    for (const change of [
      { requestId: '' }, { prompt: ' ' }, { prompt: 'x'.repeat(6001) }, { prompt: 'a\0b' },
      { model: 'model-local' }, { model: 'model-' + remote.hostId, effort: 'high' },
      ...['missing', 'archived', 'foreign', 'active', 'child'].map(session => ({ session })),
    ]) await expect(f.call('send', { ...send, ...change })).rejects.toThrow(MobileError);
    f.pending.block(chat);
    await expect(f.call('send', send)).rejects.toThrow(MobileError);
    f.pending.unblock(chat);
    f.activeRuns.register(chat, f.run);
    await expect(f.call('send', send)).rejects.toThrow(MobileError);
    f.activeRuns.unregister(chat, f.run);
    f.ssh.agent.listSessions.mockImplementationOnce(async () => {
      f.workspaces.setCwd(chat, cwd);
      return f.ssh.items;
    });
    await expect(f.call('send', send)).rejects.toThrow(MobileError);
    expect(f.workspaces.cwdFor(chat)).toBe(cwd);
    expect(f.sessions.resumeFor(chat, cwd)).toBe('previous');
    expect(f.submit).not.toHaveBeenCalled();
  });

  it('resumes and steers only the matching active turn, without replaying an unconfirmed request', async () => {
    const f = await running();
    expect(f.sessions.resumeFor(chat, remote.cwd)).toBe('idle');
    expect(f.turn.current()).toBe(true);
    await expect(f.call('steer', f.steer)).resolves.toEqual({ ok: true });
    expect(f.run.submitPrompt).toHaveBeenCalledWith('steer', 'adjust', undefined, undefined);
    await expect(f.call('steer', f.steer)).rejects.toThrow(MobileError);
    const failed = { ...f.steer, requestId: 'failed', prompt: 'lost' };
    f.run.submitPrompt.mockRejectedValueOnce(Error('disconnect'));
    await expect(f.call('steer', failed)).rejects.toThrow(MobileError);
    await expect(f.call('steer', failed)).rejects.toThrow(MobileError);
    expect(f.run.submitPrompt).toHaveBeenCalledTimes(2);
    expect((await f.call('activity')).job?.adjustments).toEqual(['adjust']);
    expect(f.submit).toHaveBeenCalledOnce();
  });

  it('keeps the original local session and leaves control with the Mac once handed over', async () => {
    const f = fixture();
    for (const session of ['active', 'archived', 'foreign', 'child'])
      await expect(f.call('send', { ...send, project:localId, session })).rejects.toThrow(MobileError);
    const { turn, taskId, job, steer } = await running(f, local);
    expect(f.sessions.resumeFor(chat, cwd)).toBe('idle');
    turn.progress(taskId, '等待确认', { ...initialState, footer: 'waiting_input' });
    expect(job.waiting).toBe(true);
    expect(job.desktop).toBeUndefined();
    turn.progress(taskId, '正在执行', {
      ...initialState, footer: 'waiting_input',
      ui: { statuses: { 'Mac 接续': '等待 Mac 接收' }, widgets: {} },
    });
    expect((await f.call('activity')).job).toMatchObject({
      desktop:true, waiting:false, status:'等待 Mac 接收', session:'idle',
    });
    await expect(f.call('steer', steer)).rejects.toThrow(/Mac/);
    await expect(f.call('stop', { id:job.id })).rejects.toThrow(/Mac/);
    turn.progress(taskId, '执行中', {
      ...initialState,
      ui: { statuses: { 'Mac 接续': 'Mac 正在执行', 'Mac 轮次': 'exact-turn', hidden: 'private detail' }, widgets: {} },
    });
    turn.progress(taskId, 'late generic status');
    expect(job).toMatchObject({ status:'Mac 正在执行', turnId:'exact-turn' });
    expect(JSON.stringify(job)).not.toContain('private detail');
    await expect(f.call('steer', steer)).rejects.toThrow(/Mac/);
    await expect(f.call('stop', { id:job.id })).rejects.toThrow(/Mac/);
    expect(f.run.stop).not.toHaveBeenCalled();
    expect(f.run.submitPrompt).not.toHaveBeenCalled();
    await turn.finish(undefined, 'desktop reply');
    expect((await f.call('activity')).job).toMatchObject({
      desktop:true, finished:true, reply:'desktop reply', turnId:'exact-turn', session:'idle',
    });
  });

  it('allows stopping while the handoff request is awaiting confirmation in Feishu', async () => {
    const f = await running(fixture(), local);
    f.turn.progress(f.taskId, '等待确认', { ...initialState, footer: 'waiting_input' });
    await expect(f.call('stop', { id:f.job.id })).resolves.toEqual({ ok:true });
    expect(f.run.stop).toHaveBeenCalledOnce();
  });

  it('keeps the last diff out of polling and checks the project, session and job on explicit reads', async () => {
    const f = await running();
    f.turn.onTurnDiff!('+sensitive content');
    expect(JSON.stringify(await f.call('activity'))).not.toContain('sensitive');
    const request = { id: f.job.id, project: remoteId, session: 'idle' };
    for (const change of [{ id: 'old' }, { session: 'foreign' }, { project: localId }])
      await expect(f.call('diff', { ...request, ...change })).rejects.toThrow(MobileError);
    await expect(f.call('diff', request)).resolves.toEqual({ diff: '+sensitive content', truncated: false });
    f.turn.onTurnDiff!('a'.repeat(65535) + '😃');
    await f.turn.finish();
    f.turn.onTurnDiff!('delayed');
    await expect(f.call('diff', request)).resolves.toEqual({ diff: 'a'.repeat(65535), truncated: true });
    vi.mocked(refreshRemoteProjects).mockReturnValue(false);
    await expect(f.call('diff', request)).rejects.toThrow(MobileError);
  });

  it('releases a failed submission without silently retrying the same request', async () => {
    const f = fixture();
    f.submit.mockImplementationOnce(() => { throw Error('route changed'); });
    await expect(f.call('send', send)).rejects.toThrow(MobileError);
    await expect(f.call('send', send)).rejects.toThrow(MobileError);
    expect(f.submit).toHaveBeenCalledOnce();
    const next = await f.call('send', { ...send, requestId: 'retry' });
    expect(next.job?.finished).toBe(false);
    expect(f.submit).toHaveBeenCalledTimes(2);
  });

  it('ignores late progress from a finished job so it cannot overwrite the new task identifier', async () => {
    const f = fixture();
    await f.call('send', { ...send, project: localId, requestId: 'old' });
    const previous = f.submit.mock.calls[0]![1];
    previous.progress('old-task', 'running');
    await previous.finish(undefined, 'completed');
    f.submit.mockClear();
    const active = await running(f);
    previous.progress('old-task', 'delayed');
    active.turn.progress('unrelated-task', 'wrong run');
    expect((await f.call('activity')).job?.status).toBe('working');
    await expect(f.call('steer', active.steer)).resolves.toEqual({ ok: true });
    await expect(f.call('stop', { id: active.job.id })).resolves.toEqual({ ok: true });
    expect(active.run.stop).toHaveBeenCalledOnce();
  });

  it('refuses stale task references and approvals, while keeping stop available after revocation', async () => {
    const f = await running();
    for (const change of [{ id: 'old' }, { project: localId }])
      await expect(f.call('steer', { ...f.steer, ...change })).rejects.toThrow(MobileError);
    f.taskStore.update(f.taskId, { status: 'waiting_approval' });
    await expect(f.call('steer', f.steer)).rejects.toThrow(MobileError);
    f.taskStore.update(f.taskId, { status: 'running', codexThreadId: 'other' });
    await expect(f.call('steer', f.steer)).rejects.toThrow(MobileError);
    f.taskStore.update(f.taskId, { codexThreadId: 'idle' });
    f.workspaces.clearRemoteGrants();
    await expect(f.call('steer', f.steer)).rejects.toThrow(MobileError);
    f.workspaces.setCwd(chat, cwd);
    expect(f.turn.current()).toBe(false);
    expect(f.run.submitPrompt).not.toHaveBeenCalled();
    vi.mocked(refreshRemoteProjects).mockReturnValue(false);
    await expect(f.call('stop', { id: 'old' })).rejects.toThrow(MobileError);
    expect(f.run.stop).not.toHaveBeenCalled();
    await expect(f.call('stop', { id: f.job.id })).resolves.toEqual({ ok: true });
    await expect(f.call('stop', { id: f.job.id })).rejects.toThrow(MobileError);
    expect(f.run.stop).toHaveBeenCalledOnce();
  });
});
