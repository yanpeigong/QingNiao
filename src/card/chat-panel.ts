import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { hostForRoute, routeToken } from '../project/routes';
import type { SessionSummary } from '../project/types';
import type { PanelData } from './project-panel';

export type ChatPanelData = PanelData & {
  sessions?: SessionSummary[];
  filter?: string;
  page?: number;
  historyOnly?: boolean;
  loading?: boolean;
  unavailable?: boolean;
  selectedId?: string;
};

export const sessionPageSize = 5;
export const sessionQueryLimit = 80;
const directProjectLimit = 5;
const plain = (content: string) => ({ tag: 'plain_text', content });
const hostTitle = (host: string) => host === 'local' ? '本地 Mac' : host;
const caption = (content: string, align: 'left' | 'right' = 'left') => ({
  tag: 'div', text: { ...plain(content), text_size: 'notation', text_color: 'grey', text_align: align },
});

// A session title can be the first line of a pasted command or a file path.
// Don't use its path, conversation ID or raw markdown as the button label.
export function displayText(value: string, hidden: (string | undefined)[] = [], limit = 38) {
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

function row(elements: object[], weights: number[] = []) {
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
    columns: elements.map((element, i) => ({
      tag: 'column', width: 'weighted', weight: weights[i] ?? 1, vertical_align: 'center', elements: [element],
    })),
  };
}

// The bridge and the renderer must use the same ordering. Only positions in
// the original snapshot travel back to the bridge, even on a filtered page.
export function matchingSessionIndices(sessions: readonly SessionSummary[], filter = ''): number[] {
  const query = filter.trim().toLowerCase();
  const matches: number[] = [];
  sessions.forEach((session, index) => {
    if (!query || session.name?.toLowerCase().includes(query) || session.preview.toLowerCase().includes(query))
      matches.push(index);
  });
  return matches;
}

function searchForm(revision: string) {
  return {
    tag: 'form', name: 'find_' + revision,
    elements: [row([
      {
        tag: 'input', name: 'session_query', input_type: 'text', width: 'fill',
        placeholder: plain('搜索标题或预览'), required: true, max_length: sessionQueryLimit,
      },
      {
        tag: 'button', name: 'search_' + revision, form_action_type: 'submit',
        text: plain('搜索'), type: 'default', width: 'fill',
      },
    ], [3, 1])],
  };
}

export function sessionPage(sessions: readonly SessionSummary[], filter?: string, selectedId?: string, pageIndex?: number) {
  const indices = matchingSessionIndices(sessions, filter);
  const selected = selectedId ? indices.findIndex(i => sessions[i]!.threadId === selectedId) : -1;
  const selectedPage = Math.floor(selected / sessionPageSize);
  const pages = Math.max(1, Math.ceil(indices.length / sessionPageSize));
  const requested = Number.isSafeInteger(pageIndex) ? pageIndex! : selectedPage;
  const page = Math.max(0, Math.min(requested, pages - 1));
  const start = page * sessionPageSize;
  return { indices, visible: indices.slice(start, start + sessionPageSize), page, pages, selectedPage };
}

type Button = (text: string, action: string, arg: string | number, type?: string) => object;

