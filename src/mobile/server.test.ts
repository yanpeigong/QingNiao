import { readFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMobileServer, MobileError } from './server';

vi.mock('node:fs/promises', async original => ({
  ...await original<object>(), readFile: vi.fn(async () => Buffer.from('asset')),
}));

const origin = 'https://phone.example:9443';
const servers: ReturnType<typeof createMobileServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

type Handler = Parameters<typeof createMobileServer>[2];
type Response = { status: number; headers: IncomingHttpHeaders; body: string };

async function start(handle: Handler = vi.fn(async () => ({ ok: true })), base = origin, quick = false) {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  if (!address || typeof address === 'string') throw Error('Missing test port');
  const port = address.port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const server = createMobileServer(quick ? 'quick' : base, port, handle);
  servers.push(server);
  await server.listen();

  function send(path: string, body?: string, extra: Record<string, string | undefined> = {}, method = body ? 'POST' : 'GET') {
    const headers: Record<string, string | undefined> = { Host: new URL(base).host, Origin: base, 'Content-Type': 'application/json', ...extra };
    for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
    return new Promise<Response>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers }, response => {
        let result = '';
        response.setEncoding('utf8');
        response.on('data', chunk => result += chunk);
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: result }));
        response.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  function pair(code: string) { return send('/api/pair', JSON.stringify({ code })); }
  async function login() {
    const result = await pair(server.pair('dm', 'message').code);
    expect(result.status).toBe(200);
    return result.headers['set-cookie']![0]!.split(';')[0]!;
  }
  return { server, send, pair, login };
}

