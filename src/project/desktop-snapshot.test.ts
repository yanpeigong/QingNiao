import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSnapshot } from './desktop-snapshot';

const home = homedir();
if (!home.startsWith(realpathSync(process.env.BRIDGE_TEST_ROOT!) + sep)) throw Error('Expected isolated HOME');
const file = join(home, '.codex', '.codex-global-state.sqlite');
const local = { id: randomUUID(), rootPaths: [join(home, 'demo-01')], name: 'First project' };
const pin = { host: 'studio', hostId: 'remote-studio' };
const managed = {
  hostId: pin.hostId, displayName: pin.host, source: 'codex-managed',
  hostname: 'someone@studio.invalid', sshPort: 2200, alias: null, identity: null,
};
const discovered = {
  hostId: 'remote-cabin', displayName: 'cabin', source: 'discovered',
  alias: 'cabin', hostname: null, sshPort: null, identity: null,
};
const remote = { id: randomUUID(), hostId: pin.hostId, remotePath: '/work/one', label: 'Remote' };
const other = { id: randomUUID(), hostId: discovered.hostId, remotePath: remote.remotePath };
let db: DatabaseSync;

function set(key: string, value: unknown) {
  db.prepare("INSERT OR REPLACE INTO settings VALUES ('global', ?, ?)").run(key, JSON.stringify(value));
}

const read = () => readSnapshot([pin]);
const byId = (id: string) => read().projects.find(p => p.projectId === id)!;

