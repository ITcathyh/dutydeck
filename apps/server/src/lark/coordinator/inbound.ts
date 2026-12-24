import { answerSideQuestion } from './side-question.js';
import { isSideMessage, sideQuestionText, sideReplyPrefix } from '../inbox/side-question.js';
import type { CoordinatorState } from './state.js';
import type { CoordinatorParts } from './parts.js';
import { externalGroupDeniedReason, externalNoticeKey } from '../../bots/group-facts.js';
import type { ButtonResult, ButtonSource } from '../handlers/button-context.js';
import { riskMessageId, type LarkRiskApprovals } from './risk-approvals.js';
import { annotateDisposition, type Disposition } from '../inbox/disposition.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { runAgentScheduleRequest } from '../agent-tools/schedule-request.js';
import { larkElapsedLabel } from '../cards/status.js';
import { jsonSha256 } from '../../platform/hash.js';
import type { LarkInboxAdoption, LarkInboxRecord } from '../inbox/task-inbox.js';
import { larkConfirmationInputDigest, isLarkFirstCardUndelivered } from '../inbox/task-inbox.js';
import { scenarioPolicyVersion, resolveParticipation, RuntimeError, serialByKey, timeLoop, type PolicyAction } from '@dutydeck/shared';
import { decideWake, isExplicitWake, wakeSignals, type WakeFacts } from './wake-decision.js';
import { directScenarioPrompt } from '../scenarios/direct.js';
import { larkScenarioAdoptionOf } from '../scenarios/legacy.js';
import { isBotSenderType, renderGroupMention } from '../../bots/card-mentions.js';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageResource } from '../inbox/message-content.js';
import { larkFailureText } from '../cards/group-failure.js';
import { isStopRequest } from './queued-turns.js';
import { LarkServiceError } from '../api/client.js';
import { isLarkDeterministicFailure } from '../api/gate.js';
import { busyProgressSummary } from '../cards/tool-presentation.js';
import { eventsForRuntimeTask, loadLarkTaskWindow } from '../cards/task-events.js';
import { type LarkCardElement } from '../cards/renderer-errors.js';
import { parseSlashCommand, resolveLarkCommand } from '../commands/commands.js';
import { resolveLarkPluginQuery } from '../commands/plugin-commands.js';
import { clipCodePoints, escapeLarkPromptEcho } from './queue-summary.js';
import { messageBodyDigest, unwrapEditedTextContent } from '../inbox/edited-message.js';
import { teamMemoryMessage } from '../integration/team-memory.js';
import { inboundMessage } from '../inbox/inbound-message.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { larkNotice } from '../../bots/notify-tier.js';
import { larkTaskAgentAllowlistConfigured, larkTaskAgentGuid } from '../inbox/task-agent.js';
import { isTopicMuted } from '../session/topic-mute.js';
import { larkGroupKey, larkSessionConfigKey, parsePrompt, resolveLarkScopeId } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkGroup, LarkTask } from './coordinator.js';
import { type LarkCommandPrompt, larkHumanTaskAllowed, sendTaskCard } from './core.js';
import { larkCancelledBeforeSubmit, larkRecalledBeforeRun } from './turn-request.js';
import { agentCommandPlan, type LarkAgentCommandRequest, type LarkAgentViewRequest, type LarkAgentSettingsRequest } from '../agent-tools/command.js';
import { LarkInboundStartup, trackLarkRun } from './inbound-startup.js';
import { LarkMessageChanges, larkReactionTaskKind } from './message-changes.js';
import { LarkWorkflowRoutes } from './workflow-route.js';
import { LarkChatCommands, larkControlPhrase } from './chat-commands.js';
import { LarkAgentCommands } from './agent-commands.js';
import { larkVoiceCannotAnswer } from './voice.js';
import { matchesAskChoice } from '../workflow/interactions.js';

/** 命令回执的去向：不传时照常发卡；capture 时只记下、不发卡（dutydeck agent 的查看类），否则发卡的同时记下。 */
export interface LarkCommandReceipts { capture: boolean; deliveryFailed?: boolean; notice?: string; cards: Array<{ title: string; markdown: string; failed: boolean; elements?: LarkCardElement[] }> }
export type LarkBotResponseGate = (refusal?: Omit<Disposition, 'schemaVersion'>) => Promise<boolean>;

/** 首张进度卡没送达时，进程内重试整条入站处理的等待时间。 */
const larkUndeliveredRetryDelaysMs = [30_000, 120_000];

/** 实时路径上清理已忽略入站记录的最小间隔。 */
const LARK_IGNORED_PRUNE_INTERVAL_MS = 3_600_000;

export interface IntakeDependencies {
  cards: Pick<CoordinatorParts['cards'],
    | 'capabilitiesForTask' | 'refreshResultFeedback' | 'refreshResultMemory' | 'refreshResultVerification'
    | 'registerTurnDiffReview' | 'restoredCardTask' | 'saveCardTask' | 'scheduleResultDaily' | 'submitResultFollowUp'
    | 'verificationView'>;
  core: Pick<CoordinatorParts['core'],
    | 'applyReminderSettings' | 'authorizeInteraction' | 'beginAcknowledgementReaction' | 'botTaskAllowed'
    | 'clearAcknowledgementReaction' | 'confirmationInputAllowed' | 'currentAccess' | 'foreignActionConfirmed'
    | 'externalGroupDenied' | 'inbox' | 'isDeferredTask' | 'isGrantOperatorAllowed' | 'isInterruptOperatorAllowed' | 'isOperatorAllowed'
    | 'isRepairOperatorAllowed' | 'isStaticOperatorAllowed' | 'isTaskOperatorAllowed' | 'isTrustedBot'
    | 'larkTaskOrigin' | 'memory' | 'pushTaskError' | 'requesterOnlyReason' | 'requireExecution'
    | 'taskDisplayPrompt' | 'taskTitle' | 'withholdNotice' | 'workflows'>;
  reconcile: Pick<CoordinatorParts['reconcile'],
    | 'cardTaskFor' | 'closeUnresolvedTurn' | 'continueInPlaceAction' | 'decisions' | 'interruptedTurnAction'
    | 'quotaResume' | 'recoverAutoVerifications' | 'relaunchCardAction' | 'restoreQueuedCardAction' | 'restoreVerifyCardAction'
    | 'runtimeTaskContinueCause' | 'scheduleReconcile' | 'suggestions' | 'unknownTaskAction' | 'unresolvedTurns'>;
  routing: Pick<CoordinatorParts['routing'],
    | 'closedScopeSessions' | 'findScopeSession' | 'forkReviewPlan' | 'newSessionHandoff' | 'pinSwitchedSession'
    | 'retireScopeSession' | 'sessionFor' | 'validateNewSession'>;
  runner: Pick<CoordinatorParts['runner'],
    | 'absorbQueuedTask' | 'cancelPreparingTurns' | 'closeWithdrawnTurn' | 'rewriteAbsorbedCard' | 'currentTurnInterruptDenial' | 'pickRetryableRuntimeTask'
    | 'preparingTurn' | 'queuedSteerCapabilities' | 'readAcceptedTurn'
    | 'restoreQuotaHandoff' | 'restoreRetryPrompt' | 'resumeMergedInbox' | 'runTurn' | 'saveTaskDashboardOrigin' | 'steerQueuedTurn' | 'steeringPermissionStatus'>;
}

export class LarkCoordinatorInbound {
  private readonly startup: LarkInboundStartup;
  private readonly workflow: LarkWorkflowRoutes;
  private readonly chatCommands: LarkChatCommands;
  private readonly agentCommands: LarkAgentCommands;
  readonly approvals: LarkRiskApprovals;
  readonly changes: LarkMessageChanges;

  constructor(private readonly state: CoordinatorState, private readonly parts: IntakeDependencies) {
    this.changes = new LarkMessageChanges(state, parts, {
      enqueueInbound: (...args) => this.enqueueInbound(...args),
      takeUndelivered: id => {
        const pending = this.undeliveredPending.get(id);
        if (pending) { pending.cancel(); this.undeliveredRetries.delete(`${id}:${pending.task.turn}`); }
        return Boolean(pending);
      }
    });
    this.startup = new LarkInboundStartup(state, parts, {
      changes: this.changes,
      handle: (...args) => this.handle(...args),
      agentCommandOrigin: (...args) => this.agentCommands.agentCommandOrigin(...args),
      registerAgentCommandConfirm: (...args) => this.agentCommands.registerAgentCommandConfirm(...args),
      registerAgentSettingsConfirm: (...args) => this.agentCommands.registerAgentSettingsConfirm(...args),
      registerReactionTaskConfirm: (...args) => this.registerReactionTaskConfirm(...args),
      pruneIgnoredInbox: (...args) => this.pruneIgnoredInbox(...args),
      workflowReply: (...args) => this.workflow.workflowReply(...args),
      scheduleIgnoredPrune: (...args) => this.scheduleIgnoredPrune(...args),
      routeCaptured: (...args) => this.routeCaptured(...args),
      enqueueInbound: (...args) => this.enqueueInbound(...args)
    });
    this.approvals = this.startup.approvals;
    this.workflow = new LarkWorkflowRoutes(state, parts, {
      handle: (...args) => this.handle(...args)
    });
    this.chatCommands = new LarkChatCommands(state, parts, {
      workflowReply: (...args) => this.workflow.workflowReply(...args),
      cancelUndeliveredRetries: (...args) => this.cancelUndeliveredRetries(...args),
      handle: (...args) => this.handle(...args),
      taskDashboard: (...args) => this.workflow.taskDashboard(...args),
      approvals: this.approvals
    });
    this.agentCommands = new LarkAgentCommands(state, parts, {
      larkRouteCapabilities: (...args) => this.chatCommands.larkRouteCapabilities(...args),
      taskDashboardData: (...args) => this.workflow.taskDashboardData(...args),
      taskDashboardDecisions: (...args) => this.workflow.taskDashboardDecisions(...args),
      routeWorkflow: (...args) => this.workflow.routeWorkflow(...args),
      threadContinuation: (...args) => this.workflow.threadContinuation(...args),
      routeChatCommand: (...args) => this.chatCommands.routeChatCommand(...args),
      handle: (...args) => this.handle(...args)
    });
  }

