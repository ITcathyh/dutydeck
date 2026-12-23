import { redactTraceText } from '../../platform/secret-redaction.js';
import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import type { AgentGroupPeer, AgentToolsWriterContext, ToolContext } from './tool-types.js';
import { createHash } from 'node:crypto';
import { messagesFor, peersFor, membersFor } from './reader.js';
import { resolveNeedsYouMentions } from '../delivery/needs-you-mentions.js';
import { sleep } from '../../daemon/time.js';
import { parseFinalCardBody } from '../cards/final-card.js';
import {
  withExplicitFinalLock,
  type ExplicitFinalDelivery,
  sendExplicitFinal,
  type ExplicitFinalScope
} from '../delivery/explicit-final.js';
import type { LarkCardService } from '../api/client.js';
import { neutralizeCardTags, escapeCardInline } from '../../bots/card/card-elements.js';
import { sendOrdinaryMessage } from '../delivery/ordinary-send.js';
import { type ArtifactClient, deliverArtifact } from '../delivery/artifact-delivery.js';
import { sendHandoff, replyToHandoff } from '../delivery/agent-handoff.js';
import { commitLarkAgentReply } from '../delivery/agent-reply-delivery.js';
import { renderMessageContent } from './helpers.js';

const maxWaitTimeoutMs = 30_000;
/** handoff / reply-agent 的正文：与 send 同一套凭据脱敏，去首尾空白后非空且不超过 20000 字符。 */
function agentMessageContent(value?: string) {
  const content = typeof value === 'string' ? redactTraceText(value).trim() : undefined;
  if (!content) throw new AgentGroupToolError('INVALID_GROUP_MESSAGE', 'content 不能为空。', 400);
  if (content.length > 20_000) throw new AgentGroupToolError('INVALID_GROUP_MESSAGE', 'content 不能超过 20000 个字符。', 400);
  return content;
}

/** 按本机器人的 appId / openId（不区分大小写）判断标识或群机器人是不是自己。 */
function agentSelfMatchers(appId: string | undefined, openId: string | undefined) {
  const selfIdentifiers = new Set<string>();
  if (appId) selfIdentifiers.add(appId.toLowerCase());
  if (openId) selfIdentifiers.add(openId.toLowerCase());
  const isSelfIdentifier = (id?: string) => Boolean(id && selfIdentifiers.has(id.toLowerCase()));
  const isSelfPeer = (p: AgentGroupPeer) => isSelfIdentifier(p.appId) || isSelfIdentifier(p.memberId) || isSelfIdentifier(p.openId);
  return { isSelfIdentifier, isSelfPeer };
}

// 无显式幂等键时，按「会话 + 本轮任务与尝试 + 群 + 发送目标（--to 对象 / --reply-to 回复目标）+ 归一化内容」派生
// 确定性 UUIDv5 形态的去重键，让无 key 的失败重试也命中飞书平台 uuid 去重。
// 作用域是同一轮内的重试：chat_id 只按应用隔离、不按会话隔离，因此必须纳入 sessionId，
// 避免同群两个不同会话输出相同内容（如两条「已完成」）被平台折叠；也必须纳入 taskId/attemptId，
// 否则同一会话一小时内两轮发同样的「今日无新增告警」，第二轮会被平台按同一 uuid 静默吞掉。
// 任一维度不同摘要即不同，绝不会把不同消息合并。空白归一化与发送路由保持一致，防止空格绕过合并。
const deterministicSendUuid = (input: { sessionId: string; taskId?: string; attemptId?: string; chatId: string; content: string; to: string; replyTo: string; inThread: boolean }) => {
  const fingerprint = JSON.stringify({
    session: input.sessionId,
    ...(input.taskId ? { task: input.taskId, attempt: input.attemptId ?? '' } : {}),
    chat: input.chatId,
    ...(input.to ? { to: input.to } : {}),
    ...(input.replyTo ? { replyTo: input.replyTo, ...(input.inThread ? { thread: true } : {}) } : {}),
    content: input.content
  });
  const hex = createHash('sha256').update(fingerprint).digest('hex');
  // 组装为合法 UUID：第三段首位置版本号 5，第四段首两位置 RFC 4122 variant 10。
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const stripLeadingMentions = (text: string): string => {
  let result = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const atTagMatch = result.match(/^<at[^>]*>.*?<\/at>\s*/i);
    if (atTagMatch) {
      result = result.slice(atTagMatch[0].length).trim();
      changed = true;
      continue;
    }
    const atTextMatch = result.match(/^@[^\s]+\s*/);
    if (atTextMatch) {
      result = result.slice(atTextMatch[0].length).trim();
      changed = true;
      continue;
    }
  }
  return result;
};

