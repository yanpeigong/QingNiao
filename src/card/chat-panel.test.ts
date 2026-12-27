import { describe, expect, it, vi } from 'vitest';
import { PROJECT_ROOTS } from '../private-test';
import { HOSTS, remoteProjects, routeToken } from '../project/routes';
import type { Project, SessionSummary } from '../project/types';
import { chatPanel, matchingSessionIndices, sessionPageSize, type ChatPanelData } from './chat-panel';
import { projectPanel } from './project-panel';

const local: Project = { projectKey: 'local::demo', name: '示例项目', cwd: PROJECT_ROOTS[0]! };
const remote = { ...remoteProjects()[0]!, name: local.name };
const token = routeToken(local.cwd);
function sessions(project: Project, length: number) {
  return Array.from({ length }, (_, i): SessionSummary => ({
    cwd: project.cwd, threadId: 'thread-' + i, name: '调试任务 ' + i,
    preview: '不显示预览文本', status: 'idle', updatedAt: i,
  }));
}

function render(options: Partial<ChatPanelData> = {}) {
  const { rev, card, grantable } = chatPanel({
    hosts: HOSTS, host: 'local', projects: [local, remote], fresh: true,
    groups: { [local.projectKey]: 'oc_private_group' }, ...options,
  });
  const elements = card.body.elements as any[];
  const buttons = elements.flatMap(e => e.tag === 'column_set'
    ? e.columns.flatMap((c: any) => c.elements) : [e]).filter(e => e.tag === 'button');
  function actions(cmd: string) {
    return buttons.filter(b => b.behaviors[0].value.cmd === 'panel.' + cmd)
      .map(b => [b.text.content, b.behaviors[0].value.arg]);
  }
  for (const b of buttons) {
    expect(b.text.tag).toBe('plain_text');
    expect(b.behaviors).toEqual([{
      type: 'callback', value: { cmd: expect.stringMatching(/^panel\.(chat|page|create|retry|grant|project|projects|clear)$/),
        arg: expect.stringMatching('^' + rev + ':'), revision: rev },
    }]);
  }
  return { rev, card, grantable, buttons, actions, json: JSON.stringify(card),
    form: elements.find(e => e.tag === 'form'),
    host: elements.find(e => e.name === 'panel_host'),
    project: elements.find(e => e.name === 'panel_project') };
}