  requestRiskApproval(request: import('../agent-tools/command.js').LarkRiskRequest) {
    return this.startup.requestRiskApproval(request);
  }

  initializeWorkflows(config: StoredLarkConfig) {
    return this.startup.initializeWorkflows(config);
  }

  recoverAcceptedCards(config: StoredLarkConfig, only?: ReadonlySet<string>) {
    return this.startup.recoverAcceptedCards(config, only);
  }

  recoverInbound(record: LarkInboxRecord, config: StoredLarkConfig) {
    return this.startup.recoverInbound(record, config);
  }

  taskDashboardEntries(event: LarkMessageEvent, config: StoredLarkConfig) {
    return this.workflow.taskDashboardEntries(event, config);
  }

  threadContinuation(event: LarkMessageEvent, config: StoredLarkConfig, scopeId: string) {
    return this.workflow.threadContinuation(event, config, scopeId);
  }

  scheduleTaskAgentPoll(config: StoredLarkConfig) {
    return this.workflow.scheduleTaskAgentPoll(config);
  }

  pollLarkTaskDispatches(config: StoredLarkConfig): Promise<number> {
    return this.workflow.pollLarkTaskDispatches(config);
  }

  handleTaskAssigneesUpdate(config: StoredLarkConfig): void {
    return this.workflow.handleTaskAssigneesUpdate(config);
  }

  private async rejectIncoming(event: LarkMessageEvent, config: StoredLarkConfig, reason: string, explicit: boolean, allowReply?: () => Promise<boolean>) {
    if (!explicit || this.state.handledMessages.has(event.messageId)) return;
    this.state.handledMessages.add(event.messageId);
    if (this.state.handledMessages.size > 5_000) this.state.handledMessages.delete(this.state.handledMessages.values().next().value!);
    const inbox = await this.parts.core.inbox.claim(config.appId, event, true);
    if (!inbox) return;
    if (allowReply && !await allowReply()) {
      await this.parts.core.inbox.ignoreClaimed(inbox, inbox.disposition ?? { schemaVersion: 1, reason: 'input_rejected' });
      this.scheduleIgnoredPrune(config.appId);
      return;
    }
    await sendTaskCard(this.state.service, event, {
      state: 'failed', readOnly: true, retryable: false, taskId: event.messageId, taskName: '请求未执行',
      markdown: `**请求未执行，Agent 尚未启动。**\n\n${larkFailureText(event.chatType, reason, '机器人现在不能在这里执行任务。')}\n\n请联系此机器人的管理员检查群配置、运行权限和你的访问授权，确认生效后重新发送。`,
      idempotencyKey: `input_denied_${event.messageId}`.slice(0, 50)
    }, this.state.log).catch(error => this.state.log.warn({ error, messageId: event.messageId }, '发送未执行回执失败'));
    if (inbox) await this.parts.core.inbox.update(inbox, { state: 'failed', error: reason });
  }

  private async externalDenied(config: StoredLarkConfig, event: Pick<LarkMessageEvent, 'chatId' | 'chatType' | 'senderOpenId' | 'senderTenantKey' | 'tenantKey'>, waitMs?: number) {
    if (event.chatType === 'p2p') { await this.state.groupManager?.notePrivateSender(config.appId, event); return false; }
    return (await this.state.groupManager?.externalStatus(config, event.chatId, { actor: event, ...(waitMs === undefined ? {} : { waitMs }) }))?.denied ?? false;
  }

