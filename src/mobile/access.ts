import { openCloudflare } from './cloudflared';
import { createMobileServer, MobileError, type MobileHandler } from './server';

const TWO_HOURS = 2 * 60 * 60 * 1000;
type Ticket = { origin: string; code: string; linkToken: string; expiresAt?: number };
type Lease = {
  tunnel: Awaited<ReturnType<typeof openCloudflare>>;
  expiresAt: number;
  timer?: NodeJS.Timeout;
};

/** The listener owns its port throughout the bridge lifetime. A quick tunnel
 * is created only on an authenticated DM and can be replaced without touching
 * Feishu, the task queue, or the current Codex run. */
export function createWebAccess({origin, port}: {origin: string; port: number}, handle: MobileHandler) {
  const server = createMobileServer(origin, port, handle);
  let listening = false;
  let active: Lease | undefined;
  let opening: { controller: AbortController; result: Promise<Ticket> } | undefined;

  function revoke() {
    server.deactivate();
    const pending = opening;
    opening = undefined;
    pending?.controller.abort();
    const previous = active;
    active = undefined;
    clearTimeout(previous?.timer);
    previous?.tunnel.close();
  }

  function checkExpiry(lease: Lease) {
    if (lease !== active) return;
    const left = lease.expiresAt - Date.now();
    if (left <= 0) return revoke();
    // Recheck wall time on wake. The server independently checks the exact
    // deadline on every request, even if JS timers were suspended.
    lease.timer = setTimeout(() => checkExpiry(lease), Math.min(left, 30_000)).unref();
  }

  async function start(chat: string, message: string, signal: AbortSignal): Promise<Ticket> {
    const tunnel = await openCloudflare(port, signal);
    try {
      if (signal.aborted || !listening) throw new MobileError('已取消网页连接。');
      const expiresAt = Date.now() + TWO_HOURS;
      server.activate(tunnel.origin, expiresAt);
      const lease = active = { tunnel, expiresAt };
      void tunnel.done.then(() => {
        if (active === lease) revoke();
      });
      checkExpiry(lease);
      return { origin: tunnel.origin, ...server.pair(chat, message), expiresAt };
    } catch (err) {
      if (active?.tunnel === tunnel) revoke();
      else tunnel.close();
      throw err;
    }
  }

  async function pair(chat: string, message: string): Promise<Ticket> {
    if (!listening || !chat || !message) throw new MobileError('网页尚未就绪。');
    if (origin !== 'quick') return { origin, ...server.pair(chat, message) };
    if (active && active.expiresAt <= Date.now()) revoke();
    if (active) return {
      origin: active.tunnel.origin, expiresAt: active.expiresAt, ...server.pair(chat, message),
    };
    if (!opening) {
      const controller = new AbortController();
      const result = start(chat, message, controller.signal).finally(() => {
        if (opening?.controller === controller) opening = undefined;
      });
      opening = { controller, result };
    }
    return opening.result;
  }

  return {
    pair, revoke,
    async listen() {
      await server.listen();
      listening = true;
    },
    async close() {
      listening = false;
      revoke();
      await server.close();
    },
  };
}
