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
import { HOSTS, routeToken, hostForRoute, remoteProjects, refreshRemoteProjects } from '../project/routes';
import { agentForRoute } from '../agent/codex/for-route';
import { JsonTaskStore } from '../task/store';
import { showRemoteProject } from '../project/remote-view';
import { syncTitles } from '../project/remote-sync';
import { personalPreferences, PROJECT_ROOTS } from '../private-test';
import { SessionSyncManager } from '../session/sync';

vi.mock('../agent/codex/for-route', () => ({ agentForRoute: vi.fn() }));
vi.mock('../project/routes', async original => ({
  ...await original<object>(), refreshRemoteProjects: vi.fn(() => true),
}));
vi.mock('../project/remote-view', () => ({ showRemoteProject: vi.fn() }));
vi.mock('../project/remote-sync', () => ({ syncTitles: vi.fn(async () => ({ status: 'unavailable' })) }));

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
    expect(JSON.stringify(send.mock.calls[0])).toContain('select_static');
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
  it('does not let an old local new-session button change another DM project', async()=>{
    const {ctx,text,click,send}=await setup();
    await text('/use first project');
    const menu=send.mock.calls.at(-1)![1].card;
    const newSession=menu.elements.flatMap((e:any)=>e.actions??[]).find((b:any)=>b.value.cmd==='new');
    expect(newSession.value.route).toBe(routeToken(alpha.cwd));
    await text('/use second project');
    await text('/resume 1');
    expect(ctx.sessions.resumeFor(ctx.scope,beta.cwd)).toBe('t2');
    ctx.cardRoute=newSession.value.route;
    await click('new');
    expect(ctx.sessions.resumeFor(ctx.scope,beta.cwd)).toBe('t2');
    ctx.cardRoute=undefined;
    await click('new');
    expect(ctx.sessions.resumeFor(ctx.scope,beta.cwd)).toBe('t2');
    ctx.cardRoute=routeToken(beta.cwd);
    await click('new');
    expect(ctx.sessions.resumeFor(ctx.scope,beta.cwd)).toBeUndefined();
  });
  it('requires an explicit project choice after the pinned panel falls behind a host switch',async()=>{
    const {ctx,text,click,send,updateCard,create}=await setup();
    await text('项目群');
    ctx.msg.messageId='sent';
    const panel=send.mock.calls.at(-1)![1].card;
    const select=panel.body.elements.find((e:any)=>e.name==='panel_project');
    const value=select.options[0].value;
    await click('panel','project '+value);
    const chosen=updateCard.mock.calls.at(-1)![1];
    const btn=chosen.body.elements.flatMap((e:any)=>e.columns??[]).map((c:any)=>c.elements[0])
      .find((b:any)=>b.text?.content==='创建项目群');
    expect(btn.confirm.title.content).toContain('私人项目群');
    ctx.workspaces.selectHost(ctx.scope,HOSTS[1]!);
    await click('panel','group '+btn.behaviors[0].value.arg);
    expect(create).not.toHaveBeenCalled();
    expect(JSON.stringify(updateCard.mock.calls.at(-1))).toContain('主机已切换');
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
  async function setupRemote() {
    const fixture = await setup();
    const { ctx } = fixture;
    const remote = remoteProjects().map(p=>({...p}));
    const first = remote[0]!;
    const second = remote.find(p=>p.hostId !== first.hostId)!;
    first.name = second.name = alpha.name;
    const catalog = [alpha, beta, ...remote];
    ctx.projectCatalog = {list:async()=>catalog, get:async key=>catalog.find(p=>p.projectKey===key)};
    const localList = vi.fn(async()=>history);
    ctx.agent = {...ctx.agent, listSessions:localList};
    const remoteHistory: SessionSummary[] = [first, second].flatMap(p => [
      {...history[0]!, cwd:p.cwd, name:'server session ' + p.hostId},
      {...history[3]!, cwd:p.cwd, name:'archived session'},
    ]);
    const list = vi.fn(async (_cwd:string)=>remoteHistory);
    const read = vi.fn(async (id:string)=>({...remoteHistory[0]!, threadId:id, turnCount:1, recentActivity:[]}));
    const adapter = {...ctx.agent, listSessions:list, readSession:read, createSession:vi.fn()};
    vi.mocked(agentForRoute).mockReset().mockReturnValue(adapter);
    vi.mocked(refreshRemoteProjects).mockReset().mockReturnValue(true);
    const view = vi.mocked(showRemoteProject);
    view.mockReset();
    return { ...fixture, first, second, list, read, view, localList, adapter };
  }

  function option(card:any, name:string, id:string):string {
    const button=card.body.elements.find((e:any)=>e.tag==='button' &&
      e.behaviors[0].value.cmd==='panel.'+name && e.behaviors[0].value.arg.endsWith(':'+id));
    if(button) return button.behaviors[0].value.arg;
    const select=card.body.elements.find((e:any)=>e.name==='panel_'+name);
    return select.options.find((o:any)=>o.value.endsWith(':'+id)).value;
  }

  function panelButton(card:any, name:string, index=0):string {
    const buttons:any[]=[];
    JSON.stringify(card,(_,v)=>{
      if(v?.cmd==='panel.'+name) buttons.push(v.arg);
      return v;
    });
    return buttons[index];
  }

  it('uses one DM chooser for project, paginated conversation titles, history and a new chat', async()=>{
    const {ctx,text,click,send,updateCard,create}=await setup();
    ctx.msg.messageId='sent';
    const items=Array.from({length:7},(_,i)=>({...history[0]!,threadId:'demo-'+i,name:'Title '+i,updatedAt:7-i}));
    ctx.agent.listSessions=async()=>items;
    ctx.agent.readHistory=vi.fn(async(cwd,id)=>({threadId:id,cwd,status:'idle' as const,updatedAt:2,
      turns:[{id:'turn',messages:[{role:'assistant' as const,text:'original answer'}]}]}));
    await text('项目');
    const menu=send.mock.calls.at(-1)![1].card;
    expect(JSON.stringify(menu)).not.toMatch(/私聊使用|项目群|已建群/);
    await click('panel','project '+option(menu,'project',routeToken(alpha.cwd)));
    const first=updateCard.mock.calls.at(-1)![1];
    expect(JSON.stringify(first)).toContain('Title 0');
    expect(JSON.stringify(first)).not.toMatch(/Title 5|demo-0|继续此会话|打开项目群/);
    expect(ctx.workspaces.isBrowsing(ctx.scope)).toBe(true);
    await click('panel','page '+panelButton(first,'page'));
    const second=updateCard.mock.calls.at(-1)![1];
    expect(JSON.stringify(second)).toContain('Title 5');
    await click('panel','chat '+panelButton(second,'chat',1));
    expect(ctx.sessions.resumeFor(ctx.scope,alpha.cwd)).toBe('demo-6');
    expect(ctx.workspaces.isBrowsing(ctx.scope)).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    const card=updateCard.mock.calls.at(-1)![1];
    expect(JSON.stringify(card)).toContain('original answer');
    expect(JSON.stringify(card)).toContain('换会话');
    await click('panel','sessions '+panelButton(card,'sessions'));
    const fresh=updateCard.mock.calls.at(-1)![1];
    expect(JSON.stringify(fresh)).toContain('当前 · Title 6');
    expect(JSON.stringify(fresh)).not.toContain('Title 0');
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    expect(ctx.workspaces.isBrowsing(ctx.scope)).toBe(true);
    await click('panel','create '+panelButton(fresh,'create'));
    expect(ctx.workspaces.isBrowsing(ctx.scope)).toBe(false);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    expect(JSON.stringify(updateCard.mock.calls.at(-1))).toContain('第一条消息');
    expect(create).not.toHaveBeenCalled();
    expect(ctx.agent.run).not.toHaveBeenCalled();
  });

  it('validates original thread indices against the visible search page, including after refresh', async () => {
    const {ctx, text, click, send, updateCard} = await setup();
    ctx.msg.messageId = 'sent';
    const items = Array.from({length: 13}, (_, i) => ({
      ...history[0]!, threadId: 'id-' + i, name: 'Title ' + i, preview: i % 2 ? 'Needle' : '', updatedAt: 20 - i,
    }));
    ctx.agent.listSessions = vi.fn(async () => items);
    ctx.agent.readHistory = vi.fn(async (cwd, id) => ({
      threadId:id, cwd, status:'idle' as const, updatedAt:2,
      turns:[{id:'turn',messages:[{role:'assistant' as const,text:'selected ' + id}]}],
    }));
    const panel = () => updateCard.mock.calls.at(-1)![1];
    await text('项目');
    await click('panel', 'project ' + option(send.mock.calls.at(-1)![1].card, 'project', routeToken(alpha.cwd)));
    ctx.formValue = {session_query: 'needle'};
    await click('panel', 'search ' + panelButton(panel(), 'chat').split(':')[0]);
    expect(JSON.stringify(panel())).toContain('找到 6 个会话');
    const revision = panelButton(panel(), 'chat').split(':')[0];
    const edits = updateCard.mock.calls.length;
    for (const hidden of ['chat ' + revision + ':0', 'chat ' + revision + ':11', 'page ' + revision + ':2'])
      await click('panel', hidden);
    expect(updateCard).toHaveBeenCalledTimes(edits);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    expect(ctx.agent.readHistory).not.toHaveBeenCalled();
    await click('panel', 'page ' + panelButton(panel(), 'page'));
    await click('panel', 'retry ' + panelButton(panel(), 'retry'));
    expect(JSON.stringify(panel())).toContain('找到 6 个会话 · 第 2/2 页');
    expect(panelButton(panel(), 'chat')).toMatch(/:11$/);
    await click('panel', 'chat ' + panelButton(panel(), 'chat'));
    expect(ctx.sessions.resumeFor(ctx.scope, alpha.cwd)).toBe('id-11');
    expect(JSON.stringify(panel())).toContain('selected id-11');
    expect(ctx.agent.run).not.toHaveBeenCalled();
  });

  it('ignores a late response after switching away and back to the same local project',async()=>{
    const {ctx,text,click,send,updateCard}=await setup();
    ctx.msg.messageId='sent';
    await text('项目');
    const entry=send.mock.calls.at(-1)![1].card;
    await click('panel','project '+option(entry,'project',routeToken(alpha.cwd)));
    const first=updateCard.mock.calls.at(-1)![1];
    let release!:(items:SessionSummary[])=>void;
    const slow=new Promise<SessionSummary[]>(resolve=>{release=resolve});
    const list=vi.fn(async()=>history).mockReturnValueOnce(slow);
    ctx.agent.listSessions=list;
    const opening=click('panel','chat '+panelButton(first,'chat'));
    await vi.waitFor(()=>expect(list).toHaveBeenCalled());
    await click('panel','projects '+panelButton(first,'projects'));
    await click('panel','project '+option(updateCard.mock.calls.at(-1)![1],'project',routeToken(beta.cwd)));
    const next=updateCard.mock.calls.at(-1)![1];
    await click('panel','projects '+panelButton(next,'projects'));
    await click('panel','project '+option(updateCard.mock.calls.at(-1)![1],'project',routeToken(alpha.cwd)));
    release(history);
    await opening;
    expect(ctx.workspaces.isBrowsing(ctx.scope)).toBe(true);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    expect(ctx.agent.run).not.toHaveBeenCalled();
  });

  it.each([false,true])('selects a remote title with the correct DM grant (read-only %s)',async readOnly=>{
    const {ctx,text,click,send,updateCard,adapter,first,create,list}=await setupRemote();
    ctx.msg.messageId='sent';
    Object.assign(adapter, {
      listHistorySessions:vi.fn(async()=>[{...history[0]!,cwd:first.cwd}]),
      readHistory:vi.fn(async(cwd:string,id:string)=>({threadId:id,cwd,status:'idle',updatedAt:4,
        turns:[{id:'turn',messages:[{role:'assistant',text:'server reply'}]}]})),
    });
    if(readOnly) list.mockRejectedValueOnce(Object.assign(Error('受限沙箱'),{name:'RemoteAccessError'}));
    await text('项目');
    const entry=send.mock.calls.at(-1)![1].card;
    await click('panel','host '+option(entry,'host',first.hostId!));
    const host=updateCard.mock.calls.at(-1)![1];
    await click('panel','project '+option(host,'project',routeToken(first.cwd)));
    const original=updateCard.mock.calls.at(-1)![1];
    ctx.formValue={ session_query:'SESSION' };
    await click('panel','search '+panelButton(original,'chat').split(':')[0]);
    const choices=updateCard.mock.calls.at(-1)![1];
    expect(JSON.stringify(choices)).toContain('清空筛选');
    expect(list).toHaveBeenCalledOnce();
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(ctx.workspaces.isBrowsing(ctx.scope)).toBe(true);
    expect(!!panelButton(choices,'create')).toBe(!readOnly);
    await click('panel','chat '+panelButton(choices,'chat'));
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(!readOnly);
    expect(ctx.workspaces.isBrowsing(ctx.scope)).toBe(readOnly);
    expect(ctx.sessions.resumeFor(ctx.scope,first.cwd)).toBe(readOnly?undefined:'t1');
    expect(JSON.stringify(updateCard.mock.calls.at(-1))).toContain('server reply');
    expect(create).not.toHaveBeenCalled();
    expect(ctx.agent.run).not.toHaveBeenCalled();
  });

  it.each(['preview', 'no-sandbox'])('reads history without granting work permissions (%s)', async mode => {
    const {ctx, text, click, send, updateCard, first, list, adapter} = await setupRemote();
    const route = routeToken(first.cwd);
    const listHistorySessions = vi.fn().mockResolvedValue([{...history[0]!, cwd:first.cwd}]);
    const readHistory = vi.fn().mockResolvedValue({
      cwd:first.cwd, threadId:'t1', status:'idle', updatedAt:1,
      turns:[{id:'one',messages:[{role:'assistant',text:'read-only reply'}]}],
    });
    Object.assign(adapter, {listHistorySessions, readHistory});
    await click('projects','host '+first.hostId);
    if (mode === 'preview') {
      await click('project','use '+route);
      await click('remote','action '+route+' sessions.history');
      expect(list).not.toHaveBeenCalled();
    } else {
      list.mockRejectedValueOnce(Object.assign(Error('无法启动受限沙箱'), {name:'RemoteAccessError'}));
      await click('project','work '+route);
      expect(list).toHaveBeenCalledOnce();
    }
    expect(listHistorySessions).toHaveBeenCalledWith(first.cwd);
    const menu = JSON.stringify(updateCard.mock.calls.at(-1));
    expect(menu).toContain('只读目录');
    expect(menu).toContain(route+' session.history t1');
    expect(menu).not.toContain('session.open');
    await click('remote','action '+route+' session.history t1');
    expect(readHistory).toHaveBeenCalledWith(first.cwd, 't1', undefined, false);
    const card = JSON.stringify(send.mock.calls.at(-1));
    expect(card).toContain('read-only reply');
    expect(card).toContain('开启同步');
    expect(card).not.toContain('继续此会话');
    await text('/resume 1');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(ctx.sessions.resumeFor(ctx.scope,first.cwd)).toBeUndefined();
    expect(adapter.createSession).not.toHaveBeenCalled();
  });

  it('keeps read-only cards safe, uses live remote history for private work and binds callbacks to the host',async()=>{
    const {ctx,text,click,send,updateCard,create,first,second,list,read,view,localList} = await setupRemote();
    await text('/use first project');
    await text('/resume 1');
    expect(ctx.sessions.resumeFor(ctx.scope,alpha.cwd)).toBe('t1');
    localList.mockClear();
    await click('projects','host '+first.hostId);
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    const menu = JSON.stringify(send.mock.calls.at(-1));
    expect(menu).toContain('查看项目');
    expect(menu).toContain('私聊使用');
    expect(menu).toContain('project.work');
    expect(menu).toContain('创建项目群');
    await click('project','work '+routeToken(second.cwd));
    await click('project','open 1');
    await click('projects','page local 0');
    await text('/use second project');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    await click('project','use '+routeToken(first.cwd));
    expect(view).toHaveBeenLastCalledWith(ctx,expect.objectContaining({cwd:first.cwd}),'');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    await click('remote','page '+routeToken(first.cwd)+' 1');
    await text('/sync');
    expect(view).toHaveBeenLastCalledWith(ctx,expect.objectContaining({cwd:first.cwd}),'sessions');
    expect(list).not.toHaveBeenCalled();
    await text('/sessions');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    await click('project','work '+routeToken(first.cwd));
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(true);
    expect(agentForRoute).toHaveBeenLastCalledWith(ctx.agent,first.cwd);
    expect(list).toHaveBeenLastCalledWith(first.cwd);
    const card = updateCard.mock.calls.at(-1)?.[1];
    expect(JSON.stringify(card)).toContain('server session '+first.hostId);
    expect(JSON.stringify(card)).not.toContain('server session '+second.hostId);
    expect(JSON.stringify(card)).not.toContain('archived session');
    const buttons = card.elements.flatMap((e:any)=>e.actions??[]);
    const open = buttons.find((b:any)=>b.text.content==='继续此会话');
    const fresh = buttons.find((b:any)=>b.text.content==='新会话');
    expect(open.value.cmd).toBe('remote.action');
    expect(open.value.arg).toBe(routeToken(first.cwd)+' session.open t1');
    expect(open.value).toEqual(open.behaviors[0].value);
    expect(fresh.value.arg).toBe(routeToken(first.cwd)+' new');
    await click('remote','action '+open.value.arg);
    expect(ctx.sessions.resumeFor(ctx.scope,first.cwd)).toBe('t1');
    await text('/sync');
    expect(read).toHaveBeenCalledWith('t1');
    await text('/sessions');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(true);
    await text('/status');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('server session '+first.hostId);
    await click('remote','action '+fresh.value.arg);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(true);
    await text('/resume 1');
    expect(ctx.sessions.resumeFor(ctx.scope,first.cwd)).toBe('t1');
    await click('project','use '+routeToken(first.cwd));
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    await text('项目 '+second.hostId);
    await text('/use first project');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,second.cwd)).toBe(true);
    await click('remote','action '+open.value.arg);
    await click('session','open t1');
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    await text('/resume 1');
    expect(ctx.sessions.resumeFor(ctx.scope,second.cwd)).toBe('t1');
    await click('remote','action '+fresh.value.arg);
    await click('new');
    expect(ctx.sessions.resumeFor(ctx.scope,second.cwd)).toBe('t1');
    await text('/new');
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    expect(ctx.workspaces.remoteEnabled(ctx.scope,second.cwd)).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(localList).not.toHaveBeenCalled();
    expect(ctx.agent.run).not.toHaveBeenCalled();
    await text('项目 本地');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,second.cwd)).toBe(false);
    await click('project','work '+routeToken(second.cwd));
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(HOSTS).toContain(hostForRoute(first.cwd));
  });

  it('keeps searches, details and progress controls on the chosen server without losing an existing grant',async()=>{
    const {ctx,first,text,click,send,updateCard,read} = await setupRemote();
    const token = routeToken(first.cwd);
    await text('项目 '+first.hostId);
    await text('/use 1');
    const grant = ctx.workspaces.remoteGrant(ctx.scope,first.cwd);
    expect(grant).toBeDefined();
    await click('remote','action '+token+' sessions.search');
    expect(JSON.stringify(updateCard.mock.calls.at(-1))).toContain(token+' sessions.search');
    ctx.formValue = {session_search:'server'};
    await click('remote','action '+token+' sessions.search');
    expect(JSON.stringify(updateCard.mock.calls.at(-1))).toContain(token+' session.detail t1');
    await click('remote','action '+token+' session.detail t1');
    expect(read).toHaveBeenLastCalledWith('t1');
    expect(JSON.stringify(updateCard.mock.calls.at(-1))).toContain(token+' session.open t1');
    expect(ctx.workspaces.remoteGrant(ctx.scope,first.cwd)).toBe(grant);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    await click('remote','action '+token+' session.open t1');
    const bound = ctx.workspaces.remoteGrant(ctx.scope,first.cwd);
    expect(bound).toBeDefined();
    await text('/sync');
    const progress = JSON.stringify(send.mock.calls.at(-1));
    expect(progress).toContain(token+' sync.auto');
    expect(progress).not.toContain('停止任务');
    await click('remote','action '+token+' sync.auto');
    expect(ctx.sessionSync?.isRunning(ctx.scope)).toBe(true);
    await click('remote','action '+token+' sync.stop');
    expect(ctx.sessionSync?.isRunning(ctx.scope)).toBe(false);
    expect(ctx.workspaces.remoteGrant(ctx.scope,first.cwd)).toBe(bound);
    await text('/sessions missing');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('0 个会话');
    expect(ctx.sessions.resumeFor(ctx.scope,first.cwd)).toBe('t1');
    expect(ctx.workspaces.remoteGrant(ctx.scope,first.cwd)).toBe(bound);
  });

  it('rejects group creation by non-owners and unsupported remote maintenance operations',async()=>{
    const {ctx,text,click,create,first,adapter,list} = await setupRemote();
    await text('项目 '+first.hostId);
    ctx.msg.senderId='ou_other';
    await click('project','open '+routeToken(first.cwd));
    await click('project','work '+routeToken(first.cwd));
    await text('/use 1');
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    ctx.msg.senderId=owner;
    await click('project','use '+routeToken(first.cwd));
    await text('/archived');
    await text('/session open t1');
    await text('/reset');
    await text('/new chat other');
    await click('session','compact t1');
    await click('remote','action '+routeToken(first.cwd)+' session.review t1');
    await click('remote','action '+routeToken(first.cwd)+' session.fork t1');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(adapter.reviewSession).not.toHaveBeenCalled();
    expect(adapter.compactSession).not.toHaveBeenCalled();
    expect(adapter.forkSession).not.toHaveBeenCalled();
    expect(adapter.createSession).not.toHaveBeenCalled();
  });

  it('denies execution on offline, stale or busy targets and never falls back to the local agent',async()=>{
    const {ctx,text,click,send,first,list,localList} = await setupRemote();
    await text('项目 '+first.hostId);
    list.mockRejectedValueOnce(new Error('SSH failure with private details'));
    await click('project','work '+routeToken(first.cwd));
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(JSON.stringify(send.mock.calls.at(-1))).not.toContain('private details');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('请检查服务器连接');
    list.mockRejectedValueOnce(Object.assign(new Error('当前主机不支持项目沙箱'),{name:'RemoteAccessError'}));
    await text('/use 1');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('当前主机不支持项目沙箱');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    await text('/use 1');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(true);
    list.mockRejectedValueOnce(new Error('offline'));
    await text('/new');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    await text('/sessions');
    list.mockResolvedValueOnce([{...history[0]!,cwd:first.cwd,status:'active'}]);
    await text('/resume 1');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(ctx.sessions.getRaw(ctx.scope)).toBeUndefined();
    vi.mocked(refreshRemoteProjects).mockReturnValue(false);
    await text('/use 1');
    await text('/new');
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(localList).not.toHaveBeenCalled();
    expect(ctx.agent.run).not.toHaveBeenCalled();
  });

  it('drops late replies on host switches and checks the identity of the latest DM task before stopping',async()=>{
    const {ctx,text,click,first,second,list} = await setupRemote();
    await text('项目 '+first.hostId);
    let release!:()=>void;
    const started = new Promise<void>(resolve=>{
      list.mockImplementationOnce(async()=>{
        resolve();
        await new Promise<void>(done=>{release=done;});
        return [];
      });
    });
    const delayed = click('project','work '+routeToken(first.cwd));
    await started;
    await text('项目 '+second.hostId);
    release();
    await delayed;
    expect(ctx.workspaces.selectedHost(ctx.scope)).toBe(second.hostId);
    expect(ctx.workspaces.cwdFor(ctx.scope)).toBeUndefined();
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    await text('/use 1');
    ctx.taskStore=new JsonTaskStore(join(await mkdtemp(join(tmpdir(),'remote-task-')),'tasks.json'));
    const create=(cwd:string,createdBy=owner)=>ctx.taskStore!.create({
      chatId:ctx.scope,scope:ctx.scope,cwd,createdBy,sourceMessageId:'in',title:'test',
    });
    const foreign = create(first.cwd);
    const other = create(second.cwd,'ou_other');
    const stale = create(second.cwd);
    await new Promise(resolve=>setTimeout(resolve,3));
    const current = create(second.cwd);
    const stop = vi.spyOn(ctx.activeRuns,'interrupt').mockReturnValue(true);
    await click('remote','action '+routeToken(second.cwd)+' stop');
    await click('stop');
    await click('task','stop '+foreign.taskId);
    await click('task','stop '+other.taskId);
    await click('task','stop '+stale.taskId);
    expect(stop).not.toHaveBeenCalled();
    await click('task','stop '+current.taskId);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith(ctx.scope);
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
  function inProjectGroup(ctx: CommandContext, threadId = 'menu-topic') {
    ctx.msg.chatType = 'group';
    ctx.msg.chatId = 'oc_private';
    ctx.msg.threadId = threadId;
    ctx.chatMode = 'group';
    ctx.scope = ctx.msg.chatId + ':' + threadId;
  }

  it('posts local history, pagination, details and new topics as top-level cards, leaving the workbench intact', async () => {
    const {ctx, text, click, send, updateCard, bindings} = await setup();
    await click('project', 'open 1');
    inProjectGroup(ctx);
    ctx.agent.listSessions = async () => [...history, ...Array.from({length: 6}, (_, i) => ({
      ...history[0]!, threadId: 'extra-' + i, name: 'extra ' + i, updatedAt: 0,
    }))];
    send.mockClear();
    updateCard.mockClear();
    await text('工作台');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('新建话题');
    await text('会话');
    const groupMenu=JSON.stringify(send.mock.calls.at(-1));
    expect(groupMenu).toContain('alpha session');
    expect(groupMenu).toContain('下一页');
    expect(groupMenu.indexOf('下一页')).toBeLessThan(groupMenu.indexOf('alpha session'));
    await click('sessions', 'page 1');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('第 2/2 页');
    await click('sessions', 'page 0');
    await click('session', 'detail t1');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('继续此会话');
    await click('new');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('新会话');
    await click('session', 'open t1');
    expect(bindings.findTopic('oc_private', 'topic')).toMatchObject({
      codexThreadId: 't1', rootMessageId: 'sent', createdBy: owner,
    });
    expect(send.mock.calls).toHaveLength(7);
    for (const call of send.mock.calls)
      expect(call).toEqual(['oc_private', {card: expect.any(Object)}]);
    expect(updateCard).not.toHaveBeenCalled();
    await click('session', 'open t1');
    expect(send).toHaveBeenCalledWith('oc_private', expect.objectContaining({markdown: expect.stringContaining('已定位')}),
      {replyTo:'sent', replyInThread:true});
    expect(bindings.topicsForProject(alpha.projectKey)).toHaveLength(1);
  });

  it('opens one verified remote group, filters by route and reuses a thread ID from another host safely', async () => {
    const {ctx,text,click,first,second,bindings,send,updateCard,create,list,read,localList,view} = await setupRemote();
    const token = routeToken(first.cwd);
    await text('项目 ' + first.hostId);
    await click('project', 'open ' + token);
    await click('project', 'open ' + token);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0].data).toMatchObject({
      name: expect.stringContaining(first.hostId!), owner_id:owner, external:false, chat_type:'private',
      group_message_type:'thread', user_id_list:[owner],
    });
    expect(bindings.findProjectByChat('oc_private')).toMatchObject(first);
    expect(JSON.stringify(updateCard.mock.calls)).toContain('openChatId=oc_private');
    await text('项目 本地');
    await bindings.bindTopic({chatId:'chat-local',topicId:'local-topic',projectKey:alpha.projectKey,
      codexThreadId:'t1',createdBy:owner,updatedAt:1});
    inProjectGroup(ctx);
    send.mockClear();
    updateCard.mockClear();
    await click('sessions');
    const menu = JSON.stringify(send.mock.calls.at(-1));
    expect(menu).toContain('server session ' + first.hostId);
    expect(menu).not.toContain('server session ' + second.hostId);
    expect(menu).not.toContain('archived session');
    expect(menu).not.toContain('切换主机');
    expect(menu).toContain(token + ' session.open t1');
    expect(list).toHaveBeenCalledWith(first.cwd);
    await click('remote', 'action ' + routeToken(second.cwd) + ' session.open t1');
    await click('session', 'open t1');
    expect(bindings.topicsForProject(first.projectKey)).toHaveLength(0);
    await click('remote', 'action ' + token + ' session.detail t1');
    expect(read).toHaveBeenCalledWith('t1');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain(token + ' session.open t1');
    await click('remote', 'action ' + token + ' session.open t1');
    expect(bindings.findTopic('oc_private','topic')).toMatchObject({
      codexThreadId:'t1',projectKey:first.projectKey,createdBy:owner,rootMessageId:'sent',
    });
    const topic = JSON.stringify(send.mock.calls.at(-1));
    expect(topic).toContain('会话保存在服务器端');
    expect(topic).not.toContain('本机 Codex');
    expect(topic).toContain(token + ' sync.auto');
    inProjectGroup(ctx, 'topic');
    await click('remote', 'action ' + token + ' status');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('server session ' + first.hostId);
    await click('remote', 'action ' + token + ' sync');
    expect(send.mock.calls.at(-1)?.[2]).toMatchObject({replyInThread:true});
    await click('new');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('新会话');
    await text('新建话题');
    expect(send.mock.calls.at(-1)).toEqual(['oc_private', {card: expect.any(Object)}]);
    expect(updateCard).not.toHaveBeenCalled();
    expect(ctx.workspaces.remoteEnabled(ctx.scope,first.cwd)).toBe(false);
    expect(ctx.workspaces.remoteEnabled('chat-dm',first.cwd)).toBe(false);
    expect(localList).not.toHaveBeenCalled();
    expect(view).not.toHaveBeenCalled();
  });

  it('blocks unapproved, stale, unbound and foreign remote group requests without contacting the local agent', async () => {
    const {ctx,text,click,first,bindings,list,send,localList,create} = await setupRemote();
    const token = routeToken(first.cwd);
    await text('项目 ' + first.hostId);
    vi.mocked(agentForRoute).mockReturnValueOnce(ctx.agent);
    await click('project','open ' + token);
    expect(create).not.toHaveBeenCalled();
    await click('project','open ' + token);
    inProjectGroup(ctx);
    send.mockClear();
    ctx.msg.senderId = 'ou_other';
    await click('sessions');
    ctx.msg.senderId = owner;
    ctx.msg.chatId = 'forged-chat';
    await click('sessions');
    expect(send).not.toHaveBeenCalled();
    inProjectGroup(ctx);
    vi.mocked(refreshRemoteProjects).mockReturnValueOnce(false);
    await click('sessions');
    expect(bindings.topicsForProject(first.projectKey)).toHaveLength(0);
    expect(list).not.toHaveBeenCalled();
    expect(localList).not.toHaveBeenCalled();
  });

  it('shows only a title preview for offline group sessions, never executable cached entries', async () => {
    const {ctx,text,click,first,send,list,localList,bindings} = await setupRemote();
    await text('项目 ' + first.hostId);
    await click('project','open ' + routeToken(first.cwd));
    inProjectGroup(ctx);
    list.mockRejectedValue(new Error('SSH failure with private details'));
    vi.mocked(syncTitles).mockResolvedValueOnce({status:'offline',titles:{
      items:['last session'],asOf:new Date().toISOString(),more:false,
    }});
    await text('会话');
    const card = JSON.stringify(send.mock.calls.at(-1));
    expect(card).toContain('last session');
    expect(card).toContain('仅供预览');
    expect(card).not.toContain('private details');
    expect(card).not.toContain('session.open');
    await text('/new');
    await text('/resume 1');
    expect(bindings.topicsForProject(first.projectKey)).toHaveLength(0);
    expect(localList).not.toHaveBeenCalled();
  });

  it('only stops the current group task from its verified topic', async () => {
    const {ctx,text,click,first,send} = await setupRemote();
    await text('项目 ' + first.hostId);
    await click('project', 'open ' + routeToken(first.cwd));
    inProjectGroup(ctx);
    ctx.taskStore = new JsonTaskStore(join(await mkdtemp(join(tmpdir(),'group-task-')), 'tasks.json'));
    const task = ctx.taskStore.create({chatId:'oc_private',scope:'oc_private:job',cwd:first.cwd,
      createdBy:owner,sourceMessageId:'in',title:'example',topicId:'job',projectKey:first.projectKey});
    const stop = vi.spyOn(ctx.activeRuns, 'interrupt').mockReturnValue(true);
    await text('任务');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('example');
    expect(JSON.stringify(send.mock.calls.at(-1))).not.toContain('task.stop');
    await click('task','stop '+task.taskId);
    expect(stop).not.toHaveBeenCalled();
    inProjectGroup(ctx, 'job');
    await click('task','stop '+task.taskId);
    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith('oc_private:job');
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
