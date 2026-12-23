import { processReplyCandidate } from '../delivery/result-route.js';
import { planTaskOf } from '../../tasks/plan-mode.js';
import { larkFallbackNoteElements, larkFallbackNoteForChat } from '../session/agent-fallback.js';
import { isBotSenderType } from '../../bots/card-mentions.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import { larkNotice } from '../../bots/notify-tier.js';
import { persistedMessageAnchor, persistedReplyTarget } from './persisted-card-task.js';
import { larkCompletionReactionOnly, larkResultKey, larkSilentResultAnchor } from '../delivery/result-delivery.js';
import { larkTaskAgentGuid } from '../inbox/task-agent.js';
import type { PersistedLarkCardTask } from './turn-record.js';

export type TerminalState = 'completed' | 'failed' | 'interrupted' | 'cancelled';
type TerminalFacts = {
  state: TerminalState; agentName?: string; now: number; explicit?: boolean; quiet?: boolean; hasReport?: boolean; steered?: boolean;
  interruptedByUser?: boolean; receiptOnly?: boolean; resultDue?: boolean;
  /** 群此刻是不许响应的外部群：不发结果，过程卡收尾时也不带内容。 */
  withheld?: boolean;
};

/** Both executors use the effective group settings and the same visible message anchor. */
export function planTerminalDelivery(record: PersistedLarkCardTask, messageId: string, config: StoredLarkConfig, facts: TerminalFacts) {
  const completed = facts.state === 'completed';
  const delivered = record.final_delivery_state === 'reaction' || record.final_delivery_state === 'delivered' && Boolean(record.final_message_id);
  const reactionOnly = completed && !facts.explicit && !facts.hasReport && !record.fallback_note && larkCompletionReactionOnly(config, record.prompt, messageId);
  const kind = facts.quiet ? 'quiet' : delivered ? 'delivered' : facts.receiptOnly ? 'receipt_only'
    : facts.resultDue === false || record.final_delivery_state === 'failed' ? 'wait' : reactionOnly ? 'reaction' : facts.withheld ? 'withheld' : 'result';
  const resultAnchor = record.card_message_id ?? larkSilentResultAnchor(messageId, record.turn);
  const anchor = persistedMessageAnchor(record, messageId);
  const mention = larkNotice('result', config, {
    chatType: record.chat_type, senderType: record.sender_type, senderOpenId: record.sender_open_id
  }, facts.now).mention;
  const reaction = kind === 'reaction' || kind === 'result' && facts.state !== 'cancelled' && !facts.interruptedByUser && !larkTaskAgentGuid(messageId)
    ? { appId: record.app_id, messageId: anchor, completed } : undefined;
  return {
    kind, reaction, ...(facts.withheld ? { processElements: [{ tag: 'markdown', element_id: 'external_group', content: '这个群现在有其他租户的成员，按当前设置，过程和结果不在这里显示。' }] } : {}), resultOptions: { state: facts.state, agentName: facts.agentName, chatType: record.chat_type ?? 'group' },
    target: record.anchor_message_id !== undefined && record.chat_type === 'p2p' ? { chatId: record.chat_id } : { ...persistedReplyTarget(record), ...processReplyCandidate(record, config.appId) },
    closeProcess: Boolean(record.card_message_id) && !record.progress_frozen,
    resultFollows: !(completed && config.completionReactionOnly) && (kind === 'result' || kind === 'delivered' && record.final_delivery_state === 'delivered'),
    key: larkResultKey(record.retry_attempt_id ? `retry:${resultAnchor}:${record.retry_attempt_id}` : resultAnchor),
    mention, mentionElements: mention ? [{ tag: 'markdown', element_id: 'group_mention', content: mention }] : [],
    fallbackElements: larkFallbackNoteElements(larkFallbackNoteForChat(record.fallback_note, record.chat_type ?? 'group')),
    polish: completed && !facts.explicit && !facts.steered && planTaskOf(record.prompt) === undefined && !isBotSenderType(record.sender_type)
  };
}
