import { RuntimeError, parseLarkSourceId } from '@dutydeck/shared';
import { scheduleConfirmationKey, scheduleRequestCard, scheduleTargetVersion, scheduleTransferCard, type LarkScheduleTarget } from '../cards/schedule-command.js';
import { sha256Hex } from '../../platform/hash.js';
import { readLarkConfig } from '../../bots/config.js';
import type { CallbackHandler } from './button-context.js';

export const scheduleToggle: CallbackHandler = async (ctx, { workflow, operatorOpenId, context, key }) => {
  const enabling = key === 'dutydeck_schedule_enable';
  const verb = enabling ? '启用' : '停用';
  const scheduleId = (workflow[key] as string).trim();
  if (!scheduleId || !context?.chatId || !operatorOpenId || !ctx.reconcileConfig || enabling && !context.messageId) {
    return { type: 'error', content: `卡片已失效，无法${verb}计划。` };
  }
  const automation = ctx.automation;
  if (!automation) return { type: 'error', content: '当前服务尚未接入定时任务。' };
  const scheduleRecord = await automation.getSchedule(scheduleId);
  if (!scheduleRecord) return { type: 'warning', content: '当前话题没有此计划' };

  const appId = ctx.reconcileConfig.appId;
  const targetKey = `automation.delivery-target.${scheduleId}`;
  const readTarget = async () => {
    const raw = await ctx.store.get(targetKey);
    if (!raw) return undefined;
    let target: LarkScheduleTarget | null;
    try { target = JSON.parse(raw); } catch { return undefined; }
    if (!target || target.appId !== appId || target.chatId !== context.chatId
      || context.messageId && target.messageId && target.messageId !== context.messageId) return undefined;
    return { raw, target };
  };
  const matches = await readTarget();
  if (!matches) return { type: 'warning', content: `这张卡不属于这个计划，无法${verb}。` };
  const owner = await ctx.runtime.getSession(scheduleRecord.sessionId);
  const origin = parseLarkSourceId(owner?.sourceId);
  if (owner?.source !== 'lark' || origin.appId !== appId || origin.chatId !== context.chatId) {
    return { type: 'warning', content: `这张卡不属于这个计划，无法${verb}。` };
  }

  const config = await readLarkConfig(ctx.store, appId);
  if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作。' };
  // 归本群的计划看能不能在本群操作，不看来源任务是谁发起的。
  const accessSession = await automation.isGroupSchedule(scheduleId) ? undefined : scheduleRecord.sessionId;
  if (!await ctx.isOperatorAllowed(config, operatorOpenId, context.chatId, accessSession)
    || enabling && !await ctx.currentAccess(config, context.chatId, origin.chatType ?? 'group', operatorOpenId, 'task.view_result', accessSession)) {
    return { type: 'warning', content: '当前账号没有操作此任务的权限。' };
  }
  const { sessionId } = scheduleRecord;
  const originKey = context.messageId ? scheduleConfirmationKey(appId, context.messageId) : undefined;
  const definition = () => automation.getScheduleDefinition(sessionId, scheduleId, operatorOpenId);
  const redraw = async (stale: boolean) => {
    if (!context.messageId || !originKey || !stale && workflow.card !== 'request') return;
    const currentTarget = await readTarget();
    if (!currentTarget?.target.replyMessageId?.startsWith('om_')) return;
    const current = await definition();
    if (current.deletedAt) return;
    if (!await ctx.store.compareAndSet?.(originKey, undefined, scheduleId) && await ctx.store.get(originKey) !== scheduleId) return;
    const { target } = currentTarget;
    const link = target.replyInThread ? await ctx.service.getMessageLink(target.replyMessageId).catch(() => undefined) : undefined;
    const card = scheduleRequestCard(current, target, link);
    await ctx.service.update({ messageId: context.messageId, ...card });
    return card;
  };
  const content = (schedule: { name: string; nextDueAt?: string }, enabled: boolean) =>
    `「${schedule.name}」${enabled ? '已启用' : '已停用'}。${schedule.nextDueAt ? `\n下一次：${schedule.nextDueAt}` : ''}`;
  const revision = workflow.revision;
  const delivery = scheduleTargetVersion(matches.target);
  const receiptKey = `lark.schedule_enable.${appId}.${sha256Hex(JSON.stringify([context.chatId, context.messageId, scheduleId, revision, delivery]))}`;
  const replay = async () => {
    const raw = await ctx.store.get(receiptKey);
    return raw ? { type: 'success', content: content(JSON.parse(raw), true) } : undefined;
  };
  const refresh = async () => {
    try {
      const card = await redraw(true);
      if (card) return { type: 'warning', content: card.elements.some(element => element.element_id === 'schedule_request_toggle')
        ? '这张卡上的确认已过期。请核对卡片中的当前计划和回报位置后重新确认。'
        : '暂时无法获取回报话题链接。请到实际回报话题核对位置后再启用。' };
    } catch (error) { ctx.log.warn({ error, scheduleId }, '定时任务确认卡未能更新'); }
    return { type: 'warning', content: '这张卡上的确认已过期。请通过计划管理入口核对当前计划和回报位置。' };
  };
  const updateCard = () => {
    void redraw(false).catch(error => ctx.log.warn({ error, scheduleId }, '定时任务确认卡未能更新'));
  };
  try {
    if (!enabling) {
      const existing = await definition();
      const schedule = await automation.updateSchedule(sessionId, scheduleId, { expectedRevision: existing.revision, enabled: false }, operatorOpenId);
      updateCard();
      return { type: 'success', content: content(schedule, false) };
    }
    // Older callbacks can only refresh. Versioned confirmations must come from the actual card this app sent or refreshed.
    if (revision !== undefined && await ctx.store.get(originKey!) !== scheduleId) {
      return { type: 'warning', content: '这张卡的确认无法核实，请回原话题发送 /schedule 查看当前计划。' };
    }
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || workflow.delivery !== delivery
      || !matches.target.replyMessageId?.startsWith('om_') || matches.target.replyInThread && workflow.targetLinkShown !== true) return await refresh();
    if ((await definition()).deletedAt) return await refresh();
    const previous = await replay();
    if (previous) return previous;
    const schedule = await automation.confirmScheduleEnable(sessionId, scheduleId, revision, operatorOpenId, {
      check: { key: targetKey, expected: matches.raw }, receiptKey
    });
    updateCard();
    return { type: 'success', content: content(schedule, true) };
  } catch (error) {
    if (error instanceof RuntimeError && error.code === 'SESSION_AUTOMATION_REVISION_CONFLICT' && enabling) {
      return await replay() ?? await refresh();
    }
    return { type: 'warning', content: error instanceof Error ? error.message : String(error) };
  }
};

