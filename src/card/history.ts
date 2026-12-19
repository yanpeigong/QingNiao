import type { HistoryPage, HistoryTurn } from '../project/types';

export interface HistoryCardData {
  page: HistoryPage;
  project: string;
  title: string;
  revision: string;
  pageIndex: number;
  live: boolean;
  preview?: boolean;
  historyOnly?: boolean;
  direct?: boolean;
  inline?: boolean;
  composer?: boolean;
  draft?: boolean;
  pending?: { prompt: string; status: string; taskId?: string };
  expanded?: { turn: number; part: number };
  notice?: string;
}

type Message = HistoryTurn['messages'][number];
type Passage = Message & { code: boolean };

// Keep text and element counts bounded independently. A message can be a
// single very long line, or contain thousands of tiny code blocks.
const PART_SIZE = 1800;
const MAX_PASSAGES = 12;
const plain = (content: string) => ({ tag: 'plain_text', content });
const label = (content: string, text_color = 'grey') => ({
  tag: 'div', text: { ...plain(content), text_size: 'notation', text_color },
});
const bodyText = (content: string) => ({ tag: 'div', text: plain(content) });
const roleLabel = (role: Message['role']) =>
  role === 'user' ? label('我', 'blue') : label('Codex', 'green');

function line(text: string, limit: number) {
  const start = text.slice(0, limit).replace(/\s+/g, ' ').trim();
  return text.length > limit ? start.replace(/[\ud800-\udbff]$/, '') + '…' : start;
}

// Never interpolate history into Markdown, action payloads or URLs. Feishu
// would interpret mentions and links, even in old messages. Put source code
// in a shaded plain-text column, preserving indentation and literal fences.
function* passages({ role, text }: Message): Generator<Passage> {
  let offset = 0;
  let fence = '';
  for (const marker of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const token = marker[1]!;
    const index = marker.index!;
    if (!fence) {
      if (offset < index) yield { role, text: text.slice(offset, index), code: false };
      fence = token;
      offset = index;
    } else if (token.startsWith(fence) && !marker[2]!.trim()) {
      const end = index + marker[0].length;
      yield { role, text: text.slice(offset, end), code: true };
      fence = '';
      offset = end;
    }
  }
  if (offset < text.length) yield { role, text: text.slice(offset), code: !!fence };
}

function splitTurn(turn: HistoryTurn): Passage[][] {
  let part: Passage[] = [];
  const parts = [part];
  let space = PART_SIZE;
  for (const message of turn.messages) {
    for (const passage of passages(message)) {
      const { text } = passage;
      let start = 0;
      while (start < text.length) {
        const remaining = text.length - start;
        if (part.length >= MAX_PASSAGES || (remaining > space && (space < 300 || remaining <= PART_SIZE))) {
          part = [];
          parts.push(part);
          space = PART_SIZE;
        }
        let end = Math.min(text.length, start + space);
        if (end < text.length) {
          // Prefer a line boundary, but never split a Unicode pair or CRLF.
          const newline = text.slice(start, end).lastIndexOf('\n');
          if (newline >= space / 2) end = start + newline + 1;
          if (/[\ud800-\udbff]/.test(text[end - 1]!) ||
            (text[end - 1] === '\r' && text[end] === '\n')) end--;
        }
        part.push({ ...passage, text: text.slice(start, end) });
        space -= end - start;
        start = end;
      }
    }
  }
  return parts;
}

export function historyPartCount(turn: HistoryTurn): number {
  return splitTurn(turn).length;
}

function row(buttons: object[]) {
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
    columns: buttons.map(button => ({
      tag: 'column', width: 'weighted', weight: 1, elements: [button],
    })),
  };
}

function fullText(part: Passage[]): object[] {
  const elements: object[] = [];
  let lastRole: Message['role'] | undefined;
  for (const passage of part) {
    const text = bodyText(passage.text);
    if (lastRole !== passage.role) elements.push(roleLabel(passage.role));
    lastRole = passage.role;
    elements.push(passage.code ? {
      tag: 'column_set', flex_mode: 'none',
      columns: [{ tag: 'column', width: 'weighted', weight: 1,
        background_style: 'grey-50', padding: '8px', elements: [text] }],
    } : text);
  }
  return elements.length ? elements : [label('本轮暂无可显示的对话文字。')];
}

// Feishu submits the prompt in action.form_value. Only the revision goes in
// the button name, so repeated submissions can be distinguished on one card.
function promptForm(revision: string, draft: boolean) {
  return {
    tag: 'form', name: 'ask_' + revision, vertical_spacing: 'small',
    elements: [
      {
        tag: 'input', name: 'codex_prompt', required: true, width: 'fill',
        input_type: 'multiline_text', rows: 2, max_length: 1000,
        placeholder: plain(draft ? '输入第一条消息' : '继续当前会话'),
      },
      {
        tag: 'button', name: 'send_' + revision, form_action_type: 'submit',
        text: plain('发送'), type: 'primary_filled', width: 'fill',
      },
    ],
  };
}