export const deterministicAgentActionKey = (input: {
  sessionId: string;
  taskId: string;
  attemptId: string;
  action: 'handoff' | 'reply-agent';
  targetId: string;
  content: string;
}): string => {
  const fingerprint = JSON.stringify({
    session: input.sessionId,
    task: input.taskId,
    attempt: input.attemptId,
    action: input.action,
    target: input.targetId,
    content: input.content.trim()
  });
  const hash = createHash('sha256').update(fingerprint).digest('hex');
  const prefix = input.action === 'handoff' ? 'ah_' : 'ar_';
  return `${prefix}${hash.slice(0, 42)}`;
};

export async function wait(ctx: AgentToolsWriterContext, token: string | undefined, input: { after?: string; limit?: number; timeoutMs?: number } = {}) {
  const context = await ctx.context(token, 'group_tools.read');
  if (!input.after) throw new AgentGroupToolError('GROUP_WAIT_CURSOR_REQUIRED', 'wait 必须传入 messages 或上一次 wait 返回的 --after cursor。', 400);
  const timeoutMs = input.timeoutMs ?? 15_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > maxWaitTimeoutMs) throw new AgentGroupToolError('INVALID_GROUP_WAIT_TIMEOUT', `timeoutMs 必须是 0-${maxWaitTimeoutMs} 的整数。`, 400);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = await messagesFor(ctx, context, input);
    if (result.messages.length) return result;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ...result, timedOut: true };
    await sleep(Math.min(ctx.pollIntervalMs, remaining));
  }
}

