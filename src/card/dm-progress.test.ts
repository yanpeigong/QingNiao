import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopMessages } from '../agent/codex/desktop-queue';
import type { CommandContext } from '../commands';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { refreshRemoteProjects, remoteProjects } from '../project/routes';
import type { Project } from '../project/types';
import { DmProgress, handleDmReply } from './dm-progress';
import { ANSWER_LIMIT, DIFF_LIMIT, replyCard, replyView } from './dm-reply';
import { initialState, type RunState } from './run-state';

vi.mock('../project/routes', async original => ({
  ...await original<object>(), refreshRemoteProjects: vi.fn(() => true),
}));

const cwd = PROJECT_ROOTS[0]!;
const local: Project = { cwd, name: 'Atlas', projectKey: 'local::' + cwd, hostId: 'local' };
const remote = remoteProjects()[0]!;
const chatId = 'oc_direct';
const owner = 'ou_owner';
const session = 'session-hidden';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function state(text: string, terminal: RunState['terminal'] = 'done'): RunState {
  return {
    ...initialState, terminal, sessionId: session, footer: terminal === 'running' ? 'streaming' : null,
    blocks: [
      { kind: 'text', content: text, streaming: terminal === 'running' },
      { kind: 'text', interaction: true, content: 'hidden-approval', streaming: false },
      { kind: 'tool', tool: { id: '1', input: 'hidden-command', name: 'hidden-tool', output: 'hidden-output', status: 'done' } },
    ],
    reasoning: { content: 'hidden-reasoning', active: false },
    ui: { statuses: { key: 'hidden-status' }, widgets: {}, editorText: 'hidden-editor' },
    errorMsg: 'hidden-error',
  };
}

function fixture(project = local) {
  const live = {
    project, session, grant: project === local ? undefined : Symbol('remote'), version: Symbol('choice'),
    browsing: false, group: false,
  };
  let seq = 0;
  const send = vi.fn(async (_chat: string, _input: object) => ({ messageId: 'om_' + ++seq }));
  const updateCard = vi.fn(async (_id: string, _card: object) => {});
  const channel = { send, updateCard } as unknown as LarkChannel;
  const get = vi.fn(async () => live.project);
  const ctx = {
    msg: { chatId, chatType: 'p2p', messageId: 'om_1', senderId: owner },
    chatMode: 'p2p', scope: chatId, channel, fromCardAction: true,
    projectCatalog: { get },
    projectBindings: { findProjectByChat: () => live.group ? local : undefined },
    controls: { cfg: { preferences: personalPreferences(owner) } },
    sessions: { resumeFor: () => live.session },
    workspaces: {
      selectedHost: () => live.project.hostId, cwdFor: () => live.project.cwd,
      selectionVersion: () => live.version, remoteGrant: () => live.grant, isBrowsing: () => live.browsing,
    },
  } as unknown as CommandContext;
  const turn = () => new DmProgress({
    channel, owner, chatId, project, title: '排查日志 ' + project.cwd + ' ' + session, modelLabel: 'Fast',
    taskId: 'task_current', session, selectionVersion: live.version, grant: live.grant,
  });
  const progress = turn();
  const card = () => updateCard.mock.calls.at(-1)![1];
  const arg = (action: string) => {
    let payload = '';
    JSON.stringify(card(), (_, value) => {
      if (value?.cmd === 'dm.reply' && value.arg.endsWith(' ' + action)) payload = value.arg;
      return value;
    });
    expect(payload).toMatch(/^[a-f0-9]{20} [a-z]+(:\d+)?$/);
    return payload;
  };
  return { get, ctx, progress, turn, arg, card, live, send, updateCard };
}

