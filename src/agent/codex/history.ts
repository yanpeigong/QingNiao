import type { HistoryTurn } from '../../project/types';

export const HISTORY_PAGE_SIZE = 10;

type Row = Record<string, unknown>;
function object(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Only strip known transport envelopes, never arbitrary XML or fenced code.
function visibleInput(text: string): string {
  for (;;) {
    const rest = text
      .replace(/^\s*<(environment_context|app-context|developer_instructions|permissions_instructions|skills_instructions|turn_aborted)>[\s\S]*?<\/\1>\s*/, '')
      .replace(/^\s*# AGENTS\.md instructions for [^\r\n]+\s+<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/, '');
    if (rest === text) break;
    text = rest;
  }
  // The Feishu prompt builder appends routing IDs, quoted cards and paths.
  // These are not additional user messages.
  return text
    .replace(/\n\n<quoted_message id="om_[\w-]+" [^\n]*type="[^"\n]+">\n[\s\S]*\n<\/quoted_message>$/, '')
    .replace(/\n\n附件（本地路径）：(?:\n- \/[^\n]+ — (?:图片|文件|音频|视频))+$/, '');
}

function userText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const input of content) {
    if (!object(input)) continue;
    if (input.type === 'text' && typeof input.text === 'string') {
      const text = visibleInput(input.text);
      if (text) parts.push(text);
    } else if (input.type === 'image' || input.type === 'localImage') {
      parts.push('[图片]');
    } else if (input.type === 'audio' || input.type === 'localAudio') {
      parts.push('[音频]');
    } else if ((input.type === 'skill' || input.type === 'mention') && typeof input.name === 'string') {
      parts.push((input.type === 'skill' ? '$' : '@') + input.name);
    }
  }
  return parts.join('\n');
}

function isVisible(item: Row): boolean {
  if (item.type !== 'agentMessage' || item.hidden === true) return false;
  if (item.phase != null && !['commentary','partial_answer','final_answer'].includes(String(item.phase))) return false;
  if (item.moderation == null) return true;
  if (!object(item.moderation)) return false;
  const display = item.moderation.display;
  if (display == null) return item.moderation.moderated !== true;
  return object(display) && display.mode === 'show';
}

/** Extract only visible user/assistant content. No generic text or JSON fallback. */
export function dialogue(raw: unknown, fallbackId?: string): HistoryTurn {
  if (!object(raw) || !Array.isArray(raw.items) || (raw.itemsView != null && raw.itemsView !== 'full')) {
    throw new Error('Codex 未返回完整会话内容，请刷新重试。');
  }
  const id = typeof raw.id === 'string' && raw.id ? raw.id : fallbackId;
  if (!id) throw new Error('会话轮次缺少标识，请重新读取。');
  const messages: HistoryTurn['messages'] = [];
  for (const item of raw.items) {
    if (!object(item) || item.hidden === true) continue;
    if (item.type === 'userMessage') {
      const text = userText(item.content);
      if (text.trim()) messages.push({role:'user', text});
    } else if (isVisible(item)) {
      const parts: string[] = [];
      if (typeof item.text === 'string' && item.text) parts.push(item.text);
      if (Array.isArray(item.questions)) {
        for (const question of item.questions) {
          if (!object(question) || typeof question.title !== 'string') continue;
          parts.push(question.title);
          if (Array.isArray(question.options)) {
            for (const option of question.options) if (typeof option === 'string') parts.push('- ' + option);
          }
        }
      }
      const text = parts.join('\n');
      if (text.trim()) messages.push({role:'assistant', text});
    }
  }
  return {id, messages};
}

export function inProgress(raw: unknown): boolean {
  return object(raw) && raw.status === 'inProgress';
}

// Legacy servers return the whole chronological rollout. Anchor to the first
// displayed turn, rather than an offset from the tail that changes on append.
export function legacyDialogue(turns: unknown[], cursor?: string) {
  let end = turns.length;
  if (cursor !== undefined) {
    const match = /^legacy:(\d+):(.+)$/.exec(cursor);
    end = Number(match?.[1]);
    if (!match || !Number.isSafeInteger(end) || end < 1 || end >= turns.length ||
        dialogue(turns[end], 'legacy-' + end).id !== match[2]) {
      throw new Error('历史分页位置已变化，请返回最新会话。');
    }
  }
  const result: HistoryTurn[] = [];
  while (end > 0 && result.length < HISTORY_PAGE_SIZE) {
    --end;
    const turn = dialogue(turns[end], 'legacy-' + end);
    if (turn.messages.length) result.unshift(turn);
  }
  const nextCursor = end > 0 ? 'legacy:' + end + ':' + result[0]!.id : undefined;
  return {turns: result, nextCursor};
}
