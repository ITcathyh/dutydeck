import type { CoordinatorState } from './state.js';
import { agentSettingsConfirmKind, parseAgentSettings, showAgentSettings } from '../agent-tools/settings.js';
import { createHash } from 'node:crypto';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { parseLarkNewSession } from '../session/new-session.js';
import { pageLarkTaskDashboard } from '../workflow/task-dashboard.js';
import { describeScheduleTrigger, RuntimeError } from '@dutydeck/shared';
import { visibleSchedules } from '../cards/schedule-command.js';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { externalGroupDeniedReason } from '../../bots/group-facts.js';
import { larkCommandEcho, parseSlashCommand, routeLarkCommand } from '../commands/commands.js';
import { buildRepairConfirmCard } from './repair.js';
import { larkGroupKey, larkSessionConfigKey } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { PersistedLarkCardTask } from './coordinator.js';
import { parseOptionalCardTask, requestMessageId } from './persisted-card-task.js';
import { type LarkCommandPrompt, larkCardChannel } from './core.js';
import { AgentCommandParamError, agentCommandConfirmSummary, agentCommandPlan, larkAgentCommandKind, type LarkAgentCommandRequest, type LarkAgentViewRequest, type LarkAgentSettingsRequest } from '../agent-tools/command.js';
import type { LarkConfirmRecord } from '../cards/confirm-cards.js';
import type { LarkCommandReceipts, IntakeDependencies } from './inbound.js';
import type { LarkChatCommands } from './chat-commands.js';
import type { LarkWorkflowRoutes } from './workflow-route.js';
import type { LarkCoordinatorInbound } from './inbound.js';

const larkPlainText = (markdown: string) => markdown.replace(/\*\*/g, '').trim();

