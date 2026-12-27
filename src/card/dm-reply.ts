import { desktopNotice } from '../agent/codex/desktop-queue';
import { displayText } from './chat-panel';
import { visibleReply, type RunState } from './run-state';
import type { Project } from '../project/types';

// A mobile page has two independent budgets. Thousands of short code blocks
// must not overflow the component limit even when the byte count is small.
const PAGE_SIZE = 1800;
const MAX_PARTS = 10;
export const ANSWER_LIMIT = 128 * 1024;
export const DIFF_LIMIT = 64 * 1024;

type Part = { text: string; language?: string };
type Page = Part[];
export interface ReplyView {
  caption: string;
  status: string;
  changes: string;
  answer: Page[];
  diff: Page[];
  answerCut: boolean;
  diffCut: boolean;
}

const plain = (content: string) => ({ tag: 'plain_text', content });
const note = (content: string) => ({
  tag: 'div', text: { ...plain(content), text_size: 'notation', text_color: 'grey' },
});

export function limited(text: string, limit: number): string {
  const prefix = text.slice(0, limit).replace(/[\ud800-\udbff]$/, '');
  // V8 substrings can retain the backing store for the entire source while
  // only a tiny prefix of a large patch is visible in the bounded cache.
  return text.length > limit ? Buffer.from(prefix, 'utf16le').toString('utf16le') : prefix;
}

function* parts(source: string): Generator<Part> {
  let offset = 0;
  let fence = '';
  let language = '';
  for (const marker of source.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const token = marker[1]!;
    const rest = marker[2]!.trim();
    const index = marker.index!;
    if (!fence) {
      if (index > offset) yield { text: source.slice(offset, index) };
      fence = token;
      language = /^[a-zA-Z0-9_+-]{1,20}$/.test(rest) ? rest : '';
      offset = index + marker[0].length;
    } else if (token.startsWith(fence) && !rest) {
      yield { text: source.slice(offset, index), language };
      fence = '';
      offset = index + marker[0].length;
    }
  }
  // An open fence is normal during streaming.
  if (offset < source.length) yield { text: source.slice(offset), language: fence ? language : undefined };
}

function pages(source: string, diff = false): Page[] {
  const result: Page[] = [];
  let page: Page = [];
  let remaining = PAGE_SIZE;
  for (const part of diff ? [{ text: source, language: 'diff' }] : parts(source)) {
    if (!part.text.trim()) continue;
    let start = 0;
    while (start < part.text.length) {
      const left = part.text.length - start;
      // Prefer keeping a short code sample together for copying.
      if (page.length >= MAX_PARTS || (left > remaining && (remaining < 300 || left <= PAGE_SIZE))) {
        result.push(page);
        page = [];
        remaining = PAGE_SIZE;
      }
      let end = Math.min(part.text.length, start + remaining);
      if (end < part.text.length) {
        const newline = part.text.slice(start, end).lastIndexOf('\n');
        if (newline >= remaining / 2) end = start + newline + 1;
        if (/[\ud800-\udbff]/.test(part.text[end - 1]!) ||
            (part.text[end - 1] === '\r' && part.text[end] === '\n')) end--;
      }
      page.push({ ...part, text: part.text.slice(start, end) });
      remaining -= end - start;
      start = end;
    }
  }
  if (page.length) result.push(page);
  return result;
}

// Card markdown has active mentions, links, embedded images and app-specific
// tags. Keep these literal in plain_text, including inside untrusted diffs.
export const needsPlainText = (text: string) =>
  /<|\[|&(?:#|[a-z])|(?:https?|ftp|file|lark|feishu):|www\.|[\u202a-\u202e\u2066-\u2069]/i.test(text);

function paragraph({ text, language }: Part) {
  const code = language !== undefined;
  if (!needsPlainText(text) && !(code && /`{3}|~{3}/.test(text))) {
    const fence = '```';
    const lang = language === 'ts' ? 'typescript' : language === 'js' ? 'javascript' : language;
    const content = code ? fence + lang + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence : text;
    return { tag: 'markdown', content };
  }
  const literal = { tag: 'div', text: plain(text) };
  return code ? {
    tag: 'column_set', flex_mode: 'none',
    columns: [{ tag: 'column', width: 'weighted', weight: 1, background_style: 'grey-50',
      padding: '8px', elements: [literal] }],
  } : literal;
}

function button(label: string, cmd: string, arg: string, type = 'primary_text') {
  return {
    tag: 'button', text: plain(label), width: 'fill', type,
    behaviors: [{ type: 'callback', value: { cmd, arg } }],
  };
}

function row(buttons: object[]) {
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
    columns: buttons.map(item => ({ tag: 'column', width: 'weighted', weight: 1, elements: [item] })),
  };
}

function card(elements: object[], summary: string) {
  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false, streaming_mode: false, summary: { content: summary } },
    body: { vertical_spacing: 'small', elements },
  };
}

export function caption(project: Project, title: string, session?: string, model?: string) {
  const hidden = [project.cwd, project.projectKey, session];
  return [
    project.hostId !== 'local' && project.hostId ? displayText(project.hostId, hidden, 14) : '',
    displayText(project.name, hidden, 16) || '当前项目',
    displayText(title, hidden, 20) || '新会话',
    model && displayText(model, hidden, 24),
  ].filter(Boolean).join(' · ');
}

