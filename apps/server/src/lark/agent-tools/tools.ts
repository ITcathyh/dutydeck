import type {
  LarkGroupToolClient,
  AgentToolsWriterContext,
  LarkAgentToolsOptions,
  ToolContext,
  HistoryTaskInput
} from './tool-types.js';
import {
  type LarkBotInfo,
  type LarkChatMessage,
  createLarkCardService,
  type LarkCardService,
  LarkServiceError
} from '../api/client.js';
import { LarkAgentCommands } from './command.js';
import { type TurnAuthority, type LarkAgentSessionBinding, larkAgentSessionBinding } from '../../agent-host/turn-authority.js';
import { type ConfigRepository, type Session, parseLarkSourceId, shellQuote } from '@dutydeck/shared';
import { type StoredLarkConfig, readLarkConfig } from '../../bots/config.js';
import { larkConfigurationStatus } from '../api/env-config.js';
import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import { type ToolOperation, authorizationError, groupHistoryError, groupLarkError } from './helpers.js';
import { OrdinarySendError } from '../delivery/ordinary-send.js';
import { isLarkPermissionError } from './history-permission.js';
import type { LarkGroupMemoryScope } from '../../memory/scope.js';
import { larkMemoryEnabled } from '../../memory/model.js';
import {
  assertMessageScope,
  self,
  peers,
  bots,
  members,
  isConfiguredPeer,
  messages,
  message,
  history,
  historyTask,
  teamSearch
} from './reader.js';
import type { ActiveTaskContext } from '@dutydeck/runtime';
import { type PromptContributor, renderPromptParts, composePromptParts } from '../../prompt/composer.js';
import { larkToolPromptParts } from './prompt-contributors.js';
import { wait, send, sendFile, handoff, replyAgent } from './writer.js';
import { recallConclusions } from './conclusions.js';
import { disputeTeamMemory, searchTeamMemory, showTeamMemory } from './team-memory.js';
import { resolve } from 'node:path';

export type {
  LarkGroupToolClient,
  LarkAgentToolsOptions,
  AgentGroupPeer,
  AgentGroupMember,
  AgentGroupMessage,
  AgentGroupMessagesResult,
  HistoryTaskInput
} from './tool-types.js';
export { stripLeadingMentions, deterministicAgentActionKey } from './writer.js';

export { larkCapabilityPrompt, larkCommandPrompt, larkGroupToolsPrompt } from './prompt-contributors.js';
export { teamSearchTextLimit } from './reader.js';
export { AgentGroupToolError, groupToolsSigningSecretConfigKey, loadOrCreateGroupToolsSigningSecret, TurnTokens } from '../../agent-host/turn-token.js';

export { TurnAuthority as LarkAgentToolCapabilityRegistry, larkAgentSessionBinding, agentGroupToolBearerToken, type LarkAgentSessionBinding } from '../../agent-host/turn-authority.js';
export class LarkAgentToolsService {
  private readonly clients = new Map<string, { secret: string; domain: string; client: LarkGroupToolClient }>();
  private readonly identities = new Map<string, { secret: string; domain: string; info: Promise<LarkBotInfo> }>();
  private readonly operationContext: AgentToolsWriterContext;
  /** 各机器人的消息处理器登记的代发命令入口（dutydeck command）。 */
  readonly commands = new LarkAgentCommands();

  constructor(
    readonly capabilities: TurnAuthority,
    private readonly configs: ConfigRepository,
    private readonly options: LarkAgentToolsOptions = {}
  ) {
    this.operationContext = {
      configs,
      options,
      capabilities,
      pollIntervalMs: Math.max(50, options.pollIntervalMs ?? 1_000),
      context: this.context.bind(this),
      authorized: this.authorized.bind(this),
      clientFor: this.clientFor.bind(this),
      identityFor: this.identityFor.bind(this),
      assertMessageScope: (context, message, reply) => this.assertMessageScope(context, message, reply)
    };
  }

  runInRequestScope(next: () => void) { this.capabilities.runInRequestScope(next); }

  bindRequestTurn(token: string | undefined, presented?: string) {
    return this.capabilities.bindRequestTurn(token, presented, this.options.workbenchTask);
  }

  private clientFor(config: StoredLarkConfig) {
    const domain = larkConfigurationStatus(this.options.env ?? process.env, config).baseUrl;
    const cached = this.clients.get(config.appId);
    if (cached?.secret === config.appSecret && cached.domain === domain) return cached.client;
    const client = this.options.clientFactory?.(config) ?? createLarkCardService(this.options.env ?? process.env, this.options.fetcher ?? globalThis.fetch, config) as LarkCardService;
    this.clients.set(config.appId, { secret: config.appSecret, domain, client });
    this.identities.delete(config.appId);
    return client;
  }

