import { requireTestRoot } from '../../private-test';
import type { AgentAdapter, AgentRun, AgentRunOptions } from '../types';
import { CodexAdapter } from './adapter';
import { RemoteAccessError, RemoteEndpoint } from './remote-endpoint';

// Local handlers never see a virtual SSH directory. Each remote operation
// owns its own JSONL channel, so an approval ID cannot cross projects or runs.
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
  return {
    id:'codex',
    displayName:'Codex · '+endpoint.host,
    async isAvailable() {
      try { await this.listSessions!(cwd); return true; } catch {return false;}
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
        clientUserMessageId:opts.clientUserMessageId,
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
