import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../bot/active-runs';
import type { AgentEvent, AgentRunOptions } from '../types';
import { CodexAdapter } from './adapter';
import { ActiveWriterError, type CodexAppServerClient } from './app-server';
import { desktopMessages, desktopNotice } from './desktop-queue';

vi.mock('../../private-test', () => ({
  PROJECT_ROOTS: ['/test'],
  requireTestRoot: (root: string) => {
    if (root !== '/test') throw Error();
    return root;
  },
}));
vi.mock('node:timers/promises', () => ({
  setTimeout: async (delay: number) => { vi.setSystemTime(Date.now() + delay); },
}));

const cwd = '/test', threadId = 'thread-local', prompt = '继续';
type Rpc = (method: string, params: Record<string, unknown>) => Promise<unknown>;
function setup() {
  const adapter = new CodexAdapter({privateTest:true});
  const client = (adapter as unknown as {client:CodexAppServerClient}).client;
  vi.spyOn(client,'ensureStarted').mockResolvedValue();
  const thread = {id:threadId, source:'vscode', cwd, name:'样例', status:{type:'notLoaded'}, parentThreadId:null as string | null};
  const state = {
    valid:true, error:new ActiveWriterError(threadId) as Error, busy:false, pending:false,
    addFail:false, removed:true, old:false, result:'completed', reads:0, id:'', wait:false,
  };
  const server: Rpc = async (method, params) => {
    if (method === 'thread/list') return {data:[thread]};
    if (method === 'thread/read') return {thread};
    if (method === 'model/list') return {data:[]};
    if (method === 'thread/resume') throw state.error;
    if (method === 'thread/queue/list') return {data: state.pending
      ? [{id:'pending',clientUserMessageId:state.id || 'other'}] : []};
    if (method === 'thread/queue/add') {
      state.id = String(params.clientUserMessageId);
      if (state.addFail) throw Error('private details');
      state.pending = state.wait;
      return {queuedSubmission:{id:'pending',clientUserMessageId:state.id}};
    }
    if (method === 'thread/queue/delete') return {deleted:state.removed};
    if (method === 'thread/turns/list') {
      const question = {type:'userMessage',clientId:state.id,content:[{type:'text',text:prompt}]};
      const previous = {id:'old',status:'completed',items:[
        {...question,clientId:'old-message'}, {type:'agentMessage',text:'wrong answer'},
      ]};
      if (!state.id || state.old) return {data:[state.busy ? {id:'busy',status:'interrupted',completedAt:null} : previous]};
      const active = state.reads++ === 0;
      const turn = {id:'matched',status:active ? 'interrupted' : state.result,completedAt: active ? null : 42,
        items:params.itemsView === 'full' ? [
          question, {type:'reasoning',text:'hidden'},
          {type:'agentMessage',phase:'commentary',text:'not final'},
          {type:'agentMessage',hidden:true,text:'private'},
          {type:'agentMessage',moderation:{moderated:true},text:'private'},
          {type:'agentMessage',phase:'final_answer',text:'final'},
        ] : []};
      return {data:[previous,turn]};
    }
    throw Error('unexpected '+method);
  };
  const send = vi.spyOn(client as unknown as {rpc:Rpc}, 'rpc').mockImplementation(server);
  const calls = (method:string) => send.mock.calls.filter(([m])=>m===method).map(([,args])=>args);
  const start = (opts:Partial<AgentRunOptions>={}) => adapter.run({
    cwd, sessionId:threadId, prompt, clientUserMessageId:'original', desktopContinuation:{current:()=>state.valid}, ...opts,
  });
  const runToCard = async () => {
    const run = start();
    const events = run.events[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({type:'system',sessionId:threadId,cwd});
    const event = (await events.next()).value;
    expect(event).toMatchObject({type:'ui_request', request:{method:'approval',approvalScope:'desktop',
      message:expect.stringContaining(prompt),decisions:['accept','decline']}});
    expect(calls('thread/queue/add')).toHaveLength(0);
    return {run, id:event.request.id as string};
  };
  return {state, start, calls, runToCard, client, thread};
}

async function collect(run: {events:AsyncIterable<AgentEvent>}) {
  const result: AgentEvent[] = [];
  for await (const e of run.events) result.push(e);
  return result;
}

describe('one-message desktop handoff', () => {
  beforeEach(()=>{vi.useFakeTimers();});
  afterEach(()=>{vi.useRealTimers();});

  it('asks once, tracks an unfinished rollout, ignores identical prompts and only returns the matching visible answer',async()=>{
    const {runToCard,calls,state,client} = setup();
    for (const method of ['thread/queue/add','thread/queue/delete','thread/queue/start'])
      await expect(client.request(method,{threadId})).rejects.toThrow('不开放');
    const {run,id} = await runToCard();
    expect(run.respondToUi!('old',{decision:'accept'})).toBe(false);
    expect(run.respondToUi!(id,{decision:'acceptForSession'})).toBe(false);
    expect(run.respondToUi!(id,{confirmed:true})).toBe(false);
    expect(run.respondToUi!(id,{decision:'accept'})).toBe(true);
    expect(run.respondToUi!(id,{decision:'accept'})).toBe(false);
    const events = run.events[Symbol.asyncIterator]();
    expect((await events.next()).value).toMatchObject({type:'ui_status',status:{key:'Mac 接续'}});
    const live = new ActiveRuns();
    live.register('dm',run);
    expect(live.desktopRunning('dm')).toBe(true);
    expect(live.interrupt('dm')).toBe(false);
    expect(await live.submitPrompt('dm','steer','extra')).toBe(false);
    const rest = await collect(run);
    expect(rest).toContainEqual({type:'ui_status',status:{key:'Mac 轮次',text:'matched'}});
    expect(rest.filter(e=>e.type==='text')).toEqual([{type:'text',delta:'final'}]);
    expect(rest.at(-1)).toEqual({type:'done',sessionId:threadId});
    expect(state.id).not.toBe('original');
    expect(calls('thread/queue/add')).toEqual([{threadId,clientUserMessageId:state.id,input:[{type:'text',text:prompt,text_elements:[]}]}]);
    for (const method of ['thread/start','thread/fork','turn/start','turn/interrupt','thread/queue/start'])
      expect(calls(method)).toEqual([]);
  });

  it.each(['decline','stop','timeout','revoked','changed','busy'] as const)('does not submit on %s',async reason=>{
    const {runToCard,calls,state,thread} = setup();
    const {run,id} = await runToCard();
    if (reason==='stop') await run.stop();
    else if (reason==='timeout') vi.advanceTimersByTime(120001);
    else {
      if (reason==='revoked') state.valid = false;
      if (reason==='changed') thread.parentThreadId = 'child';
      if (reason==='busy') state.busy = true;
      run.respondToUi!(id,{decision:reason==='decline'?'decline':'accept'});
    }
    const events = await collect(run);
    if (reason==='timeout') expect(events).toContainEqual({type:'ui_cancel',targetId:id});
    if (reason!=='stop') expect(events.at(-1)?.type).toBe('error');
    expect(run.respondToUi!(id,{decision:'accept'})).toBe(false);
    expect(calls('thread/queue/add')).toHaveLength(0);
  });

  it('requires a typed, exact conflict, direct eligible session and plain input', async()=>{
    const {start,calls,state,thread} = setup();
    for (const options of [{desktopContinuation:undefined},{model:'override'},{imagePaths:['x']},
      {additionalContext:{}},{prompt:'a'.repeat(3000)}]) {
      expect((await collect(start(options))).at(-1)?.type).toBe('error');
    }
    for (const error of [Error('thread thread-local already has an active writer'),new ActiveWriterError('other')]) {
      state.error=error;
      expect(await collect(start())).toEqual([{type:'error',message:error.message}]);
    }
    state.error = new ActiveWriterError(threadId);
    thread.parentThreadId='other';
    expect((await collect(start())).at(-1)?.type).toBe('error');
    expect(calls('thread/queue/add')).toHaveLength(0);
  });

  it.each(['pending','busy'] as const)('refuses an already %s desktop before prompting',async key=>{
    const {start,state,calls}=setup();
    state[key]=true;
    expect((await collect(start())).at(-1)).toEqual({type:'error',message:desktopMessages.busy});
    expect(calls('thread/queue/add')).toHaveLength(0);
  });

  it.each(['withdraw','race','lost','stale','failed','interrupted'] as const)('never resends on %s', async mode=>{
    const {state,runToCard,calls}=setup();
    const {run,id}=await runToCard();
    state.wait=mode==='withdraw'||mode==='race';
    state.removed=mode!=='race';
    state.addFail=mode==='lost';
    state.old=mode==='stale';
    if (mode==='failed'||mode==='interrupted') state.result=mode;
    run.respondToUi!(id,{decision:'accept'});
    const events=await collect(run);
    expect(calls('thread/queue/add')).toHaveLength(1);
    expect(calls('thread/queue/delete')).toEqual(state.wait?[{threadId,queuedSubmissionId:'pending'}]:[]);
    if (mode==='race') expect(events.at(-1)).toEqual({type:'done',sessionId:threadId});
    else {
      expect(events.at(-1)).toEqual({type:'error',message:mode==='withdraw'?desktopMessages.withdrawn
        : mode==='lost'||mode==='stale'?desktopMessages.unknown:desktopMessages[mode]});
      expect(events.some(e=>e.type==='text')).toBe(false);
    }
    expect(desktopNotice('private details')).toBeUndefined();
  });
});
