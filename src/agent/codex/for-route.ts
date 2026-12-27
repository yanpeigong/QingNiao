import { requireTestRoot } from '../../private-test';
import type { AgentAdapter, AgentRun, AgentRunOptions } from '../types';
import { CodexAdapter } from './adapter';
import { RemoteAccessError, RemoteEndpoint } from './remote-endpoint';

// Local handlers never see a virtual SSH directory. Each remote execution
// owns its own JSONL channel, so approvals cannot cross projects or runs.
export function agentForRoute(local:AgentAdapter, cwd:string):AgentAdapter {
  if (!cwd.startsWith('ssh://')) {
    requireTestRoot(cwd);
    return local;
  }
  const endpoint=new RemoteEndpoint(cwd);
  const create=()=>new CodexAdapter({privateTest:true,remote:endpoint});
  const check=(path:string|undefined)=>{
    if(path!==cwd) throw new RemoteAccessError('项目不匹配，已阻止跨主机操作。');
    endpoint.verify();
  };
  async function using<T>(fn:(agent:CodexAdapter)=>Promise<T>) {
    const agent=create();
    try {return await fn(agent);} finally {await agent.close();}
  }
  // Only history polls share this read-only transport. Never share it with
  // task execution or retain message text in a connection cache.
  type Reader = {agent: CodexAdapter; active: number; timer?: NodeJS.Timeout};
  let reader: Reader | undefined;
  async function release(target = reader) {
    if (!target || target !== reader) return;
    reader = undefined;
    clearTimeout(target.timer);
    await target.agent.close();
  }
  return {
    id:'codex',
    displayName:'Codex · '+endpoint.host,
    async isAvailable() {
      try { await this.listSessions!(cwd); return true; } catch {return false;}
    },
    async listModels(path) {
      check(path);
      const models = await using(agent => agent.listModels(endpoint.root));
      check(path);
      return models;
    },
    async listSessions(path) {
      check(path);
      return using(async agent=>{
        const sessions=await agent.listSessions(endpoint.root);
        check(path);
        return sessions.filter(s=>s.cwd===endpoint.root && s.status!=='archived')
          .map(s=>({...s,cwd,preview:''}));
      });
    },
    async listHistorySessions(path) {
      check(path);
      return using(async agent=>{
        const sessions=await agent.listRemoteHistorySessions(endpoint.root);
        check(path);
        return sessions.filter(s=>s.cwd===endpoint.root && s.status!=='archived' && !s.parentThreadId)
          .map(s=>({...s,cwd}));
      });
    },
    async readHistory(path, id, cursor, archived = false) {
      try {
        check(path);
        if (archived || !id) throw new RemoteAccessError('请选择当前项目下的非归档会话。');
      } catch (err) {
        await release();
        throw err;
      }
      const current: Reader = reader ??= {agent:create(), active:0};
      clearTimeout(current.timer);
      current.active++;
      try {
        const page = await current.agent.readHistory(endpoint.root, id, cursor);
        if (reader !== current || page.cwd !== endpoint.root || page.threadId !== id || page.status === 'archived')
          throw new RemoteAccessError('历史浏览已结束，或该会话不在当前项目。');
        check(path);
        return {...page,cwd};
      } catch (err) {
        await release(current);
        throw err;
      } finally {
        current.active--;
        if (reader === current && !current.active) {
          current.timer = setTimeout(() => { void release(current); },25_000).unref();
        }
      }
    },
    closeHistory: () => release(),
    async readSession(id) {
      check(cwd);
      return using(async agent=>{
        const session=await agent.readSession(id);
        if(session.cwd!==endpoint.root || session.threadId!==id || session.status==='archived')
          throw new RemoteAccessError('远程会话不在当前项目中。');
        check(cwd);
        return {...session,cwd};
      });
    },
    run(opts:AgentRunOptions):AgentRun {
      check(opts.cwd);
      if(opts.imagePaths?.length || opts.hostTools?.length || opts.hostUriSchemes?.length ||
         opts.additionalContext || opts.permissionMode)
        throw new RemoteAccessError('远程模式仅支持文字任务。');
      const agent=create();
      const job=agent.run({
        cwd:endpoint.root, sessionId:opts.sessionId, title:opts.title, prompt:opts.prompt,
        clientUserMessageId:opts.clientUserMessageId, model:opts.model, effort:opts.effort, onTurnDiff:opts.onTurnDiff,
      });
      return {
        ...job,
        events:(async function*(){
          try {
            for await(const event of job.events){
              if(event.type==='system') {
                if(event.cwd!==endpoint.root || (opts.sessionId && event.sessionId!==opts.sessionId)){
                  await job.stop();
                  throw new RemoteAccessError('远端会话目录或标识不符。');
                }
                yield {...event,cwd};
              } else yield event;
            }
          } finally { await agent.close(); }
        })(),
        submitPrompt:async(kind,text,images,context)=>{
          if(kind!=='steer'||images?.length||context) return false;
          check(cwd);
          return await job.submitPrompt?.(kind,text,[]) ?? false;
        },
      };
    },
  };
}