  private identityFor(config: StoredLarkConfig) {
    const domain = larkConfigurationStatus(this.options.env ?? process.env, config).baseUrl;
    const cached = this.identities.get(config.appId);
    if (cached?.secret === config.appSecret && cached.domain === domain) return cached.info;
    const info = this.clientFor(config).getBotInfo();
    this.identities.set(config.appId, { secret: config.appSecret, domain, info });
    void info.catch(() => { if (this.identities.get(config.appId)?.info === info) this.identities.delete(config.appId); });
    return info;
  }

  private async context(token: string | undefined, action: 'group_tools.read' | 'group_tools.discover' | 'group_tools.send'): Promise<ToolContext> {
    const binding = await this.capabilities.resolve(token);
    const turn = this.capabilities.requestTurn(binding.sessionId);
    const toolAuthority = await this.options.authorizeTool?.(binding.sessionId, action);
    if (this.options.executionPolicy) {
      const decision = await this.options.executionPolicy.authorize('group_tools', action);
      if (!decision.allowed) throw new AgentGroupToolError(decision.code, decision.reason, 403, {
        boundary: 'group_tools',
        integrationMode: this.options.executionPolicy.integrationMode,
      });
    }
    let config = await readLarkConfig(this.configs, binding.appId);
    if (!config) throw new AgentGroupToolError('GROUP_TOOL_BOT_NOT_FOUND', `当前会话关联的飞书机器人 ${binding.appId} 已被删除。`, 404);
    if (this.options.groupManager) {
      const authority = toolAuthority ?? (turn ? { actorId: turn.actorId } : undefined);
      const decision = authority
        ? await this.options.groupManager.authorize(binding.appId, binding.chatId, authority.actorId === 'installation_owner' ? undefined : authority.actorId, action, toolAuthority ? undefined : binding.sessionId, { installationOwner: authority.actorId === 'installation_owner', ...(!toolAuthority && authority.actorId !== 'installation_owner' ? { taskRequesterOpenId: authority.actorId } : {}) })
        : await this.options.groupManager.authorizeSession(binding.sessionId, action) ?? await this.options.groupManager.authorize(binding.appId, binding.chatId, undefined, action, binding.sessionId);
      if (decision && !decision.allowed) throw new AgentGroupToolError(decision.code, decision.reason, 403);
      config = await this.options.groupManager.resolved(config, binding.chatId);
    }
    if (!config.groupToolsEnabled) throw new AgentGroupToolError('GROUP_TOOLS_DISABLED', '当前飞书机器人的 Agent 群协作工具已被管理员关闭。', 403);
    this.capabilities.requestTurn(binding.sessionId);
    return { ...binding, config, client: this.clientFor(config) };
  }

  private async authorized<T>(context: ToolContext, operation: ToolOperation, action: () => Promise<T>) {
    try {
      this.capabilities.requestTurn(context.sessionId);
      const result = await action();
      this.capabilities.requestTurn(context.sessionId);
      return result;
    }
    catch (error) {
      if (error instanceof OrdinarySendError) throw new AgentGroupToolError(error.code, error.message, error.statusCode);
      if (error instanceof Error && 'code' in error && error.code === 'FINAL_CONTENT_CONFLICT') throw new AgentGroupToolError('FINAL_CONTENT_CONFLICT', error.message, 409);
      if (error instanceof LarkServiceError) {
        if (operation === 'message' || operation === 'messages') throw groupHistoryError(context, operation, error);
        throw isLarkPermissionError(error) ? authorizationError(context, operation, error) : groupLarkError(operation, error);
      }
      throw error;
    }
  }

  private assertMessageScope(context: ToolContext, message: LarkChatMessage, reply = false) {
    return assertMessageScope(this.operationContext, context, message, reply);
  }

  async workbenchContext(token?: string) {
    const context = await this.context(token, 'group_tools.read');
    return { sessionId: context.sessionId };
  }

  /**
   * 代设定时任务、代发命令的上下文：只要求 capability 仍指向存活的飞书会话、机器人仍存在。
   * 不经过群协作工具开关——私聊和没开群工具的机器人也能用；谁能做由定时任务和命令自己的授权判断。
   */
  async requestContext(token?: string): Promise<LarkAgentSessionBinding> {
    const binding = await this.capabilities.resolve(token);
    if (!await readLarkConfig(this.configs, binding.appId)) {
      throw new AgentGroupToolError('GROUP_TOOL_BOT_NOT_FOUND', `当前会话关联的飞书机器人 ${binding.appId} 已被删除。`, 404);
    }
    return binding;
  }

