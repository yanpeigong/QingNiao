import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { hostForRoute, routeToken } from '../project/routes';
import type { SessionSummary } from '../project/types';
import type { PanelData } from './project-panel';

export type ChatPanelData = PanelData & {
  sessions?: SessionSummary[];
  page?: number;
  historyOnly?: boolean;
  loading?: boolean;
  unavailable?: boolean;
  selectedId?: string;
};

const pageSize = 5;
const plain = (content: string) => ({ tag: 'plain_text', content });
const hostTitle = (host: string) => host === 'local' ? '本地 Mac' : host;
const caption = (content: string) => ({
  tag: 'div', text: { ...plain(content), text_size: 'notation' },
});

// A session title can be the first line of a pasted command or a file path.
// Don't use its path, conversation ID or raw markdown as the button label.
function displayText(value: string, hidden: (string | undefined)[] = [], limit = 38) {
  let text = value;
  for (const token of hidden) {
    if (token) text = text.replaceAll(token, ' ');
  }
  text = text.replace(/<[^<>]*>|[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(?:ssh|file|https?):\/\/\S+|(?:[a-z]:[\\/]|~\/|\.\.?\/|(?<![\w.-])\/)\S+/gi, ' ')
    .replace(/\b(?:ou_|oc_|om_|omt_|cli_)[\w-]+|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const chars = Array.from(text.slice(0, 2 * (limit + 1)));
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
}

function row(...buttons: object[]) {
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
    columns: buttons.map(button => ({
      tag: 'column', width: 'weighted', weight: 1, elements: [button],
    })),
  };
}

// Never shorten a directory or interpret it as Markdown on an access prompt.
// The callback carries only a route token, never a path supplied by the card.
function grantLocation(cwd: string, host: string): string | undefined {
  const prefix = host === 'local' ? '' : 'ssh://' + host;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(host) || !cwd.startsWith(prefix + '/')) return;
  const path = cwd.slice(prefix.length);
  if (path.length > 1000 || path.endsWith('/') || posix.normalize(path) !== path ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\s$/u.test(path)) return;
  return '主机　' + hostTitle(host) + '\n目录　' + path;
}

export function chatPanel(data: ChatPanelData) {
  const rev = randomBytes(5).toString('hex');
  const { hosts, projects, sessions = [] } = data;
  const host = hosts.includes(data.host) ? data.host : 'local';
  const entries = projects.filter(p => hostForRoute(p.cwd) === host);
  const focus = entries.find(p => routeToken(p.cwd) === data.token);
  const value = (arg: string | number) => rev + ':' + arg;
  const controls = (action: string, arg: string | number) => [{
    type: 'callback', value: { cmd: 'panel.' + action, arg: value(arg), revision: rev },
  }];
  const button = (text: string, action: string, arg: string | number, type = 'default') => ({
    tag: 'button', text: plain(text), type, width: 'fill', behaviors: controls(action, arg),
  });
  const select = (kind: 'host' | 'project', placeholder: string, options: [string, string][], initial?: string) => ({
    tag: 'select_static', name: 'panel_' + kind, width: 'fill', placeholder: plain(placeholder),
    options: options.map(([key, text]) => ({ text: plain(text), value: value(key) })),
    ...(initial ? { initial_option: value(initial) } : {}), behaviors: controls(kind, ''),
  });
  const hostItems = hosts.map<[string, string]>(h => {
    const count = projects.filter(p => hostForRoute(p.cwd) === h).length;
    return [h, `${hostTitle(h)}（${count} 个项目）`];
  });
  const projectItems = entries.map<[string, string]>((p, index) => {
    const name = displayText(p.name, [p.projectKey, p.cwd]) || `项目 ${index + 1}`;
    return [routeToken(p.cwd), p.pending ? name + ' · 待授权' : name];
  });
  const elements: object[] = [
    { tag: 'markdown', content: '**选择主机**' },
    select('host', '本地 Mac 或服务器', hostItems, host),
    { tag: 'markdown', content: '**选择项目**' },
    entries.length ? select('project', `从 ${entries.length} 个项目中选择`, projectItems, focus && data.token)
      : caption('此主机暂无项目。'),
  ];
  const note = data.note && displayText(data.note, [focus?.cwd], 100);
  if (note) elements.push(caption(note));

  let title = 'Codex 项目面板';
  let grantable = false;
  if (focus) {
    const token = routeToken(focus.cwd);
    title = hostTitle(host) + ' · ' + projectItems[entries.indexOf(focus)]![1];
    const readOnly = data.historyOnly || (host !== 'local' && !data.fresh);
    const retry = button('刷新', 'retry', token);
    // Never display a stale session while a new selection is resolving.
    if (focus.pending) {
      const location = grantLocation(focus.cwd, host);
      if (data.fresh && location) {
        grantable = true;
        elements.push({ tag: 'div', text: plain(location) },
          caption('授权后，青鸟可在此项目查看会话、继续聊天和执行任务。命令审批保持不变。'),
          button('授权此项目', 'grant', token, 'primary_filled'));
      } else {
        elements.push(caption('暂时无法核对完整目录，请检查 Mac 上的项目登记后刷新。'), retry);
      }
    } else if (data.loading || data.unavailable || sessions.some(session => session.cwd !== focus.cwd)) {
      elements.push(caption(data.loading ? '正在加载会话…' : '暂时无法读取会话。'), retry);
    } else {
      const pages = Math.max(1, Math.ceil(sessions.length / pageSize));
      const page = Number.isSafeInteger(data.page) ? Math.max(0, Math.min(data.page!, pages - 1)) : 0;
      const start = page * pageSize;
      elements.push(readOnly ? retry : row(button('新会话', 'create', token, 'primary_filled'), retry));
      const count = sessions.length ? `${sessions.length} 个会话` : '暂无会话';
      const position = pages > 1 ? ` · 第 ${page + 1}/${pages} 页` : '';
      elements.push(caption((readOnly ? '只读 · ' : '') + count + position));
      // Keep the original order and array index. No session identifier or
      // project path travels back through the callback.
      for (const [offset, session] of sessions.slice(start, start + pageSize).entries()) {
        const index = start + offset;
        const hidden = [session.cwd, session.threadId, session.sessionId, session.parentThreadId, session.forkedFromId];
        const text = displayText(session.name ?? '', hidden) ||
          displayText(session.preview ?? '', hidden) || `未命名会话 ${index + 1}`;
        elements.push(button(text, 'chat', index, session.threadId === data.selectedId ? 'primary' : 'default'));
      }
      const navigation: object[] = [];
      if (page > 0) navigation.push(button('上一页', 'page', page - 1));
      if (page + 1 < pages) navigation.push(button('下一页', 'page', page + 1));
      if (navigation.length) elements.push(row(...navigation));
    }
  }
  return { rev, grantable, card: {
    schema: '2.0',
    config: {
      update_multi: true, width_mode: 'default', enable_forward: false,
      summary: { content: 'Codex 项目面板' },
    },
    header: { template: 'blue', title: plain(title) },
    body: { direction: 'vertical', vertical_spacing: 'small', elements },
  } };
}
