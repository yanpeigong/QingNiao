import type { ServiceWebOptions } from '../daemon/service-adapter';
import { quickProxy } from '../mobile/provision';
import { mobileSite } from '../mobile/server';

/** Keep foreground and launchd validation identical, before altering a running service. */
export function parseWebOptions(opts: { web?: string; webPort?: string }): ServiceWebOptions | undefined {
  if (opts.web === undefined) {
    if (opts.webPort !== undefined) throw Error('使用 --web-port 时请同时指定 --web quick 或 --web <访问地址>。');
    return;
  }
  const raw = opts.webPort ?? '4317';
  const port = Number(raw);
  if (!/^[0-9]{1,5}$/.test(raw) || port < 1 || port > 65535) throw Error('手机网页端口无效。');
  if (opts.web === 'quick') {
    return { origin: 'quick', port, quickProxy: quickProxy(process.env.QINGNIAO_QUICK_PROXY) };
  }
  return { origin: mobileSite(opts.web, port).origin, port };
}