export async function send(ctx: AgentToolsWriterContext, token: string | undefined, input: { delivery?: 'publish' | 'reply-agent' | 'both'; cardBody?: unknown; final?: boolean; turn?: string; content?: string; to?: string; replyTo?: string; inThread?: boolean; idempotencyKey?: string }) {
  const context = await ctx.context(token, 'group_tools.send');
  if (!context.config.groupToolsAllowSend) throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '当前飞书机器人的群协作发送能力已被管理员关闭。', 403);
  // 和结果卡同一套凭据脱敏：Agent 主动发到群里的文本不绕过它。
  const content = input.content === undefined ? undefined : redactTraceText(input.content).trim();
  if (!content) throw new AgentGroupToolError('INVALID_GROUP_MESSAGE', 'content 不能为空。', 400);
  if (input.cardBody !== undefined && !input.final) throw new AgentGroupToolError('FINAL_FLAG_REQUIRED', 'cardBody 只能与 --final 一起使用。');
  const cardBody = input.cardBody === undefined ? undefined : parseFinalCardBody(input.cardBody);
  if (input.delivery !== undefined && (!input.final || !['publish', 'reply-agent', 'both'].includes(input.delivery))) throw new AgentGroupToolError('INVALID_FINAL_DELIVERY', 'delivery 仅在 --final 时允许 publish、reply-agent 或 both。');
  if (input.delivery === 'reply-agent' && cardBody) throw new AgentGroupToolError('INVALID_FINAL_DELIVERY', '仅回传时请用 content 摘要，不携带发布卡片。');
  if (input.final !== undefined && typeof input.final !== 'boolean') throw new AgentGroupToolError('INVALID_FINAL_FLAG', 'final 必须是布尔值。');
  if (input.turn && !input.final) throw new AgentGroupToolError('FINAL_FLAG_REQUIRED', '--turn 只能与 --final 一起使用。');
  if (input.final) {
    const active = ctx.options.workbenchTask?.(context.sessionId);
    if (!active?.attemptId) throw new AgentGroupToolError('FINAL_NO_ACTIVE_TASK', '没有可交付最终答复的活跃任务。', 409);
    return withExplicitFinalLock(ctx.configs, active.taskId, async () => {
      const current = await ctx.context(token, 'group_tools.send');
      if (!current.config.groupToolsAllowSend) throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '发送能力已关闭。', 403);
      const task = ctx.options.workbenchTask?.(current.sessionId);
      if (!task?.attemptId || task.taskId !== active.taskId) throw new AgentGroupToolError('FINAL_TURN_EXPIRED', '任务轮次已结束。', 403);
      ctx.capabilities.assertFinalTurn(current.sessionId, task.taskId, task.attemptId, input.turn);
      const target = await ctx.options.finalTaskContext?.(current, { taskId: task.taskId, attemptId: task.attemptId });
      if (!target) throw new AgentGroupToolError('FINAL_MAPPING_UNAVAILABLE', '本轮消息映射尚未就绪或没有合法消息路由，请稍后重试。', 409);
      const scope = target.scope;
      if (scope.app_id !== current.appId || scope.session_id !== current.sessionId || scope.runtime_task_id !== task.taskId
        || scope.attempt_id !== task.attemptId || scope.chat_id !== current.chatId || scope.chat_type !== current.chatType
        || input.to !== undefined || input.idempotencyKey !== undefined
        || (input.replyTo !== undefined && input.replyTo.trim() !== scope.reply_message_id)
        || (input.inThread !== undefined && input.inThread !== scope.reply_in_thread)) throw new AgentGroupToolError('FINAL_TARGET_MISMATCH', '最终答复只能交付到当前任务绑定的原始消息位置。', 400);
      const relay = input.delivery && input.delivery !== 'publish' ? await prepareReplyAgent(ctx, token, { content, turn: input.turn }) : undefined;
      if (relay && JSON.stringify(relay.scope) !== JSON.stringify(scope)) throw new AgentGroupToolError('FINAL_TARGET_MISMATCH', '回传目标作用域已变更。', 409);
      const delivery: ExplicitFinalDelivery = { mode: input.delivery ?? 'publish' };
      if (relay) delivery.relay = {
        target_id: relay.targetPeer.openId ?? relay.targetPeer.appId ?? relay.targetPeer.memberId,
        sender_id: relay.senderId, actor_id: task.actorId!, text: relay.text, provider_uuid: relay.idempotencyKey,
        ...(relay.handoff ? { handoff: true } : {})
      };
      if (relay && !task.actorId) throw new AgentGroupToolError('FINAL_NO_ACTIVE_TASK', '回传缺少本轮执行身份。', 403);
      const latest = ctx.options.workbenchTask?.(current.sessionId);
      if (latest?.taskId !== task.taskId || latest.attemptId !== task.attemptId) throw new AgentGroupToolError('FINAL_TURN_EXPIRED', '任务轮次已结束。', 403);
      if (!current.client.send || !current.client.update || !current.client.uploadFile
        || (scope.reply_message_id ? !current.client.reply || !current.client.replyFile : !current.client.sendFile)) throw new AgentGroupToolError('FINAL_CLIENT_UNSUPPORTED', '当前客户端不支持最终答复卡片。', 503);
      const beforeSend = async () => {
        const fresh = await ctx.context(token, 'group_tools.send');
        if (!fresh.config.groupToolsAllowSend) throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '发送能力已关闭。', 403);
        const active = ctx.options.workbenchTask?.(fresh.sessionId);
        if (!active?.attemptId || active.taskId !== task.taskId || active.attemptId !== task.attemptId) throw new AgentGroupToolError('FINAL_TURN_EXPIRED', '任务轮次已结束。', 403);
        ctx.capabilities.assertFinalTurn(fresh.sessionId, active.taskId, active.attemptId, input.turn);
        const latest = await ctx.options.finalTaskContext?.(fresh, { taskId: active.taskId, attemptId: active.attemptId });
        if (!latest || JSON.stringify(latest.scope) !== JSON.stringify(scope)) throw new AgentGroupToolError('FINAL_TARGET_MISMATCH', '最终答复的原始消息位置已变更。', 409);
        const stillActive = ctx.options.workbenchTask?.(fresh.sessionId);
        if (stillActive?.taskId !== active.taskId || stillActive.attemptId !== active.attemptId) throw new AgentGroupToolError('FINAL_TURN_EXPIRED', '任务轮次已结束。', 403);
      };
      const images = cardBody || input.delivery === 'reply-agent' ? undefined : await ctx.options.resultImages?.forTask(current.client, current.config, current.sessionId, task.taskId);
      return ctx.authorized(current, scope.reply_message_id ? 'reply' : 'send', () => sendExplicitFinal(ctx.configs, current.client as LarkCardService, target, content, beforeSend, cardBody, delivery, ctx.options.polishReply && (text => ctx.options.polishReply!(current.config, text, `explicit:${task.taskId}:${task.attemptId}`, current.chatId)),
        text => resolveNeedsYouMentions(current.client as LarkCardService, current.config, { chatId: scope.chat_id, chatType: scope.chat_type }, text), images));
    });
  }
  if (content.length > 20_000) throw new AgentGroupToolError('INVALID_GROUP_MESSAGE', 'content 不能超过 20000 个字符。', 400);
  const turn = ctx.capabilities.requestTurn(context.sessionId) ?? ctx.options.workbenchTask?.(context.sessionId);
  const idempotencyKey = input.idempotencyKey?.trim() || deterministicSendUuid({
    sessionId: context.sessionId,
    taskId: turn?.taskId,
    attemptId: turn?.attemptId,
    chatId: context.chatId,
    content,
    // --to 的匹配规则是 trim 后大小写不敏感，指纹做同样归一化，避免空白/大小写差异绕过合并。
    to: input.to?.trim().toLowerCase() ?? '',
    replyTo: input.replyTo?.trim() ?? '',
    inThread: input.inThread === true
  });
  if (idempotencyKey.length > 50) throw new AgentGroupToolError('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey 不能超过 50 个字符。', 400);
  if (input.inThread && !input.replyTo?.trim()) {
    throw new AgentGroupToolError('GROUP_THREAD_REPLY_TARGET_REQUIRED', '话题内回复必须同时传入 replyTo；请使用当前消息或 messages 返回的 om_* messageId。', 400);
  }
  if (input.replyTo?.trim() && !input.replyTo.trim().startsWith('om_')) {
    throw new AgentGroupToolError('INVALID_GROUP_REPLY_TARGET', 'replyTo 只能使用 om_* messageId，不能使用 omt_* threadId。', 400);
  }

  // 文本消息不解码实体，只中和 Agent 内容里的卡片标签；去重键仍按原始 content 计算。
  let text = neutralizeCardTags(content);
  if (input.to?.trim()) {
    const target = input.to.trim().toLowerCase();
    const [{ peers }, { members }] = await Promise.all([peersFor(ctx, context), membersFor(ctx, context)]);
    const candidates = [
      ...peers.map(peer => ({ name: peer.name, memberId: peer.memberId, openId: peer.openId, identifiers: [peer.appId, peer.agentId, peer.memberId, peer.openId] })),
      ...members.map(member => ({ name: member.name, memberId: member.memberId, openId: member.openId, identifiers: [member.memberId, member.openId] }))
    ];
    const idMatches = candidates.filter(candidate => candidate.identifiers.some(value => value?.toLowerCase() === target));
    const matches = idMatches.length ? idMatches : candidates.filter(candidate => candidate.name.toLowerCase() === target);
    if (!matches.length) throw new AgentGroupToolError('GROUP_TARGET_NOT_FOUND', `当前群内没有找到目标：${input.to.trim()}。请先调用 peers 或 members 获取可用目标。`, 404);
    if (matches.length > 1) throw new AgentGroupToolError('GROUP_TARGET_AMBIGUOUS', `目标 ${input.to.trim()} 对应多个群成员，请改用 appId 或 openId。`, 409);
    const match = matches[0]!;
    const mentionId = match.openId ?? match.memberId;
    text = `<at user_id="${mentionId}">${escapeCardInline(match.name)}</at> ${text}`;
  }

  const replyTo = input.replyTo?.trim();
  const checkTarget = async (fresh: ToolContext) => {
    if (replyTo) {
      const original = await ctx.authorized(fresh, 'reply', () => fresh.client.getMessage(replyTo));
      await ctx.assertMessageScope(fresh, original, true);
    }
  };
  const scope = JSON.stringify({ appId: context.appId, sessionId: context.sessionId, chatId: context.chatId, chatType: context.chatType,
    threadId: context.threadId, threadRootMessageId: context.threadRootMessageId });
  await checkTarget(context);
  return ctx.authorized(context, replyTo ? 'reply' : 'send', () => sendOrdinaryMessage(ctx.configs, {
    scope, idempotencyKey,
    payload: { text, to: input.to?.trim().toLowerCase() ?? '', replyTo: replyTo ?? '', inThread: input.inThread === true },
    beforeSend: async () => {
      const fresh = await ctx.context(token, 'group_tools.send');
      if (!fresh.config.groupToolsAllowSend) throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '发送能力已关闭。', 403);
      await checkTarget(fresh);
    },
    beforeReceipt: async () => { await checkTarget(await ctx.context(token, 'group_tools.read')); },
    send: providerUuid => ctx.authorized(context, replyTo ? 'reply' : 'send', () => replyTo
      ? context.client.replyText({ messageId: replyTo, text, ...(input.inThread ? { replyInThread: true } : {}), idempotencyKey: providerUuid, retry: false })
      : context.client.sendText({ chatId: context.chatId, text, idempotencyKey: providerUuid, retry: false }))
  }));
}

