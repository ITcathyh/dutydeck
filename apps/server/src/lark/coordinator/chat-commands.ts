import type { CoordinatorState } from './state.js';
import type { CommandServices, ButtonServices } from '../handlers/service-context.js';
import type { ButtonResult, ButtonSource } from '../handlers/button-context.js';
import { storedButtons } from '../handlers/stored-buttons.js';
import { taskButtons } from '../handlers/task-buttons.js';
import { resolveCallback } from '../handlers/callbacks.js';
import { turnDecisionKey } from './recovery-decision.js';
import { larkFailureText } from '../cards/group-failure.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { createHash } from 'node:crypto';
import { describeLarkTaskRecovery, larkContinuePrompt } from './task-recovery.js';
import { earliestTask } from '../../tasks/earliest-task.js';
import { formatUnknownTaskTime as deadlineText } from '../../tasks/resolution.js';
import { isRunnable } from '../../ci/common.js';
import { parseLarkSourceId, type Session } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { larkExecutionIdentity, larkPermissionMode, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../api/client.js';
import { type LarkCardElement } from '../cards/renderer-errors.js';
import { accountQuotaLine } from '../../usage/accounts.js';
import { larkResultDeliveryIssues } from '../delivery/reconciler.js';
import { larkSessionDetailUrl } from '../cards/detail-link.js';
import { clock } from '../context/group-task-context.js';
import { isLarkCardActionAvailable, parseLarkCardActionValue } from '../../bots/card/card-actions.js';
import { roleBoundaryStatusLine } from './category-approvers.js';
import { larkAgentAvailabilityLine, larkCommandCapabilities, larkCommandEcho, larkHelpCardTitle, parseSlashCommand, routeLarkCommand, type LarkCommandRoute } from '../commands/commands.js';
import { expandLarkPluginCommand, larkPluginCommandHelp, resolveLarkPluginQuery, callLarkPluginQuery, pluginQueryReplyText } from '../commands/plugin-commands.js';
import { escapeLarkPromptEcho } from './queue-summary.js';
import { larkTaskAgentGuid } from '../inbox/task-agent.js';
import { renderRepairResultCard, runOpenPlatformRepair } from './repair.js';
import { connectLarkOpenPlatformSession } from '../open-platform/session.js';
import { sameWorkspace } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkGroup, LarkTask, PersistedLarkCardTask } from './coordinator.js';
import { parseCardTask, parseOptionalCardTask } from './persisted-card-task.js';
import { type LarkCommandPrompt, larkCardChannel, type LarkRelaunchClaim, larkTaskTitle, sendTaskCard } from './core.js';
import type { LarkBotResponseGate, LarkCommandReceipts, IntakeDependencies } from './inbound.js';
import type { LarkWorkflowRoutes } from './workflow-route.js';
import type { LarkCoordinatorInbound } from './inbound.js';
import type { LarkInboundStartup } from './inbound-startup.js';

// 飞书消息协调器 · 入站唤醒：入站消息与卡片回调的入口和路由、聊天命令与 /status、
// 工作流与问答回复、群参与认领，以及飞书任务的认领。

/** 私信里的登录卡：一句说明、链接按钮、一句使用限制。登录链接只出现在这张卡上。 */
const larkDetailLoginElements = (url: string): LarkCardElement[] => [
  { tag: 'markdown', content: '点击下方按钮登录 Dutydeck Web，并打开这个任务的会话页。', margin: '0px' },
  { tag: 'button', text: { tag: 'plain_text', content: '打开任务详情' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: url }], margin: '0px' },
  { tag: 'markdown', content: "<font color='grey'>10 分钟内有效、只能用一次，不要转发。</font>", text_size: 'notation', margin: '0px' }
];

/** 私信里的只读详情卡：和新卡页脚「查看详情」是同一个分享链接 */
const larkSessionShareElements = (url: string): LarkCardElement[] => [
  { tag: 'markdown', content: '点击下方按钮打开这个任务的只读详情页，不用登录。', margin: '0px' },
  { tag: 'button', text: { tag: 'plain_text', content: '打开任务详情' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: url }], margin: '0px' },
  { tag: 'markdown', content: "<font color='grey'>只能查看这一个任务；管理员轮换分享密钥后失效。</font>", text_size: 'notation', margin: '0px' }
];

const larkExecutionIdentityLine = () =>
  `**执行身份**：\`${larkCommandEcho(larkExecutionIdentity(), 128)}\`（部署这台 Dutydeck 的系统账号）。任务以它运行，能用到它的文件、凭据与网络；独立工作目录只隔离可写目录，不隔离这些。`;

const groupExecutionBoundary = 'Agent 使用部署环境的访问权限。独立工作区只隔离工作目录。需要了解详细环境，请联系管理员。';

function groupWorkspaceStatus(config: StoredLarkConfig, session?: Session) {
  const directory = session?.workspaceSourceCwd ?? session?.cwd ?? config.workspace;
  const alias = directory && Object.entries(config.workspaceAliases ?? {}).find(([name, path]) =>
    /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(name) && sameWorkspace(directory, path))?.[0];
  const mode = session?.workspaceMode === 'worktree' ? '（独立工作区）' : session ? '（共享工作区）' : '';
  return `**工作区**：${alias || '当前工作区'}${mode}`;
}

/** C2：机器人话题里的短控制语。 */
const larkControlPhrases = new Map<string, 'continue' | 'stop' | 'restart'>([
  ['继续', 'continue'], ['接着做', 'continue'], ['接着来', 'continue'],
  ['停', 'stop'], ['停一下', 'stop'], ['先停', 'stop'], ['别做了', 'stop'], ['停止', 'stop'],
  ['重来', 'restart'], ['重新做', 'restart'], ['再来一次', 'restart']
]);

/** 去掉 @、空白和标点后整条消息（不超过 6 个字）就是一句控制语时返回它的意图，否则是普通消息。 */
export function larkControlPhrase(prompt: string) {
  const text = prompt.replace(/@\S+/g, '').replace(/[\s\p{P}\p{S}]/gu, '');
  return text.length <= 6 ? larkControlPhrases.get(text) : undefined;
}

type ChatCommandReply = (taskName: string, markdown: string, options?: { elements?: LarkCardElement[]; failed?: boolean }) => Promise<{ messageId: string } | undefined>;

const larkForkStatusLabels: Record<string, string> = {
  queued: '排队中', running: '进行中', completed: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消', reconcile_required: '需要核对'
};

