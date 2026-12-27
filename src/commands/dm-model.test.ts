import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentForRoute } from '../agent/codex/for-route';
import type { AgentAdapter, AgentModel } from '../agent/types';
import { ActiveRuns } from '../bot/active-runs';
import { PendingQueue } from '../bot/pending-queue';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { keyForRoute, refreshRemoteProjects, remoteProjects, routeToken } from '../project/routes';
import type { Project } from '../project/types';
import { SessionStore } from '../session/store';
import { WorkspaceStore } from '../workspace/store';
import { dmModelFor, handleDmModel, validateDmModel } from './dm-model';
import type { CommandContext } from './index';

vi.mock('../agent/codex/for-route', () => ({ agentForRoute: vi.fn() }));
vi.mock('../config/atomic-file', () => ({ writeAtomicFile: async () => {} }));
vi.mock('../project/routes', async original => ({
  ...await original<object>(), refreshRemoteProjects: vi.fn(),
}));

const owner = 'ou_owner', chat = 'oc_dm';
const cwd = PROJECT_ROOTS[0]!;
const local: Project = { cwd, projectKey: keyForRoute(cwd), name: '本机项目', hostId: 'local' };
const remote = remoteProjects()[0]!;
const reasoning: AgentModel = {
  model: 'internal-id', displayName: 'Mini', isDefault: true,
  efforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
};
const simple: AgentModel = { model: 'other-id', displayName: 'Fast', isDefault: false, efforts: [] };

type Button = { cmd: string; route: string; arg: string };
function button(card: unknown, title: string): Button {
  let found: Button | undefined;
  JSON.stringify(card, (_key, value) => {
    if (value?.tag === 'button' && value.text.content.replace(/^✓\s*/, '') === title) found = value.behaviors[0].value;
    return value;
  });
  if (!found || found.cmd !== 'model.select') throw Error('缺少按钮 ' + title);
  return found;
}

function fakeAgent() {
  return {
    id: 'codex', displayName: 'Codex', isAvailable: async () => true,
    run: vi.fn(() => { throw Error('unexpected execution'); }),
    listModels: vi.fn(async () => [reasoning, simple]),
  } satisfies AgentAdapter;
}

beforeEach(() => {
  vi.mocked(refreshRemoteProjects).mockReset().mockReturnValue(true);
  vi.mocked(agentForRoute).mockReset();
});

function fixture(project = local) {
  const mac = fakeAgent(), ssh = fakeAgent();
  vi.mocked(agentForRoute).mockImplementation((agent, path) => path === remote.cwd ? ssh : agent);
  const catalog = { list: async () => [project], get: vi.fn(async () => project) };
  const workspaces = new WorkspaceStore();
  workspaces.selectHost(chat, project.hostId!);
  workspaces.setCwd(chat, project.cwd);
  if (project === remote) workspaces.enableRemote(chat, project.cwd);
  const pending = new PendingQueue(20, vi.fn());
  let card: object | undefined;
  const send = vi.fn(async (_scope: string, payload: { card?: object; markdown?: string }) => {
    if (payload.card) card = payload.card;
    return { messageId: 'om_model' };
  });
  const updateCard = vi.fn(async (_id: string, next: object) => { card = next; });
  const ctx: CommandContext = {
    msg: {
      messageId: 'om_text', chatId: chat, chatType: 'p2p', senderId: owner, senderName: '用户',
      content: '模型', rawContentType: 'text', resources: [], mentions: [], mentionAll: false,
      mentionedBot: false, createTime: Date.now(),
    },
    scope: chat, chatMode: 'p2p', projectCatalog: catalog, workspaces, sessions: new SessionStore(),
    activeRuns: new ActiveRuns(), pending, agent: mac,
    channel: { send, updateCard } as unknown as CommandContext['channel'],
    controls: {
      cfg: { accounts: { app: { id: 'demo', secret: 'test', tenant: 'feishu' } }, preferences: personalPreferences(owner) },
      configPath: '', processId: 'test', restart: vi.fn(), exit: vi.fn(),
    },
  };
  const find = (label: string) => button(card, label);
  const click = (target: string | Button, messageId = 'om_model') => {
    const { arg, route } = typeof target === 'string' ? find(target) : target;
    return handleDmModel({ ...ctx, fromCardAction: true, cardRoute: route, msg: { ...ctx.msg, messageId } }, 'select ' + arg);
  };
  return { ctx, mac, ssh, catalog, pending, workspaces, send, updateCard, find, click,
    text: () => JSON.stringify(card), open: () => handleDmModel(ctx, ''),
    selected: () => dmModelFor(workspaces, chat, project.cwd) };
}