  /**
   * 会话记忆工具的上下文：只要求 capability 仍指向一条存活的飞书会话、机器人仍存在。
   * 不经过群协作开关与 group_tools 策略——记忆读写的对象是本聊天自己的记忆，不是群消息。
   */
  async memoryContext(token?: string): Promise<LarkAgentSessionBinding & { groupMemoryScope?: LarkGroupMemoryScope }> {
    const binding = await this.capabilities.resolve(token);
    this.capabilities.requestTurn(binding.sessionId);
    await this.options.authorizeTool?.(binding.sessionId, 'memory');
    const config = await readLarkConfig(this.configs, binding.appId);
    if (!config) {
      throw new AgentGroupToolError('GROUP_TOOL_BOT_NOT_FOUND', `当前会话关联的飞书机器人 ${binding.appId} 已被删除。`, 404);
    }
    if (!larkMemoryEnabled(config)) {
      throw new AgentGroupToolError('MEMORY_DISABLED', '当前飞书机器人已关闭会话记忆。', 403);
    }
    this.capabilities.requestTurn(binding.sessionId);
    return { ...binding, groupMemoryScope: config.groupMemoryScope };
  }

  self(token?: string) {
    return self(this.operationContext, token);
  }

  peers(token?: string) {
    return peers(this.operationContext, token);
  }

  bots(token?: string) {
    return bots(this.operationContext, token);
  }

  members(token?: string) {
    return members(this.operationContext, token);
  }

  toolPromptContributor(session: Session, turn?: { active?: ActiveTaskContext }): PromptContributor {
    return { stage: 'capability', order: 10, sessions: 'host-enabled', contribute: () => this.toolPromptParts(session, turn) };
  }

  async promptForSession(session: Session, prompt: string) {
    return renderPromptParts(await composePromptParts(session, [this.toolPromptContributor(session)])) + prompt;
  }

  private async toolPromptParts(session: Session, turnContext?: { active?: ActiveTaskContext }) {
    const binding = larkAgentSessionBinding(session);
    if (!binding) return [];
    const base = await readLarkConfig(this.configs, binding.appId, { readOnly: true });
    if (!base) return [];
    // resolved(readOnly) never refreshes remote group evidence or applies configuration.
    let config = base;
    let configAvailable = true;
    try { config = await this.options.groupManager?.resolved(base, binding.chatId, true) ?? base; }
    catch { configAvailable = false; }
    const task = turnContext ? turnContext.active : this.options.workbenchTask?.(session.id);
    const collaborationSession = parseLarkSourceId(session.sourceId).scope[0] === 'collaboration';
    const allowed = async (action: 'group_tools.read' | 'group_tools.discover' | 'group_tools.send' | 'memory') => {
      try {
        // An integration with extra gates must supply its local preview, never invoke its live authorizer here.
        if (this.options.authorizeTool && !this.options.previewTool) return false;
        const authority = await this.options.previewTool?.(session.id, action);
        if (action === 'memory') return larkMemoryEnabled(base);
        if (!configAvailable || !config.groupToolsEnabled || action === 'group_tools.send' && (!config.groupToolsAllowSend || collaborationSession)) return false;
        if (this.options.executionPolicy && !(await this.options.executionPolicy.authorize('group_tools', action)).allowed) return false;
        const actor = authority?.actorId ?? task?.actorId;
        const owner = actor === 'installation_owner';
        const decision = actor
          ? await this.options.groupManager?.authorize(binding.appId, binding.chatId, owner ? undefined : actor, action, authority ? undefined : session.id, { installationOwner: owner, readOnly: true, ...(!authority && actor && !owner ? { taskRequesterOpenId: actor } : {}) })
          : await this.options.groupManager?.authorizeSession(session.id, action, false, true);
        return decision?.allowed ?? true;
      } catch { return false; }
    };
    const [memory, read, discover, send] = await Promise.all([allowed('memory'), allowed('group_tools.read'), allowed('group_tools.discover'), allowed('group_tools.send')]);
    let work = false, collaboration = false;
    if (read && task?.actorId) {
      work = await this.options.previewWork?.(session.id, task.actorId).catch(() => false) ?? false;
      collaboration = binding.chatType === 'group' && !collaborationSession && (await this.options.previewCollaboration?.(binding, task.actorId).catch(() => false) ?? false);
    }
    const closing = collaboration && (await this.options.canProposeFollowups?.({ appId: binding.appId, chatId: binding.chatId }).catch(() => false) ?? false);
    const teamSearch = read && binding.chatType === 'group' && (await this.options.teamSearch?.()?.available({ appId: binding.appId, chatId: binding.chatId }, true).catch(() => false) ?? false);
    const teamMemory = !collaborationSession && (await this.options.teamMemory?.()?.memory.available(base, { chatId: binding.chatId, group: binding.chatType === 'group', ...(task?.actorId ? { requester: task.actorId } : {}) }, true).catch(() => false) ?? false);
    const requested = !collaborationSession && task?.actorId && !this.options.automatedTask?.(task.taskId);
    const schedule = Boolean(requested && !collaboration && this.options.scheduleRequests);
    const commands = Boolean(requested && this.commands.has(binding.appId));
    const finalDelivery = Boolean(task?.attemptId && send && this.options.finalTaskContext);
    const stopSelf = Boolean(task?.actorId && this.options.automatedTask?.(task.taskId) && this.options.scheduleRequests);
    const turn = task?.attemptId ? this.capabilities.finalTurnToken(session.id, task.taskId, task.attemptId) : undefined;
    return larkToolPromptParts(session, {
      command: this.options.groupToolsCommand ?? 'dutydeck', turn, config, collaborationSession, memory, teamMemory, read, discover, teamSearch, send,
      finalDelivery, handoff: finalDelivery && binding.chatType === 'group', work, collaboration, closing, schedule, commands, stopSelf
    });
  }

