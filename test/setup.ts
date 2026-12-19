import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';

// Isolate each suite from installed project lists, the user's desktop DB and
// all other suites. Use canonical paths even when macOS symlinks /var to /private/var.
const home = realpathSync(mkdtempSync(join(process.env.BRIDGE_TEST_ROOT!, 'suite-')));
vi.stubEnv('HOME', home);
vi.stubEnv('USERPROFILE', home);
afterAll(() => vi.unstubAllEnvs());

const roots = Array.from({ length: 21 }, (_, i) => {
  const name = 'demo-' + String(i + 1).padStart(2, '0');
  const path = join(home, name);
  mkdirSync(path);
  return [path, name];
});
const hosts = ['demo-a', 'demo-b', 'demo-c', 'demo-d'].map(host => ({ host, hostId: 'remote-' + host }));
const projects = hosts.flatMap(({ host }, i) =>
  Array.from({ length: [1, 3, 1, 2][i]! }, (_, j) => ({
    host, root: '/workspace/project-' + j, label: 'Project ' + j, git: j === 0,
  })),
);
const privateDir = join(home, '.tools');
mkdirSync(privateDir);
writeFileSync(join(privateDir, 'project-roots.json'), JSON.stringify(Object.fromEntries(roots)));
writeFileSync(join(privateDir, 'remote-hosts.json'), JSON.stringify(hosts));
writeFileSync(join(privateDir, 'remote-projects.json'), JSON.stringify(projects));

vi.mock('../src/private-files', () => ({
  privatePath: (name: string) => join(privateDir, name),
  readPrivateFile: (name: string) => {
    try {
      return JSON.parse(readFileSync(join(privateDir, name), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  },
}));
