import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/** Only expose messages deliberately written for the phone. */
export class MobileError extends Error {}

type Payload = Record<string, unknown>;
export type MobileHandler = (chat: string, messageId: string, action: string, data: Payload,
  current: () => boolean) => Promise<unknown>;
type Login = { chat: string; messageId: string; expires: number };
const MAX_BODY = 32 * 1024;
const SESSION_SECONDS = 12 * 60 * 60;
const files = new Map<string, [string, string]>([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/logo.png', ['logo.png', 'image/png']],
]);

/** Validate before installing a daemon as well as before opening a socket. */
export function mobileSite(origin: string, port: number) {
  const url = URL.parse(origin);
  const local = url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!url || (!local && url.protocol !== 'https:') || url.hostname.includes('*') || url.port === '0' ||
      (origin !== url.origin && origin !== url.origin + '/')) {
    throw Error('请填写完整的 HTTPS 站点根地址，本机调试可使用 http://127.0.0.1 加端口。');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('手机网页端口无效。');
  return url;
}

function equal(value: string, expected: string) {
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value ?? null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Payload | number> {
  if (req.headers['content-encoding'] ||
      !/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type'] ?? '')) return 415;
  if (Number(req.headers['content-length']) > MAX_BODY) return 413;
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep the socket alive long enough to send a 413 for a chunked request.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) return 413;
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Malformed input never reaches the action handler. */ }
  return 400;
}

export function createMobileServer(origin: string, port: number, handle: MobileHandler) {
  // Reserve the loopback port before cloudflared starts. No host is trusted
  // between tunnels or until the connector has registered its exact address.
  const quick = origin === 'quick';
  let site = quick ? undefined : { url: mobileSite(origin, port), expiresAt: Infinity };
  const secure = quick || site?.url.protocol === 'https:';
  const cookie = secure ? '__Host-qingniao' : 'qingniao_local';
  const setCookie = (token: string, age: number) =>
    cookie + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + age + (secure ? '; Secure' : '');
  let ticket: (Login & { code: string; linkToken: string; attempts: number }) | undefined;
  let session: (Login & { token: string }) | undefined;

  function pair(chat: string, messageId: string) {
    if (!chat || !messageId) throw Error('请在已绑定的飞书私聊中配对。');
    if (!site || site.expiresAt <= Date.now()) throw new MobileError('临时网页已关闭，请重新发送「网页」。');
    const code = String(randomInt(100_000_000)).padStart(8, '0');
    const linkToken = randomBytes(32).toString('base64url');
    ticket = { chat, messageId, code, linkToken, attempts: 5, expires: Math.min(site.expiresAt, Date.now() + 5 * 60_000) };
    return { code, linkToken };
  }

  function revoke() {
    ticket = session = undefined;
  }

  function activate(address: string, expiresAt: number) {
    if (!quick || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/.test(address) ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new MobileError('临时网页地址无效，请重试。');
    revoke();
    site = { url: mobileSite(address, port), expiresAt };
  }

  function deactivate() {
    if (quick) site = undefined;
    revoke();
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const fail = (status: number, error = '请求无效。') => {
      if (!req.complete) res.setHeader('Connection', 'close');
      json(res, status, { error });
    };
    // The TLS proxy must preserve the public Host. Never derive a trusted
    // origin from forwarding headers or allow a missing Origin on a POST.
    const target = site;
    if (!target || target.expiresAt <= Date.now() ||
        req.headersDistinct.host?.length !== 1 || req.headers.host !== target.url.host ||
        ((req.method === 'POST' || req.headers.origin !== undefined) && req.headers.origin !== target.url.origin)) {
      return fail(403);
    }
    const path = req.url ?? '';
    if (req.method === 'GET') {
      const file = files.get(path);
      if (!file) return fail(404);
      const body = await readFile(new URL('./mobile/' + file[0], import.meta.url));
      res.writeHead(200, { 'Content-Type': file[1] });
      return res.end(body);
    }
    const action = /^\/api\/([a-zA-Z][a-zA-Z0-9._-]{0,63})$/.exec(path)?.[1];
    if (req.method !== 'POST' || !action) return fail(404);

    // A delayed upload must never be applied to a newly issued ticket or
    // login. The same check is available to actions across their own awaits.
    const active = session;
    const current = () => !!active && active === session && site === target && active.expires > Date.now();
    const pending = ticket;
    if (action !== 'pair') {
      const cookies = req.headers.cookie?.split(';').map(v => v.trim()).filter(v => v.startsWith(cookie + '='));
      if (!active || !current() || cookies?.length !== 1 || !equal(cookies[0]!, cookie + '=' + active.token))
        return fail(401, '请重新配对。');
    }
    const data = await readBody(req);
    if (typeof data === 'number') return fail(data);
    if (action === 'pair') {
      // Both credentials redeem the same ticket. A stale button should never
      // spend a guess against the current card's short fallback code.
      const link = Object.hasOwn(data, 'linkToken');
      const invalid = link ? '链接已使用或已失效，请在飞书重新发送「网页」。' : '配对码有误或已失效。';
      if (site !== target || !pending || pending !== ticket || pending.expires <= Date.now()) return fail(403, invalid);
      if (link) {
        if (Object.hasOwn(data, 'code') || typeof data.linkToken !== 'string' ||
            !equal(data.linkToken, pending.linkToken)) return fail(403, invalid);
      } else if (typeof data.code !== 'string' || !equal(data.code, pending.code)) {
        if (--pending.attempts === 0) ticket = undefined;
        return fail(403, invalid);
      }
      ticket = undefined;
      const now = Date.now();
      session = { chat: pending.chat, messageId: pending.messageId, token: randomBytes(32).toString('base64url'),
        expires: Math.min(target.expiresAt, now + SESSION_SECONDS * 1000) };
      res.setHeader('Set-Cookie', setCookie(session.token, Math.ceil((session.expires - now) / 1000)));
      return json(res, 200, { ok: true });
    }
    if (!active || !current()) return fail(401, '请重新配对。');
    if (action === 'logout') {
      revoke();
      res.setHeader('Set-Cookie', setCookie('', 0));
      return json(res, 200, { ok: true });
    }
    try {
      const result = await handle(active.chat, active.messageId, action, data, current);
      if (!current()) return fail(401, '请重新配对。');
      json(res, 200, result);
    } catch (error) {
      if (!current()) return fail(401, '请重新配对。');
      if (error instanceof MobileError) return fail(400, error.message);
      throw error;
    }
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    void serve(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) json(res, 500, { error: '暂时无法处理请求。' });
    });
  });
  return {
    pair, revoke, activate, deactivate,
    listen: () => new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    }),
    close: () => new Promise<void>(resolve => {
      deactivate();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
