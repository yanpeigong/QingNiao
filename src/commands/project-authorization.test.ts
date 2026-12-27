import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CodexAdapter } from '../agent/codex/adapter';
import { ActiveRuns } from '../bot/active-runs';
import { ChatModeCache } from '../bot/chat-mode-cache';
import { PendingQueue } from '../bot/pending-queue';
import { handleCardAction, setUiTarget, type CardDispatchDeps } from '../card/dispatcher';
import * as managed from '../card/managed';
import { renderOmpUiRequestCard } from '../card/omp-ui';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { startProjectAccess } from '../project/access';
import { LocalProjectCatalog } from '../project/catalog';
import { stopLiveView } from '../project/live-view';
import { keyForRoute, requireRoute, routeForToken, routeToken } from '../project/routes';
import { JsonProjectBindingStore } from '../project/store';
import { historyFor } from '../session/history';
import { SessionStore } from '../session/store';
import { JsonTaskStore } from '../task/store';
import { WorkspaceStore } from '../workspace/store';
import { tryHandleCommand, type CommandContext } from './index';

// Use the isolated HOME from test/setup.ts. Exercise real desktop discovery,
// card callbacks and grant persistence. No network, SSH or model calls.
if (!process.env.BRIDGE_TEST_ROOT || !homedir().startsWith(realpathSync(process.env.BRIDGE_TEST_ROOT) + sep)) {
  throw new Error('Expected isolated test home');
}
const owner = 'ou_owner';
const app = 'test';
const dm = 'oc_owner';
const server = 'example-host';
const dbDir = join(homedir(), '.codex');
mkdirSync(dbDir, { recursive: true });

