import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { LarkServiceError } from '../../bots/errors.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  LarkBotConfig,
  LarkCardInput,
  LarkWriteGuard,
  LarkSendInput,
  LarkMessageResult,
  LarkReplyInput,
  LarkUpdateInput,
  LarkChatSortType,
  LarkChatsResult,
  LarkChat,
  LarkChatMembersInput,
  LarkChatMembersResult,
  LarkChatMemberType,
  LarkChatMember,
  LarkResolvedUser,
  LarkChatMessage,
  LarkChatMessageSender,
  LarkChatMessageMention,
  LarkChatMessagesInput,
  LarkChatMessagesResult,
  LarkSendTextInput,
  LarkReplyTextInput,
  LarkUploadInput,
  LarkMediaSendInput,
  LarkMediaReplyInput,
  LarkReactionResult,
  LarkUrgentAppInput,
  LarkUrgentResult,
  LarkPinResult,
  LarkPinsResult,
  LarkMessageResourceResult,
  LarkBotInfo,
  LarkApplicationIdentityCheck,
  LarkSlashCommandDefinition,
  LarkSlashCommandSyncResult,
  LarkChatPreflightInfo,
  LarkIdentityResolutionCheck,
  LarkBotConfigInput
} from './types.js';
import { requestSignal, type LifecycleFetch } from '../../platform/workbench-fetch.js';
import { resolveLarkGateConfig, executeWithLarkGate, LarkCircuitOpenError } from './gate.js';
import { readFile, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { required, receiveIdType, loadLarkBotConfig } from './env-config.js';
import {
  readResourceError,
  validateResourceRange,
  ResourceRangeError,
  writeResourceStream,
  ResourceStreamError,
  larkResourceRangeBytes
} from './resource-range-download.js';
import { join, dirname } from 'node:path';
import type { ContactIdType, ContactUser } from './owner-identity.js';

export type {
  LarkCardState,
  LarkReceiveIdType,
  LarkWriteGuard,
  LarkCardInput,
  LarkSendInput,
  LarkReplyInput,
  LarkUpdateInput,
  LarkMessageResult,
  LarkReactionResult,
  LarkUrgentUserIdType,
  LarkUrgentAppInput,
  LarkUrgentResult,
  LarkPinResult,
  LarkPinItem,
  LarkPinsResult,
  LarkBotInfo,
  LarkApplicationIdentityCheck,
  LarkSlashCommandDefinition,
  LarkSlashCommandSyncResult,
  LarkChatPreflightInfo,
  LarkIdentityResolutionCheck,
  LarkMessageResourceResult,
  LarkChatMemberType,
  LarkChatMember,
  LarkChatMembersInput,
  LarkChatMembersResult,
  LarkChat,
  LarkChatSortType,
  LarkChatsResult,
  LarkResolvedUser,
  LarkChatMessageSender,
  LarkChatMessageMention,
  LarkChatMessage,
  LarkChatMessagesInput,
  LarkChatMessagesResult,
  LarkTextMessageInput,
  LarkSendTextInput,
  LarkReplyTextInput,
  LarkUploadInput,
  LarkMediaSendInput,
  LarkMediaReplyInput,
  LarkBotConfig,
  LarkBotConfigInput,
  LarkConfigurationStatus
} from './types.js';

/**
 * 从响应头解析飞书要求的等待时长（ms）。Retry-After 与 x-ogw-ratelimit-reset 的
 * 单位都是**秒**，两者同时出现时取较大值（宁可多等，不要再撞一次频控）。
 * 解析结果交给 api-gate 决定实际退避，避免网关只能盲目指数退避。
 */
function retryAfterMsFromHeaders(headers: Headers | undefined): number | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  let best: number | undefined;
  for (const name of ['retry-after', 'x-ogw-ratelimit-reset']) {
    const seconds = Number(headers.get(name));
    if (Number.isFinite(seconds) && seconds > 0) best = best === undefined ? seconds : Math.max(best, seconds);
  }
  return best === undefined ? undefined : best * 1000;
}

