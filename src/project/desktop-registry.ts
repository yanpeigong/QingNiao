import { homedir } from 'node:os';
import { join, posix } from 'node:path';

export type PinnedHost = Readonly<{ host: string; hostId: string }>;
export type RemoteInfo = Readonly<{ host: string; root: string; label: string; git: boolean }>;
type Row = Record<string, unknown>;

function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error('远程登记表格式无效');
  return value.filter((row): row is Row => !!row && typeof row === 'object' && !Array.isArray(row));
}

function validText(text: unknown): text is string {
  return typeof text === 'string' && !!text.trim() && !/[\x00-\x1f\x7f]/.test(text);
}

// Only this private allowlist can introduce a new SSH alias. A desktop
// connection with the same name but a different identity is not trusted.
export function pinnedHosts(value: unknown): PinnedHost[] {
  const pins: PinnedHost[] = [];
  if (!Array.isArray(value)) return pins;
  for (const { host, hostId } of rows(value)) {
    if (!validText(host) || !/^[a-z0-9][a-z0-9._-]*$/i.test(host) ||
        host.toLowerCase() === 'local' || !validText(hostId) ||
        pins.some(pin => pin.host.toLowerCase() === host.toLowerCase() || pin.hostId === hostId)) {
      throw new Error('远程主机白名单无效');
    }
    pins.push({ host, hostId });
  }
  return pins;
}

function project(host: string, root: unknown, label: unknown, git: unknown): RemoteInfo | undefined {
  if (!validText(root) || !posix.isAbsolute(root) || root.endsWith('/') || posix.normalize(root) !== root) return;
  const name = label ?? posix.basename(root);
  if (!validText(name)) return;
  return { host, root, label: name.trim(), git: git === true };
}

export function cachedProjects(pins: PinnedHost[], value: unknown): RemoteInfo[] {
  const result: RemoteInfo[] = [];
  if (!Array.isArray(value)) return result;
  for (const row of rows(value)) {
    const pin = pins.find(p => p.host === row.host);
    const item = pin && project(pin.host, row.root, row.label, row.git);
    if (item) result.push(item);
  }
  return result;
}

export function readDesktopRegistry(pins: PinnedHost[]) {
  // Read both tables in a single SQLite snapshot without opening any of
  // Codex's chat or credential stores. Never create a missing settings DB.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const file = join(homedir(), '.codex', '.codex-global-state.sqlite');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 300 });
  try {
    const result = db.prepare(`
      SELECT key, value FROM settings WHERE scope = 'global'
      AND key IN ('remote-projects', 'codex-managed-remote-connections')
    `).all();
    const setting = (key: string) => {
      const value = result.find(row => row.key === key)?.value;
      if (typeof value !== 'string') throw new Error('桌面端远程登记表暂不可用');
      return rows(JSON.parse(value));
    };
    const connections = setting('codex-managed-remote-connections');
    const hosts = pins.filter(pin => connections.some(row =>
      row.hostId === pin.hostId && row.displayName === pin.host &&
      (row.alias == null || row.alias === pin.host)));
    const projects: RemoteInfo[] = [];
    for (const row of setting('remote-projects')) {
      const pin = hosts.find(p => p.hostId === row.hostId);
      const item = pin && project(pin.host, row.remotePath, row.label, row.isGitRepository);
      if (item) projects.push(item);
    }
    return { hosts, projects };
  } finally {
    db.close();
  }
}
