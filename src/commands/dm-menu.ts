import { randomBytes } from 'node:crypto';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { displayText } from '../card/chat-panel';
import { routeToken } from '../project/routes';
import type { Project } from '../project/types';
import { dmModelFor } from './dm-model';
import type { CommandContext } from './index';

const labels = {
  projects: '切换项目', sessions: '切换会话', new: '新会话',
  history: '对话历史', tasks: '任务记录', model: '模型设置',
} as const;
type Action = keyof typeof labels;

interface Menu {
  owner: string;
  chat: string;
  route: string;
  version?: symbol;
  grant?: symbol;
  session?: string;
  revision: string;
  messageId?: string;
}
const menus = new WeakMap<LarkChannel, Menu>();

/** The owner can open a fresh menu without modifying the answer it came from. */
export async function openDmMenu(ctx: CommandContext, project: Project) {
  const { channel, workspaces, sessions, scope } = ctx;
  const { cwd } = project;
  const menu: Menu = {
    owner: ctx.msg.senderId, chat: scope, route: routeToken(cwd),
    version: workspaces.selectionVersion(scope), grant: workspaces.remoteGrant(scope, cwd),
    session: sessions.resumeFor(scope, cwd), revision: randomBytes(8).toString('hex'),
  };
  menus.set(channel, menu);
  const hidden = [cwd, project.projectKey, menu.session];
  const host = project.hostId && project.hostId !== 'local' ? project.hostId : '本地 Mac';
  const model = dmModelFor(workspaces, scope, cwd)?.label ?? '跟随 Codex';
  const plain = (content: string) => ({ tag: 'plain_text', content });
  const note = (content: string) => ({ tag: 'div', text: { ...plain(content), text_size: 'notation', text_color: 'grey' } });
  const row = (...actions: Action[]) => ({
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small',
    columns: actions.map(action => ({
      tag: 'column', width: 'weighted', weight: 1,
      elements: [{
        tag: 'button', text: plain(labels[action]), width: 'fill', type: action === 'new' ? 'primary' : 'default',
        behaviors: [{ type: 'callback', value: { cmd: 'dm.menu', arg: menu.revision + ' ' + action } }],
      }],
    })),
  });
  const elements = [
    { tag: 'div', text: plain(displayText(host, hidden, 18) + ' · ' + (displayText(project.name, hidden, 32) || '当前项目')) },
    note('模型 · ' + displayText(model, hidden, 42)),
    row('projects', 'sessions', 'new'),
    menu.session ? row('history', 'tasks', 'model') : row('tasks', 'model'),
    note('直接发消息继续。发「网页」打开网页版。'),
  ];
  const card = {
    schema: '2.0', config: { update_multi: true, enable_forward: false, summary: { content: '青鸟 · 会话菜单' } },
    body: { vertical_spacing: 'small', elements },
  };
  menu.messageId = (await channel.send(scope, { card })).messageId;
}

/** Consume a single click. A stale menu must never reset a different thread. */
export function takeDmAction(ctx: CommandContext, project: Project, args: string): Action | undefined {
  const { channel, workspaces, sessions, scope, msg } = ctx;
  const menu = menus.get(channel);
  const [revision, action, extra] = args.split(' ');
  if (!ctx.fromCardAction || !menu || !menu.messageId || menu.messageId !== msg.messageId ||
      menu.revision !== revision || !action || extra !== undefined || !Object.hasOwn(labels, action) ||
      menu.owner !== msg.senderId || menu.chat !== scope || menu.route !== routeToken(project.cwd) ||
      menu.version !== workspaces.selectionVersion(scope) || menu.grant !== workspaces.remoteGrant(scope, project.cwd) ||
      menu.session !== sessions.resumeFor(scope, project.cwd) || (action === 'history' && !menu.session)) return;
  menus.delete(channel);
  return action as Action;
}