/** 飞书消息 uuid 最多 50 字符；对完整长键取摘要，保留重试身份和键末尾的动作差异。 */
function larkMessageUuid(key: string = randomUUID()): string {
  return key.length <= 50 ? key : `dd_${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
}

/** 单应用上限 100 条，翻页轮数按此封顶即可覆盖全量。 */
const MAX_SLASH_COMMAND_PAGES = 10;
/** 排版要用 Markdown 解析库，命令行启动时也会加载本文件，所以发卡片时才加载。 */
const cardLayout = () => import('../cards/layout.js');
export { LarkServiceError };

export const larkIdentityPermissionHelp = (error?: unknown, appId?: string, chatType?: string) => {
  // 飞书的原始返回只在私聊里给。
  const detail = error instanceof Error && chatType !== 'group' ? `\n\n飞书返回：${error.message}` : '';
  const consoleUrl = error instanceof LarkServiceError && typeof error.details?.consoleUrl === 'string'
    ? `\n\n[前往飞书开放平台处理权限](${error.details.consoleUrl})`
    : '';
  const permissionUrl = appId ? `\n\n[打开当前机器人的权限配置](https://open.larkoffice.com/app/${encodeURIComponent(appId)}/auth)` : '';
  return `**无法解析发送人身份，Agent 已停止本轮执行。**${detail}\n\n请为机器人开通以下资源点：\n- API：\`GET /open-apis/contact/v3/users/:open_id\`\n- 权限：\`contact:contact.base:readonly\`（通讯录基本信息）\n- 权限：\`contact:user.base:readonly\`（用户基本信息）\n- 权限：\`contact:user.email:readonly\`（用户邮箱信息）\n- 数据权限：应用通讯录可见范围必须包含当前发送人${consoleUrl}${permissionUrl}`;
};

type Fetch = typeof globalThis.fetch;

/**
 * 整个进程只建一个：Node 22 会把每个用过 run() 的 AsyncLocalStorage 永久留在全局列表里，之后每新建一个 promise 都要遍历一遍。
 * LarkCardService 按需频繁新建，每个实例各带一个会让 CPU 和内存随运行时间一直涨。请求预算按 service 实例分开存放。
 */
const requestBudgets = new AsyncLocalStorage<ReadonlyMap<LarkCardService, { signal: AbortSignal; remaining: number }>>();

export class LarkCardService {
  private token?: string;
  private tokenExpiresAt = 0;
  private tokenFlight?: { promise: Promise<string>; abort: AbortController; waiters: Set<(error: unknown) => void>; settled: boolean };
  private readonly lifecycle = new AbortController();
  private budget() { return requestBudgets.getStore()?.get(this); }
  private loadingImagePromise?: Promise<string | undefined>;
  private identityFailures = new Map<string, { error: LarkServiceError; expiresAt: number }>();

  constructor(private readonly config: LarkBotConfig, private readonly fetcher: Fetch = globalThis.fetch) {}

  close(): void { this.lifecycle.abort(new DOMException('Lark service is closed', 'AbortError')); }

  /** Authentication and business retries share one deadline and failed-attempt budget. */
  withRequestBudget<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const current = this.budget();
    if (current) { current.signal.throwIfAborted(); return operation(current.signal); }
    const configured = Number(this.config.env?.LARK_API_REQUEST_TIMEOUT_MS ?? process.env.LARK_API_REQUEST_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(configured) && configured > 0 ? configured : 15_000;
    const signal = requestSignal([this.lifecycle.signal, (this.fetcher as LifecycleFetch).signal], timeoutMs);
    signal.throwIfAborted();
    return requestBudgets.run(new Map(requestBudgets.getStore()).set(this, { signal, remaining: resolveLarkGateConfig(this.config.env).retryMaxAttempts + 1 }), () => operation(signal));
  }

  private async fetch(input: string, init: RequestInit): Promise<Response> {
    const context = this.budget()!;
    const signal = init.signal ? AbortSignal.any([context.signal, init.signal]) : context.signal;
    signal.throwIfAborted();
    if (context.remaining <= 0) throw new LarkServiceError('LARK_REQUEST_BUDGET_EXHAUSTED', '飞书请求的总尝试预算已用尽，等待持久化对账重投。', 503);
    try { return await this.fetcher(input, { ...init, signal }); }
    catch (error) {
      signal.throwIfAborted();
      throw new LarkServiceError('LARK_NETWORK_ERROR', `Lark OpenAPI request failed: ${error instanceof Error ? error.message : String(error)}`, 502);
    }
  }

  private async cardInput<T extends LarkCardInput>(input: T): Promise<T> {
    if ((input.state ?? 'running') !== 'running') return input;
    const loadingImageKey = await this.ensureLoadingImageKey(input.beforeSend);
    return loadingImageKey ? { ...input, loadingImageKey } : input;
  }

  private ensureLoadingImageKey(beforeSend?: LarkWriteGuard) {
    return this.loadingImagePromise ??= (async () => {
      try {
        const form = new FormData();
        form.append('image_type', 'message');
        form.append('image', new Blob([await readFile(new URL('./assets/dutydeck-bouncing-ball.webp', import.meta.url))], { type: 'image/webp' }), 'dutydeck-bouncing-ball.webp');
        const payload = await this.request('/open-apis/im/v1/images', { form, retry: false, beforeSend });
        return payload.data?.image_key ? String(payload.data.image_key) : undefined;
      } catch { return undefined; }
    })();
  }

  async send(input: LarkSendInput): Promise<LarkMessageResult> {
    const uuid = larkMessageUuid(input.idempotencyKey?.trim() || undefined);
    return this.withRequestBudget(async () => {
      if (input.chatId && input.receiveId) throw new LarkServiceError('CONFLICTING_RECIPIENTS', 'chatId and receiveId cannot be used together', 400);
      const chatId = input.chatId?.trim();
      if (chatId && !chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
      const receiveId = required(chatId ?? input.receiveId ?? this.config.defaultReceiveId, 'chatId, receiveId, LARK_CHAT_ID, or LARK_RECEIVE_ID');
      const resolvedReceiveIdType = receiveIdType(chatId ? 'chat_id' : input.receiveIdType ?? this.config.defaultReceiveIdType);
      const cardInput = await this.cardInput(input);
      const { larkCardRequestBody } = await cardLayout();
      const fields = {
        receive_id: receiveId, msg_type: 'interactive', uuid
      };
      const payload = await this.request(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedReceiveIdType)}`, {
        onFailure: input.onDeliveryFailure, beforeSend: input.beforeSend,
        body: larkCardRequestBody({ ...cardInput, agentName: input.agentName ?? this.config.defaultAgentName, showAgentName: input.showAgentName ?? this.config.resolveShowAgentName?.() ?? this.config.showAgentName }, fields)
      });
      const messageId = payload.data?.message_id;
      if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark send response did not include message_id', 502);
      return { messageId, chatId: payload.data?.chat_id };
    });
  }

  async reply(input: LarkReplyInput): Promise<LarkMessageResult> {
    const uuid = larkMessageUuid(input.idempotencyKey?.trim() || undefined);
    return this.withRequestBudget(async () => {
      const messageId = required(input.messageId, 'messageId');
      const cardInput = await this.cardInput(input);
      const { larkCardRequestBody } = await cardLayout();
      // messageId 必须是 om_* 消息 ID；话题回复通过 reply_in_thread 显式声明，不能把 omt_* thread_id 当成 messageId。
      // 话题根锚点：飞书 im.v1.message.reply 只接受 path 的 message_id + reply_in_thread 布尔，没有独立的
      // root 锚点参数——话题锚定由 path 的 message_id 决定。replyInThread=true 且带 replyRootId（话题根
      // 消息 om_*）时，用 replyRootId 作为 path 锚点，让卡片落在话题根下；否则回落到触发消息 messageId。
      const threadAnchor = input.replyInThread && input.replyRootId?.trim() ? input.replyRootId.trim() : messageId;
      const fields = {
        msg_type: 'interactive', ...(input.replyInThread ? { reply_in_thread: true } : {}), uuid
      };
      const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(threadAnchor)}/reply`, {
        retry: input.retry, onFailure: input.onDeliveryFailure, beforeSend: input.beforeSend,
        body: larkCardRequestBody({ ...cardInput, agentName: input.agentName ?? this.config.defaultAgentName, showAgentName: input.showAgentName ?? this.config.resolveShowAgentName?.() ?? this.config.showAgentName }, fields)
      });
      const replyId = payload.data?.message_id;
      if (!replyId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reply response did not include message_id', 502);
      return { messageId: replyId, chatId: payload.data?.chat_id };
    });
  }

  async update(input: LarkUpdateInput): Promise<LarkMessageResult> {
    return this.withRequestBudget(async () => {
      const messageId = required(input.messageId, 'messageId');
      const cardInput = await this.cardInput(input);
      const { larkCardRequestBody, publishedProgress } = await cardLayout();
      const body = larkCardRequestBody({ ...cardInput, taskId: input.taskId ?? messageId, agentName: input.agentName ?? this.config.defaultAgentName, showAgentName: input.showAgentName ?? this.config.resolveShowAgentName?.() ?? this.config.showAgentName }, {});
      const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
        beforeSend: input.beforeSend, method: 'PATCH', body
      });
      if (!payload.data?.message_id || payload.data.message_id === messageId) input.onPublishedProgress?.(publishedProgress(body.content));
      return { messageId: payload.data?.message_id || messageId, chatId: payload.data?.chat_id };
    });
  }

  async listChats(pageToken?: string, sortType: LarkChatSortType = 'ByActiveTimeDesc'): Promise<LarkChatsResult> {
    const query = new URLSearchParams({ user_id_type: 'open_id', page_size: '100', sort_type: sortType });
    if (pageToken) query.set('page_token', pageToken);
    const payload = await this.identityProbe(`/open-apis/im/v1/chats?${query}`);
    const items = (Array.isArray(payload.data?.items) ? payload.data.items : []).flatMap((item: any): LarkChat[] => {
      const chatId = String(item.chat_id ?? '').trim();
      if (!chatId.startsWith('oc_')) return [];
      const description = String(item.description ?? '').trim() || undefined;
      const ownerId = String(item.owner_id ?? '').trim() || undefined;
      const chatMode = String(item.chat_mode ?? '').trim() || undefined;
      const chatStatus = String(item.chat_status ?? '').trim() || undefined;
      // 缺少 chat_status 字段时保留以防部分租户不返回该字段导致群全被过滤，但显式存在且非 normal（如已解散保留的 dissolved_save）时跳过。
      if (chatStatus && chatStatus !== 'normal') return [];
      return [{
        chatId,
        name: String(item.name ?? '').trim() || chatId,
        ...(description ? { description } : {}),
        ...(ownerId ? { ownerId } : {}),
        ...(typeof item.external === 'boolean' ? { external: item.external } : {}),
        ...(chatMode ? { chatMode } : {}),
        ...(chatStatus ? { chatStatus } : {})
      }];
    });
    const nextPageToken = String(payload.data?.page_token ?? '').trim() || undefined;
    return { items, hasMore: payload.data?.has_more === true, ...(nextPageToken ? { pageToken: nextPageToken } : {}) };
  }

  async listChatMembers(input: LarkChatMembersInput, options: { sharedCircuit?: false } = {}): Promise<LarkChatMembersResult> {
    const chatId = required(input.chatId, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 100)));
    const memberTypes: LarkChatMemberType[] = input.memberTypes?.length ? [...new Set(input.memberTypes)] : ['user', 'bot'];
    if (memberTypes.some(type => type !== 'user' && type !== 'bot')) throw new LarkServiceError('INVALID_MEMBER_TYPE', 'memberTypes must contain only user or bot', 400);
    const query = new URLSearchParams({ member_id_type: 'open_id', member_types: memberTypes.join(','), page_size: String(pageSize) });
    if (input.pageToken) query.set('page_token', input.pageToken);
    const payload = await this.request(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/list?${query}`, { method: 'GET', ...options });
    const users = Array.isArray(payload.data?.users) ? payload.data.users.map((item: any) => ({ ...item, member_type: 'user' })) : [];
    const bots = Array.isArray(payload.data?.bots) ? payload.data.bots.map((item: any) => ({ ...item, member_type: 'bot' })) : [];
    const rawItems = users.length || bots.length ? [...users, ...bots] : Array.isArray(payload.data?.items) ? payload.data.items : [];
    const fallbackType = memberTypes.length === 1 ? memberTypes[0] : undefined;
    const items = rawItems.flatMap((item: any): LarkChatMember[] => {
      const memberId = String(item.member_id ?? item.open_id ?? '').trim();
      if (!memberId) return [];
      const memberType = String(item.member_type ?? fallbackType ?? (item.app_id ? 'bot' : 'user')) as LarkChatMemberType;
      if (memberType !== 'user' && memberType !== 'bot') return [];
      const openId = String(item.open_id ?? (memberId.startsWith('ou_') ? memberId : '')).trim() || undefined;
      const appId = String(item.app_id ?? '').trim() || undefined;
      const memberIdType = String(item.member_id_type ?? '').trim() || undefined;
      const tenantKey = String(item.tenant_key ?? '').trim() || undefined;
      return [{ memberId, memberType, name: String(item.name ?? appId ?? memberId), ...(memberIdType ? { memberIdType } : {}), ...(tenantKey ? { tenantKey } : {}), ...(appId ? { appId } : {}), ...(openId ? { openId } : {}) }];
    });
    const pageToken = String(payload.data?.page_token ?? '').trim() || undefined;
    const directTotal = Number(payload.data?.member_total);
    const userTotal = Number(payload.data?.user_total);
    const botTotal = Number(payload.data?.bot_total);
    const bucketTotals = [userTotal, botTotal].filter(Number.isFinite);
    const memberTotal = Number.isFinite(directTotal) ? directTotal : bucketTotals.length ? bucketTotals.reduce((sum, total) => sum + total, 0) : undefined;
    const truncations = Array.isArray(payload.data?.truncations) ? payload.data.truncations : [];
    const securityLimit = Number(payload.data?.security_conf_limit ?? truncations.map((item: any) => Number(item?.limit)).filter(Number.isFinite).sort((left: number, right: number) => right - left)[0]);
    return {
      items,
      hasMore: payload.data?.has_more === true,
      ...(pageToken ? { pageToken } : {}),
      ...(Number.isFinite(memberTotal) ? { memberTotal } : {}),
      ...(Number.isFinite(securityLimit) ? { securityLimit } : {}),
      securityLimited: payload.data?.trigger_security_conf_limit === true || truncations.length > 0
    };
  }

  async resolveChatUsersByNames(inputNames: string[], memberTypes: LarkChatMemberType[] = ['user']): Promise<LarkResolvedUser[]> {
    const names = [...new Map(inputNames.map(value => String(value).trim()).filter(Boolean).map(name => [name.normalize('NFKC').toLocaleLowerCase(), name])).values()];
    if (names.length > 50) throw new LarkServiceError('LARK_TOO_MANY_USER_NAMES', '一次最多解析 50 个成员姓名', 400);
    if (!names.length) return [];
    const requested = new Map(names.map(name => [name.normalize('NFKC').toLocaleLowerCase(), name]));
    const matches = new Map([...requested.keys()].map(key => [key, new Map<string, LarkResolvedUser>()]));
    let chatPageToken: string | undefined;
    let chatPages = 0;
    let memberPageRequests = 0;
    do {
      if (++chatPages > 10) throw new LarkServiceError('LARK_NAME_RESOLUTION_LIMIT', '机器人所在群过多，无法安全完成姓名解析', 409);
      const chats = await this.listChats(chatPageToken);
      for (const chat of chats.items) {
        let memberPageToken: string | undefined;
        do {
          if (++memberPageRequests > 500) throw new LarkServiceError('LARK_NAME_RESOLUTION_LIMIT', '群成员数据过多，无法安全完成姓名解析', 409);
          const members = await this.listChatMembers({ chatId: chat.chatId, memberTypes, pageSize: 100, ...(memberPageToken ? { pageToken: memberPageToken } : {}) });
          if (members.securityLimited) throw new LarkServiceError('LARK_MEMBER_LIST_TRUNCATED', `群“${chat.name}”的成员列表被飞书安全策略截断，无法可靠解析姓名`, 409);
          for (const member of members.items) {
            const key = member.name.trim().normalize('NFKC').toLocaleLowerCase();
            const openId = member.openId ?? (member.memberId.startsWith('ou_') ? member.memberId : undefined);
            if (openId && matches.has(key)) matches.get(key)!.set(openId, { openId, name: member.name.trim() || requested.get(key)! });
          }
          if (members.hasMore && !members.pageToken) throw new LarkServiceError('LARK_PAGINATION_ERROR', '飞书返回了不完整的群成员分页信息', 502);
          memberPageToken = members.hasMore ? members.pageToken : undefined;
        } while (memberPageToken);
      }
      if (chats.hasMore && !chats.pageToken) throw new LarkServiceError('LARK_PAGINATION_ERROR', '飞书返回了不完整的群聊分页信息', 502);
      chatPageToken = chats.hasMore ? chats.pageToken : undefined;
    } while (chatPageToken);
    const missing = [...requested].filter(([key]) => !matches.get(key)?.size).map(([, name]) => name);
    if (missing.length) throw new LarkServiceError('LARK_USER_NAME_NOT_FOUND', `机器人所在群中找不到成员：${missing.join('、')}`, 409);
    const ambiguous = [...requested].filter(([key]) => (matches.get(key)?.size ?? 0) > 1).map(([, name]) => name);
    if (ambiguous.length) throw new LarkServiceError('LARK_USER_NAME_AMBIGUOUS', `以下姓名对应多个不同成员，无法安全选择：${ambiguous.join('、')}`, 409);
    return [...requested.keys()].map(key => [...matches.get(key)!.values()][0]!);
  }

  private normalizeMessageItem(item: any): LarkChatMessage | undefined {
    const messageId = String(item?.message_id ?? '').trim();
    if (!messageId) return undefined;
    const sender = item?.sender && typeof item.sender === 'object' ? item.sender : {};
    const normalizedSender: LarkChatMessageSender = {
      ...(sender.id ? { id: String(sender.id) } : {}),
      ...(sender.id_type ? { idType: String(sender.id_type) } : {}),
      ...(sender.sender_type ? { type: String(sender.sender_type) } : {}),
      ...(sender.tenant_key ? { tenantKey: String(sender.tenant_key) } : {}),
      ...(sender.name ? { name: String(sender.name) } : {})
    };
    const mentions = (Array.isArray(item?.mentions) ? item.mentions : []).map((mention: any): LarkChatMessageMention => ({
      ...(mention.id ? { id: String(mention.id) } : {}),
      ...(mention.id_type ? { idType: String(mention.id_type) } : {}),
      ...(mention.key ? { key: String(mention.key) } : {}),
      ...(mention.name ? { name: String(mention.name) } : {}),
      ...(mention.tenant_key ? { tenantKey: String(mention.tenant_key) } : {})
    }));
    const updateTime = String(item?.update_time ?? '').trim() || undefined;
    const threadId = String(item?.thread_id ?? '').trim() || undefined;
    // root_id/parent_id 是消息详情的独立字段：root 锚话题根，parent 锚直接被回复消息，
    // 不能用 upper_message_id（仅合并转发场景）顶替。
    const rootId = String(item?.root_id ?? '').trim() || undefined;
    const parentId = String(item?.parent_id ?? '').trim() || undefined;
    const itemChatId = String(item?.chat_id ?? '').trim() || undefined;
    const upperMessageId = String(item?.upper_message_id ?? '').trim() || undefined;
    return {
      messageId, messageType: String(item?.msg_type ?? 'unknown'), createTime: String(item?.create_time ?? '0'),
      sender: normalizedSender, rawContent: String(item?.body?.content ?? item?.content ?? ''), mentions,
      deleted: item?.deleted === true, updated: item?.updated === true,
      ...(itemChatId ? { chatId: itemChatId } : {}), ...(updateTime ? { updateTime } : {}), ...(threadId ? { threadId } : {}),
      ...(rootId ? { rootId } : {}), ...(parentId ? { parentId } : {}),
      ...(upperMessageId ? { upperMessageId } : {})
    };
  }

  // raw_card_content 保留结构和图片，默认格式有时另带原文链接。每页至多补读一次，
  // 只合并同一父消息下的同一子消息，补读不可用时保留第一份结果。
  private async supplementArticles(items: LarkChatMessage[], path: string, signal?: AbortSignal) {
    const interactive = items.filter(item => !item.deleted && item.messageType === 'interactive');
    if (!interactive.length) return;
    const { needsCardLink, supplementCardLink } = await import('../inbox/message-content.js');
    const cards = interactive.filter(item => needsCardLink(item.rawContent));
    if (!cards.length) return;
    try {
      const payload = await this.request(path, { method: 'GET', signal, retry: false, sharedCircuit: false });
      const raw = payload.data?.items ?? [payload.data?.message];
      const others: LarkChatMessage[] = raw.map((item: unknown) => this.normalizeMessageItem(item)).filter(Boolean);
      for (const card of cards) {
        const matches = others.filter(item => !item.deleted && item.messageType === 'interactive'
          && item.messageId === card.messageId && item.upperMessageId === card.upperMessageId
          && item.chatId === card.chatId && item.threadId === card.threadId && item.updateTime === card.updateTime);
        if (matches.length === 1) card.rawContent = supplementCardLink(card.rawContent, matches[0]!.rawContent);
      }
    } catch { signal?.throwIfAborted(); }
  }

  async listChatMessages(input: LarkChatMessagesInput, signal?: AbortSignal): Promise<LarkChatMessagesResult> {
    const threadId = input.threadId?.trim();
    const chatId = input.chatId?.trim();
    // 话题消息优先按 thread 拉取，确保上下文限定在当前话题内；否则按群拉取。
    const containerIdType = threadId ? 'thread' : 'chat';
    const containerId = threadId ?? chatId;
    if (!containerId) throw new LarkServiceError('INVALID_CONTAINER_ID', 'chatId or threadId is required', 400);
    if (containerIdType === 'chat' && !containerId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    if (containerIdType === 'thread' && !containerId.startsWith('omt_')) throw new LarkServiceError('INVALID_THREAD_ID', 'threadId must start with omt_', 400);
    const pageSize = Math.min(50, Math.max(1, Math.floor(input.pageSize ?? 50)));
    const query = new URLSearchParams({
      container_id_type: containerIdType, container_id: containerId, page_size: String(pageSize),
      sort_type: input.order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
      // 群协作需要看到话题内的连续回复；只取 root 会让后续轮次从 messages/wait 中永久消失。
      only_thread_root_messages: 'false', with_sender_name: 'true', card_msg_content_type: 'raw_card_content'
    });
    if (input.pageToken) query.set('page_token', input.pageToken);
    if (Number.isFinite(input.startTime)) query.set('start_time', String(Math.max(0, Math.floor(input.startTime!))));
    if (Number.isFinite(input.endTime)) query.set('end_time', String(Math.max(0, Math.floor(input.endTime!))));
    const payload = await this.request(`/open-apis/im/v1/messages?${query}`, { method: 'GET', signal });
    const rawItems = Array.isArray(payload.data?.items) ? payload.data.items : [];
    const items = rawItems.map((item: any) => this.normalizeMessageItem(item)).filter((item: LarkChatMessage | undefined): item is LarkChatMessage => Boolean(item));
    query.delete('card_msg_content_type');
    await this.supplementArticles(items, `/open-apis/im/v1/messages?${query}`, signal);
    const pageToken = String(payload.data?.page_token ?? '').trim() || undefined;
    return { items, hasMore: payload.data?.has_more === true, ...(pageToken ? { pageToken } : {}) };
  }

  async getMessage(messageId: string, signal?: AbortSignal): Promise<LarkChatMessage> {
    const resolvedMessageId = required(messageId, 'messageId');
    const items = await this.getMessageItems(resolvedMessageId, signal);
    const first = items[0];
    if (!first) throw new LarkServiceError('LARK_MESSAGE_NOT_FOUND', `Message ${resolvedMessageId} not found`, 404);
    return first;
  }

  /**
   * 获取指定消息的全部 items。
   * 对于普通消息，items 仅包含该消息本身；
   * 对于合并转发（merge_forward）消息，items[0] 为合并转发消息本身，其余为被转发的子消息。
   */
  async getMessageItems(messageId: string, signal?: AbortSignal, format: 'raw_card_content' | 'default' = 'raw_card_content'): Promise<LarkChatMessage[]> {
    const resolvedMessageId = required(messageId, 'messageId');
    const path = `/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}?user_id_type=open_id`;
    const payload = format === 'default'
      ? await this.request(path, { method: 'GET', signal, retry: false, sharedCircuit: false })
      : await this.request(path + '&card_msg_content_type=raw_card_content', { method: 'GET', signal });
    const rawItems = Array.isArray(payload.data?.items) ? payload.data.items : (payload.data?.message ? [payload.data.message] : []);
    const items = rawItems.map((item: any) => this.normalizeMessageItem(item)).filter((item: LarkChatMessage | undefined): item is LarkChatMessage => Boolean(item));
    if (format === 'raw_card_content') await this.supplementArticles(items, path, signal);
    return items;
  }

  async getMessageLink(messageId: string): Promise<string> {
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(required(messageId, 'messageId'))}/message_link`, { method: 'GET' });
    const link = payload.data?.message_link;
    if (typeof link !== 'string' || !link.startsWith('https://')) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark did not return a message link', 502);
    return link;
  }

  async sendText(input: LarkSendTextInput): Promise<LarkMessageResult> {
    const uuid = larkMessageUuid(input.idempotencyKey || undefined);
    const chatId = required(input.chatId, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const payload = await this.request('/open-apis/im/v1/messages?receive_id_type=chat_id', {
      retry: input.retry, beforeSend: input.beforeSend, body: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text: required(input.text, 'text') }), uuid }
    });
    const messageId = payload.data?.message_id;
    if (!messageId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark send response did not include message_id', 502);
    return { messageId, chatId: payload.data?.chat_id ?? chatId };
  }

  /** 只发给一个人的文本消息，用于不该出现在群里的内容（个人用量上限通知）。 */
  async sendDirectText(input: { openId: string; text: string; idempotencyKey?: string }): Promise<void> {
    const openId = required(input.openId, 'openId');
    await this.request('/open-apis/im/v1/messages?receive_id_type=open_id', {
      body: { receive_id: openId, msg_type: 'text', content: JSON.stringify({ text: required(input.text, 'text') }), uuid: larkMessageUuid(input.idempotencyKey || undefined) }
    });
  }

  async replyText(input: LarkReplyTextInput): Promise<LarkMessageResult> {
    const uuid = larkMessageUuid(input.idempotencyKey || undefined);
    const messageId = required(input.messageId, 'messageId');
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      retry: input.retry, beforeSend: input.beforeSend, body: {
        msg_type: 'text', content: JSON.stringify({ text: required(input.text, 'text') }),
        ...(input.replyInThread ? { reply_in_thread: true } : {}),
        uuid
      }
    });
    const replyId = payload.data?.message_id;
    if (!replyId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reply response did not include message_id', 502);
    return { messageId: replyId, chatId: payload.data?.chat_id };
  }

  async uploadFile(input: LarkUploadInput): Promise<string> { return this.uploadMedia('/open-apis/im/v1/files', 'file', 'file_type', 'stream', input, 'file_key'); }
  async uploadImage(input: LarkUploadInput): Promise<string> { return this.uploadMedia('/open-apis/im/v1/images', 'image', 'image_type', 'message', input, 'image_key'); }

  async sendFile(input: LarkMediaSendInput): Promise<LarkMessageResult> { return this.sendMedia(input.chatId, 'file', { file_key: required(input.fileKey, 'fileKey') }, input.idempotencyKey, input.beforeSend); }
  async sendImage(input: LarkMediaSendInput): Promise<LarkMessageResult> { return this.sendMedia(input.chatId, 'image', { image_key: required(input.imageKey, 'imageKey') }, input.idempotencyKey, input.beforeSend); }
  async replyFile(input: LarkMediaReplyInput): Promise<LarkMessageResult> { return this.replyMedia(input, 'file', { file_key: required(input.fileKey, 'fileKey') }); }
  async replyImage(input: LarkMediaReplyInput): Promise<LarkMessageResult> { return this.replyMedia(input, 'image', { image_key: required(input.imageKey, 'imageKey') }); }

  private async uploadMedia(path: string, field: string, typeField: string, type: string, input: LarkUploadInput, responseKey: string) {
    const form = new FormData(); form.append(typeField, type);
    // 飞书的文件上传接口要求 file_name 表单字段，只写在文件部件的文件名里时，群里看到的附件名是随机 UUID。
    if (field === 'file') form.append('file_name', required(input.filename, 'filename'));
    form.append(field, new Blob([input.data]), required(input.filename, 'filename'));
    const payload = await this.requestForm(path, form, input.beforeSend);
    const key = payload.data?.[responseKey];
    if (!key) throw new LarkServiceError('INVALID_LARK_RESPONSE', `Lark upload response did not include ${responseKey}`, 502);
    return String(key);
  }
  private async sendMedia(chatId: string, msgType: 'file' | 'image', content: Record<string, string>, idempotencyKey: string, beforeSend?: LarkWriteGuard) {
    const payload = await this.request('/open-apis/im/v1/messages?receive_id_type=chat_id', { beforeSend, body: { receive_id: required(chatId, 'chatId'), msg_type: msgType, content: JSON.stringify(content), uuid: larkMessageUuid(idempotencyKey) } });
    if (!payload.data?.message_id) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark send response did not include message_id', 502);
    return { messageId: String(payload.data.message_id), chatId: payload.data?.chat_id };
  }
  private async replyMedia(input: LarkMediaReplyInput, msgType: 'file' | 'image', content: Record<string, string>) {
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(required(input.messageId, 'messageId'))}/reply`, { retry: input.retry, beforeSend: input.beforeSend, body: { msg_type: msgType, content: JSON.stringify(content), ...(input.replyInThread ? { reply_in_thread: true } : {}), uuid: larkMessageUuid(input.idempotencyKey) } });
    if (!payload.data?.message_id) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reply response did not include message_id', 502);
    return { messageId: String(payload.data.message_id), chatId: payload.data?.chat_id };
  }

  async addReaction(messageId: string, emojiType: string): Promise<LarkReactionResult> {
    const resolvedMessageId = required(messageId, 'messageId');
    const resolvedEmojiType = required(emojiType, 'emojiType');
    const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}/reactions`, {
      body: { reaction_type: { emoji_type: resolvedEmojiType } }
    });
    const reactionId = payload.data?.reaction_id;
    if (!reactionId) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reaction response did not include reaction_id', 502);
    return { messageId: resolvedMessageId, reactionId, emojiType: resolvedEmojiType };
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(required(messageId, 'messageId'))}/reactions/${encodeURIComponent(required(reactionId, 'reactionId'))}`, {
      method: 'DELETE'
    });
  }

  async listOwnReactions(messageId: string, emojiType: string): Promise<LarkReactionResult[]> {
    const resolvedMessageId = required(messageId, 'messageId');
    const resolvedEmojiType = required(emojiType, 'emojiType');
    const query = new URLSearchParams({ reaction_type: resolvedEmojiType, user_id_type: 'open_id', page_size: '50' });
    const seen = new Set<string>();
    const reactions: LarkReactionResult[] = [];
    while (true) {
      const payload = await this.request(`/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}/reactions?${query}`, { method: 'GET' });
      const data = payload.data;
      if (!Array.isArray(data?.items) || typeof data.has_more !== 'boolean') {
        throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reaction list response did not include items or has_more', 502);
      }
      for (const item of data.items) {
        if (typeof item?.reaction_id !== 'string' || !item.reaction_id.trim()
          || typeof item.operator?.operator_id !== 'string' || !item.operator.operator_id.trim()
          || typeof item.operator?.operator_type !== 'string' || typeof item.reaction_type?.emoji_type !== 'string') {
          throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reaction record is incomplete', 502);
        }
        if (item.operator.operator_type === 'app' && item.operator.operator_id === this.config.appId && item.reaction_type.emoji_type === resolvedEmojiType) {
          reactions.push({ messageId: resolvedMessageId, reactionId: item.reaction_id, emojiType: resolvedEmojiType });
        }
      }
      if (!data.has_more) return reactions;
      const next = typeof data.page_token === 'string' ? data.page_token.trim() : '';
      if (!next || seen.has(next)) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark reaction pagination is incomplete', 502);
      seen.add(next);
      query.set('page_token', next);
    }
  }

  async urgentApp(input: LarkUrgentAppInput): Promise<LarkUrgentResult> {
    const messageId = required(input?.messageId, 'messageId');
    const userIdList = (Array.isArray(input?.userIdList) ? input.userIdList : [])
      .map(id => String(id ?? '').trim())
      .filter(Boolean);
    if (!userIdList.length) {
      throw new LarkServiceError('INVALID_URGENT_INPUT', 'userIdList must contain at least one user ID', 400);
    }
    const userIdType = input.userIdType ?? 'open_id';
    const payload = await this.request(
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/urgent_app?user_id_type=${encodeURIComponent(userIdType)}`,
      {
        method: 'PATCH',
        body: { user_id_list: userIdList }
      }
    );
    const invalidList = Array.isArray(payload.data?.invalid_user_id_list)
      ? payload.data.invalid_user_id_list.map((id: unknown) => String(id))
      : [];
    return { invalidUserIdList: invalidList };
  }

  async pin(messageId: string): Promise<LarkPinResult> {
    const resolvedMessageId = required(messageId, 'messageId');
    const payload = await this.request('/open-apis/im/v1/pins', {
      method: 'POST',
      body: { message_id: resolvedMessageId }
    });
    return {
      messageId: resolvedMessageId,
      chatId: payload.data?.pin?.chat_id ? String(payload.data.pin.chat_id) : undefined
    };
  }

  async unpin(messageId: string): Promise<void> {
    const resolvedMessageId = required(messageId, 'messageId');
    await this.request(`/open-apis/im/v1/pins/${encodeURIComponent(resolvedMessageId)}`, {
      method: 'DELETE'
    });
  }

  async listPins(chatId: string, pageToken?: string): Promise<LarkPinsResult> {
    const resolvedChatId = required(chatId, 'chatId');
    const query = new URLSearchParams({ chat_id: resolvedChatId });
    if (pageToken) query.set('page_token', pageToken);
    const payload = await this.request(`/open-apis/im/v1/pins?${query}`, { method: 'GET' });
    const items = (Array.isArray(payload.data?.items) ? payload.data.items : []).map((item: any) => ({
      messageId: String(item.message_id ?? ''),
      chatId: item.chat_id ? String(item.chat_id) : undefined,
      operatorId: item.operator_id ? String(item.operator_id) : undefined,
      operatorIdType: item.operator_id_type ? String(item.operator_id_type) : undefined,
      createTime: item.create_time ? String(item.create_time) : undefined
    }));
    return {
      items,
      hasMore: Boolean(payload.data?.has_more),
      pageToken: payload.data?.page_token ? String(payload.data.page_token) : undefined
    };
  }

  private async resourceResponse(url: string, token: string, signal: AbortSignal, range?: string) {
    const response = await this.fetch(url, { method: 'GET', signal, ...(range ? { redirect: 'error' } : {}),
      headers: { authorization: `Bearer ${token}`, ...(range ? { range } : {}) } });
    if (!response.ok) {
      const payload = await readResourceError(response, signal);
      signal.throwIfAborted();
      const violation = Array.isArray(payload.error?.permission_violations) ? payload.error.permission_violations[0] : undefined;
      const consoleUrl = payload.error?.console_url ?? payload.console_url ?? violation?.url;
      throw new LarkServiceError('LARK_RESOURCE_DOWNLOAD_FAILED', `Lark message resource download failed: ${payload.msg || response.statusText} (code: ${payload.code ?? 'HTTP_ERROR'})`, 502, {
        upstreamCode: payload.code, upstreamHttpStatus: response.status,
        ...(consoleUrl ? { consoleUrl: String(consoleUrl) } : {}),
        ...(payload.error?.permission_violations ? { permissionViolations: payload.error.permission_violations } : {})
      });
    }
    return response;
  }

  async downloadMessageResource(messageId: string, fileKey: string, type: 'image' | 'file', callerSignal?: AbortSignal): Promise<LarkMessageResourceResult> {
    const resolvedMessageId = required(messageId, 'messageId');
    const resolvedFileKey = required(fileKey, 'fileKey');
    return this.withRequestBudget(async budgetSignal => {
      const signal = callerSignal ? AbortSignal.any([budgetSignal, callerSignal]) : budgetSignal;
      const token = await this.tenantToken(signal);
      const url = `${this.config.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}/resources/${encodeURIComponent(resolvedFileKey)}?type=${type}`;
      return executeWithLarkGate(this.config.appId, 'GET message resource', async () => {
        const response = await this.resourceResponse(url, token, signal);
        const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || undefined;
        let data: Uint8Array;
        try { data = new Uint8Array(await response.arrayBuffer()); }
        catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof TypeError)) throw error;
          throw new LarkServiceError('LARK_NETWORK_ERROR', `Lark resource stream failed: ${error.message}`, 502);
        }
        signal.throwIfAborted();
        return { data, ...(contentType ? { contentType } : {}) };
      }, { env: this.config.env, signal, canRetry: () => this.budget()!.remaining > 0, onFailure: () => { this.budget()!.remaining--; } });
    });
  }

  /** 飞书语音识别：16 kHz 单声道 16 位 PCM，建议 60 秒以内；需要 speech_to_text:speech，免费版租户不可用。 */
  async recognizeSpeech(pcm: Uint8Array, signal?: AbortSignal): Promise<string> {
    const payload = await this.request('/open-apis/speech_to_text/v1/speech/file_recognize', {
      body: { speech: { speech: Buffer.from(pcm).toString('base64') }, config: { file_id: randomBytes(8).toString('hex'), format: 'pcm', engine_type: '16k_auto' } },
      // 租户没开通或被限频时不能连累发消息的熔断器。
      sharedCircuit: false, ...(signal ? { signal } : {})
    });
    const text = payload.data?.recognition_text;
    if (typeof text !== 'string') throw new LarkServiceError('INVALID_LARK_RESPONSE', '语音识别响应未包含 recognition_text。', 502);
    return text.trim();
  }

  /** File-only disk API. Publish atomically; never assemble a large resource in memory. */
  async downloadMessageResourceToFile(messageId: string, fileKey: string, destination: string, callerSignal?: AbortSignal): Promise<{ contentType?: string }> {
    const resolvedMessageId = required(messageId, 'messageId');
    const resolvedFileKey = required(fileKey, 'fileKey');
    return this.withRequestBudget(async budgetSignal => {
      const signal = callerSignal ? AbortSignal.any([budgetSignal, callerSignal]) : budgetSignal;
      signal.throwIfAborted();
      const token = await this.tenantToken(signal);
      const url = `${this.config.baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(resolvedMessageId)}/resources/${encodeURIComponent(resolvedFileKey)}?type=file`;
      const temporary = await mkdtemp(join(dirname(destination), '.dutydeck-resource-partial-'));
      const path = join(temporary, 'resource');
      try {
        const file = await open(path, 'wx', 0o600);
        let contentType: string | undefined;
        try {
          const download = (start?: number, end?: number, total?: number) => executeWithLarkGate(this.config.appId, 'GET message resource', async () => {
            await file.truncate(start ?? 0);
            let response: Response;
            try { response = await this.resourceResponse(url, token, signal, start === undefined ? undefined : `bytes=${start}-${end}`); }
            catch (error) {
              // The documented full-GET size response negotiates Range; it is not a failed transport attempt.
              if (start === undefined && error instanceof LarkServiceError && error.upstreamCode === 234037
                && Number(error.details?.upstreamHttpStatus) === 400) return { rangeRequired: true as const };
              throw error;
            }
            try {
              const size = start === undefined ? undefined : validateResourceRange(response, start, end!, total);
              if (start === undefined && response.status !== 200) throw new ResourceRangeError('飞书附件完整下载未返回 HTTP 200。');
              await writeResourceStream(response, file, start ?? 0, signal, start === undefined ? undefined : end! - start + 1);
              contentType ??= response.headers.get('content-type')?.split(';')[0]?.trim() || undefined;
              return { total: size };
            } catch (error) {
              if (error instanceof ResourceStreamError) throw new LarkServiceError('LARK_NETWORK_ERROR', `Lark resource stream failed: ${error.message}`, 502);
              throw error;
            } finally { await response.body?.cancel().catch(() => {}); }
          }, { env: this.config.env, signal, canRetry: () => this.budget()!.remaining > 0, onFailure: () => { this.budget()!.remaining--; } });
          if ((await download()).rangeRequired) {
            const total = (await download(0, 0)).total!;
            for (let start = 1; start < total;) {
              const end = Math.min(total - 1, start + larkResourceRangeBytes - 1);
              await download(start, end, total);
              start = end + 1;
            }
            if ((await file.stat()).size !== total) throw new ResourceRangeError('飞书附件最终长度不符。');
          }
        } finally { await file.close(); }
        signal.throwIfAborted();
        await rename(path, destination);
        return { ...(contentType ? { contentType } : {}) };
      } finally { await rm(temporary, { recursive: true, force: true }); }
    });
  }

  async readDocument(urlInput: string, signal?: AbortSignal): Promise<{ url: string; title?: string; text: string; links: string[]; linkTitles: Array<{ url: string; title: string }>; linkError?: string }> {
    let url: URL;
    try { url = new URL(urlInput); } catch { throw new LarkServiceError('INVALID_DOCUMENT_URL', '文档链接必须是飞书或 Lark 的 https docx/wiki URL。', 400); }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !(/(^|\.)feishu\.cn$/.test(host) || /(^|\.)larksuite\.com$/.test(host) || /(^|\.)larkoffice\.com$/.test(host))) throw new LarkServiceError('INVALID_DOCUMENT_URL', '只允许读取飞书或 Lark 的 https docx/wiki 链接。', 400);
    const parts = url.pathname.split('/').filter(Boolean);
    const kind = parts.at(-2); let token = parts.at(-1);
    if ((kind !== 'docx' && kind !== 'wiki') || !token) throw new LarkServiceError('INVALID_DOCUMENT_URL', '只允许读取 docx 或 wiki 文档链接。', 400);
    if (kind === 'wiki') {
      const node = await this.request(`/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`, { method: 'GET', signal });
      if (node.data?.node?.obj_type !== 'docx' || !node.data?.node?.obj_token) throw new LarkServiceError('UNSUPPORTED_DOCUMENT_TYPE', '知识库节点不是 docx，不能读取。', 400);
      token = String(node.data.node.obj_token);
    }
    const raw = await this.request(`/open-apis/docx/v1/documents/${encodeURIComponent(token)}/raw_content`, { method: 'GET', signal });
    const text = raw.data?.content;
    if (typeof text !== 'string') throw new LarkServiceError('INVALID_LARK_RESPONSE', '文档读取响应未包含 raw_content。', 502);
    const links: string[] = [];
    const seen = new Set<string>();
    const linkTitles: Array<{ url: string; title: string }> = [];
    const titled = new Set<string>();
    let linkError: string | undefined;
    let pageToken: string | undefined;
    try {
      for (let page = 0; page < 5; page++) {
        const path = `/open-apis/docx/v1/documents/${encodeURIComponent(token)}/blocks?page_size=500${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
        const payload = await this.request(path, { method: 'GET', signal });
        if (!Array.isArray(payload.data?.items)) throw new Error('文档 blocks 响应未包含 items');
        for (const block of payload.data.items) {
          for (const value of Object.values(block as Record<string, any>)) {
            if (!value || typeof value !== 'object' || !Array.isArray((value as any).elements)) continue;
            for (const element of (value as any).elements) {
              for (const candidate of [element?.mention_doc?.url, element?.text_run?.text_element_style?.link?.url]) {
                if (typeof candidate === 'string' && candidate && !seen.has(candidate)) {
                  seen.add(candidate);
                  if (links.length < 100) links.push(candidate);
                  else linkError = '文档引用超过 100 个，后续链接未收集';
                }
                const title = element?.mention_doc?.url === candidate ? element?.mention_doc?.title : undefined;
                if (typeof title === 'string' && title.trim() && links.includes(candidate) && !titled.has(candidate)) {
                  titled.add(candidate);
                  linkTitles.push({ url: candidate, title: title.replace(/\s+/gu, ' ').trim().slice(0, 120) });
                }
              }
            }
          }
        }
        if (!payload.data.has_more) break;
        const nextToken = String(payload.data.page_token ?? '').trim();
        if (!nextToken || nextToken === pageToken || page === 4) {
          linkError = '文档 blocks 未完整读取，后续引用链接可能缺失';
          break;
        }
        pageToken = nextToken;
      }
    } catch (error) {
      signal?.throwIfAborted();
      linkError = `文档引用链接读取失败：${error instanceof Error ? error.message : String(error)}`;
    }
    return { url: url.toString(), ...(typeof raw.data?.title === 'string' ? { title: raw.data.title } : {}), text, links, linkTitles, ...(linkError ? { linkError } : {}) };
  }

  async getBotOpenId(): Promise<string> {
    const payload = await this.request('/open-apis/bot/v3/info', { method: 'GET' });
    return required(payload.bot?.open_id, 'bot.open_id');
  }

  /** 核验群身份和机器人自己身份的查询：失败不能触发熔断，把同一个应用的消息发送一起停掉。 */
  private identityProbe(path: string) { return this.request(path, { method: 'GET', sharedCircuit: false }); }

  async getBotInfo(): Promise<LarkBotInfo> {
    const payload = await this.identityProbe('/open-apis/bot/v3/info');
    return {
      appName: required(payload.bot?.app_name, 'bot.app_name'),
      openId: required(payload.bot?.open_id, 'bot.open_id'),
      ...(payload.bot?.avatar_url ? { avatarUrl: String(payload.bot.avatar_url) } : {}),
      ...(Number.isFinite(Number(payload.bot?.activate_status)) ? { activateStatus: Number(payload.bot.activate_status) } : {})
    };
  }

  /**
   * Read back the exact application resource addressed by the configured App
   * credential. A successful request proves that the tenant token can inspect
   * that App; when Lark includes an App ID or tenant key, callers can apply a
   * stricter equality check without exposing either value outside the probe.
   */
  async checkApplicationIdentity(expectedAppId: string): Promise<LarkApplicationIdentityCheck> {
    const appId = required(expectedAppId, 'expectedAppId');
    const payload = await this.identityProbe(`/open-apis/application/v6/applications/${encodeURIComponent(appId)}?lang=en_us`);
    const application = payload.data?.app ?? payload.data?.application ?? payload.data ?? {};
    const reportedAppId = String(application.app_id ?? application.appId ?? '').trim() || undefined;
    const tenantKey = String(application.tenant_key ?? application.tenantKey ?? '').trim() || undefined;
    return { verified: true, ...(reportedAppId ? { reportedAppId } : {}), ...(tenantKey ? { tenantKey } : {}) };
  }

  /**
   * 把注册表里的命令同步成应用的原生斜杠命令（飞书输入框里的 `/` 菜单）。
   *
   * 走的是本类的 tenant_access_token，而不是开放平台控制台会话：控制台会话带的是
   * 登录 cookie + CSRF、打的是控制台域，`/open-apis/*` 只认 tenant token，两者不能混用。
   * 因此这里同时复用 api-gate 的 per-appId 限流/退避/熔断与 LarkServiceError 归一化。
   *
   * 列表按飞书列表接口的惯例翻页（`has_more` + `page_token`，对齐 listPins）：
   * 响应没给续页标记就是全量，给了就接着取。把分页当不存在的代价是——首页之外的既有
   * 命令会被当成「不存在」而重复创建，逐条撞唯一性失败。翻页轮数按单应用 100 条上限封顶，
   * 服务端若一直回同一个 token 也不会把同步卡死。
   * 只增不改别人：远端存在而注册表里没有的命令可能是人手工加的，绝不删除。
   * 列表需要 application:app_slash_command:read；写操作需要 application:app_slash_command:write。
   */
  async syncSlashCommands(definitions: readonly LarkSlashCommandDefinition[]): Promise<LarkSlashCommandSyncResult> {
    const existing = new Map<string, { commandId: string; description: string }>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_SLASH_COMMAND_PAGES; page += 1) {
      const query = pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : '';
      const payload = await this.request(`/open-apis/application/v7/app_slash_commands${query}`, { method: 'GET' });
      for (const item of Array.isArray(payload.data?.items) ? payload.data.items : []) {
        const commandId = String(item?.command_id ?? '').trim();
        const command = String(item?.command ?? '').replace(/^\//, '').trim();
        if (!commandId || !command) continue;
        existing.set(command, { commandId, description: String(item?.description?.default_value ?? '').trim() });
      }
      const next = String(payload.data?.page_token ?? '').trim();
      if (payload.data?.has_more !== true || !next || next === pageToken) break;
      pageToken = next;
    }
    const created: string[] = [];
    const updated: string[] = [];
    for (const definition of definitions) {
      const description = { default_value: definition.description };
      const hit = existing.get(definition.command);
      if (!hit) {
        await this.request('/open-apis/application/v7/app_slash_commands', { body: { command: definition.command, description } });
        created.push(definition.command);
      } else if (hit.description !== definition.description) {
        await this.request(`/open-apis/application/v7/app_slash_commands/${encodeURIComponent(hit.commandId)}`, { method: 'PATCH', body: { description } });
        updated.push(definition.command);
      }
    }
    return { created, updated };
  }

  /** Read-only metadata needed to classify a configured GroupBinding. */
  async getChatPreflightInfo(chatIdInput: string): Promise<LarkChatPreflightInfo> {
    const chatId = required(chatIdInput, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const payload = await this.identityProbe(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}?user_id_type=open_id`);
    const chat = payload.data ?? {};
    const chatMode = String(chat.chat_mode ?? '').trim() || undefined;
    const chatStatus = String(chat.chat_status ?? '').trim() || undefined;
    const name = typeof chat.name === 'string' ? chat.name : undefined;
    const description = typeof chat.description === 'string' ? chat.description : undefined;
    return { ...(chatMode ? { chatMode } : {}), ...(chatStatus ? { chatStatus } : {}), ...(name ? { name } : {}), ...(description ? { description } : {}), ...(typeof chat.external === 'boolean' ? { external: chat.external } : {}) };
  }

  /** The tenant token implicitly identifies the bot whose membership is read. */
  async checkBotInChat(chatIdInput: string): Promise<boolean> {
    const chatId = required(chatIdInput, 'chatId');
    if (!chatId.startsWith('oc_')) throw new LarkServiceError('INVALID_CHAT_ID', 'chatId must start with oc_', 400);
    const payload = await this.identityProbe(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`);
    if (typeof payload.data?.is_in_chat !== 'boolean') throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark membership response did not include is_in_chat', 502);
    return payload.data.is_in_chat;
  }

  /** Configuration refreshes discard failures, including results from requests already in flight. */
  clearIdentityFailures(): void { this.identityFailures = new Map(); }

  private identityRequest(path: string, options: { sharedCircuit?: false } = {}) {
    return this.withRequestBudget(async signal => {
      signal.throwIfAborted();
      const failures = this.identityFailures;
      const cached = failures.get(path);
      if (cached && cached.expiresAt > Date.now()) throw cached.error;
      failures.delete(path);
      try { return await this.request(path, { method: 'GET', ...options }); }
      catch (error) {
        // Only explicit invalid/cross-app/not-visible identity codes are definitive.
        // Permission scopes, throttling and transport failures must remain retryable.
        if (error instanceof LarkServiceError && error.code === 'LARK_OPENAPI_ERROR' && !signal.aborted
          && [41050, 41012, 40001, 99992361].includes(error.upstreamCode)
          && [200, 400, 403, 404].includes(Number(error.details?.upstreamHttpStatus))) {
          failures.delete(path);
          if (failures.size >= 1000) failures.delete(failures.keys().next().value!);
          failures.set(path, { error, expiresAt: Date.now() + 60_000 });
        }
        throw error;
      }
    });
  }

  async getUserEmails(openId: string): Promise<string[]> {
    const payload = await this.identityRequest(`/open-apis/contact/v3/users/${encodeURIComponent(required(openId, 'openId'))}?user_id_type=open_id`);
    const user = payload.data?.user ?? {};
    return [...new Set([user.email, user.enterprise_email].map(value => String(value ?? '').trim().toLowerCase()).filter(Boolean))];
  }

  async checkIdentityResolution(): Promise<LarkIdentityResolutionCheck> {
    const payload = await this.request('/open-apis/contact/v3/scopes?user_id_type=open_id&page_size=100', { method: 'GET' });
    const sampleOpenId = (Array.isArray(payload.data?.user_ids) ? payload.data.user_ids : [])
      .map((value: unknown) => String(value ?? '').trim()).find(Boolean);
    if (!sampleOpenId) {
      throw new LarkServiceError(
        'LARK_CONTACT_DATA_SCOPE_EMPTY',
        '身份解析预检失败：应用通讯录数据权限中没有可用于校验的用户。请把至少一位用户（建议包含测试发送人）加入应用通讯录可见范围；资源点 GET /open-apis/contact/v3/scopes。',
        409
      );
    }
    const userPayload = await this.request(`/open-apis/contact/v3/users/${encodeURIComponent(sampleOpenId)}?user_id_type=open_id`, { method: 'GET' });
    const email = String(userPayload.data?.user?.email ?? '').trim().toLowerCase();
    if (!email) {
      throw new LarkServiceError(
        'LARK_EMAIL_PERMISSION_REQUIRED',
        '身份解析预检失败：可见用户未返回邮箱。请开通 contact:user.email:readonly（用户邮箱信息），并确认该用户已配置邮箱；资源点 GET /open-apis/contact/v3/users/:open_id。',
        409
      );
    }
    return { verified: true, sampleOpenId, sampleEmails: [email] };
  }

  /** Preserve the contact lookup's numeric-code contract while using the common HTTP path. */
  private async contactRequest(path: string, options: { method?: string; body?: unknown; sharedCircuit?: false }) {
    try { return await (options.method === 'GET' ? this.identityRequest(path, options) : this.request(path, options)); }
    catch (error) {
      if (error instanceof LarkServiceError && error.code === 'LARK_OPENAPI_ERROR') {
        const code = error.upstreamCode;
        throw Object.assign(new Error(error.message), { code: Number.isFinite(code) ? code : undefined, data: error.details?.upstreamData });
      }
      throw error;
    }
  }

  /**
   * 按 open_id（ou_）或 union_id（on_）查询用户。返回 undefined 表示 code:0
   * 但响应里没有 user（明确不存在 = definitive miss）；业务码非零或网络错误
   * 一律 throw（definitive 码由 owner-identity 识别，其余按 inconclusive）。
   */
  async getContactUser(id: string, idType: ContactIdType, options: { sharedCircuit?: false } = {}): Promise<ContactUser | undefined> {
    const userId = required(id, 'id');
    const res = await this.contactRequest(`/open-apis/contact/v3/users/${encodeURIComponent(userId)}?user_id_type=${idType}`, { method: 'GET', ...options });
    const user = res?.data?.user;
    if (!user || typeof user !== 'object') return undefined;
    return {
      ...(user.open_id ? { openId: String(user.open_id) } : {}),
      ...(user.union_id ? { unionId: String(user.union_id) } : {}),
      ...(user.name ? { name: String(user.name) } : {})
    };
  }

  /** 通过完整邮箱解析用户 ID（存在性校验用）；干净空响应返回 undefined。 */
  async batchGetIdByEmail(email: string): Promise<string | undefined> {
    return this.batchGetId({ emails: [required(email, 'email')] });
  }

  /** 通过手机号解析用户 ID（存在性校验用）；干净空响应返回 undefined。 */
  async batchGetIdByMobile(mobile: string): Promise<string | undefined> {
    return this.batchGetId({ mobiles: [required(mobile, 'mobile')] });
  }

  private async batchGetId(key: { emails?: string[]; mobiles?: string[] }): Promise<string | undefined> {
    const res: { code?: number; data?: { user_list?: Array<{ user_id?: string }> } } = await this.contactRequest('/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id', { body: { ...key, include_resigned: false } });
    const list = Array.isArray(res?.data?.user_list) ? res.data.user_list : [];
    const hit = list.find(user => typeof user?.user_id === 'string' && user.user_id);
    return hit ? String(hit.user_id) : undefined;
  }

  private async tenantToken(signal?: AbortSignal, sharedCircuit?: false) {
    const caller = this.budget()!;
    signal = signal ? AbortSignal.any([caller.signal, signal]) : caller.signal;
    signal.throwIfAborted();
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;
    if (caller.remaining <= 0) throw new LarkServiceError('LARK_REQUEST_BUDGET_EXHAUSTED', '飞书请求的总尝试预算已用尽，等待持久化对账重投。', 503);
    if (!this.tokenFlight) {
      const flight = { abort: new AbortController(), waiters: new Set<(error: unknown) => void>(), settled: false, promise: undefined as unknown as Promise<string> };
      // Authentication owns its deadline; no waiter's cancellation or ALS budget owns the shared I/O.
      const budgets = new Map(requestBudgets.getStore());
      budgets.delete(this);
      flight.promise = requestBudgets.run(budgets, () => this.withRequestBudget(async () => {
        const payload = await this.request('/open-apis/auth/v3/tenant_access_token/internal/', {
          token: false, signal: flight.abort.signal, body: { app_id: this.config.appId, app_secret: this.config.appSecret }, sharedCircuit,
          onFailure: error => { for (const failed of flight.waiters) failed(error); }
        });
        flight.abort.signal.throwIfAborted();
        const token = payload.tenant_access_token;
        if (!token) throw new LarkServiceError('INVALID_LARK_RESPONSE', 'Lark token response did not include tenant_access_token', 502);
        this.token = token;
        this.tokenExpiresAt = Date.now() + Math.max(60, Number(payload.expire ?? 7200) - 60) * 1000;
        return token as string;
      }));
      this.tokenFlight = flight;
      const clear = () => { flight.settled = true; if (this.tokenFlight === flight) this.tokenFlight = undefined; };
      void flight.promise.then(clear, clear);
    }
    const flight = this.tokenFlight;
    let failed: (error: unknown) => void = () => {};
    let onAbort: () => void = () => {};
    try {
      return await Promise.race([flight.promise, new Promise<never>((_, reject) => {
        failed = error => {
          if (--caller.remaining > 0) return;
          // One exhausted caller must not mark the error seen by the other waiters.
          const exhausted = error instanceof Error
            ? Object.assign(Object.create(Object.getPrototypeOf(error)), error, { message: error.message, name: error.name, larkRequestExhausted: true })
            : error;
          reject(exhausted);
        };
        flight.waiters.add(failed);
        onAbort = () => reject(signal!.reason);
        signal!.addEventListener('abort', onAbort, { once: true });
        if (signal!.aborted) onAbort();
      })]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      flight.waiters.delete(failed);
      if (flight.waiters.size === 0) {
        if (this.tokenFlight === flight) this.tokenFlight = undefined;
        if (!flight.settled) flight.abort.abort(new DOMException('Lark authentication has no waiters', 'AbortError'));
      }
    }
  }

  private request(path: string, options: { method?: string; body?: unknown; token?: boolean; form?: FormData; retry?: boolean; beforeSend?: LarkWriteGuard; signal?: AbortSignal; onFailure?: (error: unknown) => void; sharedCircuit?: false }) {
    return this.withRequestBudget(async budgetSignal => {
      const signal = options.signal ? AbortSignal.any([budgetSignal, options.signal]) : budgetSignal;
      const headers: Record<string, string> = options.form ? {} : { 'content-type': 'application/json; charset=utf-8' };
      signal.throwIfAborted();
      if (options.token !== false) headers.authorization = `Bearer ${await this.tenantToken(signal, options.sharedCircuit)}`;
      try {
        return await executeWithLarkGate(this.config.appId, `${options.method ?? 'POST'} ${path.split('?')[0]}`, async () => {
          const response = await this.fetch(`${this.config.baseUrl}${path}`, {
            method: options.method ?? 'POST', headers, ...(options.signal ? { signal } : {}),
            ...(options.form ? { body: options.form } : options.body === undefined ? {} : { body: JSON.stringify(options.body) })
          });
          if (!response) throw new LarkServiceError('LARK_NETWORK_ERROR', 'Lark OpenAPI request returned no response', 502);
          const payload = await response.json().catch(error => { signal.throwIfAborted(); if (error instanceof SyntaxError) return {}; throw error; }) as any;
          signal.throwIfAborted();
          if (!response.ok || payload.code !== 0) {
            const message = payload.msg || payload.message || `${response.status} ${response.statusText}`;
            const violation = Array.isArray(payload.error?.permission_violations) ? payload.error.permission_violations[0] : undefined;
            const consoleUrl = payload.error?.console_url ?? payload.console_url ?? violation?.url;
            const retryAfterMs = retryAfterMsFromHeaders(response.headers);
            throw new LarkServiceError('LARK_OPENAPI_ERROR', `Lark OpenAPI request failed: ${message} (code: ${payload.code ?? 'HTTP_ERROR'})`, 502, {
              upstreamCode: payload.code, upstreamHttpStatus: response.status, upstreamData: payload.data,
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              ...(consoleUrl ? { consoleUrl: String(consoleUrl) } : {}),
              ...(payload.error?.permission_violations ? { permissionViolations: payload.error.permission_violations } : {})
            });
          }
          return payload;
        }, { env: options.retry === false ? { ...this.config.env, LARK_API_RETRY_MAX_ATTEMPTS: '0' } : this.config.env, signal,
          beforeAttempt: options.beforeSend, sharedCircuit: options.sharedCircuit,
          canRetry: () => this.budget()!.remaining > 0,
          onFailure: error => {
            if (options.retry !== false) this.budget()!.remaining--;
            options.onFailure?.(error);
          } });
      } catch (error) {
        if (this.budget()!.remaining <= 0 && error instanceof Error) Object.assign(error, { larkRequestExhausted: true });
        if (error instanceof LarkCircuitOpenError) {
          throw new LarkServiceError('LARK_CIRCUIT_OPEN', '飞书 OpenAPI 连续失败已触发熔断，暂时停止外发请求。请稍后重试，或检查机器人凭据与网络连通性。', 503, {
            appId: error.appId, openedAt: new Date(error.openedAt).toISOString()
          });
        }
        throw error;
      }
    });
  }

  /**
   * 飞书任务智能体通道（task-agent.ts）唯一的出网入口：复用本类的 tenant token 缓存、
   * api-gate 的 per-appId 限流/退避/熔断与 LarkServiceError 归一化，不另起 HTTP 客户端。
   */
  async callOpenApi(path: string, options: { method?: string; body?: unknown } = {}): Promise<any> {
    return await this.request(path, options);
  }

  private requestForm(path: string, form: FormData, beforeSend?: LarkWriteGuard) {
    return this.request(path, { form, beforeSend });
  }
}

export function createLarkCardService(env: NodeJS.ProcessEnv = process.env, fetcher: Fetch = globalThis.fetch, input: LarkBotConfigInput = {}) {
  return new LarkCardService(loadLarkBotConfig(env, input), fetcher);
}
