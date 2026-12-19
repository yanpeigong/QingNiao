import { readFile } from 'node:fs/promises';
import { paths } from '../config/paths';
import { writeAtomicFile } from '../config/atomic-file';
import { log } from '../core/logger';

interface WorkspaceData {
  chats: Record<string, { cwd?: string; host?: string }>;
  named: Record<string, string>;
}

export class WorkspaceStore {
  private data: WorkspaceData = { chats: {}, named: {} };
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(path: string = paths.workspacesFile) {
    this.path = path;
  }

  async load(): Promise<void> {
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
    return this.data.chats[chatId]?.cwd;
  }

  selectedHost(chatId: string): string | undefined {
    return this.data.chats[chatId]?.host;
  }

  selectHost(chatId: string, host: string): void {
    this.data.chats[chatId] = { host };
    this.schedulePersist();
  }

  setCwd(chatId: string, cwd: string): void {
    this.data.chats[chatId] = { ...this.data.chats[chatId], cwd };
    this.schedulePersist();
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
