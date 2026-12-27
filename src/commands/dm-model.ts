import { agentForRoute } from '../agent/codex/for-route';
import { turnModel } from '../agent/codex/models';
import type { AgentAdapter, AgentModel } from '../agent/types';
import { dmModelCard, modelLabel, type ModelAction } from '../card/dm-model';
import { isProjectAllowed } from '../config/schema';
import { requireOwner } from '../private-test';
import { hostForRoute, keyForRoute, refreshRemoteProjects, requireRoute, routeToken } from '../project/routes';
import type { WorkspaceStore } from '../workspace/store';
import type { CommandContext } from './index';

type Choice = Readonly<{ model: string; effort?: string; label: string }>;
type Menu = {
  scope: string; owner: string; cwd: string; route: string; version?: symbol; grant?: symbol; session?: string;
  messageId?: string; models: AgentModel[]; actions: Map<string, ModelAction>;
};

// Each private bridge has one owner DM. A menu belongs to one selection,
// whereas the preference survives a new thread in the same project.
const menus = new WeakMap<WorkspaceStore, Menu>();
const choices = new WeakMap<WorkspaceStore, Map<string, Choice>>();
const choiceKey = (scope: string, cwd: string) => JSON.stringify([scope, cwd, routeToken(cwd)]);

export function dmModelFor(store: WorkspaceStore, scope: string, cwd: string) {
  return choices.get(store)?.get(choiceKey(scope, cwd));
}

// CodexAdapter checks explicit efforts and SSH model overrides again on
// the writer connection. Local model-only overrides normally come from
// config, so DM picks need this additional check before launching a turn.
export async function validateDmModel(agent: AgentAdapter, cwd: string, choice?: Choice) {
  if (!choice) return;
  turnModel(choice.model, choice.effort);
  if (choice.effort || hostForRoute(cwd) !== 'local') return;
  const models = await agent.listModels?.(cwd).catch(() => undefined);
  if (!models?.some(item => item.model === choice.model))
    throw new Error('所选模型已不可用，请发送「模型」重新选择，或改为跟随 Codex。');
}

function ownerDm(ctx: CommandContext) {
  return ctx.chatMode === 'p2p' && ctx.msg.chatType === 'p2p' && !ctx.msg.threadId &&
    ctx.scope === ctx.msg.chatId && !ctx.projectBindings?.findProjectByChat(ctx.scope) &&
    ctx.msg.senderId === requireOwner(ctx.controls.cfg);
}

function busy(ctx: CommandContext) {
  return ctx.activeRuns.has(ctx.scope) || (ctx.pending && !ctx.pending.idle(ctx.scope));
}

function current(ctx: CommandContext, menu: Menu) {
  const { scope, owner, cwd, route, grant, version } = menu;
  const store = ctx.workspaces;
  return menus.get(store) === menu && ownerDm(ctx) && owner === ctx.msg.senderId &&
    scope === ctx.scope && !busy(ctx) && !store.isBrowsing(scope) && store.cwdFor(scope) === cwd &&
    version === store.selectionVersion(scope) && menu.session === ctx.sessions.resumeFor(scope, cwd) &&
    requireRoute(cwd) === cwd && routeToken(cwd) === route &&
    (store.selectedHost(scope) ?? 'local') === hostForRoute(cwd) &&
    (hostForRoute(cwd) === 'local' || (!!grant && grant === store.remoteGrant(scope, cwd))) &&
    isProjectAllowed(ctx.controls.cfg, keyForRoute(cwd), owner);
}

const chooseProject = '请先从「项目」中打开可用的会话，或点「新会话」。';
const expired = '这张模型卡已失效，请重新发送「模型」。';

export async function handleDmModel(ctx: CommandContext, args: string, replaceMenu = false): Promise<void> {
  if (!ownerDm(ctx)) return;
  const { workspaces: store, scope, msg, channel } = ctx;
  const reply = async (markdown: string) => {
    if (ownerDm(ctx)) await channel.send(scope, { markdown });
  };
  if (busy(ctx)) return reply('当前任务结束后即可切换模型。');
  const cwd = store.cwdFor(scope);
  if (!cwd || store.isBrowsing(scope)) return reply(chooseProject);
  const host = store.selectedHost(scope) ?? 'local';
  if (host !== 'local' && (!refreshRemoteProjects() || !store.remoteEnabled(scope, cwd))) return reply(chooseProject);
  const route = routeToken(cwd);
  if (ctx.fromCardAction && ctx.cardRoute !== route) return reply(expired);
  let menu: Menu;
  let action: ModelAction;
  if (args) {
    const prior = menus.get(store);
    const selected = args.startsWith('select ') && prior?.actions.get(args.slice(7));
    if (!ctx.fromCardAction || !prior || !selected || prior.messageId !== msg.messageId || !current(ctx, prior))
      return reply(expired);
    // Consume the whole revision before yielding to an ACK or network read.
    menu = { ...prior, actions: new Map() };
    action = selected;
  } else {
    menu = {
      scope, cwd, route, owner: msg.senderId, version: store.selectionVersion(scope),
      grant: store.remoteGrant(scope, cwd), session: ctx.sessions.resumeFor(scope, cwd), models: [], actions: new Map(),
      messageId: replaceMenu && ctx.fromCardAction ? msg.messageId : undefined,
    };
    action = { kind: 'refresh' };
  }
  menus.set(store, menu);
  const delay = (ctx.editAfter ?? 0) - Date.now();
  if (menu.messageId && delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay));
  if (!current(ctx, menu)) return;
  const key = keyForRoute(cwd);
  const project = await ctx.projectCatalog?.get(key);
  if (!project || project.pending || project.projectKey !== key || project.cwd !== cwd ||
      (project.hostId ?? 'local') !== host) return reply(chooseProject);
  if (!current(ctx, menu)) return;
  let unavailable = false;
  const render = async (loading = false) => {
    if (!current(ctx, menu)) return;
    const { card, actions } = dmModelCard({
      action, models: menu.models, selected: dmModelFor(store, scope, cwd),
      route, host, project: project.name, unavailable, loading,
    });
    if (menu.messageId) {
      try {
        await channel.updateCard(menu.messageId, card);
      } catch {
        if (!current(ctx, menu)) return;
        menu.messageId = undefined;
      }
    }
    if (!menu.messageId) menu.messageId = (await channel.send(scope, { card }))?.messageId;
    menu.actions = actions;
  };
  if (action.kind === 'refresh') {
    const read = async () => {
      const agent = agentForRoute(ctx.agent, cwd);
      if (!agent.listModels || (host !== 'local' && agent === ctx.agent)) throw Error('无法连接主机');
      return agent.listModels(cwd);
    };
    const catalog = read().catch(() => {
      unavailable = true;
      return [];
    });
    // A cold SSH connection can take seconds. Fast hosts skip the loading
    // frame, slow hosts reuse its message for the completed picker.
    let timer: NodeJS.Timeout | undefined;
    const fast = await Promise.race([catalog, new Promise<void>(resolve => {
      timer = setTimeout(resolve, 650);
    })]);
    clearTimeout(timer);
    if (!fast) await render(true);
    menu.models = await catalog;
  } else if (action.kind === 'apply') {
    const { model, effort } = action;
    const id = choiceKey(scope, cwd);
    if (model) {
      turnModel(model.model, effort);
      const saved = choices.get(store) ?? new Map<string, Choice>();
      saved.set(id, Object.freeze({ model: model.model, effort, label: modelLabel(model, effort) }));
      choices.set(store, saved);
    } else choices.get(store)?.delete(id);
  }
  await render();
}