export async function sendFile(ctx: AgentToolsWriterContext, token: string | undefined, input: { path?: string; replyTo?: string; inThread?: boolean; idempotencyKey?: string; image?: boolean }) {
  const context = await ctx.context(token, 'group_tools.send');
  if (!context.config.groupToolsAllowSend) throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '当前飞书机器人的群协作发送能力已被管理员关闭。', 403);
  const path = input.path?.trim(); if (!path) throw new AgentGroupToolError('ARTIFACT_PATH_REQUIRED', 'path 不能为空。', 400);
  if (input.inThread && !input.replyTo?.trim()) throw new AgentGroupToolError('GROUP_THREAD_REPLY_TARGET_REQUIRED', '话题内回复必须同时传入 replyTo。', 400);
  if (input.replyTo) { const original = await ctx.authorized(context, 'reply', () => context.client.getMessage(input.replyTo!.trim())); await ctx.assertMessageScope(context, original); }
  const { session } = await ctx.capabilities.resolveSession(token);
  const client = context.client;
  const target = input.replyTo ? { chatId: context.chatId, replyTo: input.replyTo.trim(), ...(input.inThread ? { inThread: true } : {}) } : { chatId: context.chatId };
  const required = input.image ? [client.uploadImage, input.replyTo ? client.replyImage : client.sendImage] : [client.uploadFile, input.replyTo ? client.replyFile : client.sendFile];
  if (required.some(method => !method)) throw new AgentGroupToolError('ARTIFACT_CLIENT_UNSUPPORTED', '当前飞书客户端不支持这一类文件交付。', 503);
  const artifactClient: ArtifactClient = {
    uploadFile: value => ctx.authorized(context, 'send', () => client.uploadFile!(value)), uploadImage: value => ctx.authorized(context, 'send', () => client.uploadImage!(value)),
    sendFile: value => value.replyTo ? ctx.authorized(context, 'reply', () => client.replyFile!({ messageId: value.replyTo!, replyInThread: value.inThread, fileKey: value.fileKey, idempotencyKey: value.idempotencyKey })) : ctx.authorized(context, 'send', () => client.sendFile!({ chatId: value.chatId, fileKey: value.fileKey, idempotencyKey: value.idempotencyKey })),
    sendImage: value => value.replyTo ? ctx.authorized(context, 'reply', () => client.replyImage!({ messageId: value.replyTo!, replyInThread: value.inThread, imageKey: value.imageKey, idempotencyKey: value.idempotencyKey })) : ctx.authorized(context, 'send', () => client.sendImage!({ chatId: value.chatId, imageKey: value.imageKey, idempotencyKey: value.idempotencyKey }))
  };
  const turn = ctx.capabilities.requestTurn(context.sessionId) ?? ctx.options.workbenchTask?.(context.sessionId);
  return deliverArtifact({ configs: ctx.configs, sessionId: context.sessionId, cwd: session.cwd, client: artifactClient, path, target, image: input.image === true, idempotencyKey: input.idempotencyKey, turn, privatePaths: ctx.options.artifactPrivatePaths });
}

