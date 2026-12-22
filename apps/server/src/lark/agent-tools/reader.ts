import { isSideMessage, withoutSideMessages } from '../inbox/side-question.js';
import {
  type Session,
  parseLarkSourceId,
  type ConfigRepository,
  type TaskRecord,
  type ChannelMapping,
  type CollaborationObservation,
  type CollaborationTeamContext
} from '@dutydeck/shared';
import { type LarkAgentSessionBinding, larkAgentSessionBinding } from '../../agent-host/turn-authority.js';
import { type TaskResultRepositories, resolveTaskResultAttemptId, readTaskAttemptResult } from '../../tasks/results.js';
import { resolveExplicitFinalContext, readExplicitFinal } from '../delivery/explicit-final.js';
import type {
  HistoryTaskInput,
  AgentToolsReaderContext,
  ToolContext,
  AgentGroupPeer,
  AgentGroupMember,
  AgentGroupMessage,
  AgentGroupMessagesResult
} from './tool-types.js';
import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import {
  flat,
  groupLarkError,
  renderMessageContent,
  normalizeLimit,
  parseTimestampMs,
  maxMessageLimit,
  clip
} from './helpers.js';
import { type LarkBotInfo, LarkServiceError, type LarkChatMember, type LarkChatMessage } from '../api/client.js';
import { readLarkConfigs, readLarkConfig } from '../../bots/config.js';
import { GroupMessageCursor } from './message-cursor.js';
import { parseLarkMessageContent } from '../inbox/message-content.js';
import { createHash } from 'node:crypto';
import { withLarkContextReadTimeout } from './context-read-timeout.js';
import { clock } from '../context/group-task-context.js';

const historyScanLimit = 500;
const teamSearchEntryLimit = 30;
export const teamSearchTextLimit = 8_000;
/** 同一机器人、同一聊天的飞书任务会话；群参与的后台委托会话除外（记忆、判定、leader 会话的 source 不是 lark）。 */
function inChat(session: Pick<Session, 'source' | 'sourceId'>, binding: LarkAgentSessionBinding) {
  if (session.source !== 'lark' || !session.sourceId) return false;
  const { appId, chatId, chatType, scope } = parseLarkSourceId(session.sourceId);
  return appId === binding.appId && chatId === binding.chatId && chatType === binding.chatType && scope[0] !== 'collaboration';
}

/**
 * 任务的最终答复。这一轮用 group send --final 交付过答复时取那条记录（此时助手文本往往只剩一句确认）；
 * 否则取法同记忆提取管线：原任务及其安全自动容量重试正常完成时的助手文本。都读不到时没有回答。
 */
type HistoryAnswerRead = { readStatus: 'missing' | 'unsettled' | 'read_error' | 'completed'; source?: 'explicit_final' | 'attempt'; text?: string; error?: string };

async function readHistoryAnswer(repos: TaskResultRepositories, store: ConfigRepository, session: Session, task: TaskRecord, cards: ChannelMapping[] | undefined): Promise<HistoryAnswerRead> {
  let source: HistoryAnswerRead['source'];
  try {
    const attemptId = repos.execution.getTaskExecution(task.id)?.attempts.find(item => item.number === 1)?.attemptId;
    if (!attemptId) return { readStatus: ['queued', 'running', 'reconcile_required'].includes(task.status) ? 'unsettled' : 'missing' };
    const resultAttemptId = resolveTaskResultAttemptId(repos, task.sessionId, task.id, attemptId);
    if (!resultAttemptId) return { readStatus: 'missing' };
    const binding = larkAgentSessionBinding(session);
    const final = cards && binding ? await resolveExplicitFinalContext(cards, binding, { taskId: task.id, attemptId: resultAttemptId }) : undefined;
    if (final) source = 'explicit_final';
    const explicit = final ? await readExplicitFinal(store, final, true) : undefined;
    if (explicit !== undefined) return { readStatus: 'completed', source: 'explicit_final', text: explicit };
    source = 'attempt';
    const read = readTaskAttemptResult(repos, task.sessionId, task.id, attemptId);
    if (read.status !== 'settled') return { readStatus: 'unsettled', source: 'attempt' };
    if (read.result.outcome !== 'completed' || !read.result.output.text) return { readStatus: 'missing', source: 'attempt' };
    return { readStatus: 'completed', source: 'attempt', text: read.result.output.text };
  } catch (error) {
    return { readStatus: 'read_error', ...(source ? { source } : {}), error: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'HISTORY_SOURCE_READ_FAILED' };
  }
}

