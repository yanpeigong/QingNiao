import type { AgentUiRequest } from '../types';
import type { JsonRpcServerRequest } from './app-server';

type Approval = Extract<AgentUiRequest, { method: 'approval' }>;
type OneTimeDecision = 'accept' | 'decline' | 'cancel';
const once: OneTimeDecision[] = ['accept', 'decline', 'cancel'];
const hasText = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// The approval card uses plain text. Preserve whitespace and quote controls so
// values from a command or its justification cannot impersonate another field.
export function quoted(value: unknown): string {
  return JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f<>]/gu, ch =>
    ch.split('').map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

export function privateApproval(
  { method, params: p = {} }: JsonRpcServerRequest,
  cwd: string | undefined,
  changes: unknown,
): Pick<Approval, 'title' | 'message' | 'decisions' | 'approvalScope'> | undefined {
  // A missing list means server defaults. A present list is authoritative,
  // including the case where none of its choices are safe to offer in chat.
  const offered = p.availableDecisions ?? once;
  if (!Array.isArray(offered)) return;
  const decisions = once.filter(d => offered.includes(d));
  if (!decisions.length) return;
  const fields: string[] = [];
  const field = (label: string, value: unknown) => {
    if (value != null) fields.push(label + '  ' + quoted(value));
  };
  let title: string;
  if (p.grantRoot != null) return; // A directory grant for the rest of the session.
  if (method === 'item/commandExecution/requestApproval') {
    const kind = p.kind === undefined ? 'command' : p.kind;
    if (kind !== 'command' && kind !== 'humanCommand' && kind !== 'writeStdin') return;
    const network = p.networkApprovalContext;
    if (network != null && (!record(network) || !hasText(network.host) || !hasText(network.protocol))) return;
    if (!hasText(p.command) && !(kind === 'command' && network && p.command == null)) return;
    title = kind === 'humanCommand' ? 'Codex · 人工确认命令'
      : kind === 'writeStdin' ? 'Codex · 终端输入'
      : network ? 'Codex · 网络访问' : 'Codex · 运行命令';
    field(kind === 'writeStdin' ? '终端输入' : '命令', p.command);
    field('网络目标', network);
    field('额外权限', p.additionalPermissions);
  } else if (method === 'item/permissions/requestApproval') {
    if (!record(p.permissions) || !Object.values(p.permissions).some(record) ||
        Object.keys(p.permissions).some(key => key !== 'fileSystem' && key !== 'network')) return;
    title = 'Codex · 本轮权限';
    field('仅本轮有效的权限', p.permissions);
  } else if (method === 'item/fileChange/requestApproval') {
    // requestApproval itself only carries an itemId, not the patch.
    if (!Array.isArray(changes) || !changes.length ||
        !changes.every(c => record(c) && hasText(c.path) && c.kind && typeof c.diff === 'string')) return;
    title = 'Codex · 文件修改';
    field('文件改动', changes);
  } else return;
  field('项目目录', cwd);
  if (p.cwd !== cwd) field('工作目录', p.cwd);
  field('执行环境', p.environmentId);
  field('原因', p.reason);
  const message = fields.join('\n\n');
  if (message.length > 2600) return; // Never truncate the action being authorized.
  return { title, message, decisions, ...(method === 'item/permissions/requestApproval' && { approvalScope: 'turn' }) };
}

export function deniedRequest(method: string): object | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': return { decision: 'cancel' };
    case 'item/permissions/requestApproval': return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput': return { answers: {} };
    case 'item/tool/call': return { success: false, contentItems: [] };
    case 'mcpServer/elicitation/request': return { action: 'cancel' };
    case 'applyPatchApproval':
    case 'execCommandApproval': return { decision: 'abort' };
  }
}