export function historyCard(data: HistoryCardData): object {
  const { page, pageIndex, revision, expanded, preview, live } = data;
  const archived = page.status === 'archived';
  const composer = !!data.composer && !!data.direct && !preview && !archived &&
    !data.historyOnly && !expanded && pageIndex === 0;
  const draft = composer && !!data.draft;
  const pending = composer ? data.pending : undefined;
  const button = (text: string, action: string, type = 'default') => ({
    tag: 'button', text: plain(text), type, width: 'fill',
    behaviors: [{ type: 'callback', value: { cmd: 'history.nav', arg: revision + ' ' + action } }],
  });
  const elements: object[] = [];
  // Long cards can be folded by the client. Keep the input and task state
  // above the transcript so both stay accessible on a phone.
  if (pending) {
    elements.push(roleLabel('user'), bodyText(line(pending.prompt, 88)),
      roleLabel('assistant'), bodyText(line(pending.status, 240) || '等待执行…'));
    if (pending.taskId) elements.push({
      tag: 'button', text: plain('停止任务'), type: 'danger', width: 'fill',
      behaviors: [{ type: 'callback', value: { cmd: 'task.stop', arg: pending.taskId } }],
    });
  } else if (composer) {
    elements.push(label('在卡片内发送，私聊中不会新增独立消息。'), promptForm(revision, draft));
  }
  const navigation: object[] = [];
  let position = pageIndex ? `第 ${pageIndex + 1} 页` : `最近 ${page.turns.length} 轮`;
  let part: Passage[] | undefined;
  if (expanded) {
    const turn = page.turns[expanded.turn];
    const parts = turn ? splitTurn(turn) : [];
    part = parts[expanded.part];
    if (!part) throw new Error('这段对话已变化，请返回列表重试。');
    const action = (index: number) => `expand ${expanded.turn} ${index}`;
    position = parts.length > 1 ? `全文 · 第 ${expanded.part + 1}/${parts.length} 段` : '本轮全文';
    navigation.push(button('返回列表', 'back'));
    if (expanded.part > 0) navigation.push(button('上一段', action(expanded.part - 1)));
    if (expanded.part + 1 < parts.length) navigation.push(button('下一段', action(expanded.part + 1), 'primary_filled'));
  } else if (!draft && !pending) {
    if (page.nextCursor) navigation.push(button('更早对话', 'older', composer ? 'default' : 'primary_filled'));
    if (pageIndex) navigation.push(button('较新对话', 'newer'), button('回到最新', 'latest'));
  }
  if (navigation.length) elements.push(row(navigation));
  const controls = [];
  if (!archived && preview && !data.historyOnly) controls.push(button('继续此会话', 'resume', 'primary'));
  if (!draft && !pending) {
    controls.push(expanded ? button('回到最新', 'latest') : button('刷新', 'refresh'));
    if (!archived) controls.push(live ? button('暂停同步', 'stop') : button('开启同步', 'start'));
  }
  if (data.direct && !pending && (!expanded || data.inline)) controls.push({
    tag:'button', text:plain('换会话'), type:'default', width:'fill',
    behaviors:[{type:'callback',value:{cmd:'panel.sessions',arg:revision}}],
  });
  if (controls.length) elements.push(row(controls));

  const status = archived ? '归档只读' : live ? '同步中' : '未同步';
  const order = !expanded && page.turns.length > 1 ? ' · 由新到早' : '';
  if (!draft) elements.push(label(position + order + ' · ' + status + (page.status === 'active' ? ' · 执行中' : '')));
  if (data.notice) elements.push(label(line(data.notice, 120), 'orange'));

  if (part) {
    elements.push({ tag: 'hr' }, ...fullText(part));
    if (navigation.length > 1) elements.push({ tag: 'hr' }, row(navigation));
  } else if (draft || !page.turns.length) {
    if (!draft && !pending) elements.push(bodyText('这页暂无可显示的对话。'));
  } else {
    // Feishu folds long cards in group feeds. Show the latest exchange first,
    // retaining original indices so callbacks refer to the same server turn.
    for (let i = page.turns.length - 1; i >= 0; --i) {
      const messages = page.turns[i]!.messages;
      const user = messages.findIndex(m => m.role === 'user');
      const assistant = messages.map(m => m.role).lastIndexOf('assistant');
      const samples = messages.filter((_, index) => index === user || index === assistant);
      let expand = samples.length !== messages.length;
      elements.push({ tag: 'hr' });
      if (!samples.length) elements.push(label('本轮暂无可显示的对话文字。'));
      for (const sample of samples) {
        const text = line(sample.text, sample.role === 'user' ? 88 : 150);
        elements.push(roleLabel(sample.role), bodyText(text || '（空）'));
        if (text !== sample.text || /`{3}|~{3}/.test(text)) expand = true;
      }
      if (expand && !pending) elements.push(button('展开全文', `expand ${i} 0`, 'primary_text'));
    }
  }
  return {
    schema: '2.0',
    config: {
      update_multi: true, width_mode: 'default', enable_forward: false,
      summary: { content: data.inline ? 'Codex 项目面板' : 'Codex 对话历史' },
    },
    header: {
      template: 'blue', title: plain('对话历史 · ' + (line(data.title, 38) || '未命名会话')),
      subtitle: plain(line(data.project, 96) || 'Codex'),
    },
    body: { direction: 'vertical', vertical_spacing: 'small', elements },
  };
}
