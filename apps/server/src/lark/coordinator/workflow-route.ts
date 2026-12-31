import { isSideMessage } from '../inbox/side-question.js';
import type { CoordinatorState } from './state.js';
import type { WorkflowServices } from '../handlers/service-context.js';
import { answer as answerWorkflow } from '../handlers/workflow-commands.js';
import { safeLarkWebUrl } from '../../bots/card/card-actions.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { describeLarkTaskRecovery } from './task-recovery.js';
import type { LarkInteraction } from '../workflow/types.js';
import { deferredQuestionStatus, readDeferredQuestionContinuations } from '../workflow/interactions.js';
import { matchesLarkForkTopic, verifiedLarkForkRoot, type LarkInboxRecord } from '../inbox/task-inbox.js';
import { buildLarkTaskDashboard, buildPendingLarkTaskDashboard, type LarkTaskDashboardView, type LarkTaskDashboardDecision, type LarkTaskDashboardEntry } from '../workflow/task-dashboard.js';
import { taskAnswerField } from '../workflow/task-answers.js';
import { collectInbox } from '../../work/inbox.js';
import { mapLimit, parseLarkSourceId, timeLoop, type Session } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { larkPermissionMode, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageResource } from '../inbox/message-content.js';
import { LarkServiceError } from '../api/client.js';
import { type LarkCardElement } from '../cards/renderer-errors.js';
import { larkChatUrl } from '../cards/detail-link.js';
import { parseSlashCommand, resolveLarkCommand } from '../commands/commands.js';
import { claimLarkTaskDispatches, releaseLarkTaskClaim } from '../inbox/task-agent.js';
import { findLarkThreadContinuation, larkSourceId, parsePrompt, resolveLarkScopeId } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { parseCardTask } from './persisted-card-task.js';
import { larkCardChannel, sendTaskCard } from './core.js';
import { larkFailureText } from '../cards/group-failure.js';
import { planReplyAction } from './plan-flow.js';
import { larkControlPhrase } from './chat-commands.js';
import { isStopRequest } from './queued-turns.js';
import type { LarkBotResponseGate, LarkCommandReceipts, IntakeDependencies } from './inbound.js';
import type { LarkCoordinatorInbound } from './inbound.js';

/** 过期提问的文字回复：附上原问题，作为一条新消息交给 Agent。不是这种情况返回 undefined。 */
const expiredAskPrompt = (error: unknown, answer: string) =>
  error instanceof LarkServiceError && error.code === 'LARK_ASK_EXPIRED' && typeof error.details?.question === 'string'
    ? `[你之前的提问] ${error.details.question}\n[用户的回复] ${answer}` : undefined;

// Task and matter titles can come from the original group prompt. Only the custom session name is safe to copy into a DM.
const privateGroupTaskTitle = (session: Session) => session.name || '群任务';

/** 只有本人直接发的消息才可能是在回答提问。 */
const mayAnswerAsk = (event: LarkMessageEvent): event is LarkMessageEvent & { senderOpenId: string } => Boolean(event.senderOpenId) && event.senderType === 'user'
  // Ordinary topic replies point at the topic root. A different parent
  // is an explicit quote and must retain its existing routing semantics.
  && !(event.parentId && (!event.threadId || event.parentId !== event.rootId));

/** 叫停、继续、重来、取消、批准、拒绝这类整句的话：不算对一组问题的统一回复，照原来的规则处理。 */
const isControlReply = (text: string) => larkControlPhrase(text) !== undefined || isStopRequest(text)
  || planReplyAction(text.replace(/[\s\p{P}]+$/u, '')) !== 'plan_revise' || /^\s*(?:拒绝|不同意)[\s\p{P}]*$/u.test(text);

