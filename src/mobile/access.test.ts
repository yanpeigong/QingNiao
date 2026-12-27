import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWebAccess } from './access';
import { openCloudflare } from './cloudflared';

vi.mock('./cloudflared', () => ({ openCloudflare: vi.fn() }));
const server = vi.hoisted(() => ({
  activate: vi.fn(), deactivate: vi.fn(), pair: vi.fn(), listen: vi.fn(), close: vi.fn(),
}));
vi.mock('./server', async original => ({
  ...await original<object>(), createMobileServer: () => server,
}));

function tunnel(host = 'first') {
  let exit!: () => void;
  const done = new Promise<void>(resolve => { exit = resolve; });
  return {origin: 'https://' + host + '.trycloudflare.com', close: vi.fn(), done, exit};
}
const launch = vi.mocked(openCloudflare);
const ttl = 7_200_000;
let web: ReturnType<typeof createWebAccess>;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  server.pair.mockImplementation((_chat, id) => ({code:id, linkToken:'link-'+id}));
  web = createWebAccess({origin: 'quick', port: 4317}, vi.fn());
  await web.listen();
});
afterEach(async () => {
  await web.close();
  vi.useRealTimers();
});

it('launches only on demand, shares startup and refreshes codes without moving the two-hour deadline', async () => {
  const first = tunnel();
  launch.mockResolvedValueOnce(first);
  expect(launch).not.toHaveBeenCalled();
  const expiresAt = Date.now() + ttl;
  const [a,b] = await Promise.all([web.pair('dm','m1'), web.pair('dm','m2')]);
  expect(a).toEqual({origin:first.origin,code:'m1',linkToken:'link-m1',expiresAt});
  expect(b).toEqual(a);
  expect(server.activate).toHaveBeenCalledExactlyOnceWith(first.origin,expiresAt);
  vi.advanceTimersByTime(ttl - 1);
  expect(await web.pair('dm','m3')).toEqual({...a,code:'m3',linkToken:'link-m3'});
  expect(launch).toHaveBeenCalledExactlyOnceWith(4317, expect.any(AbortSignal));
  expect(first.close).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(server.deactivate).toHaveBeenCalledOnce();
  expect(first.close).toHaveBeenCalledOnce();
  expect(server.close).not.toHaveBeenCalled();
  const second = tunnel('second');
  launch.mockResolvedValueOnce(second);
  expect(await web.pair('dm','m4')).toEqual({origin:second.origin,code:'m4',linkToken:'link-m4',expiresAt:expiresAt+ttl});
  first.exit();
  await first.done;
  expect(second.close).not.toHaveBeenCalled();
});

it('handles a sleeping Mac and invalidates a dead tunnel before issuing another link', async () => {
  const a = tunnel(), b = tunnel('b'), c = tunnel('c');
  launch.mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockResolvedValueOnce(c);
  await web.pair('dm','m1');
  vi.setSystemTime(Date.now()+ttl+5000);
  expect((await web.pair('dm','m2')).origin).toBe(b.origin);
  expect(a.close).toHaveBeenCalledOnce();
  b.exit();
  await b.done;
  expect(server.deactivate).toHaveBeenCalledTimes(2);
  expect((await web.pair('dm','m3')).origin).toBe(c.origin);
  await web.close();
  expect(c.close).toHaveBeenCalledOnce();
  await expect(web.pair('dm','m4')).rejects.toThrow('尚未就绪');
});

it('cancels a pending start without letting a late process replace the next one', async () => {
  const stale = tunnel(), valid = tunnel('valid');
  let resolve!: (value: typeof stale) => void;
  launch.mockReturnValueOnce(new Promise(r => {resolve=r;})).mockResolvedValueOnce(valid);
  const first = web.pair('dm','m1');
  web.revoke();
  expect(launch.mock.calls[0]![1].aborted).toBe(true);
  await web.pair('dm','m2');
  resolve(stale);
  await expect(first).rejects.toThrow('取消');
  expect(server.activate).toHaveBeenCalledOnce();
  expect(stale.close).toHaveBeenCalledOnce();
  expect(valid.close).not.toHaveBeenCalled();
  web.revoke();
  expect(valid.close).toHaveBeenCalledOnce();
});

it('allows a retry after registration fails', async () => {
  launch.mockRejectedValueOnce(Error('provider failure')).mockResolvedValueOnce(tunnel());
  await expect(web.pair('dm','m1')).rejects.toThrow();
  expect(server.pair).not.toHaveBeenCalled();
  await expect(web.pair('dm','m2')).resolves.toMatchObject({code:'m2'});
});

it('preserves a fixed address without starting a tunnel', async () => {
  const origin = 'http://127.0.0.1:4317';
  const fixed = createWebAccess({origin,port:4317}, vi.fn());
  await fixed.listen();
  expect(await fixed.pair('dm','m1')).toEqual({origin,code:'m1',linkToken:'link-m1'});
  expect(launch).not.toHaveBeenCalled();
  await fixed.close();
});
