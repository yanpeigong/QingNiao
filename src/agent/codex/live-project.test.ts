import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startProjectAccess, type ProjectAccess } from '../../project/access';
import { attachDesktopThread, desktopProject } from '../../project/desktop-membership';
import { CodexAdapter } from './adapter';
import type { CodexAppServerClient } from './app-server';
import { RemoteEndpoint } from './remote-endpoint';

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
function fixture() {
  const adapter = new CodexAdapter({ privateTest: true });
  const client = (adapter as unknown as {client: CodexAppServerClient}).client;
  vi.spyOn(client, 'ensureStarted').mockResolvedValue();
  const rpc = vi.spyOn(client as unknown as {rpc: (method: string, p: unknown) => Promise<unknown>}, 'rpc')
    .mockImplementation(async method => {
      if (method === 'thread/list') return { data: [thread] };
      if (method === 'thread/read') return { thread };
      if (method === 'thread/resume') return {
        thread, cwd, runtimeWorkspaceRoots: [cwd], approvalPolicy: 'on-request', approvalsReviewer: 'user',
        activePermissionProfile: { id: 'bridge_private' },
        sandbox: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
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
