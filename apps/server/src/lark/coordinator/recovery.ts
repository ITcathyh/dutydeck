import type { CoordinatorState } from './state.js';
import type { CoordinatorParts } from './parts.js';
import { turnDecisionKey, TurnRecoveryDecisions, type TurnDecisionKey } from './recovery-decision.js';
import { recordEvent } from './turn-record.js';
import { clearTaskReportSafely } from '@dutydeck/shared';
import { TRANSCRIPT_ADAPTER_IDS } from '@dutydeck/pty-driver/support';
import { readTaskAuthorization, recordTaskAuthorization } from '../../tasks/authorization.js';
import { randomUUID } from 'node:crypto';
import { explicitFinalTextReceiptReader } from '../delivery/explicit-final.js';
import { describeLarkTaskRecovery, larkContinuePrompt, larkIdleTimeoutMinutes, larkQuietSettledNote, larkRecoveryRetainedNote, larkStaleSettledNote,
  larkUnknownTaskNoticeKey, larkUnknownTaskNoticeRecordKey, notifyLarkUnknownTask, urgeLarkUnknownTask, type LarkUnknownTaskNotice } from './task-recovery.js';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { larkNotice } from '../../bots/notify-tier.js';
import { describeUnknownTaskResolution, resolveUnknownTask, type UnknownTaskRuntime } from '../../tasks/resolution.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { AGENT_IDLE_TIMEOUT, AGENT_LOGIN_REQUIRED, RuntimeError, unknownTaskActionLabels, unknownTaskRetryWarning, unknownTaskStoppedOriginalNotice, timeLoop, type AgentEvent, type AttemptActivity, type ChannelMapping, type ChannelMappingRepository, type Session, type TaskRecord, type UnknownTaskAction, type UnknownTaskFacts } from '@dutydeck/shared';
import { larkPermissionMode, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { larkPendingVerificationKey, parseLarkPendingVerifications } from './auto-verification.js';
import { LarkServiceError } from '../api/client.js';
import { isLarkLauncherVersionChanged } from '../cards/alerts.js';
import { loadLarkTaskEvents } from '../cards/task-events.js';
import { performLarkCardReconcile, type LarkInterruptedTurn } from '../delivery/reconciler.js';
import {
  isRestartInterruption,
  larkHeldWebNote,
  larkInterruptionSummary,
  larkAttemptActivity,
  larkLastActivityFrom,
  larkRecoveryNoticeExpired,
  larkRedispatchedCardMarkdown,
  larkRedispatchLimit,
  larkRedispatchMaxAgeMs,
  larkRedispatchWebNote,
  larkReplayEvidenceGap,
  larkReplayUnsafeReason,
  larkToolEvents,
  type LarkHeldCause
} from './turn-redispatch.js';
import { isLarkCardActionAvailable, larkRelaunchLabels, larkReplayLabels, type LarkCardActionState } from '../../bots/card/card-actions.js';
import { larkGroupKey, listPersistedLarkSessions } from '../session/resolver.js';
import { planTaskOf } from '../../tasks/plan-mode.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkTask, PersistedLarkCardTask } from './coordinator.js';
import { parseCardTask, parseOptionalCardTask, persistedReplyTarget } from './persisted-card-task.js';
import { larkCardChannel, type LarkRelaunchAction, type LarkRelaunchClaim, relaunchRetainedKey, larkScopeContinuesFor, sendTaskCard } from './core.js';
// 飞书消息协调器 · 恢复与对账：卡片终态对账、重启后收尾自动验证、从持久化的卡片映射恢复卡上操作、
// 「在新会话中执行」的转交，以及服务重启切断那一轮的重投。

type LarkContinueCause = { code?: string; agent?: string; minutes?: number; settled?: boolean };
/** 结束那一轮时因进程状态失败的错误码：这几类给 larkHeldActionFailure 的说明，其余照旧。 */
const larkHeldFailureCodes = new Set(['RECOVERY_EXECUTION_ACTIVE', 'DRIVER_STOP_UNVERIFIED', 'SESSION_RESOURCE_BLOCKED', 'RESOURCE_OBSERVATION_CONFLICT', 'RESOURCE_OBSERVATION_REQUIRED']);
/** resolveUnknownTask（tasks/resolution.ts）已经改写成中文说明的错误码。 */
const unknownTaskResolvedMessages = new Set(['UNKNOWN_TASK_ALREADY_RESOLVED', 'RECOVERY_EXECUTION_ACTIVE', 'SESSION_RESOURCE_BLOCKED', 'SESSION_ARCHIVED', 'SESSION_NOT_ACCEPTING']);
/**
 * 处理停下的那一轮没成功时给点击人的中文回执（不回显运行时的英文错误）：没生效，卡面不变，这一轮还在等人处理。
 * noticeSent：话题里已有结果未知提醒卡；它的按钮只在 Agent 状态认不出时先停掉 Agent，Agent 明确在忙时同样拒绝。
 */
export function larkHeldActionFailure(action: string, error: unknown, noticeSent: boolean) {
  const code = (error as { code?: unknown } | undefined)?.code;
  const admin = '一直不行的话请管理员用 `dutydeck recovery` 核对。';
  if (code === 'RECOVERY_EXECUTION_ACTIVE') return `没能${action}：Agent 可能还在执行。请等它停下后再点${noticeSent ? '；如果它一直没反应，可以用下方提醒卡处理（Agent 状态认不出时会先停掉它）' : ''}。`;
  if (code === 'DRIVER_STOP_UNVERIFIED') return `没能${action}：没能确认 Agent 进程已经退出，这个会话暂时不能接新消息。后台会定时复核，确认退出后自动恢复，之后再点一次即可。`;
  if (code === 'SESSION_RESOURCE_BLOCKED' || code === 'RESOURCE_OBSERVATION_CONFLICT' || code === 'RESOURCE_OBSERVATION_REQUIRED') {
    return `没能${action}：上一轮的执行进程还没确认停止，现在处理可能和它同时进行。请稍后再试；${admin}`;
  }
  return `没能${action}，这一轮还在等你处理。请稍后再试；${admin}`;
}
/** 与 `dutydeck recovery` 同一个身份：重投前把旧一轮记为结果未知是安装者级的账本决定。 */
const larkRecoveryOwner = { kind: 'installation_owner', id: 'installation_owner' } as const;
/**
 * 对账没收敛又没有新事件时的最长间隔。剩下的多是等人处理的卡（结果未知、待确认）和结果重发（自身退避到 5 分钟）；
 * 新事件和状态变化会立刻把间隔拉回基准值，所以 1 分钟只影响「运行时自己变了、却没有事件」的少数情况，最多晚 1 分钟。
 * 比基准 5 秒少约 12 倍唤醒；再长对省电收益很小，晚关的上限却跟着变长。
 */
const larkReconcileMaxIntervalMs = 60_000;

interface ReconcileDependencies {
  cards: Pick<CoordinatorParts['cards'],
    | 'capabilitiesForTask' | 'mutatePendingVerifications' | 'refreshResultFeedback' | 'refreshResultVerification'
    | 'restoredCardTask' | 'resultActionCapabilities' | 'verificationView'>;
  core: Pick<CoordinatorParts['core'],
    | 'applyReminderSettings' | 'authorizeFinalRelay' | 'currentAccess' | 'foreignActionConfirmed' | 'inbox'
    | 'isDeferredTask' | 'isInterruptOperatorAllowed' | 'isOperatorAllowed' | 'pins' | 'requesterOnlyReason'
    | 'requireExecution' | 'resolveSessionAgentName' | 'workflows'>;
  intake: Pick<CoordinatorParts['intake'], 'approvals' | 'handle' | 'recoverAcceptedCards' | 'scheduleTaskAgentPoll'>;
  routing: Pick<CoordinatorParts['routing'], 'sessionFor'>;
  runner: Pick<CoordinatorParts['runner'], 'runTurn'>;
}

export class LarkCoordinatorRecovery {
  constructor(private readonly state: CoordinatorState, private readonly parts: ReconcileDependencies) {
    this.decisions = new TurnRecoveryDecisions(state.workflowOptions.store, state.cardMappings, state.log);
  }

  readonly decisions: TurnRecoveryDecisions;
  /** 连续没收敛又没有新事件的轮数，决定下一轮的间隔。 */
  private reconcileBackoff = 0;
  private reconcileDueAt = 0;
  private readonly missingTaskWarnings = new Set<string>();
  /** 下一轮读出全部卡片映射；为 false 时只按 ID 读上一轮没收敛的那些。 */
  private reconcileFullScan = true;
  private reconcilePending = new Map<string, boolean>();
  private reconcileAuthorizationRetry = false;
  private async reconciledResult(mapping: { externalId: string; sessionId: string }, saved: PersistedLarkCardTask, cardId: string, created?: { finalOutput?: string; groupMention: boolean }) {
    if (!saved.sender_open_id || !saved.runtime_task_id || !saved.turn) return [];
    const context = { appId: saved.app_id, sessionId: mapping.sessionId, taskId: saved.runtime_task_id, turn: saved.turn,
      event: { ...recordEvent(saved, mapping.externalId), content: JSON.stringify({ text: saved.prompt }), senderOpenId: saved.sender_open_id } };
    const related = saved.final_attachment_message_id ? [saved.final_attachment_message_id] : undefined;
    // 计划轮的结果卡补发时带回计划操作。重启早于首次交付时计划记录还没建，按本轮结果正文补建（同实时链路）。
    const planText = created?.finalOutput !== undefined && planTaskOf(saved.prompt) !== undefined ? created.finalOutput : undefined;
    return [...await this.parts.core.workflows.result(context, cardId, related),
      ...await this.parts.core.workflows.plan(context, cardId, planText, { relatedCardIds: related, ...(created?.groupMention ? { groupMention: true } : {}) })];
  }

  async performReconcile(config: StoredLarkConfig) {
    const cardMappings = this.state.cardMappings;
    const fullScan = this.reconcileFullScan;
    // 本轮开始就清掉，轮中来的唤醒会重新置上；整轮没跑完（读映射或回执失败）时还原，下一轮照样全量。
    this.reconcileFullScan = false;
    try { return await this.reconcileRound(config, cardMappings, fullScan); }
    catch (error) { if (fullScan) this.reconcileFullScan = true; throw error; }
  }

  private async reconcileRound(config: StoredLarkConfig, cardMappings: ChannelMappingRepository, fullScan: boolean) {
    const only = fullScan ? undefined : new Set(this.reconcilePending.keys());
    const held = await this.parts.intake.recoverAcceptedCards(config, only);
    const pending = new Map<string, boolean>();
    let unresolved = await timeLoop('lark.reconcile.cards', this.state.log, () => performLarkCardReconcile({
      only,
      pending,
      missingTaskWarnings: this.missingTaskWarnings,
      runtime: this.state.runtime,
      service: this.state.service,
      cardMappings,
      log: this.state.log,
      config,
      channel: larkCardChannel(config.appId),
      skipTask: (id, sessionId, turn) => {
        const live = this.state.tasks.get(id);
        return this.state.stopped || held.has(id) || Boolean(live && (
          live.sessionId !== sessionId || live.turn !== turn ||
          live.requestUpdate && isLarkLauncherVersionChanged(live.events)
          || live.launcherRecoveryAttempted && (live.launcherRecoveryPending || live.sessionId !== sessionId || live.turn !== turn)
        ));
      },
      deliveryStore: this.state.workflowOptions.store,
      polishReply: this.state.workflowOptions.polishReply,
      deferredTask: (sessionId, taskId) => this.parts.core.isDeferredTask(sessionId, taskId),
      authorizeFinalRelay: (scope, actorId) => this.parts.core.authorizeFinalRelay(scope, actorId),
      relaunchReady: (taskId, status, turn) => this.relaunchReady(config.appId, taskId, status, turn),
      interruptedTurn: (mapping, saved, runtimeTask) => this.redispatchInterruptedTurn(config, mapping, saved, runtimeTask),
      staleTurn: (sessionId, runtimeTask) => this.staleTurn(sessionId, runtimeTask),
      quietTerminalNote: async (mapping, saved) => {
        const raw = await this.decisions.get(turnDecisionKey('settled', config.appId, mapping.externalId, saved.turn ?? 0));
        return raw && (JSON.parse(raw) as { stale?: boolean }).stale ? larkStaleSettledNote : undefined;
      },
      ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}),
      unknownTaskNotice: (mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord, effective: StoredLarkConfig) => this.notifyUnknownTask(config, mapping, saved, runtimeTask, effective),
      // 呈现开关可以按群覆盖，对账必须按记录所属会话解析后再决定怎么补发，
      // 否则重启后群里的静默/只贴表情配置全部失效。解析失败退回 Bot 级配置。
      resolveConfig: async saved => {
        if (saved.chat_type !== 'group' || !this.state.groupManager) return config;
        try { return await this.state.groupManager.resolved(config, saved.chat_id); }
        catch (error) {
          this.state.log.warn({ error, chatId: saved.chat_id }, '对账解析群级呈现配置失败，按 Bot 级配置补发');
          return config;
        }
      },
      resultElements: (mapping, saved, cardId, created) => this.reconciledResult(mapping, saved, cardId, created),
      terminalDecoration: async (mapping, saved, effective) => {
        const restored = this.parts.cards.restoredCardTask(effective, mapping, saved);
        const verification = await this.parts.cards.verificationView(restored, effective, saved.state as LarkCardActionState);
        const events = saved.state === 'failed' && saved.runtime_task_id
          ? await this.runtimeTaskEvents(mapping.sessionId, saved.runtime_task_id) : [];
        // 旧对话启动器版本变化在旧会话重试必败：重启重建的任务没有内存里的 retryable 标记，
        // 按同一错误事件补上，补发的结果卡才不带「重试」。
        if (isLarkLauncherVersionChanged(events)) restored.retryable = false;
        const cause = await this.continueCause(config.appId, mapping.externalId, saved.turn ?? 0, saved.scope_id, saved.state, events);
        return { elements: [...cause?.settled ? [{ tag: 'markdown', element_id: 'recovery_note', content: larkQuietSettledNote(cause) }] : [], ...verification.element ? [verification.element] : []],
          cardInput: { ...(effective.adhdMode === true ? { adhdMode: true } : {}), capabilities: { ...this.parts.cards.capabilitiesForTask(restored), ...verification.capabilities, ...await this.parts.cards.resultActionCapabilities(restored, effective, saved.state),
            ...cause ? { canContinueInPlace: true } : {} } } };
      }
    }), undefined, config.appId);
    for (const id of held) pending.set(id, false);
    unresolved += held.size;
    this.reconcilePending = pending;
    // Completed tasks need evidence repair too; never infer it from prompts or current settings.
    const repairAuthorization = fullScan || this.reconcileAuthorizationRetry;
    this.reconcileAuthorizationRetry = false;
    if (repairAuthorization) for (const mapping of await cardMappings.list(larkCardChannel(config.appId))) {
      if (held.has(mapping.externalId)) continue;
      try {
        const saved = parseOptionalCardTask(mapping.extra);
        if (!saved?.runtime_task_id || saved.app_id !== config.appId
          || await readTaskAuthorization(this.state.workflowOptions.store, saved.runtime_task_id, mapping.sessionId)) continue;
        const inbox = await this.parts.core.inbox.lookup(config.appId, mapping.externalId);
        if (!inbox?.event.authorization || inbox.sessionId !== mapping.sessionId || inbox.taskId !== saved.runtime_task_id
          || inbox.event.chatId !== saved.chat_id) continue;
        await recordTaskAuthorization(this.state.workflowOptions.store, { schemaVersion: 1, taskId: saved.runtime_task_id, sessionId: mapping.sessionId,
          ...inbox.event.authorization, ...(inbox.event.senderOpenId ? { actorOpenId: inbox.event.senderOpenId } : {}),
          chatId: inbox.event.chatId, recordedAt: new Date().toISOString() });
      } catch (error) { unresolved++; this.reconcileAuthorizationRetry = true; this.state.log.warn({ error, messageId: mapping.externalId }, '授权依据补记待重试'); }
    }
    unresolved += await this.parts.intake.approvals.reconcile(config);
    unresolved += await timeLoop('lark.reconcile.interactions', this.state.log, () => this.parts.core.workflows.reconcile(config.appId), undefined, config.appId);
    let textReceiptReader: Awaited<ReturnType<typeof explicitFinalTextReceiptReader>> | undefined;
    for (const record of await this.parts.core.workflows.list(config.appId)) {
      if (record.kind !== 'result' || !['accepted', 'needs_changes'].includes(record.state)) continue;
      try {
        textReceiptReader ??= await explicitFinalTextReceiptReader(this.state.workflowOptions.store);
        await this.parts.cards.refreshResultFeedback(config, record.id, textReceiptReader);
      }
      catch (error) { unresolved++; this.state.log.warn({ error, requestId: record.id }, '验收状态刷新待重试'); }
    }
    return unresolved;
  }

  reconcile(config: StoredLarkConfig) {
    this.state.reconcileConfig = config;
    if (this.state.reconcileRun) return this.state.reconcileRun;
    const run = timeLoop('lark.reconcile', this.state.log, () => this.performReconcile(config), undefined, config.appId).finally(() => {
      if (this.state.reconcileRun === run) this.state.reconcileRun = undefined;
    });
    this.state.reconcileRun = run;
    return run;
  }

  /**
   * 默认（wake）用于新事件或状态变化：间隔回到基准值、下一轮全量读映射，已排着更晚的一轮就提前。
   * 对账自己续排时：还有排队或执行中的任务（steady）保持基准间隔；只剩等人处理或等重发的（backoff）逐轮翻倍，最长 1 分钟。
   */
  scheduleReconcile(mode: 'wake' | 'steady' | 'backoff' = 'wake') {
    if (this.state.stopped || !this.state.reconcileConfig) return;
    if (mode === 'wake') this.reconcileFullScan = true;
    if (mode === 'backoff') this.reconcileBackoff++;
    else this.reconcileBackoff = 0;
    const delay = Math.max(this.state.reconcileIntervalMs, Math.min(larkReconcileMaxIntervalMs, this.state.reconcileIntervalMs * 2 ** this.reconcileBackoff));
    if (this.state.reconcileTimer) {
      if (this.reconcileDueAt <= Date.now() + delay) return;
      clearTimeout(this.state.reconcileTimer);
    }
    this.reconcileDueAt = Date.now() + delay;
    this.state.reconcileTimer = setTimeout(() => {
      this.state.reconcileTimer = undefined;
      const config = this.state.reconcileConfig;
      if (!config || this.state.stopped) return;
      void this.reconcile(config).then(unresolved => {
        if (unresolved > 0) this.scheduleReconcile([...this.reconcilePending.values()].some(Boolean) ? 'steady' : 'backoff');
      }).catch(error => {
        this.state.log.warn({ error, appId: config.appId }, '飞书卡片周期对账失败，稍后重试');
        this.scheduleReconcile('backoff');
      });
    }, delay);
    this.state.reconcileTimer.unref();
  }

  async startReconciliation(config: StoredLarkConfig, intervalMs = 5_000) {
    this.state.reconcileConfig = config;
    this.parts.core.applyReminderSettings(config);
    this.state.reconcileIntervalMs = Math.max(50, intervalMs);
    if (this.state.reconcileTimer) { clearTimeout(this.state.reconcileTimer); this.state.reconcileTimer = undefined; }
    this.reconcileFullScan = true;
    // 僵尸置顶的唯一收敛点：崩在长任务中间的置顶卡只有启动对账能撤下来。
    // 与开关无关——把开关关掉的人期待的正是「以前置顶的都撤掉」。
    await this.parts.core.pins.reconcile({ appId: config.appId, activeTaskIds: [...this.state.tasks.keys()] })
      .catch(error => this.state.log.warn({ error, appId: config.appId }, '飞书置顶对账失败，不影响任务执行'));
    this.parts.intake.scheduleTaskAgentPoll(config);
    // 服务启动时查一次默认 Agent 的登录状态（不调模型）：没登录就先记上，第一条请求直接得到说明，不用白等。
    const agentId = config.defaultAgentId;
    if (agentId) void this.state.runtime.checkAgentAvailability?.(agentId, { force: true })
      ?.catch(error => this.state.log.warn({ error, agentId }, 'Agent 登录状态检查失败'));
    const unresolved = await this.reconcile(config);
    if (unresolved > 0) this.scheduleReconcile('steady');
    return unresolved;
  }

  /**
   * 上一个进程退出时还在「验证执行中」（或刚被打断、没来得及重绘）的结果卡：运行时已把那条验证记录记为中断
   * （或还没来得及落记录），不会再有进程回来重绘这些卡。这里把进展改成「验证被中断」并重绘，卡上随之给出「运行验证」。
   * 旧进程其实已经验证完、只是没来得及重绘的，去掉进展，卡片按那条记录呈现。重绘过的移出待收尾。
   */
  async recoverAutoVerifications(config: StoredLarkConfig) {
    const store = this.state.workflowOptions.store;
    const settled = new Set<string>();
    for (const entry of parseLarkPendingVerifications(await store.get(larkPendingVerificationKey(config.appId)))) {
      const running = entry.running;
      if (!running || running.boot === this.state.relaunchBoot) continue;
      try {
        const mapping = await this.state.cardMappings.get(larkCardChannel(config.appId), entry.task_id);
        const latest = mapping ? (await this.state.runtime.getVerifications?.(mapping.sessionId))?.[0] : undefined;
        // 运行时启动时已把上个进程遗留的执行中记录改成中断；还在执行中，说明是本进程换了监听，验证其实还在跑。
        if (latest?.status === 'running') continue;
        const saved = parseOptionalCardTask(mapping?.extra);
        if (mapping && saved?.final_card_input && (saved.turn ?? 0) === running.turn) {
          const effective = saved.chat_type === 'group' && this.state.groupManager
            ? await this.state.groupManager.resolved(config, saved.chat_id).catch(() => config) : config;
          const task = this.parts.cards.restoredCardTask(effective, mapping, saved);
          const finished = latest && latest.id !== running.record_id && latest.status !== 'interrupted';
          task.autoVerification = finished ? undefined : { turn: running.turn, phase: 'interrupted', ...(latest ? { record_id: latest.id } : {}) };
          await this.parts.cards.refreshResultVerification(task, effective);
        }
        settled.add(entry.task_id);
      } catch (error) {
        this.state.log.warn({ error, taskId: entry.task_id }, '重启后收尾自动验证失败，结果卡等下次重绘');
      }
    }
    if (settled.size) await this.parts.cards.mutatePendingVerifications(config.appId, entries => entries.filter(item => !settled.has(item.task_id)));
  }

  async restoreQueuedCardAction(taskId: string, turn: number | undefined, context?: { messageId?: string; chatId?: string }): Promise<LarkTask | undefined> {
    const config = this.state.reconcileConfig;
    if (!config || !context?.messageId || !context.chatId) return;
    const mapping = await this.state.cardMappings.get(larkCardChannel(config.appId), taskId);
    if (!mapping?.extra) return;
    const saved = parseCardTask(mapping.extra);
    if (saved.app_id !== config.appId || saved.chat_id !== context.chatId || saved.card_message_id !== context.messageId
      || !saved.sender_open_id || !saved.runtime_task_id || (turn !== undefined && turn !== (saved.turn ?? 0))) return;
    const target = (await this.state.runtime.getTasks?.(mapping.sessionId))?.find(task => task.id === saved.runtime_task_id);
    if (target?.status !== 'queued') return;
    return { ...this.parts.cards.restoredCardTask(config, mapping, saved), state: 'queued',
      requestUpdate: async () => { await this.performReconcile(config); } };
  }

  /**
   * 结果卡是聊天记录里长期存在的收据，会活过守护进程；而回调只能在内存里找任务。
   * 「运行验证」是闭集里第一个画在这种卡上的操作，所以它必须能从持久化的卡片映射
   * 重建任务，否则重启后按钮还在、点了却只回一句和验证无关的提示——那正是死按钮。
   */
  async restoreVerifyCardAction(taskId: string, turn: number | undefined, context?: { messageId?: string; chatId?: string }): Promise<LarkTask | undefined> {
    const config = this.state.reconcileConfig;
    if (!config || !context?.messageId || !context.chatId) return;
    const mapping = await this.state.cardMappings.get(larkCardChannel(config.appId), taskId);
    if (!mapping?.extra) return;
    const saved = parseCardTask(mapping.extra);
    if (saved.app_id !== config.appId || saved.chat_id !== context.chatId || saved.final_message_id !== context.messageId
      || !saved.final_card_input || (turn !== undefined && turn !== (saved.turn ?? 0))) return;
    return this.parts.cards.restoredCardTask(config, { externalId: taskId, sessionId: mapping.sessionId }, saved);
  }

  /**
   * 「在新会话中执行 / 重新执行」的前置能力，渲染端（进度卡、对账）与回调端共用。
   * 只执行一次靠持久化认领与卡片映射 CAS，重放原请求靠入站记录；排队任务另需能取消。
   */
  private relaunchSupported() {
    return Boolean(this.state.workflowOptions.store.compareAndSet && typeof this.state.cardMappings.compareAndSetExtra === 'function');
  }

  /**
   * 转交的原任务、会话与原文，渲染端与回调端共用：卡上画出按钮的条件就是回调受理的条件。
   * 一律从卡片映射与入站记录读：映射要有原任务、原文和有人能续聊的 scope，入站记录要已受理、与映射同会话同群。
   * 旧版遗留任务、入站记录待对账的任务都不满足，卡上就不给按钮。
   */
  private async relaunchSource(appId: string, taskId: string, turn: number) {
    const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
    const saved = parseOptionalCardTask(mapping?.extra);
    if (!mapping || !saved || saved.app_id !== appId || !saved.card_message_id || !saved.runtime_task_id || !saved.prompt?.trim()
      || !saved.scope_id || saved.scope_id.startsWith('message:') || (saved.turn ?? 0) !== turn) return undefined;
    const raw = await this.state.workflowOptions.store.get(`lark.inbox.${appId}.${taskId}`);
    const inbox = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
    if (!inbox || inbox.state !== 'accepted' || inbox.sessionId !== mapping.sessionId || inbox.event.chatId !== saved.chat_id) return undefined;
    return { mapping, saved, inbox };
  }

  /** 渲染端：这张卡此刻能不能画转交按钮。读不到就不画，不因此打断心跳或对账。 */
  async relaunchReady(appId: string, taskId: string, _status: string, turn: number) {
    return this.relaunchSupported() && Boolean(await this.relaunchSource(appId, taskId, turn).catch(() => undefined));
  }

  /**
   * 转交时要作废的会话：之前转交已保留给管理员的，或者有任务卡住的（执行资源未确认停止，或待核对且管理员还没核对）。
   * 资源阻塞是会话级的，查任意一条任务即可；待核对按任务逐条看。
   */
  async relaunchBlockedSession(appId: string, sessionId: string) {
    if (await this.state.workflowOptions.store.get(relaunchRetainedKey(appId, sessionId))) return true;
    const tasks = await this.state.runtime.getTasks!(sessionId);
    for (const task of [tasks[0], ...tasks.filter(item => ['reconcile_required', 'legacy_unresolved'].includes(item.status))]) {
      if (!task) continue;
      const recovery = await this.state.runtime.getTaskRecovery?.(sessionId, task.id);
      // A new session waiting for another session's workspace can be reused; another replacement would wait too.
      if (!['reconcile_required', 'legacy_unresolved'].includes(task.status) && recovery?.blockers.length && recovery.blockers.every(block => block.external === true)) continue;
      if (recovery?.blockers.length || (await describeLarkTaskRecovery(this.state.runtime, sessionId, task.id, task.status)).blocked) return true;
    }
    return false;
  }

  /**
   * 卡住的任务在新会话中执行（P0-1）。旧执行不在飞书里处理：旧会话、它的阻塞和待核对任务原样留给管理员；
   * 排队受阻的请求先取消（它从未开始执行），需要核对的任务不改状态，然后在同一话题新建会话执行原请求，
   * 之后话题续聊进入新会话。
   *
   * 回调值只用来定位 message_id 与轮次，任务、会话、原文一律从卡片映射与入站记录读取。
   * 回调要在 3 秒内返回：这里只做门禁与认领，转交本身由 performRelaunch 在后台完成。
   */
  async relaunchCardAction(action: LarkRelaunchAction, taskId: string, turn: number | undefined, operatorOpenId?: string,
    context?: { messageId?: string; chatId?: string }) {
    const store = this.state.workflowOptions.store;
    const appId = this.state.reconcileConfig?.appId;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !appId || !store.compareAndSet || turn === undefined) {
      return { type: 'warning', content: '此卡当前不可操作，请回原话题发送 /status 查看任务' };
    }
    try {
      const config = await readLarkConfig(store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const claimKey = turnDecisionKey('relaunch', appId, taskId, turn);
      const raw = await this.decisions.get(claimKey);
      const claim = raw ? JSON.parse(raw) as LarkRelaunchClaim : undefined;
      // 重复点击、重复投递、重启后的重复回调都落在这里：只回执，不会第二次执行。
      if (claim && (claim.phase === 'moved' || claim.phase === 'claimed' && claim.boot === this.state.relaunchBoot)) {
        if (claim.chatId !== context.chatId) return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
        if (claim.phase === 'claimed') return { type: 'warning', content: '正在转到新会话，请勿重复点击' };
        // 旧卡上次没能更新时，由这次点击收尾。
        void this.markRelaunchedCard(config, claim).catch(error => this.state.log.warn({ error, taskId }, '旧任务卡未能更新为已转到新会话'));
        return { type: 'success', content: '已转到新会话队列，进度见话题里的新任务卡' };
      }
      // 与渲染端同一个判定：卡上画不出按钮的任务，这里也不受理。
      const source = await this.relaunchSource(appId, taskId, turn);
      if (!source || source.saved.chat_id !== context.chatId || source.saved.card_message_id !== context.messageId) {
        return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      }
      const { mapping, saved, inbox } = source;
      const oldTask = (await this.state.runtime.getTasks?.(mapping.sessionId))?.find(item => item.id === saved.runtime_task_id);
      if (!oldTask) return { type: 'warning', content: '原任务记录不存在，请重新发送这条请求' };
      // 上一次转交取消了排队任务之后才中断：认领还在，接着做完，而不是把用户挡在一个死按钮前。
      const alreadyCancelled = Boolean(claim) && action === 'run_in_new_session' && oldTask.status === 'cancelled';
      if (!alreadyCancelled) {
        // 与渲染端同一个判断：状态、阻塞与能力都按账本现读，卡上不会画的按钮，这里也不接受。
        const recovery = await describeLarkTaskRecovery(this.state.runtime, mapping.sessionId, oldTask.id, oldTask.status, undefined,
          { relaunch: this.relaunchSupported() });
        if (!isLarkCardActionAvailable(action, { state: oldTask.status as LarkCardActionState, taskId, turn: saved.turn ?? 0,
          capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false, canRelaunch: recovery.relaunch } })) {
          return { type: 'warning', content: '这条任务现在不需要转到新会话，请发送 /status 查看最新状态' };
        }
      }
      // 取消排队任务还要有取消权。
      const gate = await this.cardActionGate(config, saved, operatorOpenId, mapping.sessionId, {
        scope: '这个会话按发起人隔离，只有发起人本人可以转到新会话，未执行', access: '当前账号没有在这个话题发起任务的权限，未执行'
      }, action === 'run_in_new_session' && !alreadyCancelled);
      if ('warning' in gate) return { type: 'warning', content: gate.warning };
      const { effective } = gate;
      await this.parts.core.requireExecution('listener', 'task.create');
      await this.parts.core.requireExecution('session', 'task.create');
      // 执行身份照重试，换成点击人。
      if (!this.parts.core.foreignActionConfirmed(operatorOpenId, saved.sender_open_id, `${taskId}|${turn}|${action}`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
      const next: LarkRelaunchClaim = { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'claimed', action, appId, taskId,
        turn, chatId: saved.chat_id, cardMessageId: context.messageId, taskName: saved.task_name,
        sessionId: mapping.sessionId, runtimeTaskId: oldTask.id, operatorOpenId };
      if (!await this.decisions.compareAndSet(claimKey, raw, JSON.stringify(next))) return { type: 'warning', content: '正在转到新会话，请勿重复点击' };
      this.performRelaunch(config, effective, claimKey, next, saved, inbox.event, alreadyCancelled);
      return { type: 'success', content: '正在转到新会话，话题里会出现新的任务卡' };
    } catch (error) {
      this.state.log.warn({ error, taskId, action }, '受理转到新会话失败');
      return { type: 'warning', content: error instanceof LarkServiceError ? error.message : '暂时无法转到新会话，请稍后重试' };
    }
  }

  /**
   * 转交的后台部分。顺序就是安全性：先建新会话，再取消旧排队任务，最后把原请求交给入站记录。
   * 新会话建不出来时旧任务一个字没动；入站记录接手之后，中途重启也由它按同一个派发幂等键续做。
   */
  private performRelaunch(config: StoredLarkConfig, effective: StoredLarkConfig, claimKey: TurnDecisionKey, claim: LarkRelaunchClaim,
    saved: PersistedLarkCardTask, event: LarkMessageEvent, alreadyCancelled: boolean) {
    const store = this.state.workflowOptions.store;
    const scopeId = saved.scope_id!;
    const chatType = saved.chat_type ?? 'group';
    const groupKey = larkGroupKey(event, scopeId, claim.appId);
    const group = this.state.groupFor(groupKey);
    group.tail = group.tail.then(async () => {
      const retired = (group.retiredSessionIds ??= new Set());
      const previous = this.state.tasks.get(claim.taskId);
      // 在原会话重投：旧一轮已记为结果未知，原会话照常用，不作废任何会话。
      const resumed = claim.redispatch?.resumed === true;
      let retiring: string[] = [];
      const blocked = new Set(resumed ? [] : [claim.sessionId]);
      let session: Session | undefined;
      let created: Session | undefined;
      let inbox: LarkInboxRecord | undefined;
      let materialPrompt: string | undefined;
      let silenced = false;
      let cancelled = alreadyCancelled;
      try {
        // 对账按一轮开始时的快照工作：旧任务取消之后，它会把「已取消」补发成结果卡。
        // 先打标记、再等在途的那一轮对账结束，之后开始的对账都会跳过这一轮。
        // 重投由重投记录挡住对账，不打转交标记：半路重启时对账还要读得到这一轮，才能接着做完。
        if (!claim.redispatch) await this.setRelaunchPending(claim, true);
        await this.state.reconcileRun?.catch(() => undefined);
        // 只作废卡住的会话，且不停止它们：被阻塞的旧会话本来也停不下来。本话题里正常的会话
        // （例如上一次转交建出来的）照常复用，这条请求排在它已有的任务后面。
        const persisted = resumed ? [] : await listPersistedLarkSessions(this.state.runtime, effective, saved.chat_id, chatType, scopeId, this.state.cardMappings);
        for (const item of persisted) {
          if (!['failed', 'stopped'].includes(item.state) && !retired.has(item.id) && await this.relaunchBlockedSession(claim.appId, item.id)) blocked.add(item.id);
        }
        retiring = [...blocked].filter(id => !retired.has(id));
        for (const id of retiring) retired.add(id);
        if (group.sessionId && retired.has(group.sessionId)) { group.sessionId = undefined; group.sessionConfigKey = undefined; }
        const bound = group.sessionId;
        session = resumed ? await this.state.runtime.getSession(claim.sessionId) : await this.parts.routing.sessionFor(group, effective, saved.chat_id, chatType, scopeId);
        if (!session) throw new Error('原会话已不存在。');
        await this.state.runtime.trackMatterSession?.(session.id, { sourceSessionId: claim.sessionId, relation: 'retry', title: saved.prompt });
        if (!resumed && session.id !== bound && !persisted.some(item => item.id === session!.id)) created = session;
        const raw = await store.get(`lark.inbox.${claim.appId}.${claim.taskId}`);
        inbox = raw ? await this.parts.core.inbox.adoptAccepted(JSON.parse(raw) as LarkInboxRecord) : undefined;
        if (!inbox) throw new Error('原请求记录已被其他流程接手。');
        // 旧轮次的订阅与心跳就此作废：取消事件回来时，不能再给旧卡补一张「已取消」。
        if (previous) { previous.turn += 1; silenced = true; }
        if (claim.action === 'run_in_new_session' && !cancelled) {
          await this.state.runtime.cancelQueued!(claim.sessionId, claim.runtimeTaskId, claim.operatorOpenId);
          cancelled = true;
        }
        // 以点击人身份重新发起，与 /new -- <原文> 一致：不沿用原会话的首轮参数，上下文按新会话重新读取。
        // 自动重投没有点击人，沿用原请求的身份；在原会话重投时原样交回上一轮给 Agent 的材料。
        const relaunchEvent = claim.redispatch?.auto ? inbox.event : { ...inbox.event, senderOpenId: claim.operatorOpenId, senderType: 'user', senderAppId: undefined };
        materialPrompt = resumed ? saved.retry_material_prompt : undefined;
        await this.parts.core.inbox.update(inbox, { event: relaunchEvent, state: 'received', turn: claim.turn + 1, sessionId: session.id,
          cardId: undefined, taskId: undefined, materials: undefined, lineage: { sessionId: claim.sessionId, relation: 'retry' },
          redispatch: claim.redispatch && { count: claim.redispatch.count, resumed, auto: claim.redispatch.auto, ...claim.redispatch.code ? { code: claim.redispatch.code } : {} },
          request: { prompt: saved.prompt, scopeId, resources: inbox.request?.resources ?? [], ...(materialPrompt ? { materialPrompt } : {}) } });
      } catch (error) {
        this.state.log.warn({ error, taskId: claim.taskId }, '转到新会话失败，已回滚');
        if (!cancelled) {
          // 旧任务没动：收走这次新建的会话（复用的已有会话照常留着），话题照旧回到原来的会话，旧轮次恢复接收事件。
          const unused = created;
          if (unused) {
            retired.add(unused.id);
            if (group.sessionId === unused.id) { group.sessionId = undefined; group.sessionConfigKey = undefined; }
            void Promise.resolve(this.state.runtime.stop?.(unused.id, { kind: 'channel', id: claim.operatorOpenId, appId: claim.appId }))
              .catch(stopError => this.state.log.warn({ error: stopError, sessionId: unused.id }, '停止未用上的新会话失败'));
          }
          for (const id of retiring) retired.delete(id);
          if (silenced) previous!.turn -= 1;
        }
        // 原排队请求已取消时留着转交标记：对账不会把旧卡改成「已取消」，旧卡上的按钮再点一次就接着做完。
        if (!cancelled) await this.setRelaunchPending(claim, false).catch(() => undefined);
        await this.decisions.compareAndSet(claimKey, JSON.stringify(claim), JSON.stringify({ ...claim, phase: 'failed' })).catch(() => undefined);
        const reason = error instanceof Error ? error.message : String(error);
        await sendTaskCard(this.state.service, event, {
          state: 'failed', readOnly: true, retryable: false, taskId: claim.taskId, taskName: claim.redispatch ? '重投没有成功' : '未能在新会话中执行',
          markdown: claim.redispatch
            ? `**服务重启后重投没有成功。**\n\n${reason}\n\n这一轮的执行结果仍未知，可以发送 \`/status\` 查看任务，或重新发送这条请求。`
            : `${cancelled ? '**原排队请求已取消，但新会话没有开始执行。**' : '**未能在新会话中执行，原任务没有改动。**'}\n\n${reason}\n\n`
            + `可以稍后在原任务卡上再点一次「${larkRelaunchLabels[claim.action]}」，或发送 \`/status\` 查看任务。`,
          idempotencyKey: `relaunch_failed_${claim.id}`.slice(0, 50),
          ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
        }, this.state.log).catch(sendError => this.state.log.warn({ error: sendError, taskId: claim.taskId }, '发送转到新会话失败回执失败'));
        return;
      }
      // 旧会话保留给管理员核对：之后 /new 不去停它，再次转交也不选回它。
      for (const id of blocked) {
        await store.set(relaunchRetainedKey(claim.appId, id), JSON.stringify({ task_id: claim.taskId, new_session_id: session.id }))
          .catch(error => this.state.log.warn({ error, sessionId: id }, '旧会话的保留标记未能落库'));
      }
      const moved: LarkRelaunchClaim = { ...claim, phase: 'moved', newSessionId: session.id };
      if (!await this.decisions.compareAndSet(claimKey, JSON.stringify(claim), JSON.stringify(moved))) {
        this.state.log.warn({ taskId: claim.taskId }, '转到新会话的认领记录未能更新，入站记录已接手执行');
      }
      await clearTaskReportSafely(store, claim.runtimeTaskId);
      await this.markRelaunchedCard(config, moved).catch(error => this.state.log.warn({ error, taskId: claim.taskId }, '旧任务卡未能更新为已转到新会话，下次点击时收尾'));
      const task: LarkTask = { id: claim.taskId, group, event: inbox.event, prompt: saved.prompt, resources: inbox.request?.resources ?? [], inbox,
        config: effective, state: 'queued', events: [], turn: claim.turn, scopeId, epoch: group.epoch ?? 0, recovered: true,
        ...(inbox.redispatch ? { redispatch: inbox.redispatch } : {}), ...(materialPrompt ? { retryMaterialPrompt: materialPrompt } : {}) };
      this.state.tasks.delete(task.id);
      this.state.tasks.set(task.id, task);
      await this.parts.runner.runTurn(task);
    }).catch(error => this.state.log.error({ error, taskId: claim.taskId }, '在新会话中执行原请求失败'));
  }

  /** 在这一轮的卡片映射上打上/撤掉「正在转到新会话」。只动同一轮：新一轮落库会整行替换，标记随之消失。 */
  private async setRelaunchPending(claim: LarkRelaunchClaim, pending: boolean) {
    const channel = larkCardChannel(claim.appId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.state.cardMappings.get(channel, claim.taskId);
      const saved = parseOptionalCardTask(current?.extra);
      if (!current || !saved || (saved.turn ?? 0) !== claim.turn || Boolean(saved.relaunch_pending) === pending) return;
      const next: PersistedLarkCardTask = { ...saved };
      if (pending) next.relaunch_pending = true;
      else delete next.relaunch_pending;
      if (await this.state.cardMappings.compareAndSetExtra(current.id, current.extra, JSON.stringify(next))) return;
    }
    throw new Error('卡片映射并发写冲突，未能标记转到新会话。');
  }

  /**
   * 旧卡收尾：写明已转到新会话并去掉按钮。页脚详情仍指向原会话，那里留着给管理员核对的原任务。
   * 重启切断那一轮的重投与放弃也在这里收尾；静默进展下没有过程卡，无卡可改。
   */
  private async markRelaunchedCard(config: StoredLarkConfig, claim: LarkRelaunchClaim) {
    if (!claim.cardMessageId) return;
    const rerun = claim.action === 'rerun_in_new_session';
    const label = claim.phase === 'abandoned' ? '已放弃' : claim.redispatch ? '结果未知' : '已转到新会话队列';
    const detail = rerun
      ? '原任务的执行结果仍未确认；原请求已转到本话题的新会话队列'
      : '这条请求没有在原会话执行：排队任务已取消，原文已在本话题的新会话中提交';
    const webBaseUrl = config.webBaseUrl?.trim().replace(/\/$/, '');
    await this.state.service.update({
      cardKind: 'process', messageId: claim.cardMessageId, taskId: claim.taskId, taskName: claim.taskName, turn: claim.turn,
      sessionId: claim.sessionId, state: rerun ? 'reconcile_required' : 'cancelled', statusLabel: label, readOnly: true,
      // 页脚「查看详情」与 capabilitiesForTask 一致：要求登录时是登录回调，否则是直链；两者都指向原会话。
      capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false,
        ...(webBaseUrl ? { webUrl: `${webBaseUrl}/sessions/${encodeURIComponent(claim.sessionId)}` } : {}),
        ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}) },
      agentName: await this.parts.core.resolveSessionAgentName(config, claim.sessionId), permissionMode: larkPermissionMode(config),
      ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
      markdown: claim.phase === 'abandoned' ? `**${label}**\n\n这一轮不再执行，执行结果仍未知。\n\n${larkRecoveryRetainedNote(config.webBaseUrl)}`
        : claim.redispatch ? larkRedispatchedCardMarkdown(claim.redispatch, larkRecoveryRetainedNote(config.webBaseUrl))
        : `**${label}**\n\n${detail}，进度见新的任务卡；同一工作目录有未确认结束的执行时，须先在原任务详情核对，换新会话不会绕过等待。之后本话题的消息也进入新会话。\n\n${larkRecoveryRetainedNote(config.webBaseUrl)}`
    });
  }

  /**
   * 结果未知的一轮：对账遇到「需要核对」的一轮先问这里。
   *
   * 服务重启切断的（原因码为重启类）：
   * - 原执行进程没确认停止（会话有资源阻塞或停止阻塞）时它可能还在跑：不重投，照旧留给人核对。
   * - 这一轮已记录的操作里有可能对外生效的（replay_unsafe）、最后一次活动距今超过 larkRedispatchMaxAgeMs（或取不到时间），
   *   或已自动重投满 larkRedispatchLimit 次：停下，卡上给「在原对话继续」「重新执行」「放弃」。
   * - 其余自动从入站记录重投：原会话还在就把旧一轮记为结果未知、在原会话续做；原会话已结束则走转交流程开新会话。
   *
   * 其他原因（没确认收到消息、无进展超时没确认停下、没登录等，A2）：
   * - 这一轮还有资源阻塞：照旧留给人核对。
   * - Agent 已停下（runtime 确认空闲）且没有可能对外生效的操作：自动结束这一轮（settleQuietTurn），会话照常接下一条消息。
   *   旧的一轮（larkRecoveryNoticeExpired）结束时不发结果卡，只把原来的卡原地改成终态。
   * - 否则停下，卡上给三个按钮；Agent 当时没确认停下的，之后每次对账再看一眼，停下了就自动结束。
   *
   * 重投记录按 App + 原消息 + 轮次落库（redispatchKey），并发的对账、重启后的对账与按钮点击读到的都是这一条。
   */
  private async redispatchInterruptedTurn(config: StoredLarkConfig, mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord): Promise<LarkInterruptedTurn | undefined> {
    if (await this.parts.core.isDeferredTask(mapping.sessionId, runtimeTask.id)) return { kind: 'handled' };
    const store = this.state.workflowOptions.store;
    if (!store.compareAndSet || !this.state.runtime.inspectExecutionRecovery || !this.state.runtime.confirmExecutionRecovery || !this.state.runtime.getEvents) return undefined;
    const turn = saved.turn ?? 0;
    const key = turnDecisionKey('redispatch', config.appId, mapping.externalId, turn);
    const raw = await this.decisions.get(key);
    const record = raw ? JSON.parse(raw) as LarkRelaunchClaim : undefined;
    if (record?.phase === 'held') {
      const cause = record.redispatch!;
      if (cause.running && !cause.unsafeReason && this.agentQuiet(mapping.sessionId)
        && await this.settleQuietTurn(config.appId, mapping, runtimeTask.id, turn, cause, await this.staleTurn(mapping.sessionId, runtimeTask))) {
        // 卡上的「重新执行」「放弃」随之失效。
        await this.decisions.compareAndSet(key, raw, JSON.stringify({ ...record, phase: 'moved' }));
        return { kind: 'handled' };
      }
      return { kind: 'hold', ...cause };
    }
    if (record?.phase === 'failed') return undefined;
    if (record?.phase === 'claimed' && record.boot !== this.state.relaunchBoot) {
      // 上一个进程半路退出：入站记录还停在这一轮就由本进程接着做完；已经交出去的，由它的重放接着执行。
      const inbox = await this.redispatchInbox(config.appId, mapping, saved);
      const next: LarkRelaunchClaim = inbox ? { ...record, boot: this.state.relaunchBoot } : { ...record, phase: 'moved' };
      if (await this.decisions.compareAndSet(key, raw, JSON.stringify(next)) && inbox) await this.continueRedispatch(config, key, next, saved, inbox);
      return { kind: 'handled' };
    }
    if (record) return { kind: 'handled' };
    const inbox = await this.redispatchInbox(config.appId, mapping, saved);
    const inspection = await this.state.runtime.inspectExecutionRecovery(mapping.sessionId, larkRecoveryOwner);
    const attempt = inspection.tasks.find(item => item.taskId === runtimeTask.id)?.attempt;
    if (attempt?.state !== 'reconcile_required' || inspection.stopBlock) return undefined;
    const code = attempt.reconcileReason?.code;
    const restart = isRestartInterruption(code);
    if (restart && (!inbox || inspection.blockers.length)) return undefined;
    // 运行中的执行进程本身不算阻塞（getTaskRecovery 已排除可复用的）；前面另有结果未知的一轮也不算，它自己会被这里处理。
    if (!restart && (await this.state.runtime.getTaskRecovery?.(mapping.sessionId, runtimeTask.id))?.blockers.some(block => block.code !== 'PREVIOUS_RESULT_UNKNOWN') !== false) return undefined;
    const count = inbox?.redispatch?.count ?? 0;
    const { own, unsafeReason } = await this.replaySafety(mapping.sessionId, runtimeTask.id, attempt.attemptId, restart);
    const agent = await this.parts.core.resolveSessionAgentName(config, mapping.sessionId);
    const lastActivity = larkLastActivityFrom(own.activityTimestamps, attempt.createdAt);
    if (!restart) {
      const quiet = this.agentQuiet(mapping.sessionId);
      const cause: LarkHeldCause = { count, ...(unsafeReason ? { unsafeReason } : {}), ...(code ? { code } : {}), agent, ...(quiet ? {} : { running: true }) };
      if (quiet && !unsafeReason && await this.settleQuietTurn(config.appId, mapping, runtimeTask.id, turn, cause, larkRecoveryNoticeExpired(lastActivity))) return { kind: 'handled' };
      if (!inbox) return undefined;
      const held: LarkRelaunchClaim = { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'held', action: 'rerun_in_new_session', appId: config.appId,
        taskId: mapping.externalId, turn, chatId: saved.chat_id, cardMessageId: saved.card_message_id ?? '', taskName: saved.task_name,
        sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, operatorOpenId: saved.sender_open_id ?? '',
        redispatch: { ...cause, resumed: false, auto: true } };
      if (await this.decisions.compareAndSet(key, undefined, JSON.stringify(held))) await this.publishRedispatchNote(mapping.sessionId, larkHeldWebNote(cause));
      return { kind: 'hold', ...cause };
    }
    if (!inbox) return undefined;
    const stale = lastActivity === undefined ? 'unknown' : Date.now() - lastActivity > larkRedispatchMaxAgeMs ? 'old' : undefined;
    const cause: LarkHeldCause = { count, ...(unsafeReason ? { unsafeReason } : {}), ...(stale ? { stale } : {}), ...(code ? { code } : {}), agent };
    const base: LarkRelaunchClaim = { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'held', action: 'rerun_in_new_session', appId: config.appId,
      taskId: mapping.externalId, turn, chatId: saved.chat_id, cardMessageId: saved.card_message_id ?? '', taskName: saved.task_name,
      sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, operatorOpenId: saved.sender_open_id ?? '',
      redispatch: { ...cause, resumed: false, auto: true } };
    if (unsafeReason || stale || count >= larkRedispatchLimit) {
      if (await this.decisions.compareAndSet(key, undefined, JSON.stringify(base))) await this.publishRedispatchNote(mapping.sessionId, larkHeldWebNote(cause));
      return { kind: 'hold', ...cause };
    }
    await this.startRedispatch(config, key, undefined, base, saved, inbox, { count: count + 1, auto: true });
    return { kind: 'handled' };
  }

  /** 重投的原请求：映射要有原任务、原文和有人能续聊的 scope，入站记录要已受理、与映射同会话同群同轮次。 */
  private async redispatchInbox(appId: string, mapping: ChannelMapping, saved: PersistedLarkCardTask) {
    if (saved.app_id !== appId || !saved.runtime_task_id || !saved.prompt?.trim() || !saved.scope_id || saved.scope_id.startsWith('message:')) return undefined;
    const raw = await this.state.workflowOptions.store.get(`lark.inbox.${appId}.${mapping.externalId}`);
    const inbox = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
    return inbox?.state === 'accepted' && inbox.sessionId === mapping.sessionId && inbox.event.chatId === saved.chat_id
      && (inbox.turn ?? 0) === (saved.turn ?? 0) ? inbox : undefined;
  }

  /**
   * 认领这一轮的重投并开始。原会话没归档、没停止就在原会话续做，Agent 接着原来的上下文；否则开新会话。
   * previousRaw 是认领前的记录（自动重投时没有，点「重新执行」时是停下的那条）；被别人抢先认领时 claimed 为 false，
   * 旧一轮没能核对、退回停下等人选时带上那个错误（error）。
   */
  private async startRedispatch(config: StoredLarkConfig, key: TurnDecisionKey, previousRaw: string | undefined, base: LarkRelaunchClaim,
    saved: PersistedLarkCardTask, inbox: LarkInboxRecord, next: { count: number; auto: boolean; operatorOpenId?: string }) {
    if (await this.parts.core.isDeferredTask(base.sessionId, base.runtimeTaskId)) return { claimed: false };
    const session = await this.state.runtime.getSession(base.sessionId);
    const resumed = Boolean(session && !session.archivedAt && session.state !== 'stopped');
    const claim: LarkRelaunchClaim = { ...base, id: randomUUID(), boot: this.state.relaunchBoot, phase: 'claimed',
      ...(next.operatorOpenId ? { operatorOpenId: next.operatorOpenId } : {}),
      // 认领记录带上停下时的事实（Agent 没确认停下、可能对外生效的原因等）：结算失败交还时原样带回，
      // 认领后服务退出、由重启后的对账接手时也一样；提醒卡的推荐和停下后自动结束都靠它们。
      redispatch: { ...base.redispatch, count: next.count, resumed, auto: next.auto } };
    if (!await this.decisions.compareAndSet(key, previousRaw, JSON.stringify(claim))) return { claimed: false };
    // 先写说明再动账本：旧一轮记为结果未知之后，排在后面的任务会马上开跑，那时写的说明会记进它的输出。
    await this.publishRedispatchNote(base.sessionId, larkRedispatchWebNote(claim.redispatch!));
    const error = await this.continueRedispatch(config, key, claim, saved, inbox);
    return { claimed: true, ...(error ? { error } : {}) };
  }

  /** 先持久核对旧一轮；核对失败保留可操作的原任务，不能改开新会话绕过，返回核对失败的错误。 */
  private async continueRedispatch(config: StoredLarkConfig, key: TurnDecisionKey, claim: LarkRelaunchClaim, saved: PersistedLarkCardTask, inbox: LarkInboxRecord): Promise<unknown> {
    let current = claim;
    if (claim.redispatch!.resumed) {
      try { await this.settleInterruptedAttempt(claim.sessionId, claim.runtimeTaskId, `lark_redispatch:${claim.taskId}:${claim.turn}`, 'lark_restart_redispatch'); }
      catch (error) {
        this.state.log.warn({ error, taskId: claim.taskId }, '旧一轮未能核对，保留原任务等待人工恢复');
        current = { ...claim, phase: 'held', redispatch: { ...claim.redispatch!, count: Math.max(0, claim.redispatch!.count - 1) } };
        if (await this.decisions.compareAndSet(key, JSON.stringify(claim), JSON.stringify(current))) {
          await this.publishRedispatchNote(claim.sessionId, '**Dutydeck 恢复待核对**：旧任务尚未完成核对，没有重新执行。需要在飞书原话题里处理：有「结果未知」提醒卡时用它，没有时在原任务卡上选择「在原对话继续」「重新执行」或「放弃」；资源未确认安全时须先由管理员核对。');
        }
        return error ?? new Error('旧一轮未能核对');
      }
    }
    const chatType = saved.chat_type ?? 'group';
    const effective = chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, saved.chat_id) : config;
    this.performRelaunch(config, effective, key, current, saved, inbox.event, false);
    return undefined;
  }

  /**
   * 把旧一轮记为结果未知（不是失败），原会话的队列随之放行。同一 decisionId 重复记只回放。
   * Agent 停下后自动结束的一轮记为中断或失败（outcome）。
   */
  async settleInterruptedAttempt(sessionId: string, taskId: string, decisionId: string, evidence: string, outcome: 'unknown' | 'interrupted' | 'failed' = 'unknown') {
    const inspection = await this.state.runtime.inspectExecutionRecovery!(sessionId, larkRecoveryOwner);
    const attempt = inspection.tasks.find(item => item.taskId === taskId)?.attempt;
    if (!attempt) throw new Error('原任务记录不存在。');
    if (attempt.state === 'settled') return;
    try {
      await this.state.runtime.confirmExecutionRecovery!(sessionId, { runId: inspection.runId, taskId, attemptId: attempt.attemptId, expectedRevision: attempt.revision,
        decisionId, action: 'confirm_result', outcome, evidenceRefs: [evidence], resourceChecks: inspection.resourceChecks }, larkRecoveryOwner);
    } catch (error) {
      // 会话的驱动还连着（没重启过）：账本把它算作没停下的进程。驱动确认空闲时改由运行时按空闲收口，否则照旧报错。
      const settleIdle = this.state.runtime.settleIdleAttempt;
      if (!settleIdle || (error as { code?: unknown }).code !== 'SESSION_RESOURCE_BLOCKED') throw error;
      await settleIdle.call(this.state.runtime, sessionId, { taskId, decisionId, outcome, evidenceRefs: [evidence] }, larkRecoveryOwner);
    }
  }

  /**
   * 这一轮的活动，以及重放它安不安全：已记录的操作里有可能对外生效的（larkReplayUnsafeReason）时 unsafeReason 是写进说明的原因；
   * evidenceGap 为真时另要求工具记录可核对（larkReplayEvidenceGap，自动重投只对重启切断的要求）。读不到记录按可能有外部副作用处理。
   */
  private async replaySafety(sessionId: string, taskId: string, attemptId: string, evidenceGap: boolean): Promise<{ own: AttemptActivity; unsafeReason?: string }> {
    let own: AttemptActivity = { eventCount: 0, activityTimestamps: [] };
    try {
      own = await this.attemptActivity(sessionId, attemptId);
      // 没有按执行记账的旧事件退回按任务切片：切不出来时整段都算进来，只会更保守。
      const toolEvents = own.eventCount ? await this.attemptToolEvents(sessionId, attemptId)
        : larkToolEvents((await this.runtimeTaskEvents(sessionId, taskId)).filter(event => !event.taskId || event.taskId === taskId));
      const unsafeReason = larkReplayUnsafeReason(toolEvents) ?? (evidenceGap ? larkReplayEvidenceGap(await this.toolEventSource(sessionId), toolEvents) : undefined);
      return { own, ...(unsafeReason ? { unsafeReason } : {}) };
    } catch (error) {
      this.state.log.warn({ error, sessionId, taskId }, '读取这一轮的执行记录失败，按可能有外部副作用处理');
      return { own, unsafeReason: '的执行记录读取失败' };
    }
  }

  /** 某次执行的事件数与活动时间：按 attempt 索引只读两列；runtime 没提供时读整段会话再按同样规则过滤。 */
  private async attemptActivity(sessionId: string, attemptId: string): Promise<AttemptActivity> {
    if (this.state.runtime.getAttemptActivity) return this.state.runtime.getAttemptActivity(sessionId, attemptId);
    return larkAttemptActivity((await this.state.runtime.getEvents?.(sessionId) ?? []).filter(event => event.attemptId === attemptId));
  }

  /** 某次执行的工具调用与结果事件（larkReplayUnsafeReason 只看这两类）。 */
  private async attemptToolEvents(sessionId: string, attemptId: string): Promise<AgentEvent[]> {
    if (this.state.runtime.getAttemptToolEvents) return this.state.runtime.getAttemptToolEvents(sessionId, attemptId);
    return larkToolEvents((await this.state.runtime.getEvents?.(sessionId) ?? []).filter(event => event.attemptId === attemptId));
  }

  /** 会话的协议，以及终端模式的适配器有没有转写（larkReplayEvidenceGap）。会话不存在时返回 undefined。 */
  private async toolEventSource(sessionId: string) {
    const session = await this.state.runtime.getSession(sessionId);
    if (!session) return undefined;
    const agent = session.protocol === 'pty-cli' ? (await this.state.runtime.listAgents?.())?.find(item => item.id === session.agentId) : undefined;
    return { protocol: session.protocol, transcript: Boolean(agent && TRANSCRIPT_ADAPTER_IDS.includes(agent.adapterId ?? agent.id)) };
  }

  /** 某一轮 runtime 任务的事件切片：从最近的窗口往前扩到这一轮开头，不读整段会话历史。 */
  private async runtimeTaskEvents(sessionId: string, taskId: string): Promise<AgentEvent[]> {
    if (!this.state.runtime.getRecentEvents && !this.state.runtime.getEvents) return [];
    return loadLarkTaskEvents(this.state.runtime, sessionId, taskId, 500);
  }

  private agentQuiet(sessionId: string) { return this.state.runtime.inspectAgentQuiescence?.(sessionId) === 'idle'; }

  /**
   * 旧的一轮（larkRecoveryNoticeExpired）。最后一次活动与重投同一个取法：这一轮执行记录的事件，没有就用开始时间；
   * 还没开始执行的（排队）用进队时间。读不到按旧的一轮处理。
   */
  private async staleTurn(sessionId: string, task: TaskRecord) {
    try {
      const attempt = (await this.state.runtime.inspectExecutionRecovery?.(sessionId, larkRecoveryOwner))?.tasks.find(item => item.taskId === task.id)?.attempt;
      const timestamps = attempt ? (await this.attemptActivity(sessionId, attempt.attemptId)).activityTimestamps : [];
      return larkRecoveryNoticeExpired(larkLastActivityFrom(timestamps, attempt?.createdAt ?? task.createdAt));
    } catch { return true; }
  }

  /**
   * Agent 已停下、这一轮也没有可能对外生效的操作（A2）：按中断结束，无进展超时与没登录按失败；会话照常接下一条消息。
   * 先记下原因，结果卡据此补说明。记不上（执行资源未确认停止）时返回 false，照旧停下等人选。
   * 旧的一轮（stale）另记一笔，对账据此不发结果卡；会话里还排着旧消息时不结束、返回 false，否则它们会马上开始执行。
   */
  private async settleQuietTurn(appId: string, mapping: ChannelMapping, runtimeTaskId: string, turn: number, cause: LarkHeldCause, stale: boolean) {
    if (stale && (await this.state.runtime.getTasks?.(mapping.sessionId) ?? []).some(task => task.status === 'queued' && larkRecoveryNoticeExpired(Date.parse(task.createdAt)))) return false;
    const key = turnDecisionKey('settled', appId, mapping.externalId, turn, runtimeTaskId);
    const value = JSON.stringify({ code: cause.code, agent: cause.agent, ...stale ? { stale: true } : {} });
    if (!await this.decisions.compareAndSet(key, await this.decisions.get(key), value)) return false;
    const outcome = cause.code === AGENT_IDLE_TIMEOUT || cause.code === AGENT_LOGIN_REQUIRED ? 'failed' : 'interrupted';
    try {
      await this.settleInterruptedAttempt(mapping.sessionId, runtimeTaskId, `lark_quiet:${mapping.externalId}:${turn}`, 'lark_agent_quiet', outcome);
      return true;
    } catch (error) {
      // 没结束成就撤掉原因，否则这一轮后来由人处理成失败/中断时，结果卡会写成「已自动结束」。配置库不许删这类键，改记为已撤销。
      await this.decisions.compareAndSet(key, value, JSON.stringify({ revoked: true })).catch(revokeError => this.state.log.warn({ error: revokeError, taskId: mapping.externalId }, '撤销自动结束原因失败'));
      this.state.log.warn({ error, taskId: mapping.externalId }, 'Agent 已停下的一轮未能自动结束，留给人选择');
      return false;
    }
  }

  /** 失败或中断的这一轮能不能「在原对话继续」：Agent 停下后自动结束的（settled），或无进展超时停下的。不能时返回 undefined。 */
  async continueCause(appId: string, taskId: string, turn: number, scopeId: string | undefined, state: string, events: AgentEvent[]): Promise<LarkContinueCause | undefined> {
    if (!scopeId || scopeId.startsWith('message:') || !['failed', 'interrupted'].includes(state)) return undefined;
    const raw = await this.decisions.get(turnDecisionKey('settled', appId, taskId, turn));
    const settled = raw ? JSON.parse(raw) as { code?: string; agent?: string; revoked?: boolean } : undefined;
    if (settled && !settled.revoked) return { ...settled, settled: true };
    const minutes = larkIdleTimeoutMinutes(events);
    return minutes === undefined ? undefined : { code: AGENT_IDLE_TIMEOUT, minutes };
  }

  /** 这条消息的话题能不能「在原对话继续」：要有人能续聊的 scope（不是单条消息）和入站记录。 */
  continuableScope(task: LarkTask) { return Boolean(task.scopeId && !task.scopeId.startsWith('message:')); }

  /** 会话里还没核对、挡着后面消息的那几轮（结果未知且没记为结果未知）。 */
  async unresolvedTurns(sessionId: string) {
    const tasks = await this.state.runtime.getTasks?.(sessionId) ?? [];
    const pending = tasks.filter(task => task.status === 'reconcile_required');
    const recoveries = await Promise.all(pending.map(task => this.state.runtime.getTaskRecovery?.(sessionId, task.id).catch(() => undefined)));
    return pending.filter((_task, index) => recoveries[index] && !recoveries[index]!.resolvedUnknown);
  }

  /**
   * 结果未知停下的那一轮按没做完处理（「在原对话继续」或在话题里说「继续」）：记为结果未知，原会话的队列随之放行；
   * 重投记录记为已转走，对账不再停在这一轮；旧卡改成「已在原对话继续」并去掉按钮。返回这一轮的原因码。
   */
  async closeUnresolvedTurn(config: StoredLarkConfig, sessionId: string, runtimeTaskId: string): Promise<LarkContinueCause> {
    const inspection = await this.state.runtime.inspectExecutionRecovery!(sessionId, larkRecoveryOwner);
    const code = inspection.tasks.find(item => item.taskId === runtimeTaskId)?.attempt?.reconcileReason?.code;
    const { mapping, saved } = await this.cardTaskFor(config.appId, sessionId, runtimeTaskId);
    // 无进展超时没确认停下的那一轮：接续说明写上几分钟没有输出。
    const minutes = code === AGENT_IDLE_TIMEOUT ? larkIdleTimeoutMinutes(await this.runtimeTaskEvents(sessionId, runtimeTaskId)) : undefined;
    const turn = saved?.turn ?? 0;
    const settle = () => this.settleInterruptedAttempt(sessionId, runtimeTaskId, `lark_continue:${mapping?.externalId ?? runtimeTaskId}:${turn}`, 'lark_continue_in_place');
    if (!mapping || !saved) {
      await settle();
      return { code, ...minutes ? { minutes } : {} };
    }
    const key = turnDecisionKey('redispatch', config.appId, mapping.externalId, turn);
    const raw = await this.decisions.get(key);
    const record: LarkRelaunchClaim = raw ? JSON.parse(raw) : { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'moved', action: 'rerun_in_new_session', appId: config.appId,
      taskId: mapping.externalId, turn, chatId: saved.chat_id, cardMessageId: saved.card_message_id ?? '', taskName: saved.task_name, sessionId, runtimeTaskId,
      operatorOpenId: saved.sender_open_id ?? '' };
    // 先认领：「重新执行」或自动重投已经拿走这一轮时不再结束它、不发「继续」，否则原会话既续做又重放原请求。
    const moved = JSON.stringify({ ...record, phase: 'moved' });
    if (raw && record.phase !== 'held' || !await this.decisions.compareAndSet(key, raw, moved, 'continue_unresolved')) throw new LarkServiceError('LARK_TURN_CLAIMED', '这一轮正在由别的操作处理，请发送 /status 查看最新状态', 409);
    try {
      await settle();
    } catch (error) {
      // 没结束成：交还认领。原来停着等人选的恢复原样；原来没有记录的记为失败，对账不再自动重投，留给人处理。
      await this.decisions.compareAndSet(key, moved, raw ?? JSON.stringify({ ...record, phase: 'failed' })).catch(() => undefined);
      throw error;
    }
    if (saved.card_message_id) {
      await this.state.service.update({
        cardKind: 'process', messageId: saved.card_message_id, taskId: mapping.externalId, taskName: saved.task_name, turn, sessionId,
        state: 'reconcile_required', statusLabel: '结果未知', readOnly: true,
        capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false },
        agentName: await this.parts.core.resolveSessionAgentName(config, sessionId), permissionMode: larkPermissionMode(config),
        ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
        markdown: `**已在原对话继续**\n\n${larkInterruptionSummary(code, record.redispatch?.agent)}已按没做完处理，在原来的会话里让 Agent 接着做，进度见新的任务卡。`
      }).catch(error => this.state.log.warn({ error, taskId: mapping.externalId }, '结果未知的旧卡未能更新为已在原对话继续'));
    }
    return { code, ...minutes ? { minutes } : {}, ...record.redispatch?.agent ? { agent: record.redispatch.agent } : {} };
  }

  /** 某个 runtime 任务当前那一轮的卡片映射（按 runtime_task_id 找）。 */
  async cardTaskFor(appId: string, sessionId: string, runtimeTaskId: string) {
    const mapping = (await this.state.cardMappings.list(larkCardChannel(appId))).find(item => item.sessionId === sessionId && item.extra
      && parseCardTask(item.extra).runtime_task_id === runtimeTaskId);
    return { mapping, saved: parseOptionalCardTask(mapping?.extra) };
  }

  /** 已经失败或中断的这一轮能不能「在原对话继续」，按 runtime 任务找（话题里说「继续」时用）。 */
  async runtimeTaskContinueCause(appId: string, task: TaskRecord) {
    const { mapping, saved } = await this.cardTaskFor(appId, task.sessionId, task.id);
    if (!mapping || !saved) return undefined;
    const events = task.status === 'failed' ? await this.runtimeTaskEvents(task.sessionId, task.id) : [];
    return this.continueCause(appId, mapping.externalId, saved.turn ?? 0, saved.scope_id, task.status, events);
  }

  /**
   * 卡片按钮共用门禁。按发起人隔离的会话只接发起人本人的操作（与续聊同一条规则）；入口检查与「在这个话题里发一条新消息」相同；
   * 托管群另需对当前会话的操作权；senderRights 时还要有操作原发起人任务的权限。通过时返回本群生效的配置，否则返回给点击人的提示。
   */
  private async cardActionGate(config: StoredLarkConfig, saved: PersistedLarkCardTask, operatorOpenId: string, sessionId: string,
    denied: { scope: string; access: string }, senderRights: boolean): Promise<{ effective: StoredLarkConfig } | { warning: string }> {
    if (!larkScopeContinuesFor(saved.scope_id!, operatorOpenId)) return { warning: denied.scope };
    const chatType = saved.chat_type ?? 'group';
    const effective = chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, saved.chat_id) : config;
    if (!await this.parts.core.currentAccess(effective, saved.chat_id, chatType, operatorOpenId, 'task.create', undefined, operatorOpenId)
      || effective.managedGroup && !await this.parts.core.isOperatorAllowed(effective, operatorOpenId, saved.chat_id, sessionId)
      || senderRights && !await this.parts.core.isOperatorAllowed(effective, operatorOpenId, saved.chat_id, sessionId, saved.sender_open_id)) {
      return { warning: denied.access };
    }
    return { effective };
  }

  /**
   * 「在原对话继续」（continue_in_place）：不重放原请求，在原会话里让 Agent 接着做。
   * - 结果未知停下的那一轮：先按没做完处理（closeUnresolvedTurn），再代发一句「继续」交给原会话，Agent 收到的是按原因写的接续说明。
   * - 无进展超时停下、或 Agent 停下后自动结束的那一轮（已是失败或中断）：直接代发「继续」。
   * - 排在结果未知那一轮后面的排队消息：只把挡在前面的那几轮按没做完处理，这条消息随后就在原对话里执行。
   * 回调值只用来定位原消息与轮次；门禁与「重新执行」同一套：发起人隔离、入口权限、托管群操作权、他人任务二次确认。
   */
  async continueInPlaceAction(taskId: string, turn: number | undefined, operatorOpenId?: string, context?: { messageId?: string; chatId?: string }) {
    const store = this.state.workflowOptions.store;
    const appId = this.state.reconcileConfig?.appId;
    const label = larkReplayLabels.continue_in_place;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !appId || !store.compareAndSet || turn === undefined) {
      return { type: 'warning', content: '此卡当前不可操作，请回原话题发送 /status 查看任务' };
    }
    // 要结束的那一轮（这张卡自己的，或挡在排队消息前面的）：结束失败时据此说明有没有提醒卡可用。
    let held: { sessionId: string; runtimeTaskId: string } | undefined;
    try {
      const config = await readLarkConfig(store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
      const saved = parseOptionalCardTask(mapping?.extra);
      if (!mapping || !saved || saved.app_id !== appId || saved.chat_id !== context.chatId || (saved.turn ?? 0) !== turn || !saved.runtime_task_id
        || ![saved.card_message_id, saved.final_message_id].includes(context.messageId) || !saved.scope_id || saved.scope_id.startsWith('message:')) {
        return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      }
      const runtimeTask = (await this.state.runtime.getTasks?.(mapping.sessionId))?.find(item => item.id === saved.runtime_task_id);
      if (!runtimeTask) return { type: 'warning', content: '原任务记录不存在，请重新发送这条请求' };
      const unresolved = await this.unresolvedTurns(mapping.sessionId);
      const own = unresolved.some(task => task.id === runtimeTask.id);
      const queued = runtimeTask.status === 'queued' && unresolved.length > 0;
      if (own || queued) held = { sessionId: mapping.sessionId, runtimeTaskId: own ? runtimeTask.id : unresolved.at(-1)!.id };
      if (!own && !queued && !['failed', 'interrupted'].includes(runtimeTask.status)) {
        return { type: 'warning', content: '这一轮现在不需要继续，请发送 /status 查看最新状态' };
      }
      const gate = await this.cardActionGate(config, saved, operatorOpenId, mapping.sessionId, {
        scope: '这个会话按发起人隔离，只有发起人本人可以操作，未执行', access: '当前账号没有在这个话题发起任务的权限，未执行'
      }, false);
      if ('warning' in gate) return { type: 'warning', content: gate.warning };
      await this.parts.core.requireExecution('listener', 'task.create');
      await this.parts.core.requireExecution('session', 'task.create');
      if (!this.parts.core.foreignActionConfirmed(operatorOpenId, saved.sender_open_id, `${taskId}|${turn}|continue_in_place`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
      const key = turnDecisionKey('continue', appId, taskId, turn, saved.runtime_task_id);
      const raw = await this.decisions.get(key);
      const previous = raw ? JSON.parse(raw) as { phase: 'claimed' | 'done' | 'failed'; boot: string } : undefined;
      if (previous?.phase === 'done' || previous?.phase === 'claimed' && previous.boot === this.state.relaunchBoot) {
        return { type: 'success', content: `已经「${label}」了，进度见话题里的任务卡` };
      }
      const claim = JSON.stringify({ phase: 'claimed', boot: this.state.relaunchBoot, operator: operatorOpenId });
      if (!await this.decisions.compareAndSet(key, raw, claim, own ? 'continue_unresolved' : 'operator_action')) return { type: 'warning', content: '正在处理，请勿重复点击' };
      try {
        if (queued) {
          for (const task of unresolved) await this.closeUnresolvedTurn(config, mapping.sessionId, task.id);
        } else {
          const events = runtimeTask.status === 'failed' ? await this.runtimeTaskEvents(mapping.sessionId, runtimeTask.id) : [];
          const cause = own ? await this.closeUnresolvedTurn(config, mapping.sessionId, runtimeTask.id)
            : await this.continueCause(appId, taskId, turn, saved.scope_id, runtimeTask.status, events) ?? {};
          await this.submitContinuation(config, saved, operatorOpenId, context.messageId, `${taskId}:${turn}`, cause, mapping.sessionId);
        }
      } catch (error) {
        await this.decisions.compareAndSet(key, claim, JSON.stringify({ phase: 'failed', boot: this.state.relaunchBoot })).catch(() => undefined);
        throw error;
      }
      await this.decisions.compareAndSet(key, claim, JSON.stringify({ phase: 'done', boot: this.state.relaunchBoot })).catch(() => undefined);
      return { type: 'success', content: queued ? '上一轮已按没做完处理，这条消息接着在原对话里执行' : '已在原对话继续，新一轮的进度见话题里的任务卡' };
    } catch (error) {
      this.state.log.warn({ error, taskId }, '在原对话继续失败');
      if (error instanceof LarkServiceError) return { type: 'warning', content: error.message };
      const code = (error as { code?: unknown }).code;
      if (!held || typeof code !== 'string' || !larkHeldFailureCodes.has(code)) return { type: 'warning', content: '暂时无法继续，请稍后重试' };
      const noticeSent = Boolean(await this.unknownNoticeId(appId, held.sessionId, held.runtimeTaskId).catch(() => undefined));
      return { type: 'warning', content: larkHeldActionFailure(larkReplayLabels.continue_in_place, error, noticeSent) };
    }
  }

  /**
   * 代发一句「继续」并交给原会话：与结果卡续问同一条路（代发消息、预登记入站记录、handle），
   * 入站记录里预先写好接续说明（materialPrompt），Agent 不会再读话题上下文，也不会收到原请求。
   */
  private async submitContinuation(config: StoredLarkConfig, saved: PersistedLarkCardTask, operator: string, anchorMessageId: string, digest: string, cause: LarkContinueCause, sourceSessionId: string) {
    const prompt = '继续';
    const echo = await this.state.service.replyText({ messageId: anchorMessageId, ...(saved.thread_id ? { replyInThread: true } : {}),
      text: `「${larkReplayLabels.continue_in_place}」${prompt}`, idempotencyKey: `continue_${digest}`.slice(0, 50) });
    const event: LarkMessageEvent = {
      messageId: echo.messageId, chatId: saved.chat_id, chatType: saved.chat_type ?? 'group',
      ...(saved.thread_id ? { threadId: saved.thread_id } : {}), createTime: String(Date.now()),
      messageType: 'text', content: JSON.stringify({ text: `@_user_1 ${prompt}` }), senderOpenId: operator, senderType: 'user',
      mentions: [{ key: '@_user_1', name: config.name?.trim() || 'Dutydeck', ...(this.state.botOpenId ? { openId: this.state.botOpenId } : {}), mentionedType: 'bot' }]
    };
    if (!await this.parts.core.inbox.seed(config.appId, event, { prompt, scopeId: saved.scope_id!, resources: [], materialPrompt: larkContinuePrompt(cause) }, { lineage: { sessionId: sourceSessionId, relation: 'retry' } })) return;
    void this.parts.intake.handle(event, config).catch(error => this.state.log.error({ error, messageId: event.messageId }, '在原对话继续失败'));
  }

  /** 原会话时间线上的说明，Web 上能看到重投次数与原因。写不进去只留日志，不影响重投本身。 */
  private async publishRedispatchNote(sessionId: string, text: string) {
    try { await this.state.runtime.publishSessionEvent?.(sessionId, 'text', { text: `\n\n${text}`, source: 'lark_redispatch' }); }
    catch (error) { this.state.log.warn({ error, sessionId }, '重启恢复说明未能写进会话时间线'); }
  }

  /**
   * 「重新执行」「放弃」：停在结果未知的那一轮。回调值只用来定位原消息与轮次，任务、会话与原文一律从重投记录、卡片映射与入站记录读。
   * 门禁与「在新会话中重新执行」同一套：发起人隔离、入口权限、托管群操作权、他人任务二次确认；放弃另需操作这条任务的权限（与取消同口径）。
   */
  async interruptedTurnAction(action: 'replay_turn' | 'abandon_turn', taskId: string, turn: number | undefined, operatorOpenId?: string,
    context?: { messageId?: string; chatId?: string }) {
    const store = this.state.workflowOptions.store;
    const appId = this.state.reconcileConfig?.appId;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !appId || !store.compareAndSet || turn === undefined) {
      return { type: 'warning', content: '此卡当前不可操作，请回原话题发送 /status 查看任务' };
    }
    try {
      const config = await readLarkConfig(store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const key = turnDecisionKey('redispatch', appId, taskId, turn);
      const raw = await this.decisions.get(key);
      const record = raw ? JSON.parse(raw) as LarkRelaunchClaim : undefined;
      const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
      const saved = parseOptionalCardTask(mapping?.extra);
      if (!raw || !record?.redispatch || !mapping || !saved || record.chatId !== context.chatId || saved.card_message_id !== context.messageId || (saved.turn ?? 0) !== turn) {
        return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      }
      // 旧版本「放弃」不等账本结算就改了卡面：卡上已放弃、账本还停在结果未知时，再点「放弃」用同一个决定补记一次。
      const unsettledAbandon = record.phase === 'abandoned' && action === 'abandon_turn'
        && (await this.unresolvedTurns(mapping.sessionId)).some(task => task.id === record.runtimeTaskId);
      if (record.phase === 'abandoned' && !unsettledAbandon) return { type: 'success', content: '已放弃这一轮，不再执行' };
      if (record.phase !== 'held' && !unsettledAbandon) return { type: 'warning', content: record.phase === 'claimed' ? '正在重新执行，请勿重复点击' : '这一轮已经处理过，请发送 /status 查看最新状态' };
      const inbox = await this.redispatchInbox(appId, mapping, saved);
      if (!inbox) return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      const gate = await this.cardActionGate(config, saved, operatorOpenId, mapping.sessionId, {
        scope: '这个会话按发起人隔离，只有发起人本人可以操作，未执行', access: '当前账号没有在这个话题操作这条任务的权限，未执行'
      }, action === 'abandon_turn');
      if ('warning' in gate) return { type: 'warning', content: gate.warning };
      if (action === 'replay_turn') {
        if (await this.parts.core.isDeferredTask(mapping.sessionId, record.runtimeTaskId)) return { type: 'warning', content: '确认已登记，请使用原确认卡。' };
        await this.parts.core.requireExecution('listener', 'task.create');
        await this.parts.core.requireExecution('session', 'task.create');
      }
      if (!this.parts.core.foreignActionConfirmed(operatorOpenId, saved.sender_open_id, `${taskId}|${turn}|${action}`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
      const failed = async (label: string, error: unknown) => ({ type: 'warning',
        content: larkHeldActionFailure(label, error, Boolean(await this.unknownNoticeId(appId, mapping.sessionId, record.runtimeTaskId).catch(() => undefined))) });
      if (action === 'replay_turn') {
        const started = await this.startRedispatch(config, key, raw, record, saved, inbox, { count: record.redispatch.count + 1, auto: false, operatorOpenId });
        if (!started.claimed) return { type: 'warning', content: '正在重新执行，请勿重复点击' };
        return started.error ? await failed('重新执行', started.error) : { type: 'success', content: '正在重新执行，话题里会出现新的任务卡' };
      }
      const abandoned: LarkRelaunchClaim = { ...record, phase: 'abandoned', operatorOpenId };
      if (!unsettledAbandon && !await this.decisions.compareAndSet(key, raw, JSON.stringify(abandoned))) return { type: 'warning', content: '这一轮正在处理，请发送 /status 查看最新状态' };
      // 记为结果未知后原会话照常接后面的消息。记不上（Agent 还没确认停下、执行资源未确认停止）时交还认领、卡面不改，与账本一致。
      try { await this.settleInterruptedAttempt(mapping.sessionId, record.runtimeTaskId, `lark_abandon:${taskId}:${turn}`, 'lark_abandon'); }
      catch (error) {
        this.state.log.warn({ error, taskId }, '放弃的一轮未能记为结果未知');
        if (!unsettledAbandon) await this.decisions.compareAndSet(key, JSON.stringify(abandoned), raw).catch(() => undefined);
        return await failed('放弃', error);
      }
      await clearTaskReportSafely(store, record.runtimeTaskId);
      if (!unsettledAbandon) void this.markRelaunchedCard(config, abandoned).catch(error => this.state.log.warn({ error, taskId }, '放弃后的任务卡未能更新'));
      return { type: 'success', content: '已放弃这一轮，不再执行' };
    } catch (error) {
      this.state.log.warn({ error, taskId, action }, '处理重启切断那一轮的操作失败');
      return { type: 'warning', content: error instanceof LarkServiceError ? error.message : '暂时无法处理，请稍后重试' };
    }
  }

  /** 这一轮当前那次执行已发出的结果未知提醒卡（lark.unknown_task.* 记录里的 messageId）；没发出或不在结果未知时 undefined。 */
  private async unknownNoticeId(appId: string, sessionId: string, runtimeTaskId: string) {
    const facts = await this.state.runtime.inspectUnknownTask?.(sessionId, runtimeTaskId);
    if (!facts?.actionable || !facts.target) return undefined;
    const raw = await this.state.workflowOptions.store.get(larkUnknownTaskNoticeRecordKey(larkUnknownTaskNoticeKey(appId, sessionId, runtimeTaskId, facts.target)));
    return raw ? (JSON.parse(raw) as LarkUnknownTaskNotice).messageId : undefined;
  }

  /**
   * 结果未知、没有被自动处理的一轮：在原会话发一张带「重新执行」「标为已完成」「标为失败」的提醒卡，每次执行一张。
   * 旧的一轮（larkRecoveryNoticeExpired）不补发，免得重启时刷出几天前的提醒；那些在 Web 上处理。
   * 返回已发出的提醒卡消息 ID（之前发过的也算），对账据此把过程卡改成只读、指向提醒卡。
   */
  private async notifyUnknownTask(config: StoredLarkConfig, mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord, effective: StoredLarkConfig) {
    const store = this.state.workflowOptions.store;
    if (!store.compareAndSet || !this.state.runtime.inspectUnknownTask) return;
    const facts = await this.state.runtime.inspectUnknownTask(mapping.sessionId, runtimeTask.id);
    if (!facts.actionable || !facts.target) return;
    const raw = await store.get(larkUnknownTaskNoticeRecordKey(larkUnknownTaskNoticeKey(config.appId, mapping.sessionId, runtimeTask.id, facts.target)));
    const sent = raw ? (JSON.parse(raw) as LarkUnknownTaskNotice).messageId : undefined;
    if (await this.staleTurn(mapping.sessionId, runtimeTask)) return sent;
    const unknownMention = larkNotice('unknown_task_notice', effective,
      { chatType: saved.chat_type, senderOpenId: saved.sender_open_id, senderType: saved.sender_type }).mention;
    // 正文第一次落库后冻结，推荐只在这时算一次。推荐「重新执行」要同时满足：这一轮停下等人选（有 held 记录）、记录里没有可能对外生效的操作、
    // Agent 已确认停下，发卡前重读执行记录（不论原因码都要求工具记录可核对）也没有。插话、没有停下记录的一律不推荐。
    let replay: { safe: boolean; unsafeReason?: string; running?: boolean } | undefined;
    if (!raw) {
      const recorded = await this.decisions.get(turnDecisionKey('redispatch', config.appId, mapping.externalId, saved.turn ?? 0));
      const claim = recorded ? JSON.parse(recorded) as LarkRelaunchClaim : undefined;
      const held = claim?.phase === 'held' ? claim.redispatch : undefined;
      const unsafeReason = held?.unsafeReason ?? (facts.kind === 'attempt' && held && !held.running
        ? (await this.replaySafety(mapping.sessionId, runtimeTask.id, facts.target, true)).unsafeReason : undefined);
      replay = { safe: facts.kind === 'attempt' && Boolean(held) && !held?.running && !unsafeReason, ...(unsafeReason ? { unsafeReason } : {}), ...(held?.running ? { running: true } : {}) };
    }
    const messageId = await notifyLarkUnknownTask({ service: this.state.service, store, log: this.state.log, appId: config.appId, sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, facts,
      ...(replay ? { replay } : {}),
      ...(unknownMention ? { mention: unknownMention } : {}),
      messageTaskId: mapping.externalId, turn: saved.turn ?? 0, taskName: saved.task_name, agentName: await this.parts.core.resolveSessionAgentName(config, mapping.sessionId),
      target: persistedReplyTarget(saved),
      ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}) });
    // 提醒卡挂太久没人处理，按加急设置提醒发起人；机器人发起的不加急。
    const manager = this.parts.core.workflows.urgentManager;
    if (messageId && manager && saved.sender_open_id && !isBotSenderType(saved.sender_type)) {
      await urgeLarkUnknownTask({ store, manager, appId: config.appId, sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, target: facts.target!,
        chatId: saved.chat_id, targetUserId: saved.sender_open_id })
        .catch(error => this.state.log.warn({ error, taskId: runtimeTask.id }, '结果未知提醒卡加急失败，不影响主任务'));
    }
    return messageId;
  }

  /** 提醒卡收尾：写明谁在什么时候做了什么，去掉按钮。 */
  private async closeUnknownTaskNotice(config: StoredLarkConfig, messageId: string, input: { taskId: string; taskName: string; turn: number; sessionId: string },
    resolution: NonNullable<UnknownTaskFacts['resolution']>) {
    const next = resolution.action === 'retry' ? '原请求已重新排队执行，进度见原来的任务卡。' : resolution.action === 'other' ? '' : '这一轮不会再重发。';
    await this.state.service.update({
      messageId, taskId: input.taskId, taskName: input.taskName, turn: input.turn, sessionId: input.sessionId,
      state: resolution.action === 'completed' ? 'completed' : resolution.action === 'failed' ? 'failed' : resolution.action === 'retry' ? 'queued' : 'reconcile_required',
      statusLabel: resolution.action === 'other' ? '结果未知' : `已${unknownTaskActionLabels[resolution.action]}`, readOnly: true,
      capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false },
      agentName: await this.parts.core.resolveSessionAgentName(config, input.sessionId), permissionMode: larkPermissionMode(config),
      ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
      markdown: `**${describeUnknownTaskResolution(resolution, true)}**${next ? `\n\n${next}` : ''}`
    });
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
      const card = { taskId, taskName: saved.task_name, turn, sessionId: mapping.sessionId };
      const effective = (saved.chat_type ?? 'group') === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, saved.chat_id) : config;
      if (!await this.parts.core.isInterruptOperatorAllowed(effective, operatorOpenId, saved.chat_id, mapping.sessionId, saved.sender_open_id)) {
        return { type: 'warning', content: this.parts.core.requesterOnlyReason(effective, saved.sender_open_id, '处理这一轮') };
      }
      const facts = await runtime.inspectUnknownTask(mapping.sessionId, saved.runtime_task_id, target);
      if (!facts.actionable) {
        if (facts.resolution) void this.closeUnknownTaskNotice(config, context.messageId, card, facts.resolution).catch(error => this.state.log.warn({ error, taskId }, '结果未知提醒卡未能更新'));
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
        if (error.code === 'UNKNOWN_TASK_ALREADY_RESOLVED') {
          const latest = (await runtime.inspectUnknownTask(mapping.sessionId, saved.runtime_task_id, target).catch(() => undefined))?.resolution;
          if (latest) void this.closeUnknownTaskNotice(config, context.messageId, card, latest).catch(updateError => this.state.log.warn({ error: updateError, taskId }, '结果未知提醒卡未能更新'));
        }
        // resolveUnknownTask 已把常见原因写成中文；其余（如停 Agent 后没能确认退出）不回显运行时的英文原文。
        return { type: 'warning', content: unknownTaskResolvedMessages.has(error.code) ? error.message : larkHeldActionFailure(unknownTaskActionLabels[kind], error, false) };
      }
      // 进程卡上停下等人选的「重新执行」「放弃」「在原对话继续」随之失效（与 closeUnresolvedTurn 同一个记法）。
      const redispatch = turnDecisionKey('redispatch', appId, taskId, turn);
      const held = await this.decisions.get(redispatch);
      if (held && (JSON.parse(held) as LarkRelaunchClaim).phase === 'held') await this.decisions.compareAndSet(redispatch, held, JSON.stringify({ ...JSON.parse(held), phase: 'moved' })).catch(() => undefined);
      const resolution = (await runtime.inspectUnknownTask(mapping.sessionId, saved.runtime_task_id, target)).resolution;
      if (resolution) void this.closeUnknownTaskNotice(config, context.messageId, card, resolution).catch(error => this.state.log.warn({ error, taskId }, '结果未知提醒卡未能更新'));
      this.scheduleReconcile();
      const content = kind === 'retry' ? '已按原请求重新排队执行，进度见原来的任务卡' : `已${unknownTaskActionLabels[kind]}，这一轮不会再重发`;
      return { type: 'success', content: result.stoppedOriginal ? content + '。' + unknownTaskStoppedOriginalNotice : content };
    } catch (error) {
      this.state.log.warn({ error, taskId, action }, '处理结果未知的一轮失败');
      return { type: 'warning', content: error instanceof LarkServiceError ? error.message : '暂时无法处理，请稍后重试' };
    }
  }
}
