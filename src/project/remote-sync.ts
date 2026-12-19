import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeAtomicFile } from '../config/atomic-file';
import { privatePath, readPrivateFile } from '../private-files';
import { remoteInfo, routeToken } from './routes';
import { liveAccess } from './access';

export type Titles = { asOf:string; items:string[]; more:boolean };
export type RemoteResult = { status:'live'|'offline'|'unavailable'; titles?:Titles };
export type FetchTitles = (host:string, root:string) => Promise<{items:string[]; more:boolean}>;
const limit = 500;
const pending = new Map<string,Promise<RemoteResult>>();

export function localAccount() {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db=new DatabaseSync(join(homedir(),'.codex','state_5.sqlite'), {readOnly:true,timeout:300});
  try {
    // Do not guess which account owns a machine shared by multiple Codex users.
    const pairs=db.prepare(`SELECT DISTINCT creator_user_id AS u,creator_account_id AS a
      FROM threads WHERE archived=0 AND source IN ('cli','vscode','appServer')
      AND creator_user_id IS NOT NULL AND creator_account_id IS NOT NULL LIMIT 2`).all();
    const first=pairs[0];
    if(pairs.length!==1 || !first?.u || !first.a ||
       typeof first.u!=='string' || typeof first.a!=='string') return;
    return first.u+'|'+first.a;
  } finally { db.close(); }
}

// Fixed shell command. No input from Feishu, project directories or SSH
// settings is interpolated in the command. Disable interactive/forwarding modes.
const python='for py in /usr/bin/python3 /root/miniconda3/bin/python3 /opt/conda/bin/python3 "$HOME/miniconda3/bin/python3" python3; do if command -v "$py" >/dev/null 2>&1; then exec "$py" -I -B -; fi; done; exit 127';
const sshOptions=['-T','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oUpdateHostKeys=no',
  '-oConnectTimeout=5','-oConnectionAttempts=1','-oClearAllForwardings=yes','-oForwardAgent=no',
  '-oForwardX11=no','-oPermitLocalCommand=no','-oControlMaster=no','-oControlPath=none'];
// No rollout files, prompts, messages, credentials or thread IDs are read.
// Keep the database's WAL view intact. immutable=1 would miss recent commits.
export const titleQuery = `
import os, pathlib, json, sqlite3, hashlib, base64
q=json.loads(base64.b64decode(payload))
home=pathlib.Path(os.environ.get("CODEX_HOME") or pathlib.Path.home()/".codex")
path=(home/"state_5.sqlite").resolve()
db=sqlite3.connect(path.as_uri()+"?mode=ro",uri=True,timeout=1)
db.execute("PRAGMA query_only=ON")
db.execute("PRAGMA trusted_schema=OFF")
def permitted(u,a):
    if not u or not a: return False
    return hashlib.sha256((q["nonce"]+u+"|"+a).encode()).hexdigest()==q["account"]
db.create_function("allowed_account",2,permitted)
rows=db.execute("""SELECT substr(name,1,64) FROM threads
 WHERE cwd=? AND archived=0 AND source IN ('cli','vscode','appServer')
 AND attached_thread_parent_id IS NULL AND allowed_account(creator_user_id,creator_account_id)
 ORDER BY updated_at DESC, id DESC LIMIT ?""",(q["root"],q["max"]+1)).fetchall()
db.close()
print("bridge-titles="+json.dumps([name or "" for (name,) in rows],ensure_ascii=False))
`;

export function queryInput(root:string,account:string):string {
  const nonce=randomBytes(16).toString('hex');
  const check=createHash('sha256').update(nonce+account).digest('hex');
  const payload=Buffer.from(JSON.stringify({root,account:check,nonce,max:limit})).toString('base64');
  return 'payload="'+payload+'"\n'+titleQuery;
}

export class Offline extends Error {}
export const fetchRemoteTitles:FetchTitles=async (host,root)=>{
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(host)) throw new Error('unknown host');
  const account=localAccount();
  if(!account) throw new Error('local account unavailable');
  const input=queryInput(root,account);
  const output=await new Promise<string>((resolve,reject)=>{
    const proc=execFile('/usr/bin/ssh',[...sshOptions,'--',host,python],{
      timeout:9500,killSignal:'SIGKILL',maxBuffer:512*1024,encoding:'utf8',
    },(err,out,stderr)=>{
      if(!err) return resolve(out);
      // Do not surface SSH output or treat changed host keys as an offline host.
      const network=err.killed || (err.code===255 && /connection refused|timed out|connection reset|connection closed|could not resolve|no route to host|network is unreachable/i.test(stderr));
      reject(network ? new Offline() : new Error('remote index unavailable'));
    });
    proc.stdin?.on('error',()=>{}); // SSH may close stdin before reading on connection failure.
    proc.stdin?.end(input);
  });
  const lines=output.split(/\r?\n/).filter(s=>s.startsWith('bridge-titles='));
  if(lines.length!==1) throw new Error('missing response');
  const rows:unknown=JSON.parse(lines[0]!.slice('bridge-titles='.length));
  if(!Array.isArray(rows) || rows.length>limit+1 || rows.some(s=>typeof s!=='string'||s.length>128))
    throw new Error('bad response');
  return {items:rows.slice(0,limit),more:rows.length>limit};
};

function lastGood(file:string):Titles|undefined {
  let cache:Titles|undefined;
  try { cache=readPrivateFile<Titles>(file); } catch { return; }
  if(cache && typeof cache.asOf==='string' && Number.isFinite(Date.parse(cache.asOf))
    && Array.isArray(cache.items) && cache.items.length<=limit &&
    cache.items.every(s=>typeof s==='string'&&s.length<=128)) return cache;
}

export function syncTitles(cwd:string,fetch:FetchTitles=fetchRemoteTitles):Promise<RemoteResult> {
  const info=remoteInfo(cwd);
  if(!info) return Promise.resolve({status:'unavailable'});
  const token=routeToken(cwd);
  const authorized = () => {
    try {
      liveAccess()?.require(cwd,token);
      return !!remoteInfo(cwd) && routeToken(cwd) === token;
    } catch { return false; }
  };
  if(!authorized()) return Promise.resolve({status:'unavailable'});
  const existing=pending.get(token);
  if(existing) return existing;
  const file='remote-cache-'+token+'.json';
  const request=(async ():Promise<RemoteResult>=>{
    try {
      const result=await fetch(info.host,info.root);
      if(!authorized()) return {status:'unavailable'};
      const titles={...result,asOf:new Date().toISOString()};
      await writeAtomicFile(privatePath(file),JSON.stringify(titles)).catch(()=>undefined);
      return {status:'live',titles};
    } catch(error) {
      return error instanceof Offline && authorized() ? {status:'offline',titles:lastGood(file)} : {status:'unavailable'};
    }
  })().finally(()=>pending.delete(token));
  pending.set(token,request);
  return request;
}