async function taskAnswer(repos: TaskResultRepositories, store: ConfigRepository, session: Session, task: TaskRecord, cards: ChannelMapping[] | undefined): Promise<string | undefined> {
  try {
    const attemptId = repos.execution.getTaskExecution(task.id)?.attempts.find(item => item.number === 1)?.attemptId;
    if (!attemptId) return undefined;
    // 与交付时同一套路由：用任务所在会话的绑定从卡片映射还原 scope，只认通过校验的记录。
    const resultAttemptId = resolveTaskResultAttemptId(repos, task.sessionId, task.id, attemptId);
    if (!resultAttemptId) return undefined;
    const binding = larkAgentSessionBinding(session);
    const final = cards && binding ? await resolveExplicitFinalContext(cards, binding, { taskId: task.id, attemptId: resultAttemptId }) : undefined;
    const explicit = final ? (await readExplicitFinal(store, final))?.trim() : undefined;
    if (explicit) return explicit;
    const read = readTaskAttemptResult(repos, task.sessionId, task.id, attemptId);
    return read.status === 'settled' && read.result.outcome === 'completed' ? read.result.output.text.trim() || undefined : undefined;
  } catch { return undefined; }
}

interface HistoryCursor { version: 1; scope: string; taskId: string; field: 'request' | 'answer'; digest: string; offset: number; length: number }

function historyRange(input: HistoryTaskInput, scope: string, taskId: string) {
  const invalid = () => { throw new AgentGroupToolError('HISTORY_INVALID_RANGE', 'field 只能为 request/answer；offset 为非负整数，length 为 1-8000 的整数；cursor 不能与 field/offset/length 同用。', 400); };
  const length = input.length ?? 4_000;
  if (input.cursor !== undefined) {
    if (input.field !== undefined || input.offset !== undefined || input.length !== undefined || typeof input.cursor !== 'string' || !input.cursor || input.cursor.length > 2_000) invalid();
    let cursor: HistoryCursor;
    try { cursor = JSON.parse(Buffer.from(input.cursor!, 'base64url').toString('utf8')); } catch { return invalid(); }
    if (!cursor! || cursor.version !== 1 || cursor.scope !== scope || cursor.taskId !== taskId || !['request', 'answer'].includes(cursor.field)
      || typeof cursor.digest !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.digest) || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0
      || !Number.isInteger(cursor.length) || cursor.length < 1 || cursor.length > 8_000) invalid();
    return { field: cursor.field, offset: cursor.offset, length: cursor.length, digest: cursor.digest };
  }
  if (!['request', 'answer'].includes(input.field ?? '') || !Number.isSafeInteger(input.offset ?? 0) || (input.offset ?? 0) < 0
    || !Number.isInteger(length) || length < 1 || length > 8_000) invalid();
  return { field: input.field as 'request' | 'answer', offset: input.offset ?? 0, length };
}
const splitsSurrogate = (text: string, at: number) => at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]!) && /[\uDC00-\uDFFF]/.test(text[at]!);
function teamSearchLine(item: CollaborationObservation) {
  if (item.source === 'lark.team.followup') {
    try {
      const followup = JSON.parse(item.text) as { goal?: string; status?: string; progress?: string; result?: string };
      return { sender: '事项', body: flat([`[${followup.status}] ${followup.goal}`, followup.progress && `进展：${followup.progress}`, followup.result && `结果：${followup.result}`].filter(Boolean).join('；')) };
    } catch { /* 按原文展示 */ }
  }
  return { sender: `${item.senderId ?? '未知'}(${item.senderKind})`, body: flat(item.text) };
}