async function resolveHandoffScope(ctx: AgentToolsWriterContext, token: string | undefined, turn?: string): Promise<{
  context: ToolContext;
  task: { taskId: string; attemptId: string };
  scope: ExplicitFinalScope;
}> {
  const context = await ctx.context(token, 'group_tools.send');
  if (context.chatType !== 'group') {
    throw new AgentGroupToolError('GROUP_TOOL_CHAT_TYPE_INVALID', '交接工具仅支持群聊会话使用。', 400);
  }
  if (!context.config.groupToolsAllowSend) {
    throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '当前飞书机器人的群协作发送能力已被管理员关闭。', 403);
  }
  const active = ctx.options.workbenchTask?.(context.sessionId);
  if (!active?.attemptId) {
    throw new AgentGroupToolError('FINAL_NO_ACTIVE_TASK', '没有可交接的活跃任务。', 409);
  }
  ctx.capabilities.assertFinalTurn(context.sessionId, active.taskId, active.attemptId, turn);
  const target = await ctx.options.finalTaskContext?.(context, { taskId: active.taskId, attemptId: active.attemptId });
  if (!target) {
    throw new AgentGroupToolError('FINAL_MAPPING_UNAVAILABLE', '本轮消息映射尚未就绪，请稍后重试。', 409);
  }
  const scope = target.scope;
  if (
    scope.app_id !== context.appId ||
    scope.session_id !== context.sessionId ||
    scope.runtime_task_id !== active.taskId ||
    scope.attempt_id !== active.attemptId ||
    scope.chat_id !== context.chatId ||
    scope.chat_type !== context.chatType ||
    scope.chat_type !== 'group' ||
    !scope.origin_message_id?.startsWith('om_')
  ) {
    throw new AgentGroupToolError('FINAL_TARGET_MISMATCH', '当前任务作用域与会话不匹配。', 400);
  }
  return { context, task: { taskId: active.taskId, attemptId: active.attemptId }, scope };
}

