import { randomBytes } from 'node:crypto';
import type { AgentModel } from '../agent/types';
import { displayText } from './chat-panel';

export type ModelAction =
  | { kind: 'refresh' }
  | { kind: 'list'; page?: number; model?: AgentModel }
  | { kind: 'apply'; model?: AgentModel; effort?: string };

const efforts = new Map(Object.entries({
  none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', ultra: '超高',
}));
const effortName = (effort: string) => efforts.get(effort) ?? effort;
const plain = (content: string) => ({ tag: 'plain_text', content });
const caption = (content: string) => ({ tag: 'div', text: { ...plain(content), text_size: 'notation', text_color: 'grey' } });
const pageSize = 5;

// Names originate on the selected host. Use plain text only, including in
// button labels, and keep the full identifiers on the bridge.
export function modelLabel(model: AgentModel, effort?: string) {
  return (displayText(model.displayName, [], 32) || '未命名模型') + (effort ? ' · ' + effortName(effort) : '');
}

export function dmModelCard(input: {
  route: string; host: string; project: string; models: AgentModel[];
  selected?: { model: string; effort?: string; label: string };
  action: ModelAction; unavailable?: boolean; loading?: boolean;
}) {
  const { route, selected, models, action } = input;
  const revision = randomBytes(9).toString('base64url');
  const actions = new Map<string, ModelAction>();
  function button(label: string, next: ModelAction, checked = false, type = 'default') {
    const arg = revision + ':' + actions.size;
    actions.set(arg, next);
    return {
      tag: 'button', width: 'fill', text: plain((checked ? '✓  ' : '') + label),
      type: checked ? 'primary' : type,
      behaviors: [{ type: 'callback', value: { cmd: 'model.select', route, arg } }],
    };
  }
  const host = input.host === 'local' ? '本地 Mac' : displayText(input.host, [], 18);
  const location = host + ' · ' + (displayText(input.project, [], 32) || '当前项目');
  const elements: object[] = [];
  let title = '选择模型';
  if (input.loading) {
    elements.push(caption('正在读取此主机的可用模型…'));
  } else if (action.kind === 'apply') {
    title = selected?.label ?? '跟随 Codex';
    elements.push(caption('仅用于本项目的飞书私聊。青鸟重启后恢复默认。'),
      button('重新选择', { kind: 'refresh' }, false, 'primary_text'));
  } else {
    const model = action.kind === 'list' ? action.model : undefined;
    const options = model ? model.efforts : models;
    const active = model ? model.efforts.findIndex(value => value === selected?.effort && model.model === selected.model)
      : models.findIndex(item => item.model === selected?.model);
    const pages = Math.max(1, Math.ceil(options.length / pageSize));
    const page = action.kind === 'list' && action.page !== undefined ? action.page : Math.max(0, Math.floor(active / pageSize));
    const start = page * pageSize;
    if (model) {
      title = '推理强度 · ' + modelLabel(model);
      elements.push(button('跟随模型', { kind: 'apply', model }, selected?.model === model.model && !selected.effort));
      for (const effort of model.efforts.slice(start, start + pageSize)) {
        const label = effortName(effort) + (effort === model.defaultEffort ? ' · 默认' : '');
        elements.push(button(label, { kind: 'apply', model, effort }, selected?.model === model.model && selected.effort === effort));
      }
    } else {
      elements.push(button('跟随 Codex', { kind: 'apply' }, !selected));
      for (const item of models.slice(start, start + pageSize)) {
        elements.push(button(modelLabel(item) + (item.efforts.length ? '  ›' : ''),
          { kind: item.efforts.length ? 'list' : 'apply', model: item }, selected?.model === item.model));
      }
      if (!models.length) elements.push(caption(input.unavailable ? '暂时无法读取此主机的模型。' : '此主机未提供其他模型。'),
        button('重新读取', { kind: 'refresh' }, false, 'primary_text'));
    }
    if (pages > 1) {
      const columns = [page > 0 && button('上一页', { kind: 'list', model, page: page - 1 }),
        caption(`${page + 1} / ${pages}`),
        page + 1 < pages && button('下一页', { kind: 'list', model, page: page + 1 })].filter(Boolean);
      elements.push({ tag: 'column_set', flex_mode: 'none', columns: columns.map(column => ({
        tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [column],
      })) });
    }
    if (model) elements.push(button('返回模型', { kind: 'list', page: Math.floor(models.indexOf(model) / pageSize) }, false, 'primary_text'));
  }
  return { actions, card: {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false, summary: { content: 'Codex 模型' } },
    header: { template: 'default', title: plain(title), subtitle: plain(location) },
    body: { direction: 'vertical', vertical_spacing: 'small', elements },
  } };
}