export async function self(ctx: AgentToolsReaderContext, token?: string) {
  const context = await ctx.context(token, 'group_tools.read');
  let bot: LarkBotInfo;
  try { bot = await context.client.getBotInfo(); }
  catch (error) {
    if (error instanceof LarkServiceError) throw groupLarkError('self', error);
    throw error;
  }
  return {
    sessionId: context.sessionId,
    chatId: context.chatId,
    bot: { appId: context.appId, name: context.config.name ?? bot.appName, openId: bot.openId, agentId: context.config.defaultAgentId },
    policy: { canRead: true, canDiscoverPeers: true, canSend: context.config.groupToolsAllowSend }
  };
}

async function allChatMembers(ctx: AgentToolsReaderContext, context: ToolContext, memberTypes: Array<'user' | 'bot'>, operation: 'peers' | 'members') {
  const members: LarkChatMember[] = [];
  let pageToken: string | undefined;
  let securityLimited = false;
  for (let page = 0; page < 10; page++) {
    const result = await ctx.authorized(context, operation, () => context.client.listChatMembers({ chatId: context.chatId, memberTypes, pageSize: 100, ...(pageToken ? { pageToken } : {}) }));
    members.push(...result.items);
    securityLimited ||= result.securityLimited;
    if (!result.hasMore || !result.pageToken) return { members, securityLimited };
    pageToken = result.pageToken;
  }
  return { members, securityLimited: true };
}

export async function peersFor(ctx: AgentToolsReaderContext, context: ToolContext) {
  const { members, securityLimited } = await allChatMembers(ctx, context, ['bot'], 'peers');
  const configs = (await readLarkConfigs(ctx.configs)).filter(config => config.appId !== context.appId && config.defaultAgentId && config.groupToolsEnabled);
  // 本实例管理但未直接按 appId 匹配到的 bot，需要通过身份解析按 openId 匹配。
  const resolved = await Promise.all(configs.map(async config => {
    const directMember = members.find(member => member.appId === config.appId);
    if (directMember) return { config, member: directMember };
    try { return { config, info: await ctx.identityFor(config) }; }
    catch { return undefined; }
  }));
  const memberByOpenId = new Map(members.flatMap(member => {
    const openId = member.openId ?? (member.memberId.startsWith('ou_') ? member.memberId : undefined);
    return openId ? [[openId, member] as const] : [];
  }));
  // 收集本实例管理的 peer（有 agentId），按 memberId 索引。
  const managedByMemberId = new Map<string, AgentGroupPeer>();
  for (const item of resolved) {
    if (!item) continue;
    const member = item.member ?? memberByOpenId.get(item.info!.openId);
    if (!member) continue;
    managedByMemberId.set(member.memberId, {
      appId: item.config.appId,
      name: item.config.name ?? item.info?.appName ?? member.name,
      agentId: item.config.defaultAgentId,
      memberId: member.memberId,
      openId: member.openId ?? item.info?.openId
    });
  }
  // 返回群内所有机器人：本实例管理的带 agentId，其余不带 agentId。
  const peers = members
    .filter(member => member.appId !== context.appId)
    .map(member => managedByMemberId.get(member.memberId) ?? {
      appId: member.appId ?? member.memberId,
      name: member.name,
      memberId: member.memberId,
      ...(member.openId ? { openId: member.openId } : {})
    });
  return { chatId: context.chatId, peers, securityLimited };
}

export async function peers(ctx: AgentToolsReaderContext, token?: string) {
  return peersFor(ctx, await ctx.context(token, 'group_tools.discover'));
}

export async function bots(ctx: AgentToolsReaderContext, token?: string) {
  return peersFor(ctx, await ctx.context(token, 'group_tools.discover'));
}

export async function membersFor(ctx: AgentToolsReaderContext, context: ToolContext) {
  const { members, securityLimited } = await allChatMembers(ctx, context, ['user'], 'members');
  return {
    chatId: context.chatId,
    members: members.map((member): AgentGroupMember => ({
      name: member.name,
      memberId: member.memberId,
      ...(member.openId ? { openId: member.openId } : {})
    })),
    securityLimited
  };
}

export async function members(ctx: AgentToolsReaderContext, token?: string) {
  return membersFor(ctx, await ctx.context(token, 'group_tools.discover'));
}

