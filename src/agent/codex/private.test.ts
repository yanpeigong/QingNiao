import { describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from './adapter';
import { CodexAppServerClient } from './app-server';
import type { AgentEvent } from '../types';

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
  if (method === 'thread/list') {
    return p.cursor ? {data:[second],nextCursor:null} : {data:[legacy,wrong,remote,archived], nextCursor:'c'};
  }
  if (method === 'thread/read') return {thread:legacy};
  if (method === 'thread/resume') return loaded();
  if (method === 'thread/fork') return loaded({...legacy,id:'forked'});
  if (method === 'thread/start') return loaded({...legacy,source:'appServer',id:'new'});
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
    expect(send).toHaveBeenCalledTimes(2);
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
    (client as unknown as {handleLine:(s:string)=>void}).handleLine(JSON.stringify({
      method:'item/commandExecution/requestApproval', id:3, params:{
        threadId:'new', command:'test', availableDecisions:['accept','acceptForSession','decline','cancel'],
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