describe('single-owner mobile server', () => {
  it('accepts only HTTPS or loopback HTTP site roots and valid ports', () => {
    for (const site of ['https://phone.example/', origin, 'http://localhost:8111', 'http://127.0.0.1:8111']) {
      expect(() => createMobileServer(site, 8111, vi.fn())).not.toThrow();
    }
    for (const site of ['http://phone.example', 'http://0.0.0.0', 'http://127.0.0.1.example', 'http://192.168.1.1',
      'https://*.example', 'ftp://phone.example', 'https://u:p@phone.example', origin + '/docs', origin + '/x/..',
      origin + '?x', origin + '#x', '']) {
      expect(() => createMobileServer(site, 8111, vi.fn())).toThrow();
    }
    for (const port of [0, 65_536, 1.5, NaN]) expect(() => createMobileServer(origin, port, vi.fn())).toThrow();
  });

  it('serves only fixed assets from the bundle with no caching, embedding or cross-origin access', async () => {
    const { send } = await start();
    for (const [path, file, mime] of [
      ['/', 'index.html', 'text/html'], ['/style.css', 'style.css', 'text/css'],
      ['/app.js', 'app.js', 'text/javascript'], ['/logo.png', 'logo.png', 'image/png'],
    ] as const) {
      const res = await send(path, undefined, { Origin: undefined });
      expect(res).toMatchObject({ status: 200, body: 'asset' });
      expect(readFile).toHaveBeenLastCalledWith(new URL('./mobile/' + file, import.meta.url));
      expect(res.headers['content-type']).toContain(mime);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    for (const path of ['/index.html', '/app.js?x', '/../cli.js', '/%2e%2e/cli.js', '/api/pair', '//style.css']) {
      expect((await send(path)).status).toBe(404);
    }
    expect((await send('/', undefined, { Host: 'foreign.example' })).status).toBe(403);
    expect(readFile).toHaveBeenCalledTimes(4);
  });

  it('accepts only a registered temporary host and expires access even while timers are suspended', async () => {
    const address = 'https://sample-123.trycloudflare.com';
    const handle = vi.fn<Handler>(async () => ({ok:true}));
    const {server, send, pair} = await start(handle,address,true);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    expect((await send('/')).status).toBe(403);
    expect(() => server.pair('dm','a')).toThrow(MobileError);
    for (const bad of [address + '.example',address + '/path',address + ':443','https://*.trycloudflare.com',
      'https://fake.test','https://a.b.trycloudflare.com','http://sample-123.trycloudflare.com']) {
      expect(() => server.activate(bad, 30_000)).toThrow(MobileError);
    }
    server.activate(address,30_000);
    expect((await send('/')).status).toBe(200);
    const res = await pair(server.pair('dm','b').code);
    const Cookie = res.headers['set-cookie']![0]!;
    expect(Cookie).toContain('Max-Age=20; Secure');
    const headers = {Cookie:Cookie.split(';')[0]!};
    expect((await send('/api/projects','{}',headers)).status).toBe(200);
    const {code} = server.pair('dm','c');
    clock.mockReturnValue(30_000);
    expect(handle.mock.calls[0]![4]()).toBe(false);
    expect((await send('/api/projects','{}',headers)).status).toBe(403);
    expect((await pair(code)).status).toBe(403);
    server.deactivate();
    server.activate(address,60_000);
    expect((await pair(code)).status).toBe(403);
    expect((await send('/api/projects','{}',headers)).status).toBe(401);
    server.deactivate();
    expect((await send('/')).status).toBe(403);
  });

  it('requires an exact public Host and Origin, and accepts only bounded JSON objects', async () => {
    const handle = vi.fn(async () => 'ok');
    const { send, login } = await start(handle);
    const Cookie = await login();
    for (const headers of [{ Origin: 'null' }, { Origin: undefined }, { Origin: 'https://phone.example' },
      { Origin: origin + '.example' }, { Host: '127.0.0.1', 'X-Forwarded-Host': 'phone.example:9443' }]) {
      expect((await send('/api/chat', '{}', { Cookie, ...headers })).status).toBe(403);
    }
    expect((await send('/api/chat', '{}', { Cookie }, 'OPTIONS')).status).toBe(404);
    expect((await send('/api/chat', '{}', { Cookie, 'Content-Type': 'text/plain' })).status).toBe(415);
    for (const body of ['[1]', 'null', 'false', '{"bad":']) {
      expect((await send('/api/chat', body, { Cookie })).status).toBe(400);
    }
    const big = JSON.stringify({ text: '大'.repeat(12_000) });
    expect((await send('/api/chat', big, { Cookie })).status).toBe(413);
    expect((await send('/api/chat', big, { Cookie, 'Transfer-Encoding': 'chunked' })).status).toBe(413);
    expect(handle).not.toHaveBeenCalled();
  });

  it('accepts a code once, pins the DM, replaces the prior login and clears access on logout', async () => {
    const handle = vi.fn<Handler>(async (_chat, _msg, _action, data) => ({ text: data.text }));
    const { server, pair, send, login } = await start(handle);
    expect((await send('/api/send', '{}')).status).toBe(401);
    const {code} = server.pair('dm1', 'message1');
    expect(code).toMatch(/^\d{8}$/);
    const paired = await pair(code);
    expect(JSON.parse(paired.body)).toEqual({ ok: true });
    const header = paired.headers['set-cookie']![0]!;
    expect(header).toMatch(/^__Host-qingniao=.+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200; Secure$/);
    const Cookie = header.split(';')[0]!;
    expect((await pair(code)).status).toBe(403);
    expect((await send('/api/send', '{}', { Cookie: Cookie + '; ' + Cookie })).status).toBe(401);
    const data = { text: '测试', chat: 'other' };
    const sent = await send('/api/send', JSON.stringify(data), { Cookie: 'another=x; ' + Cookie });
    expect(JSON.parse(sent.body)).toEqual({ text: '测试' });
    expect(handle).toHaveBeenCalledWith('dm1', 'message1', 'send', data, expect.any(Function));
    const second = await login();
    expect(handle.mock.calls[0]![4]()).toBe(false);
    expect((await send('/api/logout', '{}', { Cookie })).status).toBe(401);
    const logout = await send('/api/logout', '{}', { Cookie: second });
    expect(logout.headers['set-cookie']![0]).toContain('Max-Age=0');
    expect(JSON.parse(logout.body)).toEqual({ ok: true });
    expect((await send('/api/send', '{}', { Cookie: second })).status).toBe(401);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('redeems a button only by POST, together with the manual code, and binds its session to the requesting DM', async () => {
    const handle = vi.fn<Handler>(async () => ({ok:true}));
    const {server,send,pair} = await start(handle);
    const {code,linkToken} = server.pair('owner','request');
    expect(linkToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const body = JSON.stringify({linkToken});
    // Ordinary link previews receive only the app shell. URL fragments never reach HTTP.
    expect((await send('/')).status).toBe(200);
    expect((await send('/api/pair')).status).toBe(404);
    expect((await send('/api/pair',body,{Origin:'https://other.example'})).status).toBe(403);
    expect((await send('/api/pair',JSON.stringify({code,linkToken}))).status).toBe(403);
    expect((await send('/api/pair',JSON.stringify({linkToken:code}))).status).toBe(403);
    const results = await Promise.all([send('/api/pair',body),send('/api/pair',body)]);
    expect(results.map(r=>r.status).sort()).toEqual([200,403]);
    expect(JSON.stringify(results)).not.toContain(linkToken);
    const session = results.find(r=>r.status===200)!;
    const Cookie = session.headers['set-cookie']![0]!.split(';')[0]!;
    expect((await pair(code)).status).toBe(403);
    expect((await send('/api/projects','{}',{Cookie})).status).toBe(200);
    expect(handle).toHaveBeenCalledWith('owner','request','projects',{},expect.any(Function));
  });

  it('invalidates links on replacement, manual pairing, expiration, failed guesses and revocation', async () => {
    const {server,send,pair} = await start();
    const use = (linkToken: string) => send('/api/pair',JSON.stringify({linkToken}));
    const first = server.pair('dm','a');
    const next = server.pair('dm','b');
    expect(first.linkToken).not.toEqual(next.linkToken);
    for (let i=0; i<6; i++) expect((await use(first.linkToken)).status).toBe(403);
    expect((await pair(next.code)).status).toBe(200);
    expect((await use(next.linkToken)).status).toBe(403);
    const expired = server.pair('dm','c');
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+300_001);
    expect((await use(expired.linkToken)).status).toBe(403);
    const locked = server.pair('dm','d');
    for (let i=0; i<5; i++) await pair('bad');
    expect((await use(locked.linkToken)).status).toBe(403);
    const revoked = server.pair('dm','e');
    server.revoke();
    expect((await use(revoked.linkToken)).status).toBe(403);
  });

  it('expires tickets, counts incorrect guesses, and bounds even a valid cookie lifetime', async () => {
    const { server, pair, send, login } = await start(undefined, 'http://localhost:8111');
    const {code} = server.pair('dm1', 'message');
    for (let i = 0; i < 5; i++) expect((await pair('invalid')).status).toBe(403);
    expect((await pair(code)).status).toBe(403);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const {code:stale} = server.pair('dm2', 'message');
    clock.mockReturnValue(now + 300_000);
    expect((await pair(stale)).status).toBe(403);
    const Cookie = await login();
    expect(Cookie).toMatch(/^qingniao_local=/);
    expect((await send('/api/check', '{}', { Cookie })).status).toBe(200);
    clock.mockReturnValue(now + 300_000 + 43_200_000);
    expect((await send('/api/check', '{}', { Cookie })).status).toBe(401);
  });

  it('hides internal failures and discards late replies and pending tickets on revocation', async () => {
    const handle = vi.fn<Handler>();
    const { server, send, login, pair } = await start(handle);
    const Cookie = await login();
    handle.mockRejectedValueOnce(Error('/path/to/private/file')).mockRejectedValueOnce(new MobileError('请选择会话。'));
    const internal = await send('/api/chat', '{}', { Cookie });
    expect(internal.status).toBe(500);
    expect(internal.body).not.toContain('private');
    expect(JSON.parse((await send('/api/chat', '{}', { Cookie })).body)).toEqual({ error: '请选择会话。' });
    const {code} = server.pair('dm', 'message');
    handle.mockImplementationOnce(async (_chat, _id, _action, _data, current) => {
      expect(current()).toBe(true);
      await Promise.resolve();
      server.revoke();
      expect(current()).toBe(false);
      return 'private';
    });
    const stale = await send('/api/chat', '{}', { Cookie });
    expect(stale.status).toBe(401);
    expect(stale.body).not.toContain('private');
    expect((await pair(code)).status).toBe(403);
  });
});
