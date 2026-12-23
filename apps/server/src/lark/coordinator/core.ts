import { notifyHandoffReceipt } from '../delivery/agent-handoff.js';
import type { CoordinatorState } from './state.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import type { CoordinatorParts } from './parts.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import type { RelayAskContext, RelayDeferredAsk } from '@dutydeck/relay';
import { LarkWorkflowInteractions } from '../workflow/interactions.js';
import { larkAutoApprovalEventPrefix } from '../workflow/permission-policy.js';
import type { LarkAutoApprovalSource, LarkInteraction, LarkInteractionContext } from '../workflow/types.js';
import { LarkTaskInbox, type LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkLaunchOptions } from '../session/new-session.js';
import { LarkMemoryStore } from '../../memory/store.js';
import { deferredConfirmationId, parseLarkSourceId } from '@dutydeck/shared';
import { larkSessionDetailUrl } from '../cards/detail-link.js';
import { sendLarkPrivateText } from '../delivery/private-text.js';
import type { ApprovalRule, PolicyAction } from '@dutydeck/shared';
import { defaultHighRiskPattern, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { allowedHighRiskActor } from '../../policy/high-risk.js';
import { LarkServiceError, type LarkCardService } from '../api/client.js';
import { isLarkDeterministicFailure, isLarkReplyTargetUnavailable } from '../api/gate.js';
import type { LarkHeldCause, LarkRedispatchInfo } from './turn-redispatch.js';
import { larkNotice } from '../../bots/notify-tier.js';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { LarkPinManager } from './pin-manager.js';
import { larkReplyContext } from '../session/resolver.js';
import { larkCardFollowUpTitle } from '../../bots/card/card-actions.js';
import { categoryApprovers, permissionCategoryRule, roleBoundaryResultElements, turnContributors } from './category-approvers.js';
import { larkCommandEcho } from '../commands/commands.js';
import { escapeLarkPromptEcho } from './queue-summary.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkTask } from './coordinator.js';
import { parseCardTask } from './persisted-card-task.js';
import type { PersistedLarkCardTask } from './turn-record.js';
import { jsonSha256 } from '../../platform/hash.js';
import { larkTaskAgentAllowlistConfigured } from '../inbox/task-agent.js';
import { loadLarkTaskEvents } from '../cards/task-events.js';
import { ACKNOWLEDGEMENT_REACTION_EMOJI } from '../../bots/reaction-records.js';
// 飞书消息协调器 · 公共层：实例状态与构造、各层共用的权限判定和工具函数。部件组装见 lark/coordinator/parts.ts。

export type LarkCommandPrompt = { lineage?: import('../inbox/task-inbox.js').LarkInboxRecord['lineage']; prompt: string; suggestion?: string; materialPrompt?: string; launchOptions?: LarkLaunchOptions; epoch?: number; steer?: LarkTask['steer'] };

export const larkCardChannel = (appId: string) => `lark-card:${appId}`;

export { larkHumanTaskAllowed } from '../../bots/config.js';
export type LarkRelaunchAction = 'run_in_new_session' | 'rerun_in_new_session';
/**
 * 「在新会话中执行」的持久化认领，键按 App + 原消息 + 轮次：重复点击、重复投递、重启后的重复回调读到的都是这一条。
 * claimed：正在转交（boot 不是本进程，说明上一个进程半路退出，下一次点击可以接手）；
 * moved：原请求已交给入站记录在新会话中执行，之后的点击只回执；failed：已回滚，可以再点。
 *
 * 服务重启切断那一轮的重投（redispatchInterruptedTurn）复用同一形状，存在 redispatchKey 下并带 redispatch：
 * held：停下等人在卡上选「重新执行」「放弃」；abandoned：点了「放弃」。静默进展下没有过程卡，cardMessageId 为空串。
 */
export type LarkRelaunchClaim = {
  id: string; boot: string; phase: 'claimed' | 'moved' | 'failed' | 'held' | 'abandoned'; action: LarkRelaunchAction;
  appId: string; taskId: string; turn: number; chatId: string; cardMessageId: string; taskName: string;
  sessionId: string; runtimeTaskId: string; operatorOpenId: string; newSessionId?: string;
  redispatch?: LarkRedispatchInfo & Omit<LarkHeldCause, 'count'>;
};
/**
 * 转交或 /new 时作废、留给管理员核对的旧会话。它的执行进程未确认停止：/new 不去停它，续聊与之后的转交都不再选回它。
 * 键按 App + 会话落库，重启后仍成立；判断只看键在不在，值只是来源记录。
 */
export const relaunchRetainedPrefix = (appId: string) => `lark.relaunch_retained.${appId}.`;
export const relaunchRetainedKey = (appId: string, sessionId: string) => relaunchRetainedPrefix(appId) + sessionId;
/** 去掉开头对本机器人的 @（可能连着好几个）。卡片标题与重复请求判定共用。 */
export const withoutLeadingBotMention = (prompt: string, botName?: string) => {
  const mention = botName?.trim() ? `@${botName.trim()}` : '';
  let text = prompt.trim();
  // 名字后面必须是空白或结尾：@bdev-flashy 不是在 @ bdev-flash。
  while (mention && text.startsWith(mention) && !/^\S/.test(text.slice(mention.length))) text = text.slice(mention.length).trimStart();
  return text;
};
/**
 * 过程卡标题：用户原话，去掉对本机器人的所有 @ 和「[图片]」这类占位——卡片回复在原消息下面，
 * 标题里读到机器人自己的名字、一串占位都是噪声；@ 别人是原话的一部分，保留。
 * 一键续问代发的固定提示词不当标题，用那个按钮的名字（「对外回复版」「详细版」）。
 */
export const larkTaskTitle = (prompt: string, botName?: string) => {
  const plain = withoutLeadingBotMention(prompt, botName) || prompt.trim();
  const followUp = larkCardFollowUpTitle(plain);
  if (followUp) return followUp;
  const mention = botName?.trim() ? `@${botName.trim()}` : '';
  // 整词比较：@bdev-flashy 不是在 @ bdev-flash。
  const cleaned = plain.replace(/\[(?:图片|文件|视频|语音|表情|表情包)\]/g, ' ')
    .split(/\s+/).filter(word => !mention || word !== mention).join(' ').trim();
  // 去掉之后什么都不剩（只发了一张图、只 @ 了机器人）时给个中性的名字，不把占位写回标题。
  return (cleaned || '新请求').slice(0, 80);
};
/**
 * 续聊规则与在原位置发言一致：按发送人隔离的会话（user:）只有发起人本人发言才会回到它；
 * 话题、整群与私聊会话由在原位置发言的人共用。message: 是缺身份时的一次性会话，谁也续不上。
 */
export const larkScopeContinuesFor = (scopeId: string, operatorOpenId: string) =>
  scopeId.startsWith('user:') ? scopeId === `user:${operatorOpenId}` : !scopeId.startsWith('message:');

// 群消息统一回复触发消息；话题消息显式 reply_in_thread，避免卡片脱离提问人的话题。
export async function sendTaskCard(
  service: Pick<LarkCardService, 'send' | 'reply'>,
  event: LarkMessageEvent,
  input: Omit<Parameters<LarkCardService['send']>[0], 'chatId'>,
  log?: { warn: (...args: any[]) => void }
) {
  const executionInput = { permissionMode: 'full-trust' as const, ...input };
  if (event.chatType === 'group' && typeof service.reply === 'function') {
    try {
      return await service.reply({ ...larkReplyContext(event), ...executionInput });
    } catch (error) {
      // 只有平台明确说触发消息不能再回复（已撤回、不可见等）才回退为群内发送。超时、断连、5xx 时回复可能已经送达，
      // 换接口会多出一张卡、首张过程卡永远停在「已接收」；原样抛出，由调用方用同一 UUID 重发同一个回复。
      if (!isLarkReplyTargetUnavailable(error)) throw error;
      log?.warn({ error, messageId: event.messageId, chatId: event.chatId }, '回复卡片失败，回退为群内发送');
      return await service.send({ chatId: event.chatId, ...executionInput });
    }
  }
  return await service.send({ chatId: event.chatId, ...executionInput });
}

interface WorkflowDependencies {
  cards: Pick<CoordinatorParts['cards'], 'submitConfirmation' | 'submitPlanDecision'>;
}

export class LarkCoordinatorCore {
  readonly workflows: LarkWorkflowInteractions;
  readonly inbox: LarkTaskInbox;
  /** 长任务进度卡置顶。默认关闭（见 config.pinLongTasks），但对账在关闭后仍要能撤掉僵尸置顶。 */
  readonly pins: LarkPinManager;
  /** 会话记忆：与 inbox / workflows 共用 workflowStore，缺存储时三条记忆命令收敛为 unavailable，也不注入。 */
  readonly memory?: LarkMemoryStore;

  constructor(private readonly state: CoordinatorState, private readonly parts: WorkflowDependencies) {
    const { workflowOptions, runtime, service } = this.state;
    this.memory = workflowOptions.memory?.store;
    this.inbox = new LarkTaskInbox(workflowOptions.store, record => {
      void notifyHandoffReceipt(workflowOptions.store, record.appId, record.event.messageId)
        .catch(error => state.log.warn({ error }, '交接收件状态等待对账'));
    });
    this.workflows = new LarkWorkflowInteractions(workflowOptions.store, runtime, service, workflowOptions.broker,
      (record, actor, action) => this.authorizeInteraction(record, actor, action),
      { log: this.state.log, deferredCloseMs: workflowOptions.deferredCloseMs, approverCandidates: record => this.approverCandidates(record),
        onPlanDecision: record => this.parts.cards.submitPlanDecision(record),
        withhold: record => this.withholdInteraction(record),
        onConfirmation: record => this.parts.cards.submitConfirmation(record), confirmationAvailable: (record, checkAccess) => this.confirmationAvailable(record, checkAccess),
        ...(workflowOptions.workspaceApprovals ? { workspaceApprovals: workflowOptions.workspaceApprovals, authorizeWorkspaceRule: (record, actor) => this.authorizeWorkspaceRule(record, actor) } : {}) });
    const unregister = workflowOptions.broker?.addDeferredHandler((input, context) => this.deferConfirmation(input, context));
    if (unregister) this.state.turnCleanups.add(unregister);
    // 置顶记录必须持久化：进程崩在长任务中间时，只有账本能让重启后的对账认出僵尸置顶。
    this.pins = new LarkPinManager(service, { store: workflowOptions.store, log: this.state.log });
  }

  /**
   * 加急与置顶的开关都在 Bot 配置里，而构造协调器时还读不到配置，
   * 所以在每次拿到配置的入口（初始化与对账启动）按当前配置重新落一次。
   * 两项默认关闭：加急是收件人手机上的强提醒横幅，置顶会改写群成员的会话列表，
   * 升级本身不能替用户打开任何一个。
   */
  applyReminderSettings(config: StoredLarkConfig) {
    this.workflows.configureUrgent(config.urgentEnabled === true
      ? {
        enabled: true,
        ...(config.urgentThresholdMs !== undefined ? { thresholdMs: config.urgentThresholdMs } : {}),
        ...(config.urgentMaxPerHourPerChat !== undefined ? { maxPerHourPerChat: config.urgentMaxPerHourPerChat } : {}),
        ...(config.notifyQuietHours ? { quietHours: config.notifyQuietHours } : {})
      }
      : false);
  }

  /** 结构化问答/群 @ 等 observe 渲染开关统一取自任务配置，三处 observe 调用共用同一口径。 */
  workflowObserveOptions(task: LarkTask) {
    return {
      adhdMode: task.config.adhdMode === true,
      structuredAskCards: task.config.structuredAskCards !== false,
      ...(task.config.webBaseUrl ? { webBaseUrl: task.config.webBaseUrl } : {}),
      groupMention: larkNotice('permission_card', task.config, task.event).mentionAllowed,
      highRiskPattern: task.config.highRiskPattern || defaultHighRiskPattern,
      // 按「本会话允许」或工作区规则自动批准的请求不另发卡：在进度卡原来那条权限记录上标注，随下一帧原位刷新。
      // autoApprovedBy 写明来源；sessionAllowed 只用于「本会话允许」，工作区规则不复用它。
      onAutoApproved: (permissionId: string, source: LarkAutoApprovalSource) => {
        task.events.push({ id: `${larkAutoApprovalEventPrefix}${permissionId}`, sessionId: task.sessionId ?? '', sequence: 0, timestamp: new Date().toISOString(),
          type: 'permission_request', data: { id: permissionId, autoApprovedBy: source.by,
            ...(source.by === 'workspace_rule' ? { workspaceRule: source.rule } : { sessionAllowed: true }) } });
      }
    };
  }

  /**
   * 这个群此刻明确是外部群、且当前设置不许在里面响应。任务开始后群才变成外部群、或管理员收回放行时，据此不再把内容发进群。
   * 私聊、身份未知、查询失败都返回 false：结果必须照常送达，不能因为查不到就丢。
   */
  async externalGroupDenied(appId: string, chatId: string, chatType = 'group', readOnly = false): Promise<boolean> {
    if (chatType === 'p2p' || !this.state.groupManager) return false;
    try {
      const config = await readLarkConfig(this.state.workflowOptions.store, appId);
      return Boolean(config && (await this.state.groupManager.externalStatus(config, chatId, { readOnly })).denied);
    } catch (error) {
      this.state.log.warn({ error, chatId }, '核对群是不是外部群失败，按可以发送处理');
      return false;
    }
  }

  /**
   * 结果没有发进外部群，私信任务发起人一次。平台明确拒绝（例如对方没和机器人私聊过）时只记日志；
   * 暂时发不出去时抛出，由调用方按原来的投递退避重试，幂等键不变。
   */
  async notifyResultWithheld(saved: Pick<PersistedLarkCardTask, 'app_id' | 'chat_id' | 'sender_open_id' | 'sender_type' | 'task_name'>, messageId: string, sessionId: string | undefined, key: string) {
    const base = (await readLarkConfig(this.state.workflowOptions.store, saved.app_id))?.webBaseUrl?.replace(/\/$/, '');
    // 免登录的只读链接只给确认是本租户的人；分不清时给要登录的页面。
    const origin = (await this.inbox.lookup(saved.app_id, messageId))?.event;
    const home = Boolean(origin?.tenantKey) && origin?.senderTenantKey === origin?.tenantKey && origin?.senderOpenId === saved.sender_open_id;
    const url = base && sessionId ? home ? larkSessionDetailUrl(base, sessionId) : `${base}/sessions/${encodeURIComponent(sessionId)}` : undefined;
    await this.tellRequester({ openId: saved.sender_open_id, senderType: saved.sender_type }, `withheld_${jsonSha256(key).slice(0, 40)}`,
      `任务「${saved.task_name}」已经结束，结果没有发到群里：那个群现在有其他租户的成员，按当前设置机器人不在外部群里响应。\n\n${url ? `在这里查看结果：${url}` : '请联系机器人管理员在网页控制台查看结果。'}`);
  }

  /** 审批卡、提问卡同理：群里已经没有人能点，发进去只会把命令和问题给外部成员看。返回 true 表示这张卡不发。 */
  private async withholdInteraction(record: LarkInteraction): Promise<boolean> {
    if (!await this.externalGroupDenied(record.appId, record.event.chatId, record.event.chatType)) return false;
    if (!record.withheldAt) await this.tellRequester({ openId: record.event.senderOpenId, senderType: record.event.senderType }, `withheld_${record.id}`,
      `任务「${record.taskName ?? '未命名任务'}」在等${record.kind === 'ask' ? '你回答一个问题' : '审批'}，但没有发到群里：那个群现在有其他租户的成员，按当前设置机器人不在外部群里响应。\n\n要继续这个任务，请联系机器人管理员放开那个群，放开后会自动发到群里；不处理的话，它会一直等到超时。`);
    return true;
  }

  private async tellRequester(requester: { openId?: string; senderType?: string }, idempotencyKey: string, text: string) {
    if (!requester.openId || isBotSenderType(requester.senderType)) return;
    try { await sendLarkPrivateText(this.state.service, requester.openId, text, idempotencyKey); }
    catch (error) {
      if (!isLarkDeterministicFailure(error)) throw error;
      this.state.log.warn({ error, openId: requester.openId }, '内容没有发进外部群，私信发起人也被飞书拒绝');
    }
  }

  async authorizeFinalRelay(scope: import('../delivery/explicit-final.js').ExplicitFinalScope, actorId: string) {
    const stored = await readLarkConfig(this.state.workflowOptions.store, scope.app_id);
    const config = stored && (await this.state.groupManager?.resolved(stored, scope.chat_id) ?? stored);
    if (!config || !config.listening || !config.groupToolsEnabled || !config.groupToolsAllowSend
      || !await this.isOperatorAllowed(config, actorId, scope.chat_id, scope.session_id, actorId, 'group_tools.send')) {
      throw new LarkServiceError('FINAL_RELAY_REVOKED', '原执行身份的回传权限已撤销。', 403);
    }
  }

  async currentAccess(config: StoredLarkConfig, chatId: string, chatType: string, actor: string, action: PolicyAction, sessionId?: string, requester?: string,
    options: { propagateRefreshErrors?: boolean } = {}) {
    const managed = chatType === 'group' ? await this.state.groupManager?.authorize(config.appId, chatId, actor, action, sessionId,
      { ...options, ...(requester ? { taskRequesterOpenId: requester } : {}) }) : undefined;
    if (managed) return managed.allowed;
    if (!await this.isOperatorAllowed(config, actor)) return false;
    if (chatType === 'group') {
      let pageToken: string | undefined;
      let member = false;
      for (let page = 0; page < 20; page++) {
        const result = await this.state.service.listChatMembers({ chatId, pageSize: 100, ...(pageToken ? { pageToken } : {}) });
        if (result.items.some(item => item.memberId === actor)) { member = true; break; }
        if (!result.hasMore || !result.pageToken) break;
        pageToken = result.pageToken;
      }
      if (!member) return false;
    }
    if (action === 'task.view_result') return true;
    if (!requester || requester !== actor) return false;
    if (action !== 'high_risk.execute') return true;
    return allowedHighRiskActor(config, actor, id => this.state.service.getUserEmails(id), this.state.log);
  }

  async repairClosedCards(appId: string) { await this.workflows.repairClosedCards(appId); }
  async endDurableConfirmations(appId: string) {
    for (const record of await this.workflows.list(appId)) {
      if (record.durable && ['pending', 'resolving'].includes(record.state)) await this.workflows.endConfirmation(appId, record.id);
    }
  }
  async confirmationInputAllowed(inbox: LarkInboxRecord | undefined) {
    if (!inbox?.event.messageId.startsWith('confirmation_') || !inbox.workflowRequestId) return true;
    const record = await this.workflows.get(inbox.appId, inbox.workflowRequestId);
    const allowed = Boolean(record && record.id === inbox.workflowRequestId && record.durable && ['resolving', 'answered'].includes(record.state) && inbox.sessionId === record.sessionId
      && inbox.event.senderOpenId === record.actorId && record.actorId && await this.confirmationAvailable(record)
      && await this.authorizeInteraction(record, record.actorId, 'run.interrupt'));
    if (!allowed) {
      await this.workflows.endConfirmation(inbox.appId, inbox.workflowRequestId);
      if (inbox.state === 'received') await this.inbox.update(inbox, { state: 'failed', error: '已结束，未执行' });
    }
    return allowed;
  }
  /** checkAccess=false 供对账用，只看本地状态；点击和回放前按默认值校验当前群成员与权限。 */
  async confirmationAvailable(record: LarkInteraction, checkAccess = true) {
    const config = await readLarkConfig(this.state.workflowOptions.store, record.appId);
    const session = await this.state.runtime.getSession(record.sessionId);
    if (this.state.stopped || !config?.listening || !session || session.archivedAt || ['stopped', 'failed'].includes(session.state) || !record.event.senderOpenId) return false;
    try { await this.requireExecution('listener', 'task.create'); } catch { return false; }
    if (!checkAccess) return true;
    return this.currentAccess(config, record.event.chatId, record.event.chatType, record.event.senderOpenId, 'run.interrupt', record.sessionId, record.event.senderOpenId);
  }
  async isDeferredTask(sessionId: string, taskId: string) {
    // Confirmations registered before the host marker was introduced still own their original request.
    const appId = this.state.reconcileConfig?.appId;
    if (appId && (await this.workflows.listForTask(appId, taskId)).some(record => record.kind === 'ask' && record.durable
      && record.sessionId === sessionId)) return true;
    if (this.state.runtime.getDeferredConfirmationId) return Boolean(await this.state.runtime.getDeferredConfirmationId(sessionId, taskId));
    if (!this.state.runtime.getEvents && !this.state.runtime.getRecentEvents) return false;
    return Boolean(deferredConfirmationId(await loadLarkTaskEvents(this.state.runtime, sessionId, taskId, 500), taskId));
  }

  taskTitle(task: LarkTask, prompt = task.prompt, titleConfig = task.config) {
    return task.config.adhdMode === true && task.id.startsWith('confirmation_')
      ? task.displayName || '已确认' : larkTaskTitle(prompt, titleConfig.name);
  }

  async taskDisplayPrompt(config: StoredLarkConfig, chatId: string, sessionId: string, task: { id: string; prompt: string }) {
    if (config.adhdMode !== true) return task.prompt;
    const origin = await this.larkTaskOrigin(config, chatId, { id: task.id, sessionId });
    return origin?.confirmation ? origin.title : task.prompt;
  }

  async prepareConfirmationTitle(task: LarkTask) {
    if (task.config.adhdMode !== true || !task.id.startsWith('confirmation_')) return;
    const requestId = task.inbox?.workflowRequestId;
    const record = requestId ? await this.workflows.get(task.config.appId, requestId) : undefined;
    const original = record && record.id === requestId && task.id === `confirmation_${record.id}` && record.sessionId === task.inbox?.sessionId
      ? record.durable?.snapshot?.prompt : undefined;
    task.displayName = typeof original === 'string' && original.trim() && !original.startsWith('持久确认记录 ID：')
      ? larkTaskTitle(original, task.config.name) : '已确认';
  }

  private async deferConfirmation(input: RelayDeferredAsk, context: RelayAskContext) {
    const appId = this.state.reconcileConfig?.appId;
    if (this.state.stopped || !appId) return undefined;
    const config = await readLarkConfig(this.state.workflowOptions.store, appId);
    if (!config?.listening || config.adhdMode !== true) return undefined;
    const session = await this.state.runtime.getSession(input.sessionId);
    if (session?.source !== 'lark' || parseLarkSourceId(session.sourceId).appId !== appId) return undefined;
    if (!context.taskId || context.signal?.aborted) throw new LarkServiceError('LARK_CONFIRMATION_ENDED', '已结束，未执行', 409);
    const mapping = (await this.state.cardMappings.list(larkCardChannel(appId))).find(item => item.sessionId === input.sessionId
      && parseCardTask(item.extra ?? '{}').runtime_task_id === context.taskId);
    if (!mapping) throw new LarkServiceError('LARK_CONFIRMATION_ENDED', '已结束，未执行', 409);
    const saved = parseCardTask(mapping.extra ?? '{}');
    const original = await this.inbox.lookup(appId, mapping.externalId);
    const task = await readLarkRuntimeTask(this.state.runtime, input.sessionId, context.taskId);
    if (context.signal?.aborted || task?.status !== 'running' || !original || !saved.scope_id || !session || session.archivedAt) throw new LarkServiceError('LARK_CONFIRMATION_ENDED', '已结束，未执行', 409);
    return this.workflows.defer({ appId, sessionId: input.sessionId, taskId: context.taskId, turn: saved.turn ?? 1,
      event: original.event, taskName: original.event.messageId.startsWith('confirmation_') ? saved.task_name : larkTaskTitle(saved.prompt, config.name) }, input,
      { prompt: saved.prompt, cwd: session.cwd, scopeId: saved.scope_id }, context.signal);
  }
  /** 只在仅提示词约束时有内容；读取失败不影响结果卡。 */
  async boundaryElements(sessionId: string | undefined) {
    const session = sessionId && this.state.workflowOptions.roleBoundaries ? await this.state.runtime.getSession(sessionId).catch(() => undefined) : undefined;
    return roleBoundaryResultElements(session && await this.state.workflowOptions.roleBoundaries!.summary(session).catch(() => undefined));
  }

  /** 逐项审批命中类别规则时，能批准的人改由规则决定。 */
  private async permissionRule(record: LarkInteraction, config: StoredLarkConfig | undefined) {
    if (record.kind !== 'permission' || !config?.approvalRules?.length) return undefined;
    return permissionCategoryRule(config.approvalRules, (await this.state.runtime.getPendingPermissions?.(record.sessionId))?.find(item => item.id === record.nativeId));
  }
  /** 命中类别规则时此刻能批准的人；有插话的人核实不了时谁都不能批准，只能拒绝。 */
  private async ruleApprovers(record: LarkInteraction, config: StoredLarkConfig, rule: ApprovalRule) {
    const { openIds, unverified } = await turnContributors(this.state, record);
    return unverified ? new Map<string, string>() : categoryApprovers(this.state.groupManager, rule, config, record.event, record.event.senderOpenId, ...openIds);
  }
  private async approverCandidates(record: LarkInteraction) {
    const config = await readLarkConfig(this.state.workflowOptions.store, record.appId);
    const rule = await this.permissionRule(record, config);
    if (config && rule) return [...(await this.ruleApprovers(record, config, rule)).keys()];
    return this.state.groupManager?.highRiskOpenIds(record.appId, record.event.chatId) ?? [];
  }

  async authorizeInteraction(record: LarkInteraction, actor: string, action: PolicyAction) {
    const config = await readLarkConfig(this.state.workflowOptions.store, record.appId);
    if (!config?.listening || !record.event.senderOpenId) return false;
    const mapping = await this.state.cardMappings.get(larkCardChannel(record.appId), record.event.messageId);
    if (!mapping || mapping.sessionId !== record.sessionId) return false;
    const saved = parseCardTask(mapping.extra ?? '{}');
    if (saved.app_id !== record.appId || saved.chat_id !== record.event.chatId || saved.runtime_task_id !== record.taskId
      || saved.turn !== record.turn || saved.sender_open_id !== record.event.senderOpenId) return false;
    const task = await readLarkRuntimeTask(this.state.runtime, record.sessionId, record.taskId);
    if (record.durable) {
      if (!await this.confirmationAvailable(record)) return false;
      const requester = record.event.senderOpenId;
      if (actor === requester) return this.currentAccess(config, saved.chat_id, record.event.chatType, actor, 'run.interrupt', record.sessionId, requester);
      const users = config.highRiskAllowedUsers ?? [];
      const emails = config.highRiskAllowedEmails ?? [];
      const listed = users.some(user => user.openId === actor) || (emails.length > 0 && (await this.state.service.getUserEmails(actor)).some(email => emails.includes(email)))
        || (await this.state.groupManager?.highRiskOpenIds(record.appId, saved.chat_id) ?? []).includes(actor);
      return listed && this.currentAccess(config, saved.chat_id, record.event.chatType, actor, 'high_risk.execute', record.sessionId, actor);
    }
    if (!task || (record.kind === 'result' || record.kind === 'plan' ? task.status !== 'completed' : task.status !== 'running')) return false;
    // 批准、本会话允许和本工作区允许都走 high_risk.execute；拒绝谁都可以按原来的权限点。
    const rule = action === 'high_risk.execute' ? await this.permissionRule(record, config) : undefined;
    if (rule) return (await this.ruleApprovers(record, config, rule)).has(actor);
    return this.currentAccess(config, saved.chat_id, record.event.chatType, actor, action, record.sessionId, saved.sender_open_id);
  }

  interactionContext(task: LarkTask): LarkInteractionContext | undefined {
    return task.sessionId && task.runtimeTaskId ? { appId: task.config.appId, sessionId: task.sessionId,
      taskId: task.runtimeTaskId, taskName: this.taskTitle(task), turn: task.turn, event: task.event } : undefined;
  }

  async requireExecution(boundary: 'listener' | 'session' | 'high_risk', action: PolicyAction) {
    if (!this.state.executionPolicy) return;
    const decision = await this.state.executionPolicy.authorize(boundary, action);
    if (!decision.allowed) {
      throw new LarkServiceError('LARK_EXECUTION_POLICY_DENIED', decision.reason, 403, {
        policyCode: decision.code,
        boundary,
        integrationMode: this.state.executionPolicy.integrationMode,
      });
    }
  }

  async resolveSessionAgentName(config: StoredLarkConfig, sessionId: string) {
    return this.resolveAgentName(config, (await this.state.runtime.getSession(sessionId))?.agentId);
  }

  /** 执行宿主名不进持久化，每次渲染时重新解析：Agent 可能被改名或删除，卡上应显示当前的名字。 */
  async resolveAgentName(config: StoredLarkConfig, agentId = config.defaultAgentId) {
    try {
      return (await this.state.runtime.listAgents?.())?.find(agent => agent.id === agentId)?.name ?? agentId ?? 'Dutydeck';
    } catch (error) {
      this.state.log.warn({ error, agentId: agentId }, '读取 Agent 展示名失败，使用 Agent ID 渲染卡片');
      return agentId ?? 'Dutydeck';
    }
  }

  /**
   * 建工作区审批规则的人：规则对整个机器人生效，所以按机器人级身份判断，不看卡片所在群的群级角色。
   * 接入群管理的 Bot 只认机器人级管理员（不限定群的 admin 角色）；
   * 非托管 Bot 没有管理员角色，只认部署时配置的非空访问白名单里的人，白名单为空时谁都不能建。
   */
  async authorizeWorkspaceRule(record: LarkInteraction, actor: string) {
    const config = await readLarkConfig(this.state.workflowOptions.store, record.appId);
    if (!config?.listening) return false;
    const botAdmin = await this.state.groupManager?.botAdmin(config.appId, actor);
    if (botAdmin !== undefined) return botAdmin;
    return larkTaskAgentAllowlistConfigured(config) && await this.isStaticOperatorAllowed(config, actor, record.event.chatId);
  }

  /**
   * 修改本群授权（/grant、/revoke）的鉴权。
   *
   * - 托管群：先按 grant.create / grant.revoke 策略动作判定（owner 或 admin 角色）。
   *   本部署形态下 admin 角色只能由安装管理员在 Web 授予，因此未通过时回落到与 /repair
   *   同一道安装级门（high_risk.execute）——改「谁能使唤机器人」至少和跑一条高风险命令同级。
   * - 非托管群：回落部署级静态白名单，与该形态下其他管理动作口径一致。
   */
  async isGrantOperatorAllowed(config: StoredLarkConfig, operatorOpenId: string | undefined, chatId: string, action: PolicyAction): Promise<boolean> {
    if (!operatorOpenId) return false;
    const decision = await this.state.groupManager?.authorize(config.appId, chatId, operatorOpenId, action);
    if (decision?.allowed) return true;
    return this.isInstallationOperatorAllowed(config, operatorOpenId, chatId);
  }

  /**
   * 卡片操作人的访问权限校验，与 runTurn 中「谁可以使用 Agent」的配置保持一致：
   * - 未配置白名单时所有人均可操作
   * - 配置了 allowedUsers 时按 openId 匹配
   * - 仅配置 allowedEmails 时拉取操作人邮箱匹配
   */
  async isTaskOperatorAllowed(config: StoredLarkConfig, event: LarkMessageEvent, target: { id: string; sessionId: string }, action: PolicyAction = 'run.interrupt') {
    const requester = (await this.larkTaskOrigin(config, event.chatId, target))?.requester;
    // Historical records without a requester cannot establish own_runs authority.
    if (config.managedGroup && !requester) return false;
    return this.isOperatorAllowed(config, event.senderOpenId, event.chatId, target.sessionId, requester, action);
  }

  /**
   * 一轮 runtime 任务在飞书这边的发起人、标题与开始时间：内存里的任务优先，重启后从本群的卡片映射读。
   * 都找不到时返回 undefined（历史记录，或不是从飞书消息派发的任务）。
   */
  async larkTaskOrigin(config: StoredLarkConfig, chatId: string, target: { id: string; sessionId: string }): Promise<{ requester?: string; title: string; startedAt?: number; confirmation?: boolean } | undefined> {
    const live = [...this.state.tasks.values()].find(task => task.runtimeTaskId === target.id && task.sessionId === target.sessionId
      && task.config.appId === config.appId && task.event.chatId === chatId);
    if (live?.event.senderOpenId) return { requester: live.event.senderOpenId, title: this.taskTitle(live, live.prompt, config), startedAt: live.startedAt,
      ...(config.adhdMode === true && live.id.startsWith('confirmation_') ? { confirmation: true } : {}) };
    for (const mapping of await this.state.cardMappings.list(larkCardChannel(config.appId))) {
      if (mapping.sessionId !== target.sessionId) continue;
      const saved = parseCardTask(mapping.extra ?? '{}');
      if (saved.app_id === config.appId && saved.chat_id === chatId && saved.runtime_task_id === target.id) {
        return { requester: saved.sender_open_id, title: saved.task_name, startedAt: saved.started_at,
          ...(config.adhdMode === true && mapping.externalId.startsWith('confirmation_') ? { confirmation: true } : {}) };
      }
    }
    return live ? { title: this.taskTitle(live, live.prompt, config), startedAt: live.startedAt } : undefined;
  }

  /**
   * 「只有发起人和管理员能……」的拒绝说明：写真实原因和本轮发起人（不 @）。显示名只取机器人配置里登记过的成员名，
   * 查不到就只写「本轮发起人」，不为此另查通讯录（名单里没填名字时存的是 open_id 本身，不算显示名）。中断类的拒绝另外说明部署者还能在 Web 上停。
   */
  requesterOnlyReason(config: StoredLarkConfig, requesterOpenId: string | undefined, operation: string, interrupting = false) {
    const name = [...config.allowedUsers ?? [], ...config.highRiskAllowedUsers ?? []].find(user => user.openId === requesterOpenId && user.name?.trim() && user.name.trim() !== requesterOpenId)?.name?.trim();
    return `只有本轮发起人${name ? ` ${escapeLarkPromptEcho(larkCommandEcho(name, 40))} ` : ''}和管理员能${operation}。${interrupting ? '部署者可在 Web 停止。' : ''}`;
  }

  /** action 默认 run.interrupt（既有口径）；队列操作传 queue.cancel / queue.promote，走同一套判定。 */
  async isOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string, sessionId?: string, taskRequesterOpenId?: string, action: PolicyAction = 'run.interrupt'): Promise<boolean> {
    if (this.state.groupManager && chatId) {
      const decision = await this.state.groupManager.authorize(config.appId, chatId, operatorOpenId, action, sessionId, { taskRequesterOpenId });
      if (decision) return decision.allowed;
      const admin = action === 'channel_bot.update' && operatorOpenId ? await this.state.groupManager.settingsAdmin(config.appId, operatorOpenId) : undefined;
      if (admin !== undefined) return admin;
    }
    return this.isStaticOperatorAllowed(config, operatorOpenId, chatId);
  }

  /** 中断按钮仅允许任务发起人或管理员；可使用机器人、can_operate 均不代表管理员。 */
  async isInterruptOperatorAllowed(config: StoredLarkConfig, operatorOpenId: string | undefined, chatId: string, sessionId: string | undefined, taskRequesterOpenId: string | undefined): Promise<boolean> {
    if (!operatorOpenId) return false;
    const isRequester = operatorOpenId === taskRequesterOpenId;
    const decision = await this.state.groupManager?.authorize(config.appId, chatId, operatorOpenId, 'run.interrupt', sessionId, { taskRequesterOpenId });
    if (decision) return decision.allowed && (isRequester || decision.source === 'owner' || decision.source === 'admin');
    return isRequester && await this.isStaticOperatorAllowed(config, operatorOpenId, chatId);
  }

  /**
   * 部署级静态白名单口径（不经过托管群策略）：allowedUsers/allowedEmails/allowedBots。
   * 未配置任何白名单时维持「不限制」的既有默认；bot 身份（230001）按 peer bot 门处理。
   */
  async isStaticOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string): Promise<boolean> {
    if (chatId && (await this.state.groupManager?.externalStatus(config, chatId))?.denied) return false;
    const allowedUsers = config.allowedUsers ?? [];
    const allowedEmails = config.allowedEmails ?? [];
    const allowedBots = config.allowedBots ?? [];
    const peerBotsAllowed = config.peerBotsAllowed !== false;
    const accessRestricted = allowedUsers.length > 0 || allowedEmails.length > 0;
    if (!accessRestricted) return true;
    if (!operatorOpenId) return false;
    if (allowedUsers.some(user => user.openId === operatorOpenId)) return true;
    if (allowedBots.some(bot => bot.openId === operatorOpenId)) return true;
    try {
      const emails = await this.state.service.getUserEmails(operatorOpenId);
      return emails.some(email => allowedEmails.includes(email));
    } catch (error) {
      // 通讯录 API 找不到该 open_id 对应的用户（Feishu 错误码 230001），
      // 说明操作人是机器人——bot 不在企业通讯录中。
      // 白名单为"所有人"时已在上方放行；白名单受限则需校验是否为 peer bot 或已加入机器人白名单。
      const upstreamCode = error instanceof LarkServiceError ? error.upstreamCode : undefined;
      if (upstreamCode === 230001) {
        return Boolean(peerBotsAllowed && config.groupToolsEnabled && chatId && await this.state.peerBotAuthorized?.(chatId, operatorOpenId));
      }
      this.state.log.warn({ error, operatorOpenId, upstreamCode }, '获取卡片操作人邮箱失败，按无权限处理');
      return false;
    }
  }

  /**
   * 受信机器人：发送人是机器人、不是本机器人自己，且在本机器人的 allowedBots 里，或是本实例托管、
   * 在本群开了群工具的同伴（与上面的 peer bot 门同口径）。命令和群参与判定都用这一个判断。
   * 没配成员名单时「任何机器人都能访问」的放行不算受信；查同伴失败按不受信处理。
   */
  async isTrustedBot(config: StoredLarkConfig, event: Pick<LarkMessageEvent, 'senderType' | 'senderOpenId' | 'chatId'>): Promise<boolean> {
    const openId = event.senderOpenId;
    if (!isBotSenderType(event.senderType) || !openId || openId === this.state.botOpenId) return false;
    if ((config.allowedBots ?? []).some(bot => bot.openId === openId)) return true;
    if (config.peerBotsAllowed === false || !config.groupToolsEnabled) return false;
    return await this.state.peerBotAuthorized?.(event.chatId, openId).catch(error => {
      this.state.log.warn({ error, chatId: event.chatId, senderOpenId: openId }, '核对同伴机器人失败，按不受信处理');
      return false;
    }) ?? false;
  }

  async botTaskAllowed(config: StoredLarkConfig, event: Pick<LarkMessageEvent, 'senderOpenId' | 'chatId'>): Promise<boolean> {
    const peer = Boolean(config.groupToolsEnabled && event.senderOpenId && await this.state.peerBotAuthorized?.(event.chatId, event.senderOpenId));
    return Boolean(config.managedGroup || !(config.allowedUsers?.length || config.allowedEmails?.length)
      || (config.peerBotsAllowed !== false && peer) || config.allowedBots?.some(bot => bot.openId === event.senderOpenId));
  }

  /**
   * 安装级管理动作（当前仅 /repair 发布飞书应用版本，不可撤销、作用于整个应用而非单个任务）
   * 的鉴权。绝不能复用 run.interrupt 的 own_runs 语义：托管群开放模式下任何能发言的成员
   * 都有「操作本人任务」权，但那不构成发布应用的授权。
   *
   * - 托管群：必须通过 high_risk.execute 门（安装 owner，或被显式授予 highRisk 角色）；
   *   普通 can_talk / own_runs 成员拒绝，即使静态白名单为空。
   * - 非托管群（策略无绑定、authorize 返回 undefined）：回落部署级静态白名单，
   *   与该部署形态下任务操作的既有口径一致。
   */
  private async isInstallationOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string): Promise<boolean> {
    if (!operatorOpenId) return false;
    if (this.state.groupManager && chatId) {
      const decision = await this.state.groupManager.authorize(config.appId, chatId, operatorOpenId, 'high_risk.execute');
      if (decision) return decision.allowed;
    }
    return this.isStaticOperatorAllowed(config, operatorOpenId, chatId);
  }

  /**
   * /repair 操作的鉴权：
   * - 托管群：groupManager.authorize(..., 'high_risk.execute') 有明确结论时沿用；
   * - 其它情况（非托管群或无策略绑定）：仅当部署级静态白名单非空且操作人在白名单中时才允许。
   */
  async isRepairOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string): Promise<{ allowed: boolean; reason?: 'managed_group_denied' | 'unconfigured' | 'unauthorized' }> {
    if (!operatorOpenId) return { allowed: false, reason: 'unauthorized' };
    if (this.state.groupManager && chatId) {
      const decision = await this.state.groupManager.authorize(config.appId, chatId, operatorOpenId, 'high_risk.execute');
      if (decision) return { allowed: decision.allowed, reason: decision.allowed ? undefined : 'managed_group_denied' };
    }
    const allowedUsers = config.allowedUsers ?? [];
    const allowedEmails = config.allowedEmails ?? [];
    const accessRestricted = allowedUsers.length > 0 || allowedEmails.length > 0;
    if (!accessRestricted) return { allowed: false, reason: 'unconfigured' };
    const allowed = await this.isStaticOperatorAllowed(config, operatorOpenId, chatId);
    return { allowed, reason: allowed ? undefined : 'unauthorized' };
  }

  private readonly acknowledgements = new Map<NonNullable<LarkTask['acknowledgement']>, LarkMessageEvent>();
  private readonly acknowledgementFlights = new Map<string, Promise<void>>();

  /** 原接收点立即启动反馈；同消息的首卡重试等待旧反馈收敛，不阻塞路由或派发。 */
  beginAcknowledgementReaction(event: LarkMessageEvent): NonNullable<LarkTask['acknowledgement']> {
    const acknowledgement: NonNullable<LarkTask['acknowledgement']> = { clearRequested: false };
    this.acknowledgements.set(acknowledgement, event);
    const previous = this.acknowledgementFlights.get(event.messageId);
    // This object belongs to this inbound message, including results arriving after its task was removed.
    const pending = (async () => {
      try {
        // A first-card retry can reuse the same message and platform reaction ID.
        // Finish the previous add/late cleanup before posting its replacement.
        if (previous) await previous;
        if (acknowledgement.clearRequested || this.state.stopped) {
          await this.clearAcknowledgementReaction({ event, acknowledgement });
          return;
        }
        acknowledgement.reactionId = (await this.state.service.addReaction(larkMessageAnchor(event), ACKNOWLEDGEMENT_REACTION_EMOJI)).reactionId;
        if (acknowledgement.clearRequested || this.state.stopped) await this.clearAcknowledgementReaction({ event, acknowledgement });
      } catch (error) { this.state.log.warn({ error, messageId: event.messageId }, '发送飞书确认表情失败，继续处理消息'); }
    })();
    this.acknowledgementFlights.set(event.messageId, pending);
    void pending.then(() => { if (this.acknowledgementFlights.get(event.messageId) === pending) this.acknowledgementFlights.delete(event.messageId); });
    return acknowledgement;
  }

  /** 进度/失败回执送达后撤销；静默时保留到终态。先登记清理意图，再幂等删除已知 ID。 */
  async clearAcknowledgementReaction(task: Pick<LarkTask, 'event' | 'acknowledgement'>) {
    if (task.acknowledgement) {
      task.acknowledgement.clearRequested = true;
      this.acknowledgements.delete(task.acknowledgement);
    }
    const reactionId = task.acknowledgement?.reactionId;
    if (task.acknowledgement) task.acknowledgement.reactionId = undefined;
    if (!reactionId) return;
    try { await this.state.service.deleteReaction(larkMessageAnchor(task.event), reactionId); }
    catch (error) { this.state.log.warn({ error, messageId: task.event.messageId, reactionId }, '撤销飞书确认表情失败'); }
  }

  pushTaskError(task: LarkTask, message: string) {
    task.events.push({
      id: `lark-action-error-${task.id}-${Date.now()}`,
      sessionId: task.sessionId ?? '',
      sequence: Number.MAX_SAFE_INTEGER,
      type: 'error',
      timestamp: new Date().toISOString(),
      data: { message }
    });
  }

  /** 他人发起的任务与取消、重试他人任务同一口径：60 秒内再点一次同一按钮才执行。 */
  foreignActionConfirmed(operatorOpenId: string, requesterOpenId: string | undefined, target: string) {
    if (!requesterOpenId || operatorOpenId === requesterOpenId) return true;
    const now = Date.now();
    for (const [key, expiresAt] of this.state.foreignActionConfirmations) {
      if (expiresAt <= now) this.state.foreignActionConfirmations.delete(key);
    }
    const confirmationKey = `${operatorOpenId}|${target}`;
    if ((this.state.foreignActionConfirmations.get(confirmationKey) ?? 0) > now) {
      this.state.foreignActionConfirmations.delete(confirmationKey);
      return true;
    }
    this.state.foreignActionConfirmations.set(confirmationKey, now + 60_000);
    return false;
  }

  stop() {
    this.state.stopped = true;
    for (const [acknowledgement, event] of this.acknowledgements) void this.clearAcknowledgementReaction({ event, acknowledgement });
    for (const task of this.state.tasks.values()) {
      task.contextReadAbort?.abort(new DOMException('Lark coordinator is stopped', 'AbortError'));
      void this.clearAcknowledgementReaction(task);
    }
    this.workflows.close();
    for (const cleanup of this.state.turnCleanups) cleanup();
    if (this.state.reconcileTimer) clearTimeout(this.state.reconcileTimer);
    this.state.reconcileTimer = undefined;
    if (this.state.taskAgentTimer) clearTimeout(this.state.taskAgentTimer);
    this.state.taskAgentTimer = undefined;
    this.state.reconcileConfig = undefined;
    this.state.groups.clear();
    this.state.tasks.clear();
    this.state.handledMessages.clear();
  }
}