export class LarkWorkflowRoutes {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: IntakeDependencies,
    private readonly calls: Pick<LarkCoordinatorInbound, 'handle'>
  ) {}

  /**
   * 任务操作类命令的回执。
   *
   * `failed` 必须由调用方按语义传：这里原先写死 `state: 'completed'`，于是拒绝、报错和
   * 「命令可能没生效」的警告都顶着绿色色带和「已完成」发出去——读者看到的颜色和文字
   * 说的是相反的事。同文件的 replyCard 一直是按语义分的（见其 options.failed）。
   */
  async workflowReply(
    event: LarkMessageEvent, config: StoredLarkConfig, markdown: string,
    options: { elements?: LarkCardElement[]; failed?: boolean; taskName?: string } = {}
  ) {
    return sendTaskCard(this.state.service, event, {
      taskId: event.messageId, taskName: options.taskName ?? '任务操作',
      state: options.failed ? 'failed' : 'completed', readOnly: true,
      permissionMode: larkPermissionMode(config), markdown, ...(options.elements ? { elements: options.elements } : {}),
      idempotencyKey: `workflow_reply_${event.replyKey ?? event.messageId}`.slice(0, 50) }, this.state.log);
  }

  async taskDashboard(event: LarkMessageEvent, config: StoredLarkConfig, page: number, view: LarkTaskDashboardView = 'all', openRequest?: string, results?: string) {
    if (view === 'pending' && event.chatType === 'p2p') return this.pendingTaskDashboard(event, config, page, openRequest, results);
    const { entries, sessions, interactions } = await this.taskDashboardData(event, config);
    const group = event.chatType === 'group';
    return buildLarkTaskDashboard(entries, page, undefined, event.chatId,
      group ? await this.taskDashboardDecisions(event, sessions, interactions) : [], !group).elements;
  }

  private async pendingTaskDashboard(event: LarkMessageEvent, config: StoredLarkConfig, page: number, openRequest?: string, results?: string) {
    const actor = event.senderOpenId;
    if (!actor) throw new LarkServiceError('LARK_IDENTITY_REQUIRED', '缺少当前成员身份。', 403);
    const workflows = this.parts.core.workflows;
    let partial = false;
    let undelivered = false;
    const unreadable = (error: unknown) => {
      partial = true;
      this.state.log.warn({ error }, '读取任务看板的待处理请求失败');
    };
    const now = Date.now();
    const chatNames = new Map<string, Promise<string | undefined>>();
    const chatName = (chatId: string) => {
      const existing = chatNames.get(chatId);
      if (existing) return existing;
      const pending = Promise.resolve().then(() => this.state.service.getChatPreflightInfo(chatId))
        .then(chat => chat.name?.trim()).catch(() => undefined);
      chatNames.set(chatId, pending);
      return pending;
    };
    const candidates = (await workflows.list(config.appId).catch(error => { unreadable(error); return []; }))
      .filter(record => record.appId === config.appId && record.state === 'pending' && record.kind !== 'result'
        && record.event.senderOpenId === actor && !isBotSenderType(record.event.senderType)
        && (record.event.chatType === 'group' || record.event.chatId === event.chatId));
    const visible = async (record: LarkInteraction) => {
      if (!await this.parts.core.currentAccess(config, record.event.chatId, record.event.chatType, actor, 'task.view_result', record.sessionId, undefined, { propagateRefreshErrors: true })) return false;
      return workflows.actionableBy(record, actor, Date.now());
    };
    const rows = (await mapLimit(candidates, 8, async (record): Promise<LarkTaskDashboardDecision | undefined> => {
      try {
        if (record.kind === 'result' || !await visible(record)) return undefined;
        const session = await this.state.runtime.getSession(record.sessionId);
        if (!session || session.archivedAt) return undefined;
        if (record.diffDigest && !record.cardId) {
          undelivered = true;
          return undefined;
        }
        const at = Date.parse(record.cardCreatedAt ?? record.updatedAt);
        const group = record.event.chatType === 'group';
        const title = group ? privateGroupTaskTitle(session) : session.name || record.taskName || '私聊任务';
        const row: LarkTaskDashboardDecision = {
          requestId: record.id, kind: record.kind === 'ask' ? 'question' : record.kind, title,
          source: group ? await chatName(record.event.chatId) || (record.event.threadId ? '群话题' : '群聊') : '机器人私聊',
          ...(Number.isFinite(at) && at <= now ? { waitingMs: now - at } : {})
        };
        if (record.id === openRequest) {
          const { messageId, threadId, chatId, chatType } = record.event;
          const scopeId = `thread:${messageId}`;
          const topicMode = chatType === 'group' || chatType === 'p2p' && config.p2pMode === 'thread';
          const forkRoot = topicMode && session.source === 'lark' && session.sourceId === larkSourceId(config, chatId, chatType, scopeId)
            ? await verifiedLarkForkRoot(this.state.workflowOptions.store, {
              appId: config.appId, chatId, chatType, messageId, threadId, scopeId, sessionId: session.id, taskId: record.taskId, turn: record.turn
            }) : undefined;
          Object.assign(row, await this.originalRequestLink(config, record.event, record.cardId, forkRoot));
          // Network reads can race with expiry, completed decisions or revoked access.
          const current = await workflows.get(config.appId, record.id);
          if (!current || current.cardId !== record.cardId || !await visible(current)) return undefined;
        }
        if (record.id !== openRequest && !await visible(record)) return undefined;
        const answer = taskAnswerField(record);
        return answer ? { ...row, answer } : row;
      } catch (error) { unreadable(error); return undefined; }
    })).filter(row => row !== undefined);
    rows.push(...await this.pendingWorkDecisions(event, config, actor, now, chatName, unreadable, openRequest));
    rows.sort((a, b) => (b.waitingMs ?? -1) - (a.waitingMs ?? -1) || a.requestId!.localeCompare(b.requestId!));
    return buildPendingLarkTaskDashboard(rows, page, { partial, undelivered, openRequest, results }).elements;
  }

  private async pendingWorkDecisions(event: LarkMessageEvent, config: StoredLarkConfig, actor: string, now: number,
    chatName: (chat: string) => Promise<string | undefined>, unreadable: (error: unknown) => void, openRequest?: string) {
    const { workbench, automation } = this.state.workflowOptions;
    const work = workbench?.inboxSource();
    const prs = automation?.pullRequests;
    if (!work && !prs) return [];

    const read = async <T>(source: Promise<T>): Promise<T | undefined> =>
      source.catch(error => { unreadable(error); return undefined; });
    const sessions = (await read(this.state.runtime.listSessions?.() ?? Promise.resolve([])) ?? [])
      .filter(session => session.source === 'lark' && !session.archivedAt);
    const sourceBySession = new Map(sessions.flatMap(session => {
      const { appId, chatId, chatType, scope } = parseLarkSourceId(session.sourceId);
      const threadId = scope[0] === 'thread' && scope[1]?.startsWith('omt_') ? scope[1] : undefined;
      return appId === config.appId && chatId && (chatType === 'group' || chatType === 'p2p' && chatId === event.chatId)
        ? [[session.id, { chatId, chatType, threadId }] as const] : [];
    }));
    const access = async (sessionId: string, action: 'run.interrupt' | 'high_risk.execute' = 'run.interrupt') => {
      const source = sourceBySession.get(sessionId);
      return source && await this.parts.core.currentAccess(config, source.chatId, source.chatType, actor, 'task.view_result', sessionId, undefined, { propagateRefreshErrors: true })
        && await this.parts.core.currentAccess(config, source.chatId, source.chatType, actor, action, sessionId, actor);
    };
    const prefetchedPrs = new Map<string, NonNullable<Awaited<ReturnType<NonNullable<typeof prs>['get']>>>>();
    const load = async () => collectInbox({
      runtime: { getTasks: async () => [] },
      ...(work ? { workItems: {
        list: (sessionId: string, id: string) => read(work.list(sessionId, id)).then(items => items ?? []),
        requests: async (sessionId: string, workId: string, id: string) => {
          const requests = await read(work.requests(sessionId, workId, id)) ?? [];
          return !requests.some(request => request.kind === 'permission') || await read(access(sessionId, 'high_risk.execute'))
            ? requests : requests.filter(request => request.kind !== 'permission');
        }
      } } : {}),
      ...(prs ? { pullRequests: { listPendingDecisions: async () => {
        const items = await read(prs.listPendingDecisions()) ?? [];
        const available = await mapLimit(items.filter(item => sourceBySession.has(item.pullRequest.sessionId)), 8, async item => {
          const stored = await read(prs.get(item.pullRequest.id));
          if (stored?.actorId !== actor || stored.revision !== item.revision || !await read(access(stored.sessionId))) return undefined;
          prefetchedPrs.set(stored.id, stored);
          return item;
        });
        return available.filter(item => item !== undefined);
      } } } : {})
    }, sessions.filter(session => sourceBySession.has(session.id)), {
      now, actorFor: async session => await read(access(session.id)) ? actor : undefined
    });
    const items = await read(load()) ?? [];
    const cardMappings = work && openRequest?.startsWith('work_item_')
      ? await read(this.state.cardMappings.list(`lark-work-card:${config.appId}`)) ?? [] : [];
    const rows = await mapLimit(items, 8, async (item): Promise<LarkTaskDashboardDecision | undefined> => {
      const source = sourceBySession.get(item.sessionId)!;
      const group = source.chatType === 'group';
      const session = sessions.find(session => session.id === item.sessionId)!;
      const row: LarkTaskDashboardDecision = {
        requestId: item.id, kind: item.kind, title: group ? privateGroupTaskTitle(session) : item.title,
        source: group ? await chatName(source.chatId) || (source.threadId ? '群话题' : '群聊') : '机器人私聊',
        waitingMs: item.waitingMs
      };
      if (item.id === openRequest) {
        const [objectId, requestId] = item.id.slice(item.kind.length + item.sessionId.length + 2).split(':');
        const pullRequest = objectId && prefetchedPrs.get(objectId);
        const cardId = pullRequest
          ? requestId ? pullRequest.questions.find(question => question.commentId === requestId)?.cardMessageId : pullRequest.cardMessageId
          : cardMappings.filter(mapping => {
            if (mapping.sessionId !== item.sessionId) return false;
            try {
              const stored = JSON.parse(mapping.extra ?? '{}');
              return stored.workId === objectId && stored.chatId === source.chatId && stored.revision === item.revision;
            } catch (error) { unreadable(error); return false; }
          }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.externalId;
        Object.assign(row, await this.originalRequestLink(config, source, cardId));
        if (!(await read(load()))?.some(current => current.id === item.id && current.revision === item.revision)) return undefined;
      }
      return await read(access(item.sessionId)) ? row : undefined;
    });
    return rows.filter(row => row !== undefined);
  }

  private async originalRequestLink(config: StoredLarkConfig, source: { chatId: string; threadId?: string; chatType?: string }, cardId?: string, forkRoot?: string) {
    const { chatId, threadId, chatType } = source;
    let fallbackThreadId = forkRoot ? undefined : threadId;
    if (cardId) {
      try {
        const card = await this.state.service.getMessage(cardId);
        if (card.messageId === cardId && card.chatId === chatId && card.messageType === 'interactive' && !card.deleted
          && (forkRoot ? matchesLarkForkTopic(forkRoot, card) && isBotSenderType(card.sender.type) : !threadId || card.threadId === threadId)
          && card.sender.id && (card.sender.id === config.appId || card.sender.id === this.state.botOpenId)) {
          if (forkRoot) fallbackThreadId = card.threadId;
          const link = safeLarkWebUrl(await this.state.service.getMessageLink(cardId));
          if (link) return { url: link, linkLabel: '打开原请求卡片' };
        }
      } catch { /* Fall back to the request's authorized chat or topic. */ }
    }
    return { url: larkChatUrl(chatId, fallbackThreadId, config.brand), linkLabel: fallbackThreadId ? '回原话题' : chatType === 'group' ? '打开原群' : '回原私聊' };
  }

  /**
   * 任务看板之外等人决定的对象：与 Web 总览「待你决定」同一套汇总，只取看板上没有行的类型，
   * 且只看 /tasks 已经按发送人权限筛出来的那些会话。这些对象的按钮绑在各自的原卡上，所以只给跳转。
   */
  async taskDashboardDecisions(event: LarkMessageEvent, sessions: Map<string, { session: Session; url: string }>, interactions: LarkInteraction[]): Promise<LarkTaskDashboardDecision[]> {
    if (!event.senderOpenId) return [];
    const actorId = event.senderOpenId;
    const items = await collectInbox({
      runtime: {
        getTasks: id => this.state.runtime.getTasks?.(id) ?? Promise.resolve([]),
        ...(this.state.runtime.getInboxTasks ? { getInboxTasks: (id: string) => this.state.runtime.getInboxTasks!(id) } : {})
      },
      store: this.state.workflowOptions.store,
      larkCards: async () => interactions,
      ...(this.state.workflowOptions.workbench ? { workItems: this.state.workflowOptions.workbench.inboxSource() } : {}),
      ...(this.state.workflowOptions.automation?.pullRequests ? { pullRequests: this.state.workflowOptions.automation.pullRequests } : {})
    }, [...sessions.values()].map(entry => entry.session), {
      actorFor: () => actorId,
      kinds: new Set(['plan', 'work_item_confirm', 'work_item_revision', 'work_item_answer', 'work_item_request', 'pull_request_confirm', 'pull_request_question'])
    }).catch(error => { this.state.log.warn({ error }, '读取任务看板的待决定对象失败'); return []; });
    return items.map(item => ({ kind: item.kind, title: item.title, session: item.sessionTitle, waitingMs: item.waitingMs, url: sessions.get(item.sessionId)?.url }));
  }

  /** /tasks 列出的任务：只有发送人能看结果的那些。 */
  async taskDashboardEntries(event: LarkMessageEvent, config: StoredLarkConfig) {
    return (await this.taskDashboardData(event, config)).entries;
  }

  async taskDashboardData(event: LarkMessageEvent, config: StoredLarkConfig) {
    if (!event.senderOpenId) throw new LarkServiceError('LARK_IDENTITY_REQUIRED', '缺少当前成员身份。', 403);
    const entries: LarkTaskDashboardEntry[] = [];
    const sessions = new Map<string, { session: Session; url: string }>();
    const interactions = await this.parts.core.workflows.list(config.appId);
    const interactionsByTask = new Map<string, { pending?: LarkInteraction; result?: LarkInteraction; deferred?: LarkInteraction }>();
    const boot = this.parts.core.workflows.boot;
    for (const item of interactions) {
      let records = interactionsByTask.get(item.taskId);
      if (!records) { records = {}; interactionsByTask.set(item.taskId, records); }
      if (item.kind === 'result') records.result ??= item;
      else if (item.state === 'pending' && item.boot === boot) records.pending ??= item;
      if (item.kind === 'ask' && item.durable && !item.reissuedAs) records.deferred = item;
    }
    let continuations: Awaited<ReturnType<typeof readDeferredQuestionContinuations>> | undefined;
    // Agent 显示名只查一次；查不到名字就退化成 agentId，绝不留空让读者猜是谁在跑。
    const agentNames = new Map((await this.state.runtime.listAgents?.().catch(() => []) ?? []).map(agent => [agent.id, agent.name] as const));
    for (const mapping of await this.state.cardMappings.list(larkCardChannel(config.appId))) {
      const saved = parseCardTask(mapping.extra ?? '{}');
      if (saved.app_id !== config.appId || !saved.runtime_task_id) continue;
      if (event.chatType === 'group' ? saved.chat_id !== event.chatId : saved.sender_open_id !== event.senderOpenId) continue;
      if (saved.chat_type !== 'group' && saved.chat_id !== event.chatId) continue;
      try {
        if (!await this.parts.core.currentAccess(config, saved.chat_id, saved.chat_type ?? 'group', event.senderOpenId, 'task.view_result', mapping.sessionId)) continue;
      } catch { continue; }
      const session = await this.state.runtime.getSession(mapping.sessionId);
      const task = await readLarkRuntimeTask(this.state.runtime, mapping.sessionId, saved.runtime_task_id);
      if (!session || !task) continue;
      const { pending, result, deferred: candidate } = interactionsByTask.get(task.id) ?? {};
      const question = task.status === 'cancelled' && candidate?.sessionId === mapping.sessionId && candidate.turn === (saved.turn ?? 1) ? candidate : undefined;
      if (question?.state === 'answered' || question?.state === 'resolving') {
        continuations ??= await readDeferredQuestionContinuations(this.state.workflowOptions.store, config.appId);
      }
      const questionStatus = question && deferredQuestionStatus(question, continuations?.get(question.id));
      const url = larkChatUrl(saved.chat_id, saved.thread_id, config.brand);
      const privateGroupSummary = event.chatType !== 'group' && saved.chat_type === 'group';
      const taskReport = questionStatus || privateGroupSummary ? undefined : await this.state.runtime.getSessionTaskReport?.(mapping.sessionId);
      // 行内操作只认本进程内存里的活任务：重启后 tasks Map 为空，渲染不出按钮
      // （actionTaskId 缺省），避免发出主控无法定位的死按钮；slash 命令仍是兜底入口。
      const liveTask = this.state.tasks.get(mapping.externalId);
      const resolvedUnknown = task.status === 'reconcile_required'
        && (await this.state.runtime.getInboxTasks?.(session.id))?.some(item => item.id === task.id && item.resolvedUnknown);
      const recovery = !resolvedUnknown && ['queued', 'reconcile_required', 'legacy_unresolved'].includes(task.status)
        ? await describeLarkTaskRecovery(this.state.runtime, mapping.sessionId, task.id, task.status) : undefined;
      const quotaResume = task.status === 'failed' ? await this.parts.reconcile.quotaResume.describe(session.id, task.id) : undefined;
      const matter = this.state.runtime.getMatter?.(session.id);
      const title = privateGroupSummary ? privateGroupTaskTitle(session) : session.name ? `${session.name} · ${saved.task_name}` : saved.task_name;
      sessions.set(session.id, { session, url });
      entries.push({ ...(taskReport?.taskId === task.id ? { taskReport } : {}),
        ...(matter ? { matter: { id: matter.id, sessionId: session.id, ...(!privateGroupSummary ? { title: matter.title, ...(session.name ? { sessionName: session.name } : {}) } : {}), superseded: matter.supersededSessionIds?.includes(session.id) } } : {}),
        taskId: task.id, title, workspace: session.cwd, agent: agentNames.get(session.agentId) ?? session.agentId, status: resolvedUnknown ? 'unknown' : questionStatus ?? (pending && task.status === 'running'
        ? pending.kind === 'ask' ? 'waiting_for_answer' : 'waiting_for_permission' : task.status),
        updatedAt: questionStatus ? question!.updatedAt : task.updatedAt, url,
        ...(questionStatus === 'awaiting_answer' ? { detail: '请在原提问卡答复。' } : {}),
        ...(quotaResume ? { detail: quotaResume } : {}),
        ...(recovery ? { ...(!privateGroupSummary ? { detail: recovery.markdown } : {}), blocked: recovery.blocked } : {}),
        ...(liveTask ? {
          actionTaskId: mapping.externalId,
          turn: liveTask.turn,
          ...(liveTask.retryable === false ? { retryable: false } : {})
        } : {}),
        ...(pending && pending.kind === 'permission' && task.status === 'running'
          ? {
              pendingApproval: {
                ...(!privateGroupSummary ? { commandSummary: pending.question } : {})
              }
            }
          : {}),
        ...(result && ['pending', 'accepted', 'needs_changes'].includes(result.state) ? { feedback: result.state as 'pending' | 'accepted' | 'needs_changes' } : {}) });
    }
    return { entries, sessions, interactions };
  }

  private workflowDependencies(workflows: NonNullable<typeof this.parts.core.workflows>): WorkflowServices {
    return {
      workflows,
      chatModeResolver: this.state.chatModeResolver,
      workflowReply: this.workflowReply.bind(this),
      saveTaskDashboardOrigin: this.parts.runner.saveTaskDashboardOrigin.bind(this.parts.runner),
      taskDashboard: this.taskDashboard.bind(this),
      expiredAskPrompt
    };
  }

  async routeWorkflow(event: LarkMessageEvent, config: StoredLarkConfig, prompt: string, scope: { id: string; prompt?: string }, receipts?: LarkCommandReceipts, allowBotResponse?: LarkBotResponseGate): Promise<boolean> {
    const parsed = parseSlashCommand(prompt);
    const quoted = await this.parts.core.workflows.quoted(config.appId, event);
    const names = ['tasks', 'answer', 'approve', 'reject'];
    if (!quoted && (!parsed || !names.includes(parsed.name))) return false;
    if (isBotSenderType(event.senderType)) {
      const refusal = '任务操作需由人类成员发起。';
      if (!allowBotResponse || await allowBotResponse({ reason: 'command_rejected', detail: refusal })) await this.workflowReply(event, config, refusal, { failed: true });
      return true;
    }
    try {
      const command = parsed && resolveLarkCommand(parsed)?.workflow;
      const input = { event, config, prompt, scope, quoted, parsed, receipts };
      // 引用一次问多题的卡片说「停一下」：是要停下任务，不是回答。
      if (quoted?.kind === 'ask' && !parsed && larkControlPhrase(prompt) === 'stop' && this.parts.core.workflows.asksGroup(quoted)) return false;
      const deps = this.workflowDependencies(this.parts.core.workflows);
      if (parsed?.name === 'tasks' && command) return await command(deps, input);
      // 引用计划卡回复：「批准」「取消」按按钮处理，其余文字是修改意见。斜杠命令照常走命令路由。
      if (quoted?.kind === 'plan' && !parsed) {
        const result = await this.parts.core.workflows.respond({ appId: config.appId, chatId: event.chatId, actorId: event.senderOpenId, requestId: quoted.id, action: planReplyAction(prompt), answer: prompt });
        await this.workflowReply(event, config, result);
        return true;
      }
      if (quoted?.kind === 'result' && prompt.trim() === '验收通过') {
        const result = await this.parts.core.workflows.respond({ appId: config.appId, chatId: event.chatId, actorId: event.senderOpenId, requestId: quoted.id, action: 'accept' });
        await this.parts.cards.refreshResultFeedback(config, quoted.id).catch(error => this.state.log.warn({ error }, '验收已记录，卡片刷新失败'));
        await this.workflowReply(event, config, result);
        return true;
      }
      if (quoted?.kind === 'result' && (!parsed || !names.includes(parsed.name))) {
        if (!event.senderOpenId || !await this.parts.core.authorizeInteraction(quoted, event.senderOpenId, 'run.interrupt')) throw new LarkServiceError('LARK_INTERACTION_DENIED', '当前账号无权修改此任务。', 403);
        const mapping = (await this.state.cardMappings.get(larkCardChannel(config.appId), quoted.event.messageId))!;
        const saved = parseCardTask(mapping.extra!);
        if (!saved.scope_id) throw new LarkServiceError('LARK_CONTEXT_MISSING', '原任务上下文不可恢复，请发送新的任务目标。', 409);
        if (quoted.state === 'pending') {
          await this.parts.core.workflows.respond({ appId: config.appId, chatId: event.chatId, actorId: event.senderOpenId, requestId: quoted.id, action: 'changes' });
          await this.parts.cards.refreshResultFeedback(config, quoted.id).catch(error => this.state.log.warn({ error }, '修改要求已记录，卡片刷新失败'));
        }
        // A follow-up after acceptance is a new task in the same context; the
        // accepted result remains an accurate record of the previous version.
        scope.id = saved.scope_id;
        return false;
      }
      return await (command ?? answerWorkflow)(deps, input);
    } catch (error) {
      await this.workflowReply(event, config, larkFailureText(event.chatType, error, '这次操作没有完成，请稍后再试；还是不行，请联系管理员。'), { failed: true });
    }
    return true;
  }

  private async pendingAskCandidates(event: LarkMessageEvent, config: StoredLarkConfig, scopeId: string): Promise<LarkInteraction[]> {
    const candidates: LarkInteraction[] = [];
    let continued: Promise<string | undefined> | undefined;
    for (const record of await this.parts.core.workflows.pendingAsks(config.appId)) {
      // 话题续接了发起人顶层任务的会话：那个会话里等着的提问，也收本人在这个话题里的回答。
      continued ??= this.threadContinuation(event, config, scopeId).then(session => session?.id);
      if (record.sessionId === await continued && record.event.chatId === event.chatId && record.event.senderOpenId === event.senderOpenId) { candidates.push(record); continue; }
      if (record.event.threadId && event.threadId && record.event.threadId !== event.threadId) continue;
      const originalRoot = record.event.rootId ?? (record.event.threadId ? larkMessageAnchor(record.event) : undefined);
      const replyRoot = event.rootId ?? (event.threadId ? larkMessageAnchor(event) : undefined);
      if (originalRoot !== replyRoot) continue;
      if (record.event.chatId === event.chatId && record.event.senderOpenId === event.senderOpenId
        && await resolveLarkScopeId(record.event, config, this.state.chatModeResolver) === scopeId) candidates.push(record);
    }
    return candidates;
  }

  /**
   * 群参与开启时，这轮对话的根消息由同一用户发出，这条回复针对根消息或本机器人的消息、没有 @ 任何人，
   * 且对应会话仍在进行：它是在继续和机器人对话，不必再 @。回复其他人的消息保持原有路由。
   */
  async continuesOwnRequest(event: LarkMessageEvent, config: StoredLarkConfig, durable = false): Promise<boolean> {
    const rootId = event.rootId?.trim();
    const parentId = event.parentId?.trim();
    if (event.chatType !== 'group' || event.senderType !== 'user' || !event.senderOpenId || !rootId || rootId === event.messageId
      || event.mentions.length || !this.state.botOpenId || !this.state.groupManager) return false;
    try {
      if (await this.state.workflowOptions.participation!.mode({ appId: config.appId, chatId: event.chatId }) === 'off') return false;
      const scopeId = await resolveLarkScopeId(event, config, this.state.chatModeResolver);
      // 续接了发起人顶层会话的话题没有自己的会话，按它续接的那个会话算。
      if (!await this.state.groupManager.hasActiveSession(config, event, scopeId) && !await this.threadContinuation(event, config, scopeId)) return false;
      const root = await this.state.service.getMessage(rootId);
      if (root.messageId !== rootId || root.chatId !== event.chatId || root.deleted || root.sender.type !== 'user' || root.sender.id !== event.senderOpenId
        || await isSideMessage(root, config.appId, this.state.workflowOptions.store)) return false;
      // 话题会话本身证明机器人接过这个话题；普通群按人归属的会话证明不了，根消息必须是 @ 本机器人的请求。
      // 消息读取接口把被 @ 的机器人报成 app_id，实时事件里才是 open_id，两种都认。
      if (!event.threadId?.trim() && !root.mentions.some(mention => mention.id === this.state.botOpenId || mention.idType === 'app_id' && mention.id === config.appId)) return false;
      if (!parentId || parentId === rootId) return true;
      const parent = await this.state.service.getMessage(parentId);
      return parent.messageId === parentId && parent.chatId === event.chatId && !parent.deleted
        && !await isSideMessage(parent, config.appId, this.state.workflowOptions.store)
        && ['app', 'bot'].includes(parent.sender.type ?? '') && (parent.sender.id === config.appId || parent.sender.id === this.state.botOpenId);
    } catch (error) { if (durable) throw error; return false; }
  }

  /** 查不到或查询出错都当作不续接，按原逻辑新建会话。 */
  async threadContinuation(event: LarkMessageEvent, config: StoredLarkConfig, scopeId: string) {
    try { return await findLarkThreadContinuation(this.state.runtime, config, event, scopeId, this.state.cardMappings); }
    catch (error) {
      this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '查询话题续接的会话失败，按新话题处理');
      return undefined;
    }
  }

  async continuesPendingAsk(event: LarkMessageEvent, config: StoredLarkConfig, durable = false, voice = false): Promise<boolean> {
    if (!mayAnswerAsk(event) || !voice && !['text', 'post', 'rich_text'].includes(event.messageType)) return false;
    try {
      // 语音此时还没识别，只认不挑内容的提问：空串只有不带选项的提问接受。
      let reply = '';
      if (!voice) {
        const { prompt, resources } = await parsePrompt(event, this.state.botOpenId);
        if (!prompt.trim() || resources.length || parseSlashCommand(prompt)) return false;
        reply = prompt;
      }
      const scopeId = await resolveLarkScopeId(event, config, this.state.chatModeResolver);
      return (await this.pendingAskCandidates(event, config, scopeId)).some(record => this.parts.core.workflows.acceptsReply(record, reply, this.addressesAsk(event, reply)));
    } catch (error) { if (durable) throw error; return false; }
  }

  /** 这句话能不能算作对一组问题的统一回复：是在对机器人说（私聊或 @ 了它），而且不是控制语。 */
  addressesAsk(event: LarkMessageEvent, text: string) {
    const { botOpenId } = this.state;
    const addressed = event.chatType === 'p2p' || event.mentions.some(mention => botOpenId ? mention.openId === botOpenId : mention.mentionedType === 'bot');
    return addressed && !isControlReply(text);
  }

  /** 打字回复时可能收下这条语音的提问；内容要识别后才知道，由调用方用 acceptsReply 判定。 */
  async voiceAskCandidates(event: LarkMessageEvent, config: StoredLarkConfig, scopeId: string) {
    return mayAnswerAsk(event) ? this.pendingAskCandidates(event, config, scopeId) : [];
  }

  async routePendingAsk(event: LarkMessageEvent, config: StoredLarkConfig, prompt: string, resources: LarkMessageResource[], scope: { id: string; prompt?: string }, inbox: LarkInboxRecord | undefined, recovering: boolean): Promise<boolean> {
    if (!mayAnswerAsk(event) || !['text', 'post', 'rich_text'].includes(event.messageType)
      || !prompt.trim() || resources.length || parseSlashCommand(prompt)) return false;
    let requestId = inbox?.workflowRequestId;
    if (!requestId) {
      // Recovery must not reinterpret an old message as a reply to a new ask.
      if (recovering) return false;
      // 带选项的提问只认对得上某个选项的回复，其余文字按普通消息处理。
      const candidates = (await this.pendingAskCandidates(event, config, scope.id)).filter(record => this.parts.core.workflows.acceptsReply(record, prompt, this.addressesAsk(event, prompt)));
      if (!candidates.length) return false;
      if (candidates.length > 1) {
        if (inbox) await this.parts.core.inbox.update(inbox, { state: 'command' });
        await this.workflowReply(event, config, '当前有多个问题等待回答，请引用要回答的提问卡片回复。');
        return true;
      }
      requestId = candidates[0]!.id;
      // Pin the waiter before answering: if acknowledgement fails or the
      // daemon restarts, this message can never answer a later question.
      if (inbox) await this.parts.core.inbox.update(inbox, { workflowRequestId: requestId });
    }
    try {
      const result = await this.parts.core.workflows.respond({ appId: config.appId, chatId: event.chatId, actorId: event.senderOpenId, requestId, action: 'answer', answer: prompt });
      await this.workflowReply(event, config, result);
    } catch (error) {
      const handover = expiredAskPrompt(error, prompt);
      if (handover) { scope.prompt = handover; return false; }
      await this.workflowReply(event, config, larkFailureText(event.chatType, error, '这次操作没有完成，请稍后再试；还是不行，请联系管理员。'), { failed: true });
    }
    return true;
  }

  scheduleTaskAgentPoll(config: StoredLarkConfig) {
    if (this.state.stopped || this.state.taskAgentTimer) return;
    this.state.taskAgentTimer = setTimeout(() => {
      this.state.taskAgentTimer = undefined;
      if (this.state.stopped) return;
      void timeLoop('lark.task-agent-poll', this.state.log, () => this.pollLarkTaskDispatches(config), undefined, config.appId)
        .catch(error => this.state.log.warn({ error, appId: config.appId }, '飞书任务智能体通道轮询失败，下一轮重试'))
        .finally(() => this.scheduleTaskAgentPoll(config));
    }, this.state.taskAgentIntervalMs);
    this.state.taskAgentTimer.unref();
  }

  /**
   * 拉取分配给本机器人的飞书任务并逐条交给消息入口。返回本轮真正派出去的条数。
   *
   * 认领与交接必须成对：claimLarkTaskDispatches 先把任务在账本上认领下来，交接抛错时
   * 这里把尚未进入持久化 inbox 的认领退回；进程中断的遗留认领由下一进程接手。
   */
  async pollLarkTaskDispatches(config: StoredLarkConfig): Promise<number> {
    const store = this.state.workflowOptions.store;
    if (this.state.stopped) return 0;
    if (this.state.taskAgentRun) return this.state.taskAgentRun;
    const run = (async () => {
      // 定时器和事件带的可能是启动时的旧配置：监听开关与白名单门按当前保存的配置判断，与 handle 同口径。
      const current = await readLarkConfig(store, config.appId);
      if (!current?.listening) return 0;
      const intake = await claimLarkTaskDispatches({
        appId: config.appId, client: this.state.service, store, botConfig: current, log: this.state.log,
        hasHandoff: dispatch => store.get(`lark.inbox.${config.appId}.${dispatch.event.messageId}`).then(Boolean)
      });
      if (intake.status !== 'ready') return 0;
      let dispatched = 0;
      try {
        for (const dispatch of intake.dispatches) {
          if (this.state.stopped) break;
          try {
            await this.calls.handle(dispatch.event, config);
            if (await store.get(`lark.inbox.${config.appId}.${dispatch.event.messageId}`)) dispatched++;
          } catch (error) {
            this.state.log.warn({ error, taskGuid: dispatch.taskGuid }, '飞书任务交接失败，未入站任务等待下一轮重派');
          }
        }
      } finally {
        // The inbox owns handed-off tasks, including received tasks awaiting recovery.
        // Release every remaining claim on stop, early handle return, or failure.
        for (const dispatch of intake.dispatches) {
          if (await store.get(`lark.inbox.${config.appId}.${dispatch.event.messageId}`)) continue;
          await releaseLarkTaskClaim(store, dispatch.ledgerKey, dispatch.claimValue)
            .catch(error => this.state.log.error({ error, taskGuid: dispatch.taskGuid }, '退回飞书任务认领失败'));
        }
      }
      return dispatched;
    })().finally(() => { if (this.state.taskAgentRun === run) this.state.taskAgentRun = undefined; });
    this.state.taskAgentRun = run;
    return run;
  }

  /**
   * task.task.update_user_access_v2（含 task_assignees_update）事件入口：立即走一次与
   * 定时轮询完全相同的认领流程，不必等下一轮轮询。幂等性由 claimLarkTaskDispatches 的
   * ledger CAS 与 taskAgentRun 的在途合并共同保证——重复事件、事件与轮询并发都只会认领
   * 一次。通道未激活时 pollLarkTaskDispatches 内部直接返回 0，无需在此重复判定。
   * 不 await：事件回调不能被一次交接拖死，失败由保留的定时轮询兜底重试。
   */
  handleTaskAssigneesUpdate(config: StoredLarkConfig): void {
    void this.pollLarkTaskDispatches(config)
      .then(dispatched => {
        if (dispatched > 0) this.state.log.info({ appId: config.appId, dispatched }, '飞书任务指派人变更事件触发即时认领');
      })
      .catch(error => this.state.log.warn({ error, appId: config.appId }, '飞书任务事件触发认领失败，等待轮询兜底'));
  }
}