export async function isConfiguredPeer(ctx: AgentToolsReaderContext, appId: string, chatId: string, senderOpenId: string) {
  const config = await readLarkConfig(ctx.configs, appId);
  if (!config?.groupToolsEnabled || !chatId.startsWith('oc_') || !senderOpenId.startsWith('ou_')) return false;
  const context: ToolContext = { sessionId: '', appId, chatId, chatType: 'group', config, client: ctx.clientFor(config) };
  const { peers } = await peersFor(ctx, context);
  // 只有本实例管理的 peer（带 agentId）才是可信任的协作 Agent。
  return peers.some(peer => peer.agentId && (peer.openId === senderOpenId || peer.memberId === senderOpenId));
}

type MessagePosition = Pick<LarkChatMessage, 'createTime' | 'messageId'>;

function compareMessages(left: MessagePosition, right: MessagePosition) {
  return Number(left.createTime) - Number(right.createTime) || left.messageId.localeCompare(right.messageId);
}

function normalizeMessage(message: LarkChatMessage, content: string): AgentGroupMessage {
  return {
    messageId: message.messageId,
    messageType: message.messageType,
    createTime: message.createTime,
    sender: message.sender,
    content,
    mentions: message.mentions,
    deleted: message.deleted,
    updated: message.updated,
    ...(message.threadId ? { threadId: message.threadId } : {})
  };
}

async function normalizeMessages(items: LarkChatMessage[]): Promise<AgentGroupMessage[]> {
  const messages: AgentGroupMessage[] = [];
  for (const message of items) {
    messages.push(normalizeMessage(message, await renderMessageContent(message)));
  }
  return messages;
}

export async function messagesFor(
  ctx: AgentToolsReaderContext,
  context: ToolContext,
  input: { after?: string; limit?: number; since?: string; until?: string; query?: string }
): Promise<AgentGroupMessagesResult> {
  const limit = normalizeLimit(input.limit);
  if (input.after && (input.since !== undefined || input.until !== undefined || input.query !== undefined)) {
    throw new AgentGroupToolError('GROUP_MESSAGES_INVALID_RANGE', '--after 不能与 --since/--until/--query 同时使用。', 400);
  }

  let startTime: number | undefined;
  let endTime: number | undefined;
  let sinceMs: number | undefined;
  let untilMs: number | undefined;

  if (input.since !== undefined) {
    try {
      sinceMs = parseTimestampMs(input.since);
      startTime = Math.max(0, Math.floor(sinceMs / 1000));
    } catch {
      throw new AgentGroupToolError('GROUP_MESSAGES_INVALID_RANGE', 'since 时间格式无法解析。', 400);
    }
  }

  if (input.until !== undefined) {
    try {
      untilMs = parseTimestampMs(input.until);
      endTime = Math.max(0, Math.floor(untilMs / 1000));
    } catch {
      throw new AgentGroupToolError('GROUP_MESSAGES_INVALID_RANGE', 'until 时间格式无法解析。', 400);
    }
  }

  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    throw new AgentGroupToolError('GROUP_MESSAGES_INVALID_RANGE', 'since 不能晚于 until。', 400);
  }

  // 话题内的消息拉取优先按 threadId 限定范围，避免拿到群里其他话题的消息；
  // 非话题群聊（按 user/message 隔离）则按 chatId 拉取整个群。
  const threadId = await resolveThreadId(ctx, context);
  const container = threadId ? { threadId } : { chatId: context.chatId };

  const hasTimeWindow = startTime !== undefined || endTime !== undefined;
  const hasQuery = input.query !== undefined;

  if (!hasTimeWindow && !hasQuery) {
    const after = GroupMessageCursor.parse(input.after);
    if (!after) {
      const requestStartedAt = Date.now();
      const result = await ctx.authorized(context, 'messages', () => context.client.listChatMessages({ ...container, order: 'desc', pageSize: limit }));
      const items = (await withoutSideMessages(result.items, context.appId, ctx.configs)).sort(compareMessages);
      const latest = items.at(-1);
      return { chatId: context.chatId, messages: await normalizeMessages(items), cursor: (latest ? GroupMessageCursor.fromMessage(latest) : GroupMessageCursor.at(requestStartedAt)).encode() };
    }

    const items: LarkChatMessage[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 10 && items.length < limit; page++) {
      const result = await ctx.authorized(context, 'messages', () => context.client.listChatMessages({
        ...container,
        order: 'asc',
        pageSize: maxMessageLimit,
        startTime: Math.max(0, Math.floor(after.createTime / 1_000) - 1),
        ...(pageToken ? { pageToken } : {})
      }));
      items.push(...(await withoutSideMessages(result.items, context.appId, ctx.configs)).filter(message => after.includes(message)).slice(0, limit - items.length));
      if (!result.hasMore || !result.pageToken) break;
      pageToken = result.pageToken;
    }
    items.sort(compareMessages);
    const latest = items.at(-1);
    return { chatId: context.chatId, messages: await normalizeMessages(items), cursor: latest ? GroupMessageCursor.fromMessage(latest).encode() : input.after };
  }

  const queryTerms = hasQuery
    ? input.query!.trim().toLowerCase().split(/\s+/).filter(Boolean)
    : [];

  const requestStartedAt = Date.now();
  const messages: AgentGroupMessage[] = [];
  let scannedCount = 0;
  let pageToken: string | undefined;
  let pageCount = 0;
  let lastHasMore = false;

  for (let page = 0; page < 10 && messages.length < limit; page++) {
    pageCount++;
    const result = await ctx.authorized(context, 'messages', () => context.client.listChatMessages({
      ...container,
      order: 'desc',
      pageSize: maxMessageLimit,
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
      ...(pageToken ? { pageToken } : {})
    }));
    lastHasMore = result.hasMore === true;

    for (const message of await withoutSideMessages(result.items, context.appId, ctx.configs)) {
      scannedCount++;
      const content = await renderMessageContent(message);
      if (hasQuery) {
        const lowerContent = content.toLowerCase();
        if (!queryTerms.every(term => lowerContent.includes(term))) continue;
      }
      messages.push(normalizeMessage(message, content));
      if (messages.length >= limit) break;
    }

    if (messages.length >= limit) break;
    if (!result.hasMore || !result.pageToken) break;
    pageToken = result.pageToken;
  }

  messages.sort(compareMessages);
  const latest = messages.at(-1);
  const isTruncated = hasQuery && pageCount === 10 && lastHasMore && messages.length < limit;

  return {
    chatId: context.chatId,
    messages,
    cursor: (latest ? GroupMessageCursor.fromMessage(latest) : GroupMessageCursor.at(requestStartedAt)).encode(),
    ...(hasQuery ? { scanned: scannedCount } : {}),
    ...(isTruncated ? { truncated: true } : {})
  };
}

