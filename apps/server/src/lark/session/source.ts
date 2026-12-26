import { parseLarkSourceId, type Session, type SessionSourceContext } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { readLarkConfig } from '../../bots/config.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { parseCardFields } from '../coordinator/persisted-card-task.js';
import type { LarkRoutesOptions } from '../listener/routes.js';
import { createLarkCardService, type LarkCardService } from '../api/client.js';
import { listSessionCards } from './card-mappings.js';
import { larkChatUrl } from '../cards/detail-link.js';

type SourceOptions = Pick<LarkRoutesOptions, 'cardMappings' | 'config' | 'service' | 'env' | 'fetcher'>;

export function createLarkSessionSourceResolver(options: SourceOptions) {
  const cache = new Map<string, { until: number; value: Promise<SessionSourceContext | undefined> }>();
  return async (session: Session): Promise<SessionSourceContext | undefined> => {
    if (session.source !== 'lark') return undefined;
    const { appId, chatId, chatType, scope } = parseLarkSourceId(session.sourceId);
    if (!appId || !chatId || (chatType !== 'group' && chatType !== 'p2p')) return undefined;
    const key = `${session.id}:${session.sourceId}`;
    const cached = cache.get(key);
    if (cached && cached.until > Date.now()) return cached.value;
    const resolve = async () => {
      const bot = await readLarkConfig(options.config, appId).catch(() => undefined);
      const chatUrl = larkChatUrl(chatId, undefined, bot?.brand);
      const channel = `lark-card:${appId}`;
      const rows = options.cardMappings ? await listSessionCards(options.cardMappings, channel, session.id, 'oldest').catch(() => []) : [];
      let origin: { mapping: typeof rows[number]; saved: NonNullable<ReturnType<typeof parseCardFields>> } | undefined;
      for (const mapping of rows) {
        if (mapping.channel !== channel) continue;
        try {
          const saved = parseCardFields(mapping.extra);
          if (saved?.app_id && saved.app_id !== appId || saved?.chat_id && saved.chat_id !== chatId) continue;
          if (saved?.app_id === appId && saved.chat_id === chatId) origin = { mapping, saved };
        } catch { /* A broken earliest origin must not promote a later follow-up to the original request. */ }
        break;
      }
      const saved = origin?.saved;
      const scopedActor = scope[0] === 'user' && scope[1]?.startsWith('ou_') ? scope[1] : undefined;
      const storedActor = (saved?.turn ?? 1) <= 1 ? saved?.sender_open_id?.trim() : undefined;
      const actor = storedActor || scopedActor;
      const actorType = actor && actor === storedActor && saved?.sender_type
        ? isBotSenderType(saved.sender_type) ? 'bot' as const : saved.sender_type === 'user' ? 'user' as const : undefined : undefined;
      const context: SessionSourceContext = {
        channel: 'lark', chat: { id: chatId, name: chatType === 'p2p' ? '私聊' : chatId, type: chatType, url: chatUrl },
        ...(actor ? { initiator: { id: actor, name: actor, ...(actorType ? { type: actorType } : {}) } } : {}),
        originAvailable: Boolean(origin)
      };
      const topic = (threadId: string) => ({
        id: threadId, title: '打开来源话题', url: larkChatUrl(chatId, threadId, bot?.brand)
      });
      const threadId = saved?.thread_id?.trim() || (scope[0] === 'thread' && scope[1]?.startsWith('omt_') ? scope[1] : undefined);
      if (threadId) context.topic = topic(threadId);
      const signal = AbortSignal.timeout(2_000);
      const fetcher: typeof fetch = (input, init) => (options.fetcher ?? globalThis.fetch)(input, {
        ...init, signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])])
      });
      const client: LarkCardService | undefined = options.service ?? (bot ? createLarkCardService(options.env ?? process.env, fetcher, bot) : undefined);
      if (!client) return context;
      // Each completed read survives the overall deadline; return a snapshot so late reads cannot mutate it.
      const enrich = async () => {
        const readInitiator = async () => {
          const messageId = origin?.mapping.externalId.startsWith('om_') ? origin.mapping.externalId : saved?.reply_message_id?.trim();
          const message = messageId?.startsWith('om_') ? await client.getMessage(messageId).catch(() => undefined) : undefined;
          if (message && message.chatId === chatId && message.messageId === messageId) {
            const sender = message.sender;
            if (sender.id?.startsWith('ou_') && (!sender.idType || sender.idType === 'open_id')) {
              const type = isBotSenderType(sender.type) ? 'bot' : sender.type === 'user' ? 'user'
                : context.initiator?.id === sender.id ? context.initiator.type : undefined;
              context.initiator = { id: sender.id, name: sender.name?.trim() || sender.id, ...(type ? { type } : {}) };
            }
            if (!context.topic && message.threadId) context.topic = topic(message.threadId);
          }
          const initiator = context.initiator;
          if (initiator?.type === 'user') {
            const user = await client.getContactUser(initiator.id, 'open_id').catch(() => undefined);
            if (user?.openId === initiator.id && user.name?.trim()) initiator.name = user.name.trim();
          }
        };
        await Promise.all([
          chatType === 'group' ? client.getChatPreflightInfo(chatId).then(chat => { if (chat.name?.trim()) context.chat.name = chat.name.trim(); }).catch(() => {}) : undefined,
          readInitiator()
        ]);
        return structuredClone(context);
      };
      return withLarkContextReadTimeout(enrich(), '会话来源读取', 2_000).catch(() => structuredClone(context));
    };
    const value = resolve().catch(() => undefined);
    cache.delete(key);
    cache.set(key, { until: Date.now() + 60_000, value });
    while (cache.size > 200) cache.delete(cache.keys().next().value!);
    return value;
  };
}
