import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCloudflare } from './cloudflared';
import { MobileError } from './server';

const { spawn, exists, provision, release } = vi.hoisted(() => ({
  spawn: vi.fn(), exists: vi.fn(), provision: vi.fn(), release: vi.fn(),
}));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('node:fs', async original => ({ ...await original<object>(), existsSync: exists }));
vi.mock('./provision', () => ({ prepareProvision: provision }));

const origin = 'https://new-demo-123.trycloudflare.com';
const registered = '2026-12-01T16:08:35Z INF Registered tunnel connection connIndex=0\n';
const banner = '2026-12-01T16:08:34Z INF |  ' + origin + '         |\n';

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    pid: 999, stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
}
let child: ReturnType<typeof fakeChild>;
let controller: AbortController;
beforeEach(() => {
  vi.useFakeTimers();
  controller = new AbortController();
  child = fakeChild();
  spawn.mockReturnValue(child);
  exists.mockReturnValue(true);
  provision.mockResolvedValue({ url: undefined, close: release });
});
afterEach(() => {
  child.emit('close');
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('cloudflared process', () => {
  it('opens only the requested loopback port, waiting for both a full banner and registration', async () => {
    const relay = 'http://127.0.0.1:54321/one-use';
    provision.mockResolvedValue({ url: relay, close: release });
    const result = openCloudflare(4321, controller.signal);
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledWith(expect.stringMatching(/\/\.tools\/cloudflared$/), [
      'tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', '--grace-period', '1s',
      '--protocol', 'http2', '--quick-service', relay, '--url', 'http://127.0.0.1:4321',
    ], expect.objectContaining({ stdio: ['ignore','pipe','pipe'] }));
    expect(Object.keys(spawn.mock.calls[0]![2].env)).toEqual(['PATH','HOME']);
    child.stderr.write(banner.slice(0, -11));
    child.stderr.write(banner.slice(-11));
    child.stderr.write('An error instead of Registered tunnel connection\n');
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    child.stdout.write(registered);
    const tunnel = await result;
    expect(tunnel.origin).toBe(origin);
    expect(release).toHaveBeenCalledTimes(1);
    const onDone = vi.fn();
    void tunnel.done.then(onDone);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(child.kill).not.toHaveBeenCalled();
    tunnel.close();
    controller.abort();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(3000);
    expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
    expect(onDone).not.toHaveBeenCalled();
    child.emit('exit');
    await tunnel.done;
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('can use PATH and recognizes registration first, rejecting lookalikes and truncated log fragments', async () => {
    exists.mockReturnValue(false);
    const result = openCloudflare(4317, controller.signal);
    await Promise.resolve();
    expect(spawn.mock.calls[0]![0]).toBe('cloudflared');
    expect(spawn.mock.calls[0]![1]).not.toContain('--quick-service');
    child.stderr.write(registered);
    for (const wrong of [origin + '.bad', origin + ':443', origin + '/other', origin + '@bad',
      'ERR an unrelated link https://other.trycloudflare.com',
      'https://foo.bar.trycloudflare.com', 'https://-invalid.trycloudflare.com', 'http://foo.trycloudflare.com']) {
      child.stderr.write(wrong + '\n');
    }
    child.stderr.write('x'.repeat(8192));
    child.stderr.write(' https://other.trycloudflare.com\n');
    child.stderr.write(origin);
    child.stderr.write('.bad\n');
    child.stderr.write(banner);
    const tunnel = await result;
    expect(tunnel.origin).toBe(origin);
    child.emit('exit');
    await tunnel.done;
    tunnel.close();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('stops timed-out startup and clears the force-kill timer on normal shutdown', async () => {
    const result = openCloudflare(4317, controller.signal);
    const rejected = expect(result).rejects.toThrow('连接超时');
    await vi.advanceTimersByTimeAsync(80_000);
    await rejected;
    expect(release).toHaveBeenCalledOnce();
    child.emit('exit');
    await vi.advanceTimersByTimeAsync(5000);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  });

  it('cancels before or during provisioning without starting a process', async () => {
    const result = openCloudflare(4317, controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow('取消');
    await expect(openCloudflare(4317, controller.signal)).rejects.toThrow('取消');
    await expect(openCloudflare(0, controller.signal)).rejects.toBeInstanceOf(MobileError);
    expect(spawn).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(provision).toHaveBeenCalledOnce();
  });

  it('cancels while waiting, ignoring late output', async () => {
    const result = openCloudflare(4317, controller.signal);
    await Promise.resolve();
    controller.abort();
    child.stdout.write(banner + registered);
    await expect(result).rejects.toThrow('取消');
    expect(release).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  });

  it('hides raw provisioning or spawn failures and never hands back a partial link', async () => {
    provision.mockRejectedValueOnce(new Error('private'));
    await expect(openCloudflare(4317, controller.signal)).rejects.toThrow(/^未能连接 Cloudflare，请检查 Mac 网络后重试。$/);
    expect(spawn).not.toHaveBeenCalled();
    spawn.mockImplementationOnce(() => { throw new Error('private'); });
    await expect(openCloudflare(4317, controller.signal)).rejects.toThrow(/^未能连接 Cloudflare，请检查 Mac 网络后重试。$/);
    expect(release).toHaveBeenCalledOnce();
  });

  it('reports a safe error on rate limiting, missing executable or unexpected exit', async () => {
    const result = openCloudflare(4317, controller.signal);
    await Promise.resolve();
    child.stderr.write('quick tunnel provisioning failed with status 429: private\n');
    await expect(result).rejects.toThrow('限制');
    child.emit('close');
    child = fakeChild();
    spawn.mockReturnValue(child);
    const missing = openCloudflare(4317, controller.signal);
    await Promise.resolve();
    child.emit('error', Object.assign(Error('private'), { code: 'ENOENT' }));
    child.emit('close');
    await expect(missing).rejects.toThrow('未安装');
    child = fakeChild();
    spawn.mockReturnValue(child);
    const exit = openCloudflare(4317, controller.signal);
    await Promise.resolve();
    child.stderr.write('sensitive data\n');
    child.emit('exit');
    await expect(exit).rejects.toThrow(/^未能连接 Cloudflare，请检查 Mac 网络后重试。$/);
    expect(release).toHaveBeenCalledTimes(3);
  });
});