export async function messages(ctx: AgentToolsReaderContext, token: string | undefined, input: { after?: string; limit?: number; since?: string; until?: string; query?: string } = {}) {
  return messagesFor(ctx, await ctx.context(token, 'group_tools.read'), input);
}

export async function message(ctx: AgentToolsReaderContext, token: string | undefined, input: { messageId: string }) {
  const context = await ctx.context(token, 'group_tools.read');
  const messageId = input.messageId?.trim();
  if (!messageId) throw new AgentGroupToolError('GROUP_MESSAGE_ID_REQUIRED', 'messageId 不能为空。', 400);
  if (!messageId.startsWith('om_')) {
    throw new AgentGroupToolError('INVALID_GROUP_MESSAGE_ID', 'messageId 只能使用 om_* 消息 ID。', 400);
  }
  const message = await ctx.authorized(context, 'message', () => context.client.getMessage(messageId));
  await ctx.assertMessageScope(context, message);
  if (await isSideMessage(message, context.appId, ctx.configs)) throw new AgentGroupToolError('GROUP_MESSAGE_UNAVAILABLE', '消息不可用于任务上下文。', 404);
  // 拉取单条消息时，若为合并转发（merge_forward），展开其转发的子消息内容。
  const parsed = await parseLarkMessageContent(message.messageType, message.rawContent, {
    messageId: message.messageId,
    fetchMessageItems: (id) => context.client.getMessageItems(id).then(items => withoutSideMessages(items, context.appId, ctx.configs)).then(items => items.map(item => ({
      messageId: item.messageId,
      messageType: item.messageType,
      content: item.rawContent,
      sender: item.sender,
      upperMessageId: item.upperMessageId
    })))
  });
  return {
    messageId: message.messageId,
    messageType: message.messageType,
    createTime: message.createTime,
    sender: message.sender,
    content: parsed.text,
    mentions: message.mentions,
    ...(message.threadId ? { threadId: message.threadId } : {})
  };
}