  isConfiguredPeer(appId: string, chatId: string, senderOpenId: string) {
    return isConfiguredPeer(this.operationContext, appId, chatId, senderOpenId);
  }

  messages(token: string | undefined, input: { after?: string; limit?: number; since?: string; until?: string; query?: string } = {}) {
    return messages(this.operationContext, token, input);
  }

  message(token: string | undefined, input: { messageId: string }) {
    return message(this.operationContext, token, input);
  }

  history(token: string | undefined, input: { limit?: number; since?: string; until?: string; query?: string } = {}) {
    return history(this.operationContext, token, input);
  }

  historyTask(token: string | undefined, input: HistoryTaskInput) {
    return historyTask(this.operationContext, token, input);
  }

  recall(token: string | undefined, input: { query?: string; limit?: number }) {
    return recallConclusions(this.operationContext, this.options.conclusions?.(), token, input);
  }

  private async teamMemoryCall(token: string | undefined) {
    const binding = await this.requestContext(token);
    this.capabilities.requestTurn(binding.sessionId);
    return { binding, capabilities: this.capabilities, teamMemory: this.options.teamMemory?.() };
  }
  async teamMemorySearch(token: string | undefined, input: { query?: string; limit?: number }) { return searchTeamMemory(await this.teamMemoryCall(token), input); }
  async teamMemoryShow(token: string | undefined, input: { number?: string }) { return showTeamMemory(await this.teamMemoryCall(token), input); }
  async teamMemoryDispute(token: string | undefined, input: { number?: string; reason?: unknown }) { return disputeTeamMemory(await this.teamMemoryCall(token), input); }

  teamSearch(token: string | undefined, input: { query?: string }) {
    return teamSearch(this.operationContext, token, input);
  }

  wait(token: string | undefined, input: { after?: string; limit?: number; timeoutMs?: number } = {}) {
    return wait(this.operationContext, token, input);
  }

  send(token: string | undefined, input: { delivery?: 'publish' | 'reply-agent' | 'both'; cardBody?: unknown; final?: boolean; turn?: string; content?: string; to?: string; replyTo?: string; inThread?: boolean; idempotencyKey?: string }) {
    return send(this.operationContext, token, input);
  }

  sendFile(token: string | undefined, input: { path?: string; replyTo?: string; inThread?: boolean; idempotencyKey?: string; image?: boolean }) {
    return sendFile(this.operationContext, token, input);
  }

  handoff(token: string | undefined, input: { to?: string; content?: string; turn?: string }) {
    return handoff(this.operationContext, token, input);
  }

  replyAgent(token: string | undefined, input: { content?: string; turn?: string }) {
    return replyAgent(this.operationContext, token, input);
  }
}

export const dutydeckGroupToolsCommand = (entrypoint: string, execPath = process.execPath, tsxLoader?: string) => {
  const absoluteEntrypoint = resolve(entrypoint);
  const loader = absoluteEntrypoint.endsWith('.ts') ? tsxLoader ?? import.meta.resolve('tsx') : undefined;
  return `${shellQuote(execPath)}${loader ? ` --import ${shellQuote(loader)}` : ''} ${shellQuote(absoluteEntrypoint)}`;
};
