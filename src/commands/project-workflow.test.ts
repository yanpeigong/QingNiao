import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../bot/active-runs';
import type { CommandContext } from './index';
import { runCommandHandler, tryHandleCommand } from './index';
import { JsonProjectBindingStore } from '../project/store';
import type { Project } from '../project/types';
import type { SessionSummary } from '../project/types';
import { SessionStore } from '../session/store';
import { WorkspaceStore } from '../workspace/store';
import { HOSTS, routeToken, hostForRoute, remoteProjects } from '../project/routes';
import { showRemoteProject } from '../project/remote-view';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { SessionSyncManager } from '../session/sync';

vi.mock('../project/remote-view', () => ({ showRemoteProject: vi.fn() }));

const project: Project = {
  projectKey: 'local::/tmp/demo',
  name: 'demo',
  cwd: '/tmp/demo',
  hostId: 'local',
};

function context(channel: unknown, bindings: JsonProjectBindingStore, content = ''): CommandContext {
  return {
    channel: channel as CommandContext['channel'],
    msg: {
      messageId: 'message-1', chatId: 'chat-dm', chatType: 'p2p', senderId: 'user-1',
      senderName: '用户', content, rawContentType: 'text', resources: [], mentions: [],
      mentionAll: false, mentionedBot: false, createTime: Date.now(),
    },
    scope: 'chat-dm',
    chatMode: 'p2p',
    sessions: new SessionStore(join('/tmp', `feishu-command-test-${Date.now()}.json`)),
    workspaces: new WorkspaceStore(join('/tmp', `feishu-workspace-test-${Date.now()}.json`)),
    agent: { id: 'codex', displayName: 'Codex', isAvailable: async () => true, run: vi.fn() } as never,
    activeRuns: new ActiveRuns(),
    controls: {
      cfg: { accounts: { app: { id: 'app-1', secret: 'secret', tenant: 'feishu' } } },
      configPath: '/tmp/config.json', processId: 'process-1',
      restart: async () => {}, exit: async () => {},
    },
    projectCatalog: { list: async () => [project], get: async (key: string) => key === project.projectKey ? project : undefined },
    projectBindings: bindings,
  };
}

