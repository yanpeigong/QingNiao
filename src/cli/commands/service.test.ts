import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildPlist } from '../../daemon/launchd';
import { runServiceRestart, runServiceStart } from './service';

// Exercise argument generation without writing a service or invoking the OS.
const service = vi.hoisted(() => ({
  install: vi.fn(),
  fileExists: () => true,
  isRunning: vi.fn(() => false),
  start: vi.fn(() => ({ ok: true })),
  restart: vi.fn(() => ({ ok: true })),
}));
vi.mock('../../daemon/service-adapter', () => ({ getServiceAdapter: () => service }));
vi.mock('../../agent', () => ({ OmpAdapter: vi.fn() }));
vi.mock('../../config/schema', () => ({ isComplete: () => true }));
vi.mock('../../config/store', () => ({
  loadConfig: async () => ({ accounts: { app: { id: 'test' } }, preferences: { agentBackend: 'codex' } }),
}));
vi.mock('../preflight', () => ({ preFlightChecks: vi.fn() }));
vi.mock('../../runtime/registry', () => ({
  readAndPrune: () => [{
    appId: 'test', botName: 'fixture', pid: 1 + service.start.mock.calls.length + service.restart.mock.calls.length,
  }],
}));

const platform = (value: NodeJS.Platform) =>
  vi.stubGlobal('process', Object.create(process, { platform: { value } }));
const inputs = { nodePath: '/bin/node', bridgeEntryPath: '/a & b/cli.js', envPath: '/bin' };
function args() {
  const plist = buildPlist({ ...inputs, web: service.install.mock.lastCall?.[0] });
  const array = plist.split('<array>')[1]!.split('</array>')[0]!;
  return [...array.matchAll(/<string>(.*?)<\/string>/g)].map(m => m[1]);
}
beforeEach(() => {
  platform('darwin');
  vi.stubEnv('QINGNIAO_QUICK_PROXY', undefined);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('writes the public origin and independent loopback port as launchd arguments, and clears them on a plain start', async () => {
  const base = ['/bin/node', '/a &amp; b/cli.js', 'run'];
  await runServiceStart({ web: 'https://phone.example:9443/', webPort: '6400' });
  expect(args()).toEqual([...base, '--web', 'https://phone.example:9443', '--web-port', '6400']);
  await runServiceStart({ web: 'http://127.0.0.1:4317' });
  expect(args()).toEqual([...base, '--web', 'http://127.0.0.1:4317', '--web-port', '4317']);
  await runServiceStart();
  expect(args()).toEqual(base);
});

it('rejects invalid web options before changing the existing service', async () => {
  await expect(runServiceStart({ webPort: '443' })).rejects.toThrow('--web');
  await expect(runServiceStart({ web: 'http://phone.example' })).rejects.toThrow('HTTPS');
  await expect(runServiceStart({ web: 'https://phone.example', webPort: '65536' })).rejects.toThrow('端口');
  expect(service.install).not.toHaveBeenCalled();
  expect(service.start).not.toHaveBeenCalled();
});

it('passes quick mode through launchd without creating or storing a tunnel at install time', async () => {
  const base = ['/bin/node', '/a &amp; b/cli.js', 'run'];
  await runServiceStart({ web: 'quick' });
  expect(args()).toEqual([...base, '--web', 'quick', '--web-port', '4317']);
  expect(buildPlist({ ...inputs, web: service.install.mock.lastCall?.[0] })).not.toContain('QINGNIAO_QUICK_PROXY');
  await runServiceStart({ web: 'quick', webPort: '6450' });
  expect(args()).toEqual([...base, '--web', 'quick', '--web-port', '6450']);
  await runServiceStart();
  expect(args()).toEqual(base);
});

it.each(['0', '65536', '-1', '', '1.5', '0x1234', '1e3', ' 4317'])('rejects invalid quick port "%s" before installation', async webPort => {
  await expect(runServiceStart({ web: 'quick', webPort })).rejects.toThrow('端口');
  expect(service.install).not.toHaveBeenCalled();
});

it('only preserves an explicit loopback provisioning proxy for quick mode', async () => {
  vi.stubEnv('QINGNIAO_QUICK_PROXY', 'http://127.0.0.1:8900');
  vi.stubEnv('HTTPS_PROXY', 'http://unrelated.example');
  await runServiceStart({ web: 'quick' });
  const plist = buildPlist({ ...inputs, web: service.install.mock.lastCall?.[0] });
  expect(plist).toContain('<key>QINGNIAO_QUICK_PROXY</key>');
  expect(plist).toContain('http://127.0.0.1:8900');
  expect(plist).not.toContain('unrelated.example');
  await runServiceStart({ web: 'https://phone.example' });
  expect(buildPlist({ ...inputs, web: service.install.mock.lastCall?.[0] })).not.toContain('QINGNIAO_QUICK_PROXY');
});

it('rejects an unsafe quick provisioning proxy before touching the service', async () => {
  vi.stubEnv('QINGNIAO_QUICK_PROXY', 'http://user:pass@127.0.0.1:8900');
  await expect(runServiceStart({ web: 'quick' })).rejects.toThrow();
  expect(service.install).not.toHaveBeenCalled();
});

it('preserves the installed plist on restart whether the daemon is running or stopped', async () => {
  service.isRunning.mockReturnValueOnce(true);
  await runServiceRestart();
  await runServiceRestart();
  expect(service.restart).toHaveBeenCalledOnce();
  expect(service.start).toHaveBeenCalledOnce();
  expect(service.install).not.toHaveBeenCalled();
});

it.each(['linux', 'win32'] as const)('leaves ordinary %s service starts available but rejects --web', async os => {
  platform(os);
  await expect(runServiceStart({ web: 'https://phone.example' })).rejects.toThrow('macOS');
  await expect(runServiceStart({ web: 'quick' })).rejects.toThrow('macOS');
  expect(service.install).not.toHaveBeenCalled();
  await runServiceStart();
  expect(service.install).toHaveBeenCalledOnce();
  expect(args()).not.toContain('--web');
});
