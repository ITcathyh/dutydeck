import type { LarkConclusions } from '../conclusions/service.js';
import { conclusionCitation, recordConclusionReferences } from '../conclusions/references.js';
import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import type { AgentToolsWriterContext } from './tool-types.js';

const note = '旧结论可能已经过时，先核对现在的情况再参考。答复里用到哪条就照抄它的 citation，写明日期和群名。只包含当前聊天能看到的结论，没查到不代表以前没处理过。';

/** history recall：按关键词查以前的结论。能看到什么由 LarkConclusions 按当前聊天和本轮发起人判断。 */
export async function recallConclusions(ctx: AgentToolsWriterContext, conclusions: Pick<LarkConclusions, 'search'> | undefined, token: string | undefined, input: { query?: string; limit?: number }) {
  const context = await ctx.context(token, 'group_tools.read');
  const query = input.query?.trim(), limit = input.limit ?? 5;
  if (!query || query.length > 200) throw new AgentGroupToolError('HISTORY_RECALL_QUERY_INVALID', '请给出 1 到 200 个字的关键词。', 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new AgentGroupToolError('HISTORY_RECALL_LIMIT_INVALID', 'limit 要是 1 到 10 的整数。', 400);
  if (!conclusions) throw new AgentGroupToolError('HISTORY_UNAVAILABLE', '当前服务未接入历史结论。', 503);
  const turn = ctx.capabilities.requestTurn(context.sessionId);
  const requester = turn?.actorId?.startsWith('ou_') ? turn.actorId : undefined;
  const found = await conclusions.search(context.appId, { chatId: context.chatId, group: context.chatType === 'group', ...(requester ? { requester } : {}) }, query, limit);
  // 现查期间这一轮可能已经结束或失去授权，交付前再核对一次。
  await ctx.context(token, 'group_tools.read');
  if (turn && found.length) await recordConclusionReferences(ctx.configs, turn.taskId, found, requester);
  return { query, conclusions: found.map(({ chatId: _chatId, summary, title, ...item }) => ({ ...item, question: title, conclusion: summary, citation: conclusionCitation(item) })), note };
}
