import type { AgentModel } from '../types';

// Both identifiers come from the server. Never copy an arbitrary model
// object, public description, or capability map into a card or turn request.
function modelId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,127}$/.test(value);
}

function effortId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
}

export function visibleModel(entry: unknown): AgentModel | undefined {
  if (!entry || typeof entry !== 'object') return;
  const item = entry as Record<string, unknown>;
  if (!modelId(item.model) || item.hidden) return;
  const display = typeof item.displayName === 'string' ? item.displayName.trim() : '';
  const displayName = display && display.length <= 80 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/u.test(display)
    ? display : item.model;
  const efforts = new Set<string>();
  if (Array.isArray(item.supportedReasoningEfforts)) {
    for (const option of item.supportedReasoningEfforts) {
      if (effortId(option?.reasoningEffort)) efforts.add(option.reasoningEffort);
    }
  }
  const fallback = item.defaultReasoningEffort;
  return {
    model: item.model, displayName, isDefault: item.isDefault === true, efforts: [...efforts],
    ...(effortId(fallback) && efforts.has(fallback) ? { defaultEffort: fallback } : {}),
  };
}

export function turnModel(model: unknown, effort: unknown) {
  if (model === undefined && effort === undefined) return {};
  if (!modelId(model) || (effort !== undefined && !effortId(effort)))
    throw new Error('模型或推理强度无效，请重新选择。');
  return { model, ...(effort !== undefined ? { effort } : {}) };
}
