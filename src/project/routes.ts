import { createHash } from 'node:crypto';
import { readPrivateFile } from '../private-files';
import { PROJECT_ROOTS, requireTestRoot } from '../private-test';
import { cachedProjects, pinnedHosts, readDesktopRegistry, type PinnedHost, type RemoteInfo } from './desktop-registry';
import type { Project } from './types';
import { liveAccess } from './access';

export type { RemoteInfo } from './desktop-registry';

const pins = pinnedHosts(readPrivateFile('remote-hosts.json'));
let remote = new Map<string, RemoteInfo>();
let byToken = new Map<string, string>();
let tokens = new Map<string, string>();
export let HOSTS: readonly string[];
export let ROUTES: string[];

// Build a complete replacement before swapping any live lookups. Remote card
// actions must never change their meaning when rows move or disappear.
function install(hosts: PinnedHost[], projects: RemoteInfo[]) {
  const next = new Map<string, RemoteInfo>();
  const lookup = new Map<string, string>();
  const ids = new Map<string, string>();
  for (const item of projects) {
    const pin = hosts.find(p => p.host === item.host);
    const route = 'ssh://' + item.host + item.root;
    if (!pin || next.has(route)) continue;
    const token = 'r' + createHash('sha256').update(pin.hostId + '\0' + item.root).digest('hex').slice(0, 32);
    if (lookup.has(token)) throw new Error('远程项目标识重复');
    next.set(route, Object.freeze(item));
    ids.set(route, token);
    lookup.set(token, route);
  }
  remote = next;
  byToken = lookup;
  tokens = ids;
  HOSTS = Object.freeze(['local', ...hosts.map(h => h.host)]);
  ROUTES = [...PROJECT_ROOTS, ...next.keys()];
  Object.freeze(ROUTES);
}

install(pins, cachedProjects(pins, readPrivateFile('remote-projects.json')));

export function refreshRemoteProjects(): boolean {
  const access = liveAccess();
  if (access) {
    if (!access.refresh()) return false;
    HOSTS = Object.freeze(['local', ...access.hosts.map(h => h.host)]);
    ROUTES = access.list().map(p => p.cwd);
    Object.freeze(ROUTES);
    return true;
  }
  if (!pins.length) return false;
  try {
    const { hosts, projects } = readDesktopRegistry(pins);
    install(hosts, projects);
    return true;
  } catch {
    return false;
  }
}

export function routeToken(cwd: string): string {
  const access = liveAccess();
  if (access) return access.token(cwd);
  const index = PROJECT_ROOTS.indexOf(cwd);
  if (index !== -1) return String(index + 1);
  const token = tokens.get(cwd);
  if (!token) throw new Error('未知项目来源');
  return token;
}

export function routeForToken(token: string): string | undefined {
  const access = liveAccess();
  if (access) return access.route(token);
  if (/^[1-9]\d*$/.test(token)) return PROJECT_ROOTS[Number(token) - 1];
  return byToken.get(token);
}

export function remoteInfo(cwd?: string) {
  const access = liveAccess();
  if (access) {
    const p = cwd && access.lookup(cwd);
    if (p && p.host !== 'local') return { host:p.host, root:p.root, label:p.name, git:p.git };
    return;
  }
  return cwd ? remote.get(cwd) : undefined;
}

export function hostForRoute(cwd: string): string {
  const access = liveAccess();
  if (access) {
    const project = access.lookup(cwd);
    if (!project) throw new Error('未知项目来源');
    return project.host;
  }
  const host = remote.get(cwd)?.host;
  if (host) return host;
  if (PROJECT_ROOTS.includes(cwd)) return 'local';
  throw new Error('未知项目来源');
}

export function requireRoute(cwd?: string): string {
  const access = liveAccess();
  if (access && cwd) return access.require(cwd).cwd;
  return cwd && remote.has(cwd) ? cwd : requireTestRoot(cwd);
}

export function keyForRoute(cwd: string): string {
  const access = liveAccess();
  if (access) {
    const p = access.lookup(cwd);
    if (!p) throw new Error('项目已变化');
    return p.host + '::' + p.root;
  }
  const item = remote.get(cwd);
  if (item) return item.host + '::' + item.root;
  return 'local::' + requireTestRoot(cwd);
}

export function remoteProjects(): Project[] {
  const access = liveAccess();
  if (access) return access.list().filter(p => p.hostId !== 'local');
  return [...remote].map(([cwd, item]) => ({
    cwd, projectKey: keyForRoute(cwd), name: item.label,
    hostId: item.host, hostDisplayName: item.host,
  }));
}
