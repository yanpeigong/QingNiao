import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import type { PinnedHost } from './desktop-registry';

export type Candidate = Readonly<{
  cwd: string;
  root: string;
  host: string;
  hostId: string;
  projectId: string;
  name: string;
  identity: string;
  git: boolean;
}>;

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() &&
  !/[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Bidi_Control}]/u.test(v);
const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
const fingerprint = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function invalid(): never {
  throw new Error('无法核实 Mac Codex 的项目登记表。');
}

// Read only the three project settings, using the same database snapshot for
// both sides of the remote project/connection join. Never open a thread store.
function registry() {
  const file = join(homedir(), '.codex', '.codex-global-state.sqlite');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || realpathSync(file) !== file)
    invalid();
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 300 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
        db.prepare("PRAGMA main.table_list('settings')").get()?.type !== 'table' ||
        db.prepare("SELECT 1 FROM sqlite_schema WHERE tbl_name='settings' AND type='trigger'").get()) invalid();
    const rows = db.prepare(`SELECT key, value FROM main.settings WHERE scope='global'
      AND key IN ('local-projects', 'remote-projects', 'codex-managed-remote-connections')`).all();
    const map = new Map<string, unknown>();
    for (const { key, value } of rows) {
      if (typeof key !== 'string' || typeof value !== 'string' || map.has(key)) invalid();
      map.set(key, JSON.parse(value));
    }
    const local = map.get('local-projects');
    const remote = map.get('remote-projects');
    const connections = map.get('codex-managed-remote-connections');
    if (local === undefined && remote === undefined) invalid();
    if (local !== undefined && !record(local)) invalid();
    if (remote !== undefined && !Array.isArray(remote)) invalid();
    if (connections !== undefined && !Array.isArray(connections)) invalid();
    if (remote?.length && !connections) invalid();
    return { local: local ?? {}, remote: remote ?? [], connections: connections ?? [] };
  } finally {
    db.close();
  }
}

// An ambiguous alias must not resolve to the first connection returned by
// SQLite. Reserve both sides of every pin even when the original is offline.
function registeredHosts(rows: Row[], pins: readonly PinnedHost[]) {
  const hosts = new Map<string, PinnedHost & { connection: string }>();
  for (const row of rows) {
    const { hostId, displayName: host, alias, source, hostname, sshPort, identity } = row;
    if (!text(host) || !/^[a-z0-9][a-z0-9._-]*$/i.test(host) || host.toLowerCase() === 'local' ||
        !text(hostId) || hostId === 'local' || (alias != null && alias !== host)) continue;
    if (rows.some(other => other !== row && (other.hostId === hostId ||
        [other.displayName, other.alias].some(s => text(s) && s.toLowerCase() === host.toLowerCase())))) continue;
    const reserved = pins.find(p => p.hostId === hostId || p.host.toLowerCase() === host.toLowerCase());
    if (reserved && (reserved.host !== host || reserved.hostId !== hostId)) continue;
    if ((hostname != null && !text(hostname)) || (identity != null && !text(identity)) ||
        (sshPort != null && (typeof sshPort !== 'number' || !Number.isInteger(sshPort) ||
          sshPort < 1 || sshPort > 65535))) continue;
    if (source === 'discovered' && !alias) continue;
    if (source === 'codex-managed' && !hostname) continue;
    if (source != null && source !== 'discovered' && source !== 'codex-managed') continue;
    if (!reserved && !alias && source !== 'codex-managed') continue;
    const connection = fingerprint(source, alias, hostname, sshPort, identity);
    hosts.set(hostId, { host, hostId, connection });
  }
  return hosts;
}

function validPath(root: unknown): root is string {
  return text(root) && root.trim() === root && posix.isAbsolute(root) &&
    !root.endsWith('/') && posix.normalize(root) === root;
}

function localDirectory(root: string) {
  if (root === homedir() || homedir().startsWith(root + '/')) return;
  try {
    const stat = lstatSync(root, { bigint: true });
    if (stat.isDirectory() && realpathSync(root) === root) return [String(stat.dev), String(stat.ino)];
  } catch {
    // Disconnected drives and missing directories don't invalidate other projects.
  }
}

/** Discovery does not grant access, start SSH, or execute anything in the directory. */
export function readSnapshot(pins: readonly PinnedHost[]): { projects: Candidate[]; hosts: PinnedHost[] } {
  let source: ReturnType<typeof registry>;
  try { source = registry(); } catch { invalid(); }
  const connections = registeredHosts(source.connections.filter(record), pins);
  const projects: Candidate[] = [];
  const ids = new Map<string, number>();
  const routes = new Map<string, number>();
  function count(map: Map<string, number>, key: string) {
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  for (const [key, row] of Object.entries(source.local)) {
    if (!record(row) || !uuid(row.id)) continue;
    count(ids, row.id);
    if (!Array.isArray(row.rootPaths)) continue;
    for (const path of row.rootPaths) if (validPath(path)) count(routes, path);
    // A one-click grant is for exactly one root. Never broaden it to siblings.
    const [root] = row.rootPaths;
    if (row.id !== key || row.rootPaths.length !== 1 || !validPath(root)) continue;
    const name = row.name ?? posix.basename(root);
    const directory = localDirectory(root);
    if (!directory || !text(name)) continue;
    projects.push({
      cwd: root, root, host: 'local', hostId: 'local', projectId: key,
      name: name.trim(), git: row.isGitRepository === true,
      identity: fingerprint('local', key, root, directory),
    });
  }
  for (const row of source.remote) {
    if (!record(row) || !uuid(row.id) || !text(row.hostId)) continue;
    count(ids, row.id);
    const target = connections.get(row.hostId);
    const root = row.remotePath;
    if (!target || !validPath(root) || /^\/(?:root|(?:Users|home)(?:\/[^/]+)?)$/.test(root)) continue;
    const { host, hostId, connection } = target;
    const cwd = 'ssh://' + host + root;
    count(routes, cwd);
    const name = row.label ?? posix.basename(root);
    if (!text(name)) continue;
    projects.push({
      cwd, root, host, hostId, projectId: row.id, name: name.trim(), git: row.isGitRepository === true,
      identity: fingerprint('remote', row.id, host, hostId, root, connection),
    });
  }
  return {
    projects: projects.filter(p => ids.get(p.projectId) === 1 && routes.get(p.cwd) === 1),
    hosts: Array.from(connections.values(), ({ host, hostId }) => ({ host, hostId })),
  };
}