describe('DM streaming', () => {
  it('shows only the Mac status, removes stop controls and keeps the original reply navigation', async () => {
    const f = fixture();
    await f.progress.start();
    const running = state('', 'running');
    running.ui.statuses['Mac 接续'] = 'Mac 正在回复，请在 Mac 上处理审批。';
    running.ui.statuses['Mac 轮次'] = 'private-turn-id';
    await f.progress.update(running);
    await vi.advanceTimersByTimeAsync(500);
    const card = JSON.stringify(f.card());
    expect(card).toContain(running.ui.statuses['Mac 接续']);
    expect(card).not.toMatch(/private-turn-id|task\.stop|停止任务|Fast|hidden-/);
    expect(f.progress.acknowledge()).toBe(false);
    await f.progress.complete({ ...state('原会话的回答'), ui: running.ui });
    expect(JSON.stringify(f.card())).toContain('原会话的回答');
    expect(JSON.stringify(f.card())).not.toMatch(/private-turn-id|正在回复|Fast|hidden-/);
    expect(await handleDmReply(f.ctx, f.arg('sessions'))).toBe('sessions');
  });

  it.each(['error', 'interrupted', 'idle_timeout'] as const)(
    'does not claim the desktop turn was stopped when tracking ends (%s)', async terminal => {
      const f = fixture();
      await f.progress.start();
      const result = state('', terminal);
      result.ui.statuses['Mac 接续'] = 'Mac 正在回复';
      await f.progress.complete(result);
      const card = JSON.stringify(f.card());
      expect(card).toContain('停止跟踪');
      expect(card).not.toMatch(/已请求停止|已停止任务|hidden-|正在回复/);
    },
  );

  it('shows exact desktop notices in cards and fallback messages without forwarding other errors', async () => {
    const f = fixture();
    await f.progress.start();
    await f.progress.complete({ ...state('', 'error'), errorMsg: desktopMessages.busy });
    expect(JSON.stringify(f.card())).toContain(desktopMessages.busy);
    const fallback = fixture();
    await fallback.progress.start();
    fallback.updateCard.mockRejectedValueOnce(new Error());
    await fallback.progress.fail(new Error(desktopMessages.busy));
    expect(fallback.send).toHaveBeenLastCalledWith(chatId, { markdown: desktopMessages.busy });
    const other = fixture();
    await other.progress.start();
    await other.progress.fail(new Error(desktopMessages.busy + 'hidden-details'));
    expect(JSON.stringify(other.card())).not.toContain(desktopMessages.busy);
    expect(JSON.stringify(other.card())).not.toContain('hidden-details');
    expect(JSON.stringify(other.card())).toContain('检查 Codex 连接和项目权限');
  });

  it('keeps one message across long runs and shows only public steps and output', async () => {
    const f = fixture();
    await f.progress.start();
    const start = JSON.stringify(f.send.mock.calls[0]);
    expect(start).toContain('Atlas · 排查日志 · Fast');
    expect(start).toContain('停止任务');
    expect(start).toContain(JSON.stringify({ cmd: 'task.stop', arg: 'task_current' }));
    expect(start).not.toContain(cwd);
    expect(start).not.toContain(session);
    expect(start).not.toContain('"header"');
    await f.progress.update(state('partial', 'running'));
    const next = state('latest', 'running');
    next.ui.widgets['执行计划'] = { key: '执行计划', lines: ['✅ 准备', '🔄 检查', '⬜ 验证'] };
    await f.progress.update(next);
    await vi.advanceTimersByTimeAsync(499);
    expect(f.updateCard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.stringify(f.card())).toContain('latest');
    expect(JSON.stringify(f.card())).toContain('计划 2/3 · 检查');
    await f.progress.update(next);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(f.updateCard).toHaveBeenCalledTimes(1);
    await f.progress.update({ ...next, footer: 'waiting_input' });
    await vi.advanceTimersByTimeAsync(500);
    expect(JSON.stringify(f.card())).toContain('等待你');
    await f.progress.update(state('pending', 'running'));
    await f.progress.complete(state('**完成**\n\n~~~typescript\nconst x = 2;\n~~~'));
    await f.progress.complete(state('duplicate'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.updateCard).toHaveBeenCalledTimes(3);
    expect(f.updateCard.mock.calls.every(([id]) => id === 'om_1')).toBe(true);
    expect(JSON.stringify(f.updateCard.mock.calls)).not.toMatch(/hidden-|partial|pending|duplicate/);
    const end = JSON.stringify(f.card());
    expect(end).not.toContain('task.stop');
    expect(end).toContain('**完成**');
    expect(end).toContain('\x60\x60\x60typescript\\nconst x = 2;\\n\x60\x60\x60');
    expect(end).toContain('"enable_forward":false');
    for (const action of ['sessions', 'new', 'more']) {
      expect(await handleDmReply(f.ctx, f.arg(action))).toBe(action);
    }
  });

  it('drains a slow update before completion and recovers from a transient failure', async () => {
    const f = fixture();
    await f.progress.start();
    let release!: () => void;
    f.updateCard.mockImplementationOnce(() => new Promise((_, reject) => { release = () => reject(new Error()); }));
    await f.progress.update(state('first', 'running'));
    await vi.advanceTimersByTimeAsync(500);
    await f.progress.update(state('stale', 'running'));
    const finishing = f.progress.complete(state('final'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.updateCard).toHaveBeenCalledTimes(1);
    release();
    await finishing;
    expect(f.updateCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.card())).toContain('final');
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('falls back once using only the visible answer without active hostile markup', async () => {
    const f = fixture();
    await f.progress.start();
    f.updateCard.mockRejectedValueOnce(new Error('hidden-error'));
    await f.progress.complete(state('**done**'));
    expect(f.send).toHaveBeenLastCalledWith(chatId, { markdown: '**done**' });
    const unsafe = fixture();
    unsafe.send.mockRejectedValueOnce(new Error('hidden-send-error'));
    await unsafe.progress.start();
    const text = '<at id=all></at> [通知](https://example.com)';
    await unsafe.progress.update(state(text, 'running'));
    await unsafe.progress.fail(new Error('hidden-crash'));
    expect(unsafe.send).toHaveBeenCalledTimes(2);
    const last = unsafe.send.mock.calls.at(-1)![1];
    expect(JSON.stringify(last)).not.toMatch(/hidden-|markdown/);
    expect(JSON.stringify(last)).toContain(text);
    expect(JSON.stringify(last)).toContain('"tag":"text"');
  });

  it('shows a recovery hint instead of dead buttons if the first session never opens', async () => {
    const f = fixture();
    const turn = new DmProgress({
      channel: f.ctx.channel, owner, chatId, project: local, title: '新对话', taskId: 'task_first',
    });
    await turn.start();
    await turn.fail(new Error('hidden-setup-failure'));
    expect(JSON.stringify(f.card())).toContain('发送「会话」');
    expect(JSON.stringify(f.card())).not.toMatch(/hidden-|dm\.reply|task\.stop/);
  });
});

describe('DM page controls', () => {
  it('restores the original answer page after inspecting the latest diff, with fresh revisions', async () => {
    const f = fixture();
    await f.progress.start();
    f.progress.onTurnDiff('previous');
    f.progress.onTurnDiff('@@ first\n' + 'a'.repeat(1800) + '\n+<at id=all></at>\n+~~~');
    await f.progress.complete({ ...state('a'.repeat(1800) + 'second'), sessionId: undefined });
    f.progress.onTurnDiff('late');
    const next = f.arg('answer:1');
    expect(JSON.stringify(f.card())).not.toMatch(/previous|@@ first|second|<at/);
    expect(await handleDmReply(f.ctx, next)).toBeUndefined();
    expect(JSON.stringify(f.card())).toContain('second');
    expect(await handleDmReply(f.ctx, next)).toBe('expired');
    const diff = f.arg('diff:0');
    expect(await handleDmReply(f.ctx, diff.replace('diff:0', 'diff:1'))).toBe('expired');
    expect(await handleDmReply(f.ctx, diff)).toBeUndefined();
    expect(JSON.stringify(f.card())).toContain('@@ first');
    expect(await handleDmReply(f.ctx, f.arg('diff:1'))).toBeUndefined();
    const source = JSON.stringify(f.card());
    expect(source).toContain('<at id=all></at>');
    expect(source).not.toContain('"tag":"markdown"');
    expect(source).toContain('返回回答');
    expect(await handleDmReply(f.ctx, f.arg('answer:1'))).toBeUndefined();
    expect(JSON.stringify(f.card())).toContain('second');
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.updateCard.mock.calls.every(([id]) => id === 'om_1')).toBe(true);
  });

  it('rejects foreign, forged, stale and expired page and menu callbacks', async () => {
    const f = fixture();
    await f.progress.start();
    f.progress.onTurnDiff('secret');
    await f.progress.complete(state('answer'));
    const arg = f.arg('diff:0');
    const menu = f.arg('new');
    const { msg } = f.ctx;
    for (const update of [
      { msg: { ...msg, senderId: 'ou_other' } }, { msg: { ...msg, messageId: 'om_other' } },
      { scope: 'oc_other', msg: { ...msg, chatId: 'oc_other' } }, { channel: fixture().ctx.channel },
      { chatMode: 'group' as const }, { fromCardAction: false },
    ]) {
      expect(await handleDmReply({ ...f.ctx, ...update }, arg)).toBe('expired');
      expect(await handleDmReply({ ...f.ctx, ...update }, menu)).toBe('expired');
    }
    for (const change of [
      { group: true }, { browsing: true }, { version: Symbol('other') },
      { project: { ...local, pending: true } }, { project: remote }, { session: 'other' },
    ]) {
      const before = { ...f.live };
      Object.assign(f.live, change);
      expect(await handleDmReply(f.ctx, arg)).toBe('expired');
      Object.assign(f.live, before);
    }
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(await handleDmReply(f.ctx, arg)).toBe('expired');
    expect(f.updateCard).toHaveBeenCalledTimes(1);
  });

  it('checks remote authorization again after delays and blocks concurrent double clicks', async () => {
    const f = fixture(remote);
    await f.progress.start();
    f.progress.onTurnDiff('+secret');
    await f.progress.complete(state('done'));
    const arg = f.arg('diff:0');
    vi.mocked(refreshRemoteProjects).mockReturnValueOnce(false);
    expect(await handleDmReply(f.ctx, arg)).toBe('expired');
    const pending = handleDmReply({ ...f.ctx, editAfter: Date.now() + 550 }, arg);
    expect(await handleDmReply(f.ctx, arg)).toBe('expired');
    const grant = f.live.grant;
    f.live.grant = Symbol('another grant');
    await vi.advanceTimersByTimeAsync(551);
    expect(await pending).toBe('expired');
    f.live.grant = grant;
    f.get.mockImplementationOnce(async () => { f.live.grant = undefined; return remote; });
    expect(await handleDmReply(f.ctx, arg)).toBe('expired');
    expect(f.updateCard).toHaveBeenCalledTimes(1);
    f.live.grant = grant;
    expect(await handleDmReply(f.ctx, arg)).toBeUndefined();
    expect(JSON.stringify(f.card())).toContain('+secret');
  });

  it('summarizes changes without leaking paths and warns when cancellation is unconfirmed', async () => {
    const f = fixture(remote);
    await f.progress.start();
    f.progress.onTurnDiff('diff --git a/secret b/secret\n--- a/secret\n+++ b/secret\n@@ -1 +1,2 @@\n-old\n+new\n+more');
    await f.progress.complete(state('partial', 'interrupted'));
    const visible = JSON.stringify(f.card());
    expect(visible).toContain('核实远程任务状态');
    expect(visible).toContain('查看改动 · 1 个文件 · +2 −1');
    expect(visible).not.toContain('secret');
    const diff = f.arg('diff:0');
    f.updateCard.mockRejectedValueOnce(new Error('unavailable'));
    expect(await handleDmReply(f.ctx, diff)).toBe('expired');
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await handleDmReply(f.ctx, diff)).toBeUndefined();
    expect(JSON.stringify(f.card())).toContain('secret');
  });

  it('bounds cached messages and page size, preserving UTF-16 pairs and code fences', async () => {
    const f = fixture();
    await f.progress.start();
    await f.progress.complete(state('done'));
    const old = f.arg('sessions');
    for (let i = 0; i < 12; i++) {
      const turn = f.turn();
      await turn.start();
      await turn.complete(state('next'));
    }
    expect(await handleDmReply(f.ctx, old)).toBe('expired');
    const answer = '~~~js\n' + '💬'.repeat(2000) + '\n~~~\n' + '~~~\n<at>\n~~~\n'.repeat(100) + '文'.repeat(ANSWER_LIMIT);
    const diff = '改'.repeat(DIFF_LIMIT - 1) + '😃';
    const view = replyView(state(answer), 'Demo', diff);
    for (const [index, page] of view.answer.entries()) {
      const card = JSON.stringify(replyCard(view, 'test', index));
      expect(Buffer.byteLength(card)).toBeLessThan(20_000);
      expect(page.length).toBeLessThanOrEqual(10);
      for (const part of page) expect(part.text).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
    }
    expect(JSON.stringify(replyCard(view, 'test', 0))).toContain('回复过长');
    expect(JSON.stringify(replyCard(view, 'test', 0, 0))).toContain('改动过长');
    expect(view.diff.at(-1)![0]!.text.endsWith('改')).toBe(true);
  });
});
