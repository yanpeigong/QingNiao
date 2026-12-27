import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';

export function quickProxy(value?: string): string | undefined {
  if (value === undefined) return;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(value);
  if (!match || Number(match[1]) > 65535) {
    throw Error('QINGNIAO_QUICK_PROXY 仅支持 http://127.0.0.1 加端口。');
  }
  return 'http://127.0.0.1:' + match[1];
}

type Provision = { url?: string; close(): void };

// Some cloudflared versions ignore HTTPS_PROXY when requesting a quick
// tunnel. Only when explicitly configured, pass that single empty POST to
// Cloudflare via the local proxy. Never forward a caller-supplied destination,
// headers, credentials or body. The response goes directly to cloudflared.
export async function prepareProvision(signal: AbortSignal): Promise<Provision> {
  signal.throwIfAborted();
  const proxy = quickProxy(process.env.QINGNIAO_QUICK_PROXY);
  if (!proxy) return { close() {} };

  const path = '/' + randomBytes(32).toString('hex');
  const controller = new AbortController();
  const agent = new HttpsProxyAgent(proxy, { negotiate: false });
  let used = false;
  const listener = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    if (used || req.method !== 'POST' || req.url !== path + '/tunnel' ||
        req.headers['transfer-encoding'] || (req.headers['content-length'] ?? '0') !== '0') {
      res.writeHead(404).end();
      return;
    }
    used = true;
    listener.close();
    const fail = () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    };
    const upstream = request('https://api.trycloudflare.com/tunnel', {
      method: 'POST', agent, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18_000)]),
      headers: { 'Content-Type': 'application/json', 'Content-Length': '0',
        'User-Agent': req.headers['user-agent']?.slice(0, 128) || 'cloudflared' },
    }, response => {
      const status = response.statusCode ?? 502;
      if (status !== 200) {
        response.resume();
        res.writeHead(status === 429 ? 429 : 502).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      response.on('error', fail);
      response.pipe(res);
    });
    upstream.on('error', fail);
    upstream.end();
  });
  listener.maxConnections = 4;
  function close() {
    signal.removeEventListener('abort', close);
    controller.abort();
    agent.destroy();
    listener.close();
    listener.closeAllConnections();
  }
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        listener.off('error', reject);
        resolve();
      });
    });
    signal.throwIfAborted();
    signal.addEventListener('abort', close, { once: true });
    const bound = listener.address();
    if (!bound || typeof bound === 'string') throw Error('临时连接初始化失败。');
    return { url: 'http://127.0.0.1:' + bound.port + path, close };
  } catch (error) {
    close();
    throw error;
  }
}
