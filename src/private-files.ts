import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Both src/ and the bundled dist/ live one level below this installation.
// A selected project or the process's current directory must never supply a manifest.
const directory = fileURLToPath(new URL('../.tools/', import.meta.url));

export function privatePath(name: string): string {
  if (!/^[a-z0-9][a-z0-9_.-]*\.json$/i.test(name)) throw new Error('私人配置文件名无效');
  return join(directory, name);
}

export function readPrivateFile<T>(name: string): T | undefined {
  const file = privatePath(name);
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // Do not echo malformed JSON excerpts, credentials or local paths.
    throw new Error(`无法读取私人配置文件 ${name}`);
  }
}
