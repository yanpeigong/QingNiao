import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../commands';
import { PrivateChannel } from '../private-channel';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { remoteProjects } from '../project/routes';
import type { HistoryPage, Project, ProjectBindingStore, TopicBinding } from '../project/types';
import { historyFor, type HistoryDesk } from './history';

vi.mock('../project/routes', async original => ({
  ...await original<object>(), refreshRemoteProjects: vi.fn(() => true),
}));
vi.mock('../core/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), fail: vi.fn() } }));

const owner = 'ou_self';
const session = 'private-session';
const cursor = 'opaque-server-cursor';
const cwd = PROJECT_ROOTS[0]!;
const local: Project = { cwd, projectKey: 'local::' + cwd, name: 'Local', hostId: 'local' };
const remote = remoteProjects()[0]!;
const desks: HistoryDesk[] = [];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const desk of desks.splice(0)) desk.close();
  vi.useRealTimers();
});

function page(project: Project, text: string, nextCursor?: string): HistoryPage {
  return {
    cwd: project.cwd, threadId: session, status: 'idle', updatedAt: 1, nextCursor,
    turns: [{ id: 'turn', messages: [{ role: 'user', text: 'question' }, { role: 'assistant', text }] }],
  };
}

function fixture(project = local, group = false) {
  const chat = group ? 'oc_group' : 'oc_dm';
  const info = {
    chat_type: 'private', chat_mode: 'group', external: false, user_count: '1', bot_count: '1',
    owner_id: owner, add_member_permission: 'only_owner', share_card_permission: 'not_allowed',
    group_message_type: 'thread',
  };
  const topic: TopicBinding | undefined = group ? {
    chatId: chat, topicId: 'omt_bound', rootMessageId: 'om_root', createdBy: owner,
    projectKey: project.projectKey, codexThreadId: session, updatedAt: 1,
  } : undefined;
  const state = {
    session, selected: project, binding: topic, latest: page(project, 'recent', cursor),
    older: page(project, 'earlier'),
  };
  const bindings: ProjectBindingStore = {
    bindProject: vi.fn(), bindProjectHomeMessage: vi.fn(), bindTopic: vi.fn(), updateTopicSession: vi.fn(),
    projectFor: vi.fn(), clearTopic: vi.fn(), flush: vi.fn(),
    findProjectByChat: (id: string) => group && id === chat ? { ...project, chatId: chat } : undefined,
    findTopic: (id: string, key: string) => id === chat && state.binding?.topicId === key ? state.binding : undefined,
    topicsForProject: () => state.binding ? [state.binding] : [],
    findTopicByThread: () => state.binding,
  };
  let card: object = {};
  const send = vi.fn(async (_chat: string, content: { card: object }, _opts?: unknown) => {
    card = content.card;
    return { messageId: 'om_history' };
  });
  const updateCard = vi.fn(async (_id: string, next: object) => { card = next; });
  const patch = async (p: { path: { message_id: string }; data: { content: string } }) => {
    await updateCard(p.path.message_id, JSON.parse(p.data.content));
    return { code: 0 };
  };
  const io = {
    send, updateCard, rawClient: { im: { v1: {
      chat: { get: async () => ({ code: 0, data: info }) }, message: { patch },
    } } },
  } as unknown as LarkChannel;
  const channel = group ? new PrivateChannel(io, owner, bindings).channel : io;
  const readHistory = vi.fn(async (_cwd: string, _session: string, next?: string, _archived = false) =>
    next === cursor ? state.older : state.latest);
  const closeHistory = vi.fn(async () => {});
  const ctx = {
    channel, agent: { readHistory, closeHistory }, controls: { cfg: { preferences: personalPreferences(owner) } },
    scope: group ? chat + ':omt_menu' : chat, chatMode: group ? 'group' : 'p2p',
    msg: { chatId: chat, senderId: owner, messageId: 'om_menu', chatType: group ? 'group' : 'p2p',
      threadId: group ? 'omt_menu' : undefined },
    projectBindings: bindings,
    workspaces: { cwdFor: () => state.selected.cwd, selectedHost: () => state.selected.hostId },
    sessions: { resumeFor: () => state.session || undefined },
  } as unknown as CommandContext;
  const click = {
    ...ctx, scope: topic ? chat + ':' + topic.topicId : chat, fromCardAction: true,
    msg: { ...ctx.msg, messageId: 'om_history', threadId: topic?.topicId, rootId: topic?.rootMessageId },
  };
  const target = { project, session, topic, title: 'Example' };
  const desk = historyFor(channel);
  desks.push(desk);

  // Exercise callbacks from the actual rendered card, including their revision.
  function actions() {
    const args: string[] = [];
    JSON.stringify(card, (_, value) => {
      if (value?.cmd === 'history.nav') args.push(value.arg);
      return value;
    });
    return args;
  }
  function arg(action: string) {
    const value = actions().find(s => s.endsWith(' ' + action));
    if (!value) throw Error('Missing button: ' + action);
    return 'nav ' + value;
  }
  return {
    chat, info, state, ctx, click, target, desk, send, updateCard, readHistory, closeHistory,
    card: () => JSON.stringify(card), actions, arg,
    tap: (action: string) => desk.navigate(click, project, arg(action)),
  };
}

