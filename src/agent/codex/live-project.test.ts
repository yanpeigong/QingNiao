import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startProjectAccess, type ProjectAccess } from '../../project/access';
import { attachDesktopThread, desktopProject } from '../../project/desktop-membership';
import { CodexAdapter } from './adapter';
import type { CodexAppServerClient } from './app-server';
import { RemoteEndpoint } from './remote-endpoint';

vi.mock('../../project/remote-sync', () => ({ localAccount: () => 'test-user|test-workspace' }));

// Exercise discovery, the persisted grant and the real authorization gates.
// Only the Codex transport is faked. Never connect to an actual SSH host.
const home = homedir();
if (!home.startsWith(realpathSync(process.env.BRIDGE_TEST_ROOT!) + sep)) {
  throw new Error('Expected isolated test home');
}
const cwd = join(home, 'new-project');
const owner = 'ou_owner';
const host = 'example-new';
const root = '/workspace/new-project';
const route = 'ssh://' + host + root;
const hostId = 'new-connection';
const threadId = randomUUID();
const thread = { id: threadId, cwd, source: 'appServer', archived: false };
let db: DatabaseSync;
let access: ProjectAccess;

function set(name: string, value: unknown) {
  db.prepare("INSERT OR REPLACE INTO settings VALUES ('global', ?, ?)").run(name, JSON.stringify(value));
}
function replaceLocal() {
  const id = randomUUID();
  set('local-projects', { [id]: { id, rootPaths: [cwd], name: 'Example' } });
  return id;
}
function grant(path: string) {
  expect(access.refresh()).toBe(true);
  access.grant(path, access.token(path), owner);
}
function fixture(remote?: RemoteEndpoint) {
  const path = remote?.root ?? cwd;
  const active = { ...thread, cwd: path };
  const adapter = new CodexAdapter({ privateTest: true, remote });
  const client = (adapter as unknown as {client: CodexAppServerClient}).client;
  vi.spyOn(client, 'ensureStarted').mockResolvedValue();
  if (remote) {
    vi.spyOn(remote, 'spawn').mockImplementation(() => { throw Error('Unexpected SSH connection'); });
    vi.spyOn(client as unknown as {requestBeforeInitialized(method: string): Promise<unknown>}, 'requestBeforeInitialized')
      .mockImplementation(async method => {
        if (method !== 'account/read') throw Error('Unexpected initialization request');
        return { account: { type: 'chatgpt' }, userId: 'test-user', workspaceRouting: { chatgptAccountId: 'test-workspace' } };
      });
  }
  const rpc = vi.spyOn(client as unknown as {rpc: (method: string, p: unknown) => Promise<unknown>}, 'rpc')
    .mockImplementation(async method => {
      if (method === 'model/list') return { data: [{ model: 'test', supportedReasoningEfforts: [{reasoningEffort: 'high'}] }] };
      if (method === 'thread/list') return { data: [active] };
      if (method === 'thread/read') return { thread: active };
      if (method === 'thread/turns/list') return { data: [] };
      if (method === 'thread/resume') return {
        thread: active, cwd: path, runtimeWorkspaceRoots: [path], approvalPolicy: 'on-request', approvalsReviewer: 'user',
        activePermissionProfile: { id: remote ? ':workspace' : 'bridge_private' },
        sandbox: { type: 'workspaceWrite', writableRoots: [path], networkAccess: false },
      };
      if (method === 'turn/start') return { turn: { id: 'turn' } };
      return {};
    });
  return { adapter, client, rpc };
}

beforeAll(() => {
  mkdirSync(cwd);
  mkdirSync(join(home, '.codex'), { recursive: true });
  db = new DatabaseSync(join(home, '.codex', '.codex-global-state.sqlite'));
  db.exec(`PRAGMA user_version=1;
    CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key));`);
  access = startProjectAccess(owner, 'app', []);
});
afterAll(() => db.close());
beforeEach(() => {
  replaceLocal();
  set('codex-managed-remote-connections', [{hostId, displayName: host, alias: host, source: 'discovered'}]);
  set('remote-projects', [{hostId, id: randomUUID(), remotePath: root, label: 'Remote'}]);
  set('thread-project-assignments', {});
  set('thread-project-membership-host-ids', {});
  set('projectless-thread-ids', []);
  expect(access.refresh()).toBe(true);
});

