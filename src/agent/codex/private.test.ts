import { describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from './adapter';
import { CodexAppServerClient } from './app-server';
import type { AgentEvent } from '../types';
import { attachDesktopThread, desktopProject } from '../../project/desktop-membership';

vi.mock('../../project/desktop-membership', () => ({
  desktopProject: vi.fn((cwd: string) => ({cwd, hostId:'local', projectKind:'local', projectId:'mac', nativeId:'native'})),
  attachDesktopThread: vi.fn(),
}));

vi.mock('../../private-test', () => ({
  PROJECT_ROOTS: ['/alpha', '/beta'],
  serverOptionsFor: () => [],
  requireTestRoot: (cwd?: string) => {
    if (cwd !== '/alpha' && cwd !== '/beta') throw new Error('unavailable');
    return cwd;
  },
}));

type P = Record<string, unknown>;
type Rpc = (method: string, params: P) => Promise<unknown>;
const root = '/alpha';
const legacy = {id:'existing', source:'vscode', cwd:root, environments:null, status:{type:'notLoaded'}};
const second = {...legacy, id:'next'};
const wrong = {...legacy, id:'wrong', cwd:'/private'};
const remote = {...legacy, id:'remote', environments:[{environmentId:'remote:ssh', cwd:root}]};
const archived = {...legacy, id:'archived', path:'/home/archived_sessions/x.jsonl'};
const loaded = (thread = legacy) => ({
  thread, cwd:root, runtimeWorkspaceRoots:[root], approvalPolicy:'on-request',
  approvalsReviewer:'user', activePermissionProfile:{id:'bridge_private'},
  sandbox:{type:'workspaceWrite',writableRoots:[],networkAccess:false},
});
const goodServer: Rpc = async (method, p) => {
  if (method === 'project/read') return {project:{id:'native',roots:[{path:root}]}};
  if (method === 'thread/list') {
    return p.cursor ? {data:[second],nextCursor:null} : {data:[legacy,wrong,remote,archived], nextCursor:'c'};
  }
  if (method === 'thread/read') return {thread:legacy};
  if (method === 'thread/resume') return loaded();
  if (method === 'thread/fork') return loaded({...legacy,id:'forked',forkedFromId:'existing'} as typeof legacy);
  if (method === 'thread/metadata/update') return {thread:{id:'forked',cwd:root,projectId:p.projectId}};
  if (method === 'thread/start') return loaded({...legacy,source:'appServer',id:'new',projectId:p.projectId} as typeof legacy);
  if (method === 'turn/start') return {turn:{id:'turn'}};
  if (method === 'model/list') return {data:[]};
  return {};
};

function fixture(rpc: Rpc = goodServer) {
  const adapter = new CodexAdapter({privateTest:true});
  const client = (adapter as unknown as {client: CodexAppServerClient}).client;
  vi.spyOn(client, 'ensureStarted').mockResolvedValue();
  const send = vi.spyOn(client as unknown as {rpc:Rpc},'rpc').mockImplementation(rpc);
  return {client,adapter,send};
}

describe('private model selection', () => {
  const model = {
    model: 'test-mini', displayName: 'Test Mini', isDefault: true,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'high', 'high', 'bad effort'].map(reasoningEffort => ({
      reasoningEffort, description: 'private metadata',
    })),
  };

  it('checks project access and limits results to visible, supported choices across pages', async () => {
    const { adapter, send } = fixture(async (method, p) => {
      if (method !== 'model/list') throw Error('Unexpected execution');
      if (p.cursor) return { data: [model, {
        model: 'test-other', displayName: 'unsafe\u202ename', defaultReasoningEffort: 'high',
      }] };
      return {
        data: [null, {}, { model: 'bad\nname' }, { model: 'test-hidden', hidden: true }, model],
        nextCursor: 'next',
      };
    });
    await expect(adapter.listModels('/outside')).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    await expect(adapter.listModels(root)).resolves.toEqual([
      { model: 'test-mini', displayName: 'Test Mini', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' },
      { model: 'test-other', displayName: 'test-other', isDefault: false, efforts: [] },
    ]);
    expect(send.mock.calls).toEqual([
      ['model/list', { limit: 100, includeHidden: false }],
      ['model/list', { limit: 100, includeHidden: false, cursor: 'next' }],
    ]);
    send.mockImplementation(async () => ({ data: [model], nextCursor: 'repeated' }));
    await expect(adapter.listModels(root)).rejects.toThrow('分页');
  });

  it.each(['existing', undefined])('sets model and effort only on the protected initial turn for %s', async sessionId => {
    const { adapter, send } = fixture(async (method, p) =>
      method === 'model/list' ? { data: [model] } : goodServer(method, p));
    const run = adapter.run({ cwd: root, sessionId, prompt: 'test', model: 'test-mini', effort: 'high' });
    const events = run.events[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({ type: 'system', model: 'test-mini' });
    await new Promise(resolve => setImmediate(resolve));
    expect(send).toHaveBeenCalledWith('turn/start', expect.objectContaining({
      threadId: sessionId ?? 'new', cwd: root, permissions: 'bridge_private', approvalPolicy: 'on-request',
      approvalsReviewer: 'user', model: 'test-mini', effort: 'high',
    }));
    expect(await run.submitPrompt!('steer', 'next')).toBe(true);
    const steer = send.mock.calls.find(([method]) => method === 'turn/steer')![1];
    expect(steer).not.toHaveProperty('model');
    expect(steer).not.toHaveProperty('effort');
    await run.stop();
  });

  it('does not forward malformed model overrides or allow them to replace sandbox settings', async () => {
    const { client, send } = fixture();
    const threadId = 'existing';
    await client.request('thread/resume', { threadId, cwd: root });
    for (const option of [
      { model: 'x\ny' }, { model: { config: true } }, { effort: 'high' },
      { model: 'test-mini', effort: { permissions: 'unrestricted' } },
    ]) await expect(client.request('turn/start', { threadId, ...option })).rejects.toThrow();
    expect(send).not.toHaveBeenCalledWith('turn/start', expect.anything());
  });
});

describe('private local sessions',()=>{
  it('restricts list RPCs to pinned local roots, no archive or other accounts, and includes pages',async()=>{
    const {adapter,send}=fixture();
    const recent=await adapter.listRecentSessions();
    expect(send).toHaveBeenCalledWith('thread/list',expect.objectContaining({
      archived:false,currentAccountOnly:true,cwd:[root,'/beta'],useStateDbOnly:true,
    }));
    expect(recent.map(t=>t.threadId)).toEqual(['existing','next']);
    const project=await adapter.listSessions(root);
    expect(send).toHaveBeenLastCalledWith('thread/list',expect.objectContaining({cwd:root,cursor:'c'}));
    expect(project.map(t=>t.threadId)).toEqual(['existing','next']);
    await expect(adapter.listSessions('/private')).rejects.toThrow();
    await expect(adapter.archiveSession('existing')).rejects.toThrow();
    await expect(adapter.unarchiveSession('archived')).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(4);
  });
  it('does not read an unlisted, archived, remote or mismatched session',async()=>{
    const {adapter,send}=fixture();
    for(const id of ['wrong','remote','archived','unknown']) await expect(adapter.readSession(id)).rejects.toThrow();
    expect(send.mock.calls.every(([method])=>method==='thread/list')).toBe(true);
    await expect(adapter.forkSession('existing','/beta')).rejects.toThrow();
    expect(send).not.toHaveBeenCalledWith('thread/fork',expect.anything());
  });
  it('cross-checks thread/read before accessing turns or resuming',async()=>{
    const {adapter,client,send}=fixture(async(method,p)=>method==='thread/read' ?
      {thread:{...legacy,cwd:'/beta'}} : goodServer(method,p));
    await expect(adapter.readSession('existing')).rejects.toThrow();
    await expect(client.request('thread/resume',{threadId:'existing',cwd:root})).rejects.toThrow();
    expect(send).not.toHaveBeenCalledWith('thread/read',expect.objectContaining({includeTurns:true}));
    expect(send).not.toHaveBeenCalledWith('thread/resume',expect.anything());
  });
  it('forces a checked root, permissions and user approvals on resume and turn',async()=>{
    const {client,send}=fixture();
    const threadId='existing';
    await expect(client.request('turn/start',{threadId,cwd:root})).rejects.toThrow();
    await client.request('thread/resume',{threadId,cwd:root,config:{},history:[],path:'/private'});
    expect(send).toHaveBeenLastCalledWith('thread/resume',{
      threadId,cwd:root,excludeTurns:true,runtimeWorkspaceRoots:[root],permissions:'bridge_private',
      approvalPolicy:'on-request',approvalsReviewer:'user',
    });
    await expect(client.request('turn/start',{threadId,cwd:'/beta'})).rejects.toThrow();
    await client.request('turn/start',{threadId,approvalPolicy:'never',runtimeWorkspaceRoots:['/'],input:[]});
    expect(send).toHaveBeenLastCalledWith('turn/start',expect.objectContaining({
      threadId,cwd:root,runtimeWorkspaceRoots:[root],permissions:'bridge_private',approvalPolicy:'on-request',approvalsReviewer:'user',
    }));
  });
  it('refuses to start turns when the server did not apply the permission profile',async()=>{
    const {client}=fixture(async(method,p)=>method==='thread/start' ?
      {...loaded(),activePermissionProfile:null} : goodServer(method,p));
    await expect(client.request('thread/start',{cwd:root})).rejects.toThrow();
    await expect(client.request('turn/start',{threadId:'existing',cwd:root})).rejects.toThrow();
  });
  it('supports new sessions without persisted rollouts, including the first turn',async()=>{
    const {adapter,client,send}=fixture();
    const {threadId}=await adapter.createSession(root);
    await client.request('thread/resume',{threadId,cwd:root});
    await client.request('turn/start',{threadId,cwd:root,input:[]});
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledWith('thread/start',expect.objectContaining({projectId:'native'}));
    expect(attachDesktopThread).toHaveBeenCalledWith(expect.objectContaining({projectId:'mac'}),'new');
  });
  it('ignores caller-supplied projects and leaves existing sessions and temporary probes alone',async()=>{
    vi.clearAllMocks();
    const {client,send}=fixture();
    await client.request('thread/resume',{threadId:'existing',cwd:root,projectId:'spoofed'});
    await client.request('thread/start',{cwd:root,ephemeral:true,projectId:'spoofed'});
    expect(desktopProject).not.toHaveBeenCalled();
    expect(attachDesktopThread).not.toHaveBeenCalled();
    await client.request('thread/start',{cwd:root,projectId:'spoofed'});
    expect(send).toHaveBeenLastCalledWith('thread/start',expect.objectContaining({projectId:'native'}));
    expect(JSON.stringify(send.mock.calls)).not.toContain('spoofed');
    expect(attachDesktopThread).toHaveBeenCalledTimes(1);
  });
  it.each(['wrongRoot','wrongProject','sameFork'])('never binds or runs after %s',async scenario=>{
    vi.clearAllMocks();
    const {client,send}=fixture(async(method,p)=>{
      if (method==='project/read' && scenario==='wrongRoot') return {project:{id:'native',roots:[{path:'/beta'}]}};
      if (method==='thread/start') return loaded({...legacy,id:'new'});
      if (method==='thread/fork') return loaded();
      return goodServer(method,p);
    });
    await expect(client.request(scenario==='sameFork'?'thread/fork':'thread/start',{threadId:'existing',cwd:root})).rejects.toThrow();
    await expect(client.request('turn/start',{cwd:root,threadId:'new'})).rejects.toThrow();
    expect(send).not.toHaveBeenCalledWith('thread/metadata/update',expect.anything());
    expect(attachDesktopThread).not.toHaveBeenCalled();
  });
  it('keeps a missing historical session intact instead of silently creating a replacement',async()=>{
    const {adapter,send}=fixture(async(method,p)=>{
      if(method==='thread/resume') throw new Error('no rollout found');
      return goodServer(method,p);
    });
    const events: AgentEvent[]=[];
    for await (const event of adapter.run({sessionId:'existing',cwd:root,prompt:'test'}).events) events.push(event);
    expect(events).toEqual([expect.objectContaining({type:'error'})]);
    expect(send).not.toHaveBeenCalledWith('thread/start',expect.anything());
  });
  it('counts paginated turns and returns only recent activity in chronological order',async()=>{
    const {adapter}=fixture(async(method,p)=>{
      if (method==='thread/read') return {thread:{...legacy,historyMode:'paginated'}};
      if (method==='thread/turns/list') return p.cursor ? {data:[{items:[]}]} : {
        data:['new','old'].map(text=>({items:[{type:'agentMessage',text}]})),nextCursor:'c',
      };
      return goodServer(method,p);
    });
    const detail=await adapter.readSession('existing');
    expect(detail.turnCount).toBe(3);
    expect(detail.recentActivity.map(a=>a.text)).toEqual(['old','new']);
  });
  it('binds approvals to a fresh card ID and rejects persistent grants',async()=>{
    const {adapter, client}=fixture();
    const respond=vi.spyOn(client,'respond').mockImplementation(()=>{});
    const run=adapter.run({cwd:root, prompt:'test'});
    const iterator=run.events[Symbol.asyncIterator]();
    await iterator.next();
    await new Promise(resolve => setImmediate(resolve));
    (client as unknown as {handleLine:(s:string)=>void}).handleLine(JSON.stringify({
      method:'item/commandExecution/requestApproval', id:3, params:{
        threadId:'new', turnId:'turn', cwd:root, command:'test', availableDecisions:['accept','acceptForSession','decline','cancel'],
      },
    }));
    const event=(await iterator.next()).value;
    expect(event).toMatchObject({type:'ui_request',request:{method:'approval',decisions:['accept','decline','cancel']}});
    expect(run.respondToUi?.('3',{decision:'accept'})).toBe(false);
    expect(run.respondToUi?.(event.request.id,{decision:'acceptForSession'})).toBe(false);
    expect(run.respondToUi?.(event.request.id,{decision:'accept'})).toBe(true);
    expect(run.respondToUi?.(event.request.id,{decision:'accept'})).toBe(false);
    expect(respond).toHaveBeenCalledWith(3,{decision:'accept'});
    await run.stop();
  });
  it('allows checked forks, compaction and inline review',async()=>{
    const {adapter,send}=fixture();
    expect((await adapter.forkSession('existing',root)).threadId).toBe('forked');
    await adapter.compactSession('existing');
    expect(send).toHaveBeenLastCalledWith('thread/compact/start',{threadId:'existing'});
    await adapter.reviewSession('existing');
    expect(send).toHaveBeenLastCalledWith('review/start',expect.objectContaining({threadId:'existing',delivery:'inline'}));
  });
});

describe('read-only project archives',()=>{
  const archivedServer: Rpc = async (method, p) => {
    if (method === 'thread/list' && p.archived) {
      if (p.cursor) return {data:[{...archived,id:'old2'}],nextCursor:null};
      return {
        data:[archived, legacy, {...archived,id:'different',cwd:'/beta'}, {...archived,...remote}],
        nextCursor:'next',
      };
    }
    if (method === 'thread/read') return {thread:{...archived,historyMode:'paginated'}};
    if (method === 'thread/turns/list') return {data:[{items:[{type:'agentMessage',text:'done'}]}]};
    return goodServer(method,p);
  };

  it('checks the pinned project, account, archive flag, paging and returned metadata',async()=>{
    const {adapter,send}=fixture(archivedServer);
    const rows=await adapter.listArchivedSessions(root);
    expect(rows.map(t=>[t.threadId,t.status])).toEqual([['archived','archived'],['old2','archived']]);
    expect(send).toHaveBeenLastCalledWith('thread/list',expect.objectContaining({
      currentAccountOnly:true,cwd:root,archived:true,cursor:'next',
    }));
    expect(await adapter.readArchivedSession(root,'archived')).toMatchObject({
      threadId:'archived',cwd:root,status:'archived',turnCount:1,recentActivity:[{kind:'助手',text:'done'}],
    });
    expect(send).toHaveBeenCalledWith('thread/list',expect.objectContaining({
      currentAccountOnly:true,cwd:root,archived:true,includedThreadIds:['archived'],
    }));
    expect(send.mock.calls.map(([method])=>method)).toEqual([
      'thread/list','thread/list','thread/list','thread/read','thread/turns/list',
    ]);
  });
  it('cannot use archive access to load arbitrary threads or write to archived sessions',async()=>{
    const {client,adapter,send}=fixture(archivedServer);
    await expect(adapter.listArchivedSessions('/outside')).rejects.toThrow();
    await expect(adapter.readArchivedSession('/beta','archived')).rejects.toThrow();
    await expect(adapter.readArchivedSession(root,'existing')).rejects.toThrow();
    await expect(adapter.readArchivedSession(root,'remote')).rejects.toThrow();
    await expect(adapter.readArchivedSession(root,'different')).rejects.toThrow();
    expect(send.mock.calls.every(([method])=>method==='thread/list')).toBe(true);
    await adapter.readArchivedSession(root,'archived');
    send.mockClear();
    for (const method of ['thread/resume','thread/fork','thread/compact/start','review/start','thread/name/set',
      'turn/start','thread/archive','thread/unarchive']) {
      await expect(client.request(method,{cwd:root,threadId:'archived',archived:true})).rejects.toThrow();
    }
    expect(send.mock.calls.every(([method,p])=>method==='thread/list' && p.archived===false)).toBe(true);
  });
  it('drops stale handles for a thread archived by another client',async()=>{
    const {client,adapter}=fixture(async(method,p)=>method==='thread/list' && p.archived
      ? {data:[{...archived,id:'new'}]} : goodServer(method,p));
    const {threadId}=await adapter.createSession(root);
    await adapter.listArchivedSessions(root);
    await expect(client.request('turn/start',{threadId,cwd:root})).rejects.toThrow();
    await expect(client.request('thread/resume',{threadId,cwd:root})).rejects.toThrow();
  });
  it('rejects a thread restored between the archive lookup and its read',async()=>{
    const {adapter,send}=fixture(async(method,p)=>method==='thread/read' ?
      {thread:{...legacy,id:'archived'}} : archivedServer(method,p));
    await expect(adapter.readArchivedSession(root,'archived')).rejects.toThrow();
    expect(send).not.toHaveBeenCalledWith('thread/turns/list',expect.anything());
    expect(send).not.toHaveBeenCalledWith('thread/read',expect.objectContaining({includeTurns:true}));
  });
});

describe('read-only visible conversation history', () => {
  const turn = (n: number) => ({
    id: 'turn-' + n, itemsView: 'full', status: 'completed',
    items: [
      {type:'userMessage',content:[{type:'text',text:'question '+n}]},
      {type:'agentMessage',text:'answer '+n},
    ],
  });
  it('pages through full items, includes visible commentary and preserves long Unicode and fenced code', async () => {
    const answer = '💡'.repeat(4000) + '\n\n~~~ts\nconst x = "<tag>";\n~~~\n';
    const newest = {...turn(10),status:'inProgress',items:[
      {type:'userMessage',content:[
        {type:'text',text:'<environment_context>\nprivate\n</environment_context>\n\nquestion'},
        {type:'image',url:'data:image/png;base64,private'}, {type:'localImage',path:'/private'},
      ]},
      {type:'systemMessage', text:'private'}, {type:'developerMessage',text:'private'},
      {type:'hookPrompt',fragments:['private']}, {type:'commandExecution',command:'private',aggregatedOutput:'private'},
      {type:'agentMessage',text:'working',phase:'commentary'}, {type:'reasoning',text:'private'},
      {type:'agentMessage',phase:'analysis',text:'private'},
      {type:'agentMessage',text:'private',moderation:{display:{mode:'hide'}}},
      {type:'agentMessage',text:'private',moderation:{display:{mode:'block'}}},
      {type:'agentMessage',text:answer,phase:'final_answer'},
    ]};
    const {adapter,send} = fixture(async(method,p)=>{
      if (method==='thread/read') return {thread:{...legacy,updatedAt:71,historyMode:'paginated'}};
      if (method==='thread/turns/list') return p.cursor ? {data:[turn(0)], nextCursor:null} :
        {data:[newest,...Array.from({length:9},(_,i)=>turn(9-i))], nextCursor:'opaque-next'};
      return goodServer(method,p);
    });
    const first = await adapter.readHistory(root,'existing');
    expect(first).toMatchObject({cwd:root,threadId:'existing',status:'active',updatedAt:71000,nextCursor:'opaque-next'});
    expect(first.turns.map(t=>t.id)).toEqual(Array.from({length:10},(_,i)=>'turn-'+(i+1)));
    expect(first.turns.at(-1)?.messages).toEqual([
      {role:'user',text:'question\n[图片]\n[图片]'},
      {role:'assistant',text:'working'},
      {role:'assistant',text:answer},
    ]);
    expect(JSON.stringify(first)).not.toContain('private');
    const older = await adapter.readHistory(root,'existing',first.nextCursor);
    expect(older.turns.map(t=>t.id)).toEqual(['turn-0']);
    expect(older.nextCursor).toBeUndefined();
    expect(send).toHaveBeenCalledWith('thread/turns/list',{
      threadId:'existing',limit:10,deferImages:true,sortDirection:'desc',itemsView:'full',cursor:'opaque-next',
    });
    for(const [method,p] of send.mock.calls) {
      expect(['thread/list','thread/read','thread/turns/list']).toContain(method);
      if (method==='thread/list') expect(p).toMatchObject({cwd:root,currentAccountOnly:true,includedThreadIds:['existing']});
      if (method==='thread/read') expect(p.includeTurns).toBe(false);
    }
  });

  it('fills pages across internal turns, skipping metadata and bridge-generated quote and attachment suffixes', async () => {
    const user = (text:string) => ({type:'userMessage',content:[{type:'text',text}]});
    const items=[
      user('# AGENTS.md instructions for /private\n\n<INSTRUCTIONS>\nsecret\n</INSTRUCTIONS>'),
      user('keep\n\n附件（本地路径）：\n- /private/file — 文件\n\n<quoted_message id="om_123" type="interactive">\nprivate\n</quoted_message>'),
      user('~~~\n<environment_context>example</environment_context>\n~~~'),
      {type:'agentMessage',text:'answer'},
    ];
    const {adapter,send} = fixture(async(method,p)=>{
      if (method==='thread/read') return {thread:{...legacy,historyMode:'paginated'}};
      if (method==='thread/turns/list') return p.cursor ? {data:[turn(1)]} :
        {data:[{id:'t2',items},{id:'no-visible',items:[{type:'reasoning',text:'private'}]}],nextCursor:'next'};
      return goodServer(method,p);
    });
    const page = await adapter.readHistory(root,'existing');
    expect(page.turns.map(t=>t.id)).toEqual(['turn-1','t2']);
    expect(page.turns[1]?.messages.map(m=>m.text)).toEqual(['keep','~~~\n<environment_context>example</environment_context>\n~~~','answer']);
    expect(send).toHaveBeenCalledWith('thread/turns/list',expect.objectContaining({cursor:'next',limit:9}));
  });

  it('anchors older legacy pages when the newest tail changes and rejects obsolete anchors', async () => {
    const turns = Array.from({length:25},(_,i)=>turn(i));
    const {adapter}=fixture(async(method,p)=>method==='thread/read'
      ? {thread:{...legacy,turns:p.includeTurns?turns:[]}} : goodServer(method,p));
    const latest=await adapter.readHistory(root,'existing');
    expect(latest.turns[0]?.id).toBe('turn-15');
    turns.push(turn(25));
    const middle=await adapter.readHistory(root,'existing',latest.nextCursor);
    expect(middle.turns[0]?.id).toBe('turn-5');
    const oldest=await adapter.readHistory(root,'existing',middle.nextCursor);
    expect(oldest.turns.map(t=>t.id)).toEqual(['turn-0','turn-1','turn-2','turn-3','turn-4']);
    expect(oldest.nextCursor).toBeUndefined();
    turns.splice(2,1);
    await expect(adapter.readHistory(root,'existing',middle.nextCursor)).rejects.toThrow();
  });

  it('requires the same pinned directory and archive selection before and after every page', async()=>{
    let revoked=false;
    const {adapter,send}=fixture(async(method,p)=>{
      if(method==='thread/list'&&p.archived) return {data:revoked ? [] : [archived]};
      if(method==='thread/read') return {thread:{...archived,historyMode:'paginated'}};
      if(method==='thread/turns/list') {revoked=p.cursor==='old';return {data:Array.from({length:10},(_,i)=>turn(20-i)),nextCursor:p.cursor?null:'old'};}
      return goodServer(method,p);
    });
    await expect(adapter.readHistory('/private','archived',undefined,true)).rejects.toThrow();
    await expect(adapter.readHistory('/beta','archived',undefined,true)).rejects.toThrow();
    await expect(adapter.readHistory(root,'archived')).rejects.toThrow();
    expect(send).not.toHaveBeenCalledWith('thread/read',expect.anything());
    const page=await adapter.readHistory(root,'archived',undefined,true);
    expect(page.status).toBe('archived');
    await expect(adapter.readHistory(root,'archived',page.nextCursor,true)).rejects.toThrow();
    expect(send).not.toHaveBeenCalledWith('thread/resume',expect.anything());
  });

  it('does not silently present incomplete turns, repeat cursors, or resume inaccessible sessions', async()=>{
    const {adapter,send}=fixture(async(method,p)=>{
      if(method==='thread/read') return {thread:{...legacy,historyMode:'paginated'}};
      if(method==='thread/turns/list') return p.cursor
        ? {data:[{id:'missing',items:[{type:'agentMessage',text:'preview'}],itemsView:'summary'}]}
        : {data:[{id:'hidden',items:[]}],nextCursor:'next'};
      return goodServer(method,p);
    });
    await expect(adapter.readHistory(root,'existing')).rejects.toThrow('完整');
    send.mockImplementation(async(method,p)=>{
      if(method==='thread/read') return {thread:{...legacy,historyMode:'paginated'}};
      if(method==='thread/turns/list') return {data:[{id:'hidden',items:[]}],nextCursor:'next'};
      return goodServer(method,p);
    });
    await expect(adapter.readHistory(root,'existing')).rejects.toThrow('分页');
    expect(send).not.toHaveBeenCalledWith('thread/resume',expect.anything());
  });
});
