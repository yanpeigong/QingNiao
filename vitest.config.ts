import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

// Retain the temporary homes until every worker has flushed its log streams.
const fixtureRoot = mkdtempSync(join(tmpdir(), 'bridge-fixtures-'));
process.once('exit', () => rmSync(fixtureRoot, { recursive: true, force: true }));

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, '.tools/**'],
    setupFiles: ['./test/setup.ts'],
    env: { BRIDGE_TEST_ROOT: fixtureRoot },
  },
});
