import type { FollowupAction } from '../../followup/patrol.js';
import type { CallbackHandler } from './button-context.js';

const actions = new Set<string>(['start', 'keep', 'done', 'drop', 'claim', 'reopen', 'record', 'skip', 'mute'] satisfies FollowupAction[]);

export const followup: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  const { dutydeck_followup: action, card, entry, form_value } = workflow;
  if (typeof action !== 'string' || !actions.has(action) || typeof card !== 'string' || !ctx.followups || !ctx.reconcileConfig) return { type: 'error', content: '这张卡片已失效。' };
  const form = form_value && typeof form_value === 'object' ? form_value as Record<string, unknown> : {};
  // 日期选择器回传「2026-01-02 +0800」，只取日期。
  const due = typeof form.due === 'string' ? form.due.trim().split(' ')[0] : undefined;
  return ctx.followups.act(ctx.reconcileConfig.appId, { action: action as FollowupAction, cardId: card, ...(typeof entry === 'string' ? { entryId: entry } : {}),
    ...(due ? { dueDate: due } : {}), ...(typeof form.priority === 'string' && form.priority ? { priority: form.priority } : {}) }, operatorOpenId, context);
};