  /** 外部群里有人 @ 时说明一次为什么不响应；同一个群一天最多一次，记录落库，重启后也不重复。 */
  private async explainExternalGroup(event: LarkMessageEvent, config: StoredLarkConfig) {
    const { store } = this.state.workflowOptions;
    try {
      const key = externalNoticeKey(config.appId, event.chatId);
      const last = await store.get(key);
      if (last && Date.now() - Date.parse(last) < 24 * 3_600_000 || !await store.compareAndSet?.(key, last, new Date().toISOString())) return;
      await this.state.service.replyText({ messageId: larkMessageAnchor(event), ...(event.threadId ? { replyInThread: true } : {}), text: externalGroupDeniedReason, idempotencyKey: `external_${event.messageId}`.slice(0, 50) });
    } catch (error) { this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '说明外部群不响应失败'); }
  }

  /** Confirmation checks the clicker's current task permissions, never the original sender's. */
  async canConfirmParticipation(scope: { appId: string; chatId: string }, actor: string): Promise<boolean> {
    let config = await readLarkConfig(this.state.workflowOptions.store, scope.appId);
    if (!config?.listening || this.state.stopped) return false;
    if (this.state.groupManager) config = await this.state.groupManager.resolved(config, scope.chatId);
    await this.parts.core.requireExecution('listener', 'task.create');
    return this.parts.core.currentAccess(config, scope.chatId, 'group', actor, 'task.create', undefined, actor);
  }

  /** 群参与投递前复核触发消息的机器人：按当前配置（含群级覆盖）重新判断它是否仍受信。 */
  async trustsBotSender(config: StoredLarkConfig, chatId: string, senderOpenId: string): Promise<boolean> {
    if (this.state.stopped) return false;
    if (this.state.groupManager) config = await this.state.groupManager.resolved(config, chatId);
    return this.parts.core.isTrustedBot(config, { senderType: 'app', senderOpenId, chatId });
  }

  /** 内部收养请求仍经过普通入口的授权、领取和执行。 */
  adopt(event: LarkMessageEvent, config: StoredLarkConfig) {
    // 只有内部 dispatcher 的场景派生可改变执行身份/话题，正文始终沿用持久原文。
    const adoption: LarkInboxAdoption | undefined = event.scenario || event.authorization ? {
      senderOpenId: event.senderOpenId, senderType: event.senderType, scenario: event.scenario, authorization: event.authorization,
      rootId: event.rootId, threadId: event.threadId, parentId: event.parentId,
      ...(event.authorization?.via === 'participation_confirmed' ? { confirmedInputDigest: larkConfirmationInputDigest(event) } : {})
    } : undefined;
    return this.handle(event, config, false, true, undefined, undefined, adoption);
  }

  private readonly intakeTails = new Map<string, Promise<unknown>>();

  /** 每个机器人上次清理已忽略记录的时间，以及是否已排了下一次。 */
  private readonly ignoredPrunes = new Map<string, { lastRunAt: number; pending: boolean }>();

  /** SDK 只等待本地接收。同群路由保持接收顺序，其他群不受慢权限查询影响。 */
  async receive(event: LarkMessageEvent, config: StoredLarkConfig, trustedReplyMessageId?: string) {
    const record = await this.parts.core.inbox.capture(config.appId, event, trustedReplyMessageId);
    if (!record) return;
    // 不论这条消息会不会触发任务，都让正在等回复的计划看一眼。先于消息到达的撤回除外。
    if (!this.changes.isRecalled(event)) { void this.observeReply(event, config); void this.collectTeamMemory(event, config); }
    void this.enqueueInbound(record.event.chatId, async () => { await this.recoverInbound(record, config); })
      .catch(error => this.state.log.error({ error, messageId: event.messageId }, '处理已接收的飞书消息失败'));
  }

  private async observeReply(event: LarkMessageEvent, config: StoredLarkConfig) {
    const { automation } = this.state.workflowOptions;
    if (!automation?.observeMessage) return;
    try {
      if (await this.externalDenied(config, event)) return;
      await automation.observeMessage(await inboundMessage(config.appId, event, this.state.botOpenId));
    } catch (error) { this.state.log.warn({ error, messageId: event.messageId }, '登记等待的回复失败，稍后补查'); }
  }

  /** 没 @ 机器人的也收；要不要、能不能收由团队记忆自己判断，失败不影响这条消息的处理。 */
  private async collectTeamMemory(event: LarkMessageEvent, config: StoredLarkConfig) {
    const { teamMemory } = this.state.workflowOptions;
    if (!teamMemory) return;
    try {
      const message = await teamMemoryMessage(event, this.state.botOpenId);
      if (message) await teamMemory.memory.collect(config, message);
    } catch (error) { this.state.log.warn({ error, messageId: event.messageId }, '团队记忆没有收下这条消息'); }
  }

  private enqueueInbound(chatId: string, operation: () => Promise<void>) {
    return serialByKey(this.intakeTails, chatId, () => new Promise<void>(resolve => setImmediate(resolve)).then(operation));
  }

  /** mentioned 为 false：这次修改没有 @ 机器人，只有原来的请求还没开始时才听，不当成补 @。 */
  handleEdited(event: LarkMessageEvent, config: StoredLarkConfig, mentioned = true) {
    return this.enqueueInbound(event.chatId, async () => {
      // 外部群不更新已发出的建议卡，交给下面和普通消息一样拒绝并说明。
      if (!await this.externalDenied(config, event) && (await this.parts.reconcile.suggestions.edited(config, event.messageId)
        || await this.changes.edited(event, config, mentioned))) return;
      if (!mentioned) return;
      await this.parts.core.inbox.reopenIgnored(config.appId, event);
      const record = await this.parts.core.inbox.capture(config.appId, event);
      if (record) { await this.recoverInbound(record, config); return; }
      return this.handle(event, config);
    });
  }

  async handleReaction(messageId: string, emoji: string, actor: string, config: StoredLarkConfig) {
    const { store, participation } = this.state.workflowOptions;
    const confirmations = participation?.confirmations;
    if (this.state.stopped || !store.compareAndSet || !confirmations || !config.listening || emoji !== config.reactionTriggerEmoji) return;
    try {
      const message = await withLarkContextReadTimeout(signal => this.state.service.getMessage(messageId, signal), '读取表情来源消息');
      if (await isSideMessage(message, config.appId, store)) return;
      const { chatId, sender, messageType, threadId, rootId } = message;
      if (message.messageId !== messageId || !chatId || message.deleted || !sender.id
        || sender.id === config.appId || sender.id === this.state.botOpenId || !['text', 'post', 'rich_text'].includes(messageType)) {
        this.state.log.info({ appId: config.appId, messageId, actor }, '表情来源不是可处理的文本消息');
        return;
      }
      const bodyDigest = messageBodyDigest(message);
      const dedupeKey = jsonSha256([messageId, actor, bodyDigest]);
      const claimKey = `lark.reaction-trigger.${config.appId}.${dedupeKey}`;
      if (await store.get(claimKey)) return;
      const chatType = await this.state.chatModeResolver?.(config.appId, chatId) === 'p2p' ? 'p2p' : 'group';
      const current = await readLarkConfig(store, config.appId);
      if (this.state.stopped || !current?.listening || current.reactionTriggerEmoji !== emoji) return;
      if (!await this.reactionTaskAllowed(current, chatId, chatType, actor)) {
        this.state.log.info({ appId: config.appId, chatId, messageId, actor }, '表情操作者没有任务创建权限');
        return;
      }
      const { prompt } = await parsePrompt({
        messageId, chatId, chatType, messageType, content: messageType === 'text' ? unwrapEditedTextContent(message.rawContent) : message.rawContent,
        mentions: message.mentions.map(mention => ({ key: mention.key ?? '', name: mention.name ?? '' }))
      });
      const excerpt = escapeLarkPromptEcho(clipCodePoints(prompt.replace(/\s+/g, ' '), 199)) || '（原消息没有文字。）';
      const requester = (chatType === 'group' ? renderGroupMention(actor) : undefined) ?? escapeLarkPromptEcho(actor);
      const topicRoot = threadId ? rootId ?? messageId : undefined;
      // 协作历史会清掉旧确认卡。只保留无正文的幂等键，避免清理后又为同一个人、同一版正文发卡。
      if (this.state.stopped || !await store.compareAndSet(claimKey, undefined, '1')) return;
      await confirmations.request({
        kind: larkReactionTaskKind(config.appId), scope: { appId: config.appId, chatId }, requesterId: actor,
        replyTo: { messageId, threadId }, dedupeKey, title: '确认处理原消息', confirmLabel: '开始处理',
        summary: `${requester} 想让机器人处理这条消息。\n\n> ${excerpt}`,
        payload: { chatType, bodyDigest, ...(topicRoot ? { rootId: topicRoot } : {}) }
      });
    } catch (error) {
      this.state.log.warn({ error, appId: config.appId, messageId, actor }, '处理飞书表情触发失败');
    }
  }

  private async reactionTaskAllowed(config: StoredLarkConfig, chatId: string, chatType: string, actor: string) {
    const decision = chatType === 'group' ? await this.state.groupManager?.authorize(config.appId, chatId, actor, 'task.create', undefined, { memberObserved: true }) : undefined;
    if (decision) {
      if (!decision.allowed) return false;
    } else {
      const emails = !config.allowedUsers.length && config.allowedEmails.length ? await this.state.service.getUserEmails(actor) : [];
      if (!larkHumanTaskAllowed(config, actor, emails)) return false;
    }
    await this.parts.core.requireExecution('listener', 'task.create');
    return true;
  }

  private registerReactionTaskConfirm(appId: string) {
    this.state.workflowOptions.participation?.confirmations?.register(larkReactionTaskKind(appId), {
      requesterOnly: true, successLabel: '已开始',
      authorize: async (record, actor) => {
        const config = await readLarkConfig(this.state.workflowOptions.store, appId);
        return config?.listening && await this.reactionTaskAllowed(config, record.scope.chatId, String(record.payload.chatType), actor)
          ? true : '当前账号没有任务创建权限。';
      },
      apply: async (record, actor) => {
        const config = await readLarkConfig(this.state.workflowOptions.store, appId);
        if (this.state.stopped || !record.cardMessageId || !config?.listening) throw new LarkServiceError('LARK_REACTION_TASK_UNAVAILABLE', '确认暂不可用，请稍后重试。', 409);
        const originalId = record.replyTo.messageId;
        const original = await withLarkContextReadTimeout(signal => this.state.service.getMessage(originalId, signal), '核对表情来源消息')
          .catch((error: unknown) => {
            if (error instanceof LarkServiceError
              && (error.code === 'LARK_MESSAGE_NOT_FOUND' || error.statusCode === 404 || error.upstreamCode === 230001)) return undefined;
            throw error;
          });
        if (!original || original.deleted || original.messageId !== originalId || messageBodyDigest(original) !== record.payload.bodyDigest) {
          throw new LarkServiceError('LARK_REACTION_SOURCE_CHANGED', '原消息在发卡后被修改或撤回，没有开始处理。需要的话请取消表情后重新点一次。', 409);
        }
        const event: LarkMessageEvent = {
          messageId: `reaction_${record.id}`, chatId: record.scope.chatId, chatType: String(record.payload.chatType),
          ...(record.payload.rootId ? { rootId: String(record.payload.rootId) } : {}), threadId: record.replyTo.threadId, parentId: originalId,
          createTime: String(Date.now()), messageType: 'text', senderOpenId: actor, senderType: 'user',
          content: JSON.stringify({ text: '@_user_1 请处理我引用的这条消息。' }),
          mentions: [{ key: '@_user_1', name: config.name || 'Dutydeck', openId: this.state.botOpenId, mentionedType: 'bot' }]
        };
        // 原消息是引用来源，确认卡是本次入站的可见锚点。不同操作者不会共用回执或覆盖原作者的群观察。
        await this.receive(event, config, record.cardMessageId);
        return '已开始处理，进度会发在此会话。';
      }
    });
  }

  private async routeCaptured(record: LarkInboxRecord, config: StoredLarkConfig) {
    if (this.state.stopped) return;
    const owned = await this.parts.core.inbox.ownUnrouted(record);
    if (!owned) return;
    // 尚未路由的记录重新走正常唤醒和当前权限；既不 adopt，也不跳过 live ask/request continuation。
    await this.handle(owned.event, config, false, false, undefined, owned);
    if (this.state.stopped) return;
    const current = await this.parts.core.inbox.reload(record);
    if (current?.state !== 'unrouted') return;
    await this.parts.core.inbox.update(current, { state: 'ignored', ...(!current.reason ? { reason: 'not_addressed' as const } : {}) });
    this.scheduleIgnoredPrune(config.appId);
  }

  private ignoredPruneState(appId: string) {
    let state = this.ignoredPrunes.get(appId);
    if (!state) this.ignoredPrunes.set(appId, state = { lastRunAt: 0, pending: false });
    return state;
  }

  private pruneIgnoredInbox(appId: string) {
    this.ignoredPruneState(appId).lastRunAt = Date.now();
    return timeLoop('lark.inbox.prune', this.state.log, () => this.parts.core.inbox.pruneIgnored(appId), undefined, appId);
  }

  /** 保留期按天计，不必每条忽略消息都清：实时路径上每个机器人每小时至多清理一次（启动时已清过一轮）。 */
  private scheduleIgnoredPrune(appId: string) {
    const state = this.ignoredPruneState(appId);
    if (state.pending) return;
    state.pending = true;
    const cancel = () => { clearTimeout(timer); state.pending = false; this.state.turnCleanups.delete(cancel); };
    const timer = setTimeout(() => {
      this.state.turnCleanups.delete(cancel);
      void this.pruneIgnoredInbox(appId)
        .catch(error => this.state.log.warn({ error, appId }, '清理已忽略的飞书入站记录失败'))
        .finally(() => { state.pending = false; });
    }, Math.max(30_000, state.lastRunAt + LARK_IGNORED_PRUNE_INTERVAL_MS - Date.now()));
    timer.unref?.();
    this.state.turnCleanups.add(cancel);
  }

  /** retrying：首卡重试重新走入站处理时传入原任务，按它触发时的 epoch 判断 /new。 */
  async handle(event: LarkMessageEvent, config: StoredLarkConfig, recovering = false, adopted = false, retrying?: LarkTask, captured?: LarkInboxRecord, adoption?: LarkInboxAdoption) {
    const note = async (reason: Disposition['reason'], detail?: string) => { await annotateDisposition(this.state.workflowOptions.store, config.appId, event.messageId, { schemaVersion: 1, reason, ...(detail ? { detail: detail.slice(0, 500) } : {}) }, this.state.log); };
    const persisted = captured ?? await this.parts.core.inbox.lookup(config.appId, event.messageId);
    if (adoption?.confirmedInputDigest && (!persisted || larkConfirmationInputDigest(persisted.event) !== adoption.confirmedInputDigest)) {
      throw new RuntimeError('LARK_CONFIRMATION_INPUT_CHANGED', '原消息已修改，请重新确认', 409);
    }
    if (persisted?.sideQuestion) return;
    // 有会话的可能已经提交过：继续往下，由派发核对账本后再决定。
    if (this.changes.isRecalled(event, persisted) && !persisted?.sessionId) {
      if (adoption?.confirmedInputDigest) throw new RuntimeError('LARK_CONFIRMATION_INPUT_CHANGED', '原消息已撤回，没有执行。', 409);
      if (persisted?.state === 'received') await this.parts.core.inbox.update(persisted, { state: 'failed', reason: 'message_recalled', error: larkRecalledBeforeRun });
      else await note('message_recalled');
      return;
    }
    // 采纳建议后代发的请求：点按钮的人已经核过身份，按已受理处理，不再当成群里的新消息观察。
    const adoptedSuggestion = persisted?.suggestion?.run === true;
    if (adoptedSuggestion) adopted = true;
    if (persisted && !await this.parts.core.confirmationInputAllowed(persisted)) { await note('input_rejected'); return; }
    if (persisted) {
      if (persisted.state !== 'received' && !((captured || adopted) && persisted.state === 'unrouted') && !(adopted && persisted.state === 'ignored')) return;
      event = persisted.event;
    }
    if (adoption) {
      const { confirmedInputDigest: _expected, ...fields } = adoption;
      event = { ...event, ...fields };
    }
    // direct 场景请求的消息已由群参与看过，这里不再观察、不过机器人回合门禁（包自带去重和每小时上限）；
    // 发起人不是这条消息的发送者，要按群成员重新确认。重启恢复时同样按受理处理。
    // model 场景的 act 和普通 act 一样以发消息的人的身份执行，收养字段只影响执行 prompt（见 lark/coordinator/dispatch.ts）。
    const adoptedScenario = adoption || persisted?.state === 'received' ? larkScenarioAdoptionOf(event) : undefined;
    const scenario = adoptedScenario?.mode === 'direct' ? adoptedScenario : undefined;
    if (scenario) adopted = true;
    const current = await readLarkConfig(this.state.workflowOptions.store, config.appId);
    if (!current?.listening) { await note('listening_disabled'); return; }
    // 任务通道的认领可能早于名单被清空：按这份配置快照再判一次，不落进普通私聊「空名单对所有人开放」。
    // 不建入站记录直接返回，认领由轮询退回，通道重新开放后再派。
    if (larkTaskAgentGuid(event.messageId) && !larkTaskAgentAllowlistConfigured(current)) return;
    config = current;
    const quotedWorkflow = await this.parts.core.workflows.quoted(config.appId, event);
    const mentionsBot = this.state.botOpenId ? event.mentions.some(mention => mention.openId === this.state.botOpenId) : event.mentions.some(mention => mention.mentionedType === 'bot');
    if (this.state.stopped) return;
    const botSender = isBotSenderType(event.senderType);
    // 外部群的消息在这里全部挡住：@、话题续聊、没 @ 的判定、场景包来源消息和重启恢复都走这个入口，之后不再观察、不再判定。
    if (await this.externalDenied(config, event)) {
      await note('access_denied', externalGroupDeniedReason);
      if (mentionsBot && !botSender && !recovering) await this.explainExternalGroup(event, config);
      if (persisted?.state === 'received') await this.parts.core.inbox.update(persisted, { state: 'failed', error: externalGroupDeniedReason });
      return;
    }
    let helpOnly = false;
    let recognizedCommand = false;
    let sideQuestion: string | undefined;
    let input: Awaited<ReturnType<typeof parsePrompt>> | undefined;
    try {
      input = await parsePrompt(event, this.state.botOpenId);
      const parsed = parseSlashCommand(input.commandPrefix ?? input.prompt);
      if (['text', 'post', 'rich_text'].includes(event.messageType)) sideQuestion = sideQuestionText(input.commandPrefix ?? input.prompt, Boolean(input.resources.length));
      helpOnly = parsed?.name === 'help';
      recognizedCommand = Boolean(parsed && resolveLarkCommand(parsed));
    } catch { /* normal parser reports malformed content below */ }
    if (botSender && input?.prompt.startsWith(sideReplyPrefix)) return;
    if (sideQuestion === undefined && event.mentions.length && !mentionsBot && await isSideMessage({
      messageId: event.messageId, messageType: event.messageType, rawContent: event.content
    })) return;
    const hasMaterial = input?.commandPrefix !== undefined;
    const entryAction: PolicyAction = helpOnly ? 'task.view_result' : 'task.create';
    try {
      if (event.chatType === 'group' && this.state.groupManager) config = await this.state.groupManager.resolved(config, event.chatId);
    } catch (error) {
      if (captured && !isLarkDeterministicFailure(error) && (error as { code?: string })?.code !== 'LARK_GROUP_NOT_APPLIED') throw error;
      await note('group_unbound');
      if (sideQuestion !== undefined) return;
      await this.rejectIncoming(event, config, error instanceof Error ? error.message : '群配置尚未生效。', isExplicitWake({ chatType: event.chatType, botSender, trustedBot: false, mentionsBot, quotedWorkflow: Boolean(quotedWorkflow), adopted }));
      return;
    }
    // 重启前已决定列为同事建议、还没写进建议卡：接着列，不再走唤醒和命令判断，任何情况下都不当成普通请求执行。
    if (persisted?.state === 'received' && persisted.suggestion?.target && !persisted.request) {
      const allowed = event.senderOpenId && await this.parts.core.currentAccess(config, event.chatId, event.chatType, event.senderOpenId, 'task.create', undefined, event.senderOpenId);
      const inbox = await this.parts.core.inbox.claim(config.appId, event);
      if (!inbox) return;
      this.state.handledMessages.add(event.messageId);
      if (allowed) await this.parts.reconcile.suggestions.resume(config, inbox);
      else await this.parts.core.inbox.update(inbox, { state: 'failed', reason: 'access_denied', error: '当前账号没有此群的任务访问权限。' });
      return;
    }
    // 受信机器人没 @ 的消息和真人一样交给群参与判定。核对同伴要读群成员，只在结论有用时查：
    // 被群参与受理的消息，或按需、积极档里没 @ 的消息。@ 本机器人的命令在命令路由里另行核对。
    const ambientBotMode = botSender && event.chatType === 'group' && !adopted && !mentionsBot
      ? await this.state.workflowOptions.participation?.mode({ appId: config.appId, chatId: event.chatId }) : undefined;
    const trustedBot = botSender && event.chatType === 'group' && (adopted || ambientBotMode === 'selective' || ambientBotMode === 'eager')
      && await this.parts.core.isTrustedBot(config, event);
    const explicit = isExplicitWake({ chatType: event.chatType, botSender, trustedBot, mentionsBot, quotedWorkflow: Boolean(quotedWorkflow), adopted });
    const mentionPolicy = resolveParticipation({ mentionPolicy: config.mentionPolicy }).mentionPolicy;
    const participationMode = mentionPolicy !== 'topic' && event.chatType === 'group' && (!botSender || trustedBot) && this.state.groupManager
      ? await this.state.workflowOptions.participation?.mode({ appId: config.appId, chatId: event.chatId }) : undefined;
    const topicScope = (mentionPolicy === 'topic' || participationMode === 'selective' || participationMode === 'eager') && this.state.groupManager
      ? await resolveLarkScopeId(event, config, this.state.chatModeResolver) : undefined;
    // 续接了发起人顶层会话的话题没有自己的会话，续接的会话还在就同样算机器人接过的话题。
    // 只 @ 了别人（另一个 Bot 或同事）的消息是在叫别人，即使在自己接过的话题里也让路，同 ambient；
    // 已识别命令里的 @ 是参数（/grant @成员），不算。
    const ownedTopic = topicScope && this.state.groupManager && (mentionsBot || !event.mentions.length || recognizedCommand)
      ? await this.state.groupManager.ownsTopic(config, event, topicScope) || Boolean(await this.threadContinuation(event, config, topicScope)) : false;
    // Observation precedes wake filtering and every visible acknowledgement.
    // 发起人在同一话题里直接回复仍在等待的提问就是在作答，不依赖群参与开关。
    const voice = config.voiceTranscription === true && event.messageType === 'audio';
    const pendingAskContinuation = Boolean(sideQuestion === undefined && !hasMaterial && !recovering && !explicit && await this.workflow.continuesPendingAsk(event, config, Boolean(captured), voice));
    const requestContinuation = Boolean(this.state.workflowOptions.participation && !recovering && !explicit && !pendingAskContinuation && await this.workflow.continuesOwnRequest(event, config, Boolean(captured)));
    const wakeFacts: WakeFacts = { chatType: event.chatType, botSender, trustedBot, mentionsBot, hasMentions: event.mentions.length > 0, quotedWorkflow: Boolean(quotedWorkflow), adopted, recovering,
      recognizedCommand, mentionPolicy, ownedTopic: Boolean(ownedTopic), directScenario: Boolean(scenario), pendingAskContinuation, requestContinuation };
    const { addressed, participation: participationInput } = wakeSignals(wakeFacts);
    if (sideQuestion !== undefined) {
      // 不交给群观察，也不重置机器人连续回合。免 @ 续接只在以上原规则已经核实时生效。
      if (botSender || adopted || event.mentions.length && !mentionsBot || !decideWake(wakeFacts, { enabled: requestContinuation }).wake) { await note('not_addressed'); return; }
      try {
        await answerSideQuestion(this.state, this.parts, event, config, sideQuestion, !hasMaterial && !input?.resources.length);
        this.scheduleIgnoredPrune(config.appId);
      } catch {
        this.state.log.warn({ messageId: event.messageId }, '旁问未能核对或送达，不重发、不改变回复位置');
      }
      return;
    }
    // 真人发言让同话题的机器人连续回合清零：判为不接的消息也算，所以在唤醒过滤之前做。
    const selfMessage = Boolean(this.state.botOpenId && event.senderOpenId === this.state.botOpenId);
    const groupParticipation = this.state.workflowOptions.participation;
    if (event.chatType === 'group' && !botSender && !selfMessage && event.senderOpenId && !scenario && !adoptedSuggestion && !recovering && !retrying
      && !this.state.handledMessages.has(event.messageId)) await groupParticipation?.noteHumanMessage(config.appId, event);
    // 话题静音：没 @ 的消息不续聊、不判定、不起任务。@、斜杠命令、引用审批卡、回答提问，以及有人点确认的照常；静音前已接下的请求照常做完。
    const muted = event.chatType === 'group' && await isTopicMuted(this.state.workflowOptions.store, config.appId, event);
    if (muted && !mentionsBot && !quotedWorkflow && !recognizedCommand && !pendingAskContinuation && !persisted?.request && !retrying
      && event.authorization?.via !== 'participation_confirmed' && !larkTaskAgentGuid(event.messageId)) { await note('topic_muted'); return; }
    // 群参与接管的话题里，没 @ 的命令平时交给判定；静音后不再判定，直接执行，否则 /unmute 也没人理。
    const mutedCommand = muted && recognizedCommand && Boolean(ownedTopic) && !botSender;
    const participation = scenario || adoptedSuggestion || mutedCommand || persisted?.workflowRequestId && persisted.event.messageId === riskMessageId(persisted.workflowRequestId) ? undefined : await this.state.workflowOptions.participation?.handle(event, config, { ...participationInput, botOpenId: this.state.botOpenId, trustedBot });
    if (this.state.handledMessages.has(event.messageId)) return;
    const wake = mutedCommand ? { wake: true as const, reason: 'continued_topic' as const, guardBotTurn: true } : decideWake(wakeFacts, participation);
    if (!wake.wake) { await note(wake.reason === 'not_addressed' && botSender ? 'bot_message' : wake.reason); return; }
    const participationWake = botSender && (event.authorization?.via === 'addressed' || event.authorization?.via === 'participation_act');
    // 群参与唤醒的机器人始终计数，定向 @ 按 botLoopGuard 配置。
    const botGate = wake.guardBotTurn && groupParticipation && (botSender || selfMessage) && (config.botLoopGuard === true || participationWake) ? async (refusal = false) => {
      try {
        return await groupParticipation.guardBotTurn(event, config, { botOpenId: this.state.botOpenId, participationWake, refusal });
      } catch (error) {
        this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '机器人回合门禁判定失败，本轮不响应');
        return '机器人回合门禁判定失败';
      }
    } : undefined;
    const allowDenialReply = botGate ? async () => !await botGate(true) : undefined;
    if (event.chatType === 'group' && this.state.groupManager) {
      const decision = await this.state.groupManager.authorize(config.appId, event.chatId, event.senderOpenId, entryAction, undefined, { memberObserved: !recovering && !scenario });
      if (decision && !decision.allowed) {
        await note('access_denied', decision.reason);
        await this.rejectIncoming(event, config, decision.code === 'talk_required' ? '当前账号没有此群的任务访问权限。' : decision.reason, addressed, allowDenialReply);
        return;
      }
    }
    if (this.state.stopped || this.state.handledMessages.has(event.messageId)) return;
    if (recovering && (!event.senderOpenId || !await this.parts.core.currentAccess(config, event.chatId, event.chatType, event.senderOpenId, entryAction, undefined, event.senderOpenId))) { await note('access_denied'); return; }
    try { if (!helpOnly) await this.parts.core.requireExecution('listener', 'task.create'); }
    catch (error) {
      if (captured && !isLarkDeterministicFailure(error)) throw error;
      await note('execution_denied');
      await this.rejectIncoming(event, config, error instanceof Error ? error.message : '机器人尚未获得运行权限。', addressed, allowDenialReply);
      return;
    }
    const inbox = await this.parts.core.inbox.claim(config.appId, event, adopted, adoption);
    if (!inbox) return;
    if (inbox) event = inbox.event;
    const explicitVia = larkTaskAgentGuid(event.messageId) ? 'task_channel' as const
      : recognizedCommand ? 'command' as const : event.chatType !== 'group' ? 'direct' as const
      : mentionsBot ? 'mention' as const : quotedWorkflow || pendingAskContinuation ? 'answer_reply' as const
      : ownedTopic || requestContinuation ? 'topic_followup' as const : undefined;
    const source = (adoption || persisted?.state === 'received') && event.authorization ? event.authorization
      : scenario ? { strength: 'inferred' as const, via: 'scenario_direct' as const,
        ...('recordId' in scenario ? { decisionId: scenario.recordId, policyVersion: scenarioPolicyVersion(scenario.packId, scenario.version) } : {}) }
      : explicitVia ? { strength: 'explicit' as const, via: explicitVia }
      : { strength: 'inferred' as const, via: 'group_rule' as const };
    event = { ...event, authorization: source };
    if (inbox) await this.parts.core.inbox.update(inbox, { event });
    // 原任务还留在 tasks 里，/new 按它作废入站记录：新认领要立刻交给它，否则 CAS 对不上。
    if (retrying && inbox) retrying.inbox = inbox;
    // 先标记已处理，避免异步解析期间同一条消息被重复入队。
    this.state.handledMessages.add(event.messageId);
    if (this.state.handledMessages.size > 5_000) this.state.handledMessages.delete(this.state.handledMessages.values().next().value!);
    // 事件接入后立即给出稳定、单义的接收确认。解析、附件下载和会话路由均可能较慢，
    // 不应让用户在这些步骤中面对无反馈的聊天界面。
    // 任务通道派来的是合成事件，背后没有真实消息：给它贴表情必然失败，
    // 每条任务留一条 warn 就是纯噪声，因此在调用前跳过。
    let acknowledgement = botGate || larkTaskAgentGuid(event.messageId) ? undefined : this.parts.core.beginAcknowledgementReaction(event);
    const clearAcknowledgement = () => this.parts.core.clearAcknowledgementReaction({ event, acknowledgement });
    const ignoreClaim = async (disposition: Omit<Disposition, 'schemaVersion'>) => {
      await this.parts.core.inbox.ignoreClaimed(inbox, { schemaVersion: 1, ...disposition });
      this.scheduleIgnoredPrune(config.appId);
    };
    let botTurnBlocked = false;
    const allowBotResponse: LarkBotResponseGate | undefined = botGate ? async refusal => {
      const detail = await botGate(refusal !== undefined);
      if (detail) {
        botTurnBlocked = true;
        await ignoreClaim({ reason: refusal?.reason ?? 'bot_loop_guard', detail: refusal?.detail ? `${refusal.detail}。${detail}`.slice(0, 500) : detail });
        this.state.log.info({ chatId: event.chatId, messageId: event.messageId, reason: detail }, '机器人触发的回合已被门禁挡下');
        return false;
      }
      if (refusal) await this.parts.core.inbox.update(inbox, { ...refusal, detail: refusal.detail?.slice(0, 500) });
      else acknowledgement ??= this.parts.core.beginAcknowledgementReaction(event);
      return true;
    } : undefined;
    let handedOff = false;
    try {
      let prompt: string;
      let resources: LarkMessageResource[];
      let scopeId: string;
      try {
        ({ prompt, resources } = input ?? await parsePrompt(event, this.state.botOpenId));
        // 路由解析（话题群种子 / 普通群回复模式 / legacy）与 group key 共用同一 scopeId，
        // 保证同一会话的消息串行化到同一个 group。
        scopeId = await resolveLarkScopeId(event, config, this.state.chatModeResolver);
      } catch (error) {
        this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '解析飞书消息失败');
        if (allowBotResponse && !await allowBotResponse({ reason: 'parsing_failed', detail: '消息解析失败' })) return;
        // P0-4：解析失败回执是独立新消息，群聊开启时与其他失败回执同口径 @ 发起人；私聊不 @。
        const parseFailMention = larkNotice('failure_receipt', config, event).mention;
        await sendTaskCard(this.state.service, event, {
          state: 'failed', retryable: false, readOnly: true,
          taskId: event.messageId, taskName: '消息接收失败',
          markdown: `${parseFailMention ? `${parseFailMention}\n\n` : ''}**消息未能解析，Agent 尚未执行。**\n\n${larkFailureText(event.chatType, error, '没能读懂这条消息的内容。')}\n\n请检查消息内容或附件后重新发送。`,
          idempotencyKey: `parse_failed_${event.messageId}`.slice(0, 50),
          ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
        }, this.state.log).catch(cardError => this.state.log.error({ error: cardError, messageId: event.messageId }, '发送飞书解析失败回执失败'));
        await clearAcknowledgement();
        if (inbox) await this.parts.core.inbox.update(inbox, { state: 'failed', error: '消息解析失败' });
        return;
      }
      if (scenario) prompt = directScenarioPrompt(scenario, prompt);
      if (inbox?.request) { prompt = inbox.request.prompt; resources = inbox.request.resources; scopeId = inbox.request.scopeId; }
      // 这条曾并入前一条排队消息：先按合并意图收口，决定执行合并后的原文还是自己的原文（见 resumeMergedInbox）。
      // 状态暂时读不到时不创建任务；交还认领，让后续对账从同一持久合并意图重试。
      if (inbox?.request && inbox.mergeFrom) {
        const resumed = await this.parts.runner.resumeMergedInbox(inbox);
        if (resumed === undefined) {
          this.state.handledMessages.delete(event.messageId);
          throw new Error('合并前一条的状态暂未读清，保留合并意图等待重试');
        }
        prompt = resumed;
      }
      const workflowScope: { id: string; prompt?: string } = { id: scopeId };
      const receivingSession = this.state.groups.get(larkGroupKey(event, scopeId, config.appId))?.sessionId;
      const quotedExclusive = quotedWorkflow && this.state.runtime.isRiskContinuation?.(quotedWorkflow.sessionId);
      const exclusive = quotedExclusive || (receivingSession && this.state.runtime.isRiskContinuation?.(receivingSession));
      const commandText = input?.commandPrefix ?? prompt;
      const replyCommand = quotedExclusive && parseSlashCommand(commandText);
      const currentAskReply = quotedExclusive && quotedWorkflow.kind === 'ask' && quotedWorkflow.state === 'pending' && !quotedWorkflow.durable
        && event.senderType === 'user' && event.senderOpenId && event.senderOpenId === quotedWorkflow.event.senderOpenId
        && quotedWorkflow.taskId && this.state.runtime.isRiskContinuation?.(quotedWorkflow.sessionId, quotedWorkflow.taskId)
        && (!replyCommand || !resolveLarkCommand(replyCommand) || (replyCommand.name === 'answer' && replyCommand.args[0] === quotedWorkflow.id));
      // 语音不能回答提问或确认：引用了这类卡片，或打字就会被收作答案时当场提示，不下载、不识别。
      // 引用结果卡照常走下面的继续修改；带选项的提问要识别出文字后才知道，判定交给 task.voiceAnswers。
      let askChoices = inbox.voiceAskChoices;
      if (voice && !inbox?.request) {
        // 确认卡另存一处。历史读不全时这里不能当作命中，否则话题里的语音回复会全被拦下。
        const card = quotedWorkflow ? quotedWorkflow.kind !== 'result'
          : Boolean(event.parentId && await this.state.workflowOptions.participation?.confirmations?.isPendingReply(config.appId, event.chatId, event.parentId, false));
        // 恢复时只看收到这条语音之前就发出的提问，不拿旧语音对后来的提问。
        const asks = card || exclusive || askChoices ? [] : (await this.workflow.voiceAskCandidates(event, config, scopeId))
          .filter(record => !record.diffDigest && (!recovering || Date.parse(record.cardCreatedAt ?? '') <= Date.parse(inbox.receivedAt ?? '')));
        if (card || asks.some(record => this.parts.core.workflows.acceptsReply(record, '', this.workflow.addressesAsk(event, '')))) {
          if (allowBotResponse && !await allowBotResponse()) return;
          // 先记为已处理：重投和重启恢复都不会再提示，也不会转去识别执行。
          if (inbox) await this.parts.core.inbox.update(inbox, { state: 'accepted', reason: 'workflow_handled' });
          await this.workflow.workflowReply(event, config, larkVoiceCannotAnswer, { failed: true, taskName: '语音消息未执行' });
          await clearAcknowledgement();
          return;
        }
        if (asks.length) {
          askChoices = asks.map(record => this.parts.core.workflows.askChoices(record));
          await this.parts.core.inbox.update(inbox, { voiceAskChoices: askChoices });
        }
      }
      const voiceAnswers: LarkTask['voiceAnswers'] = voice && askChoices ? text => askChoices!.some(choices => matchesAskChoice(choices, text)) : undefined;
      if (!inbox?.request && ((!hasMaterial || recognizedCommand) && (!exclusive || currentAskReply) && await this.workflow.routeWorkflow(event, config, commandText, workflowScope, undefined, allowBotResponse)
        || !hasMaterial && !exclusive && await this.workflow.routePendingAsk(event, config, prompt, resources, workflowScope, inbox, recovering))) {
        if (botTurnBlocked) return;
        if (inbox) await this.parts.core.inbox.update(inbox, { state: 'accepted', ...(!botGate || inbox.reason !== 'command_rejected' ? { reason: 'workflow_handled' as const } : {}) });
        await clearAcknowledgement();
        return;
      }
      scopeId = workflowScope.id;
      if (workflowScope.prompt) prompt = workflowScope.prompt;
      // 聊天内斜杠命令：必须在解析之后（拿到剥离 @机器人 的纯文本）、建任务之前。
      // 命令不是 Agent 任务，不应占用一次 Agent 轮次，也不应留下进度卡。
      // 未识别的 /xxx 会被归一化成普通文字继续走建任务流程（用户发路径不该收到失败回执）。
      // group 必须先于命令路由取出：/new 要在这个 group 上登记「已结束的会话」，
      // 之后同一 group 的消息（包括本条 /new 自带的任务内容）才不会把旧上下文绑回来。
      const groupKey = larkGroupKey(event, scopeId, config.appId);
      const group = this.state.groupFor(groupKey);
      // 话题续接发起人的顶层任务时，先把内存绑定指向那个会话：命令和后续消息都按它处理。
      if (!group.sessionId) {
        const continued = await this.threadContinuation(event, config, scopeId);
        if (continued && !group.retiredSessionIds?.has(continued.id)) { group.sessionId = continued.id; group.sessionConfigKey = larkSessionConfigKey(config); }
      }
      const routeText = input?.commandPrefix ?? prompt;
      if (inbox && !inbox.request && (parseSlashCommand(routeText) || resolveLarkPluginQuery(routeText, { botAppId: config.appId, cwd: config.workspace }))) await this.parts.core.inbox.update(inbox, { state: 'command' });
      const capturedDirect = captured?.state === 'unrouted' && !adopted && !retrying && !adoption && !captured.event.authorization;
      let commandRoute = inbox?.request || !routeText ? undefined : await this.chatCommands.routeChatCommand(event, config, routeText, group, scopeId, acknowledgement, undefined, allowBotResponse, capturedDirect);
      // C2：机器人话题里的「继续」「停」「重来」先按控制处理，不适用时照常当普通消息。
      const control = !hasMaterial && !inbox?.request && commandRoute === undefined ? larkControlPhrase(prompt) : undefined;
      // 短控制语可能立即改动旧轮次或发送回执，先按普通任务复用机器人准入。
      if (commandRoute !== 'handled' && (allowBotResponse || control && botSender)) {
        let allowed: boolean;
        try { allowed = await this.parts.core.botTaskAllowed(config, event); }
        catch (error) {
          this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '机器人身份校验失败，本轮不响应');
          await ignoreClaim({ reason: 'identity_failed' });
          return;
        }
        if (!allowed) {
          const refusal = { reason: 'access_denied', detail: '当前账号不在机器人白名单中' } as const;
          if (allowBotResponse && !await allowBotResponse(refusal)) return;
          await this.parts.core.inbox.update(inbox, { ...refusal, state: 'failed' });
          await sendTaskCard(this.state.service, event, {
            state: 'failed', retryable: false, taskId: event.messageId, taskName: '访问被拒绝',
            markdown: '**当前账号不在机器人白名单中。**\n\n如需使用，请联系机器人管理员添加你。',
            idempotencyKey: `fail_acl_${event.messageId}_${inbox.turn ?? 1}`.slice(0, 50),
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
          }, this.state.log).catch(error => this.state.log.warn({ error, messageId: event.messageId }, '发送未执行回执失败'));
          return;
        }
      }
      if (control) {
        // 与斜杠命令同规则：执行期间重启，入站记录不能被当成普通消息重放（重放会再停一次或再执行一次）。
        if (inbox) await this.parts.core.inbox.update(inbox, { state: 'command' });
        commandRoute = await this.chatCommands.routeControlPhrase(control, event, config, prompt, group, scopeId, acknowledgement, allowBotResponse);
        // 不按控制处理时就是普通消息，改回 received，重启后照常恢复。
        if (inbox && commandRoute === undefined) await this.parts.core.inbox.update(inbox, { state: 'received' });
      }
      if (botTurnBlocked) return;
      if (commandRoute === 'handled') {
        await clearAcknowledgement();
        if (inbox) await this.parts.core.inbox.update(inbox, { state: 'accepted', ...((await this.parts.core.inbox.reload(inbox))?.reason !== 'command_rejected' ? { reason: 'command_handled' as const } : {}) });
        return;
      }
      // 说话人自己有提问在等回答时，语音要识别后才知道是不是在作答，交给建任务流程；语音不会插进别人正在执行的任务。
      const colleague = inbox.request || commandRoute || voiceAnswers || larkTaskAgentGuid(event.messageId) ? undefined
        : await this.parts.reconcile.suggestions.offer(event, config, { prompt, group, scopeId, inbox, addressed: mentionsBot });
      if (colleague === 'offered') { await clearAcknowledgement(); return; }
      const busy = !colleague && !hasMaterial && !voice && (config.busyTriage === true || config.steerOwnMessages === true) && !(group.sessionId && this.state.runtime.isRiskContinuation?.(group.sessionId)) && !recovering && !inbox?.request && !commandRoute && !control
        && !prompt.trimStart().startsWith('/') && event.senderType === 'user' && event.senderOpenId
        && !quotedWorkflow && !scenario && !event.scenario && !larkTaskAgentGuid(event.messageId)
        ? await this.routeBusyMessage(event, config, prompt, resources, group, scopeId).catch(error => {
          this.state.log.warn({ error, messageId: event.messageId }, '忙时判断失败，按普通消息排队');
          return undefined;
        }) : undefined;
      if (busy === 'handled') {
        if (inbox) await this.parts.core.inbox.update(inbox, { state: 'accepted', reason: 'busy_supplement' });
        await clearAcknowledgement();
        return;
      }
      if (allowBotResponse && !await allowBotResponse()) return;
      let retryMaterialPrompt = inbox?.request?.materialPrompt;
      let launchOptions = inbox?.request?.launchOptions;
      let commandEpoch: number | undefined;
      // 未知斜杠命令和插件模板仍然是任务输入；命令识别只看开头，转交给 Agent 时保留后面的示例。
      const example = hasMaterial && routeText && prompt.startsWith(routeText) ? prompt.slice(routeText.length) : '';
      if (typeof commandRoute === 'string') prompt = commandRoute + example;
      else if (commandRoute) { prompt = commandRoute.prompt + example; retryMaterialPrompt = commandRoute.materialPrompt; launchOptions = commandRoute.launchOptions; commandEpoch = commandRoute.epoch; }
      if (inbox && commandRoute && typeof commandRoute !== 'string' && commandRoute.lineage) await this.parts.core.inbox.update(inbox, { lineage: commandRoute.lineage });
      if (inbox && !inbox.request) await this.parts.core.inbox.update(inbox, { state: 'received', request: { prompt, scopeId, resources, ...(retryMaterialPrompt ? { materialPrompt: retryMaterialPrompt } : {}), ...(launchOptions ? { launchOptions } : {}) } });
      // 首卡重试从触发到这里有多步异步操作，期间用户可能发了 /new 或 /cancel。
      if (retrying && (retrying.cancelRequested || retrying.epoch !== (group.epoch ?? 0) || (inbox?.sessionId && group.retiredSessionIds?.has(inbox.sessionId)))) {
        if (inbox?.state === 'received') await this.parts.core.inbox.update(inbox, { state: 'failed', error: retrying.cancelRequested ? larkCancelledBeforeSubmit : '请求在执行前被 /new 作废' });
        await clearAcknowledgement();
        return;
      }
      // 受理途中原消息被撤回：确定没提交过的到此为止，不发卡；可能提交过的带着标记交给派发核对。
      const latest = await this.parts.core.inbox.reload(inbox) ?? inbox;
      const recalled = this.changes.isRecalled(event, latest) || Boolean(await this.parts.core.inbox.withdrawnAt(latest));
      if (recalled && !inbox.sessionId) {
        await this.parts.core.inbox.update(inbox, { state: 'failed', reason: 'message_recalled', error: larkRecalledBeforeRun });
        return;
      }
      // 空 @ 消息（仅 @ 机器人无文字）仍需创建任务，由 runTurn 拉取聊天记录做兜底意图判断。
      const task: LarkTask = { ...(commandRoute && typeof commandRoute !== 'string' && commandRoute.lineage ? { matterLineage: commandRoute.lineage } : {}), id: event.messageId, group, event, prompt, resources, inbox, retryMaterialPrompt, launchOptions, ...(inbox?.cardId ? { cardMessageId: inbox.cardId } : {}), ...(inbox?.redispatch ? { redispatch: inbox.redispatch } : {}), ...(commandRoute && typeof commandRoute !== 'string' && commandRoute.suggestion ? { commandSuggestion: commandRoute.suggestion } : {}), ...(commandRoute && typeof commandRoute !== 'string' && commandRoute.steer ? { steer: commandRoute.steer } : {}), config, ...(busy ?? inbox.supplement ? { busySupplement: busy ?? inbox.supplement } : {}), state: 'queued', events: [], restoring: recovering, ...(recovering ? { recovered: true } : {}), ...(recalled ? { withdrawn: true as const } : {}), ...(inbox.changeNote ? { changeNote: inbox.changeNote } : {}), turn: (inbox?.turn ?? 1) - 1, scopeId, epoch: commandEpoch ?? retrying?.epoch ?? group.epoch ?? 0, acknowledgement, ...(voiceAnswers ? { voiceAnswers } : {}) };
      const finishHandoff = recovering ? this.parts.runner.restoreQuotaHandoff(task) : undefined;
      this.state.tasks.set(task.id, task);
      handedOff = true;
      if (this.state.tasks.size > 5_000) this.state.tasks.delete(this.state.tasks.keys().next().value!);
      const verifySource = recovering && !retrying && this.startup.starting;
      trackLarkRun(task, () => (verifySource ? this.changes.recalledWhileDown(task) : Promise.resolve())
        .then(() => this.parts.runner.runTurn(task)).finally(finishHandoff).catch(async error => {
        this.state.log.error({ error, chatId: event.chatId, messageId: event.messageId }, '处理飞书唤醒消息失败');
        // runTurn 在首张卡片送达前抛出（附件下载、空 @ 兜底、卡片发送本身失败）时，
        // OK reaction 会永远留在原消息上：用户看到「已接收」却永远等不到进度卡，
        // 正是设计契约禁止的两个竞争状态并存。此处兜底撤销，保证回执不会悬挂。
        await this.parts.core.clearAcknowledgementReaction(task);
        if (inbox?.state === 'received' && !task.runtimeTaskId && !task.withdrawn && isLarkFirstCardUndelivered(error)) {
          await this.retryUndeliveredInbound(task, inbox, config, recovering, adopted, error);
          return;
        }
        if (inbox?.state === 'received') await this.parts.core.inbox.update(inbox, { state: 'failed', error: error instanceof Error ? error.message : String(error) });
        // group.tail 是同一会话的排队链，收尾再抛出会让下一条消息跳过 runTurn。
      }).catch(error => this.state.log.error({ error, messageId: event.messageId }, '收尾失败的飞书请求出错')));
    } finally {
      if (!handedOff) await clearAcknowledgement();
    }
  }

  /** 只接已授权的真人普通消息；任何判定或校验失败都保留原来的排队路径。 */
  private async routeBusyMessage(event: LarkMessageEvent, config: StoredLarkConfig, prompt: string, resources: LarkMessageResource[], group: LarkGroup, scopeId: string): Promise<'handled' | { taskId: string; attemptId?: string } | undefined> {
    const sessionId = group.sessionId;
    const participation = this.state.workflowOptions.participation;
    if (!sessionId || !event.senderOpenId || !this.state.runtime.getTasks) return;
    if (!config.managedGroup && !await this.parts.core.isStaticOperatorAllowed(config, event.senderOpenId, event.chatId)) return;
    if (event.parentId && await participation?.confirmations?.isPendingReply(config.appId, event.chatId, event.parentId)) return;
    const running = (await this.state.runtime.getTasks(sessionId)).find(task => task.status === 'running');
    if (!running) return;
    const epoch = group.epoch;
    // 发起人自己的普通文字不问模型。Agent 不能插话、像在叫停、带附件或没有文字时，不算在内。
    const own = config.steerOwnMessages === true && ['text', 'post', 'rich_text'].includes(event.messageType) && !resources.length
      && Boolean(prompt.trim()) && !isStopRequest(prompt) && this.state.runtime.supportsSteering?.(sessionId) !== false
      && await this.parts.reconcile.suggestions.requesterOf(config, event.chatId, sessionId, running.id) === event.senderOpenId;
    if (!own && (config.busyTriage !== true || !participation)) return;
    const decision = own ? { kind: 'supplement' as const } : await participation!.triageBusy(config, event, prompt, running.prompt);
    const current = await readLarkConfig(this.state.workflowOptions.store, config.appId);
    if (!current?.listening || (own ? current.steerOwnMessages : current.busyTriage) !== true) return;
    config = event.chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(current, event.chatId) : current;
    const access = event.chatType === 'group' ? await this.state.groupManager?.authorize(config.appId, event.chatId, event.senderOpenId, 'task.create') : undefined;
    if (access ? !access.allowed : !await this.parts.core.isStaticOperatorAllowed(config, event.senderOpenId, event.chatId)) return;
    // 判定期间上一轮可能完成、被中断或换会话；不能把补充交给另一轮。
    const tasks = await this.state.runtime.getTasks(sessionId);
    if (this.state.stopped || group.sessionId !== sessionId || group.epoch !== epoch || !tasks.some(task => task.id === running.id && task.currentAttemptId === running.currentAttemptId && task.status === 'running')) return;
    if (decision.kind === 'queue') return;
    if (decision.kind === 'supplement') return { taskId: running.id, ...(running.currentAttemptId ? { attemptId: running.currentAttemptId } : {}) };
    const reply = async (markdown: string, elements?: LarkCardElement[]) => sendTaskCard(this.state.service, event, {
      taskId: event.messageId, taskName: '忙时消息', state: 'completed', readOnly: true, retryable: false,
      markdown, ...(elements?.length ? { elements: [{ tag: 'markdown', content: '按控制操作处理。' }, ...elements] } : {}), idempotencyKey: `busy_${event.messageId}`.slice(0, 50)
    }, this.state.log);
    if (decision.kind === 'progress') {
      const live = [...this.state.tasks.values()].find(task => task.sessionId === sessionId && task.runtimeTaskId === running.id);
      const events = live?.events ?? eventsForRuntimeTask(await loadLarkTaskWindow(this.state.runtime, sessionId, running.id, 500), running.id);
      const summary = busyProgressSummary(events);
      const origin = await this.parts.core.larkTaskOrigin(config, event.chatId, { id: running.id, sessionId });
      const startedAt = live?.startedAt ?? origin?.startedAt;
      const approval = (await this.state.runtime.getPendingPermissions?.(sessionId) ?? []).length > 0 || Boolean(await this.approvalBlock(config.appId, sessionId));
      await reply(`按问进度回复。\n\n阶段：${summary.phase}\n\n最近一步：${summary.latest}\n\n已用时间：${startedAt ? larkElapsedLabel((Date.now() - startedAt) / 1000) : '暂无记录'}\n\n排队数：${tasks.filter(task => task.status === 'queued').length}\n\n待审批：${approval ? '有' : '无'}`);
      return 'handled';
    }
    const origin = { config, requested: event, place: event, scopeId };
    if (decision.kind === 'settings') {
      await this.agentCommands.agentSettingsAt({ sessionId, taskId: running.id, actorId: event.senderOpenId, action: 'set', pairs: decision.pairs }, origin, '按控制操作处理。');
      return 'handled';
    }
    if (decision.kind === 'schedule') {
      const automation = this.state.workflowOptions.automation;
      const requests = this.state.workflowOptions.scheduleRequests;
      if (!automation || !requests) return;
      const messageOrigin = { appId: config.appId, chatId: event.chatId, messageId: larkMessageAnchor(event), replyInThread: Boolean(event.threadId?.trim()) };
      const result = await runAgentScheduleRequest({ automation, prepareDelivery: id => requests.prepareDelivery(sessionId, messageOrigin, id),
        sendConfirmation: (schedule, notice, requestId) => requests.sendConfirmation(schedule, notice ? `按控制操作处理。\n\n${notice}` : '按控制操作处理。', requestId)
      }, { sessionId, requestId: event.messageId, actorId: event.senderOpenId }, decision.params);
      if (result.confirmationDelivery === 'failed') return;
      return 'handled';
    }
    // 再用 agent 的参数与命令校验器核对，绝不接受模型给的原始斜杠命令。
    if (decision.kind !== 'command') return;
    agentCommandPlan(decision.command);
    const request = { sessionId, taskId: running.id, actorId: event.senderOpenId, command: decision.command, action: decision.action, ...(decision.members ? { members: decision.members } : {}) };
    if (decision.view) {
      const receipts: LarkCommandReceipts = { capture: true, cards: [] };
      await this.agentCommands.runAgentCommand(this.agentCommands.agentCommandEvent(config, event, event.senderOpenId, decision.command, []), config, decision.command, scopeId, undefined, receipts);
      const card = receipts.cards.at(-1);
      if (!card || card.failed) return;
      const sent = await reply(`按控制操作处理。\n\n${card.markdown}`, card.elements);
      if (decision.view === 'tasks') await this.parts.runner.saveTaskDashboardOrigin(config, sent, event);
    } else {
      await this.agentCommands.agentCommandAt(request, { config, requested: event, place: event, scopeId }, '按控制操作处理。', true);
    }
    return 'handled';
  }

  /** 首卡没送达的请求已经重试了几次，按「消息:轮次」记。 */
  private readonly undeliveredRetries = new Map<string, number>();

  /** 排定了重试、正在等待的请求，按消息记；/new 用它撤销同一会话里的重试。 */
  private readonly undeliveredPending = new Map<string, { task: LarkTask; cancel: () => void }>();

  /**
   * 首张进度卡没送达、runtime 还没接到任务：飞书抖动或限流时这条请求会悄悄丢掉。
   * 进程内 30 秒、2 分钟后各重试一次整条入站处理，首卡幂等键不变，不会重复发卡。
   * 等待期间入站记录保持 received 并交还认领，进程先退出的话重启恢复照常接手。
   * 两次都没送达时尽量回一条纯文本，再标 failed。
   */
  private async retryUndeliveredInbound(task: LarkTask, inbox: LarkInboxRecord, config: StoredLarkConfig, recovering: boolean, adopted: boolean, error: unknown) {
    if (this.state.stopped) return;
    const key = `${task.id}:${task.turn}`;
    const attempt = this.undeliveredRetries.get(key) ?? 0;
    const delayMs = larkUndeliveredRetryDelaysMs[attempt];
    if (delayMs === undefined) {
      this.undeliveredRetries.delete(key);
      if (typeof this.state.service.replyText === 'function') {
        await this.state.service.replyText({ messageId: larkMessageAnchor(task.event), ...(task.event.threadId ? { replyInThread: true } : {}), text: '这条请求没有执行，请重发。', idempotencyKey: `request_not_run_${task.id}`.slice(0, 50) })
          .catch(replyError => this.state.log.warn({ error: replyError, messageId: task.id }, '发送「请求没有执行」提示失败'));
      }
      await this.parts.core.inbox.update(inbox, { state: 'failed', error: error instanceof Error ? error.message : String(error) })
        .catch(updateError => this.state.log.error({ error: updateError, messageId: task.id }, '标记入站请求失败出错'));
      return;
    }
    const released = await this.parts.core.inbox.release(inbox).catch(() => undefined);
    // 记录已被改动，说明别的路径接手了这条消息。
    if (!released) return;
    // 任务上持有的认领要换成交还后的这份：等待期间 /new 按它把记录标成不再执行，旧对象的 CAS 会失败。
    task.inbox = released;
    this.undeliveredRetries.set(key, attempt + 1);
    const failedAt = Date.now();
    const cancel = () => {
      clearTimeout(timer);
      this.state.turnCleanups.delete(cancel);
      this.undeliveredPending.delete(task.id);
    };
    const timer = setTimeout(() => {
      cancel();
      void this.runUndeliveredRetry(task, released, config, recovering, adopted, failedAt)
        .catch(retryError => this.state.log.error({ error: retryError, messageId: task.id }, '重试飞书入站请求失败'));
    }, delayMs);
    timer.unref?.();
    this.state.turnCleanups.add(cancel);
    this.undeliveredPending.set(task.id, { task, cancel });
    this.state.log.warn({ error, messageId: task.id, attempt: attempt + 1, retryInMs: delayMs }, '首张进度卡没送达，稍后重试这条请求');
  }

  /** /new 结束了这个会话：撤销其中等待重试的请求。入站记录由 /new 作废待执行请求时一并标成不再执行。 */
  cancelUndeliveredRetries(group: LarkGroup) {
    for (const { task, cancel } of [...this.undeliveredPending.values()]) {
      if (task.group !== group) continue;
      cancel();
      this.undeliveredRetries.delete(`${task.id}:${task.turn}`);
    }
  }

  private async runUndeliveredRetry(task: LarkTask, released: LarkInboxRecord, config: StoredLarkConfig, recovering: boolean, adopted: boolean, failedAt: number) {
    if (this.state.stopped) return;
    const key = `${task.id}:${task.turn}`;
    // 等待期间会话被 /new 作废，或请求被 /cancel 取消：旧请求不再执行。
    const sessionId = released.sessionId;
    const superseded = task.epoch !== (task.group.epoch ?? 0) || Boolean(sessionId && task.group.retiredSessionIds?.has(sessionId));
    if (superseded || task.cancelRequested) {
      this.undeliveredRetries.delete(key);
      if (await this.parts.core.inbox.unclaimed(released)) await this.parts.core.inbox.update(released, { state: 'failed', error: superseded ? '请求在执行前被 /new 作废' : larkCancelledBeforeSubmit });
      return;
    }
    // 等待期间已被别的路径接手（例如重启恢复，或同一条消息被再次推送），或已不是 received，不再重试。
    if (!await this.parts.core.inbox.unclaimed(released)) {
      this.undeliveredRetries.delete(key);
      return;
    }
    // 用户已经用新消息重发了同一条请求：旧的这条不再执行，免得同一件事做两遍。
    // 只认两条都是纯文本（没有图片、附件，也不是引用回复）、新的一条已被接收的情形；
    // 图片、文件的文字摘要都一样，看不出是不是同一个请求。
    const plainText = (item: LarkTask) => item.event.messageType === 'text' && !item.event.parentId && !item.inbox?.request?.resources.length;
    const resent = plainText(task) && [...this.state.tasks.values()].some(other => other.id !== task.id && other.group === task.group
      && other.event.senderOpenId === task.event.senderOpenId && other.prompt === task.prompt && (other.startedAt ?? 0) >= failedAt
      && plainText(other) && (other.inbox?.state === 'accepted' || Boolean(other.runtimeTaskId)));
    if (resent) {
      this.undeliveredRetries.delete(key);
      await this.parts.core.inbox.update(released, { state: 'failed', error: '用户已重新发送同一请求' });
      return;
    }
    this.state.handledMessages.delete(task.id);
    await this.handle(released.event, config, recovering, adopted, task);
  }

  routeChatCommand(event: LarkMessageEvent, config: StoredLarkConfig, prompt: string, group: LarkGroup, scopeId: string, acknowledgement?: LarkTask['acknowledgement'], receipts?: LarkCommandReceipts, allowBotResponse?: LarkBotResponseGate): Promise<'handled' | string | LarkCommandPrompt | undefined> {
    return this.chatCommands.routeChatCommand(event, config, prompt, group, scopeId, acknowledgement, receipts, allowBotResponse);
  }

  describeChatStatus(config: StoredLarkConfig, sessionId?: string, latestTask?: LarkTask, chatId = latestTask?.event.chatId ?? '', chatType = latestTask?.event.chatType ?? 'group'): Promise<string> {
    return this.chatCommands.describeChatStatus(config, sessionId, latestTask, chatId, chatType);
  }

  approvalBlock(appId: string, sessionId: string) {
    return this.chatCommands.approvalBlock(appId, sessionId);
  }

  executeRepairFlight(config: StoredLarkConfig, appId: string, messageId: string) {
    return this.chatCommands.executeRepairFlight(config, appId, messageId);
  }

  agentCommand(request: LarkAgentCommandRequest): Promise<Record<string, unknown>> {
    return this.agentCommands.agentCommand(request);
  }

  agentView(request: LarkAgentViewRequest): Promise<Record<string, unknown>> {
    return this.agentCommands.agentView(request);
  }

  agentSettings(request: LarkAgentSettingsRequest): Promise<Record<string, unknown>> {
    return this.agentCommands.agentSettings(request);
  }

  handleAction(value: unknown, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult> {
    const appId = this.state.reconcileConfig?.appId;
    if (!context?.chatId || !this.state.groupManager || !appId) return this.chatCommands.handleAction(value, operatorOpenId, context);
    return this.externalActionDenied(appId, { ...context, chatId: context.chatId }).then(denied => denied
      ? { type: 'warning' as const, content: externalGroupDeniedReason } : this.chatCommands.handleAction(value, operatorOpenId, context));
  }
  /** 回调要在 3 秒内答复，核对群信息只等 1 秒；没等到就用已知的结果，后台继续核对。 */
  private async externalActionDenied(appId: string, { chatId, senderTenantKey, tenantKey }: ButtonSource & { chatId: string }) {
    const config = await readLarkConfig(this.state.workflowOptions.store, appId);
    return Boolean(config) && this.externalDenied(config!, { chatType: 'group', chatId, senderTenantKey, tenantKey }, 1_000);
  }
}
