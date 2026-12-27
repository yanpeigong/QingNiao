import { readFile } from 'node:fs/promises';
import { paths } from '../config/paths';
import { writeAtomicFile } from '../config/atomic-file';
import { log } from '../core/logger';
import { remoteInfo, routeToken } from '../project/routes';
import { liveAccess, type ProjectAccess } from '../project/access';

interface WorkspaceData {
  chats: Record<string, { cwd?: string; host?: string; browsing?: boolean; registryToken?: string }>;
  named: Record<string, string>;
}

export class WorkspaceStore {
  private data: WorkspaceData = { chats: {}, named: {} };
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;
  // A round-trip to the same directory must still invalidate earlier input.
  private readonly selections = new Map<string, symbol>();
  // The project may be restored after a restart. Permission to send work to
  // it must come from a fresh owner action and is never serialized.
  private readonly remoteGrants = new Map<string, { token: string; id: symbol }>();

  constructor(path: string = paths.workspacesFile) {
    this.path = path;
  }

  clearRemoteGrants(): void {
    this.remoteGrants.clear();
  }

  async load(): Promise<void> {
    this.clearRemoteGrants();
    this.selections.clear();
    try {
      const text = await readFile(this.path, 'utf8');
      const parsed = JSON.parse(text) as Partial<WorkspaceData>;
      this.data = {
        chats: parsed.chats ?? {},
        named: parsed.named ?? {},
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  cwdFor(chatId: string): string | undefined {
    const saved = this.data.chats[chatId];
    const access = liveAccess();
    if (saved?.cwd && access?.autoAuthorize && (!access.lookup(saved.cwd) ||
        access.token(saved.cwd) !== saved.registryToken)) return;
    return saved?.cwd;
  }

  // Only upgrade selections backed by an existing manual grant. A freshly
  // registered project must never inherit a removed project's conversation.
  syncDesktopSelections(access: ProjectAccess): string[] {
    const expired: string[] = [];
    if (!access.fresh || !access.autoAuthorize) return expired;
    for (const [chat, value] of Object.entries(this.data.chats)) {
      const { cwd, registryToken } = value;
      if (!cwd) continue;
      const current = access.lookup(cwd) && access.token(cwd);
      if (current && registryToken === current) continue;
      if (current && !registryToken && access.manuallyGranted(cwd)) {
        this.select(chat, { ...value, registryToken: current });
      } else {
        this.remoteGrants.delete(chat);
        this.select(chat, { host: value.host });
        expired.push(chat);
      }
    }
    return expired;
  }

  selectedHost(chatId: string): string | undefined {
    return this.data.chats[chatId]?.host;
  }

  isBrowsing(chatId: string): boolean {
    return this.data.chats[chatId]?.browsing === true;
  }

  selectionVersion(chatId: string): symbol | undefined {
    return this.selections.get(chatId);
  }

  private select(chatId: string, next: WorkspaceData['chats'][string]): void {
    const access = liveAccess();
    if (next.cwd && access?.autoAuthorize) next.registryToken = access.token(next.cwd);
    this.selections.set(chatId, Symbol('selection'));
    this.data.chats[chatId] = next;
    this.schedulePersist();
  }

  selectHost(chatId: string, host: string): void {
    this.remoteGrants.delete(chatId);
    this.select(chatId, { host });
  }

  setCwd(chatId: string, cwd: string): void {
    this.remoteGrants.delete(chatId);
    this.select(chatId, { ...this.data.chats[chatId], cwd, browsing: undefined });
  }

  browse(chatId: string, cwd: string): void {
    this.remoteGrants.delete(chatId);
    this.select(chatId, { ...this.data.chats[chatId], cwd, browsing: true });
  }

  setReady(chatId: string, cwd: string): void {
    const selected = this.data.chats[chatId];
    if (!selected || this.cwdFor(chatId) !== cwd) return;
    this.select(chatId, { ...selected, browsing: undefined });
  }

  enableRemote(chatId: string, cwd: string): void {
    const info = remoteInfo(cwd);
    if (!info || !chatId || this.selectedHost(chatId) !== info.host || this.cwdFor(chatId) !== cwd) {
      throw new Error('当前私聊没有选择此服务器项目。');
    }
    this.remoteGrants.set(chatId, { token: routeToken(cwd), id: Symbol('remote-selection') });
  }

  remoteGrant(chatId: string, cwd: string): symbol | undefined {
    const grant = this.remoteGrants.get(chatId);
    const info = remoteInfo(cwd);
    if (!grant || !info || this.selectedHost(chatId) !== info.host || this.cwdFor(chatId) !== cwd ||
        grant.token !== routeToken(cwd)) return;
    return grant.id;
  }

  remoteEnabled(chatId: string, cwd: string): boolean {
    return this.remoteGrant(chatId, cwd) !== undefined;
  }

  listNamed(): Record<string, string> {
    return { ...this.data.named };
  }

  getNamed(name: string): string | undefined {
    return this.data.named[name];
  }

  saveNamed(name: string, cwd: string): void {
    this.data.named[name] = cwd;
    this.schedulePersist();
  }

  removeNamed(name: string): boolean {
    if (!(name in this.data.named)) return false;
    delete this.data.named[name];
    this.schedulePersist();
    return true;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(async () => {
        await writeAtomicFile(this.path, `${JSON.stringify(this.data, null, 2)}\n`);
      })
      .catch((err: unknown) => {
        log.fail('workspace', err, { step: 'persist' });
      });
  }
}