/** 本聊天全部任务，新到旧。 */
async function chatTasks(ctx: AgentToolsReaderContext, context: ToolContext) {
  const repos = ctx.options.history;
  if (!repos) throw new AgentGroupToolError('HISTORY_UNAVAILABLE', '当前服务未接入会话历史。', 503);
  const sessions = new Map<string, Session>();
  const tasks: TaskRecord[] = [];
  for (const session of await repos.sessions.list()) {
    if (!inChat(session, context)) continue;
    sessions.set(session.id, session);
    tasks.push(...await repos.tasks.listBySession(session.id));
  }
  // 结果卡映射按会话 + 任务分组，每行只解析一次。
  const cards = new Map<string, ChannelMapping[]>();
  for (const row of await repos.channelMappings.list(`lark-card:${context.appId}`)) {
    if (!sessions.has(row.sessionId)) continue;
    let taskId: unknown;
    try { taskId = (JSON.parse(row.extra ?? '{}') as { runtime_task_id?: unknown }).runtime_task_id; } catch { continue; }
    if (typeof taskId === 'string') cards.set(`${row.sessionId}\0${taskId}`, [...cards.get(`${row.sessionId}\0${taskId}`) ?? [], row]);
  }
  return {
    tasks: tasks.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)),
    answer: (task: TaskRecord) => taskAnswer(repos, ctx.configs, sessions.get(task.sessionId)!, task, cards.get(`${task.sessionId}\0${task.id}`)),
    readAnswer: (task: TaskRecord) => readHistoryAnswer(repos, ctx.configs, sessions.get(task.sessionId)!, task, cards.get(`${task.sessionId}\0${task.id}`))
  };
}

export async function history(ctx: AgentToolsReaderContext, token: string | undefined, input: { limit?: number; since?: string; until?: string; query?: string } = {}) {
  const context = await ctx.context(token, 'group_tools.read');
  const limit = normalizeLimit(input.limit);
  const bound = (value: string | undefined, name: string) => {
    if (value === undefined) return undefined;
    try { return parseTimestampMs(value); }
    catch { throw new AgentGroupToolError('HISTORY_INVALID_RANGE', `${name} 时间格式无法解析。`, 400); }
  };
  const since = bound(input.since, 'since'), until = bound(input.until, 'until');
  if (since !== undefined && until !== undefined && since > until) throw new AgentGroupToolError('HISTORY_INVALID_RANGE', 'since 不能晚于 until。', 400);
  const terms = input.query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const { tasks, answer: answerOf } = await chatTasks(ctx, context);
  // 正在执行本命令的这一轮总会命中自己的关键词，不列出。
  const current = ctx.options.workbenchTask?.(context.sessionId)?.taskId;
  const items = [];
  let scanned = 0, truncated = false;
  for (const task of tasks) {
    if (items.length >= limit) break;
    const at = Date.parse(task.createdAt);
    if (task.id === current || (since !== undefined && at < since) || (until !== undefined && at > until)) continue;
    if (terms.length && scanned >= historyScanLimit) { truncated = true; break; }
    scanned++;
    const answer = await answerOf(task);
    if (terms.length) {
      const text = `${task.prompt}\n${answer ?? ''}`.toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
    }
    items.push({
      taskId: task.id, createdAt: task.createdAt, status: task.status,
      ...(task.executionContext?.actorId ? { actorId: task.executionContext.actorId } : {}),
      request: clip(flat(task.prompt), 200),
      ...(answer ? { answer: clip(flat(answer), 300) } : {})
    });
  }
  return { chatId: context.chatId, tasks: items, ...(terms.length ? { scanned } : {}), ...(truncated ? { truncated: true } : {}) };
}