describe('live project authorization at execution time', () => {
  it('allows the first newly approved local project without a restart or a seeded root', async () => {
    const { adapter, client, rpc } = fixture();
    await expect(adapter.listRecentSessions()).rejects.toThrow();
    await expect(adapter.listSessions(cwd)).rejects.toThrow();
    await expect(client.request('thread/start', { cwd })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
    grant(cwd);
    expect((await adapter.listRecentSessions()).map(t => t.cwd)).toEqual([cwd]);
    expect((await adapter.listSessions(cwd)).map(t => t.threadId)).toEqual([threadId]);
    const project = desktopProject(cwd);
    attachDesktopThread(project, threadId);
    set('local-projects', {});
    await expect(adapter.listSessions(cwd)).rejects.toThrow();
    expect(() => attachDesktopThread(project, randomUUID())).toThrow();
  });

  it('does not reuse a loaded session for a replacement directory, even after reauthorization', async () => {
    const { client, rpc } = fixture();
    grant(cwd);
    await client.request('thread/resume', {threadId, cwd});
    await client.request('turn/start', {threadId, cwd});
    replaceLocal();
    grant(cwd);
    rpc.mockClear();
    await expect(client.request('turn/steer', {threadId})).rejects.toThrow();
    await expect(client.request('turn/start', {threadId})).rejects.toThrow();
    await expect(client.request('turn/interrupt', {threadId: 'other', turnId:'turn'})).rejects.toThrow();
    await client.request('turn/interrupt', {threadId, turnId:'turn'});
    expect(rpc.mock.calls).toEqual([['turn/interrupt', {threadId, turnId:'turn'}]]);
  });

  it('denies a stale approval and can still interrupt the exact pending turn after removal', async () => {
    const { adapter, client, rpc } = fixture();
    grant(cwd);
    const respond = vi.spyOn(client,'respond').mockImplementation(() => {});
    const run = adapter.run({cwd, sessionId:threadId, model:'test', prompt:'test'});
    const events = run.events[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({type:'system'});
    (client as unknown as {handleLine(line:string):void}).handleLine(JSON.stringify({
      id:5, method:'item/commandExecution/requestApproval', params:{threadId, turnId:'turn', command:'sample'},
    }));
    const event = (await events.next()).value;
    expect(event).toMatchObject({type:'ui_request'});
    set('local-projects', {});
    expect(run.respondToUi!(event.request.id, {decision:'accept'})).toBe(false);
    expect(respond.mock.calls).toEqual([[5,{decision:'cancel'}]]);
    await run.waitForExit(100);
    expect(rpc).toHaveBeenCalledWith('turn/interrupt',{threadId, turnId:'turn'});
  });

  it('checks the approved remote identity for SSH and desktop membership, including new hosts', () => {
    expect(() => new RemoteEndpoint(route)).toThrow();
    expect(() => desktopProject(root, { host, root })).toThrow();
    grant(route);
    const endpoint = new RemoteEndpoint(route);
    endpoint.verify();
    const membership = desktopProject(root, endpoint);
    expect(membership.hostId).toBe(hostId);
    attachDesktopThread(membership, threadId);
    set('codex-managed-remote-connections', [{hostId, displayName:host, alias:host, source:'discovered', sshPort:2222}]);
    expect(() => endpoint.verify()).toThrow();
    grant(route);
    expect(() => endpoint.verify()).toThrow();
    expect(() => attachDesktopThread(membership, randomUUID())).toThrow();
    expect(() => new RemoteEndpoint(route).verify()).not.toThrow();
  });
});

describe('automatic project access and per-turn approvals', () => {
  beforeEach(() => {
    access = startProjectAccess(owner, 'app', [], { autoAuthorize: true });
    expect(access.refresh()).toBe(true);
  });
  afterEach(() => {
    access = startProjectAccess(owner, 'app', []);
  });

  async function running(remote: boolean) {
    const path = remote ? root : cwd;
    const { adapter, client, rpc } = fixture(remote ? new RemoteEndpoint(route) : undefined);
    const respond = vi.spyOn(client, 'respond').mockImplementation(() => {});
    const run = adapter.run({ cwd: path, sessionId: threadId, prompt: 'test', model: 'test', effort: 'high' });
    const events = run.events[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({ type: 'system', sessionId: threadId, cwd: path });
    const wire = client as unknown as { handleLine(line: string): void };
    const emit = (method: string, fields: Record<string, unknown>, id?: number) =>
      wire.handleLine(JSON.stringify({ id, method, params: { threadId, turnId: 'turn', ...fields } }));
    const request = async (id: number, method: string, fields: Record<string, unknown>) => {
      emit(method, fields, id);
      const event = (await events.next()).value;
      expect(event).toMatchObject({ type: 'ui_request', request: { method: 'approval' } });
      return event.request;
    };
    return { client, rpc, run, respond, emit, request, path };
  }

  it.each([false, true])('keeps the sandbox and asks about commands, permissions and patches (remote=%s)', async remote => {
    const { rpc, run, respond, emit, request, path } = await running(remote);
    const command = await request(5, 'item/commandExecution/requestApproval', {
      command: 'sample', availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
    });
    const policy = {
      threadId, cwd: path, runtimeWorkspaceRoots: [path], permissions: remote ? ':workspace' : 'bridge_private',
      approvalPolicy: 'on-request', approvalsReviewer: 'user',
    };
    expect(rpc).toHaveBeenCalledWith('thread/resume', expect.objectContaining(policy));
    expect(rpc).toHaveBeenCalledWith('turn/start', expect.objectContaining({ ...policy, model: 'test', effort: 'high' }));
    expect(command.decisions).toEqual(['accept', 'decline', 'cancel']);
    expect(run.respondToUi!(command.id, { decision: 'acceptForSession' })).toBe(false);
    expect(respond).not.toHaveBeenCalled();
    expect(run.respondToUi!(command.id, { decision: 'decline' })).toBe(true);

    const permissions = { network: { enabled: true } };
    const grant = await request(6, 'item/permissions/requestApproval', { permissions });
    expect(grant.approvalScope).toBe('turn');
    expect(respond.mock.calls).toEqual([[5, { decision: 'decline' }]]);
    expect(run.respondToUi!(grant.id, { decision: 'accept' })).toBe(true);
    expect(run.respondToUi!(grant.id, { decision: 'accept' })).toBe(false);
    expect(respond.mock.calls[1]).toEqual([6, { permissions, scope: 'turn' }]);

    const changes = [{ path: path + '/demo.txt', kind: { type: 'update' }, diff: '+proposed' }];
    emit('item/fileChange/patchUpdated', { itemId: 'edit', changes });
    const patch = await request(8, 'item/fileChange/requestApproval', { itemId: 'edit' });
    expect(patch.message).toContain(JSON.stringify(changes));
    expect(respond).toHaveBeenCalledTimes(2);
    expect(run.respondToUi!(patch.id, { decision: 'decline' })).toBe(true);
    expect(respond).toHaveBeenLastCalledWith(8, { decision: 'decline' });
    await run.stop();
  });

  it.each(['local project', 'remote project', 'SSH connection'])(
    'rejects a pending permission after replacing the %s at the same path', async replaced => {
      const local = replaced === 'local project';
      const original = access.token(local ? cwd : route);
      const { client, run, respond, request, rpc } = await running(!local);
      const grant = await request(7, 'item/permissions/requestApproval', { permissions: { network: { enabled: true } } });
      if (local) replaceLocal();
      else if (replaced === 'remote project') {
        set('remote-projects', [{ hostId, id: randomUUID(), remotePath: root, label: 'Remote' }]);
      } else {
        set('codex-managed-remote-connections', [{ hostId, displayName: host, alias: host, source: 'discovered', sshPort: 2222 }]);
      }
      // The replacement is eligible for a fresh task. Its predecessor's
      // approval and writer must remain bound to the old identity.
      const current = local ? cwd : route;
      expect(access.require(current).cwd).toBe(current);
      expect(access.token(current)).not.toBe(original);
      expect(run.respondToUi!(grant.id, { decision: 'accept' })).toBe(false);
      expect(respond.mock.calls).toEqual([[7, { permissions: {}, scope: 'turn' }]]);
      expect(await run.waitForExit(100)).toBe(true);
      expect(rpc).toHaveBeenCalledWith('turn/interrupt', { threadId, turnId: 'turn' });
      await expect(client.request('turn/steer', { threadId, expectedTurnId: 'turn' })).rejects.toThrow();
      expect(rpc).not.toHaveBeenCalledWith('turn/steer', expect.anything());
    },
  );
});
