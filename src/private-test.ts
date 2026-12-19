import { realpathSync, statSync } from 'node:fs';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import type { AppConfig, AppPreferences } from './config/schema';
import { isAbsolute, normalize, parse } from 'node:path';
import { readPrivateFile } from './private-files';
import { liveAccess } from './project/access';

// Legacy installation seeds. New projects never modify the original config.
function localProjects(): Record<string, string> {
  const manifest = readPrivateFile<Record<string, unknown>>('project-roots.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return {};
  const entries = Object.entries(manifest);
  if (entries.some(([root, label]) =>
    !isAbsolute(root) || normalize(root) !== root || parse(root).root === root ||
    /[\0\r\n]/.test(root) || typeof label !== 'string' || !label.trim())) return {};
  return manifest as Record<string, string>;
}

export const PROJECT_LABELS: Record<string,string> = Object.freeze(localProjects());
export const PROJECT_ROOTS = Object.keys(PROJECT_LABELS);
Object.freeze(PROJECT_ROOTS);
export const localBinary = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export function personalPreferences(owner: string): AppPreferences {
  if (!/^ou_[a-zA-Z0-9_-]+$/.test(owner)) throw new Error('未取得扫码人身份，停止配置。');
  return { agentBackend:'codex', codexAppServerBinary:localBinary,
    enableFeishuAssistantProject:false, enforceProjectRootSandbox:true,
    projectRoots:[...PROJECT_ROOTS], maxConcurrentRuns:1,
    access:{admins:[owner], allowedUsers:[owner]} };
}
export function isPersonal(cfg: AppConfig) {
  return cfg.preferences?.codexAppServerBinary === localBinary ||
    cfg.preferences?.projectRoots?.some(p=>PROJECT_ROOTS.includes(p)) === true;
}
export function requireOwner(cfg: AppConfig) {
  const p = cfg.preferences;
  const a = p?.access;
  const owner = a?.admins?.[0];
  if (!owner || !/^ou_[a-zA-Z0-9_-]+$/.test(owner) || a?.admins?.length !== 1 ||
      a.allowedUsers?.length !== 1 || a.allowedUsers[0] !== owner ||
      p?.agentBackend !== 'codex' || p.enableFeishuAssistantProject !== false ||
      p.codexAppServerBinary !== localBinary || !Array.isArray(p.projectRoots) ||
      p.projectRoots?.length !== PROJECT_ROOTS.length || p.projectRoots.some((root,i)=>root!==PROJECT_ROOTS[i]) ||
      p.enforceProjectRootSandbox !== true) throw new Error('私人版配置不完整，拒绝启动。');
  return owner;
}
export function requireTestRoot(cwd?: string) {
  const access = liveAccess();
  if (!cwd || (access ? access.require(cwd).host !== 'local' : !PROJECT_ROOTS.includes(cwd)) ||
      realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory())
    throw new Error('目录不在已授权的本机项目内或目录已变更');
  return cwd;
}
export class PrivateInbox {
  private dm?: string;
  constructor(private owner: string) {}
  message(sender: string, type: string, chat: string) {
    if (!this.owner || !chat || sender !== this.owner || type !== 'p2p' || (this.dm && this.dm !== chat)) return false;
    this.dm = chat;
    return true;
  }
  card(operator?: string, chat?: string) { return !!this.dm && operator === this.owner && chat === this.dm; }
}
export async function assertPrivateGroup(channel:LarkChannel, chatId:string, owner:string) {
  if(!chatId || !owner) throw new Error('未识别私人群');
  const response = await channel.rawClient.im.v1.chat.get({path:{chat_id:chatId},params:{user_id_type:'open_id'}});
  const g = response.data;
  // chat.get supplies the only user's open_id when that user owns the group.
  // The client is the bot member of this internal, private, app-created group.
  if (response.code!==0 || !g || g.chat_type!=='private' || g.chat_mode!=='group' ||
      g.external!==false || String(g.user_count)!=='1' || String(g.bot_count)!=='1' ||
      g.owner_id!==owner || g.add_member_permission!=='only_owner' || g.share_card_permission!=='not_allowed' ||
      (g.group_message_type && g.group_message_type!=='thread')) {
    throw new Error('无法确认群中只有你和机器人，已阻止操作。请在私聊中使用 /use。');
  }
}
export function serverOptionsFor(cwd:string):string[] {
  requireTestRoot(cwd);
  return [
    'default_permissions="bridge_private"',
    'permissions.bridge_private.filesystem={":minimal"="read",'+JSON.stringify(localBinary)+'="read",":workspace_roots"="write"}',
    'permissions.bridge_private.network.enabled=false',
    'approval_policy="on-request"', 'approvals_reviewer="user"',
    'features.apps=false', 'features.plugins=false', 'features.multi_agent=false',
    'mcp_servers.node_repl.enabled=false','web_search="disabled"','shell_environment_policy.inherit="core"',
  ].flatMap(val => ['-c', val]);
}
