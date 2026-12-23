import type { CoordinatorState } from './state.js';
import { larkRecoveryWithheldText } from './task-recovery.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { turnDecisionKey, TurnRecoveryDecisions } from './recovery-decision.js';
import { recordEvent } from './turn-record.js';
import { readTaskAuthorization, recordTaskAuthorization } from '../../tasks/authorization.js';
import { explicitFinalTextReceiptReader } from '../delivery/explicit-final.js';
import { larkQuietSettledNote, larkStaleSettledNote } from './task-recovery.js';
import { timeLoop, type ChannelMapping, type ChannelMappingRepository, type TaskRecord } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import { larkPendingVerificationKey, parseLarkPendingVerifications } from './auto-verification.js';
import { isLarkLauncherVersionChanged, isLarkRetryFutile } from '../cards/alerts.js';
import { performLarkCardReconcile } from '../delivery/reconciler.js';
import { type LarkCardActionState } from '../../bots/card/card-actions.js';
import { planTaskOf } from '../../tasks/plan-mode.js';
import type { LarkTask, PersistedLarkCardTask } from './coordinator.js';
import { parseCardTask, parseOptionalCardTask } from './persisted-card-task.js';
import { larkCardChannel } from './core.js';
import type { ReconcileDependencies } from './recovery.js';
import { conclusionReferenceElements } from '../conclusions/references.js';
import type { LarkTurnRelaunch } from './relaunch.js';
import type { LarkTurnContinuation } from './continuation.js';
import type { LarkUnknownTaskRecovery } from './unknown-task.js';
import type { LarkCoordinatorRecovery } from './recovery.js';
import type { LarkSuggestions } from './suggestions.js';
import type { LarkQuotaResume } from './quota-resume.js';

/**
 * 对账没收敛又没有新事件时的最长间隔。剩下的多是等人处理的卡（结果未知、待确认）和结果重发（自身退避到 5 分钟）；
 * 新事件和状态变化会立刻把间隔拉回基准值，所以 1 分钟只影响「运行时自己变了、却没有事件」的少数情况，最多晚 1 分钟。
 * 比基准 5 秒少约 12 倍唤醒；再长对省电收益很小，晚关的上限却跟着变长。
 */
const larkReconcileMaxIntervalMs = 60_000;

export class LarkCardReconciliation {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: ReconcileDependencies,
    private readonly decisions: TurnRecoveryDecisions,
    private readonly calls:
      & Pick<LarkTurnRelaunch, 'relaunchReady'>
      & Pick<LarkTurnContinuation, 'redispatchInterruptedTurn' | 'staleTurn' | 'continueCause'>
      & Pick<LarkUnknownTaskRecovery, 'notifyUnknownTask' | 'blockingTurn'>
      & Pick<LarkCoordinatorRecovery, 'performReconcile'>
      & { quotaResume(): LarkQuotaResume; suggestions(): LarkSuggestions }
  ) {}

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
      resultImages: this.state.workflowOptions.resultImages,
      deferredTask: (sessionId, taskId) => this.parts.core.isDeferredTask(sessionId, taskId),
      authorizeFinalRelay: (scope, actorId) => this.parts.core.authorizeFinalRelay(scope, actorId),
      relaunchReady: (taskId, status, turn) => this.calls.relaunchReady(config.appId, taskId, status, turn),
      interruptedTurn: (mapping, saved, runtimeTask) => this.calls.redispatchInterruptedTurn(config, mapping, saved, runtimeTask),
      staleTurn: (sessionId, runtimeTask) => this.calls.staleTurn(sessionId, runtimeTask),
      quietTerminalNote: async (mapping, saved) => {
        const raw = await this.decisions.get(turnDecisionKey('settled', config.appId, mapping.externalId, saved.turn ?? 0));
        return raw && (JSON.parse(raw) as { stale?: boolean }).stale ? larkStaleSettledNote : undefined;
      },
      ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}),
      blockingTurn: sessionId => this.calls.blockingTurn(config, sessionId),
      unknownTaskNotice: (mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord, effective: StoredLarkConfig, beforeSend) => this.calls.notifyUnknownTask(config, mapping, saved, runtimeTask, effective, beforeSend),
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
      externalDenied: saved => this.parts.core.externalGroupDenied(saved.app_id, saved.chat_id, saved.chat_type),
      notifyRecoveryWithheld: (saved, sessionId, key, label) => this.parts.core.withholdNotice({ appId: saved.app_id, chatId: saved.chat_id, chatType: saved.chat_type, openId: saved.sender_open_id, senderType: saved.sender_type, sessionId },
        key, larkRecoveryWithheldText(saved.task_name, label)),
      notifyWithheld: (mapping, saved, key) => this.parts.core.notifyResultWithheld(saved, mapping.externalId, mapping.sessionId, key),
      resultElements: (mapping, saved, cardId, created) => this.reconciledResult(mapping, saved, cardId, created),
      terminalDecoration: async (mapping, saved, effective, resultEvents) => {
        const restored = this.parts.cards.restoredCardTask(effective, mapping, saved);
        const verification = await this.parts.cards.verificationView(restored, effective, saved.state as LarkCardActionState);
        const events = saved.state === 'failed' ? resultEvents : [];
        // 旧对话启动器版本变化、找不到原对话等在旧会话重试必败：重启重建的任务没有内存里的 retryable 标记，
        // 按同一错误事件补上，补发的结果卡才不带「重试」。
        if (isLarkRetryFutile(events)) restored.retryable = false;
        const cause = await this.calls.continueCause(config.appId, mapping.externalId, saved.turn ?? 0, saved.scope_id, saved.state, events);
        // 先登记再取按钮：capabilities 读的就是这条登记。
        const quota = saved.state === 'failed' ? await this.calls.quotaResume().resultElements(restored, effective, events) : [];
        return { elements: [...quota, ...cause?.settled ? [{ tag: 'markdown', element_id: 'recovery_note', content: larkQuietSettledNote(cause) }] : [], ...verification.element ? [verification.element] : [], ...await this.parts.core.boundaryElements(mapping.sessionId), ...await conclusionReferenceElements(this.state.workflowOptions.store, this.state.workflowOptions.participation?.conclusions, { appId: config.appId, chatId: saved.chat_id, group: (saved.chat_type ?? 'group') === 'group' }, saved.runtime_task_id)],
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
    unresolved += await this.calls.quotaResume().reconcile(config);
    unresolved += await this.calls.suggestions().reconcile(config);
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
    const run = timeLoop('lark.reconcile', this.state.log, () => this.calls.performReconcile(config), undefined, config.appId).finally(() => {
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
        // 定时器可能只等到了唤醒前就已开始的旧对账，新一轮全量读取仍要执行。
        if (this.reconcileFullScan) this.scheduleReconcile();
        else if (unresolved > 0) this.scheduleReconcile([...this.reconcilePending.values()].some(Boolean) ? 'steady' : 'backoff');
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
    const target = await readLarkRuntimeTask(this.state.runtime, mapping.sessionId, saved.runtime_task_id);
    if (target?.status !== 'queued') return;
    return { ...this.parts.cards.restoredCardTask(config, mapping, saved), state: 'queued',
      requestUpdate: async () => { await this.calls.performReconcile(config); } };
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
}
