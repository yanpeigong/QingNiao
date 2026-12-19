import { describe, expect, it } from 'vitest';
import { PROJECT_ROOTS } from '../private-test';
import { HOSTS, remoteProjects, routeToken } from '../project/routes';
import type { Project, SessionSummary } from '../project/types';
import { chatPanel, type ChatPanelData } from './chat-panel';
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
  const buttons = elements.flatMap(e => e.tag === 'button' ? [e]
    : e.tag === 'column_set' ? e.columns.flatMap((c: any) => c.elements) : []);
  function actions(cmd: string) {
    return buttons.filter(b => b.behaviors[0].value.cmd === 'panel.' + cmd)
      .map(b => [b.text.content, b.behaviors[0].value.arg]);
  }
  for (const b of buttons) {
    expect(b.text.tag).toBe('plain_text');
    expect(b.behaviors).toEqual([{
      type: 'callback', value: { cmd: expect.stringMatching(/^panel\.(chat|page|create|retry|grant)$/),
        arg: expect.stringMatching('^' + rev + ':'), revision: rev },
    }]);
  }
  return { rev, card, grantable, buttons, actions, json: JSON.stringify(card),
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
    expect(prompt.project.options[0].text.content).toContain('待授权');
    expect(prompt.grantable).toBe(true);
    expect(prompt.card.body.elements).toContainEqual({ tag: 'div', text: { tag: 'plain_text',
      content: '主机　' + (host === 'local' ? '本地 Mac' : host) + '\n目录　' + root } });
    expect(prompt.buttons).toHaveLength(1);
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

  it('starts with the two scoped selectors, without group actions or stale conversations', () => {
    const { card, buttons, rev, host, project, json } = render({ sessions: sessions(local, 2) });
    expect(card).toMatchObject({
      schema: '2.0', config: { enable_forward: false, summary: { content: 'Codex 项目面板' } },
      header: { template: 'blue', title: { content: 'Codex 项目面板' } },
    });
    expect(host.initial_option).toBe(rev + ':local');
    expect(host.options[0].text.content).toBe('本地 Mac（1 个项目）');
    expect(host.options[1].text.content).toBe(remote.hostId + '（1 个项目）');
    expect(project.initial_option).toBeUndefined();
    expect(project.options).toEqual([{ text: { tag: 'plain_text', content: local.name }, value: rev + ':' + token }]);
    for (const [kind, selector] of [['host', host], ['project', project]]) {
      expect(selector.behaviors[0].value).toEqual({ revision: rev, cmd: 'panel.' + kind, arg: rev + ':' });
    }
    expect(json).not.toMatch(/oc_private_group|调试任务|项目群|已建群|私聊使用|open_url/);
    expect(buttons).toHaveLength(0);
    expect(render().rev).not.toBe(rev);
  });

  it('preserves absolute session indexes, paging targets and the selected thread', () => {
    const data = { token, sessions: sessions(local, 11), selectedId: 'thread-6' };
    const { rev, buttons, actions, project, card, json } = render({ ...data, page: 1 });
    expect(card.header.title.content).toBe('本地 Mac · 示例项目');
    expect(project.initial_option).toBe(rev + ':' + token);
    expect(actions('chat')).toEqual([5, 6, 7, 8, 9].map(i => ['调试任务 ' + i, rev + ':' + i]));
    expect(buttons.find(b => b.text.content === '调试任务 6').type).toBe('primary');
    expect(actions('page')).toEqual([['上一页', rev + ':0'], ['下一页', rev + ':2']]);
    expect(actions('create')).toEqual([['新会话', rev + ':' + token]]);
    expect(actions('retry')).toEqual([['刷新', rev + ':' + token]]);
    expect(json).not.toMatch(/thread-|不显示预览文本/);
    expect(json).not.toContain(local.cwd);
    const first = render(data);
    expect(first.actions('page')).toEqual([['下一页', first.rev + ':1']]);
    const last = render({ ...data, page: 99 });
    expect(last.actions('chat')).toEqual([['调试任务 10', last.rev + ':10']]);
    expect(last.actions('page')).toEqual([['上一页', last.rev + ':1']]);
  });

  it('scopes remote selections by host, even with identical project names', () => {
    const data = { token: routeToken(remote.cwd), host: remote.hostId, sessions: sessions(remote, 1) };
    const { rev, card, host, project, actions, json } = render(data);
    expect(host.initial_option).toBe(rev + ':' + remote.hostId);
    expect(project.initial_option).toBe(rev + ':' + data.token);
    expect(project.options).toHaveLength(1);
    expect(card.header.title.content).toBe(remote.hostId + ' · 示例项目');
    expect(actions('create')).toEqual([['新会话', rev + ':' + data.token]]);
    expect(json).not.toContain(remote.cwd);
    for (const state of [{ fresh: false }, { historyOnly: true }]) {
      const panel = render({ ...data, ...state });
      expect(panel.json).toContain('只读');
      expect(panel.actions('create')).toHaveLength(0);
      expect(panel.actions('chat')).toEqual([['调试任务 0', panel.rev + ':0']]);
      expect(panel.actions('retry')).toEqual([['刷新', panel.rev + ':' + data.token]]);
    }
    expect(render({ ...data, token }).buttons).toHaveLength(0);
  });

  it('only offers retry during loading, disconnects and project changes', () => {
    for (const state of [{ loading: true }, { unavailable: true }, { sessions: sessions(remote, 1) }]) {
      const panel = render({ token, sessions: sessions(local, 3), ...state });
      expect(panel.buttons).toHaveLength(1);
      expect(panel.actions('retry')).toEqual([['刷新', panel.rev + ':' + token]]);
      expect(panel.json).not.toContain('调试任务');
    }
    const empty = render({ token });
    expect(empty.json).toContain('暂无会话');
    expect(empty.actions('create')).toHaveLength(1);
    expect(empty.actions('page')).toHaveLength(0);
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
