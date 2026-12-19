import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readPrivateFile } from '../private-files';
import { requireTestRoot } from '../private-test';
import { liveAccess } from './access';
import { pinnedHosts } from './desktop-registry';

// Desktop groups SSH threads on the Mac, even when project/list on the
// remote is empty. Its sidebar ID and app-server's project ID are distinct.
export type DesktopProject = Readonly<{
  cwd: string;
  hostId: string;
  projectId: string;
  projectKind: 'remote' | 'local';
  nativeId?: string;
  alias?: string;
  token?: string;
}>;
type Remote = {host: string; root: string};
type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
const assignments = 'thread-project-assignments';
const hostIds = 'thread-project-membership-host-ids';
const mapping = 'app-server-project-id-by-legacy-project-id-by-host';

function invalid(): never {
  throw new Error('无法唯一确认 Mac Codex 的项目归属，请刷新项目或检查桌面端登记。');
}

function withSettings<T>(write: boolean, action: (db: DatabaseSync) => T): T {
  const file = join(homedir(), '.codex', '.codex-global-state.sqlite');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || realpathSync(file) !== file) invalid();
  const {DatabaseSync} = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: !write, timeout: 1000 });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name='settings'").get()) invalid();
    const result = action(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close(); // An unfinished transaction rolls back on close.
  }
}

function setting(db: DatabaseSync, key: string): unknown {
  const row = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?").get(key);
  if (!row) return undefined;
  if (typeof row.value !== 'string') invalid();
  return JSON.parse(row.value);
}

function lookup(db: DatabaseSync, cwd: string, alias?: string, expectedToken?: string): DesktopProject {
  const route = alias === undefined ? cwd : 'ssh://' + alias + cwd;
  const access = liveAccess();
  const authorized = access?.require(route, expectedToken);
  if (authorized && (authorized.host !== (alias ?? 'local') || authorized.root !== cwd)) invalid();
  let projectId: unknown;
  let hostId = 'local';
  if (alias !== undefined) {
    const pin = authorized ?? pinnedHosts(readPrivateFile('remote-hosts.json')).find(p => p.host === alias);
    const connections = setting(db, 'codex-managed-remote-connections');
    const projects = setting(db, 'remote-projects');
    if (!pin || !Array.isArray(connections) || !Array.isArray(projects) ||
        !connections.some(c => isRow(c) && c.hostId === pin.hostId && c.displayName === alias &&
          (c.alias == null || c.alias === alias))) invalid();
    hostId = pin.hostId;
    const matches = projects.filter(p => isRow(p) && p.hostId === hostId && p.remotePath === cwd);
    if (matches.length !== 1) invalid();
    projectId = matches[0].id;
    if (projects.filter(p => isRow(p) && p.id === projectId).length !== 1) invalid();
  } else {
    if (!authorized) requireTestRoot(cwd);
    const local = setting(db, 'local-projects');
    if (!isRow(local)) invalid();
    const matches = Object.entries(local).filter(([,p]) =>
      isRow(p) && Array.isArray(p.rootPaths) && p.rootPaths.includes(cwd));
    const [key,project] = matches[0] ?? [];
    if (matches.length !== 1 || !isRow(project) || project.id !== key) invalid();
    projectId = key;
  }
  if (!uuid(projectId) || (authorized &&
      (authorized.hostId !== hostId || authorized.projectId !== projectId))) invalid();
  const maps = setting(db, mapping);
  const map = isRow(maps) ? maps[hostId + ':' + join(homedir(), '.codex')] : undefined;
  const nativeId = isRow(map) ? map[projectId] : undefined;
  if (nativeId !== undefined && !uuid(nativeId)) invalid();
  return { cwd, projectId, hostId, projectKind: alias === undefined ? 'local' : 'remote',
    ...(alias ? {alias} : {}), ...(access ? {token:access.token(route)} : {}),
    ...(nativeId ? {nativeId} : {}) };
}

export function desktopProject(cwd: string, remote?: Remote): DesktopProject {
  if (remote && (remote.root !== cwd || !remote.host)) invalid();
  return withSettings(false, db => lookup(db, cwd, remote?.host));
}

// Only insert individual keys. Never overwrite a manual move, a deliberately
// ungrouped thread, or a thread on another host. No writes to chat history.
export function attachDesktopThread(project: DesktopProject, threadId: string): void {
  if (!uuid(threadId)) invalid();
  const alias = project.alias;
  if (project.projectKind === 'remote' && !alias) invalid();
  withSettings(true, db => {
    const current = lookup(db, project.cwd, alias, project.token);
    if (current.hostId !== project.hostId || current.projectId !== project.projectId ||
        current.nativeId !== project.nativeId || current.projectKind !== project.projectKind ||
        current.token !== project.token) invalid();
    const targets = setting(db, assignments);
    const hosts = setting(db, hostIds);
    const excluded = setting(db, 'projectless-thread-ids');
    if (!isRow(targets) || !isRow(hosts) || !Array.isArray(excluded) || excluded.includes(threadId)) invalid();
    const {projectId, projectKind, hostId} = current;
    const previous = targets[threadId];
    if ((Object.hasOwn(hosts, threadId) && hosts[threadId] !== hostId) ||
        (previous !== undefined && (!isRow(previous) || previous.projectId !== projectId ||
          previous.projectKind !== projectKind || (previous.hostId != null && previous.hostId !== hostId)))) invalid();
    const insert = db.prepare(`UPDATE settings SET value=json_insert(value, ?, json(?))
      WHERE scope='global' AND key=? AND json_type(value, ?) IS NULL`);
    const path = '$."' + threadId + '"';
    const add = (key: string, value: unknown) => {
      if (insert.run(path, JSON.stringify(value), key, path).changes !== 1) invalid();
    };
    if (!previous) add(assignments, {projectKind, projectId, ...(alias ? {hostId} : {})});
    if (!Object.hasOwn(hosts, threadId)) add(hostIds, hostId);
  });
}