describe('Codex project command workflow', () => {
  it('maps Chinese shortcut words to the project card', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'message-2' });
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    bindings.registerProjects([project]);
    const ctx = context({ send }, bindings, '项目');
    await expect(tryHandleCommand(ctx)).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith('chat-dm', { card: expect.any(Object) }, { replyTo: 'message-1' });
  });

  it('leaves natural-language shortcuts inside project topics for Codex', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'message-2' });
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    bindings.registerProjects([project]);
    await bindings.bindProject(project.projectKey, 'chat-project');
    const ctx = context({ send }, bindings, '状态');
    ctx.msg.chatId = 'chat-project';
    ctx.msg.chatType = 'group';
    ctx.msg.threadId = 'topic-native';
    ctx.chatMode = 'group';

    await expect(tryHandleCommand(ctx)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('updates the clicked project card instead of sending a duplicate card', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'message-2' });
    const updateCard = vi.fn().mockResolvedValue(undefined);
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    bindings.registerProjects([project]);
    const ctx = context({ send, updateCard }, bindings);
    ctx.fromCardAction = true;

    await runCommandHandler('projects', '', ctx);

    expect(updateCard).toHaveBeenCalledWith('message-1', expect.objectContaining({ header: expect.any(Object) }));
    expect(send).not.toHaveBeenCalled();
  });

  it('does not create a second project group after a repeated click', async () => {
    const create = vi.fn().mockResolvedValue({ data: { chat_id: 'chat-project' } });
    const send = vi.fn().mockResolvedValue({ messageId: 'message-2' });
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    bindings.registerProjects([project]);
    const channel = { rawClient: { im: { v1: { chat: { create } } } }, send };
    const ctx = context(channel, bindings);
    await runCommandHandler('project', `open ${project.projectKey}`, ctx);
    await runCommandHandler('project', `open ${project.projectKey}`, ctx);
    expect(create).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('chat-dm', expect.objectContaining({ markdown: expect.stringContaining('已经绑定') }), expect.any(Object));
  });

  it('orders projects by their latest non-archived Codex session', async () => {
    const older: Project = { projectKey: 'local::/tmp/older', name: 'older', cwd: '/tmp/older', hostId: 'local' };
    const recent: Project = { projectKey: 'local::/tmp/recent', name: 'recent', cwd: '/tmp/recent', hostId: 'local' };
    const send = vi.fn().mockResolvedValue({ messageId: 'message-2' });
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    const ctx = context({ send }, bindings, '项目');
    ctx.projectCatalog = {
      list: async () => [older, recent],
      get: async (key: string) => [older, recent].find((item) => item.projectKey === key),
    };
    ctx.agent = {
      ...ctx.agent,
      listRecentSessions: async (): Promise<SessionSummary[]> => [
        { threadId: 'recent-thread', preview: '最近会话', cwd: recent.cwd, status: 'idle', updatedAt: 200 },
        { threadId: 'archived-thread', preview: '归档会话', cwd: older.cwd, status: 'archived', updatedAt: 300 },
        { threadId: 'old-thread', preview: '旧会话', cwd: older.cwd, status: 'idle', updatedAt: 100 },
      ],
    };

    await runCommandHandler('projects', '', ctx);

    const cardText = JSON.stringify(send.mock.calls[0]?.[1]?.card);
    expect(cardText.indexOf('recent')).toBeGreaterThanOrEqual(0);
    expect(cardText.indexOf('older')).toBeGreaterThanOrEqual(0);
    expect(cardText.indexOf('recent')).toBeLessThan(cardText.indexOf('older'));
  });

  it('refreshes the Codex session bound to the current topic', async () => {
    const updateCard = vi.fn().mockResolvedValue(undefined);
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    bindings.registerProjects([project]);
    await bindings.bindTopic({
      chatId: 'chat-dm', topicId: 'topic-1', projectKey: project.projectKey,
      codexThreadId: 'thread-1', createdBy: 'user-1', updatedAt: 1,
    });
    const ctx = context({ updateCard }, bindings);
    ctx.msg.threadId = 'topic-1';
    ctx.fromCardAction = true;
    ctx.sessionSync = new SessionSyncManager();
    ctx.agent = {
      ...ctx.agent,
      readSession: vi.fn().mockResolvedValue({
        threadId: 'thread-1', preview: '最新进度', cwd: project.cwd, status: 'active', updatedAt: 2,
        turnCount: 2, recentActivity: [{ kind: '助手', text: '正在运行测试' }],
      }),
    };

    await expect(runCommandHandler('sync', '', ctx)).resolves.toBe(true);
    expect(updateCard).toHaveBeenCalledWith('message-1', expect.objectContaining({ header: expect.any(Object) }));
  });

  it('searches sessions from a CardKit form value', async () => {
    const updateCard = vi.fn().mockResolvedValue(undefined);
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    bindings.registerProjects([project]);
    await bindings.bindProject(project.projectKey, 'chat-project');
    const listSessionPage = vi.fn().mockResolvedValue({ sessions: [] });
    const ctx = context({ updateCard }, bindings);
    ctx.msg.chatId = 'chat-project';
    ctx.fromCardAction = true;
    ctx.formValue = { session_search: '卡片修复' };
    ctx.agent = {
      ...ctx.agent,
      listSessions: vi.fn().mockResolvedValue([]),
      listSessionPage,
    };

    await runCommandHandler('sessions', 'search', ctx);

    expect(listSessionPage).toHaveBeenCalledWith(project.cwd, undefined, '卡片修复');
    expect(updateCard).toHaveBeenLastCalledWith('message-1', expect.any(Object));
  });

  it('keeps the real Feishu message id when queuing a task preset', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'message-2' });
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    const push = vi.fn();
    const ctx = context({ send }, bindings);
    ctx.msg.threadId = 'topic-1';
    ctx.scope = 'chat-dm:topic-1';
    ctx.pending = { push } as never;

    await runCommandHandler('preset', 'use review', ctx);

    expect(push).toHaveBeenCalledWith('chat-dm:topic-1', expect.objectContaining({
      messageId: 'message-1',
      threadId: 'topic-1',
      content: '请审查当前未提交改动，按严重性列出问题，并给出文件与行号。不要直接修改文件。',
    }));
    expect(send).toHaveBeenCalledWith('chat-dm', {
      markdown: '已下发“审查当前改动”，稍后会在当前话题执行。',
    }, { replyTo: 'message-1' });
  });

  it('starts review and compaction for the current topic, then forks it into a new topic', async () => {
    const send = vi.fn()
      .mockResolvedValueOnce({ messageId: 'root-fork' });
    const updateCard = vi.fn().mockResolvedValue(undefined);
    const get = vi.fn().mockResolvedValue({ data: { items: [{ thread_id: 'topic-fork' }] } });
    const bindings = new JsonProjectBindingStore(join(await mkdtemp(join(tmpdir(), 'feishu-command-test-')), 'bindings.json'));
    bindings.registerProjects([project]);
    await bindings.bindProject(project.projectKey, 'chat-project');
    await bindings.bindTopic({
      chatId: 'chat-project', topicId: 'topic-source', projectKey: project.projectKey,
      codexThreadId: 'thread-source', createdBy: 'user-1', updatedAt: 1,
    });
    const reviewSession = vi.fn().mockResolvedValue(undefined);
    const compactSession = vi.fn().mockResolvedValue(undefined);
    const forkSession = vi.fn().mockResolvedValue({
      threadId: 'thread-fork', name: '分支会话', preview: '分支', cwd: project.cwd,
      status: 'idle', updatedAt: 2,
    });
    const ctx = context({ send, updateCard, rawClient: { im: { v1: { message: { get } } } } }, bindings);
    ctx.msg.chatId = 'chat-project';
    ctx.msg.chatType = 'group';
    ctx.msg.threadId = 'topic-source';
    ctx.scope = 'chat-project:topic-source';
    ctx.fromCardAction = true;
    ctx.agent = {
      ...ctx.agent,
      createSession: vi.fn(),
      listSessions: vi.fn().mockResolvedValue([{
        threadId: 'thread-source', name: '源会话', preview: '源', cwd: project.cwd,
        status: 'idle', updatedAt: 1,
      }]),
      reviewSession,
      compactSession,
      forkSession,
    };

    await runCommandHandler('session', 'review', ctx);
    await runCommandHandler('session', 'compact', ctx);
    await runCommandHandler('session', 'fork', ctx);

    expect(reviewSession).toHaveBeenCalledWith('thread-source');
    expect(compactSession).toHaveBeenCalledWith('thread-source');
    expect(forkSession).toHaveBeenCalledWith('thread-source', project.cwd);
    expect(bindings.findTopic('chat-project', 'topic-fork')).toMatchObject({ codexThreadId: 'thread-fork' });
  });
});