function setup(host: string, name = '新项目', options?: { autoAuthorize: boolean }) {
  const local = host === 'local';
  const dir = mkdtempSync(join(homedir(), 'project-'));
  const root = local ? dir : '/workspace/' + name;
  const cwd = local ? root : 'ssh://' + host + root;
  const id = randomUUID();
  const hostId = randomUUID();
  function snapshot(label?: string, identity = id) {
    const db = new DatabaseSync(join(dbDir, '.codex-global-state.sqlite'));
    try {
      db.exec('PRAGMA user_version=1; CREATE TABLE IF NOT EXISTS settings(scope TEXT, key TEXT PRIMARY KEY, value TEXT)');
      const write = db.prepare("INSERT OR REPLACE INTO settings VALUES ('global', ?, ?)");
      write.run('local-projects', JSON.stringify(label && local ?
        { [identity]: { id: identity, rootPaths: [root], name: label } } : {}));
      write.run('codex-managed-remote-connections', JSON.stringify([
        { hostId, alias: server, displayName: server, source: 'discovered', hostname: 'example.invalid' },
      ]));
      write.run('remote-projects', JSON.stringify(label && !local ?
        [{ hostId, id: identity, remotePath: root, label }] : []));
    } finally { db.close(); }
  }

  snapshot(name);
  startProjectAccess(owner, app, PROJECT_ROOTS, options);
  const list = vi.spyOn(CodexAdapter.prototype, 'listSessions').mockResolvedValue([
    { cwd: root, threadId: 'example', name: '旧会话', preview: '', status: 'idle', updatedAt: 1 },
  ]);
  vi.spyOn(CodexAdapter.prototype, 'listRecentSessions').mockResolvedValue([]);
  const history = vi.spyOn(CodexAdapter.prototype, 'readHistory').mockResolvedValue({
    cwd: root, threadId: 'example', status: 'idle', updatedAt: 1,
    turns: [{ id: 'first', messages: [{ role: 'assistant', text: '项目内的回答' }] }],
  });
  const run = vi.spyOn(CodexAdapter.prototype, 'run').mockImplementation(() => {
    throw new Error('Selecting a project must never launch Codex');
  });
  const create = vi.fn();
  let message = 0;
  let card: any;
  const send = vi.fn(async (_chat: string, body: { card?: object }) => {
    if (body.card) {
      card = body.card;
      message++;
    }
    return { messageId: 'om_' + message };
  });
  const updateCard = vi.fn(async (_id: string, next: object) => { card = next; });
  const channel = { send, updateCard, rawClient: { im: { v1: { chat: { create } } } } } as unknown as CommandContext['channel'];
  const controls: CommandContext['controls'] = {
    configPath: '', processId: 'test', restart: vi.fn(), exit: vi.fn(),
    cfg: { accounts: { app: { id: app, secret: 'example', tenant: 'feishu' } }, preferences: personalPreferences(owner) },
  };
  const chatModeCache = new ChatModeCache();
  chatModeCache.rememberPrivate(dm);
  const ctx = {
    controls, channel, agent: new CodexAdapter({ privateTest: true }), pending: new PendingQueue(1, vi.fn()),
    chatModeCache, scope: dm, chatMode: 'p2p' as const, activeRuns: new ActiveRuns(),
    sessions: new SessionStore(join(dir, 'session.json')), workspaces: new WorkspaceStore(join(dir, 'workspaces.json')),
    taskStore: new JsonTaskStore(join(dir, 'tasks.json')),
    projectBindings: new JsonProjectBindingStore(join(dir, 'bindings.json')), projectCatalog: new LocalProjectCatalog(controls.cfg),
  };
  const text = async (content: string) => tryHandleCommand({ ...ctx, msg: {
    messageId: 'message', chatId: dm, chatType: 'p2p', senderId: owner, senderName: 'test', content,
    rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: false, createTime: Date.now(),
  } });
  const click = (action: object, operator = owner, mid = 'om_' + message, chatId = dm) =>
    handleCardAction({ ...ctx, evt: {
      chatId, messageId: mid, operator: { openId: operator }, action,
    } as CardDispatchDeps['evt'] });
  const choice = (kind: string, route: string) => {
    const direct = card.body.elements.find((e: any) => e.tag === 'button' &&
      e.behaviors[0].value.cmd === 'panel.' + kind && e.behaviors[0].value.arg.endsWith(':' + route));
    if (direct) return { tag: 'button', value: direct.behaviors[0].value };
    const control = card.body.elements.find((e: any) => e.name === 'panel_' + kind);
    const option = control.options.find((o: any) => o.value.endsWith(':' + route)).value;
    return { tag: 'select_static', name: control.name, value: control.behaviors[0].value, option };
  };
  const select = (kind: string, route: string) => click(choice(kind, route));
  const panelAction = (kind: string) => {
    const button = card.body.elements.flatMap((e: any) => e.columns?.flatMap((c: any) => c.elements) ?? [e])
      .find((e: any) => e.behaviors?.[0].value.cmd === 'panel.' + kind);
    return { tag: 'button', value: button.behaviors[0].value };
  };
  const grant = () => ({ tag: 'button', value: card.body.elements.find((e: any) =>
    e.text?.content === '授权此项目').behaviors[0].value });
  const projects = async () => {
    await text('项目');
    if (!local) await select('host', host);
  };
  const open = async () => {
    await projects();
    await select('project', routeToken(cwd));
    return grant();
  };
  return { ctx, snapshot, cwd, root, list, history, run, click, grant, open, projects, create, text, select, choice, panelAction,
    json: () => JSON.stringify(card), card: () => card };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each(['local', server])('automatic Codex project access on %s', host => {
  function automatic() {
    const f = setup(host, '已有项目', { autoAuthorize: true });
    onTestFinished(() => {
      stopLiveView(f.ctx.channel);
      historyFor(f.ctx.channel).close();
    });
    return f;
  }

  it('opens existing sessions for the owner without a grant prompt or an implicit task', async () => {
    const f = automatic();
    const { workspaces, sessions } = f.ctx;
    await f.projects();
    expect(f.json()).toContain('已有项目');
    expect(f.json()).not.toMatch(/待授权|授权此项目|panel\.grant/);
    expect(requireRoute(f.cwd)).toBe(f.cwd);
    const project = f.choice('project', routeToken(f.cwd));
    await f.click(project, 'ou_other');
    expect(f.list).not.toHaveBeenCalled();
    expect(workspaces.cwdFor(dm)).toBeUndefined();
    await f.click(project);
    expect(f.list).toHaveBeenCalledExactlyOnceWith(f.root);
    expect(f.json()).toContain('旧会话');
    expect(f.json()).toContain('新会话');
    expect(f.json()).not.toMatch(/待授权|授权此项目|panel\.grant/);
    expect(workspaces.isBrowsing(dm)).toBe(true);
    expect(workspaces.remoteEnabled(dm, f.cwd)).toBe(false);
    const chat = f.panelAction('chat');
    await f.click(chat, 'ou_other');
    expect(f.history).not.toHaveBeenCalled();
    expect(sessions.resumeFor(dm, f.cwd)).toBeUndefined();
    await f.click(chat);
    expect(f.history).toHaveBeenCalledTimes(1);
    expect(f.json()).toContain('项目内的回答');
    expect(sessions.resumeFor(dm, f.cwd)).toBe('example');
    expect(workspaces.isBrowsing(dm)).toBe(false);
    expect(workspaces.remoteEnabled(dm, f.cwd)).toBe(host !== 'local');
    expect(f.run).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('refreshes additions and removals on the same card without eager session reads', async () => {
    vi.useFakeTimers();
    const f = automatic();
    f.snapshot();
    await f.projects();
    expect(f.json()).not.toContain('已有项目');
    expect(() => requireRoute(f.cwd)).toThrow();
    f.snapshot('刚添加的项目');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.json()).toContain('刚添加的项目');
    expect(f.json()).not.toMatch(/待授权|授权此项目/);
    expect(f.list).not.toHaveBeenCalled();
    const token = routeToken(f.cwd);
    const original = f.choice('project', token);
    await f.click(original);
    expect(f.json()).toContain('旧会话');
    const chat = f.panelAction('chat');
    f.snapshot();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.json()).not.toMatch(/刚添加的项目|旧会话|新会话/);
    expect(routeForToken(token)).toBeUndefined();
    expect(() => requireRoute(f.cwd)).toThrow();
    await f.click(chat);
    // Even the same desktop ID and root need a fresh selection after removal.
    f.snapshot('刚添加的项目');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.json()).toContain('刚添加的项目');
    expect(routeToken(f.cwd)).not.toBe(token);
    await f.click(original);
    await f.click(chat);
    expect(f.list).toHaveBeenCalledTimes(1);
    expect(f.history).not.toHaveBeenCalled();
    expect(f.ctx.sessions.getRaw(dm)).toBeUndefined();
    expect(f.ctx.channel.send).toHaveBeenCalledOnce();
  });

  it('rejects old session buttons immediately when a different project replaces the same path', async () => {
    const f = automatic();
    await f.projects();
    const oldToken = routeToken(f.cwd);
    await f.select('project', oldToken);
    const oldChat = f.panelAction('chat');
    const oldCreate = f.panelAction('create');
    f.snapshot('同目录新项目', randomUUID());
    // Tap before the next background refresh would update the original card.
    await f.click(oldChat);
    expect(routeForToken(oldToken)).toBeUndefined();
    expect(requireRoute(f.cwd)).toBe(f.cwd);
    expect(routeToken(f.cwd)).not.toBe(oldToken);
    expect(f.json()).not.toContain('旧会话');
    await f.click(oldCreate);
    expect(f.history).not.toHaveBeenCalled();
    expect(f.ctx.sessions.getRaw(dm)).toBeUndefined();
    expect(f.ctx.workspaces.remoteEnabled(dm, f.cwd)).toBe(false);
    expect(f.list).toHaveBeenCalledTimes(1);
    expect(f.json()).toContain('同目录新项目');
    await f.select('project', routeToken(f.cwd));
    expect(f.json()).toContain('旧会话');
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.run).not.toHaveBeenCalled();
  });

  it('still requires one explicit owner decision on the matching sensitive-operation card', async () => {
    const f = automatic();
    await f.projects();
    await f.select('project', routeToken(f.cwd));
    await f.click(f.panelAction('chat'));
    const { activeRuns, channel, taskStore, workspaces } = f.ctx;
    const task = taskStore.create({ scope: dm, chatId: dm, projectKey: keyForRoute(f.cwd),
      cwd: f.cwd, sourceMessageId: 'om_input', title: 'test', createdBy: owner });
    taskStore.update(task.taskId, { status: 'waiting_approval', codexThreadId: 'example' });
    const respond = vi.fn(() => true);
    activeRuns.register(dm, {
      events: (async function*() {})(), stop: async () => {}, waitForExit: async () => true, respondToUi: respond,
    });
    const update = vi.spyOn(managed, 'updateManagedCard').mockResolvedValue(undefined);
    const id = 'om_approval';
    setUiTarget(channel, id, { scope: dm, taskId: task.taskId, requestId: 'review', method: 'approval',
      selectionVersion: workspaces.selectionVersion(dm), grant: workspaces.remoteGrant(dm, f.cwd) });
    const card: any = renderOmpUiRequestCard({ id: 'review', method: 'approval', title: '确认命令',
      message: 'pwd', decisions: ['accept', 'decline'] }, dm);
    const value = card.body.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    const action = { tag: 'button', value };
    await f.click(action, 'ou_other', id);
    await f.click(action, owner, 'om_copy');
    await f.click({ ...action, value: { ...value, action: 'acceptForSession' } }, owner, id);
    expect(respond).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await f.click(action, owner, id);
    await f.click(action, owner, id);
    expect(respond).toHaveBeenCalledExactlyOnceWith('review', { decision: 'accept' });
    expect(update).toHaveBeenCalledOnce();
    await taskStore.flush();
  });
});