export class LarkChatCommands {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: IntakeDependencies,
    private readonly calls:
      & Pick<LarkWorkflowRoutes, 'workflowReply' | 'taskDashboard'>
      & Pick<LarkCoordinatorInbound, 'cancelUndeliveredRetries' | 'handle'>
      & Pick<LarkInboundStartup, 'approvals'>
  ) {}

  /** 卡片「重试」正在认领的任务（task.id）。 */
  private readonly retryInFlight = new Set<string>();
  private readonly privateTaskDashboardRefreshes = new Map<string, (isCurrent: () => boolean) => Promise<void>>();
  private readonly taskAnswerSubmissions = new Set<string>();

  private queuePrivateTaskDashboard(appId: string, messageId: string, refresh: (isCurrent: () => boolean) => Promise<void>) {
    const key = `${appId}:${messageId}`;
    const running = this.privateTaskDashboardRefreshes.has(key);
    this.privateTaskDashboardRefreshes.set(key, refresh);
    // Let the callback return its receipt before starting any Feishu reads.
    if (!running) setImmediate(() => { void this.refreshPrivateTaskDashboard(appId, key); });
  }

  private async refreshPrivateTaskDashboard(appId: string, key: string) {
    while (!this.state.stopped && this.state.reconcileConfig?.appId === appId) {
      const refresh = this.privateTaskDashboardRefreshes.get(key);
      if (!refresh) break;
      const isCurrent = () => !this.state.stopped && this.state.reconcileConfig?.appId === appId
        && this.privateTaskDashboardRefreshes.get(key) === refresh;
      // A superseded render may skip PATCH. If its PATCH has already started,
      // let it settle before sending the latest requested frame to the same card.
      try { await refresh(isCurrent); }
      catch (error) {
        if (isCurrent() && !(error instanceof LarkServiceError && error.code === 'LARK_WRITE_OBSOLETE')) {
          this.state.log.warn({ error }, '后台刷新私聊任务列表失败');
        }
      }
      if (this.privateTaskDashboardRefreshes.get(key) === refresh) break;
    }
    this.privateTaskDashboardRefreshes.delete(key);
  }

  /**
   * 聊天内斜杠命令路由。
   *
   * 返回值：
   * - `'handled'`  —— 命令已自行回执（/help、拒绝、不可用、已执行），调用方直接结束
   * - `string`     —— 未识别的 /xxx，已归一化为普通文字，调用方用它继续建任务
   * - `undefined`  —— 不是命令，调用方按原流程继续
   *
   * 权限沿用既有白名单机制（isOperatorAllowed），不新造权限系统；
   * 能力则从真实 runtime 探测，缺能力的命令只会收敛成 unavailable 回执，不会产生 intent。
   */
  /** /help 首屏与翻页回调重建同一能力屏，两处口径必须一致，集中在此。 */
  larkRouteCapabilities() {
    return {
      ...larkCommandCapabilities(this.state.runtime),
      // 只有 automation 不算可用：至少装了一个 CI 插件，否则 /ci 回「未配置」。
      ci: Boolean(this.state.workflowOptions.automation?.ciConfigured),
      pr: Boolean(this.state.workflowOptions.automation?.pullRequests?.availability().available),
      schedule: Boolean(this.state.workflowOptions.automation),
      work: Boolean(this.state.workflowOptions.workbench),
      tasks: Boolean(this.state.runtime.getTasks),
      answer: Boolean(this.state.workflowOptions.broker),
      approval: true,
      memory: Boolean(this.state.workflowOptions.memory),
      groupPolicy: Boolean(this.state.groupManager),
      plan: true,
      node: Boolean(this.state.workflowOptions.nodeTasks)
    };
  }

  async routeChatCommand(
    event: LarkMessageEvent,
    config: StoredLarkConfig,
    prompt: string,
    group: LarkGroup,
    scopeId: string,
    acknowledgement?: LarkTask['acknowledgement'],
    receipts?: LarkCommandReceipts,
    allowBotResponse?: LarkBotResponseGate,
    capturedDirect = false
  ): Promise<'handled' | string | LarkCommandPrompt | undefined> {
    // 插件命令展开成 prompt 模板后照普通请求处理（授权与建任务都不变）；内置命令名在安装时已拒绝。
    const pluginScope = { botAppId: config.appId, ...(config.workspace ? { cwd: config.workspace } : {}) };
    const query = resolveLarkPluginQuery(prompt, pluginScope);
    if (query) {
      const senderOpenId = event.senderOpenId;
      const botOpenId = this.state.botOpenId;
      const directSource = !event.scenario && !event.replyKey && !event.replyMessageId && !larkTaskAgentGuid(event.messageId);
      const botQuery = Boolean(capturedDirect && directSource && botOpenId && event.chatType === 'group' && event.messageId.startsWith('om_')
        && isBotSenderType(event.senderType) && senderOpenId?.startsWith('ou_') && senderOpenId !== botOpenId
        && event.mentions.some(mention => mention.openId === botOpenId));
      if (allowBotResponse && !await allowBotResponse(botQuery ? undefined : { reason: 'command_rejected', detail: '插件查询没有经确认的入站身份。' })) return 'handled';
      // A durable command claim already exists before routing. Never fall through to an Agent on failure.
      try {
        if (!directSource || (event.senderType !== 'user' && !botQuery) || !senderOpenId || senderOpenId === botOpenId) throw new Error('PLUGIN_COMMAND_IDENTITY_REQUIRED');
        const claim = await this.parts.core.inbox.lookup(config.appId, event.messageId);
        if (claim?.state !== 'command' || claim.event.chatId !== event.chatId || claim.event.senderOpenId !== senderOpenId
          || claim.event.senderType !== event.senderType) throw new Error('PLUGIN_COMMAND_CLAIM_REQUIRED');
        const revision = config.revision;
        const assertCurrent = async () => {
          const current = await readLarkConfig(this.state.workflowOptions.store, config.appId);
          if (this.state.stopped || !current?.listening || current.revision !== revision || !await this.parts.core.currentAccess(current, event.chatId, event.chatType, senderOpenId, 'task.view_result')) throw new Error('PLUGIN_COMMAND_AUTHORITY_CHANGED');
        };
        await callLarkPluginQuery(query, { identity: {
          kind: 'command', eventId: event.messageId, channel: 'lark', botAppId: config.appId, chatId: event.chatId,
          actor: { kind: 'channel', appId: config.appId, id: senderOpenId }, cwd: config.workspace ?? '', workspaceRoot: config.workspace ?? ''
        }, assertCurrent, botQuery }, async (output, beforeSend) => {
          // Render as literal text, never plugin-provided card elements or a redirectable delivery target.
          const rawText = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
          // Keep one bounded delivery (including JSON escaping), without partial-result replay.
          const text = pluginQueryReplyText(rawText);
          await this.state.service.sendText({ chatId: event.chatId, text, idempotencyKey: `plugin_query_${createHash('sha256').update(`${config.appId}:${event.messageId}`).digest('hex').slice(0, 32)}`, beforeSend });
        });
      } catch {
        this.state.log.warn({ messageId: event.messageId, code: 'PLUGIN_COMMAND_FAILED' }, '插件查询未返回结果');
        if (!this.state.stopped) await this.calls.workflowReply(event, config, '插件查询未返回结果：请检查查询参数、插件绑定和读取授权。Agent 未启动；本条消息不会自动重试。', { failed: true });
      }
      return 'handled';
    }
    const pluginPrompt = expandLarkPluginCommand(prompt, pluginScope);
    if (pluginPrompt !== undefined) return pluginPrompt;
    if (!parseSlashCommand(prompt)) return undefined;
    const botSender = isBotSenderType(event.senderType);
    const allowlisted = await this.commandAllowlisted(config, event.chatType, event.chatId, event.senderOpenId, group.sessionId);
    const pluginCommands = larkPluginCommandHelp(pluginScope);
    const route = routeLarkCommand(prompt, {
      capabilities: this.larkRouteCapabilities(),
      operator: { kind: botSender ? 'bot' : 'user', allowlisted, ...(botSender ? { trusted: await this.parts.core.isTrustedBot(config, event) } : {}) },
      ...(pluginCommands.length ? { pluginCommands } : {})
    });
    if (route.kind === 'not_a_command') return undefined;
    // 未识别命令交回主流程当普通请求处理，命令层已做归一化防止再被当成内置命令。
    // S3：近似匹配时 suggestion 随对象带回，只上卡面，promptText 仍是唯一进 agent 的原文。
    if (route.kind === 'unknown_command') {
      return route.suggestion ? { prompt: route.promptText, suggestion: route.suggestion } : route.promptText;
    }
    const refusal = route.kind === 'denied' || route.kind === 'unavailable' ? route.reason : route.kind === 'correction' ? route.text : undefined;
    if (allowBotResponse && !await allowBotResponse(refusal ? { reason: 'command_rejected', detail: refusal } : undefined)) return 'handled';

    // 命令回执一律是只读卡片：它不是任务，没有进度可承诺，也不该提供操作按钮。
    const replyCard = async (
      taskName: string,
      markdown: string,
      options: { elements?: LarkCardElement[]; failed?: boolean } = {}
    ) => {
      if (receipts?.notice) {
        markdown = `${receipts.notice}\n\n${markdown}`;
        if (options.elements?.length) options = { ...options, elements: [{ tag: 'markdown', content: receipts.notice }, ...options.elements] };
      }
      receipts?.cards.push({ title: taskName, markdown, failed: options.failed === true, ...(options.elements?.length ? { elements: options.elements } : {}) });
      if (receipts?.capture) return undefined;
      const card = await sendTaskCard(this.state.service, event, {
        state: options.failed ? 'failed' : 'completed', readOnly: true, retryable: false,
        taskId: event.messageId, taskName,
        markdown,
        ...(options.elements?.length ? { elements: options.elements } : {}),
        idempotencyKey: `cmd_${route.command}_${event.replyKey ?? event.messageId}`.slice(0, 50),
        ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
      }, this.state.log).catch(error => { this.state.log.error({ error, messageId: event.messageId, command: route.command }, '发送飞书命令回执失败'); if (receipts) receipts.deliveryFailed = true; return undefined; });
      // reaction 是「请求已接入」的回执，命令回执落地后必须撤销，避免两个状态并存。
      await this.parts.core.clearAcknowledgementReaction({ event, acknowledgement });
      return card;
    };

    if (route.kind === 'correction') {
      await replyCard('命令未执行', route.text);
      return 'handled';
    }
    if (route.kind === 'reply') {
      await replyCard(larkHelpCardTitle, route.text, { elements: route.elements });
      return 'handled';
    }
    if (route.kind === 'denied' || route.kind === 'unavailable') {
      const record = await this.parts.core.inbox.lookup(config.appId, event.messageId);
      if (record) await this.parts.core.inbox.update(record, { reason: 'command_rejected', detail: route.reason.slice(0, 500) });
      await replyCard(`/${route.command} 未执行`, route.reason, { failed: true });
      this.state.log.info({ messageId: event.messageId, command: route.command, kind: route.kind }, '飞书命令未执行');
      return 'handled';
    }
    return await this.executeChatCommandIntent(route, event, config, group, scopeId, replyCard, acknowledgement);
  }

  /**
   * C2：机器人自己的话题里（已有会话）的短控制语。返回 'handled' 表示已回执；返回请求表示接着走建任务链路
   * （授权、风险检查照常）；undefined 表示当普通消息。
   * - 停：同 /cancel。
   * - 继续：前面有结果未知、挡着话题的一轮，就按没做完处理，在原对话接着做；上一轮被中断、无进展超时停下或被自动结束的，
   *   也在原对话接着做。Agent 收到的是按原因写的接续说明，不是原请求。其余当普通消息。
   * - 重来：停在结果未知、等人选的那一轮同卡上「重新执行」（只限发起人本人）；上一轮失败、中断或取消同 /retry。其余当普通消息。
   */
  async routeControlPhrase(kind: 'continue' | 'stop' | 'restart', event: LarkMessageEvent, config: StoredLarkConfig, prompt: string,
    group: LarkGroup, scopeId: string, acknowledgement?: LarkTask['acknowledgement'], allowBotResponse?: LarkBotResponseGate): Promise<'handled' | LarkCommandPrompt | undefined> {
    const boundSessionId = group.sessionId && !group.retiredSessionIds?.has(group.sessionId) ? group.sessionId : undefined;
    const sessionId = boundSessionId ?? (await this.parts.routing.findScopeSession(config, event, scopeId, group).catch(() => undefined))?.id;
    // 首轮还没建出会话时，准备中的请求只能靠「停」叫住：有这样的请求就按 /cancel 处理，不把「停」建成一条新请求。
    if (kind === 'stop' && (sessionId || [...this.state.tasks.values()].some(task => task.group === group && !task.cancelRequested && (task.quotaSwitch || this.parts.runner.preparingTurn(task))))) {
      return await this.routeChatCommand(event, config, '/cancel', group, scopeId, acknowledgement, undefined, allowBotResponse) === 'handled' ? 'handled' : undefined;
    }
    if (!sessionId || !this.state.runtime.getTasks) return undefined;
    const confirm = (text: string) => this.state.service.replyText({ messageId: larkMessageAnchor(event), ...(event.threadId?.trim() ? { replyInThread: true } : {}),
      text, idempotencyKey: `control_${event.messageId}`.slice(0, 50) }).catch(error => this.state.log.warn({ error, messageId: event.messageId }, '控制语回执发送失败'));
    try {
      const tasks = await this.state.runtime.getTasks(sessionId);
      const unresolved = await this.parts.reconcile.unresolvedTurns(sessionId);
      const last = tasks.at(-1);
      if (kind === 'continue') {
        if (unresolved.length) {
          if (!await this.parts.core.isOperatorAllowed(config, event.senderOpenId, event.chatId, sessionId)) return undefined;
          if (allowBotResponse && !await allowBotResponse()) return 'handled';
          let cause = {};
          for (const task of unresolved) cause = await this.parts.reconcile.closeUnresolvedTurn(config, sessionId, task.id);
          await confirm('好，上一轮按没做完处理，接着在原对话里做。');
          return { prompt, materialPrompt: larkContinuePrompt(cause) };
        }
        if (!last || !['failed', 'interrupted'].includes(last.status)) return undefined;
        const cause = await this.parts.reconcile.runtimeTaskContinueCause(config.appId, last);
        if (last.status === 'failed' && !cause) return undefined;
        if (allowBotResponse && !await allowBotResponse()) return 'handled';
        await confirm('好，接着上一轮做。');
        return { prompt, materialPrompt: larkContinuePrompt(cause ?? {}) };
      }
      if (unresolved.length) {
        const { mapping, saved } = await this.parts.reconcile.cardTaskFor(config.appId, sessionId, unresolved.at(-1)!.id);
        if (!mapping || !saved?.card_message_id || saved.sender_open_id !== event.senderOpenId) return undefined;
        if (allowBotResponse && !await allowBotResponse()) return 'handled';
        const result = await this.parts.reconcile.interruptedTurnAction('replay_turn', mapping.externalId, saved.turn ?? 0, event.senderOpenId, { messageId: saved.card_message_id, chatId: saved.chat_id });
        if (result.type !== 'success') return undefined;
        await confirm('好，重新执行上一条请求。');
        await this.parts.core.clearAcknowledgementReaction({ event, acknowledgement });
        return 'handled';
      }
      if (!last || !['failed', 'interrupted', 'cancelled'].includes(last.status)) return undefined;
      const retry = await this.routeChatCommand(event, config, '/retry', group, scopeId, acknowledgement, undefined, allowBotResponse);
      if (retry === 'handled' || retry === undefined) return retry;
      await confirm('好，重新执行上一条请求。');
      return typeof retry === 'string' ? { prompt: retry } : retry;
    } catch (error) {
      // 读不到上一轮或那一轮还没停稳等原因收不了口：当普通消息排队，排队卡上会写清楚并给按钮。
      this.state.log.warn({ error, sessionId, kind }, '控制语未能按控制处理，按普通消息处理');
      return undefined;
    }
  }

  /**
   * 命令层白名单门：群聊按群策略的 task.view_result，策略缺席时与私聊一样按机器人白名单。
   * 聊天命令与结果卡上的删记忆按钮共用这一个判断，两处对同一个人不会给出不同答案。
   */
  private async commandAllowlisted(config: StoredLarkConfig, chatType: string, chatId: string, operatorOpenId: string | undefined, sessionId?: string) {
    const access = chatType === 'group' ? await this.state.groupManager?.authorize(config.appId, chatId, operatorOpenId, 'task.view_result') : undefined;
    return access?.allowed ?? await this.parts.core.isOperatorAllowed(config, operatorOpenId, chatId, sessionId);
  }

  private commandDependencies(): CommandServices {
    return {
      absorbQueuedTask: this.parts.runner.absorbQueuedTask.bind(this.parts.runner),
      botOpenId: this.state.botOpenId,
      cancelSessionQuotaResume: this.parts.reconcile.quotaResume.cancelForSession.bind(this.parts.reconcile.quotaResume),
      cancelPreparingTurns: this.parts.runner.cancelPreparingTurns.bind(this.parts.runner),
      cancelUndeliveredRetries: this.calls.cancelUndeliveredRetries.bind(this),
      cardMappings: this.state.cardMappings,
      clearAcknowledgementReaction: this.parts.core.clearAcknowledgementReaction.bind(this.parts.core),
      closedScopeSessions: this.parts.routing.closedScopeSessions.bind(this.parts.routing),
      currentTurnInterruptDenial: this.parts.runner.currentTurnInterruptDenial.bind(this.parts.runner),
      describeChatStatus: this.describeChatStatus.bind(this),
      groupManager: this.state.groupManager,
      groups: this.state.groups,
      handle: this.calls.handle.bind(this),
      handleAction: this.handleAction.bind(this),
      inbox: this.parts.core.inbox,
      isDeferredTask: this.parts.core.isDeferredTask.bind(this.parts.core),
      isGrantOperatorAllowed: this.parts.core.isGrantOperatorAllowed.bind(this.parts.core),
      isInterruptOperatorAllowed: this.parts.core.isInterruptOperatorAllowed.bind(this.parts.core),
      isOperatorAllowed: this.parts.core.isOperatorAllowed.bind(this.parts.core),
      isRepairOperatorAllowed: this.parts.core.isRepairOperatorAllowed.bind(this.parts.core),
      isStaticOperatorAllowed: this.parts.core.isStaticOperatorAllowed.bind(this.parts.core),
      isTaskOperatorAllowed: this.parts.core.isTaskOperatorAllowed.bind(this.parts.core),
      larkTaskOrigin: this.parts.core.larkTaskOrigin.bind(this.parts.core),
      log: this.state.log,
      memory: this.parts.core.memory,
      newSessionHandoff: this.parts.routing.newSessionHandoff.bind(this.parts.routing),
      pickRetryableRuntimeTask: this.parts.runner.pickRetryableRuntimeTask.bind(this.parts.runner),
      pinSwitchedSession: this.parts.routing.pinSwitchedSession.bind(this.parts.routing),
      preparingTurn: this.parts.runner.preparingTurn.bind(this.parts.runner),
      replyForkList: this.replyForkList.bind(this),
      requesterOnlyReason: this.parts.core.requesterOnlyReason.bind(this.parts.core),
      requireExecution: this.parts.core.requireExecution.bind(this.parts.core),
      restoreRetryPrompt: this.parts.runner.restoreRetryPrompt.bind(this.parts.runner),
      retireScopeSession: this.parts.routing.retireScopeSession.bind(this.parts.routing),
      runtime: this.state.runtime,
      service: this.state.service,
      sessionFor: this.parts.routing.sessionFor.bind(this.parts.routing),
      steerQueuedTurn: this.parts.runner.steerQueuedTurn.bind(this.parts.runner),
      taskDisplayPrompt: this.parts.core.taskDisplayPrompt.bind(this.parts.core),
      taskTitle: this.parts.core.taskTitle.bind(this.parts.core),
      tasks: this.state.tasks,
      validateNewSession: this.parts.routing.validateNewSession.bind(this.parts.routing),
      automation: this.state.workflowOptions.automation,
      memoryOptions: this.state.workflowOptions.memory,
      participation: this.state.workflowOptions.participation,
      nodeTasks: this.state.workflowOptions.nodeTasks,
      store: this.state.workflowOptions.store,
      usage: this.state.workflowOptions.usage,
      workbench: this.state.workflowOptions.workbench,
    };
  }

  /**
   * 执行已授权的命令意图。全部复用既有机制：
   * /status 读持久化会话与排队任务；/cancel 与 /retry 直接走 handleAction 的同源分支；
   * /new 结束当前上下文，让下一条消息重新建会话。
   *
   * 返回 `'handled'` 表示命令已自行回执；返回字符串表示命令之后还带着一条任务内容
   * （`/new 跑一遍回归`），调用方要用它继续走完整的建任务链路——授权、风险检查、
   * 附件处理、幂等、卡片与队列一个都不能少，绝不在命令分支里直接发 prompt。
   */
  private async executeChatCommandIntent(
    route: Extract<LarkCommandRoute, { kind: 'intent' }>,
    event: LarkMessageEvent,
    config: StoredLarkConfig,
    group: LarkGroup,
    scopeId: string,
    replyCard: (taskName: string, markdown: string, options?: { elements?: LarkCardElement[]; failed?: boolean }) => Promise<{ messageId: string } | undefined>,
    acknowledgement?: LarkTask['acknowledgement']
  ): Promise<'handled' | string | LarkCommandPrompt> {
    // 最近一轮任务：/cancel 与 /retry 需要它，按插入顺序取该 group 的最后一个任务。
    const latestTask = [...this.state.tasks.values()].reverse().find(task => task.group === group);

    try {
      // 命令与普通消息共用同一条会话定位：内存绑定优先（同一进程内最新），
      // 缺失时回落到持久化查询，这样 coordinator 重建后命令仍能找到本上下文的会话。
      // 查询失败必须让命令整体失败：把它当成「没有会话」会让 /status 谎称尚未创建、
      // 让 /new 在没停掉任何东西的情况下回一句「已受理」，甚至直接派发新任务。
      const boundSessionId = group.sessionId && !group.retiredSessionIds?.has(group.sessionId) ? group.sessionId : undefined;
      const sessionId = boundSessionId ?? (await this.parts.routing.findScopeSession(config, event, scopeId, group))?.id;
      if (config.managedGroup && route.command === 'new' && !await this.parts.core.isOperatorAllowed(config, event.senderOpenId, event.chatId, sessionId)) {
        await replyCard(`/${route.command} 未执行`, '当前账号没有操作此任务的权限。', { failed: true });
        return 'handled';
      }
      const execute = route.definition.execute;
      if (execute) return await execute({ ...this.commandDependencies(), route, event, config, group, scopeId, sessionId, latestTask, replyCard, acknowledgement });
    } catch (error) {
      this.state.log.warn({ error, command: route.command, messageId: event.messageId }, '执行飞书聊天命令失败');
      const detail = route.command === 'status' && event.chatType === 'group' ? '暂时无法读取任务状态。'
        : route.command === 'retry' && event.chatType === 'group' ? '暂时无法恢复本轮的原始请求。'
        : larkFailureText(event.chatType, error, '执行时出了问题，请联系管理员查看原因。');
      await replyCard(`/${route.command} 执行失败`, `**命令未能完成。**\n\n${detail}\n\n可稍后重试，或前往 Dutydeck Web 处理。`, { failed: true });
    }
    return 'handled';
  }

  /** /fork list：同一事项（源会话与它的所有分身共用）里 relation=fork 的会话，只列调用人能查看结果的。 */
  private async replyForkList(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string | undefined, reply: ChatCommandReply) {
    if (!this.state.runtime.getMatter) throw new Error('当前运行时读不到分身关系，/fork list 不可用。');
    const forkIds = sessionId ? this.state.runtime.getMatter(sessionId)?.forkSessionIds ?? [] : [];
    const agentNames = new Map((await this.state.runtime.listAgents?.().catch(() => []) ?? []).map(agent => [agent.id, agent.name] as const));
    const rows: Array<{ id: string; title: string; status: string; agent: string; updatedAt: string; topicId?: string }> = [];
    for (const id of forkIds) {
      const fork = await this.state.runtime.getSession(id);
      const source = parseLarkSourceId(fork?.sourceId);
      if (!fork || fork.source !== 'lark' || source.appId !== config.appId || source.chatId !== event.chatId || source.chatType !== event.chatType) continue;
      const tasks = await this.state.runtime.getTasks?.(id) ?? [];
      const first = earliestTask(tasks);
      if (!first || !await this.parts.core.isTaskOperatorAllowed(config, event, { id: first.id, sessionId: id }, 'task.view_result')) continue;
      const last = tasks.reduce((latest, task) => (task.updatedAt || task.createdAt) > (latest.updatedAt || latest.createdAt) ? task : latest, first);
      const closed = !isRunnable(fork);
      const origin = await this.parts.core.larkTaskOrigin(config, event.chatId, { id: first.id, sessionId: id });
      const topicId = source.scope[0] === 'thread' ? source.scope[1] : undefined;
      rows.push({ id, title: fork.name ?? origin?.title ?? larkTaskTitle(first.prompt, config.name),
        status: closed ? '已关闭' : larkForkStatusLabels[last.status] ?? fork.state, agent: agentNames.get(fork.agentId) ?? fork.agentId,
        updatedAt: [fork.updatedAt, last.updatedAt || last.createdAt].sort().at(-1)!, topicId });
    }
    if (!rows.length) { await reply('分身列表', `**${forkIds.length ? '没有你可查看的分身' : '还没有分身'}。**\n\n发送 \`/fork [任务]\` 在新话题开分身。`); return; }
    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    // 只给列出的前 10 条取话题链接，并发取。
    const links = await Promise.all(rows.slice(0, 10).map(row => row.topicId ? this.state.service.getMessageLink(row.topicId).catch(() => undefined) : undefined));
    const listed = rows.slice(0, 10).map((row, index) => `**${escapeLarkPromptEcho(larkCommandEcho(row.title, 60))}**${row.id === sessionId ? '（当前话题）' : ''}\n\`${row.id}\` · ${row.status} · ${larkCommandEcho(row.agent, 40)} · 更新 ${clock(row.updatedAt)}\n${links[index] ? `[打开话题](${links[index]})` : '话题链接暂不可用'}`);
    await reply('分身列表', `${listed.join('\n\n')}${rows.length > 10 ? `\n\n另有 ${rows.length - 10} 个分身未列出。` : ''}`);
  }

  /**
   * 汇总会话/Agent/工作区/排队状态，口径与 Web 保持一致：运行数与待执行指令数分开。
   *
   * 有实际会话时以**会话自己的** agentId / cwd 为准：配置可能在会话创建之后被改过，
   * 照着配置写会告诉用户一个它其实没在用的 Agent。配置与会话不一致时两者都列出来。
   */
  /** /status 的 Agent 状态行（A1）。不可用标记超过 5 分钟先复查一次（不调模型）。 */
  private async agentAvailabilityLine(agentId: string, group = false) {
    const reliability = this.state.runtime;
    if (!reliability.getAgentAvailability) return undefined;
    let mark = reliability.getAgentAvailability(agentId);
    if (mark && Date.now() - Date.parse(mark.at) > 5 * 60_000 && reliability.checkAgentAvailability) mark = await reliability.checkAgentAvailability(agentId).catch(() => mark);
    return larkAgentAvailabilityLine(group && mark ? { at: mark.at, reason: '请联系管理员处理' } : mark);
  }

  async describeChatStatus(config: StoredLarkConfig, sessionId: string | undefined, latestTask: LarkTask | undefined, chatId: string, chatType: string): Promise<string> {
    const lines: string[] = [];
    const group = chatType === 'group';
    const configuredAgent = config.defaultAgentId ?? 'Dutydeck';
    if (!sessionId) {
      lines.push(`**Agent**：${larkCommandEcho(configuredAgent, 64)}`);
      const availability = config.defaultAgentId ? await this.agentAvailabilityLine(config.defaultAgentId, group) : undefined;
      if (availability) lines.push(availability);
      if (group) lines.push(groupWorkspaceStatus(config), groupExecutionBoundary);
      else {
        if (config.workspace) lines.push(`**工作区**：${larkCommandEcho(config.workspace, 160)}`);
        lines.push(larkExecutionIdentityLine());
      }
      lines.push('这条消息不在已有任务话题中。请回原话题查询，或发送 `/tasks` 查看任务。');
      return lines.join('\n\n');
    }
    let session: Session | undefined;
    let sessionError = false;
    try {
      session = await this.state.runtime.getSession(sessionId);
    } catch (error) {
      this.state.log.warn({ error, sessionId }, '读取会话状态失败');
      sessionError = true;
    }
    lines.push(`**Agent**：${larkCommandEcho(session?.agentId ?? configuredAgent, 64)}`);
    const statusAgentId = session?.agentId ?? config.defaultAgentId;
    const availability = statusAgentId ? await this.agentAvailabilityLine(statusAgentId, group) : undefined;
    if (availability) lines.push(availability);
    if (session && session.agentId !== config.defaultAgentId) {
      lines.push(`**配置的 Agent**：${larkCommandEcho(configuredAgent, 64)}（下一个新会话生效）`);
    }
    const boundary = session ? await this.state.workflowOptions.roleBoundaries?.summary(session).then(roleBoundaryStatusLine,
      error => `**职责边界**：${larkCommandEcho(larkFailureText(group ? 'group' : 'p2p', error, '暂时读取不到。'), 160)}`) : undefined;
    if (boundary) lines.push(boundary);
    if (group) lines.push(groupWorkspaceStatus(config, session), groupExecutionBoundary);
    else {
      const workspace = session?.cwd ?? config.workspace;
      const worktree = session?.workspaceMode === 'worktree';
      const worktreeSource = worktree && session?.workspaceSourceCwd ? `，基于 ${larkCommandEcho(session.workspaceSourceCwd, 160)}` : '';
      if (workspace) lines.push(`**工作区**：${larkCommandEcho(workspace, 160)}${worktree ? `（独立 worktree${worktreeSource}）` : ''}`);
      if (session?.model) lines.push(`**模型**：${larkCommandEcho(session.model, 128)}`);
      if (session?.reasoningEffort) lines.push(`**推理强度**：${larkCommandEcho(session.reasoningEffort, 32)}`);
      // worktree 会话的 cwd 是另建的目录，拿它的源目录比较；与会话复用（larkSessionMatchesScope）用同一个口径。
      if (session && config.workspace && !sameWorkspace(session.workspaceSourceCwd ?? session.cwd, config.workspace)) {
        lines.push(`**配置的工作区**：${larkCommandEcho(config.workspace, 160)}（下一个新会话生效）`);
      }
      lines.push(`**会话**：\`${larkCommandEcho(sessionId, 64)}\``, larkExecutionIdentityLine());
    }
    if (sessionError) lines.push('**运行状态**：读取失败，请前往 Dutydeck Web 查看。');
    else if (session) lines.push(`**运行状态**：${larkCommandEcho(session.state, 32)}`);
    else lines.push('**运行状态**：会话记录已不存在，发送新的请求会开启新会话。');
    if (this.state.runtime.getTasks) {
      try {
        const tasks = await (this.state.runtime.getInboxTasks?.(sessionId) ?? this.state.runtime.getTasks(sessionId));
        const queued = tasks.filter(task => task.status === 'queued').length;
        const running = tasks.filter(task => task.status === 'running').length;
        // 排队运行数与待执行指令数是两个口径，必须分开表达，不混用。
        const unresolved = tasks.filter(task => ['reconcile_required', 'legacy_unresolved'].includes(task.status) && !('resolvedUnknown' in task && task.resolvedUnknown));
        const approval = queued ? await this.approvalBlock(config.appId, sessionId) : undefined;
        lines.push(`**执行中的运行**：${running} 个　**待执行指令**：${queued} 条${approval ? '（被审批阻塞）' : ''}　**需要核对**：${unresolved.length} 条`);
        if (approval) {
          const deadline = approval.record?.expiresAt ? `，${deadlineText(approval.record.expiresAt)}截止，到时仍未处理将自动拒绝` : '';
          const where = approval.record?.cardId && approval.record.event.chatId === chatId
            ? '请回这一轮的原审批卡核对完整内容后处理。' : '请在 Dutydeck Web 的任务详情中查看待处理的审批。';
          lines.push(`**被审批阻塞**：当前一轮在等审批${deadline}。后面 ${queued} 条指令要等它处理完才会执行。${where}`);
        }
        for (const task of [...unresolved, ...tasks.filter(task => task.status === 'queued')].slice(0, 3)) {
          const recovery = await describeLarkTaskRecovery(this.state.runtime, sessionId, task.id, task.status);
          let title: string | undefined;
          if (!group) title = await this.parts.core.taskDisplayPrompt(config, chatId, sessionId, task);
          else if (config.adhdMode === true && task.status === 'queued') {
            // 回放输入有原操作快照，群状态只取已在本群卡片上使用的标题。
            const origin = await this.parts.core.larkTaskOrigin(config, chatId, { id: task.id, sessionId });
            if (origin?.confirmation) title = origin.title;
          }
          const clipped = larkCommandEcho(title, 80);
          const display = clipped ? `${group ? escapeLarkPromptEcho(clipped) : clipped}\n\n` : '';
          lines.push(`${display}${approval && task.status === 'queued' && !recovery.blocked
            ? '**被审批阻塞**\n\n前一轮在等审批，处理完后才会执行。' : recovery.markdown}`);
        }
      } catch (error) {
        this.state.log.warn({ error, sessionId }, '读取任务队列失败');
      }
    }
    if (session) {
      const quota = await this.state.workflowOptions.accountQuotas?.forSession(session).catch(error => { this.state.log.warn({ error, sessionId }, '读取账号额度失败'); return undefined; });
      if (quota) lines.push(accountQuotaLine(quota));
    }
    const resume = await this.parts.reconcile.quotaResume.describe(sessionId).catch(error => { this.state.log.warn({ error, sessionId }, '读取自动继续状态失败'); return undefined; });
    if (resume) lines.push(resume);
    // 结果没送达的轮次：任务本身已经结束，只是结论没能发到飞书，读者在群里看不到它。
    try {
      const issues = larkResultDeliveryIssues((await this.state.cardMappings.list(larkCardChannel(config.appId))).filter(mapping => mapping.sessionId === sessionId));
      for (const issue of issues.slice(0, 3)) {
        const task = group ? '有一轮任务' : `「${larkCommandEcho(issue.taskName, 80)}」`;
        const reason = group ? '需要这份结果的话，请联系管理员在 Web 上查看，或者重新发一次请求。' : `原因：${larkCommandEcho(issue.error ?? '未记录', 200)}`;
        lines.push(issue.state === 'failed'
          ? `**结果未送达**：${task}的结果没有确认送达飞书，不会再自动重发。${reason}`
          : `**结果投递重试中**：${task}的结果第 ${issue.attempts} 次发送失败，稍后自动重发。${reason}`);
      }
    } catch (error) {
      this.state.log.warn({ error, sessionId }, '读取结果投递状态失败');
    }
    if (latestTask) lines.push(`**最近一轮**：${larkCommandEcho(latestTask.state, 32)}`);
    return lines.join('\n\n');
  }

  /**
   * 当前一轮停在执行端审批上、同一会话后面还有指令排队时，这些指令都被这条审批挡住。
   * record 用于定位这一轮的原审批和显示截止时间。
   */
  async approvalBlock(appId: string, sessionId: string) {
    const tasks = await this.state.runtime.getTasks?.(sessionId);
    if (!tasks?.some(task => task.status === 'queued')) return undefined;
    const permissions = await this.state.runtime.getPendingPermissions?.(sessionId) ?? [];
    if (!permissions.some(permission => permission.status === 'pending')) return undefined;
    const running = tasks.find(task => task.status === 'running');
    const record = running && (await this.parts.core.workflows.list(appId)).find(item => item.kind === 'permission' && item.state === 'pending'
      && item.sessionId === sessionId && item.taskId === running.id && item.boot === this.parts.core.workflows.boot
      && permissions.some(permission => permission.status === 'pending' && permission.id === item.nativeId));
    return { record };
  }

  /**
   * 「查看详情」回调（仅 Web 要求登录时渲染）：管理员收到一条私信，内含绑定该会话的一次性登录链接。
   * 一键登录停用（没有 loginLinks）后新卡不再渲染这个按钮，但已经发出的旧卡上还有：这时私信的是这个
   * 会话的只读分享链接，和新卡页脚同一个链接。新卡页脚群里谁都能看到，所以这条路不走管理员门。
   *
   * 回调里不信任卡片上的任何值：会话按平台给出的 open_message_id 从卡片账本里查，账本记录必须属于
   * 当前机器人和当前群。旧卡同样受理（查看详情只读）：重试旧卡跳到任务现在所在的会话，转交旧卡跳原会话。
   * target 只用来定位转交认领，会话一律取持久化记录。
   * 链接只发到点击人的单聊，群里不出现；也不写日志——下面记录的错误只含飞书返回码。
   */
  private async handleDetailLogin(operatorOpenId?: string, context?: { messageId?: string; chatId?: string }, target?: { taskId: string; turn?: number }) {
    const links = this.state.workflowOptions.loginLinks;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !this.state.reconcileConfig) {
      return { type: 'error', content: '详情入口已失效，请在最新的任务卡片上操作。' };
    }
    try {
      const config = await readLarkConfig(this.state.workflowOptions.store, this.state.reconcileConfig.appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法打开详情。' };
      const webBaseUrl = config.webBaseUrl?.trim().replace(/\/$/, '');
      let card: { externalId: string; sessionId: string; saved: PersistedLarkCardTask } | undefined;
      for (const mapping of await this.state.cardMappings.list(larkCardChannel(config.appId))) {
        let saved: PersistedLarkCardTask;
        try { saved = parseCardTask(mapping.extra ?? '{}'); }
        catch { continue; }
        if (saved.app_id !== config.appId || saved.chat_id !== context.chatId
          || ![saved.card_message_id, saved.final_message_id, ...saved.earlier_message_ids ?? []].includes(context.messageId)) continue;
        card = { externalId: mapping.externalId, sessionId: mapping.sessionId, saved };
        break;
      }
      // 转交旧卡：映射已移到新一轮，按回调里的任务与轮次读转交认领。claim.sessionId 是原会话，
      // 与 markRelaunchedCard 给这张旧卡的页脚会话一致。
      if (!card && target?.turn !== undefined) {
        const raw = await this.parts.reconcile.decisions.get(turnDecisionKey('relaunch', config.appId, target.taskId, target.turn));
        const claim = raw ? JSON.parse(raw) as LarkRelaunchClaim : undefined;
        if (claim?.phase === 'moved' && claim.cardMessageId === context.messageId && claim.chatId === context.chatId) {
          card = { externalId: claim.taskId, sessionId: claim.sessionId, saved: { app_id: claim.appId, chat_id: claim.chatId, turn: claim.turn,
            state: claim.action === 'rerun_in_new_session' ? 'reconcile_required' : 'cancelled' } as PersistedLarkCardTask };
        }
      }
      // 与渲染端同一个判断：卡上出现「查看详情」按钮的条件，就是这里受理的条件。
      if (!card || !webBaseUrl || !isLarkCardActionAvailable('detail', {
        state: card.saved.state, taskId: card.externalId, turn: card.saved.turn ?? 0,
        capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false, detailLogin: true, webUrl: `${webBaseUrl}/sessions/${encodeURIComponent(card.sessionId)}` }
      })) {
        return { type: 'warning', content: '找不到这张卡片对应的任务记录，无法打开详情。' };
      }
      // 登录链接兑换后等同登录，与 /repair 同一道安装级门；谁能拿到链接完全由这道门决定。
      // 未配置操作白名单时没有可认定的管理员，一律不发。
      const loginAuth = links ? await this.parts.core.isRepairOperatorAllowed(config, operatorOpenId, context.chatId) : undefined;
      if (loginAuth && !loginAuth.allowed) {
        return { type: 'warning', content: loginAuth.reason === 'unconfigured'
          ? '未配置操作白名单，飞书里不发 Web 登录链接；请管理员在机器人设置里配置操作白名单，或直接在 Web 上查看。完整执行记录可点「导出执行记录」获取'
          : 'Web 详情仅机器人管理员可打开；完整执行记录可点「导出执行记录」获取' };
      }
      const elements = links
        ? larkDetailLoginElements(`${webBaseUrl}/api/auth/link?code=${links.issue(card.sessionId)}`)
        : larkSessionShareElements(larkSessionDetailUrl(webBaseUrl, card.sessionId));
      try {
        await this.state.service.send({ receiveId: operatorOpenId, receiveIdType: 'open_id', taskName: links ? '登录 Dutydeck Web' : '任务详情', state: 'completed', readOnly: true,
          permissionMode: larkPermissionMode(config), elements });
      } catch (error) {
        const upstreamCode = error instanceof LarkServiceError ? error.upstreamCode : undefined;
        this.state.log.warn({ upstreamCode, messageId: context.messageId }, '私信 Web 登录链接失败');
        // 230013：点击人不在应用可用范围内，机器人无法与其单聊。
        return { type: 'error', content: upstreamCode === 230013
          ? '私信发送失败：你不在机器人应用的可用范围内，请联系管理员把你加入可用范围。链接没有发出。'
          : `私信发送失败（飞书返回码 ${Number.isFinite(upstreamCode) ? upstreamCode : '未知'}），链接没有发出，请稍后重试。` };
      }
      return { type: 'success', content: links ? '已私信你一个 10 分钟内有效的登录链接' : '已私信你这个任务的只读详情链接' };
    } catch (error) {
      this.state.log.warn({ error, messageId: context.messageId }, '受理查看详情失败');
      return { type: 'error', content: '暂时无法打开详情，请稍后重试。' };
    }
  }

  /**
   * /repair 后台执行体：卡片回调在全部门禁通过后 3 秒内返回，真正的开放平台发布与结果卡
   * PATCH 在这里完成。任何失败都如实落到卡片，绝不抛出（调用方 fire-and-forget）。
   */
  async executeRepairFlight(config: StoredLarkConfig, appId: string, messageId: string) {
    await this.state.service.update({
      messageId, taskId: messageId, taskName: '/repair 正在执行',
      state: 'running', readOnly: true, permissionMode: larkPermissionMode(config),
      markdown: '**正在执行修复**\n\n正在连接飞书开放平台，增量补齐权限、事件订阅与卡片回调；完成后会在本卡回报结果，请勿重复触发。'
    }).catch(error => this.state.log.warn({ error }, 'PATCH /repair 进行中状态失败'));
    // 缓存登录态命中时不进入扫码等待；缓存失效又无人扫码时，用有界等待快速失败，
    // 让结果卡回报「登录态过期」而不是长时间悬挂。
    let result: Awaited<ReturnType<typeof runOpenPlatformRepair>>;
    try {
      result = await runOpenPlatformRepair(
        {
          connectClient: async () => connectLarkOpenPlatformSession({ maxWaitMs: 30_000 }),
          // 斜杠命令走 tenant_access_token，而 this.state.service 正是本机器人的客户端。
          // 回调门禁已保证被修复的就是本应用（见上方 appId 比对）；万一不是，宁可交给
          // repair 的 env 回落去判，也绝不拿另一个应用的 token 去写命令菜单。
          ...(appId === config.appId ? { slashCommandClient: this.state.service } : {})
        },
        { appId, confirmed: true }
      );
    } catch (error) {
      this.state.log.warn({ error }, '后台执行 /repair 失败');
      await this.state.service.update({
        messageId, taskId: messageId, taskName: '/repair 修复失败',
        state: 'failed', readOnly: true, permissionMode: larkPermissionMode(config),
        markdown: '修复执行失败，请稍后重试；本次未完成发布。'
      }).catch(() => undefined);
      return;
    }
    const rendered = renderRepairResultCard(result);
    const state = result.status === 'failed' ? 'failed' as const : 'completed' as const;
    try {
      await this.state.service.update({
        messageId, taskId: messageId, taskName: rendered.title,
        state, readOnly: true, permissionMode: larkPermissionMode(config),
        markdown: rendered.markdown, ...(rendered.elements.length ? { elements: rendered.elements } : {})
      });
    } catch (error) {
      // 外部修复已经有确定结果；回执失败不能改写发布事实，也不能诱导用户再次发布。
      this.state.log.warn({ error, status: result.status,
        ...('versionId' in result ? { versionId: result.versionId } : {}),
        ...('publishAttempted' in result ? { publishAttempted: result.publishAttempted } : {})
      }, '/repair 执行结果已产生，但结果卡投递失败');
    }
  }

  private buttonDependencies(): ButtonServices {
    const state = this.state;
    return {
      capabilitiesForTask: this.parts.cards.capabilitiesForTask.bind(this.parts.cards),
      continueInPlaceAction: this.parts.reconcile.continueInPlaceAction.bind(this.parts.reconcile),
      currentTurnInterruptDenial: this.parts.runner.currentTurnInterruptDenial.bind(this.parts.runner),
      forkCommandServices: this.commandDependencies.bind(this),
      forkReviewPlan: this.parts.routing.forkReviewPlan.bind(this.parts.routing),
      handleDetailLogin: this.handleDetailLogin.bind(this),
      inbox: this.parts.core.inbox,
      interruptedTurnAction: this.parts.reconcile.interruptedTurnAction.bind(this.parts.reconcile),
      isDeferredTask: this.parts.core.isDeferredTask.bind(this.parts.core),
      pushTaskError: this.parts.core.pushTaskError.bind(this.parts.core),
      queuePrivateTaskDashboard: this.queuePrivateTaskDashboard.bind(this),
      taskAnswerSubmissions: this.taskAnswerSubmissions,
      queuedSteerCapabilities: this.parts.runner.queuedSteerCapabilities.bind(this.parts.runner),
      refreshResultVerification: this.parts.cards.refreshResultVerification.bind(this.parts.cards),
      quotaResumeAction: this.parts.reconcile.quotaResume.action.bind(this.parts.reconcile.quotaResume),
      suggestionAction: this.parts.reconcile.suggestions.action.bind(this.parts.reconcile.suggestions),
      relaunchCardAction: this.parts.reconcile.relaunchCardAction.bind(this.parts.reconcile),
      retryInFlight: this.retryInFlight,
      runTurn: this.parts.runner.runTurn.bind(this.parts.runner),
      scheduleResultDaily: this.parts.cards.scheduleResultDaily.bind(this.parts.cards),
      steerQueuedTurn: this.parts.runner.steerQueuedTurn.bind(this.parts.runner),
      submitResultFollowUp: this.parts.cards.submitResultFollowUp.bind(this.parts.cards),
      unknownTaskAction: this.parts.reconcile.unknownTaskAction.bind(this.parts.reconcile),
      verificationView: this.parts.cards.verificationView.bind(this.parts.cards),
      verifyInFlight: this.state.verifyInFlight,
      cardMappings: this.state.cardMappings,
      commandAllowlisted: this.commandAllowlisted.bind(this),
      currentAccess: this.parts.core.currentAccess.bind(this.parts.core),
      executeRepairFlight: this.executeRepairFlight.bind(this),
      groupManager: this.state.groupManager,
      handleAction: this.handleAction.bind(this),
      isOperatorAllowed: this.parts.core.isOperatorAllowed.bind(this.parts.core),
      isRepairOperatorAllowed: this.parts.core.isRepairOperatorAllowed.bind(this.parts.core),
      larkRouteCapabilities: this.larkRouteCapabilities.bind(this),
      log: this.state.log,
      memory: this.parts.core.memory,
      get reconcileConfig() { return state.reconcileConfig; },
      refreshResultFeedback: this.parts.cards.refreshResultFeedback.bind(this.parts.cards),
      refreshResultMemory: this.parts.cards.refreshResultMemory.bind(this.parts.cards),
      repairInFlight: this.state.repairInFlight,
      runtime: this.state.runtime,
      service: this.state.service,
      taskDashboard: this.calls.taskDashboard.bind(this),
      tasks: this.state.tasks,
      automation: this.state.workflowOptions.automation,
      participation: this.state.workflowOptions.participation,
      followups: this.state.workflowOptions.followups,
      teamMemory: this.state.workflowOptions.teamMemory,
      nodeTasks: this.state.workflowOptions.nodeTasks,
      store: this.state.workflowOptions.store,
      workbench: this.state.workflowOptions.workbench,
      workflows: this.parts.core.workflows,
    };
  }

  handleAction(value: unknown, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult> {
    try {
      const workflow = value as Record<string, unknown> | null;
      if (workflow && typeof workflow === 'object') {
        if (typeof workflow.risk_request === 'string' && this.state.reconcileConfig) {
          const appId = this.state.reconcileConfig.appId;
          return readLarkConfig(this.state.workflowOptions.store, appId).then(config => config?.listening
            ? this.calls.approvals.decide(config, workflow.risk_request as string, workflow.decision, operatorOpenId, context)
            : { type: 'warning', content: '审批暂不可用' }).finally(() => this.parts.reconcile.scheduleReconcile());
        }
        const callback = resolveCallback(workflow);
        if (callback) {
          const [key, , handle] = callback;
          return handle(this.buttonDependencies(), { key, workflow, operatorOpenId, context });
        }
      }
      return this.handleTaskButton(value, operatorOpenId, context);
    } catch (error) { return Promise.reject(error); }
  }

  private async handleTaskButton(value: unknown, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult> {
    // 解析交给 card-actions.ts 的共享解析器：渲染端与回调端共用一套形状校验，
    // 不存在「一端认、另一端不认」的权限缝隙。同时兼容线上遗留的 {action, task_id}。
    const parsed = parseLarkCardActionValue(value);
    if (!parsed) return { type: 'error', content: '无法识别卡片操作' };
    const { action, taskId } = parsed;
    const deps = this.buttonDependencies();
    if (Object.hasOwn(storedButtons, action)) {
      return storedButtons[action as keyof typeof storedButtons](deps, parsed, operatorOpenId, context);
    }
    const task = this.state.tasks.get(taskId) ?? (action === 'cancel'
      ? await this.parts.reconcile.restoreQueuedCardAction(taskId, parsed.turn, context)
      : action === 'verify' || action === 'use_verification_command' ? await this.parts.reconcile.restoreVerifyCardAction(taskId, parsed.turn, context) : undefined);
    if (!task && action === 'retry' && this.state.reconcileConfig) {
      const mapping = await this.state.cardMappings.get(larkCardChannel(this.state.reconcileConfig.appId), taskId);
      const saved = mapping && parseOptionalCardTask(mapping.extra);
      if (mapping && saved?.runtime_task_id && await this.parts.core.isDeferredTask(mapping.sessionId, saved.runtime_task_id)) return { type: 'warning', content: '确认已登记，请使用原确认卡。' };
    }
    // 结果卡活过服务重启，「重试」回调却只在内存里找任务；/retry 和「重来」从持久化记录恢复原请求，重启后照样可用。
    if (!task) return { type: 'warning', content: action === 'retry' ? '这张卡上的「重试」已失效，请在原话题里说「重来」或发送 /retry 重新执行' : '此卡当前不可操作，请回原话题发送 /status 或 /cancel 查看和处理任务' };

    /**
     * 这次点击属于哪一轮。
     *
     * 卡片按钮带 turn；遗留卡片没有，按当前轮处理（旧行为）。之后的每个 await 都要重判：
     * 取消/中断是 detached 的，await runtime.interrupt / cancelQueued 期间用户可能已经
     * /retry 开了新一轮——那时 task 上的 state、events、requestUpdate 都属于新一轮，
     * 旧点击的续跑再写就会把新一轮打回 interrupted、或把旧错误推进新卡。
     */
    const actionTurn = parsed.turn ?? task.turn ?? 0;
    const actionStale = () => (task.turn ?? 0) !== actionTurn;
    // 接手已落库、备用 Agent 仍在启动时，用户看到的仍是原过程卡。仅这一笔交接允许沿用它。
    const handoff = action === 'interrupt' && parsed.turn === task.quotaSwitch?.turn ? task.quotaSwitch : undefined;
    if (actionStale() && !handoff) return { type: 'warning', content: '任务已开始新一轮，请在最新的卡片上操作' };
    if (action === 'interrupt' && task.quotaSwitch && (parsed.turn === undefined || context?.messageId !== task.cardMessageId
      || context?.chatId && context.chatId !== task.event.chatId)) return { type: 'warning', content: '请在原任务卡上操作。' };
    // 中断按钮单独校验发起人/管理员；其他操作沿用机器人访问权限。
    const currentConfig = await readLarkConfig(this.state.workflowOptions.store, task.config.appId);
    if (!currentConfig || !currentConfig.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
    const effectiveConfig = task.event.chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(currentConfig, task.event.chatId) : currentConfig;
    const allowed = action === 'interrupt'
      ? await this.parts.core.isInterruptOperatorAllowed(effectiveConfig, operatorOpenId, task.event.chatId, handoff?.sessionId ?? task.sessionId, task.event.senderOpenId)
      : await this.parts.core.isOperatorAllowed(effectiveConfig, operatorOpenId, task.event.chatId, task.sessionId, task.event.senderOpenId);
    // 拒绝说明写真实原因：点的是别人的任务时是「只有发起人和管理员能操作」，只有白名单挡住时才说白名单。
    if (!allowed) {
      return { type: 'warning', content: action === 'interrupt'
        ? this.parts.core.requesterOnlyReason(effectiveConfig, task.event.senderOpenId, '中断正在执行的这一轮', true)
        : operatorOpenId && operatorOpenId !== task.event.senderOpenId
          && (effectiveConfig.managedGroup || await this.parts.core.isStaticOperatorAllowed(effectiveConfig, operatorOpenId, task.event.chatId))
          ? this.parts.core.requesterOnlyReason(effectiveConfig, task.event.senderOpenId, '操作这条任务')
          : '当前账号不在机器人白名单中，无法执行此操作' };
    }
    // 鉴权本身是异步的，期间同样可能翻页。
    if (!handoff && actionStale()) return { type: 'warning', content: '任务已开始新一轮，请在最新的卡片上操作' };

    // 旧版排队卡片会发 interrupt，仍按安全的单轮次取消处理，不中断当前运行任务。
    // P0-1：有权限取消/中断/重试他人发起的任务时，要求二次点击确认。
    // 键绑定 操作人+任务+轮次+动作，60 秒内同一按钮第二次点击才真正执行，过期需重新确认。
    if (operatorOpenId && task.event.senderOpenId && operatorOpenId !== task.event.senderOpenId
      && (action === 'cancel' || action === 'interrupt' || action === 'retry')) {
      if (!this.parts.core.foreignActionConfirmed(operatorOpenId, task.event.senderOpenId, `${taskId}|${actionTurn}|${action}`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
    }
    if (handoff && operatorOpenId) return handoff.cancel(operatorOpenId);
    if (action === 'retry' && task.quotaSwitch) return { type: 'warning', content: '请求正在切换 Agent，请先核对交接结果。' };
    const button = action === 'interrupt' && task.state === 'queued' ? 'cancel' : action;
    if (Object.hasOwn(taskButtons, button)) {
      return taskButtons[button as keyof typeof taskButtons](deps, { task, taskId, action, actionTurn, actionStale, currentConfig, effectiveConfig, operatorOpenId, target: parsed.target });
    }
    return { type: 'error', content: '不支持的卡片操作' };
  }
}