/** 归属转移的确认：是不是当事人、此刻有没有权限，都由归属记录核对。 */
export const scheduleTransfer: CallbackHandler = async (ctx, { workflow, operatorOpenId, context, key }) => {
  const scheduleId = workflow[key] as string;
  const automation = ctx.automation;
  const { transfer, decision } = workflow;
  if (!automation || !operatorOpenId || !context?.chatId || !ctx.reconcileConfig || typeof transfer !== 'string' || decision !== 'approve' && decision !== 'reject') return { type: 'error', content: '卡片已失效，请重新发起转移。' };
  const schedule = await automation.getSchedule(scheduleId);
  const origin = parseLarkSourceId(schedule && (await ctx.runtime.getSession(schedule.sessionId))?.sourceId);
  if (!schedule || origin.appId !== ctx.reconcileConfig.appId || origin.chatId !== context.chatId) return { type: 'warning', content: '这张卡不属于这个计划。' };
  if (!(await readLarkConfig(ctx.store, ctx.reconcileConfig.appId))?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作。' };
  try {
    const { result, schedule: current } = await automation.decideTransfer(scheduleId, transfer, operatorOpenId, decision === 'approve');
    if (context.messageId) void ctx.service.update({ messageId: context.messageId, ...scheduleTransferCard(current, result === 'waiting' ? undefined : result) })
      .catch(error => ctx.log.warn({ error, scheduleId }, '归属转移的确认卡未能更新'));
    return { type: 'success', content: { done: '双方都已确认，转移生效。', waiting: '已记录你的确认，还差另一方确认。', rejected: '已取消这次转移，归属没有变。' }[result] };
  } catch (error) { return { type: 'warning', content: error instanceof Error ? error.message : String(error) }; }
};

export const ciFix: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  const ciWebhook = ctx.automation?.ciWebhook;
  if (!ciWebhook || !ctx.reconcileConfig || !context?.messageId || !context.chatId || !operatorOpenId || typeof workflow.failure !== 'string') {
    return { type: 'error', content: 'CI 失败卡已失效，请发送 /ci 查看最新状态。' };
  }
  try {
    const config = await readLarkConfig(ctx.store, ctx.reconcileConfig.appId);
    if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法开始修复。' };
    const subscription = await ciWebhook.get(workflow.dutydeck_ci_fix as string);
    const session = subscription ? await ctx.runtime.getSession(subscription.sessionId) : undefined;
    const { appId, chatId } = parseLarkSourceId(session?.source === 'lark' ? session.sourceId : undefined);
    if (!subscription || appId !== config.appId || chatId !== context.chatId) return { type: 'warning', content: '这张 CI 失败卡不属于当前会话。' };
    if (!await ctx.isOperatorAllowed(config, operatorOpenId, context.chatId, subscription.sessionId)) return { type: 'warning', content: '当前账号没有操作此任务的权限。' };
    return { type: 'success', content: await ciWebhook.requestFix(subscription.id, { failureKey: workflow.failure, cardMessageId: context.messageId }, operatorOpenId) };
  } catch (error) { return { type: 'error', content: error instanceof Error ? error.message : String(error) }; }
};

