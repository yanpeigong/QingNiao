import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pinnedHosts } from './desktop-registry';
import {
  HOSTS, ROUTES, keyForRoute, refreshRemoteProjects, remoteInfo, remoteProjects, routeForToken, routeToken,
} from './routes';

const fixture = vi.hoisted(() => ({
  home: '',
  pins: [{ host: 'east', hostId: '1' }, { host: 'west', hostId: '2' }],
}));

vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(),
  homedir: () => fixture.home,
}));
vi.mock('../private-files', () => ({
  readPrivateFile: (file: string) => file === 'remote-hosts.json' ? fixture.pins : [
    { host: 'east', root: '/seed', label: 'Cached', git: true },
    { host: 'unknown', root: '/seed', label: 'Untrusted' },
  ],
}));
vi.mock('../private-test', () => ({
  PROJECT_ROOTS: ['/local'],
  requireTestRoot: (cwd: string) => {
    if (cwd !== '/local') throw new Error('Not local');
    return cwd;
  },
}));

const connections = fixture.pins.map(pin => ({ hostId: pin.hostId, displayName: pin.host, alias: null }));
const east = { hostId: '1', remotePath: '/work/demo', label: 'Demo' };
const west = { ...east, hostId: '2' };
let file: string;

beforeAll(() => {
  fixture.home = mkdtempSync(join(tmpdir(), 'bridge-registry-'));
  mkdirSync(join(fixture.home, '.codex'));
  file = join(fixture.home, '.codex', '.codex-global-state.sqlite');
});

afterAll(() => {
  rmSync(fixture.home, { recursive: true, force: true });
});

function store(projects: unknown, hosts: unknown = connections) {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))');
    const set = db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?,?)');
    set.run('global', 'codex-managed-remote-connections', JSON.stringify(hosts));
    set.run('global', 'remote-projects', JSON.stringify(projects));
    set.run('other', 'remote-projects', JSON.stringify([{ ...west, remotePath: '/other' }]));
  } finally {
    db.close();
  }
}

describe('desktop project registry', () => {
  it('does not create a missing database and filters untrusted cached entries', async () => {
    vi.resetModules();
    const isolated = await import('./routes');
    const previous = fixture.home;
    fixture.home = join(previous, 'empty');
    mkdirSync(join(fixture.home, '.codex'), { recursive: true });
    try {
      expect(isolated.refreshRemoteProjects()).toBe(false);
      expect(existsSync(join(fixture.home, '.codex', '.codex-global-state.sqlite'))).toBe(false);
      expect(isolated.ROUTES).toEqual(['/local', 'ssh://east/seed']);
    } finally {
      fixture.home = previous;
    }
  });

  it('handles insertion, rename, reorder and removal without remapping a card to another host', () => {
    store([east, west]);
    expect(refreshRemoteProjects()).toBe(true);
    expect(HOSTS).toEqual(['local', 'east', 'west']);
    const a = 'ssh://east/work/demo', b = 'ssh://west/work/demo';
    const tokenA = routeToken(a), tokenB = routeToken(b);
    expect(tokenA).toMatch(/^r[0-9a-f]{32}$/);
    expect(tokenA).not.toBe(tokenB);
    expect(keyForRoute(a)).not.toBe(keyForRoute(b));
    expect(routeToken('/local')).toBe('1');
    expect(routeForToken('1')).toBe('/local');
    expect(routeForToken('2')).toBeUndefined();
    expect(routeForToken('01')).toBeUndefined();
    store([west, { ...east, remotePath: '/new' }, { ...east, label: 'Updated' }]);
    expect(refreshRemoteProjects()).toBe(true);
    expect(ROUTES).toEqual(['/local', b, 'ssh://east/new', a]);
    expect(remoteInfo(a)?.label).toBe('Updated');
    expect(routeForToken(tokenA)).toBe(a);
    expect(routeToken(a)).toBe(tokenA);
    store([west]);
    expect(refreshRemoteProjects()).toBe(true);
    expect(routeForToken(tokenA)).toBeUndefined();
    expect(() => routeToken(a)).toThrow();
    expect(routeForToken(tokenB)).toBe(b);
    store([], []);
    expect(refreshRemoteProjects()).toBe(true);
    expect(ROUTES).toEqual(['/local']);
    expect(HOSTS).toEqual(['local']);
  });

  it('drops invalid paths, duplicate rows, unpinned connections, new identities and changed aliases', () => {
    store([
      ...['../a', '/x/../a', '/a//b', '/', '/x\nfoo', '/trailing/'].map(remotePath => ({ ...east, remotePath })),
      { ...east, label: 'a\nb', remotePath: '/x' }, east, east, west,
      { ...east, hostId: '3', remotePath: '/other' }, { ...west, hostId: '4' },
    ], [
      connections[0], { ...connections[1], alias: 'different' },
      { hostId: '3', displayName: 'third' }, { hostId: '4', displayName: 'west' },
    ]);
    expect(refreshRemoteProjects()).toBe(true);
    expect(HOSTS).toEqual(['local', 'east']);
    expect(remoteProjects().map(p => p.cwd)).toEqual(['ssh://east/work/demo']);
    expect(() => pinnedHosts([{ host: '-bad', hostId: '1' }])).toThrow();
    expect(() => pinnedHosts([...fixture.pins, { host: 'other', hostId: '2' }])).toThrow();
  });

  it('keeps the last successful snapshot when the registry is unreadable, then recovers', () => {
    store([west]);
    expect(refreshRemoteProjects()).toBe(true);
    const previous = ROUTES;
    store({ schema: 'unknown' });
    expect(refreshRemoteProjects()).toBe(false);
    expect(ROUTES).toBe(previous);
    store([]);
    expect(refreshRemoteProjects()).toBe(true);
    expect(ROUTES).toEqual(['/local']);
  });
});