describe('HistoryDesk', () => {
  it('opens more only from a current writable DM or draft, without opening or reading another thread', async () => {
    const f = fixture();
    expect(await f.desk.open(f.ctx, f.target)).toBe(true);
    const more = f.arg('more');
    expect(await f.tap('more')).toBe('more');
    for (const change of [{ messageId: 'om_copy' }, { senderId: 'ou_other' }, { threadId: 'omt_foreign' }]) {
      const copy = { ...f.click, msg: { ...f.click.msg, ...change } };
      expect(await f.desk.navigate(copy, local, more)).toBe('expired');
    }
    expect(f.readHistory).toHaveBeenCalledTimes(1);
    expect(f.updateCard).not.toHaveBeenCalled();
    await f.tap('older');
    expect(await f.desk.navigate(f.click, local, more)).toBe('expired');
    expect(await f.desk.navigate(f.click, local, f.arg('refresh').replace('refresh', 'more'))).toBe('expired');
    f.state.session = '';
    const draft = { ...f.target, session: '', draft: true };
    expect(await f.desk.open({ ...f.click, panelSource: true }, draft)).toBe(true);
    expect(await f.tap('more')).toBe('more');
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    expect(await f.desk.navigate(f.click, local, more)).toBe('expired');
    f.state.session = 'other';
    expect(await f.tap('more')).toBe('expired');
  });

  it('rejects forged settings actions on group, preview, archive and history-only cards', async () => {
    for (const mode of ['group', 'preview', 'archived', 'historyOnly']) {
      const f = fixture(local, mode === 'group');
      if (mode === 'archived') f.state.latest.status = 'archived';
      expect(await f.desk.open(f.ctx, { ...f.target, [mode]: true })).toBe(true);
      expect(f.actions().join(' ')).not.toContain(' more');
      expect(await f.desk.navigate(f.click, local, f.arg('refresh').replace('refresh', 'more'))).toBe('expired');
    }
  });

  it('rechecks remote authorization before returning a settings action', async () => {
    const f = fixture(remote);
    const enabled = vi.fn(() => true);
    f.ctx.workspaces.remoteEnabled = enabled;
    expect(await f.desk.open(f.ctx, f.target)).toBe(true);
    expect(await f.tap('more')).toBe('more');
    enabled.mockReturnValue(false);
    expect(await f.tap('more')).toBe('expired');
    expect(f.readHistory).toHaveBeenCalledTimes(1);
  });

  it('retains the folded controls on a failed edit and rotates them together on a successful refresh', async () => {
    const f = fixture();
    const controls = () => {
      const { elements } = JSON.parse(f.card()).body;
      const form = elements.find((e: any) => e.tag === 'form');
      const panel = elements.find((e: any) => e.tag === 'collapsible_panel');
      const submit = form.elements[0].elements.find((e: any) => e.form_action_type === 'submit');
      const revision = submit.name.slice('send_'.length);
      expect(form.elements[0]).toMatchObject({ tag: 'collapsible_panel', expanded: false });
      expect(panel.expanded).toBe(false);
      expect(JSON.stringify(panel)).toContain(revision + ' refresh');
      expect(f.arg('more')).toBe('nav ' + revision + ' more');
      return revision;
    };
    expect(await f.desk.open({ ...f.click, panelSource: true }, f.target)).toBe(true);
    const first = controls();
    const more = f.arg('more');
    f.state.latest = page(local, 'new answer');
    f.updateCard.mockRejectedValueOnce(Error('offline'));
    expect(await f.tap('refresh')).toBe('expired');
    expect(controls()).toBe(first);
    expect(f.card()).not.toContain('new answer');
    expect(await f.tap('more')).toBe('more');
    expect(await f.tap('refresh')).toBe('done');
    expect(controls()).not.toBe(first);
    expect(f.card()).toContain('new answer');
    expect(await f.desk.navigate(f.click, local, more)).toBe('expired');
    expect(f.desk.claim(f.chat, owner, 'om_history', first, 'stale', 0)).toBeUndefined();
    expect(f.updateCard.mock.calls.every(([id]) => id === 'om_history')).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('rejects untrusted DM opens, copied buttons, typed commands and stale revisions', async () => {
    const f = fixture();
    for (const change of [{ senderId: 'ou_other' }, { threadId: 'omt_foreign' }]) {
      expect(await f.desk.open({ ...f.ctx, msg: { ...f.ctx.msg, ...change } }, f.target)).toBe(false);
    }
    expect(f.readHistory).not.toHaveBeenCalled();
    expect(await f.desk.open(f.ctx, f.target)).toBe(true);
    const refresh = f.arg('refresh');
    for (const change of [{ messageId: 'om_copy' }, { senderId: 'ou_other' }, { chatId: 'oc_other' }]) {
      const ctx = { ...f.click, msg: { ...f.click.msg, ...change } };
      expect(await f.desk.navigate(ctx, local, refresh)).toBe('expired');
    }
    expect(await f.desk.navigate({ ...f.click, fromCardAction: false }, local, refresh)).toBe('expired');
    expect(await f.desk.navigate(f.click, local, refresh.replace('refresh', 'expand 0 999'))).toBe('expired');
    expect(f.readHistory).toHaveBeenCalledTimes(1);
    expect(await f.tap('refresh')).toBe('done');
    expect(await f.desk.navigate(f.click, local, refresh)).toBe('expired');
    expect(f.readHistory).toHaveBeenCalledTimes(2);
  });

  it('uses opaque server cursors and expands a long exchange without exposing IDs in the card', async () => {
    const f = fixture(remote);
    f.state.older = page(remote, 'start-body' + 'x'.repeat(2400) + 'end-body');
    await f.desk.open(f.ctx, f.target);
    expect(f.card()).not.toContain(cursor);
    expect(f.card()).not.toContain(session);
    expect(f.actions().join(' ')).not.toContain('recent');
    await f.tap('older');
    expect(f.readHistory).toHaveBeenLastCalledWith(remote.cwd, session, cursor, false);
    expect(f.card()).toContain('start-body');
    expect(f.card()).not.toContain('end-body');
    await f.tap('expand 0 0');
    await f.tap('expand 0 1');
    expect(f.card()).toContain('end-body');
    await f.tap('back');
    expect(f.card()).toContain('start-body');
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    await f.tap('newer');
    expect(f.card()).toContain('recent');
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('reveals cached DM turns before paging, restores the chosen view on back, and folds on latest', async () => {
    const f = fixture();
    f.state.latest.turns = Array.from({ length: 10 }, (_, index) =>
      page(local, 'reply-' + index + 'x'.repeat(240)).turns[0]!);
    await f.desk.open(f.ctx, f.target);
    expect(f.card()).toContain('reply-8');
    expect(f.card()).not.toContain('reply-7');
    const all = f.arg('all');
    expect(await f.desk.navigate(f.click, local, all.replace(' all', ' older'))).toBe('expired');
    expect(await f.desk.navigate(f.click, local, all.replace(' all', ' expand 1 0'))).toBe('expired');
    f.updateCard.mockRejectedValueOnce(Error('offline'));
    expect(await f.tap('all')).toBe('expired');
    expect(await f.tap('all')).toBe('done');
    expect(f.card()).toContain('reply-0');
    expect(await f.desk.navigate(f.click, local, all)).toBe('expired');
    expect(await f.tap('collapse')).toBe('done');
    expect(f.card()).not.toContain('reply-7');
    await f.tap('all');
    await f.tap('expand 1 0');
    expect(f.card()).toContain('reply-1');
    expect(f.card()).not.toContain('reply-9');
    expect(f.readHistory).toHaveBeenCalledTimes(1);
    await f.tap('back');
    expect(f.card()).toContain('reply-0');
    await f.tap('older');
    expect(f.card()).toContain('earlier');
    await f.tap('newer');
    expect(f.card()).toContain('reply-0');
    await f.tap('older');
    await f.tap('latest');
    expect(f.card()).toContain('reply-9');
    expect(f.card()).not.toContain('reply-7');
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each([local, remote])('updates only changed content on $hostId, preserving the older page', async project => {
    const f = fixture(project);
    await f.desk.open(f.ctx, f.target);
    f.state.latest = { ...f.state.latest, updatedAt: 2 };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.updateCard).not.toHaveBeenCalled();
    f.state.latest = { ...page(project, 'different', cursor), updatedAt: 2 };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.updateCard).toHaveBeenCalledTimes(1);
    expect(f.card()).toContain('different');
    await f.tap('older');
    f.state.latest = page(project, 'newest', cursor);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.card()).toContain('earlier');
    expect(f.card()).not.toContain('newest');
    expect(f.card()).toContain('有新对话');
    await f.tap('latest');
    expect(f.card()).toContain('newest');
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.updateCard.mock.calls.every(([id]) => id === 'om_history')).toBe(true);
  });

  it('routes replies to the bound topic, checks the root, and drops a reassigned topic', async () => {
    const f = fixture(remote, true);
    expect(await f.desk.open(f.ctx, { ...f.target, topic: undefined })).toBe(false);
    expect(await f.desk.open(f.ctx, f.target)).toBe(true);
    expect(f.send).toHaveBeenCalledWith(f.chat, expect.anything(), { replyTo: 'om_root', replyInThread: true });
    const refresh = f.arg('refresh');
    for (const change of [{ threadId: 'omt_menu' }, { rootId: 'om_other' }]) {
      const ctx = { ...f.click, msg: { ...f.click.msg, ...change } };
      expect(await f.desk.navigate(ctx, remote, refresh)).toBe('expired');
    }
    expect(await f.tap('refresh')).toBe('done');
    f.state.binding = { ...f.target.topic!, codexThreadId: 'other-session' };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await f.tap('refresh')).toBe('expired');
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    expect(f.updateCard).toHaveBeenCalledTimes(1);
  });

  it('rechecks private group membership before polling and publishing', async () => {
    const f = fixture(local, true);
    await f.desk.open(f.ctx, f.target);
    f.readHistory.mockImplementationOnce(async () => {
      f.info.user_count = '2';
      return page(local, 'sensitive');
    });
    await vi.advanceTimersByTimeAsync(35_000);
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    expect(f.updateCard).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('invalidates a remote DM after switching to the same path on another server', async () => {
    const f = fixture(remote);
    const other = remoteProjects()[1]!;
    await f.desk.open(f.ctx, f.target);
    expect(await f.desk.navigate(f.click, other, f.arg('refresh'))).toBe('expired');
    f.state.selected = other;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await f.tap('refresh')).toBe('expired');
    expect(f.readHistory).toHaveBeenCalledTimes(1);
    expect(f.updateCard).not.toHaveBeenCalled();
  });

  it.each([{ cwd: '/other' }, { threadId: 'other' }, { status: 'archived' as const }])(
    'never publishes a mismatched history response %j', async change => {
      const f = fixture();
      f.state.latest = { ...f.state.latest, ...change };
      await f.desk.open(f.ctx, f.target);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.send).not.toHaveBeenCalled();
      expect(f.readHistory).toHaveBeenCalledTimes(1);
    },
  );

  it('stops polling while paused, and invalidates all buttons on clear', async () => {
    const f = fixture();
    await f.desk.open(f.ctx, f.target);
    await f.tap('stop');
    expect(f.closeHistory).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.readHistory).toHaveBeenCalledTimes(1);
    await f.tap('start');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.readHistory).toHaveBeenCalledTimes(3);
    expect(await f.desk.pause(f.chat)).toBe(true);
    f.desk.clear(f.chat);
    expect(await f.tap('start')).toBe('expired');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.readHistory).toHaveBeenCalledTimes(3);
  });

  it('does not apply stale button indices during an in-flight card update', async () => {
    const f = fixture();
    f.state.latest = page(local, 'old text'.repeat(30));
    await f.desk.open(f.ctx, f.target);
    const expand = f.arg('expand 0 0');
    const publish = f.updateCard.getMockImplementation()!;
    let finish!: () => void;
    f.updateCard.mockImplementationOnce(async (id, card) => {
      await new Promise<void>(resolve => { finish = resolve; });
      await publish(id, card);
    });
    f.state.latest = page(local, 'replacement text'.repeat(30));
    await vi.advanceTimersByTimeAsync(5_000);
    const tapped = f.desk.navigate(f.click, local, expand);
    finish();
    expect(await tapped).toBe('expired');
    expect(f.updateCard).toHaveBeenCalledTimes(1);
    expect(f.card()).toContain('replacement text');
    expect(await f.tap('expand 0 0')).toBe('done');
  });

  it('prevents a late previous edit and its switch button from replacing the current session', async () => {
    const f = fixture();
    const ctx = {...f.click, panelSource:true};
    await f.desk.open(ctx, f.target);
    const oldRevision = f.arg('refresh').split(' ')[1]!;
    let finish!: () => void;
    const publish = f.updateCard.getMockImplementation()!;
    f.updateCard.mockImplementationOnce(async (id, card) => {
      await new Promise<void>(resolve => { finish = resolve; });
      await publish(id, card);
    });
    f.state.latest = page(local, 'late edit');
    await vi.advanceTimersByTimeAsync(5000);
    f.desk.clear(f.chat);
    f.state.session = 'next';
    f.state.latest = {...page(local, 'next reply'), threadId:'next'};
    const next = f.desk.open(ctx, {...f.target, session:'next'});
    await vi.advanceTimersByTimeAsync(10);
    expect(f.desk.hasCard(f.chat, 'om_history')).toBe(true);
    expect(f.updateCard).toHaveBeenCalledTimes(2);
    finish();
    expect(await next).toBe(true);
    expect(f.card()).toContain('next reply');
    expect(f.card()).not.toContain('late edit');
    const revision = f.arg('refresh').split(' ')[1]!;
    expect(await f.desk.releaseCard(f.chat, 'om_history', oldRevision)).toBe(false);
    expect(await f.desk.releaseCard(f.chat, 'om_other', revision)).toBe(false);
    expect(f.desk.claim(f.chat, owner, 'om_history', oldRevision, 'old text', 0)).toBeUndefined();
    expect(await f.desk.releaseCard(f.chat, 'om_history', revision)).toBe(true);
  });

  it('keeps the result on the same card when history lags, then reconciles without duplicates', async () => {
    const f = fixture();
    await f.desk.open(f.ctx, f.target);
    const revision = f.arg('refresh').split(' ')[1]!;
    const claim = (text: string) => f.desk.claim(f.chat, owner, 'om_history', revision, text, 0);
    const turn = claim('request')!;
    expect(claim('double')).toBeUndefined();
    expect(await turn.ready()).toBe(true);
    turn.progress('test-task', 'working');
    await turn.finish(undefined, 'response from stream');
    expect(f.card()).toContain('response from stream');
    expect(f.card()).not.toContain('test-task');
    expect(claim('stale')).toBeUndefined();
    f.state.latest = {...page(local, 'response from stream'), turns:[{id:'durable', messages:[
      {role:'user', text:'request'}, {role:'assistant', text:'response from stream'},
    ]}]};
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.card().match(/response from stream/g)).toHaveLength(1);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('drops a queued card edit if the conversation changes during the callback delay', async () => {
    const f = fixture();
    await f.desk.open(f.ctx, f.target);
    const delayed = { ...f.click, editAfter: Date.now() + 500 };
    const pending = f.desk.navigate(delayed, local, f.arg('older'));
    await vi.advanceTimersByTimeAsync(100);
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    f.state.session = 'replaced';
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(f.updateCard).not.toHaveBeenCalled();
    expect(await f.tap('refresh')).toBe('expired');
  });

  it('discards a delayed poll when a new session is selected', async () => {
    const f = fixture();
    await f.desk.open(f.ctx, f.target);
    let deliver!: (result: HistoryPage) => void;
    f.readHistory.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    await vi.advanceTimersByTimeAsync(5_000);
    f.state.session = 'new-session';
    deliver(page(local, 'late response'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    expect(f.updateCard).not.toHaveBeenCalled();
    expect(await f.tap('refresh')).toBe('expired');
  });

  it('backs off and retries a transient read failure without sending the error text', async () => {
    const f = fixture(remote);
    await f.desk.open(f.ctx, f.target);
    f.readHistory.mockRejectedValueOnce(Error('private diagnostics'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.card()).toContain('recent');
    expect(f.card()).not.toContain('private diagnostics');
    f.state.latest = page(remote, 'recovered');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.card()).toContain('recovered');
  });

  it('keeps preview passive until explicit continuation, and forbids resume or sync on archives', async () => {
    const f = fixture();
    f.state.session = 'other-session';
    await f.desk.open(f.ctx, { ...f.target, preview: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.readHistory).toHaveBeenCalledTimes(1);
    expect(await f.tap('resume')).toEqual({ resume: session });
    expect(f.state.session).toBe('other-session');
    f.state.latest = { ...f.state.latest, status: 'archived' };
    await f.desk.open(f.ctx, { ...f.target, archived: true });
    expect(f.readHistory).toHaveBeenLastCalledWith(local.cwd, session, undefined, true);
    expect(f.actions().join(' ')).not.toMatch(/resume|start|stop/);
    for (const action of ['resume', 'start']) {
      expect(await f.desk.navigate(f.click, local, f.arg('refresh').replace('refresh', action))).toBe('expired');
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.readHistory).toHaveBeenCalledTimes(2);
  });
  it('keeps a previous revision tied to the matching turn if a poll patch fails', async () => {
    const f = fixture();
    f.state.latest = page(local, 'old-body' + 'x'.repeat(250));
    await f.desk.open(f.ctx, f.target);
    f.state.latest = page(local, 'new-body' + 'x'.repeat(250));
    f.updateCard.mockRejectedValueOnce(Error('offline'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await f.tap('expand 0 0')).toBe('done');
    expect(f.card()).toContain('old-body');
    expect(f.card()).not.toContain('new-body');
  });

  it('keeps group previews read-only and pauses only from their own thread', async () => {
    const f = fixture(remote, true);
    await f.desk.open(f.ctx, { ...f.target, topic: undefined, historyOnly: true, preview: true });
    expect(f.card()).not.toContain('继续此会话');
    expect(await f.desk.navigate(f.click, remote, f.arg('refresh').replace('refresh', 'resume'))).toBe('expired');
    expect(await f.tap('start')).toBe('done');
    expect(await f.desk.pause(f.chat + ':unrelated')).toBe(false);
    expect(await f.desk.pause(f.click.scope, 'om_history')).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.readHistory).toHaveBeenCalledTimes(2);
    expect(f.card()).toContain('开启同步');
  });

});
