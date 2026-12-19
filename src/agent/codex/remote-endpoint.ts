import { spawn } from 'node:child_process';
import { readPrivateFile } from '../../private-files';
import { liveAccess } from '../../project/access';
import { localAccount } from '../../project/remote-sync';
import { remoteInfo, routeToken, refreshRemoteProjects } from '../../project/routes';

export class RemoteAccessError extends Error {
  override name = 'RemoteAccessError';
}

type Entry = { host:string; root:string };
const approved=readPrivateFile<Entry[]>('remote-projects.json') ?? [];

// Use the built-in desktop profile for SSH. The old table below remains
// available to Codex when loading a rollout that names bridge_private.
export const REMOTE_PROFILE = ':workspace';

// Only constant code and a base64-encoded directory cross the SSH command
// boundary. The task, thread, approvals and user input travel over JSONL.
const bootstrap = `
import base64,json,os,pathlib,sys
home=pathlib.Path.home()
cwd=base64.b64decode(sys.argv[1]).decode()
root=pathlib.Path(cwd)
if not root.is_absolute() or not root.is_dir() or root.resolve()!=root or root in [home,pathlib.Path("/")]:
    sys.exit(72)
binary=next((p for p in (home/'.local/bin/codex',pathlib.Path('/usr/local/bin/codex'),home/'.codex/bin/codex') if p.is_file() and os.access(str(p),os.X_OK)),None)
if not binary or binary.resolve().parent==root or root in binary.resolve().parents:
    sys.exit(73)
os.chdir(cwd)
if os.getcwd()!=cwd: sys.exit(72)
flags=[
  'default_permissions="${REMOTE_PROFILE}"',
  'permissions.bridge_private.filesystem={":minimal"="read",'+json.dumps(str(binary.resolve()))+'="read",":workspace_roots"="write"}',
  'permissions.bridge_private.network.enabled=false',
  'approval_policy="on-request"', 'approvals_reviewer="user"',
  'features.hooks=false','features.apps=false','features.plugins=false','features.multi_agent=false',
  'mcp_servers={}', 'web_search="disabled"', 'shell_environment_policy.inherit="core"'
]
for k in ['CODEX_CI','CODEX_SHELL','CODEX_THREAD_ID','CODEX_INTERNAL_ORIGINATOR_OVERRIDE']:
    os.environ.pop(k,None)
os.execv(str(binary),[str(binary),'app-server','--listen','stdio://']+[y for flag in flags for y in ('-c',flag)])
`;

export function remoteCommand(root:string) {
  const source=Buffer.from(bootstrap).toString('base64');
  const path=Buffer.from(root).toString('base64');
  return 'for py in /usr/bin/python3 "$HOME/miniconda3/bin/python3" /opt/conda/bin/python3 python3; do '+
    'if command -v "$py" >/dev/null 2>&1; then exec "$py" -I -B -c '+
    "'import base64;exec(base64.b64decode(\""+source+"\"))' "+path+'; fi; done; exit 127';
}

export class RemoteEndpoint {
  readonly host:string;
  readonly root:string;
  readonly token:string;
  constructor(readonly route:string) {
    const access = liveAccess();
    if (access) {
      try {
        const project = access.require(route);
        if (project.host === 'local' || route !== 'ssh://' + project.host + project.root) throw new Error();
        this.host = project.host;
        this.root = project.root;
        this.token = access.token(route);
        return;
      } catch {
        throw new RemoteAccessError('该远程项目未授权或登记已变化，请从「项目」重新选择。');
      }
    }
    if(!refreshRemoteProjects()) throw new RemoteAccessError('无法读取 Mac 上的项目登记表，请重新发送「项目」。');
    const info=remoteInfo(route);
    if(!info || !approved.some(p=>p.host===info.host && p.root===info.root))
      throw new RemoteAccessError('该目录未获远程执行授权，仅可查看。');
    this.host=info.host;
    this.root=info.root;
    this.token=routeToken(route);
  }

  verify() {
    const access = liveAccess();
    if (access) {
      try {
        const project = access.require(this.route, this.token);
        if (project.host === this.host && project.root === this.root) return;
      } catch { /* Stale tokens and unreadable registries are both unsafe. */ }
      throw new RemoteAccessError('远程项目登记已变化，请重新选择服务器及项目。');
    }
    if(!refreshRemoteProjects() || !remoteInfo(this.route) || routeToken(this.route)!==this.token)
      throw new RemoteAccessError('远程项目登记已变化，请重新选择服务器及项目。');
  }

  verifyAccount(data:unknown) {
    const acct=data as {account?:{type?:string}; userId?:string; workspaceRouting?:{chatgptAccountId?:string}};
    const account=acct?.workspaceRouting?.chatgptAccountId;
    if(acct?.account?.type!=='chatgpt'||!acct.userId||!account ||
       localAccount()!==acct.userId+'|'+account)
      throw new RemoteAccessError('未能确认远端与 Mac 上的 Codex 使用同一账号和工作区，已停止操作。');
  }

  spawn() {
    this.verify();
    return spawn('/usr/bin/ssh',[
      '-T','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oUpdateHostKeys=no',
      '-oConnectTimeout=6','-oConnectionAttempts=1','-oServerAliveInterval=10',
      '-oServerAliveCountMax=2','-oClearAllForwardings=yes','-oForwardAgent=no',
      '-oForwardX11=no','-oPermitLocalCommand=no','-oControlMaster=no','-oControlPath=none',
      '--',this.host,remoteCommand(this.root),
    ],{stdio:['pipe','pipe','pipe']});
  }
}
