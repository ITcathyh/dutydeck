import type { TeamMemoryDigestAction } from '../../team-memory/digest.js';
import type { CallbackHandler } from './button-context.js';

const actions = new Set<string>(['confirm', 'reject', 'keep', 'drop'] satisfies TeamMemoryDigestAction[]);

export const teamMemory: CallbackHandler = async (ctx, { workflow, operatorOpenId }) => {
  const { dutydeck_team_memory: action, digest, number, expected } = workflow;
  if (typeof action !== 'string' || !actions.has(action) || typeof digest !== 'string' || typeof number !== 'number' || !expected || typeof expected !== 'object' || !ctx.teamMemory || !ctx.reconcileConfig) return { type: 'error', content: '这张卡片已失效。' };
  return ctx.teamMemory.digests.act(ctx.reconcileConfig.appId, { digestId: digest, action: action as TeamMemoryDigestAction, number, expected: expected as Record<number, number> }, operatorOpenId);
};
