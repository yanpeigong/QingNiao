import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prepareProvision } from './provision';
import { MobileError } from './server';

const START_TIMEOUT_MS = 80_000;
const BANNER_URL = /^(?:\S+ INF )?\|?\s*(https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)\s*\|?\s*$/;
const REGISTERED = /^(?:\S+ INF )?Registered tunnel connection(?:\s|$)/;
const CANCELLED = '已取消网页连接。';
const FAILED = '未能连接 Cloudflare，请检查 Mac 网络后重试。';

interface Tunnel {
  origin: string;
  done: Promise<void>;
  close(): void;
}

// cloudflared writes its banner to a log stream. Match only complete lines.
// Don't persist its output (including credentials), even in error messages.
function lines(onLine: (line: string) => void) {
  let rest = '';
  let skipping = false;
  return (chunk: Buffer) => {
    const parts = chunk.toString('utf8').split('\n');
    for (const [i, part] of parts.entries()) {
      if (rest.length + part.length > 4096) skipping = true;
      if (!skipping) rest += part;
      if (i === parts.length - 1) break;
      if (!skipping) onLine(rest);
      rest = '';
      skipping = false;
    }
  };
}

export async function openCloudflare(port: number, signal: AbortSignal): Promise<Tunnel> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MobileError('手机网页端口无效。');
  if (signal.aborted) throw new MobileError(CANCELLED);
  let provision: Awaited<ReturnType<typeof prepareProvision>> | undefined;
  try {
    provision = await prepareProvision(signal);
    if (signal.aborted) throw new MobileError(CANCELLED);
    const bundled = fileURLToPath(new URL('../.tools/cloudflared', import.meta.url));
    const args = ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0',
      '--grace-period', '1s', '--protocol', 'http2'];
    if (provision.url) args.push('--quick-service', provision.url);
    args.push('--url', 'http://127.0.0.1:' + port);
    // Do not pass Feishu secrets, inherited tunnel tokens or routing options.
    const { PATH, HOME } = process.env;
    const child = spawn(existsSync(bundled) ? bundled : 'cloudflared', args, {
      stdio: ['ignore', 'pipe', 'pipe'], env: { PATH, HOME },
    });

    return await new Promise<Tunnel>((resolve, reject) => {
      let state: 'opening' | 'ready' | 'stopping' | 'closed' = 'opening';
      let origin: string | undefined;
      let registered = false;
      let killTimer: NodeJS.Timeout | undefined;
      let finish!: () => void;
      const done = new Promise<void>(resolveDone => { finish = resolveDone; });
      const timeout = setTimeout(() => stop('Cloudflare 连接超时，请稍后重试。'), START_TIMEOUT_MS);
      const abort = () => stop(CANCELLED);
      const kill = () => { if (child.pid && state !== 'closed') child.kill('SIGKILL'); };

      function stop(message: string) {
        if (state === 'closed' || state === 'stopping') return;
        if (state === 'opening') reject(new MobileError(message));
        state = 'stopping';
        clearTimeout(timeout);
        if (child.pid) {
          killTimer = setTimeout(kill, 3000).unref();
          child.kill('SIGTERM');
        }
      }
      function closed() {
        if (state === 'closed') return;
        if (state === 'opening') reject(new MobileError(FAILED));
        state = 'closed';
        clearTimeout(timeout);
        clearTimeout(killTimer);
        signal.removeEventListener('abort', abort);
        process.off('exit', kill);
        finish();
      }
      function read(line: string) {
        if (state !== 'opening') return;
        if (line.includes('quick tunnel provisioning failed with status 429')) {
          stop('Cloudflare 暂时限制了申请次数，请稍后重新发送「网页」。');
          return;
        }
        origin ??= BANNER_URL.exec(line)?.[1];
        if (REGISTERED.test(line)) registered = true;
        if (origin && registered && child.exitCode === null && child.signalCode === null) {
          state = 'ready';
          clearTimeout(timeout);
          resolve({ origin, done, close: abort });
        }
      }
      signal.addEventListener('abort', abort, { once: true });
      process.once('exit', kill);
      child.on('error', error => stop((error as NodeJS.ErrnoException).code === 'ENOENT'
        ? '未安装 cloudflared，请先在 Mac 上安装。' : FAILED));
      child.once('exit', closed);
      child.once('close', closed); // spawn errors may have no exit event
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('error', () => stop(FAILED));
        stream.on('data', lines(read));
      }
    });
  } catch (error) {
    if (signal.aborted) throw new MobileError(CANCELLED);
    if (error instanceof MobileError) throw error;
    throw new MobileError(FAILED);
  } finally {
    provision?.close();
  }
}