export async function historyTask(ctx: AgentToolsReaderContext, token: string | undefined, input: HistoryTaskInput) {
  const context = await ctx.context(token, 'group_tools.read');
  const taskId = input.taskId?.trim();
  if (!taskId) throw new AgentGroupToolError('HISTORY_TASK_ID_REQUIRED', 'taskId 不能为空。', 400);
  const { tasks, answer: answerOf, readAnswer } = await chatTasks(ctx, context);
  const task = tasks.find(item => item.id === taskId);
  // 其他聊天的任务与不存在的任务同样返回 404，不泄露存在性。
  if (!task) throw new AgentGroupToolError('HISTORY_TASK_NOT_FOUND', `本聊天没有编号为 ${taskId} 的任务。`, 404);
  if (input.field !== undefined || input.offset !== undefined || input.length !== undefined || input.cursor !== undefined) {
    const scope = JSON.stringify([context.appId, context.chatId, context.chatType]);
    const range = historyRange(input, scope, taskId);
    const read = range.field === 'request' ? { readStatus: 'completed' as const, source: 'stored_request' as const, text: task.prompt } : await readAnswer(task);
    // Recheck authorization after asynchronous source reads; a prior successful page grants no access.
    await ctx.context(token, 'group_tools.read');
    const metadata = { chatId: context.chatId, taskId, field: range.field, unit: 'utf16_code_unit', readStatus: read.readStatus, source: read.source ?? null, originalScope: 'stored', error: 'error' in read ? read.error : null };
    if (read.readStatus !== 'completed' || read.text === undefined) return { ...metadata, text: null, digest: null, totalChars: null, start: null, end: null, nextCursor: null, complete: false };
    const text = read.text;
    const digest = createHash('sha256').update(read.source ?? '').update('\0').update(text).digest('hex');
    if (range.digest !== undefined && range.digest !== digest) throw new AgentGroupToolError('HISTORY_CONTENT_CHANGED', '原文版本已变化，请重新从 field/offset 定位。', 409);
    if (range.offset > text.length) throw new AgentGroupToolError('HISTORY_INVALID_RANGE', 'offset 超出已保存原文长度。', 400);
    // Round start down and end up so an explicit range contains its requested code units.
    const start = splitsSurrogate(text, range.offset) ? range.offset - 1 : range.offset;
    let end = Math.min(text.length, range.offset + range.length);
    if (splitsSurrogate(text, end)) end++;
    const nextCursor = end < text.length ? Buffer.from(JSON.stringify({ version: 1, scope, taskId, field: range.field, digest, offset: end, length: range.length } satisfies HistoryCursor)).toString('base64url') : null;
    return { ...metadata, text: text.slice(start, end), digest, totalChars: text.length, start, end, nextCursor, complete: end === text.length };
  }
  const answer = await answerOf(task);
  // 回答是整轮助手文本的拼接，结论在末尾：超长时保留末尾。
  const answerClipped = answer !== undefined && answer.length > 8_000;
  return {
    chatId: context.chatId, taskId: task.id, createdAt: task.createdAt, status: task.status,
    ...(task.executionContext?.actorId ? { actorId: task.executionContext.actorId } : {}),
    request: clip(task.prompt, 4_000),
    ...(answer ? { answer: answerClipped ? `…${answer.slice(-(8_000 - 1)).replace(/^[\uDC00-\uDFFF]/, '')}` : answer } : {}),
    ...(answerClipped ? { answerClipped: true } : {})
  };
}