async function commitAgentAction(
  ctx: AgentToolsWriterContext,
  token: string | undefined,
  context: ToolContext,
  active: { taskId: string; attemptId: string },
  expectedScope: ExplicitFinalScope,
  targetPeer: AgentGroupPeer,
  text: string,
  idempotencyKey: string,
  action: { original: { threadId?: string; rootId?: string } } | { replyToHandoff: boolean }
) {
  // 1. 最终映射异步检查，在最后一次 context(send) 授权之前完成
  const finalTarget = await ctx.options.finalTaskContext?.(context, { taskId: active.taskId, attemptId: active.attemptId });
  if (!finalTarget || JSON.stringify(finalTarget.scope) !== JSON.stringify(expectedScope)) {
    throw new AgentGroupToolError('FINAL_TURN_EXPIRED', '任务轮次或映射已失效。', 403);
  }

  // 2. 最后一次 context(send) 授权
  const freshContext = await ctx.context(token, 'group_tools.send');
  if (!freshContext.config.groupToolsAllowSend) {
    throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '当前飞书机器人的群协作发送能力已被管理员关闭。', 403);
  }

  const assertActive = () => {
    const currentTask = ctx.options.workbenchTask?.(freshContext.sessionId);
    if (!currentTask?.attemptId || currentTask.taskId !== active.taskId || currentTask.attemptId !== active.attemptId) {
      throw new AgentGroupToolError('FINAL_TURN_EXPIRED', '任务轮次已结束。', 403);
    }
  };
  assertActive();
  const result = await ctx.authorized(freshContext, 'reply', () => {
    const send = () => commitLarkAgentReply(freshContext.client as LarkCardService, {
      originMessageId: expectedScope.origin_message_id, text, idempotencyKey
    }, async () => {
      const latest = await ctx.context(token, 'group_tools.send');
      if (!latest.config.groupToolsAllowSend) throw new AgentGroupToolError('GROUP_TOOL_SEND_DISABLED', '发送能力已关闭。', 403);
      assertActive();
    });
    if ('replyToHandoff' in action) return replyToHandoff(ctx.configs, expectedScope, idempotencyKey, send, action.replyToHandoff);
    const { original } = action;
    return sendHandoff(ctx.configs, {
      scope: expectedScope, operation: idempotencyKey, threadId: original.threadId ?? context.threadId,
      rootId: original.rootId ?? context.threadRootMessageId, targetApp: targetPeer.appId, targetName: targetPeer.name
    }, send);
  });

  return {
    messageId: result.messageId,
    chatId: result.chatId ?? freshContext.chatId,
    target: {
      appId: targetPeer.appId,
      name: targetPeer.name,
      ...(targetPeer.openId ? { openId: targetPeer.openId } : {})
    },
    replyTo: expectedScope.origin_message_id
  };
}