function progress(state: RunState) {
  if (state.footer === 'waiting_input') return '等待你在单独的卡片中确认';
  const steps = state.ui.widgets['执行计划']?.lines ?? [];
  const current = steps.find(step => step.startsWith('🔄'));
  if (current) {
    const done = steps.filter(step => step.startsWith('✅')).length;
    return '计划 ' + Math.min(done + 1, steps.length) + '/' + steps.length + ' · ' +
      displayText(current.slice(2), [state.sessionId], 46);
  }
  if (state.footer === 'tool_running') return '正在执行…';
  if (state.footer === 'streaming') return '正在回复…';
  return '正在思考…';
}

export function runningCard(state: RunState, context: string, taskId: string) {
  const reply = visibleReply(state);
  // Keep showing new text even if a very long answer exceeds the cache.
  const overflow = reply.length > ANSWER_LIMIT;
  const chunks = overflow ? [[{ text: reply.slice(-PAGE_SIZE).replace(/^[\udc00-\udfff]/, ''), language: '' }]]
    : pages(reply);
  const elements: object[] = [note(context)];
  const page = chunks.at(-1);
  if (page) {
    if (overflow || chunks.length > 1) elements.push(note('显示最新一段，完成后可翻页'));
    elements.push(...page.map(paragraph));
  }
  // The desktop owns this turn. The bridge can observe its public reply,
  // but cannot steer or interrupt it. Keep the internal turn ID off the card.
  const desktop = state.ui.statuses['Mac 接续'];
  if (desktop) {
    elements.push(note(desktop));
    return card(elements, 'Mac 正在接续会话');
  }
  elements.push({
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
    columns: [
      { tag: 'column', width: 'weighted', weight: 2, vertical_align: 'center', elements: [note(progress(state))] },
      { tag: 'column', width: 'weighted', weight: 1, elements: [button('停止任务', 'task.stop', taskId, 'danger')] },
    ],
  });
  return card(elements, 'Codex 正在处理');
}

export function terminalStatus(state: RunState) {
  if (state.terminal === 'error') {
    const notice = desktopNotice(state.errorMsg);
    if (notice) return notice;
  }
  if (state.ui.statuses['Mac 接续'] && state.terminal !== 'done' && state.terminal !== 'running')
    return '青鸟已停止跟踪，任务可能仍在运行。请在 Mac 上查看原会话。';
  switch (state.terminal) {
    case 'error': return '任务未完成，请检查 Codex 连接和项目权限。';
    case 'interrupted': return '已请求停止，请在 Codex 中核实远程任务状态。';
    case 'idle_timeout': return '等待响应超时，请在 Codex 中核实远程任务状态。';
    default: return visibleReply(state).trim() ? '' : '任务已完成，没有文字回复。';
  }
}

function changesSummary(diff: string, status = '') {
  if (diff.length <= DIFF_LIMIT) {
    let files = 0, added = 0, removed = 0;
    let inHunk = false;
    for (const line of diff.split('\n')) {
      if (line.startsWith('diff --git ')) { files++; inHunk = false; }
      else if (line.startsWith('@@ ')) inHunk = true;
      else if (inHunk && line.startsWith('+')) added++;
      else if (inHunk && line.startsWith('-')) removed++;
    }
    const summary = [files ? files + ' 个文件' : '', added || removed ? '+' + added + ' −' + removed : ''];
    if (files || added || removed) return summary.filter(Boolean).join(' · ');
  }
  const count = /^已生成改动（(\d{1,9}) 行）$/.exec(status)?.[1];
  return count ? count + ' 行' : '';
}

export function replyView(state: RunState, context: string, diff: string): ReplyView {
  const text = visibleReply(state);
  return {
    caption: context, answer: pages(limited(text, ANSWER_LIMIT)), diff: pages(limited(diff, DIFF_LIMIT), true),
    answerCut: text.length > ANSWER_LIMIT, diffCut: diff.length > DIFF_LIMIT,
    changes: changesSummary(diff, state.ui.statuses['代码改动']), status: terminalStatus(state),
  };
}

export function replyCard(view: ReplyView, revision: string | undefined, page: number, diffPage?: number) {
  const nav = (label: string, action: string) => button(label, 'dm.reply', revision + ' ' + action);
  const diff = diffPage !== undefined;
  const group = diff ? view.diff : view.answer;
  const index = diffPage ?? page;
  const count = group.length > 1 ? ' · ' + (index + 1) + '/' + group.length : '';
  const elements: object[] = [note(view.caption + (diff ? ' · 改动' : '') + count)];
  if (view.status) elements.push({ tag: 'div', text: plain(view.status) });
  elements.push(...(group[index] ?? []).map(paragraph));
  if (diff && view.diffCut) elements.push(note('改动过长，请在 Codex 中查看完整内容。'));
  if (!diff && view.answerCut) elements.push(note('回复过长，请在会话历史中查看完整内容。'));
  if (!revision) {
    elements.push(note('会话未连接。发送「会话」重新选择。'));
    return card(elements, 'Codex 回复');
  }
  const pager: object[] = [];
  const target = diff ? 'diff:' : 'answer:';
  if (index > 0) pager.push(nav('上一页', target + (index - 1)));
  if (diff) pager.push(nav('返回回答', 'answer:' + page));
  if (index + 1 < group.length) pager.push(nav('下一页', target + (index + 1)));
  if (pager.length) elements.push(row(pager));
  if (!diff) {
    if (view.diff.length) elements.push(nav(['查看改动', view.changes].filter(Boolean).join(' · '), 'diff:0'));
    else if (view.changes) elements.push(note('代码改动 · ' + view.changes));
    elements.push(row([nav('会话', 'sessions'), nav('新建', 'new'), nav('更多', 'more')]));
  }
  return card(elements, diff ? 'Codex 改动' : 'Codex 回复');
}