beforeEach(() => {
  mkdirSync(dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec(`PRAGMA user_version = 1;
    CREATE TABLE settings(scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scope, key)) WITHOUT ROWID;`);
  set('local-projects', { [local.id]: local });
  set('remote-projects', [remote, other]);
  set('codex-managed-remote-connections', [managed, discovered]);
});
afterEach(() => {
  if (db.isOpen) db.close();
  if (existsSync(file)) unlinkSync(file);
});

describe('read-only desktop discovery', () => {
  it('recognizes live hosts and local/remote projects without reading thread settings or other scopes', () => {
    db.exec(`INSERT INTO settings VALUES ('other', 'local-projects', 'invalid');
      INSERT INTO settings VALUES ('global', 'thread-project-assignments', 'invalid');`);
    const before = db.prepare('SELECT * FROM settings').all();
    const { hosts, projects } = read();
    expect(hosts).toEqual([pin, { host: 'cabin', hostId: discovered.hostId }]);
    expect(projects).toMatchObject([
      { cwd: local.rootPaths[0], host: 'local', hostId: 'local', name: local.name },
      { cwd: 'ssh://studio/work/one', host: 'studio', root: remote.remotePath, name: remote.label },
      { cwd: 'ssh://cabin/work/one', host: 'cabin', name: 'one' },
    ]);
    expect(new Set(projects.map(p => p.identity)).size).toBe(3);
    expect(projects.every(p => /^[a-f0-9]{64}$/.test(p.identity))).toBe(true);
    expect(JSON.stringify(projects)).not.toContain(managed.hostname);
    expect(db.prepare('SELECT * FROM settings').all()).toEqual(before);
  });

  it('tracks labels, additions, removals and ordering without changing existing grant identities', () => {
    const before = read().projects;
    const added = { id: randomUUID(), rootPaths: [join(home, 'demo-02')] };
    set('local-projects', { [added.id]: added, [local.id]: { ...local, name: 'Renamed' } });
    set('remote-projects', [other, { ...remote, label: 'Renamed remote' }]);
    set('codex-managed-remote-connections', [discovered, managed]);
    expect(byId(local.id).name).toBe('Renamed');
    expect(byId(remote.id).name).toBe('Renamed remote');
    expect(byId(added.id).name).toBe('demo-02');
    for (const p of before) expect(byId(p.projectId).identity).toBe(p.identity);
    set('local-projects', {});
    set('codex-managed-remote-connections', [discovered]);
    expect(read().projects.map(p => p.projectId)).toEqual([other.id]);
    expect(read().hosts.map(h => h.host)).toEqual(['cabin']);
  });

  it('changes identity on a replaced directory, changed root or new registration for the same path', () => {
    const path = join(home, 'replace');
    mkdirSync(path);
    const register = (root: string, id: string) =>
      set('local-projects', { [id]: { id, rootPaths: [root] } });
    register(path, local.id);
    const before = byId(local.id).identity;
    renameSync(path, path + '-old');
    expect(byId(local.id)).toBeUndefined();
    register(path + '-old', local.id);
    expect(byId(local.id).identity).not.toEqual(before);
    mkdirSync(path);
    register(path, local.id);
    const replaced = byId(local.id).identity;
    expect(replaced).not.toEqual(before);
    const newId = randomUUID();
    register(path, newId);
    expect(byId(newId).identity).not.toEqual(replaced);
  });

  it('changes remote identity on host edits and project replacement', () => {
    const before = byId(remote.id).identity;
    for (const change of [{ hostname: 'other.invalid' }, { sshPort: 2222 }, { identity: '/new' }]) {
      set('codex-managed-remote-connections', [{ ...managed, ...change }]);
      expect(byId(remote.id).identity).not.toEqual(before);
    }
    set('codex-managed-remote-connections', [managed]);
    set('remote-projects', [{ ...remote, remotePath: '/work/two' }]);
    expect(byId(remote.id).identity).not.toEqual(before);
    const id = randomUUID();
    set('remote-projects', [{ ...remote, id }]);
    expect(byId(id).identity).not.toEqual(before);
  });

  it('rejects pinned host substitutions and ambiguous aliases, including case changes', () => {
    for (const rows of [
      [{ ...managed, hostId: 'other-id' }],
      [{ ...managed, displayName: 'other' }],
      [{ ...managed, alias: 'other' }],
      [{ ...managed, sshPort: 0 }],
      [managed, { ...managed, displayName: 'other' }],
      [managed, { ...managed, displayName: 'Studio', hostId: 'other-id' }],
      [{ ...discovered, alias: 'invalid' }],
      [{ ...discovered, alias: '-x', displayName: '-x' }],
    ]) {
      set('codex-managed-remote-connections', rows);
      expect(read().hosts).toEqual([]);
      expect(read().projects.map(p => p.projectId)).toEqual([local.id]);
    }
  });

  it('rejects duplicate IDs, duplicate roots and multi-root grants', () => {
    const alt = randomUUID();
    set('local-projects', { [local.id]: local, [alt]: { ...local, id: alt } });
    set('remote-projects', [remote, { ...remote, id: randomUUID() }, other]);
    expect(read().projects.map(p => p.projectId)).toEqual([other.id]);
    set('local-projects', { [local.id]: { ...local, rootPaths: [...local.rootPaths, join(home, 'demo-02')] } });
    set('remote-projects', [remote, { ...other, id: remote.id }]);
    expect(read().projects).toEqual([]);
    set('local-projects', { [alt]: local });
    set('remote-projects', [{ ...remote, id: 'fake' }]);
    expect(read().projects).toEqual([]);
  });

  it('skips unsafe roots, symlink traversal, control characters and bidi labels', () => {
    const link = join(home, 'shortcut');
    symlinkSync(home, link);
    for (const path of ['/', home, dirname(home), 'relative', link, join(link, 'demo-01')]) {
      set('local-projects', { [local.id]: { ...local, rootPaths: [path] } });
      expect(byId(local.id)).toBeUndefined();
    }
    set('local-projects', { [local.id]: { ...local, name: 'bad\u202e' } });
    const paths = ['/', '/Users/person', '/home/person', '/root', 'relative', '/absolute/', '/one/../two',
      '/two//three', '/control\n', '/bidi\u2067'];
    set('remote-projects', [...paths.map(remotePath => ({ ...remote, id: randomUUID(), remotePath })),
      { ...other, label: 'fake\nlabel' }]);
    expect(read().projects).toEqual([]);
  });

  it('accepts local-only and remote-only installations but rejects a missing remote connection table', () => {
    db.exec("DELETE FROM settings WHERE key = 'local-projects'");
    expect(read().projects).toHaveLength(2);
    db.exec("DELETE FROM settings WHERE key = 'codex-managed-remote-connections'");
    expect(read).toThrow();
    db.exec("DELETE FROM settings WHERE key = 'remote-projects'");
    expect(read).toThrow();
    set('local-projects', { [local.id]: local });
    expect(read().projects.map(p => p.projectId)).toEqual([local.id]);
    expect(read().hosts).toEqual([]);
  });

  it('rejects malformed settings, unsupported schemas, a symlink or a missing database', () => {
    set('remote-projects', {});
    expect(read).toThrow();
    set('remote-projects', []);
    db.exec('PRAGMA user_version = 2');
    expect(read).toThrow();
    db.exec('PRAGMA user_version = 1; CREATE TRIGGER bad AFTER INSERT ON settings BEGIN SELECT 1; END');
    expect(read).toThrow();
    db.exec('DROP TRIGGER bad');
    db.close();
    renameSync(file, file + '.old');
    expect(read).toThrow();
    expect(existsSync(file)).toBe(false);
    symlinkSync(file + '.old', file);
    expect(read).toThrow();
  });
});