// Group by local calendar days, including on weeks when the UTC offset
// changes. Leave the original order and callback positions untouched.
function sessionDates() {
  const now = new Date();
  const midnight = (daysAgo: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
  const today = midnight(0), yesterday = midnight(1), week = midnight(6);
  return (updatedAt: number) => {
    const date = new Date(updatedAt);
    if (!(updatedAt > 0) || !Number.isFinite(date.getTime())) return { group: '更早', stamp: '' };
    const group = updatedAt >= today ? '今天' : updatedAt >= yesterday ? '昨天' :
      updatedAt >= week ? '近 7 天' : '更早';
    const stamp = group === '今天' ? date.toTimeString().slice(0, 5) :
      (date.getMonth() + 1) + '/' + date.getDate();
    return { group, stamp };
  };
}

function sessionList(data: ChatPanelData, button: Button, token: string, readOnly: boolean) {
  const { sessions = [], selectedId } = data;
  const filter = data.filter?.trim();
  const { indices, visible, page, pages, selectedPage } = sessionPage(sessions, filter, selectedId, data.page);
  const elements: object[] = [];
  const count = !filter ? (sessions.length ? `${sessions.length} 个会话` : '暂无会话')
    : indices.length ? `找到 ${indices.length} 个会话` : '未找到匹配会话';
  const position = pages > 1 ? ` · 第 ${page + 1}/${pages} 页` : '';
  const status = caption((readOnly ? '只读 · ' : '') + count + position);
  const shortcut = filter ? button('清空筛选', 'clear', token, 'primary_text')
    : selectedPage >= 0 && Math.abs(selectedPage - page) > 1 ? button('定位当前', 'page', selectedPage, 'primary_text') : null;
  elements.push(shortcut ? row([status, shortcut], [2, 1]) : status);
  const dateFor = sessionDates();
  let currentGroup = '';
  for (const index of visible) {
    const session = sessions[index]!;
    const { group, stamp } = dateFor(session.updatedAt);
    if (group !== currentGroup) {
      elements.push(caption(group));
      currentGroup = group;
    }
    const hidden = [session.cwd, session.threadId, session.sessionId, session.parentThreadId, session.forkedFromId];
    const title = displayText(session.name ?? '', hidden) ||
      displayText(session.preview ?? '', hidden) || `未命名会话 ${index + 1}`;
    const current = session.threadId === selectedId;
    const prefix = (current ? '当前 · ' : '') + (session.status === 'active' ? '进行中 · ' : '');
    const open = button(prefix + title, 'chat', index, current ? 'primary' : 'default');
    elements.push(stamp ? row([open, caption(stamp, 'right')], [5, 1]) : open);
  }
  const navigation: object[] = [];
  if (page > 0) navigation.push(button('上一页', 'page', page - 1));
  if (page + 1 < pages) navigation.push(button('下一页', 'page', page + 1));
  if (navigation.length) elements.push(row(navigation));
  return elements;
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
  const projectItems = entries.map<[string, string]>((p, index) => {
    const name = displayText(p.name, [p.projectKey, p.cwd]) || `项目 ${index + 1}`;
    return [routeToken(p.cwd), p.pending ? name + ' · 待授权' : name];
  });
  const elements: object[] = [];
  const note = data.note && displayText(data.note, [focus?.cwd], 100);
  if (note) elements.push(caption(note));

  let title = '青鸟 · 项目面板';
  let grantable = false;
  if (!focus) {
    if (hosts.length > 1) {
      const hostItems = hosts.map<[string, string]>(h => {
        const count = projects.filter(p => hostForRoute(p.cwd) === h).length;
        return [h, `${hostTitle(h)}（${count} 个项目）`];
      });
      elements.push(select('host', '选择主机', hostItems, host));
    } else {
      elements.push(caption(hostTitle(host) + ' · ' + entries.length + ' 个项目'));
    }
    const last = entries.findIndex(p => !p.pending && p.cwd === data.active);
    const projectButton = ([token, name]: [string, string], index: number) =>
      index === last ? button('上次 · ' + name, 'project', token, 'primary') : button(name, 'project', token);
    if (last >= 0) elements.push(projectButton(projectItems[last]!, last));
    if (!entries.length) {
      elements.push(caption(projects.length ? '此主机暂无项目。可在上方切换主机。' : '请在 Mac 版 Codex 中添加项目。'));
    } else if (entries.length <= directProjectLimit) {
      projectItems.forEach((entry, index) => {
        if (index !== last) elements.push(projectButton(entry, index));
      });
    } else {
      elements.push(select('project', `从 ${entries.length} 个项目中选择`, projectItems));
    }
  } else {
    const token = routeToken(focus.cwd);
    title = projectItems[entries.indexOf(focus)]![1];
    const readOnly = data.historyOnly || (host !== 'local' && !data.fresh);
    const retry = button('刷新', 'retry', token);
    const change = button('换项目', 'projects', token);
    // Never display a stale session while a new selection is resolving.
    if (focus.pending) {
      const location = grantLocation(focus.cwd, host);
      if (data.fresh && location) {
        grantable = true;
        elements.push({ tag: 'div', text: plain(location) },
          caption('授权后，青鸟可在此项目查看会话、继续聊天和执行任务。命令审批保持不变。'),
          button('授权此项目', 'grant', token, 'primary_filled'), change);
      } else {
        elements.push(caption('暂时无法核对完整目录，请检查 Mac 上的项目登记后刷新。'), row([retry, change]));
      }
    } else if (data.loading || data.unavailable || sessions.some(session => session.cwd !== focus.cwd)) {
      elements.push(caption(data.loading ? '正在加载会话…' : '暂时无法读取会话。'), row([retry, change]));
    } else {
      elements.push(row(readOnly ? [retry, change] : [button('新会话', 'create', token, 'primary_filled'), retry, change]));
      if (sessions.length || data.filter?.trim()) elements.push(searchForm(rev));
      elements.push(...sessionList(data, button, token, readOnly));
    }
  }
  return { rev, grantable, card: {
    schema: '2.0',
    config: {
      update_multi: true, width_mode: 'default', enable_forward: false,
      summary: { content: 'Codex 项目面板' },
    },
    header: {
      template: focus?.pending ? 'orange' : 'default', title: plain(title),
      ...(focus ? { subtitle: plain(hostTitle(host)) } : {}),
    },
    body: { direction: 'vertical', vertical_spacing: 'small', elements },
  } };
}
