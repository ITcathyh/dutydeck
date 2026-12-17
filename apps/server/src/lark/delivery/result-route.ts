import type { ConfigRepository } from '@dutydeck/shared';
import type { PersistedLarkCardTask } from '../coordinator/turn-record.js';
import type { LarkCardService, LarkMessageResult } from '../api/client.js';
import { isLarkReplyTargetInvisible, isLarkReplyTargetUnavailable } from '../api/gate.js';
import { matchesLarkForkTopic, verifiedLarkForkRoot } from '../inbox/task-inbox.js';

export type DeliveryTarget = {
  chatId: string; replyMessageId?: string; replyInThread?: boolean; allowReplyFallback?: boolean;
  processCard?: { appId: string; messageId: string; threadId: string; forkTurn?: { taskId: string; turn: number } };
};

export function processReplyCandidate(saved: PersistedLarkCardTask, appId: string) {
  if (saved.app_id === appId && saved.chat_type === 'group' && saved.reply_in_thread
    && saved.thread_id?.trim() && saved.card_message_id?.startsWith('om_')) {
    const forkTurn = saved.thread_id === saved.anchor_message_id && saved.scope_id === `thread:${saved.thread_id}`
      && saved.runtime_task_id && saved.turn ? { taskId: saved.runtime_task_id, turn: saved.turn } : undefined;
    return { processCard: { appId, messageId: saved.card_message_id, threadId: saved.thread_id, ...(forkTurn ? { forkTurn } : {}) } };
  }
}

type Reader = Partial<Pick<LarkCardService, 'getMessage'>>;
async function visibleProcessCard(service: Reader, target: DeliveryTarget, store?: ConfigRepository) {
  const card = target.processCard;
  if (!target.replyInThread || !card || !target.replyMessageId || !service.getMessage || card.messageId === target.replyMessageId) return;
  const message = await service.getMessage(card.messageId).catch(() => undefined);
  if (!message || message.deleted || message.messageType !== 'interactive' || message.messageId !== card.messageId
    || message.chatId !== target.chatId || message.sender?.type !== 'app' || message.sender.id !== card.appId) return;
  if (message.threadId === card.threadId) return card.messageId;
  if (card.forkTurn) {
    const root = await verifiedLarkForkRoot(store, { appId: card.appId, chatId: target.chatId, chatType: 'group', messageId: target.replyMessageId,
      threadId: card.threadId, scopeId: `thread:${target.replyMessageId}`, ...card.forkTurn });
    if (matchesLarkForkTopic(root, message)) return card.messageId;
  }
}

// One destination for all legs, including attachment downgrade and restart. A prior
// attempt may have succeeded even without a receipt, so only the first writer may switch.
export function resultRoute(service: Reader, target: DeliveryTarget, key: string, store?: ConfigRepository) {
  const original = target.replyMessageId;
  const candidate = target.processCard;
  const routeKey = `lark.delivery_claim.route.${key}`;
  const encode = (id: string) => JSON.stringify([target.chatId, original, !!target.replyInThread, candidate?.appId, candidate?.threadId, id]);
  let pinned: string | undefined;
  return async <T extends LarkMessageResult>(reply: (id: string) => Promise<T>, send: () => Promise<T>, warn?: (error: unknown) => void, attachmentMessageId?: string) => {
    if (!original) return send();
    if (target.allowReplyFallback === false) return reply(original);
    const commit = async (id: string) => {
      const receipt = await (id ? reply(id) : send());
      if (receipt.chatId && receipt.chatId !== target.chatId) throw new Error('Lark delivery response destination conflict');
      return receipt;
    };
    if (pinned !== undefined) return commit(pinned);
    const first = 'first:' + encode(original);
    if (store) {
      const saved = await store.get(routeKey);
      if (saved === first && store.compareAndSet) {
        // Fence a concurrent first writer before another attempt can reach the original message.
        if (!await store.compareAndSet(routeKey, first, encode(original))) throw new Error('Lark result route changed');
        pinned = original;
        return commit(pinned);
      }
      if (saved !== undefined && saved !== null) {
        pinned = [original, '', ...(candidate ? [candidate.messageId] : [])].find(id => encode(id) === saved);
        if (pinned === undefined) throw new Error('Lark result route conflict');
        return commit(pinned);
      }
      // A pre-upgrade file receipt alone cannot prove where its body was delivered.
      if (attachmentMessageId) throw new Error('Lark attachment destination unverified');
      if (store.compareAndSet) {
        if (!await store.compareAndSet(routeKey, undefined, first)) throw new Error('Lark result route already claimed');
      } else await store.set(routeKey, encode(original));
    }
    pinned = original;
    try { return await commit(original); }
    catch (error) {
      if (!isLarkReplyTargetUnavailable(error)) throw error;
      const next = isLarkReplyTargetInvisible(error) ? await visibleProcessCard(service, target, store) ?? '' : '';
      if (store?.compareAndSet) {
        if (!await store.compareAndSet(routeKey, first, encode(next))) throw new Error('Lark result route changed');
      } else if (store) await store.set(routeKey, encode(next));
      pinned = next;
      if (!next) warn?.(error);
      return commit(next);
    }
  };
}