describe('chatPanel', () => {
  it.each([local, remote])('presents just the reviewed project for authorization on $hostId', project => {
    const host = project.hostId ?? 'local';
    const root = project.cwd.replace(/^ssh:\/\/[^/]+/, '');
    const data = { host, hosts: HOSTS, projects: [{ ...project, pending: true }], token: routeToken(project.cwd),
      fresh: true, groups: { [project.projectKey]: 'oc_group' } };
    const prompt = render({ ...data, sessions: sessions(project, 1) });
    expect(prompt.card.header.title.content).toContain('待授权');
    expect(prompt.json).not.toMatch(/select_static|session_query/);
    expect(prompt.grantable).toBe(true);
    expect(prompt.card.body.elements).toContainEqual({ tag: 'div', text: { tag: 'plain_text',
      content: '主机　' + (host === 'local' ? '本地 Mac' : host) + '\n目录　' + root } });
    expect(prompt.buttons).toHaveLength(2);
    expect(prompt.actions('projects')).toEqual([['换项目', prompt.rev + ':' + data.token]]);
    expect(prompt.actions('grant')).toEqual([['授权此项目', prompt.rev + ':' + data.token]]);
    expect(JSON.stringify(prompt.buttons)).not.toContain(root);
    expect(prompt.json).not.toMatch(/panel\.(create|chat)|调试任务|oc_group/);
    const stale = render({ ...data, fresh: false });
    expect(stale.grantable).toBe(false);
    expect(stale.actions('grant')).toHaveLength(0);
    expect(stale.actions('retry')).toHaveLength(1);
    expect(stale.json).not.toContain(root);
    const group = JSON.stringify(projectPanel(data).card);
    expect(group).toContain('panel.inspect');
    expect(group).not.toMatch(/oc_group|open_url|panel\.(grant|preview|group|work)/);
  });

  it('opens a short project list in one tap, without group actions or stale conversations', () => {
    const { card, actions, rev, host, project, json } = render({ sessions: sessions(local, 2) });
    expect(card).toMatchObject({
      schema: '2.0', config: { enable_forward: false, summary: { content: 'Codex 项目面板' } },
      header: { template: 'default', title: { content: '青鸟 · 项目面板' } },
    });
    expect(host.initial_option).toBe(rev + ':local');
    expect(host.options[0].text.content).toBe('本地 Mac（1 个项目）');
    expect(host.options[1].text.content).toBe(remote.hostId + '（1 个项目）');
    expect(host.behaviors[0].value).toEqual({ revision: rev, cmd: 'panel.host', arg: rev + ':' });
    expect(project).toBeUndefined();
    expect(actions('project')).toEqual([[local.name, rev + ':' + token]]);
    expect(json).not.toMatch(/oc_private_group|调试任务|项目群|已建群|私聊使用|open_url|markdown|session_query/);
    expect(render().rev).not.toBe(rev);
    const singleHost = render({ hosts: ['local'], projects: [local], active: local.cwd });
    expect(singleHost.host).toBeUndefined();
    expect(singleHost.actions('project')).toEqual([['上次 · ' + local.name, singleHost.rev + ':' + token]]);
    const empty = render({ projects: [] });
    expect(empty.json).toContain('添加项目');
    expect(empty.buttons).toHaveLength(0);
  });

  it('pins the last active project without duplicating it or preselecting a pending directory', () => {
    const second = { ...local, cwd: PROJECT_ROOTS[1]!, name: '常用项目' };
    const projects = [local, second];
    const current = render({ projects, active: second.cwd });
    expect(current.actions('project')).toEqual([
      ['上次 · 常用项目', current.rev + ':' + routeToken(second.cwd)],
      [local.name, current.rev + ':' + token],
    ]);
    const pending = render({ projects: [local, { ...second, pending: true }], active: second.cwd });
    expect(pending.actions('project').map(([name]) => name)).toEqual([local.name, '常用项目 · 待授权']);
  });

  it('retains a full host-scoped selector and a shortcut on long lists, except for pending projects', () => {
    const projects = PROJECT_ROOTS.map((cwd, index) => ({ ...local, cwd, name: '项目 ' + index }));
    const { rev, project, actions, json } = render({ projects: [...projects, remote], active: local.cwd });
    expect(project.initial_option).toBeUndefined();
    expect(project.options).toEqual(projects.map(p => ({
      text: { tag: 'plain_text', content: p.name }, value: rev + ':' + routeToken(p.cwd),
    })));
    expect(project.behaviors[0].value).toEqual({ revision: rev, cmd: 'panel.project', arg: rev + ':' });
    expect(actions('project')).toEqual([['上次 · 项目 0', rev + ':' + token]]);
    expect(json).not.toContain(local.cwd);
    const pending = render({ projects: [{ ...local, pending: true }, ...projects.slice(1)], active: local.cwd });
    expect(pending.project.options[0].text.content).toContain('待授权');
    expect(pending.actions('project')).toEqual([]);
    expect(pending.json).not.toMatch(/panel\.grant|session_query/);
  });

  it('preserves absolute session indexes, paging targets and the selected thread', () => {
    const data = { token, sessions: sessions(local, 11), selectedId: 'thread-6' };
    const { rev, buttons, actions, project, card, json } = render({ ...data, page: 1 });
    expect(card.header.title.content).toBe(local.name);
    expect(card.header.subtitle?.content).toBe('本地 Mac');
    expect(project).toBeUndefined();
    expect(actions('projects')).toEqual([['换项目', rev + ':' + token]]);
    expect(actions('chat')).toEqual([5, 6, 7, 8, 9].map(i => [(i === 6 ? '当前 · ' : '') + '调试任务 ' + i, rev + ':' + i]));
    expect(buttons.find(b => b.text.content === '当前 · 调试任务 6').type).toBe('primary');
    expect(actions('page')).toEqual([['上一页', rev + ':0'], ['下一页', rev + ':2']]);
    expect(actions('create')).toEqual([['新会话', rev + ':' + token]]);
    expect(actions('retry')).toEqual([['刷新', rev + ':' + token]]);
    expect(json).not.toMatch(/thread-|不显示预览文本/);
    expect(json).not.toContain(local.cwd);
    expect(render(data).json).toContain('当前 · 调试任务 6');
    const first = render({ ...data, page: 0 });
    expect(first.actions('page')).toEqual([['下一页', first.rev + ':1']]);
    const far = render({ ...data, page: 0, selectedId: 'thread-10' });
    expect(far.actions('page')).toEqual([['定位当前', far.rev + ':2'], ['下一页', far.rev + ':1']]);
    const last = render({ ...data, page: 99 });
    expect(last.actions('chat')).toEqual([['调试任务 10', last.rev + ':10']]);
    expect(last.actions('page')).toEqual([['上一页', last.rev + ':1']]);
  });

  it('groups the visible sessions by calendar day and keeps timestamps separate from actionable titles', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 0, 3, 18, 30));
      const items = sessions(local, 6);
      const dates = [
        new Date(2026, 0, 3, 9, 12), new Date(2026, 0, 3), new Date(2026, 0, 2, 23, 59),
        new Date(2025, 11, 28), new Date(2025, 11, 27, 23, 59), new Date(2025, 11, 26),
      ];
      items.forEach((item, i) => { item.updatedAt = dates[i]!.getTime(); });
      const view = render({ token, sessions: items });
      const elements = view.card.body.elements as any[];
      const groups = elements.filter(e => e.tag === 'div').map(e => e.text.content);
      expect(groups).toEqual(['6 个会话 · 第 1/2 页', '今天', '昨天', '近 7 天', '更早']);
      const rows = elements.filter(e => e.columns?.[0].elements[0].behaviors?.[0].value.cmd === 'panel.chat');
      expect(rows.map(e => e.columns[1].elements[0].text.content)).toEqual(['09:12', '00:00', '1/2', '12/28', '12/27']);
      expect(view.actions('chat')).toEqual(items.slice(0, 5).map((item, i) => [item.name, view.rev + ':' + i]));
      expect(view.json).not.toContain('12/26');
      const next = render({ token, sessions: items, page: 1 });
      expect(next.json).toContain('12/26');
      expect(next.json).not.toMatch(/今天|昨天|近 7 天/);
    } finally { vi.useRealTimers(); }
  });

  it('submits a revision-bound search, filtering by title and preview without changing callback indices', () => {
    const items = sessions(local, 12);
    for (const i of [1, 3, 5, 7, 9]) items[i]!.preview = 'CI failed';
    items[11]!.name = 'Ci 任务';
    items[11]!.status = 'active';
    const filter = '  cI  ';
    const matches = [1, 3, 5, 7, 9, 11];
    expect(matchingSessionIndices(items, filter)).toEqual(matches);
    expect(matchingSessionIndices(items, ' ')).toHaveLength(items.length);
    const view = { token, sessions: items, filter, historyOnly: true };
    const { form, rev, actions, json } = render(view);
    expect(form.name).toBe('find_' + rev);
    const [input, submit] = form.elements[0].columns.map((column: any) => column.elements[0]);
    expect(input).toMatchObject({ tag: 'input', input_type: 'text', name: 'session_query', max_length: 80, required: true });
    expect(submit).toMatchObject({ tag: 'button', name: 'search_' + rev, form_action_type: 'submit' });
    expect(actions('chat').map(([, arg]) => arg)).toEqual(matches.slice(0, sessionPageSize).map(i => rev + ':' + i));
    expect(actions('page')).toEqual([['下一页', rev + ':1']]);
    expect(actions('clear')).toEqual([['清空筛选', rev + ':' + token]]);
    expect(json).toContain('只读 · 找到 6 个会话 · 第 1/2 页');
    expect(json).not.toMatch(/CI failed|panel\.create|thread-|codex_prompt/);
    const next = render({ ...view, page: 1 });
    expect(next.actions('chat')).toEqual([['进行中 · Ci 任务', next.rev + ':11']]);
    expect(next.form.name).not.toBe(form.name);
    const empty = render({ ...view, filter: 'not in this project' });
    expect(empty.json).toContain('未找到匹配会话');
    expect(empty.actions('chat')).toHaveLength(0);
    expect(empty.actions('clear')).toHaveLength(1);
    expect(empty.actions('page')).toHaveLength(0);
  });

  it('scopes remote selections by host, even with identical project names', () => {
    const data = { token: routeToken(remote.cwd), host: remote.hostId, sessions: sessions(remote, 1) };
    const { rev, card, host, project, actions, json } = render(data);
    expect(host).toBeUndefined();
    expect(project).toBeUndefined();
    expect(card.header.title.content).toBe(remote.name);
    expect(card.header.subtitle?.content).toBe(remote.hostId);
    expect(actions('create')).toEqual([['新会话', rev + ':' + data.token]]);
    expect(json).not.toContain(remote.cwd);
    for (const state of [{ fresh: false }, { historyOnly: true }]) {
      const panel = render({ ...data, ...state });
      expect(panel.json).toContain('只读');
      expect(panel.actions('create')).toHaveLength(0);
      expect(panel.actions('chat')).toEqual([['调试任务 0', panel.rev + ':0']]);
      expect(panel.actions('retry')).toEqual([['刷新', panel.rev + ':' + data.token]]);
    }
    const mismatch = render({ ...data, token });
    expect(mismatch.actions('project')).toEqual([[remote.name, mismatch.rev + ':' + data.token]]);
    expect(mismatch.json).not.toMatch(/panel\.(chat|create|grant)|调试任务/);
  });

  it('only offers refresh or switch during loading, disconnects and project changes', () => {
    for (const state of [{ loading: true }, { unavailable: true }, { sessions: sessions(remote, 1) }]) {
      const panel = render({ token, sessions: sessions(local, 3), ...state });
      expect(panel.buttons).toHaveLength(2);
      expect(panel.actions('retry')).toEqual([['刷新', panel.rev + ':' + token]]);
      expect(panel.actions('projects')).toEqual([['换项目', panel.rev + ':' + token]]);
      expect(panel.json).not.toMatch(/调试任务|session_query/);
    }
    const empty = render({ token });
    expect(empty.json).toContain('暂无会话');
    expect(empty.actions('create')).toHaveLength(1);
    expect(empty.actions('page')).toHaveLength(0);
    expect(empty.form).toBeUndefined();
  });

  it('uses short plain labels and never falls back to a path or identifier', () => {
    const [a, b, c] = sessions(local, 3);
    const { actions, json, rev } = render({ token, sessions: [
      { ...a!, name: local.cwd, preview: 'Node.js/TS\n迁移 thread-0 /usr/temp/secret' },
      { ...b!, name: '<at id=all>oc_private_group</at>', preview: 'ssh://user@host/private' },
      { ...c!, name: '🌲'.repeat(500) },
    ] });
    expect(actions('chat')).toEqual([
      ['Node.js/TS 迁移', rev + ':0'], ['未命名会话 2', rev + ':1'], ['🌲'.repeat(37) + '…', rev + ':2'],
    ]);
    expect(json).not.toMatch(/thread-|oc_private_group|<at|ssh:|secret/);
    expect(json).not.toContain(local.cwd);
  });
});