export async function teamSearch(ctx: AgentToolsReaderContext, token: string | undefined, input: { query?: string }) {
  const context = await ctx.context(token, 'group_tools.read');
  const query = input.query?.trim();
  if (!query) throw new AgentGroupToolError('GROUP_TEAM_SEARCH_QUERY_REQUIRED', 'team-search 需要关键词。', 400);
  const scope = { appId: context.appId, chatId: context.chatId };
  const search = ctx.options.teamSearch?.();
  // 与原先预注入跨群资料的条件相同：只有开启了群参与的群聊可用。
  if (context.chatType !== 'group' || !search || !await search.available(scope)) {
    throw new AgentGroupToolError('GROUP_TEAM_SEARCH_UNAVAILABLE', '跨群资料检索只在开启了群参与的群聊里可用；当前聊天不是群聊或未开启群参与。', 403);
  }
  let found: CollaborationTeamContext;
  try { found = await withLarkContextReadTimeout(search.reader.read(scope, query), '跨群资料读取'); }
  catch (error) { throw new AgentGroupToolError('GROUP_TEAM_SEARCH_FAILED', `跨群资料读取失败：${error instanceof Error ? error.message : String(error)}`, 502); }
  let allowed = false;
  try { allowed = await withLarkContextReadTimeout(search.reader.authorize(scope, found), '跨群资料授权复核'); } catch { /* 超时按未通过处理 */ }
  // 复核未通过时整份资料作废，连来源群名也不返回。
  if (!allowed) throw new AgentGroupToolError('GROUP_TEAM_SEARCH_DENIED', '跨群资料的读取权限复核未通过（来源群的成员关系或读取授权已变化），本次不返回其他群的内容。', 403);
  // 读取期间发起群可能被停用或关闭群参与：交付前按同样条件重新校验调用方与发起群，不通过同样整份作废。
  await ctx.context(token, 'group_tools.read');
  if (!await search.available(scope)) {
    throw new AgentGroupToolError('GROUP_TEAM_SEARCH_UNAVAILABLE', '跨群资料检索只在开启了群参与的群聊里可用；当前群在读取期间已关闭群参与或不再可用，本次不返回其他群的内容。', 403);
  }
  const score = search.reader.scorer(query);
  const sources = found.sources.map(source => ({ name: source.name || source.scope.chatId, chatId: source.scope.chatId, status: source.status, missing: source.missing, entries: [] as string[] }));
  let matched = 0, returned = 0, length = 0, truncated = false;
  for (const item of found.observations) {
    const { sender, body } = teamSearchLine(item);
    const source = sources.find(entry => entry.chatId === item.scope.chatId);
    if (!source || !body || score(body) <= 0) continue;
    matched++;
    const line = `[${item.missing.includes('event_time_unavailable') ? '时间未知' : clock(item.occurredAt)}] ${sender}: ${clip(body, 300)}`;
    if (returned >= teamSearchEntryLimit || length + line.length > teamSearchTextLimit) { truncated = true; continue; }
    source.entries.push(line); returned++; length += line.length;
  }
  const read = sources.filter(source => source.status !== 'unavailable').map(source => source.name);
  const unread = sources.filter(source => source.status === 'unavailable').map(source => `${source.name}（${source.missing.join('、') || '原因未知'}）`);
  const coverage = `已读来源：${read.join('、') || '无'}${unread.length ? `；未能读取的来源：${unread.join('、')}` : ''}。只包含共享了近期消息的群，每个来源只覆盖本地缓存与最近 50 条消息。`;
  return {
    query, matched, ...(truncated ? { truncated: true } : {}), sources,
    note: !matched ? `没有找到与「${query}」有词面重合的条目。${coverage}未命中不代表其他群没有相关内容。`
      : truncated ? `${coverage}结果超过 ${teamSearchEntryLimit} 条或 ${teamSearchTextLimit} 字，已截断，可换更具体的关键词。` : coverage
  };
}

async function resolveThreadId(ctx: AgentToolsReaderContext, context: ToolContext): Promise<string | undefined> {
  if (context.threadId || !context.threadRootMessageId) return context.threadId;
  const root = await ctx.authorized(context, 'message', () => context.client.getMessage(context.threadRootMessageId!));
  if (root.chatId !== context.chatId) throw new AgentGroupToolError('GROUP_MESSAGE_OUT_OF_SCOPE', '话题根消息不属于当前飞书群，已拒绝读取。', 403);
  if (!root.threadId?.startsWith('omt_')) throw new AgentGroupToolError('GROUP_THREAD_UNAVAILABLE', '当前根消息尚无可读取的原生话题，已拒绝扩大到全群读取。', 409);
  context.threadId = root.threadId;
  return root.threadId;
}

export async function assertMessageScope(ctx: AgentToolsReaderContext, context: ToolContext, message: LarkChatMessage, reply = false) {
  const code = reply ? 'GROUP_REPLY_OUT_OF_SCOPE' : 'GROUP_MESSAGE_OUT_OF_SCOPE';
  if (message.chatId !== context.chatId) throw new AgentGroupToolError(code, '消息不属于当前飞书群，已拒绝访问。', 403);
  if (context.threadRootMessageId === message.messageId) return;
  const threadId = await resolveThreadId(ctx, context);
  if (threadId && message.threadId !== threadId) throw new AgentGroupToolError(code, '消息不属于当前绑定话题，已拒绝访问。', 403);
}
