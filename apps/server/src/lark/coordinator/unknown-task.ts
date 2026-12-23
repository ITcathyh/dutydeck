import { isDeepStrictEqual } from 'node:util';
import type { CoordinatorState } from './state.js';
import { turnDecisionKey, TurnRecoveryDecisions } from './recovery-decision.js';
import { closeLarkUnknownTaskNotice, larkUnknownTaskNoticeKey, larkUnknownTaskNoticeRecordKey, notifyLarkUnknownTask, urgeLarkUnknownTask, type LarkBlockingTurn, type LarkUnknownTaskNotice } from './task-recovery.js';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { larkNotice } from '../../bots/notify-tier.js';
import { describeUnknownTaskResolution, resolveUnknownTask, type UnknownTaskRuntime } from '../../tasks/resolution.js';
import { RuntimeError, unknownTaskActionLabels, unknownTaskRetryWarning, unknownTaskStoppedOriginalNotice, type ChannelMapping, type TaskRecord, type UnknownTaskAction } from '@dutydeck/shared';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { LarkServiceError, type LarkWriteGuard } from '../api/client.js';
import type { PersistedLarkCardTask } from './coordinator.js';
import { parseOptionalCardTask, persistedReplyTarget } from './persisted-card-task.js';
import { larkCardChannel, type LarkRelaunchClaim } from './core.js';
import type { ReconcileDependencies } from './recovery.js';
import { larkHeldActionFailure } from './held-action.js';
import { larkMessageUrl } from '../cards/detail-link.js';
import type { LarkTurnContinuation } from './continuation.js';
import type { LarkCardReconciliation } from './reconciliation.js';

/** resolveUnknownTask（tasks/resolution.ts）已经改写成中文说明的错误码。 */
const unknownTaskResolvedMessages = new Set(['UNKNOWN_TASK_ALREADY_RESOLVED', 'RECOVERY_EXECUTION_ACTIVE', 'SESSION_ARCHIVED', 'SESSION_NOT_ACCEPTING']);