describe('owner-only project and history controls', () => {
  const owner = 'ou_test_owner';
  const alpha: Project = { name: 'first project', cwd: PROJECT_ROOTS[0]!, projectKey: 'local::' + PROJECT_ROOTS[0] };
  const beta: Project = { name: 'second project', cwd: PROJECT_ROOTS[1]!, projectKey: 'local::' + PROJECT_ROOTS[1] };
  const history: SessionSummary[] = [
    { threadId: 't1', name: 'alpha session', cwd: alpha.cwd, preview: '', updatedAt: 3, status: 'idle' },
    { threadId: 't2', name: 'beta session', cwd: beta.cwd, preview: '', updatedAt: 4, status: 'idle' },
    { threadId: 't3', name: 'beta oldest', cwd: beta.cwd, preview: '', updatedAt: 1, status: 'idle' },
    { threadId: 't4', name: 'beta archived', cwd: beta.cwd, preview: '', updatedAt: 5, status: 'archived' },
  ];
  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-owner-only-test-'));
    const bindings = new JsonProjectBindingStore(join(dir,'bindings.json'));
    bindings.registerProjects([alpha, beta]);
    const send = vi.fn().mockResolvedValue({ messageId: 'sent' });
    const updateCard = vi.fn().mockResolvedValue(undefined);
    const get = vi.fn().mockResolvedValue({ code: 0, data: {
      chat_type:'private', chat_mode:'group', external:false, user_count:'1', bot_count:'1', owner_id:owner,
      add_member_permission:'only_owner', share_card_permission:'not_allowed',group_message_type:'thread',
    } });
    const create = vi.fn().mockResolvedValue({ code:0, data: { chat_id: 'oc_private' } });
    const update = vi.fn().mockResolvedValue({ code:0 });
    const rawClient = { im: { v1: {
      chat: { get, create, update },
      message: { get: vi.fn().mockResolvedValue({ data: { items:[{thread_id:'topic'}] } }) },
    } } };
    const ctx = context({ rawClient, send, updateCard }, bindings);
    ctx.sessions = new SessionStore(join(dir,'sessions.json'));
    ctx.workspaces = new WorkspaceStore(join(dir,'workspaces.json'));
    ctx.msg.senderId = owner;
    ctx.controls.cfg.preferences = personalPreferences(owner);
    ctx.projectCatalog = { list: async () => [alpha,beta], get: async k => [alpha,beta].find(p=>p.projectKey===k) };
    ctx.sessionSync = new SessionSyncManager();
    ctx.agent = { ...ctx.agent, listRecentSessions: async () => history, listSessions: async () => history,
      archiveSession: vi.fn(), reviewSession: vi.fn(), compactSession: vi.fn(), forkSession: vi.fn(),
      readSession: vi.fn(async id => ({ ...history.find(s=>s.threadId === id)!, turnCount:3, recentActivity:[] })) };
    const text = async (content:string) => {
      ctx.fromCardAction=false;
      ctx.msg.content = content;
      await tryHandleCommand(ctx);
    };
    const click = async (cmd:string, args='') => {
      ctx.fromCardAction=true;
      await runCommandHandler(cmd, args, ctx);
    };
    return { ctx, bindings, send, get, create, update, text, click, updateCard };
  }
  it('keeps the filtered session list and the selected page on refresh in a private chat',async()=>{
    const {ctx, text, click, send} = await setup();
    ctx.agent.listSessions=async()=>Array.from({length:16},(_,i)=>({
      threadId:'t'+i,cwd:alpha.cwd,preview:'',name:(i<9?'match':'extra')+i,status:'idle',updatedAt:16-i,
    }));
    await text('/use first project');
    await text('/sessions match');
    for (const args of ['page 1','refresh 1','page 0','page 1']) {
      await click('sessions',args);
      const card=send.mock.calls.at(-1)?.[1]?.card;
      expect(card.header.title.content).toContain(args.endsWith('0')?'第 1/2 页':'第 2/2 页');
      expect(JSON.stringify(card)).not.toContain('extra');
    }
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
  });
  it('pins displayed numbers, filters foreign and archived threads, resumes in the DM and clears on project switch', async () => {
    const {ctx, text, send} = await setup();
    await text('项目');
    expect(JSON.stringify(send.mock.calls[0])).toContain('选择主机');
    expect(JSON.stringify(send.mock.calls[0])).not.toContain('second project');
    await text('项目 本地');
    expect(JSON.stringify(send.mock.calls[1])).toContain('1. second project');
    await text('/use 1');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBe(beta.cwd);
    const card = JSON.stringify(send.mock.calls[2]);
    expect(card).toContain('beta session');
    expect(card).not.toContain('alpha session');
    expect(card).not.toContain('beta archived');
    await text('/sessions oldest');
    await text('/resume 1');
    expect(ctx.sessions.resumeFor(ctx.scope, beta.cwd)).toBe('t3');
    await text('/sync');
    expect(ctx.agent.readSession).toHaveBeenCalledWith('t3');
    await text('/use first project');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBe(alpha.cwd);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    await text('/resume 1');
    expect(ctx.sessions.resumeFor(ctx.scope, alpha.cwd)).toBe('t1');
    await text('/new');
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
  });
  it('updates a changed host menu in place and stops after leaving it',async()=>{
    const {ctx, text, updateCard}=await setup();
    vi.useFakeTimers();
    try {
      const items=[alpha,beta];
      ctx.projectCatalog={list:async()=>items,get:async key=>items.find(p=>p.projectKey===key)};
      await text('项目');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(updateCard).not.toHaveBeenCalled();
      items.push(remoteProjects()[0]!);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(updateCard).toHaveBeenCalledTimes(1);
      expect(updateCard.mock.calls[0]?.[0]).toBe('sent');
      expect(JSON.stringify(updateCard.mock.calls[0])).toContain('（1 个项目）');
      await text('项目 本地');
      items.pop();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(updateCard).toHaveBeenCalledTimes(1);
    } finally {vi.useRealTimers();}
  });
  it('limits names, indexes, stale buttons and server browsing to the selected host', async () => {
    const {ctx, text, click, send, create} = await setup();
    const remote = remoteProjects().map(p=>({...p}));
    const first = remote[0]!;
    const host = hostForRoute(first.cwd);
    const second = remote.find(p=>hostForRoute(p.cwd)!==host)!;
    // A name shared by the Mac and two servers must never resolve globally.
    first.name = second.name = alpha.name;
    const catalog = [alpha,beta,...remote];
    ctx.projectCatalog = {list:async()=>catalog, get:async key=>catalog.find(p=>p.projectKey===key)};
    const listRecentSessions = vi.fn(async()=>history);
    const listSessions = vi.fn(async()=>history);
    ctx.agent = {...ctx.agent, listRecentSessions, listSessions};
    const view = vi.mocked(showRemoteProject);
    view.mockReset();
    await text('/projects');
    expect(listRecentSessions).not.toHaveBeenCalled();
    await text('/use first project');
    await text('/resume 1');
    expect(ctx.sessions.resumeFor(ctx.scope,alpha.cwd)).toBe('t1');
    listSessions.mockClear();
    await click('projects','host '+host);
    expect(ctx.workspaces.selectedHost(ctx.scope)).toBe(host);
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    const card = JSON.stringify(send.mock.calls.at(-1));
    expect(card).toContain('查看项目');
    expect(card).not.toContain('创建项目群');
    expect(card).not.toContain('私聊使用');
    await click('project','use 1');
    await click('project','open 1');
    await click('project','use '+routeToken(second.cwd));
    await click('projects','page local 0');
    await click('projects','page 0');
    await text('/use second project');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(ctx.workspaces.selectedHost(ctx.scope)).toBe(host);
    expect(view).not.toHaveBeenCalled();
    await text('/use first project');
    expect(view).toHaveBeenLastCalledWith(ctx,expect.objectContaining({cwd:first.cwd}),'');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBe(first.cwd);
    await click('project','open '+routeToken(first.cwd));
    await click('session','open t1');
    await text('/new');
    await text('/status');
    await text('/sync');
    expect(view).toHaveBeenLastCalledWith(ctx,expect.objectContaining({cwd:first.cwd}),'sessions');
    await text('/new');
    expect(create).not.toHaveBeenCalled();
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('远程项目浏览模式');
    await click('remote','page 22 1');
    expect(view).toHaveBeenLastCalledWith(ctx,expect.objectContaining({cwd:first.cwd}),'page 22 1');
    await text('项目 '+hostForRoute(second.cwd));
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    view.mockRejectedValueOnce(new Error('offline'));
    await text('/use first project');
    expect(view).toHaveBeenLastCalledWith(ctx,expect.objectContaining({cwd:second.cwd}),'');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('暂时无法显示服务器 '+hostForRoute(second.cwd));
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBe(second.cwd);
    await text('/sessions');
    expect(view).toHaveBeenCalledTimes(5);
    expect(view).toHaveBeenLastCalledWith(ctx,expect.objectContaining({cwd:second.cwd}),'sessions');
    await text('项目 1');
    expect(ctx.workspaces.selectedHost(ctx.scope)).toBe(hostForRoute(second.cwd));
    expect(listRecentSessions).not.toHaveBeenCalled();
    expect(listSessions).not.toHaveBeenCalled();
    expect(ctx.agent.run).not.toHaveBeenCalled();
    await text('项目 本地 Mac');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(ctx.workspaces.selectedHost(ctx.scope)).toBe('local');
    await click('project','use '+routeToken(second.cwd));
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    await text('/use first project');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBe(alpha.cwd);
    await text('项目 本地');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(HOSTS).toContain(host);
  });
  it('does not accept foreign accounts, arbitrary directories, credential changes or archive actions', async () => {
    const {ctx, text, send, click, create} = await setup();
    ctx.msg.senderId='ou_other';
    await text('项目');
    await click('project','open 1');
    expect(send).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    ctx.msg.senderId=owner;
    await click('project','use 1');
    await click('session','open t1');
    await text('/cd /');
    await text('/config reset');
    await text('/new chat untrusted');
    await click('session','archive t1');
    await click('session','open t2');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBe(alpha.cwd);
    expect(ctx.sessions.resumeFor(ctx.scope,alpha.cwd)).toBe('t1');
    expect(ctx.agent.archiveSession).not.toHaveBeenCalled();
    expect(ctx.controls.cfg.preferences).toEqual(personalPreferences(owner));
    expect(create).not.toHaveBeenCalled();
  });
  it('shares no messages with unverified groups and leaves DM functionality intact', async () => {
    const {ctx,bindings,click,send,get,updateCard} = await setup();
    get.mockResolvedValue({code:0,data:{user_count:'2'}});
    await click('project','open 1');
    expect(send).not.toHaveBeenCalled();
    expect(bindings.findProjectByChat('oc_private')).toBeUndefined();
    expect(JSON.stringify(updateCard.mock.calls)).toContain('私聊使用');
    await click('project','use 1');
    await click('session','open t1');
    expect(ctx.sessions.resumeFor(ctx.scope,alpha.cwd)).toBe('t1');
  });
  it('requires restricted sharing and an owner-only group, rejects cross-project thread and card actions', async () => {
    const {ctx,bindings,click,create,update,get} = await setup();
    await click('project','open 1');
    expect(create).toHaveBeenCalledWith({
      data:expect.objectContaining({owner_id:owner, external:false, chat_type:'private', user_id_list:[owner], group_message_type:'thread'}),
      params:expect.objectContaining({set_bot_manager:true}),
    });
    expect(update).toHaveBeenCalledWith({
      path:{chat_id:'oc_private'},data:{add_member_permission:'only_owner',share_card_permission:'not_allowed'},
    });
    expect(get).toHaveBeenCalled();
    expect(bindings.findProjectByChat('oc_private')?.cwd).toBe(alpha.cwd);
    ctx.msg.chatId='oc_private'; ctx.msg.chatType='group'; ctx.chatMode='group'; ctx.scope='oc_private';
    await click('session','open t2');
    expect(bindings.findTopicByThread('t2')).toBeUndefined();
    await click('session','open t1');
    expect(bindings.findTopic('oc_private','topic')?.codexThreadId).toBe('t1');
    ctx.msg.threadId='topic'; ctx.scope='oc_private:topic';
    await click('project','open 2');
    await click('session','review t2');
    await click('session','fork t2');
    await click('session','compact t2');
    expect(ctx.agent.reviewSession).not.toHaveBeenCalled();
    expect(ctx.agent.forkSession).not.toHaveBeenCalled();
    expect(ctx.agent.compactSession).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    await click('session','review');
    expect(ctx.agent.reviewSession).toHaveBeenCalledWith('t1');
  });
});