describe('owner authorization from the project panel', () => {
  it.each(['local', server])('grants only after a direct tap and exposes the original sessions on %s', async host => {
    const { open, ctx, list, click, cwd, root, json } = setup(host);
    const prompt = await open();
    expect(json()).toContain('待授权');
    expect(json()).toContain(root);
    expect(json()).not.toMatch(/旧会话|新会话/);
    expect(prompt.value.arg).toMatch(/^[a-f0-9]{10}:[lr][a-f0-9]{32}$/);
    expect(() => requireRoute(cwd)).toThrow();
    expect(list).not.toHaveBeenCalled();
    await click(prompt);
    expect(list).toHaveBeenCalledExactlyOnceWith(root);
    expect(json()).toContain('已授权此项目');
    expect(json()).toContain('旧会话');
    expect(json()).toContain('新会话');
    expect(ctx.workspaces.isBrowsing(dm)).toBe(true);
    expect(ctx.workspaces.remoteEnabled(dm, cwd)).toBe(false);
    await click(prompt);
    expect(list).toHaveBeenCalledTimes(1);
    expect(startProjectAccess(owner, app, PROJECT_ROOTS).require(cwd).root).toBe(root);
    stopLiveView(ctx.channel);
  });

  it.each(['local', server])('rejects wrong operator, DM, card, button, text, replay and identity replacement on %s', async host => {
    const { open, ctx, list, click, cwd, snapshot, text, create } = setup(host);
    const prompt = await open();
    ctx.chatModeCache.rememberPrivate('other');
    await click(prompt, 'ou_someone_else');
    await click(prompt, owner, 'om_wrong');
    await click(prompt, owner, 'om_1', 'other');
    await click({ ...prompt, tag: 'select_static' });
    await click({ ...prompt, value: { ...prompt.value, revision: 'mismatch' } });
    await text('/panel grant ' + prompt.value.arg);
    await click({ tag: 'button', value: { cmd: 'project.open', arg: routeToken(cwd) } });
    expect(create).not.toHaveBeenCalled();
    ctx.pending.block(dm);
    await click(prompt);
    ctx.pending.unblock(dm);
    const second = await open();
    await click(prompt, owner, 'om_1');
    expect(() => requireRoute(cwd)).toThrow();
    snapshot('同路径的另一项目', randomUUID());
    await click(second);
    expect(() => requireRoute(cwd)).toThrow();
    expect(list).not.toHaveBeenCalled();
    stopLiveView(ctx.channel);
  });

  it.each(['local', server])('shows pending rows in the named host list without opening a task on %s', async host => {
    const { text, click, cwd, json, list, ctx, card } = setup(host);
    await text('项目 ' + (host === 'local' ? '本地' : host));
    expect(json()).toContain('待授权');
    expect(json()).not.toMatch(/私聊使用|创建项目群/);
    const review = card().elements.flatMap((e: any) => e.actions ?? []).find((a: any) => a.text.content === '查看授权');
    await click({ tag: 'button', value: review.value });
    expect(json()).toContain('授权此项目');
    expect(list).not.toHaveBeenCalled();
    expect(() => requireRoute(cwd)).toThrow();
    stopLiveView(ctx.channel);
  });

  it.each(['local', server])('discovers newly added projects in an open panel on %s', async host => {
    vi.useFakeTimers();
    const { snapshot, ctx, json, select, text, cwd, list } = setup(host);
    snapshot();
    await text('项目');
    if (host !== 'local') await select('host', host);
    expect(json()).not.toContain('待授权');
    snapshot('后续新增');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(json()).toContain('后续新增 · 待授权');
    await select('project', routeToken(cwd));
    expect(json()).toContain('授权此项目');
    expect(list).not.toHaveBeenCalled();
    stopLiveView(ctx.channel);
  });

  it('keeps the project group panel and /use limited to a review until authorized', async () => {
    const { ctx, cwd, text, card, json, select, click, create, list } = setup('local');
    await text('项目群');
    await select('project', routeToken(cwd));
    const inspect = card().body.elements.flatMap((e: any) => e.columns ?? [])
      .find((c: any) => c.elements[0].text.content === '查看授权').elements[0];
    await click({ tag: 'button', value: inspect.behaviors[0].value });
    expect(json()).toContain('授权此项目');
    await text('/use 新项目');
    expect(json()).toContain('授权此项目');
    await text('/new');
    expect(() => requireRoute(cwd)).toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    stopLiveView(ctx.channel);
  });

  it('never grants a directory that cannot be fully displayed', async () => {
    const { ctx, text, cwd, json, select, click, card } = setup(server, 'folder' + 'a'.repeat(1001));
    await text('项目');
    await select('host', server);
    await select('project', routeToken(cwd));
    expect(json()).toContain('暂时无法核对完整目录');
    expect(json()).not.toContain('授权此项目');
    const retry = card().body.elements.flatMap((e: any) => e.columns?.map((c: any) => c.elements[0]) ?? [])
      .find((e: any) => e.text?.content === '刷新');
    await click({ tag: 'button', value: { ...retry.behaviors[0].value, cmd: 'panel.grant' } });
    expect(() => requireRoute(cwd)).toThrow();
    stopLiveView(ctx.channel);
  });

  it('syncs renames and drops stale choices after desktop removal', async () => {
    vi.useFakeTimers();
    const { open, json, snapshot, click, grant, cwd, ctx } = setup('local');
    const first = await open();
    snapshot('调整名称');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(json()).toContain('调整名称');
    const latest = grant();
    await click(first);
    expect(() => requireRoute(cwd)).toThrow();
    await click(latest);
    expect(json()).toContain('旧会话');
    snapshot('再次调整');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(json()).toContain('再次调整');
    expect(json()).toContain('旧会话');
    snapshot();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(json()).not.toMatch(/旧会话|授权此项目|再次调整/);
    expect(() => requireRoute(cwd)).toThrow();
    stopLiveView(ctx.channel);
  });
});
