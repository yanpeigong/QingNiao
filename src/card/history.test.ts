import { describe, expect, it } from 'vitest';
import type { HistoryTurn } from '../project/types';
import { historyCard, historyPartCount, type HistoryCardData } from './history';

function turn(text: string, user = '我的问题'): HistoryTurn {
  return { id: 'internal-turn-id', messages: [{ role: 'user', text: user }, { role: 'assistant', text }] };
}

function input(...turns: HistoryTurn[]): HistoryCardData {
  return {
    page: { turns, threadId: 'internal-thread-id', cwd: 'private-path', status: 'idle', updatedAt: 1 },
    project: '测试项目 【本地 Mac】', title: '测试对话', revision: 'abcdef', live: true, pageIndex: 0,
  };
}

function render(data: HistoryCardData) {
  const card = historyCard(data);
  const callbacks: unknown[] = [];
  const text: string[] = [];
  const roles: string[] = [];
  const actions: string[] = [];
  const tags: string[] = [];
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const node = value as Record<string, any>;
    if (node.tag) tags.push(node.tag);
    if (node.tag === 'button' && !node.form_action_type) {
      const behavior = node.behaviors[0];
      callbacks.push(behavior);
      actions.push(behavior.value.arg);
    }
    if (node.tag === 'div') {
      if (!node.text.text_size) text.push(node.text.content);
      if (['blue', 'green'].includes(node.text.text_color)) roles.push(node.text.content);
    }
    Object.values(node).forEach(visit);
  }
  visit(card);
  return { card, json: JSON.stringify(card), callbacks, text, roles, actions, tags };
}

