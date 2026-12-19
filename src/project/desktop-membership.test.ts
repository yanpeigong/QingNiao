import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_ROOTS } from '../private-test';
import { attachDesktopThread, desktopProject } from './desktop-membership';

// All files, including the allowlists, belong to this suite's temporary HOME.
const home = homedir();
if (!home.startsWith(realpathSync(process.env.BRIDGE_TEST_ROOT!) + sep)) {
  throw new Error('Expected isolated test home');
}
const state = join(home, '.codex');
const file = join(state, '.codex-global-state.sqlite');
const cwd = PROJECT_ROOTS[0]!;
const root = '/workspace/project-0';
const [local, native, thread, other] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
const remote = { host: 'demo-a', root };
const a = { id: randomUUID(), hostId: 'remote-demo-a', remotePath: root, label: 'Same name' };
const b = { ...a, id: randomUUID(), hostId: 'remote-demo-b' };
const connections = [a, b].map(({ hostId }) => ({
  hostId, displayName: hostId.slice('remote-'.length), alias: null,
}));
const assignments = 'thread-project-assignments';
const hosts = 'thread-project-membership-host-ids';
const previous = { projectKind: 'local', projectId: local };
let db: DatabaseSync;

function set(key: string, value: unknown) {
  db.prepare("INSERT OR REPLACE INTO settings VALUES ('global', ?, ?)").run(key, JSON.stringify(value));
}
function read(key: string) {
  const row = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?").get(key);
  return JSON.parse(String(row?.value));
}
function snapshot() {
  return db.prepare('SELECT * FROM settings ORDER BY scope, key').all();
}

beforeEach(() => {
  mkdirSync(state, { recursive: true });
  db = new DatabaseSync(file);
  db.exec(`PRAGMA user_version = 1;
    CREATE TABLE settings(scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scope,key)) WITHOUT ROWID;`);
  set('local-projects', { [local]: { id: local, rootPaths: [cwd] } });
  set('app-server-project-id-by-legacy-project-id-by-host', { ['local:' + state]: { [local]: native } });
  set('codex-managed-remote-connections', connections);
  set('remote-projects', [b, a]);
  set(assignments, { [other]: previous });
  set(hosts, { [other]: 'local' });
  set('projectless-thread-ids', []);
  db.prepare("INSERT INTO settings VALUES ('other', ?, '{}')").run(assignments);
});
afterEach(() => {
  if (db.isOpen) db.close();
  if (existsSync(file)) unlinkSync(file);
});

describe('desktop project membership', () => {
  it('uses the native ID for local execution and the desktop ID for the sidebar', () => {
    const project = desktopProject(cwd);
    expect(project).toMatchObject({ ...previous, hostId: 'local', nativeId: native, cwd });
    attachDesktopThread(project, thread);
    expect(read(assignments)).toEqual({ [other]: previous, [thread]: previous });
    expect(read(hosts)).toEqual({ [other]: 'local', [thread]: 'local' });
  });

  it('matches the exact host and root, preserves other memberships and safely retries', () => {
    const project = desktopProject(root, remote);
    const expected = { projectKind: 'remote', projectId: a.id, hostId: a.hostId };
    expect(project).toMatchObject({ ...expected, cwd: root });
    expect(desktopProject(root, { host: 'demo-b', root }).projectId).toBe(b.id);
    attachDesktopThread(project, thread);
    expect(read(assignments)).toEqual({ [other]: previous, [thread]: expected });
    expect(read(hosts)).toEqual({ [other]: 'local', [thread]: a.hostId });
    expect(db.prepare("SELECT value FROM settings WHERE scope='other'").get()?.value).toBe('{}');
    const saved = snapshot();
    attachDesktopThread(project, thread);
    expect(snapshot()).toEqual(saved);
  });

  it('rejects missing or ambiguous project records and a changed SSH identity', () => {
    expect(() => desktopProject(PROJECT_ROOTS[1]!)).toThrow();
    expect(() => desktopProject(root, { host: 'unknown', root })).toThrow();
    expect(() => desktopProject(root + '/child', remote)).toThrow();
    set('local-projects', {
      [local]: { id: local, rootPaths: [cwd] }, [other]: { id: other, rootPaths: [cwd] },
    });
    expect(() => desktopProject(cwd)).toThrow();
    set('remote-projects', [a, { ...a, id: randomUUID() }]);
    expect(() => desktopProject(root, remote)).toThrow();
    set('remote-projects', [a]);
    set('codex-managed-remote-connections', [{ ...connections[0], alias: 'different' }]);
    expect(() => desktopProject(root, remote)).toThrow();
  });

  it('checks the project again when a remote root is replaced after selection', () => {
    const project = desktopProject(root, remote);
    set('remote-projects', [b, { ...a, id: randomUUID() }]);
    const before = snapshot();
    expect(() => attachDesktopThread(project, thread)).toThrow();
    expect(snapshot()).toEqual(before);
  });

  it('rejects a malformed thread ID before touching either settings row', () => {
    const project = desktopProject(cwd);
    const before = snapshot();
    expect(() => attachDesktopThread(project, thread + '.another')).toThrow();
    expect(snapshot()).toEqual(before);
  });

  it('refuses settings updates with unexpected side effects', () => {
    const project = desktopProject(cwd);
    db.exec(`CREATE TRIGGER unexpected AFTER UPDATE ON settings BEGIN
      DELETE FROM settings WHERE scope='other';
    END;`);
    const before = snapshot();
    expect(() => attachDesktopThread(project, thread)).toThrow();
    expect(snapshot()).toEqual(before);
  });

  it.each([
    [assignments, { [thread]: previous }],
    [hosts, { [thread]: b.hostId }],
    ['projectless-thread-ids', [thread]],
    [hosts, []],
    [assignments, 'invalid'],
  ] as const)('never overwrites conflicting or invalid %s', (key, value) => {
    const project = desktopProject(root, remote);
    set(key, value);
    const before = snapshot();
    expect(() => attachDesktopThread(project, thread)).toThrow();
    expect(snapshot()).toEqual(before);
  });

  it('leaves an unknown settings schema intact and never creates a missing database', () => {
    const project = desktopProject(cwd);
    db.exec('PRAGMA user_version = 99');
    const before = snapshot();
    expect(() => attachDesktopThread(project, thread)).toThrow();
    expect(snapshot()).toEqual(before);
    db.close();
    unlinkSync(file);
    expect(() => desktopProject(cwd)).toThrow();
    expect(existsSync(file)).toBe(false);
  });
});