export async function handoff(ctx: AgentToolsWriterContext, token: string | undefined, input: { to?: string; content?: string; turn?: string }) {
  const to = input.to?.trim();
  if (!to) throw new AgentGroupToolError('HANDOFF_TARGET_REQUIRED', 'to 目标机器人不能为空。', 400);
  const content = agentMessageContent(input.content);

  const { context, task, scope } = await resolveHandoffScope(ctx, token, input.turn);

  const original = await ctx.authorized(context, 'reply', () => context.client.getMessage(scope.origin_message_id));
  await ctx.assertMessageScope(context, original, true);

  const botInfo = await ctx.identityFor(context.config);
  const { isSelfIdentifier, isSelfPeer } = agentSelfMatchers(context.appId, botInfo.openId);

  const targetLower = to.toLowerCase();
  if (isSelfIdentifier(targetLower)) {
    throw new AgentGroupToolError('HANDOFF_TARGET_SELF_FORBIDDEN', '不允许向自己交接任务。', 400);
  }

  const { peers } = await peersFor(ctx, context);
  const botCandidates = peers.map(peer => ({
    peer,
    name: peer.name,
    identifiers: [peer.appId, peer.agentId, peer.memberId, peer.openId].filter(Boolean) as string[]
  }));
  const idMatches = botCandidates.filter(c => c.identifiers.some(id => id.toLowerCase() === targetLower));
  const matches = idMatches.length ? idMatches : botCandidates.filter(c => c.name.toLowerCase() === targetLower);
  if (!matches.length) {
    const { members } = await membersFor(ctx, context);
    const humanMatches = members.filter(m => [m.memberId, m.openId].some(id => id?.toLowerCase() === targetLower) || m.name.toLowerCase() === targetLower);
    if (humanMatches.length > 0) {
      throw new AgentGroupToolError('HANDOFF_TARGET_HUMAN_FORBIDDEN', `目标 ${to} 是群内人类成员；交接只能交接给机器人。`, 400);
    }
    throw new AgentGroupToolError('GROUP_TARGET_NOT_FOUND', `当前群内没有找到目标机器人：${to}。请先调用 peers 获取可用机器人。`, 404);
  }
  if (matches.length > 1) {
    throw new AgentGroupToolError('GROUP_TARGET_AMBIGUOUS', `目标机器人 ${to} 对应多个机器人，请改用 appId 或 openId。`, 409);
  }
  const targetPeer = matches[0]!.peer;

  if (isSelfPeer(targetPeer)) {
    throw new AgentGroupToolError('HANDOFF_TARGET_SELF_FORBIDDEN', '不允许向自己交接任务。', 400);
  }

  const senderBotName = context.config.name ?? botInfo.appName ?? context.appId;
  const mentionId = targetPeer.openId ?? targetPeer.memberId;
  const text = `<at user_id="${mentionId}">${escapeCardInline(targetPeer.name)}</at> [Agent 交接] 来自 ${escapeCardInline(senderBotName)} (${context.appId})\n请在原话题内完成任务并使用 reply-agent 回传实质结果（一次回传，无须重复确认）：\n\n${neutralizeCardTags(content)}`;

  const targetId = targetPeer.openId ?? targetPeer.appId ?? targetPeer.memberId;
  const idempotencyKey = deterministicAgentActionKey({
    sessionId: context.sessionId,
    taskId: task.taskId,
    attemptId: task.attemptId,
    action: 'handoff',
    targetId,
    content
  });

  return commitAgentAction(ctx, token, context, task, scope, targetPeer, text, idempotencyKey, { original });
}

