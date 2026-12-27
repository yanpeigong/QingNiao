import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from '../config/paths';
import { readPrivateFile } from '../private-files';
import { cachedProjects, pinnedHosts, type PinnedHost } from './desktop-registry';
import { readSnapshot, type Candidate } from './desktop-snapshot';
import type { Project } from './types';

type Snapshot = ReturnType<typeof readSnapshot>;
// Manual grants survive switching back to manual mode. Registrations are
// active only while following the desktop, and never seed a manual grant.
type GrantFile = { version: 1; principal: string; grants: string[]; registrations?: Record<string, string> };
type ProjectAccessOptions = { autoAuthorize?: boolean };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const tokenOf = (p: Candidate, registry: Map<string, string>) =>
  (p.host === 'local' ? 'l' : 'r') + (registry.get(p.identity) ?? p.identity.slice(0, 32));
const keyOf = (p: Candidate) => p.host + '::' + p.root;
const denied = () => new Error('项目未授权或登记已变化，请重新发送「项目」核对。');

function load(file: string, principal: string): GrantFile | undefined {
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
  const entries = data.registrations;
  if (entries !== undefined && (!entries || Array.isArray(entries) || typeof entries !== 'object' ||
      Object.entries(entries).some(([id, token]) => !/^[a-f0-9]{64}$/.test(id) ||
        typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token)) ||
      new Set(Object.values(entries)).size !== Object.keys(entries).length)) throw denied();
  return data;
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
  readonly autoAuthorize: boolean;
  private grants?: Set<string>;
  private registrations = new Map<string, string>();
  private entries = new Map<string, Candidate>();
  private tokens = new Map<string, string>();
  hosts: readonly PinnedHost[] = [];
  fresh = false;

  constructor(private owner: string, app: string, localSeeds: readonly string[],
    private file = join(paths.appDir, 'project-grants.json'),
    private snapshot: (pins: readonly PinnedHost[]) => Snapshot = readSnapshot,
    options: ProjectAccessOptions = {}) {
    if (!/^ou_[a-zA-Z0-9_-]+$/.test(owner) || !app) throw denied();
    this.principal = digest(JSON.stringify([owner, app]));
    this.pins = pinnedHosts(readPrivateFile('remote-hosts.json'));
    const remote = cachedProjects(this.pins, readPrivateFile('remote-projects.json'));
    this.seeds = new Set([...localSeeds, ...remote.map(p => 'ssh://' + p.host + p.root)]);
    this.autoAuthorize = options.autoAuthorize === true;
    const saved = load(file, this.principal);
    this.grants = saved && new Set(saved.grants);
    this.registrations = new Map(Object.entries(saved?.registrations ?? {}));
  }

  private save(grants: Set<string>, registrations = new Map<string, string>()) {
    persist(this.file, { version: 1, principal: this.principal, grants: [...grants].sort(),
      ...(registrations.size ? { registrations: Object.fromEntries(registrations) } : {}) });
    this.grants = grants;
    this.registrations = registrations;
  }

  private authorized(p: Candidate) {
    return this.autoAuthorize ? this.registrations.has(p.identity) : !!this.grants?.has(p.identity);
  }

  /** A path alone cannot migrate a saved DM or project group on upgrade. */
  manuallyGranted(cwd: string) {
    const p = this.entries.get(cwd);
    return this.fresh && !!p && this.grants?.has(p.identity) === true;
  }

  refresh(): boolean {
    this.fresh = false;
    try {
      const { projects, hosts } = this.snapshot(this.pins);
      const entries = new Map(projects.map(p => [p.cwd, p]));
      // A continuous registration has one stable token, even across restarts.
      // A removed/re-added root gets a new one, invalidating old approvals,
      // session selectors and web links even if its path and ID are reused.
      const registrations = new Map<string, string>();
      if (this.autoAuthorize) {
        for (const p of projects)
          registrations.set(p.identity, this.registrations.get(p.identity) ?? randomBytes(16).toString('hex'));
        if (registrations.size !== projects.length) throw denied();
      }
      const tokens = new Map(projects.map(p => [tokenOf(p, registrations), p.cwd]));
      if (entries.size !== projects.length || tokens.size !== projects.length) throw denied();
      // Only a first successful snapshot may migrate exact, previously
      // approved host/path pairs. Removed or replaced entries lose access.
      const allowed = new Set(projects.filter(p => this.grants ? this.grants.has(p.identity) :
        this.seeds.has(p.cwd) && (p.host === 'local' ||
          this.pins.some(pin => pin.host === p.host && pin.hostId === p.hostId))).map(p => p.identity));
      if (!this.grants || allowed.size !== this.grants.size || registrations.size !== this.registrations.size ||
          [...registrations].some(([id, token]) => this.registrations.get(id) !== token))
        this.save(allowed, registrations);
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
      ...(this.autoAuthorize ? { registryToken: this.token(p.cwd) } : {}),
      ...(!this.authorized(p) ? {pending:true} : {}),
    }));
  }

  lookup(cwd: string) { return this.entries.get(cwd); }

  token(cwd: string) {
    const p = this.entries.get(cwd);
    if (!p) throw denied();
    return tokenOf(p, this.registrations);
  }

  route(token: string) { return this.tokens.get(token); }

  approvedLocalRoots() {
    if (!this.refresh()) return [];
    return [...this.entries.values()].filter(p => p.host === 'local' && this.authorized(p)).map(p => p.cwd);
  }

  require(cwd: string, token?: string): Candidate {
    if (!this.refresh()) throw denied();
    const p = this.entries.get(cwd);
    if (!p || !this.authorized(p) || (token !== undefined && token !== this.token(cwd))) throw denied();
    return p;
  }

  grant(cwd: string, token: string, owner: string) {
    if (this.owner !== owner || !this.refresh()) throw denied();
    const p = this.entries.get(cwd);
    if (this.autoAuthorize || !p || !this.grants || this.token(cwd) !== token || this.grants.has(p.identity)) throw denied();
    this.save(new Set([...this.grants, p.identity]));
  }
}

// One private bridge process serves exactly one app and owner.
let current: ProjectAccess | undefined;
export function liveAccess() { return current; }

export function startProjectAccess(owner: string, app: string, seeds: readonly string[], options: ProjectAccessOptions = {}) {
  current = new ProjectAccess(owner, app, seeds, undefined, readSnapshot, options);
  return current;
}

export function grantProject(cwd: string, token: string, owner: string) {
  if (!current) throw denied();
  current.grant(cwd,token,owner);
}
