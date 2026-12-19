import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PROJECT_ROOTS } from '../private-test';
import { remoteProjects } from '../project/routes';
import { WorkspaceStore } from './store';

const dm = 'oc_owner';
const cwd = PROJECT_ROOTS[0]!;

async function workspacePath() {
  return join(await mkdtemp(join(tmpdir(), 'browse-')), 'workspace.json');
}

it('persists a browse-only selection until that specific directory is ready', async () => {
  const file = await workspacePath();
  const ws = new WorkspaceStore(file);
  ws.selectHost(dm, 'local');
  ws.browse(dm, cwd);
  expect(ws.isBrowsing(dm)).toBe(true);
  expect(ws.isBrowsing('oc_other')).toBe(false);
  await ws.flush();

  const restored = new WorkspaceStore(file);
  await restored.load();
  expect(restored.selectedHost(dm)).toBe('local');
  expect(restored.cwdFor(dm)).toBe(cwd);
  expect(restored.isBrowsing(dm)).toBe(true);
  const version = restored.selectionVersion(dm);
  restored.setReady(dm, PROJECT_ROOTS[1]!);
  expect(restored.selectionVersion(dm)).toBe(version);
  expect(restored.isBrowsing(dm)).toBe(true);
  restored.setReady(dm, cwd);
  expect(restored.selectionVersion(dm)).not.toBe(version);
  expect(restored.isBrowsing(dm)).toBe(false);
  await restored.flush();
  await ws.load();
  expect(ws.isBrowsing(dm)).toBe(false);
});

it('rotates the selection even when the same project, session or host is selected again', async () => {
  const ws = new WorkspaceStore(await workspacePath());
  const versions = new Set<symbol | undefined>();
  for (const action of ['selectHost', 'browse', 'browse', 'setReady', 'setReady', 'browse', 'setCwd', 'selectHost'] as const) {
    ws[action](dm, action === 'selectHost' ? 'local' : cwd);
    expect(ws.isBrowsing(dm)).toBe(action === 'browse');
    const version = ws.selectionVersion(dm);
    expect(typeof version).toBe('symbol');
    expect(versions.has(version)).toBe(false);
    versions.add(version);
    expect(ws.selectionVersion('oc_other')).toBeUndefined();
  }
  expect(ws.cwdFor(dm)).toBeUndefined();
  await ws.flush();
});

it('revokes old remote grants on browse but preserves an explicitly approved grant on readiness', async () => {
  const ws = new WorkspaceStore(await workspacePath());
  const remote = remoteProjects()[0]!;
  ws.selectHost(dm, remote.hostId!);
  ws.setCwd(dm, remote.cwd);
  ws.enableRemote(dm, remote.cwd);
  const prior = ws.remoteGrant(dm, remote.cwd);
  ws.browse(dm, remote.cwd);
  expect(ws.selectedHost(dm)).toBe(remote.hostId);
  expect(ws.remoteGrant(dm, remote.cwd)).toBeUndefined();
  ws.enableRemote(dm, remote.cwd);
  const grant = ws.remoteGrant(dm, remote.cwd);
  expect(grant).toBeDefined();
  expect(grant).not.toBe(prior);
  expect(ws.isBrowsing(dm)).toBe(true);
  ws.setReady(dm, remote.cwd);
  expect(ws.isBrowsing(dm)).toBe(false);
  expect(ws.remoteGrant(dm, remote.cwd)).toBe(grant);
  await ws.flush();
});