async function prepareReplyAgent(ctx: AgentToolsWriterContext, token: string | undefined, input: { content?: string; turn?: string }) {
  const content = agentMessageContent(input.content);

  const { context, task, scope } = await resolveHandoffScope(ctx, token, input.turn);

  const original = await ctx.authorized(context, 'reply', () => context.client.getMessage(scope.origin_message_id));
  await ctx.assertMessageScope(context, original, true);

  const sender = original.sender;
  if (!sender || (sender.type !== 'app' && (sender as any).type !== 'bot')) {
    throw new AgentGroupToolError('REPLY_AGENT_ORIGIN_NOT_BOT', '当前任务原始消息不是由机器人发起，无法使用 reply-agent 回传。', 400);
  }
  if (!sender.id) {
    throw new AgentGroupToolError('REPLY_AGENT_SENDER_UNRESOLVABLE', '原始消息缺少有效的发送方标识。', 400);
  }

  const botInfo = await ctx.identityFor(context.config);
  const { isSelfIdentifier, isSelfPeer } = agentSelfMatchers(context.appId, botInfo.openId);

  const senderId = sender.id.toLowerCase();
  if (isSelfIdentifier(senderId)) {
    throw new AgentGroupToolError('REPLY_AGENT_TARGET_SELF_FORBIDDEN', '无法向自己回传结果。', 400);
  }

  const originalText = await renderMessageContent(original);
  const strippedText = stripLeadingMentions(originalText);
  if (strippedText.startsWith('[Agent 结果]')) {
    throw new AgentGroupToolError('AGENT_REPLY_ALREADY_COMPLETED', '当前消息已是 [Agent 结果]，无需再次回传，避免循环确认。', 400);
  }

  const { peers } = await peersFor(ctx, context);
  const matchedPeers = peers.filter(peer =>
    [peer.openId, peer.memberId, peer.appId].some(id => id?.toLowerCase() === senderId)
  );
  if (!matchedPeers.length) {
    throw new AgentGroupToolError('REPLY_AGENT_SENDER_NOT_IN_PEERS', '发起交接的机器人不在当前群内或无法解析为当前群机器人。', 400);
  }
  if (matchedPeers.length > 1) {
    throw new AgentGroupToolError('GROUP_TARGET_AMBIGUOUS', '发起交接的机器人对应多个群机器人，存在歧义。', 409);
  }
  const targetPeer = matchedPeers[0]!;

  if (isSelfPeer(targetPeer)) {
    throw new AgentGroupToolError('REPLY_AGENT_TARGET_SELF_FORBIDDEN', '无法向自己回传结果。', 400);
  }

  const mentionId = targetPeer.openId ?? targetPeer.memberId;
  const text = `<at user_id="${mentionId}">${escapeCardInline(targetPeer.name)}</at> [Agent 结果]\n任务交付结果如下（这是最终结果，请勿为“收到/谢谢”等礼貌确认再次唤醒）：\n\n${neutralizeCardTags(content)}`;

  const targetId = targetPeer.openId ?? targetPeer.appId ?? targetPeer.memberId;
  const idempotencyKey = deterministicAgentActionKey({
    sessionId: context.sessionId,
    taskId: task.taskId,
    attemptId: task.attemptId,
    action: 'reply-agent',
    targetId,
    content
  });

  // The protocol marker only selects single-reply delivery. Linking still requires the provider message ID.
  return { context, task, scope, targetPeer, text, idempotencyKey, senderId, handoff: strippedText.startsWith('[Agent 交接]') };
}

export async function replyAgent(ctx: AgentToolsWriterContext, token: string | undefined, input: { content?: string; turn?: string }) {
  const prepared = await prepareReplyAgent(ctx, token, input);
  return commitAgentAction(ctx, token, prepared.context, prepared.task, prepared.scope, prepared.targetPeer, prepared.text, prepared.idempotencyKey, { replyToHandoff: prepared.handoff });
}