export class LarkAgentCommands {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: IntakeDependencies,
    private readonly calls:
      & Pick<LarkChatCommands, 'larkRouteCapabilities' | 'routeChatCommand'>
      & Pick<LarkWorkflowRoutes, 'taskDashboardData' | 'taskDashboardDecisions' | 'routeWorkflow' | 'threadContinuation'>
      & Pick<LarkCoordinatorInbound, 'handle'>
  ) {}

  /** 代办命令的出处：按这一轮的卡片记录找回请求消息、会话 scope 和机器人配置。 */
  async agentCommandOrigin(request: { sessionId: string; taskId: string }) {
    const store = this.state.workflowOptions.store;
    const current = this.state.reconcileConfig ? await readLarkConfig(store, this.state.reconcileConfig.appId) : undefined;
    if (!current?.listening) throw new RuntimeError('AGENT_COMMAND_UNAVAILABLE', '机器人当前不在监听，现在不能代办命令。', 503);
    let origin: { externalId: string; saved: PersistedLarkCardTask } | undefined;
    for (const mapping of await this.state.cardMappings.list(larkCardChannel(current.appId))) {
      const saved = mapping.sessionId === request.sessionId ? parseOptionalCardTask(mapping.extra) : undefined;
      if (saved?.runtime_task_id === request.taskId && saved.scope_id) { origin = { externalId: mapping.externalId, saved }; break; }
    }
    const messageId = origin && requestMessageId(origin.externalId, origin.saved);
    // 采纳的建议挂在建议卡下面，卡片没有入站记录：用这一轮自己登记的请求，回复位置仍是那张卡。
    const record = messageId ? await this.parts.core.inbox.lookup(current.appId, messageId) ?? await this.parts.core.inbox.lookup(current.appId, origin!.externalId) : undefined;
    const requested = record && (record.event.messageId === messageId ? record.event : { ...record.event, messageId: messageId!, replyMessageId: undefined });
    if (!origin || !requested) throw new RuntimeError('AGENT_COMMAND_ORIGIN_MISSING', '找不到这一轮的飞书消息，不能代办命令。', 409);
    const { saved } = origin;
    const config = saved.chat_type === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(current, saved.chat_id) : current;
    // 话题根要带上：话题续接发起人顶层会话时，重启后靠它找回那个会话。
    const place = { chatId: saved.chat_id, chatType: saved.chat_type ?? 'group', ...(requested.threadId ? { threadId: requested.threadId } : {}), ...(requested.rootId ? { rootId: requested.rootId } : {}) };
    return { config, requested, place, scopeId: saved.scope_id! };
  }

  /**
   * Agent 代发的命令（dutydeck agent 的写入命令、旧入口 dutydeck command，见 lark/agent-tools/command.ts）。按这一轮的卡片记录找回请求消息和会话 scope：
   * 查看类以发起人的身份、在请求消息下立即执行；会改东西的在请求消息下发确认卡，点「确认」后再执行。dryRun 只返回将要做什么，不执行、不发卡。
   */
  async agentCommand(request: LarkAgentCommandRequest): Promise<Record<string, unknown>> {
    return this.agentCommandAt(request, await this.agentCommandOrigin(request));
  }

  async agentCommandAt(request: LarkAgentCommandRequest, origin: Awaited<ReturnType<LarkAgentCommands['agentCommandOrigin']>>, notice?: string, requireDelivery = false): Promise<Record<string, unknown>> {
    const { parsed, summary, confirm } = agentCommandPlan(request.command);
    const { config, requested, place, scopeId } = origin;
    if (parsed.name === 'resume' && !parsed.args.length && !request.dryRun) {
      const target = (await this.parts.routing.closedScopeSessions(config, requested, scopeId))[0];
      if (!target) throw new Error('本话题没有可恢复的已关闭会话。');
      return this.agentCommandAt({ ...request, command: `/resume ${target.session.id}` }, origin, notice, requireDelivery);
    }
    if (parsed.name === 'new' || parsed.name === 'fork') {
      // Agent 看不到 Agent 编号：填错时直接退回可用编号让它改，不发一张注定失败的确认卡。
      const agentId = parseLarkNewSession(parsed.argsText).launchOptions?.agentId;
      const agents = agentId ? await this.state.runtime.listAgents?.() ?? [] : [];
      if (agentId && !agents.some(agent => agent.id === agentId)) {
        const available = agents.map(agent => `${agent.id}（${agent.name}）`).join('、') || '无';
        throw new AgentCommandParamError('AGENT_COMMAND_INVALID', `没有编号为 ${agentId} 的 Agent。可用：${available}。`, [{ name: '--agent', reason: `没有编号为 ${agentId} 的 Agent；可用：${available}` }]);
      }
    }
    // /grant @成员：成员要在用户这条消息里被 @ 过，按名字对上那条提及（命令层只认真实的提及）。
    const mentioned = requested.mentions.filter(mention => mention.openId && mention.openId !== this.state.botOpenId);
    const members = request.members ?? (parsed.name === 'grant' || parsed.name === 'revoke'
      ? parsed.argsText.split(/\s+(?=@)/).filter(Boolean).map(name => name.replace(/^@/, '')) : []);
    const missing = members.filter(name => !mentioned.some(mention => mention.name === name));
    if (missing.length) {
      const seen = mentioned.length ? `这条消息 @ 过：${mentioned.map(mention => mention.name).join('、')}` : '这条消息没有 @ 任何成员';
      throw new AgentCommandParamError('INVALID_ARGUMENT', `${missing.join('、')} 没有在用户这条消息里被 @ 过。`, missing.map(name => ({ name: '--member', reason: `${name} 没有在用户这条消息里被 @ 过；${seen}` })),
        '只能操作用户在这条消息里 @ 过的成员；需要的话请用户在消息里 @ 要操作的人。');
    }
    const mentions = mentioned.filter(mention => members.includes(mention.name));
    for (const name of members) {
      if (new Set(mentions.filter(mention => mention.name === name).map(mention => mention.openId)).size > 1) {
        throw new AgentCommandParamError('INVALID_ARGUMENT', `消息里有多位成员叫 ${name}，请单独 @ 要操作的人。`, [{ name: '--member', reason: '同名成员无法区分' }]);
      }
    }
    const confirmSummary = `${notice ? `${notice}\n\n` : ''}${agentCommandConfirmSummary(summary, parsed.raw)}`;
    if (request.dryRun) {
      const route = routeLarkCommand(parsed.raw, { capabilities: this.calls.larkRouteCapabilities(), operator: { kind: 'user', allowlisted: true } });
      if (route.kind === 'unavailable') throw new RuntimeError('AGENT_COMMAND_UNAVAILABLE', route.reason, 409);
      const repair = parsed.name === 'repair' ? buildRepairConfirmCard(config.appId) : undefined;
      const card = confirm ? { title: '待确认的操作', body: confirmSummary } : repair ? { title: repair.title, body: repair.markdown }
        : parsed.name === 'pr' ? { title: '/pr 需要确认', body: '执行时生成：要推送的 dutydeck/ 分支、提交和 PR 标题。' } : undefined;
      return { dryRun: true, command: parsed.raw, summary, needsConfirmation: Boolean(card), ...(card ? { confirmCard: card } : {}),
        effect: confirm ? '在本轮请求消息下发确认卡；发起人或有权限的人点「确认」后，以点击人的身份执行，和他在原话题自己发这条命令一样。'
          : card ? '执行后在本轮请求消息下发这张确认卡；用户在卡上确认后才真正执行。' : '以本轮发起人的身份立即执行，结果卡发在本轮请求消息下。' };
    }
    // 这一轮执行期间群变成不许响应的外部群：不在群里发回执和确认卡，也不执行。
    if (await this.parts.core.externalGroupDenied(config.appId, place.chatId, place.chatType)) throw new RuntimeError('AGENT_COMMAND_REJECTED', `${externalGroupDeniedReason}命令没有执行。`, 403);
    if (!confirm) {
      // 回执挂在请求消息下；去重键按命令区分，同一轮代发 /help 1 和 /help 2 各回一张卡。
      const replyKey = createHash('sha256').update(`${requested.messageId}\n${parsed.raw}`).digest('hex').slice(0, 24);
      const receipts: LarkCommandReceipts = { capture: false, cards: [], ...(notice ? { notice } : {}) };
      await this.runAgentCommand({ ...this.agentCommandEvent(config, { ...place, messageId: requested.messageId }, request.actorId, parsed.raw, mentions), agentAction: request.action, replyKey }, config, parsed.raw, scopeId, undefined, receipts);
      if (requireDelivery && receipts.deliveryFailed) throw new RuntimeError('AGENT_COMMAND_CARD_FAILED', '确认卡或回执没发出去。', 502);
      if (!request.action) return { executed: true, message: '已执行，结果卡已发到对话里。不用复述卡片内容，也不要让用户再发命令。' };
      // dutydeck agent 这里只有自己发确认卡的命令（/pr、/repair）：卡没发成就如实报错。
      const failed = receipts.cards.find(card => card.failed);
      if (failed) throw new RuntimeError('AGENT_COMMAND_REJECTED', larkPlainText(failed.markdown), 409);
      return { pendingConfirmation: true, message: '已发确认卡，用户在卡上确认后才执行。只回一句已发确认卡，不要说已完成，也不要让用户发命令。' };
    }
    const confirmations = this.state.workflowOptions.participation?.confirmations;
    if (!confirmations) throw new RuntimeError('AGENT_COMMAND_UNAVAILABLE', '当前服务不能发确认卡，现在不能代办这条命令。', 503);
    const record = await confirmations.request({ kind: larkAgentCommandKind(config.appId), scope: { appId: config.appId, chatId: place.chatId }, requesterId: request.actorId,
      replyTo: { messageId: requested.messageId, ...(requested.threadId ? { threadId: requested.threadId } : {}) }, dedupeKey: `${requested.messageId}:${parsed.raw}`,
      title: '待确认的操作', summary: confirmSummary,
      payload: { command: parsed.raw, session_id: request.sessionId, scope_id: scopeId, chat_type: place.chatType, ...(place.threadId ? { thread_id: place.threadId } : {}), ...(place.rootId ? { root_id: place.rootId } : {}), mentions: JSON.stringify(mentions) } });
    if (!record?.cardMessageId) throw new RuntimeError('AGENT_COMMAND_CARD_FAILED', '确认卡没发出去。', 502);
    return { pendingConfirmation: true, message: '已发确认卡，用户点「确认」后才执行。只回一句已发确认卡，不要说已完成，也不要让用户发命令。' };
  }

  /**
   * dutydeck agent 的查看类：以这一轮发起人的身份，走和他在原话题发这条命令同一条路（权限一致），回执不发卡，
   * 和卡片同样的文本连同结构化数据交回给 Agent。/tasks 直接取导航卡的数据。
   */
  async agentView(request: LarkAgentViewRequest): Promise<Record<string, unknown>> {
    const { config, requested, place, scopeId } = await this.agentCommandOrigin(request);
    const command = { status: '/status', agents: '/agents', tasks: '/tasks', queue: '/queue', schedules: '/schedule', ci: '/ci' }[request.view];
    const event = this.agentCommandEvent(config, { ...place, messageId: requested.messageId }, request.actorId, command, []);
    if (request.view === 'tasks') {
      const { entries, sessions, interactions } = await this.calls.taskDashboardData(event, config);
      const { page, totalPages, entries: items } = pageLarkTaskDashboard(entries, request.page ?? 1);
      const decisions = await this.calls.taskDashboardDecisions(event, sessions, interactions);
      return { page, totalPages, total: entries.length, decisions: decisions.map(({ kind, title, session, waitingMs, url }) => ({ kind, title, ...(session ? { session } : {}), waitingMs, ...(url ? { url } : {}) })), tasks: items.map(entry => ({ taskId: entry.taskId, title: entry.title, status: entry.status, agent: entry.agent, workspace: entry.workspace,
        updatedAt: entry.updatedAt, ...(entry.taskReport ? { taskReport: entry.taskReport } : {}), ...(entry.url ? { url: entry.url } : {}), ...(entry.detail ? { detail: entry.detail } : {}), ...(entry.feedback ? { feedback: entry.feedback } : {}),
        ...(entry.pendingApproval ? { pendingApproval: entry.pendingApproval.commandSummary } : {}) })) };
    }
    const receipts: LarkCommandReceipts = { capture: true, cards: [] };
    await this.runAgentCommand(event, config, command, scopeId, undefined, receipts);
    const card = receipts.cards.at(-1);
    if (!card) throw new RuntimeError('AGENT_COMMAND_FAILED', '命令没有给出结果。', 500);
    if (card.failed) throw new RuntimeError('AGENT_COMMAND_REJECTED', larkPlainText(card.markdown), 403);
    return { ...await this.agentViewData(request, config), text: card.markdown };
  }

  /** 查看类的结构化数据：命令已按发起人的权限执行成功后才读。 */
  private async agentViewData(request: LarkAgentViewRequest, config: StoredLarkConfig): Promise<Record<string, unknown>> {
    const { sessionId, actorId } = request;
    const automation = this.state.workflowOptions.automation;
    switch (request.view) {
      case 'status': {
        const session = await this.state.runtime.getSession(sessionId).catch(() => undefined);
        const tasks = await this.state.runtime.getTasks?.(sessionId).catch(() => []) ?? [];
        const count = (...statuses: string[]) => tasks.filter(task => statuses.includes(task.status)).length;
        return { sessionId, agent: session?.agentId ?? config.defaultAgentId, ...(session && config.defaultAgentId && session.agentId !== config.defaultAgentId ? { configuredAgent: config.defaultAgentId } : {}),
          ...(session?.model ? { model: session.model } : {}), ...(session?.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
          workspace: session?.cwd ?? config.workspace, state: session?.state ?? 'missing',
          running: count('running'), queued: count('queued'), needsReview: count('reconcile_required', 'legacy_unresolved') };
      }
      case 'agents':
        return { agents: (await this.state.runtime.listAgents?.() ?? []).map(agent => ({ id: agent.id, name: agent.name, ...(agent.version?.trim() ? { version: agent.version.trim() } : {}), default: agent.id === config.defaultAgentId })) };
      case 'queue':
        return { queued: (await this.state.runtime.getTasks?.(sessionId) ?? []).filter(task => task.status === 'queued').map((task, index) => ({ index: index + 1, taskId: task.id, prompt: task.prompt })) };
      case 'schedules':
        return { schedules: automation ? (await visibleSchedules(automation, sessionId, actorId)).map(item => ({ id: item.id, name: item.name, prompt: item.prompt, enabled: item.enabled,
          ...(item.wait ? { waitingFor: item.wait } : { when: describeScheduleTrigger(item.trigger, item.timezone), ...(item.nextDueAt ? { nextDueAt: item.nextDueAt } : {}) }),
          ...(item.ownership ? { ownership: item.ownership } : {}) })) : [] };
      default: {
        const records = automation ? await automation.listBySession(sessionId, actorId) : undefined;
        return {
          waits: (records?.subscriptions ?? []).map(item => ({ id: item.id, status: item.status, repository: item.repository.slug, headSha: item.headSha, expiresAt: item.expiresAt, ...(item.error ? { error: item.error } : {}) })),
          webhookWaits: (await automation?.ciWebhook?.listBySession(sessionId) ?? []).map(item => ({ id: item.id, status: item.status, repository: item.repository, branch: item.branch, headSha: item.headSha, rounds: item.rounds, ...(item.reason ? { reason: item.reason } : {}) }))
        };
      }
    }
  }

  async agentSettings(request: LarkAgentSettingsRequest): Promise<Record<string, unknown>> {
    return this.agentSettingsAt(request, await this.agentCommandOrigin(request));
  }

  async agentSettingsAt(request: LarkAgentSettingsRequest, origin: Awaited<ReturnType<LarkAgentCommands['agentCommandOrigin']>>, notice?: string): Promise<Record<string, unknown>> {
    const { config: resolved, requested, place } = origin;
    const config = await readLarkConfig(this.state.workflowOptions.store, resolved.appId) ?? resolved;
    if (!await this.parts.core.currentAccess(config, place.chatId, place.chatType, request.actorId, 'task.view_result', request.sessionId, requested.senderOpenId)) {
      throw new RuntimeError('AGENT_COMMAND_REJECTED', '当前账号没有查看机器人设置的权限。', 403);
    }
    if (request.action === 'show') return showAgentSettings(config);
    if (!this.state.workflowOptions.saveBotConfig) throw new RuntimeError('AGENT_COMMAND_UNAVAILABLE', '当前服务不能保存机器人设置。', 503);
    const patch = await this.validateAgentSettings(request.pairs ?? []);
    const summary = `${notice ? `${notice}\n\n` : ''}\`\`\`json\n${JSON.stringify(patch, null, 2)}\n\`\`\``;
    if (request.dryRun) return { dryRun: true, needsConfirmation: true, settings: patch, confirmCard: { title: '机器人设置', body: summary } };
    const record = await this.state.workflowOptions.participation?.confirmations?.request({
      kind: agentSettingsConfirmKind(config.appId), scope: { appId: config.appId, chatId: place.chatId }, requesterId: request.actorId,
      replyTo: { messageId: requested.messageId, ...(requested.threadId ? { threadId: requested.threadId } : {}) },
      dedupeKey: `${requested.messageId}:${config.revision ?? 1}:${JSON.stringify(patch)}`, title: '机器人设置', summary,
      payload: { pairs: JSON.stringify(request.pairs), expected_revision: config.revision ?? 1, chat_type: place.chatType }
    });
    if (!record?.cardMessageId) throw new RuntimeError('AGENT_COMMAND_CARD_FAILED', '确认卡没发出去。', 502);
    return { pendingConfirmation: true, message: '已发确认卡，机器人管理员点确认后生效。' };
  }

  private async validateAgentSettings(pairs: string[]) {
    const patch = parseAgentSettings(pairs);
    const agentId = patch.defaultAgentId?.trim();
    if (agentId && !(await this.state.runtime.listAgents?.() ?? []).some(agent => agent.id === agentId)) {
      throw new AgentCommandParamError('INVALID_ARGUMENT', `没有编号为 ${agentId} 的 Agent。`, [{ name: 'defaultAgentId', reason: '用 dutydeck agent agents 查看可用编号' }]);
    }
    return patch;
  }

  registerAgentSettingsConfirm(appId: string) {
    const configFor = (record: LarkConfirmRecord) => readLarkConfig(this.state.workflowOptions.store, record.scope.appId);
    this.state.workflowOptions.participation?.confirmations?.register(agentSettingsConfirmKind(appId), {
      authorize: async (record, operator) => {
        const config = await configFor(record);
        if (!config?.listening) return '只有机器人管理员能确认。';
        const managed = record.payload.chat_type === 'group'
          ? await this.state.groupManager?.authorize(config.appId, record.scope.chatId, operator, 'channel_bot.update') : undefined;
        return (managed?.allowed ?? await this.state.groupManager?.settingsAdmin(config.appId, operator) ?? (await this.parts.core.isRepairOperatorAllowed(config, operator)).allowed)
          ? true : '只有机器人管理员能确认。';
      },
      apply: async record => {
        const patch = await this.validateAgentSettings(JSON.parse(String(record.payload.pairs)));
        if (!this.state.workflowOptions.saveBotConfig) throw new RuntimeError('AGENT_COMMAND_UNAVAILABLE', '当前服务不能保存机器人设置。', 503);
        await this.state.workflowOptions.saveBotConfig({ ...patch, stage: 'agent', originalAppId: record.scope.appId, expectedRevision: Number(record.payload.expected_revision) });
        return '机器人设置已保存。';
      }
    });
  }

  /** 代发命令的确认卡：发起人或有权限的人点「确认」，以点击人的身份执行，带出的新一轮挂在确认卡下。 */
  registerAgentCommandConfirm(appId: string) {
    const configFor = async (record: LarkConfirmRecord) => {
      const current = await readLarkConfig(this.state.workflowOptions.store, record.scope.appId);
      if (!current?.listening) return undefined;
      return record.payload.chat_type === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(current, record.scope.chatId) : current;
    };
    this.state.workflowOptions.participation?.confirmations?.register(larkAgentCommandKind(appId), {
      authorize: async (record, operator) => {
        const config = await configFor(record);
        if (!config) return '机器人已停用，无法执行此操作';
        return operator === record.requesterId || await this.parts.core.isOperatorAllowed(config, operator, record.scope.chatId, String(record.payload.session_id), record.requesterId)
          ? true : '只有发起人或有权限的人能确认。';
      },
      apply: async (record, operator) => {
        const config = await configFor(record);
        if (!config || !record.cardMessageId) throw new RuntimeError('AGENT_COMMAND_UNAVAILABLE', '机器人已停用，没有执行。', 409);
        const command = String(record.payload.command);
        const event = this.agentCommandEvent(config, { messageId: record.cardMessageId, chatId: record.scope.chatId, chatType: String(record.payload.chat_type),
          ...(record.payload.thread_id ? { threadId: String(record.payload.thread_id) } : {}), ...(record.payload.root_id ? { rootId: String(record.payload.root_id) } : {}) }, operator, command, JSON.parse(String(record.payload.mentions ?? '[]')));
        const parsed = parseSlashCommand(command);
        if (parsed?.name === 'resume' || parsed?.name === 'fork') {
          const scopeId = String(record.payload.scope_id);
          const group = this.state.groups.get(larkGroupKey(event, scopeId, config.appId)) ?? { tail: Promise.resolve() };
          const bound = group.sessionId && !group.retiredSessionIds?.has(group.sessionId) ? group.sessionId : (await this.parts.routing.findScopeSession(config, event, scopeId, group))?.id;
          if (bound !== String(record.payload.session_id)) throw new RuntimeError('AGENT_COMMAND_STALE', '这个话题的会话已经切换，请重新发起恢复或分身请求。', 409);
          if (parsed.name === 'fork' && operator !== record.requesterId) throw new RuntimeError('AGENT_COMMAND_FORBIDDEN', '分身需要原请求人自己确认。', 403);
        }
        // 先落库再回卡片：执行中进程退出的话，重启后在这张卡下回执无法确认是否完成。
        const started = await this.parts.core.inbox.startCommand(config.appId, event);
        if (!started) throw new RuntimeError('AGENT_COMMAND_UNAVAILABLE', '这条命令已经执行过或无法登记，没有再执行。', 409);
        // 卡片回调要在 3 秒内返回：命令放到后台执行，结果和失败由命令自己的回执写在这张卡下面。
        void this.runAgentCommand(event, config, command, String(record.payload.scope_id), started).catch(async error => {
          this.state.log.error({ error, messageId: event.messageId }, '执行代办命令失败');
          await this.parts.core.inbox.update(started, { state: 'failed', error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
        });
        return `已确认执行 ${larkCommandEcho(command, 120)}，结果会发在这张卡下面。`;
      }
    });
  }

  /** 代发命令的合成消息：带 @机器人，和用户在这里 @我 发这条命令一样；不带引用，免得被当成在回复哪张卡。 */
  agentCommandEvent(config: StoredLarkConfig, place: { messageId: string; chatId: string; chatType: string; threadId?: string; rootId?: string },
    sender: string, command: string, mentions: LarkMessageEvent['mentions']): LarkMessageEvent {
    return { ...place, createTime: String(Date.now()), messageType: 'text', content: JSON.stringify({ text: `@_user_1 ${command}` }), senderOpenId: sender, senderType: 'user',
      mentions: [{ key: '@_user_1', name: config.name?.trim() || 'Dutydeck', ...(this.state.botOpenId ? { openId: this.state.botOpenId } : {}), mentionedType: 'bot' },
        ...mentions.map((mention, index) => ({ ...mention, key: `@_user_${index + 2}` }))] };
  }

  /**
   * 以 event 发送人的身份、在 scopeId 这个会话里执行一条命令，和他在那里自己发一样；命令带出的新一轮挂在 event 这条消息下。
   * started 是确认后落库的执行中记录：命令自己回执后记为完成，带出新一轮时改成待处理的请求交给 handle。
   */
  async runAgentCommand(event: LarkMessageEvent, config: StoredLarkConfig, command: string, scopeId: string, started?: LarkInboxRecord, receipts?: LarkCommandReceipts) {
    let route: 'handled' | string | LarkCommandPrompt | undefined = 'handled';
    if (!await this.calls.routeWorkflow(event, config, command, { id: scopeId }, receipts)) {
      const groupKey = larkGroupKey(event, scopeId, config.appId);
      const group = this.state.groupFor(groupKey);
      if (!group.sessionId) {
        const continued = await this.calls.threadContinuation(event, config, scopeId);
        if (continued && !group.retiredSessionIds?.has(continued.id)) { group.sessionId = continued.id; group.sessionConfigKey = larkSessionConfigKey(config); }
      }
      route = await this.calls.routeChatCommand(event, config, command, group, scopeId, undefined, receipts);
    }
    // 只取回执的查看命令不带出新一轮。
    if (route === 'handled' || route === undefined || receipts?.capture) {
      if (started) await this.parts.core.inbox.update(started, { state: 'accepted' });
      return;
    }
    // /new 带任务、/retry、/plan：按这条消息登记成一条请求交给 handle，授权、排队和卡片照常；进程退出的话重启后接着执行。
    const next = typeof route === 'string' ? { prompt: route } : route;
    const request = { prompt: next.prompt, scopeId, resources: [],
      ...(next.materialPrompt ? { materialPrompt: next.materialPrompt } : {}), ...(next.launchOptions ? { launchOptions: next.launchOptions } : {}) };
    if (started) {
      await this.parts.core.inbox.update(started, { state: 'received', request });
      if (!await this.parts.core.inbox.release(started)) return;
    } else if (!await this.parts.core.inbox.seed(config.appId, event, request)) return;
    await this.calls.handle(event, config);
  }
}