describe('owner-only dialogue cards', () => {
  it('puts the reply form above the transcript and rotates its name with the visible revision', () => {
    const data = { ...input(turn('latest answer')), direct: true, composer: true };
    data.page.nextCursor = 'private-cursor';
    const { card, json, actions, tags } = render(data);
    expect(card).toMatchObject({
      body: { elements: expect.arrayContaining([{
        tag: 'form', name: 'ask_abcdef', vertical_spacing: 'small',
        elements: [
          expect.objectContaining({
            tag: 'input', name: 'codex_prompt', required: true,
            input_type: 'multiline_text', rows: 2, max_length: 1000,
          }),
          {
            tag: 'button', name: 'send_abcdef', form_action_type: 'submit', width: 'fill',
            type: 'primary_filled', text: { tag: 'plain_text', content: '发送' },
          },
        ],
      }]) },
    });
    expect(tags.filter(t => t === 'form')).toHaveLength(1);
    expect(json.indexOf('codex_prompt')).toBeLessThan(json.indexOf('latest answer'));
    expect(json).not.toMatch(/internal-thread-id|private-cursor|private-path/);
    expect(actions).toContain('abcdef older');
    expect(json).toContain('换会话');
    const refreshed = render({ ...data, revision: 'next' });
    expect(refreshed.json).toContain('send_next');
    expect(refreshed.json).not.toContain('send_abcdef');
  });

  it('never shows a composer or a pending prompt on read-only, group, older or expanded views', () => {
    const data = { ...input(turn('answer')), composer: true, direct: true };
    for (const state of [
      { composer: false }, { direct: false }, { historyOnly: true }, { preview: true },
      { pageIndex: 1 }, { expanded: { turn: 0, part: 0 } },
      { page: { ...data.page, status: 'archived' as const } },
    ]) {
      const view = { ...data, ...state };
      expect(render(view).tags).not.toContain('form');
      expect(render({ ...view, pending: { prompt: 'hidden', status: 'busy', taskId: 'task' } }).json)
        .not.toMatch(/hidden|busy|task.stop|codex_prompt/);
    }
  });

  it('starts a blank draft with only send and switch controls, never a previous transcript', () => {
    const data = { ...input(turn('old answer')), direct: true, composer: true, draft: true };
    data.page.nextCursor = 'older';
    const { json, callbacks } = render(data);
    expect(json).toContain('第一条消息');
    expect(json).toContain('换会话');
    expect(json).not.toMatch(/old answer|暂无|同步|刷新|最近|更早对话/);
    expect(callbacks).toEqual([{ type: 'callback', value: { cmd: 'panel.sessions', arg: 'abcdef' } }]);
  });

  it('replaces the composer with literal pending text and only allows stopping an identified task', () => {
    const pending = { prompt: '<at id=all></at> ' + 'x'.repeat(500), status: '[working](https://example.invalid)' };
    const data = { ...input(turn('previous reply')), direct: true, composer: true, pending };
    const queued = render(data);
    expect(queued.tags).not.toContain('form');
    expect(queued.json).not.toMatch(/task.stop|换会话|停止任务|codex_prompt/);
    expect(queued.text[0]).toMatch(/^<at id=all><\/at> x+…$/);
    expect(queued.text[1]).toBe(pending.status);
    expect(queued.text).toContain('previous reply');
    const running = render({ ...data, pending: { ...pending, taskId: 'task_123' } });
    expect(running.tags).not.toContain('markdown');
    expect(running.json).toContain('停止任务');
    expect(running.callbacks).toEqual([{ type: 'callback', value: { cmd: 'task.stop', arg: 'task_123' } }]);
  });

  it('shows all ten turns newest first, keeping stable expand indices and opaque cursors on the bridge', () => {
    const data = input(...Array.from({ length: 10 }, (_, i) => turn('answer ' + i, 'question ' + i)));
    data.page.turns[8]!.messages.splice(1, 0, { role: 'assistant', text: 'checking' });
    data.page.nextCursor = 'private-cursor';
    const { card, json, text, actions, roles } = render(data);
    expect(card).toMatchObject({
      schema: '2.0', config: { enable_forward: false, update_multi: true, summary: { content: 'Codex 对话历史' } },
      header: { template: 'blue', subtitle: { content: data.project } },
    });
    expect(json).not.toMatch(/internal-(?:thread|turn)-id|private-(?:path|cursor)/);
    expect(json.indexOf('更早对话')).toBeLessThan(json.indexOf('question 9'));
    expect(text).toHaveLength(20);
    expect(text.slice(0, 4)).toEqual(['question 9', 'answer 9', 'question 8', 'answer 8']);
    expect(text.at(-1)).toBe('answer 0');
    expect(roles).toEqual(Array.from({ length: 10 }, () => ['我', 'Codex']).flat());
    expect(actions).toEqual(['abcdef older', 'abcdef refresh', 'abcdef stop', 'abcdef expand 8 0']);
    expect(render({ ...data, expanded: { turn: 8, part: 0 } }).text).toEqual(['question 8', 'checking', 'answer 8']);
    expect(data.page.turns[0]!.messages[0]!.text).toBe('question 0');
  });

  it('supports explicit sync in preview, older pages, and read-only archives', () => {
    const data = { ...input(), preview: true, live: false, pageIndex: 2 };
    expect(render(data).actions).toEqual([
      'abcdef newer', 'abcdef latest', 'abcdef resume', 'abcdef refresh', 'abcdef start',
    ]);
    expect(render({ ...data, live: true }).actions).toContain('abcdef stop');
    data.page.status = 'archived';
    const archive = render({ ...data, live: true });
    expect(archive.json).toContain('归档只读');
    expect(archive.actions).toEqual(['abcdef newer', 'abcdef latest', 'abcdef refresh']);
    expect(archive.json).not.toMatch(/开启同步|暂停同步|继续此会话/);
  });

  it('renders untrusted labels, links, mentions, nested fences and code only as literal text', () => {
    const untrusted = '<at id=all></at> [继续](https://example.invalid) ![image](key)';
    const source = '边界\n````ts\n  const a = "```";\n' + untrusted + '\n````\n尾行';
    const data = { ...input(turn(source, untrusted)), title: untrusted, project: untrusted, notice: untrusted };
    expect(render(data).actions).toContain('abcdef expand 0 0');
    const { text, tags, json, callbacks, actions } = render({ ...data, expanded: { turn: 0, part: 0 } });
    expect(text.join('')).toBe(untrusted + source);
    expect(tags).not.toContain('markdown');
    expect(tags).not.toContain('lark_md');
    expect(json).toContain('grey-50');
    expect(callbacks).toEqual(actions.map(arg => ({ type: 'callback', value: { cmd: 'history.nav', arg } })));
    expect(actions).toContain('abcdef back');
    expect(actions).toContain('abcdef latest');
    expect(JSON.stringify(callbacks)).not.toContain('example.invalid');
  });

  it('paginates a single very long turn with no loss at CRLF, emoji, or code boundaries', () => {
    const issue = 'x'.repeat(1799) + '😀 abc\r\n' + '问题'.repeat(1300);
    const answer = '\n~~~python\r\n' + '    print("好")\r\n'.repeat(290) + '~~~\n' +
      'guide\n```\nline\n```\n'.repeat(45) + '最后一个字符';
    const item = turn(answer, issue);
    const data = input(item);
    const count = historyPartCount(item);
    expect(count).toBeGreaterThan(5);
    let all = '';
    for (let part = 0; part < count; ++part) {
      const { text, json, tags, actions } = render({ ...data, expanded: { turn: 0, part } });
      const segment = text.join('');
      expect(segment).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
      expect(all.endsWith('\r') && segment.startsWith('\n')).toBe(false);
      expect(actions.includes('abcdef expand 0 ' + (part + 1))).toBe(part + 1 < count);
      expect(actions.includes('abcdef expand 0 ' + (part - 1))).toBe(part > 0);
      expect(actions).toContain('abcdef back');
      expect(Buffer.byteLength(json)).toBeLessThan(28_000);
      expect(tags.length).toBeLessThan(200);
      all += segment;
    }
    expect(all).toBe(issue + answer);
    expect(() => historyCard({ ...data, expanded: { turn: 0, part: count } })).toThrow();
    expect(() => historyCard({ ...data, expanded: { turn: -1, part: 0 } })).toThrow();
  });

  it('bounds 10-turn previews and expansions even for pathological JSON escaping', () => {
    const raw = '\u001f'.repeat(20_000);
    const data = { ...input(...Array.from({ length: 10 }, () => turn(raw, raw))),
      project: raw, title: raw, notice: raw, revision: 'r'.repeat(64), pageIndex: 1, preview: true };
    data.page.nextCursor = 'next';
    for (const { json, tags } of [render(data), render({ ...data, expanded: { turn: 4, part: 1 } })]) {
      expect(Buffer.byteLength(json)).toBeLessThan(28_000);
      expect(tags.length).toBeLessThan(200);
    }
  });
});
