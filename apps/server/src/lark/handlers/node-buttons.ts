import type { NodeChatAction } from '../../nodes/chat-tasks.js';
import type { CallbackHandler } from './button-context.js';

const actions = new Set<string>(['machines', 'pick', 'submit', 'cancel', 'stop', 'approve', 'reject', 'answer'] satisfies NodeChatAction['action'][]);
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const index = (value: unknown) => typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : undefined;

export const nodeTask: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  const { dutydeck_node: action, task, form_value } = workflow;
  if (typeof action !== 'string' || !actions.has(action) || typeof task !== 'string' || !ctx.nodeTasks || !ctx.reconcileConfig) return { type: 'error', content: '这张卡片已失效。' };
  const form = form_value && typeof form_value === 'object' ? form_value as Record<string, unknown> : {};
  return ctx.nodeTasks.act(ctx.reconcileConfig.appId, { action: action as NodeChatAction['action'], taskId: task, nodeId: text(workflow.node), waitId: text(workflow.wait_id), choice: index(workflow.choice),
    directory: index(form.directory), agent: index(form.agent), prompt: text(form.prompt), formVersion: Number(workflow.form ?? NaN), waitForNode: workflow.wait === '1' }, operatorOpenId, context);
};