export class LarkUnknownTaskRecovery {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: ReconcileDependencies,
    private readonly decisions: TurnRecoveryDecisions,
    private readonly calls:
      & Pick<LarkTurnContinuation, 'staleTurn' | 'replaySafety' | 'cardTaskFor'>
      & Pick<LarkCardReconciliation, 'scheduleReconcile'>
  ) {}

  /** 这一轮当前那次执行已发出的结果未知提醒卡（lark.unknown_task.* 记录里的 messageId）；没发出或不在结果未知时 undefined。 */
  async unknownNoticeId(appId: string, sessionId: string, runtimeTaskId: string) {
    const facts = await this.state.runtime.inspectUnknownTask?.(sessionId, runtimeTaskId);
    if (!facts?.actionable || !facts.target) return undefined;
    const raw = await this.state.workflowOptions.store.get(larkUnknownTaskNoticeRecordKey(larkUnknownTaskNoticeKey(appId, sessionId, runtimeTaskId, facts.target)));
    const notice = raw ? JSON.parse(raw) as LarkUnknownTaskNotice : undefined;
    return notice?.closed ? undefined : notice?.messageId;
  }

  /** 挡在排队消息前面、结果未知的那一条：标题，和处理它的卡片（有提醒卡就是提醒卡，否则是它的任务卡）。不是从飞书发起的返回 undefined。 */
  blockingTurn(config: Pick<StoredLarkConfig, 'appId' | 'brand'>, sessionId: string) {
    return async (runtimeTaskId: string): Promise<LarkBlockingTurn | undefined> => {
      const { saved } = await this.calls.cardTaskFor(config.appId, sessionId, runtimeTaskId);
      if (!saved) return undefined;
      const messageId = await this.unknownNoticeId(config.appId, sessionId, runtimeTaskId) ?? saved.card_message_id;
      return { title: saved.task_name, ...(messageId ? { url: larkMessageUrl(saved.chat_id, messageId, config.brand) } : {}) };
    };
  }

  /**
   * 结果未知、没有被自动处理的一轮：在原会话发一张带「重新执行」「标为已完成」「标为失败」的提醒卡，每次执行一张。
   * 旧的一轮（larkRecoveryNoticeExpired）不补发，免得重启时刷出几天前的提醒；那些在 Web 上处理。
   * 返回已发出的提醒卡消息 ID（之前发过的也算），对账据此把过程卡改成只读、指向提醒卡。
   */
  async notifyUnknownTask(config: StoredLarkConfig, mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord, effective: StoredLarkConfig, beforeSend: LarkWriteGuard) {
    const store = this.state.workflowOptions.store;
    if (!store.compareAndSet || !this.state.runtime.inspectUnknownTask) return;
    const facts = await this.state.runtime.inspectUnknownTask(mapping.sessionId, runtimeTask.id);
    if (!facts.actionable || !facts.target) return;
    const raw = await store.get(larkUnknownTaskNoticeRecordKey(larkUnknownTaskNoticeKey(config.appId, mapping.sessionId, runtimeTask.id, facts.target)));
    const existing = raw ? JSON.parse(raw) as LarkUnknownTaskNotice : undefined;
    if (existing?.closed) return;
    const sent = existing?.messageId;
    if (!sent && await this.calls.staleTurn(mapping.sessionId, runtimeTask)) return;
    // 群变成不许响应的外部群：不发也不更新提醒卡，没发过的私信发起人。这里不建提醒记录，重新允许后由对账补发到群里。
    const place = { appId: config.appId, chatId: saved.chat_id, chatType: saved.chat_type, openId: saved.sender_open_id, senderType: saved.sender_type, sessionId: mapping.sessionId };
    if (sent ? await this.parts.core.externalGroupDenied(place.appId, place.chatId, place.chatType)
      : await this.parts.core.withholdNotice(place, larkUnknownTaskNoticeKey(config.appId, mapping.sessionId, runtimeTask.id, facts.target), `任务「${saved.task_name}」结果未知，不会自动重做，需要你核对后处理。`)) return sent;
    // Record which execution owns the notice before its first send. Even if the
    // process-card update fails or the agent recovers on its own, reconciliation can close it.
    if (saved.unknown_notice_target !== facts.target) {
      // Placing the turn on hold writes the recovery decision to this same row.
      // Carry it forward, but never overwrite concurrent changes to the turn or card.
      const current = await this.state.cardMappings.get(mapping.channel, mapping.externalId);
      const latest = parseOptionalCardTask(current?.extra);
      if (!current || !latest || current.id !== mapping.id || current.sessionId !== mapping.sessionId) return sent;
      if (current.extra !== mapping.extra && !isDeepStrictEqual(latest, { ...parseOptionalCardTask(mapping.extra), recovery: latest.recovery })) return sent;
      const extra = JSON.stringify({ ...latest, unknown_notice_target: facts.target });
      if (!await this.state.cardMappings.compareAndSetExtra(mapping.id, current.extra, extra)) return sent;
      saved.recovery = latest.recovery;
      mapping.extra = extra;
      saved.unknown_notice_target = facts.target;
    }
    const unknownMention = larkNotice('unknown_task_notice', effective,
      { chatType: saved.chat_type, senderOpenId: saved.sender_open_id, senderType: saved.sender_type }).mention;
    // 正文第一次落库后冻结，推荐只在这时算一次。推荐「重新执行」要同时满足：这一轮停下等人选（有 held 记录）、记录里没有可能对外生效的操作、
    // Agent 已确认停下，发卡前重读执行记录（不论原因码都要求工具记录可核对）也没有。插话、没有停下记录的一律不推荐。
    let replay: { safe: boolean; unsafeReason?: string; running?: boolean } | undefined;
    if (!raw && !saved.retry_attempt_id) {
      const recorded = await this.decisions.get(turnDecisionKey('redispatch', config.appId, mapping.externalId, saved.turn ?? 0));
      const claim = recorded ? JSON.parse(recorded) as LarkRelaunchClaim : undefined;
      const held = claim?.phase === 'held' ? claim.redispatch : undefined;
      const unsafeReason = held?.unsafeReason ?? (facts.kind === 'attempt' && held && !held.running
        ? (await this.calls.replaySafety(mapping.sessionId, runtimeTask.id, facts.target, true)).unsafeReason : undefined);
      replay = { safe: facts.kind === 'attempt' && Boolean(held) && !held?.running && !unsafeReason, ...(unsafeReason ? { unsafeReason } : {}), ...(held?.running ? { running: true } : {}) };
    }
    const queuedTasks = (await this.state.runtime.getQueuedTaskPrompts?.(mapping.sessionId)
      ?? (await this.state.runtime.getTasks?.(mapping.sessionId))?.filter(task => task.status === 'queued') ?? [])
      .filter(task => task.id !== runtimeTask.id);
    const first = queuedTasks[0];
    const waiting = first && await this.state.runtime.getTaskRecovery?.(mapping.sessionId, first.id);
    const queued = waiting?.status === 'queued' && waiting.activeTaskId === runtimeTask.id
      && waiting.blockers.some(block => block.code === 'PREVIOUS_RESULT_UNKNOWN') ? queuedTasks.length : 0;
    const messageId = await notifyLarkUnknownTask({ service: this.state.service, store, log: this.state.log, appId: config.appId, sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, facts, queued,
      beforeSend: async () => {
        await beforeSend();
        if (!(await this.state.runtime.inspectUnknownTask!(mapping.sessionId, runtimeTask.id, facts.target)).actionable) {
          throw new LarkServiceError('LARK_WRITE_OBSOLETE', '这一轮已经处理，停止更新旧提醒。', 409);
        }
      },
      ...(replay ? { replay } : {}),
      ...(unknownMention ? { mention: unknownMention } : {}),
      messageTaskId: mapping.externalId, turn: saved.turn ?? 0, taskName: saved.task_name, agentName: await this.parts.core.resolveSessionAgentName(config, mapping.sessionId),
      target: persistedReplyTarget(saved),
      ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}) })
      .catch(error => {
        if (!sent) throw error;
        this.state.log.warn({ error, taskId: runtimeTask.id }, '结果未知提醒卡更新失败，下次对账重试');
        return sent;
      });
    // 提醒卡挂太久没人处理，按加急设置提醒发起人；机器人发起的不加急。
    const manager = this.parts.core.workflows.urgentManager;
    if (messageId && manager && saved.sender_open_id && !isBotSenderType(saved.sender_type)) {
      await urgeLarkUnknownTask({ store, manager, appId: config.appId, sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, target: facts.target!,
        chatId: saved.chat_id, targetUserId: saved.sender_open_id })
        .catch(error => this.state.log.warn({ error, taskId: runtimeTask.id }, '结果未知提醒卡加急失败，不影响主任务'));
    }
    return messageId;
  }

  /**
   * 结果未知提醒卡的三个按钮。回调值只用来定位原消息、轮次和卡上那次执行；任务与会话从卡片映射读，点击必须来自那张提醒卡。
   * 谁能点与「中断」同一口径：本轮发起人或管理员。「重新执行」可能重复上一轮的操作，60 秒内再点一次才执行；
   * 管理员结算别人的任务与其他操作一样要再点一次。只结算一次由账本保证（见 resolveUnknownTask）。
   */
  async unknownTaskAction(action: 'resolve_retry' | 'resolve_completed' | 'resolve_failed', taskId: string, turn: number | undefined, target: string | undefined,
    operatorOpenId?: string, context?: { messageId?: string; chatId?: string }) {
    const store = this.state.workflowOptions.store;
    const appId = this.state.reconcileConfig?.appId;
    const runtime = this.state.runtime as typeof this.state.runtime & Partial<UnknownTaskRuntime>;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !appId || turn === undefined || !target
      || !runtime.inspectUnknownTask || !runtime.resolveUnknownTask) {
      return { type: 'warning', content: '此卡当前不可操作，请回原话题发送 /status 查看任务' };
    }
    const kind: UnknownTaskAction = action === 'resolve_retry' ? 'retry' : action === 'resolve_completed' ? 'completed' : 'failed';
    try {
      const config = await readLarkConfig(store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
      const saved = parseOptionalCardTask(mapping?.extra);
      const raw = mapping && saved?.runtime_task_id ? await store.get(larkUnknownTaskNoticeRecordKey(larkUnknownTaskNoticeKey(appId, mapping.sessionId, saved.runtime_task_id, target))) : undefined;
      const notice = raw ? JSON.parse(raw) as LarkUnknownTaskNotice : undefined;
      if (!mapping || !saved?.runtime_task_id || saved.app_id !== appId || saved.chat_id !== context.chatId || (saved.turn ?? 0) !== turn || notice?.messageId !== context.messageId) {
        return { type: 'warning', content: '此卡已失效，请在最新的卡片上操作' };
      }
      const close = () => void closeLarkUnknownTaskNotice({ runtime, service: this.state.service, store, log: this.state.log, appId, sessionId: mapping.sessionId,
        runtimeTaskId: saved.runtime_task_id!, taskId, taskName: saved.task_name, turn, webBaseUrl: config.webBaseUrl, target })
        .catch(error => this.state.log.warn({ error, taskId }, '结果未知提醒卡未能更新'));
      const effective = (saved.chat_type ?? 'group') === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, saved.chat_id) : config;
      if (!await this.parts.core.isInterruptOperatorAllowed(effective, operatorOpenId, saved.chat_id, mapping.sessionId, saved.sender_open_id)) {
        return { type: 'warning', content: this.parts.core.requesterOnlyReason(effective, saved.sender_open_id, '处理这一轮') };
      }
      const facts = await runtime.inspectUnknownTask(mapping.sessionId, saved.runtime_task_id, target);
      if (notice.closed && facts.actionable) return { type: 'warning', content: '这张提醒卡已撤回，请在原任务卡或 Web 查看处理方式' };
      if (!facts.actionable || notice.closed) {
        close();
        return { type: 'warning', content: facts.resolution ? `这一轮已经处理过：${describeUnknownTaskResolution(facts.resolution)}` : '这一轮已经不在结果未知状态，请发送 /status 查看最新状态' };
      }
      if (kind === 'retry') {
        // 与他人任务的二次确认同一个记法：60 秒内同一人再点同一按钮才执行。
        const now = Date.now();
        for (const [key, expiresAt] of this.state.foreignActionConfirmations) if (expiresAt <= now) this.state.foreignActionConfirmations.delete(key);
        const confirmationKey = `${operatorOpenId}|${taskId}|${turn}|${action}|${target}`;
        if ((this.state.foreignActionConfirmations.get(confirmationKey) ?? 0) <= now) {
          this.state.foreignActionConfirmations.set(confirmationKey, now + 60_000);
          return { type: 'warning', content: `${unknownTaskRetryWarning}确认要重新执行的话，60 秒内再点一次「${unknownTaskActionLabels.retry}」。` };
        }
        this.state.foreignActionConfirmations.delete(confirmationKey);
      } else if (!this.parts.core.foreignActionConfirmed(operatorOpenId, saved.sender_open_id, `${taskId}|${turn}|${action}|${target}`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
      let result;
      try {
        result = await resolveUnknownTask(runtime as UnknownTaskRuntime, { sessionId: mapping.sessionId, taskId: saved.runtime_task_id, target, action: kind, operator: { channel: 'lark', id: operatorOpenId } });
      } catch (error) {
        if (!(error instanceof RuntimeError)) throw error;
        if (error.code === 'UNKNOWN_TASK_ALREADY_RESOLVED') close();
        // resolveUnknownTask 已把常见原因写成中文；其余（如停 Agent 后没能确认退出）不回显运行时的英文原文。
        return { type: 'warning', content: unknownTaskResolvedMessages.has(error.code) ? error.message : larkHeldActionFailure(unknownTaskActionLabels[kind], error, false) };
      }
      // 进程卡上停下等人选的「重新执行」「放弃」「在原对话继续」随之失效（与 closeUnresolvedTurn 同一个记法）。
      const redispatch = turnDecisionKey('redispatch', appId, taskId, turn);
      const held = await this.decisions.get(redispatch);
      const heldClaim = held ? JSON.parse(held) as LarkRelaunchClaim : undefined;
      if (held && heldClaim?.phase === 'held') await this.decisions.compareAndSet(redispatch, held, JSON.stringify({ ...heldClaim, phase: 'moved' })).catch(() => undefined);
      close();
      this.calls.scheduleReconcile();
      const content = kind === 'retry' ? '已按原请求重新排队执行，进度见原来的任务卡' : `已${unknownTaskActionLabels[kind]}，这一轮不会再重发`;
      return { type: 'success', content: result.stoppedOriginal ? content + '。' + unknownTaskStoppedOriginalNotice : content };
    } catch (error) {
      this.state.log.warn({ error, taskId, action }, '处理结果未知的一轮失败');
      return { type: 'warning', content: error instanceof LarkServiceError ? error.message : '暂时无法处理，请稍后重试' };
    }
  }
}
