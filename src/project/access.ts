import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from '../config/paths';
import { readPrivateFile } from '../private-files';
import { cachedProjects, pinnedHosts, type PinnedHost } from './desktop-registry';
import { readSnapshot, type Candidate } from './desktop-snapshot';
import type { Project } from './types';

type Snapshot = ReturnType<typeof readSnapshot>;
type GrantFile = { version: 1; principal: string; grants: string[] };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const tokenOf = (p: Candidate) => (p.host === 'local' ? 'l' : 'r') + p.identity.slice(0, 32);
const keyOf = (p: Candidate) => p.host + '::' + p.root;
const denied = () => new Error('项目未授权或登记已变化，请重新发送「项目」核对。');

function load(file: string, principal: string): Set<string> | undefined {
  let st;
  try { st = lstatSync(file); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0 ||
      realpathSync(file) !== file) throw denied();
  let data: GrantFile;
  try { data = JSON.parse(readFileSync(file,'utf8')); } catch { throw denied(); }
  if (data?.version !== 1 || data.principal !== principal || !Array.isArray(data.grants) ||
      data.grants.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw denied();
  return new Set(data.grants);
}

// Serialize changes within the event loop. Never turn a failed save into a
// temporary in-memory grant. The store contains only opaque identities.
function persist(file: string, value: GrantFile) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o022) || realpathSync(dir) !== dir)
    throw denied();
  const tmp = file + '.tmp-' + randomBytes(16).toString('hex');
  try {
    writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* no partial file */ }
    throw err;
  }
}

export class ProjectAccess {
  private readonly principal: string;
  private readonly pins: PinnedHost[];
  private readonly seeds: Set<string>;
  private grants?: Set<string>;
  private entries = new Map<string, Candidate>();
  private tokens = new Map<string, string>();
  hosts: readonly PinnedHost[] = [];
  fresh = false;

  constructor(private owner: string, app: string, localSeeds: readonly string[],
    private file = join(paths.appDir, 'project-grants.json'),
    private snapshot: (pins: readonly PinnedHost[]) => Snapshot = readSnapshot) {
    if (!/^ou_[a-zA-Z0-9_-]+$/.test(owner) || !app) throw denied();
    this.principal = digest(JSON.stringify([owner, app]));
    this.pins = pinnedHosts(readPrivateFile('remote-hosts.json'));
    const remote = cachedProjects(this.pins, readPrivateFile('remote-projects.json'));
    this.seeds = new Set([...localSeeds, ...remote.map(p => 'ssh://' + p.host + p.root)]);
    this.grants = load(file, this.principal);
  }

  private save(grants: Set<string>) {
    persist(this.file, { version: 1, principal: this.principal, grants: [...grants].sort() });
    this.grants = grants;
  }

  refresh(): boolean {
    this.fresh = false;
    try {
      const { projects, hosts } = this.snapshot(this.pins);
      const entries = new Map(projects.map(p => [p.cwd, p]));
      const tokens = new Map(projects.map(p => [tokenOf(p), p.cwd]));
      if (entries.size !== projects.length || tokens.size !== projects.length) throw denied();
      // Only a first successful snapshot may migrate exact, previously
      // approved host/path pairs. Removed or replaced entries lose access.
      const allowed = new Set(projects.filter(p => this.grants ? this.grants.has(p.identity) :
        this.seeds.has(p.cwd) && (p.host === 'local' ||
          this.pins.some(pin => pin.host === p.host && pin.hostId === p.hostId))).map(p => p.identity));
      if (!this.grants || allowed.size !== this.grants.size) this.save(allowed);
      this.entries = entries;
      this.tokens = tokens;
      this.hosts = hosts;
      this.fresh = true;
    } catch {
      // Keep only enough stale data to show the last list. No grants,
      // session reads, SSH connections or commands without a fresh check.
    }
    return this.fresh;
  }

  list(): Project[] {
    return [...this.entries.values()].map(p => ({
      projectKey: keyOf(p), cwd: p.cwd, name: p.name, hostId: p.host,
      ...(p.host === 'local' ? { kind: 'local' as const } : { hostDisplayName: p.host }),
      ...(!this.grants?.has(p.identity) ? {pending:true} : {}),
    }));
  }

  lookup(cwd: string) { return this.entries.get(cwd); }

  token(cwd: string) {
    const p = this.entries.get(cwd);
    if (!p) throw denied();
    return tokenOf(p);
  }

  route(token: string) { return this.tokens.get(token); }

  approvedLocalRoots() {
    if (!this.refresh()) return [];
    return [...this.entries.values()].filter(p => p.host === 'local' && this.grants?.has(p.identity)).map(p => p.cwd);
  }

  require(cwd: string, token?: string): Candidate {
    if (!this.refresh()) throw denied();
    const p = this.entries.get(cwd);
    if (!p || !this.grants?.has(p.identity) || (token !== undefined && token !== tokenOf(p))) throw denied();
    return p;
  }

  grant(cwd: string, token: string, owner: string) {
    if (this.owner !== owner || !this.refresh()) throw denied();
    const p = this.entries.get(cwd);
    if (!p || !this.grants || tokenOf(p) !== token || this.grants.has(p.identity)) throw denied();
    this.save(new Set([...this.grants, p.identity]));
  }
}

// One private bridge process serves exactly one app and owner.
let current: ProjectAccess | undefined;
export function liveAccess() { return current; }

export function startProjectAccess(owner: string, app: string, seeds: readonly string[]) {
  current = new ProjectAccess(owner, app, seeds);
  return current;
}

export function grantProject(cwd: string, token: string, owner: string) {
  if (!current) throw denied();
  current.grant(cwd,token,owner);
}
