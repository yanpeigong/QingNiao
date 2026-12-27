import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareProvision } from './provision';

const cloud = vi.hoisted(() => vi.fn());
vi.mock('node:https', async original => ({...await original<object>(), request: cloud}));
const proxy = 'http://127.0.0.1:7890';
let controller: AbortController;
beforeEach(() => {
  controller = new AbortController();
  vi.stubEnv('QINGNIAO_QUICK_PROXY',proxy);
  cloud.mockReset();
});
afterEach(() => {
  controller.abort();
  vi.unstubAllEnvs();
});
it('uses the native connector unless a proxy is explicitly configured', async () => {
  vi.stubEnv('QINGNIAO_QUICK_PROXY',undefined);
  const p = await prepareProvision(controller.signal);
  expect(p.url).toBeUndefined();
  p.close();
  expect(cloud).not.toHaveBeenCalled();
});

it.each([200,429,302])('accepts a single empty POST and returns status %i without following redirects', async status => {
  cloud.mockImplementation((_url,_options,reply) => Object.assign(new EventEmitter(), {
    end() { reply(Object.assign(Readable.from(['{"success":true}']),{statusCode:status})); },
  }));
  const p = await prepareProvision(controller.signal);
  const url = p.url!+'/tunnel';
  try {
    expect(new URL(url).hostname).toBe('127.0.0.1');
    expect((await fetch(url)).status).toBe(404);
    expect((await fetch(url,{method:'POST',body:'text'})).status).toBe(404);
    expect((await fetch(url+'-other',{method:'POST'})).status).toBe(404);
    expect(cloud).not.toHaveBeenCalled();
    const res = await fetch(url,{method:'POST',headers:{Authorization:'private', Cookie:'not-for-cloudflare'}});
    expect(res.status).toBe(status===302 ? 502 : status);
    expect(await res.text()).toBe(status===200 ? '{"success":true}' : '');
    expect(cloud).toHaveBeenCalledOnce();
    const [target,opts] = cloud.mock.calls[0]!;
    expect(target).toBe('https://api.trycloudflare.com/tunnel');
    expect(opts.method).toBe('POST');
    expect(opts.agent.proxy.origin).toBe(proxy);
    expect(JSON.stringify(opts.headers)).not.toMatch(/private|not-for-cloudflare/);
    await expect(fetch(url,{method:'POST'})).rejects.toThrow();
  } finally { p.close(); }
});

it('closes an unused one-time endpoint on cancellation', async () => {
  const p = await prepareProvision(controller.signal);
  controller.abort();
  await expect(fetch(p.url!+'/tunnel',{method:'POST'})).rejects.toThrow();
  expect(cloud).not.toHaveBeenCalled();
});