export const pullRequest: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  const pullRequests = ctx.automation?.pullRequests;
  if (!pullRequests || !ctx.reconcileConfig || !context?.messageId || !context.chatId || !operatorOpenId) return { type: 'error', content: '这张卡片已失效，请重新发送 /pr。' };
  try {
    const config = await readLarkConfig(ctx.store, ctx.reconcileConfig.appId);
    if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作。' };
    const record = await pullRequests.get(workflow.dutydeck_pr as string);
    const session = record ? await ctx.runtime.getSession(record.sessionId) : undefined;
    const { appId, chatId, chatType } = parseLarkSourceId(session?.source === 'lark' ? session.sourceId : undefined);
    if (!record || appId !== config.appId || chatId !== context.chatId) return { type: 'warning', content: '这张卡片不属于当前会话。' };
    const effective = chatType === 'group' && ctx.groupManager ? await ctx.groupManager.resolved(config, context.chatId) : config;
    if (!await ctx.isOperatorAllowed(effective, operatorOpenId, context.chatId, record.sessionId, record.actorId)) return { type: 'warning', content: '当前账号没有操作此任务的权限。' };
    const op = workflow.op;
    if (op === 'confirm') return { type: 'success', content: (await pullRequests.confirm(record.id, operatorOpenId, { messageId: context.messageId })).message };
    if (op === 'cancel' || op === 'stop') {
      const updated = await pullRequests.cancel(record.sessionId, record.id);
      return { type: 'success', content: updated.status === 'cancelled' ? '已取消，没有推送任何内容。' : updated.status === 'stopped' ? '已停止自动跟进，PR 本身不受影响。' : `当前状态：${updated.reason ?? updated.status}` };
    }
    // 推送前验证没过的卡上「仍然推送」：权限与确认推送相同（上面同一道门）。
    if (op === 'force_push') return { type: 'success', content: await pullRequests.forcePush(record.id, { messageId: context.messageId }) };
    if (op === 'answer' && typeof workflow.comment === 'string' && (workflow.choice === 'apply' || workflow.choice === 'ignore')) {
      return { type: 'success', content: await pullRequests.answer(record.id, { commentId: workflow.comment, choice: workflow.choice, cardMessageId: context.messageId }) };
    }
    return { type: 'error', content: '无法识别的操作。' };
  } catch (error) { return { type: 'error', content: error instanceof Error ? error.message : String(error) }; }
};

export const mandate: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  const cards = ctx.automation?.mandateCards;
  if (!cards || !ctx.reconcileConfig) return { type: 'error', content: '这张卡片已失效。' };
  try { return { type: 'success', content: await cards.callback(ctx.reconcileConfig.appId, workflow, operatorOpenId, { messageId: context?.messageId, chatId: context?.chatId }) }; }
  catch (error) { return { type: 'error', content: error instanceof Error ? error.message : String(error) }; }
};

export const workItem: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  if (!ctx.workbench || !ctx.reconcileConfig || !context) return { type: 'error', content: '目标卡片已失效。' };
  try { return { type: 'success', content: await ctx.workbench.callback(workflow, operatorOpenId, context, ctx.reconcileConfig) }; }
  catch (error) { return { type: 'error', content: error instanceof Error ? error.message : String(error) }; }
};