describe('private Codex model picker', () => {
  it('replaces the verified menu, chooses a model and effort in place, then resets', async () => {
    const f = fixture();
    await handleDmModel({ ...f.ctx, fromCardAction: true, cardRoute: routeToken(cwd) }, '', true);
    expect(f.text()).not.toContain('internal-id');
    expect(f.text()).not.toContain(cwd);
    expect(f.text()).toContain('✓  跟随 Codex');
    await f.click('Mini  ›', 'om_text');
    expect(f.text()).toContain('中 · 默认');
    expect(f.selected()).toBeUndefined();
    await f.click('高', 'om_text');
    expect(f.selected()).toEqual({ model: 'internal-id', effort: 'high', label: 'Mini · 高' });
    expect(f.text()).toContain('青鸟重启后恢复默认');
    expect(f.mac.listModels).toHaveBeenCalledTimes(1);
    expect(f.mac.run).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.updateCard.mock.calls.map(([id]) => id)).toEqual(['om_text', 'om_text', 'om_text']);
    f.workspaces.setReady(chat, cwd);
    expect(f.selected()?.effort).toBe('high');
    expect(dmModelFor(f.workspaces, chat, remote.cwd)).toBeUndefined();
    expect(dmModelFor(f.workspaces, 'other', cwd)).toBeUndefined();
    expect(dmModelFor(new WorkspaceStore(), chat, cwd)).toBeUndefined();
    await f.open();
    await f.click('跟随 Codex');
    expect(f.selected()).toBeUndefined();
  });

  it('pages through host options, supports going back, and validates model-only local launches', async () => {
    const f = fixture();
    f.mac.listModels.mockResolvedValueOnce([0, 1, 2, 3, 4].map(i => ({ ...simple, displayName: 'Model ' + i, model: 'm-' + i }))
      .concat(reasoning, simple));
    await f.open();
    await f.click('下一页');
    await f.click('Mini  ›');
    await f.click('返回模型');
    await f.click('Fast');
    expect(f.selected()?.model).toBe(simple.model);
    await validateDmModel(f.mac, cwd, f.selected());
    f.mac.listModels.mockResolvedValueOnce([reasoning]);
    await expect(validateDmModel(f.mac, cwd, f.selected())).rejects.toThrow('请发送「模型」');
    await f.click('重新选择');
    await f.click('Mini  ›');
    await f.click('跟随模型');
    expect(f.selected()).toMatchObject({ model: 'internal-id', effort: undefined });
  });

  it('does not let typed, copied, forged, replayed or stale choices change state', async () => {
    const f = fixture();
    await f.open();
    const item = f.find('Fast');
    await handleDmModel(f.ctx, 'select ' + item.arg);
    await f.click(item, 'om_copied');
    await f.click({ ...item, route: routeToken(remote.cwd) });
    await f.click({ ...item, arg: 'model:other-id' });
    await f.click('Mini  ›');
    await f.click(item);
    const high = f.find('高');
    f.workspaces.setCwd(chat, cwd);
    await f.click(high);
    expect(f.selected()).toBeUndefined();
    expect(f.updateCard).toHaveBeenCalledTimes(1);
  });

  it('requires the owner DM, active project, catalog authorization and an idle queue', async () => {
    const f = fixture();
    await handleDmModel({ ...f.ctx, chatMode: 'group' }, '');
    await handleDmModel({ ...f.ctx, msg: { ...f.ctx.msg, senderId: 'ou_guest' } }, '');
    expect(f.send).not.toHaveBeenCalled();
    f.workspaces.browse(chat, cwd);
    await f.open();
    f.workspaces.setReady(chat, cwd);
    f.catalog.get.mockResolvedValueOnce({ ...local, pending: true });
    await f.open();
    expect(f.mac.listModels).not.toHaveBeenCalled();
    await f.open();
    f.pending.block(chat);
    await f.click('Fast');
    f.pending.unblock(chat);
    vi.spyOn(f.ctx.activeRuns, 'has').mockReturnValue(true);
    await f.click('Fast');
    expect(f.selected()).toBeUndefined();
  });

  it('uses the exact remote adapter and discards a late SSH result after re-selection', async () => {
    const f = fixture(remote);
    f.ssh.listModels.mockImplementationOnce(async () => {
      f.workspaces.enableRemote(chat, remote.cwd);
      return [simple];
    });
    await f.open();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.mac.listModels).not.toHaveBeenCalled();
    expect(f.ssh.listModels).toHaveBeenCalledWith(remote.cwd);
    await f.open();
    await f.click('Fast');
    expect(f.selected()?.model).toBe(simple.model);
    await f.click('重新选择');
    f.workspaces.clearRemoteGrants();
    await f.click('跟随 Codex');
    expect(f.selected()?.model).toBe(simple.model);
    expect(f.workspaces.remoteEnabled(chat, remote.cwd)).toBe(false);
  });

  it('indicates a slow SSH lookup without creating a second message', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(remote);
      f.ssh.listModels.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve([simple]), 1000)));
      const opening = f.open();
      await vi.advanceTimersByTimeAsync(700);
      expect(f.text()).toContain('正在读取此主机的可用模型');
      expect(f.text()).not.toContain('model.select');
      await vi.advanceTimersByTimeAsync(300);
      await opening;
      expect(f.text()).toContain('Fast');
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.updateCard).toHaveBeenCalledWith('om_model', expect.any(Object));
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets the owner reset after a host failure and replaces an uneditable card', async () => {
    const f = fixture(remote);
    await f.open();
    await f.click('Fast');
    f.ssh.listModels.mockRejectedValueOnce(Error('sensitive path'));
    await f.click('重新选择');
    expect(f.text()).toContain('重新读取');
    expect(f.text()).not.toContain('sensitive path');
    f.updateCard.mockRejectedValueOnce(Error('not editable'));
    await f.click('跟随 Codex');
    expect(f.selected()).toBeUndefined();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.mac.listModels).not.toHaveBeenCalled();
  });
});
