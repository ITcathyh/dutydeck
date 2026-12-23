import type { StoredLarkConfig } from '../bots/config.js';
import { MattersService } from '../work/matters.js';
import { ProjectMemoryService } from '../memory/project-memory.js';
import { prepareBoundTaskPrompt } from '../plugins/bound-skills.js';
import { PluginHost } from '../plugins/host.js';
import { AgentModelSettings } from '../models/agent-model-settings.js';
import { HerdrBackend } from '@dutydeck/session-backends';
import { TerminalSettings, primaryHerdrBinary } from '../terminal/settings.js';
import { HerdrSessions } from '../terminal/herdr.js';
import type { createCollaborationIntegration } from '../lark/integration/collaboration.js';
import { isAutomatedRequest } from '../agent-host/automated-request.js';
import { WorkspaceApprovals } from '../workspace/approvals.js';
import { LeaderDelegationService } from '../work/leader-delegation.js';
import { createAcceptPrompt, DutydeckRuntime, RuntimeEventBus } from '@dutydeck/runtime';
import { childProcessIdentity, observeProcess } from '@dutydeck/storage';
import { defaultDriverProviders } from '../driver-providers.js';
import { channelExecutionAppId, dutydeckSessionKinds, renderSessionNotice, backgroundKindFor, COLLABORATION_LIST_LIMIT, RuntimeError, type Session, type SessionPromptBlock, type ToolRiskPolicy } from '@dutydeck/shared';
import { dirname, join } from 'node:path';
import { WorkItemService } from '../work/work-items.js';
import { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import { capturedRiskPolicy } from '../work/work-item-policy.js';
import { SessionAutomationService } from '../automation/session-automation.js';
import { CiWebhookService } from '../ci/webhook.js';
import { PullRequestService } from '../ci/pull-requests.js';
import { prepareSkillPrompt, type PrepareSkillPromptResult } from '../prompt/skill-delivery.js';
import { readTokenEfficiencyPolicy } from '../usage/token-efficiency.js';
import { createSessionPrompt, createSessionSystemPrompt } from '../prompt/session.js';
import { isFrozenCollaborationSession, promptTemplateVersion } from '../prompt/context.js';
import { TurnAuthority } from '../agent-host/turn-authority.js';
import { createTurnDiffObserver } from '../tasks/turn-diff.js';
import { createPtyCliProvider, type PtyCliDriverOptions } from '@dutydeck/pty-driver';
import { RelayCapabilityRegistry } from '@dutydeck/relay';
import { parseUsageBackgroundLimits, parseUsagePricing, UsageLedger, withExtraPricing } from '../usage/ledger.js';
import { wirePlugins } from '../plugins/service-wiring.js';
import type { ComposeContext } from './context.js';
import type { NativeSessionImports } from '../native-sessions/service.js';
import type { LarkGroupManager } from '../lark/groups/management.js';
import { RoleBoundaries, roleBoundaryPrompt } from '../policy/role-boundary.js';
import { toolTable } from '../agent-host/tool-table.js';
import type { LarkAgentToolsService } from '../lark/agent-tools/tools.js';

/** A first terminal may exit with a partial draft before Claude creates its transcript. */
export function claudeResumeSource(repos: ComposeContext['repos'], sessionId: string) {
  const history = repos.insight.listSources(sessionId).filter(source => source.client === 'claude');
  const latest = history.filter(source => source.proofKind === 'launch_observed' && source.identityProof?.startsWith('pty-claude-process-v1:')).at(-1);
  if (latest?.identityProof !== 'pty-claude-process-v1:pending' || history.some(source =>
    source.proofKind !== 'launch_observed' || source.launchKind !== 'created' || source.cwd !== latest.cwd || source.dataRoot !== latest.dataRoot || source.nativeSessionId || source.verifiedPath
    || source.identityProof && source.identityProof !== latest.identityProof)) return latest;

  const retired = repos.execution.getResources(sessionId).filter(resource => resource.kind === 'local_only' && resource.observations.at(-1)?.state === 'gone');
  if (!history.every(source => retired.some(resource => resource.resourceId === source.driverInstanceId && resource.runId === source.activeRunId))) return latest;
  const empty = repos.execution.getSessionExecutions(sessionId).every(({ task, attempts, steering }) =>
    task.digestVersion === 'v1' && !steering && attempts.every(attempt => attempt.submissionState === 'not_submitted'
      || attempt.settlement?.kind === 'not_submitted'
      || attempt.submissionState === 'intent_recorded' && attempt.reconcileReason?.code === 'DRIVER_INPUT_UNCONFIRMED'
        // Lark's quiet-turn recovery uses interrupted; continue/abandon use unknown.
        && attempt.settlement?.kind === 'manual' && (attempt.settlement.decision.action === 'retry'
          || attempt.settlement.outcome === 'failed' || attempt.settlement.outcome === 'interrupted' || attempt.settlement.outcome === 'unknown')));
  return empty ? { ...latest, emptyInitialLaunch: true as const } : latest;
}

/** 导入的会话在 Claude 登记自己的进程之前没有运行中观察到的来源，用导入时的绑定续接。 */
export function nativeResume(repos: ComposeContext['repos'], nativeSessions: NativeSessionImports, sessionId: string): Pick<PtyCliDriverOptions, 'claudeResumeSource' | 'imported'> {
  const observed = claudeResumeSource(repos, sessionId);
  return {
    claudeResumeSource: observed && !('emptyInitialLaunch' in observed) ? observed : nativeSessions.claudeSource(sessionId) ?? observed,
    imported: nativeSessions.driverOptions(sessionId),
  };
}

export function composeDrivers({ config, repos, env, log }: ComposeContext, herdr: HerdrSessions, nativeSessions: NativeSessionImports) {
  const primaryHerdrBackend = (sessionId: string) => new HerdrBackend(herdr.nameFor(`primary:${sessionId}`), {
    binary: primaryHerdrBinary(env), stateFile: join(dirname(config.databaseUrl), 'terminal-sessions', `${herdr.nameFor(`primary:${sessionId}`)}.json`),
    ownerId: `dutydeck:${sessionId}`, processProbe: { identify: childProcessIdentity, observe: observeProcess }, env, log,
  });
  const terminalSettings = new TerminalSettings(repos.config, env);
  // The prompt sources are composed with the runtime, after the provider exists.
  let systemPrompt: ((sessionId: string) => Promise<SessionPromptBlock[] | undefined>) | undefined;
  const ptyProvider = createPtyCliProvider({
    herdrBackend: primaryHerdrBackend,
    claudeResumeSource: sessionId => nativeResume(repos, nativeSessions, sessionId).claudeResumeSource,
    importedSession: sessionId => nativeResume(repos, nativeSessions, sessionId).imported,
    systemPrompt: async sessionId => systemPrompt?.(sessionId),
  });
  return { terminalSettings, ptyProvider, bindSystemPrompt: (source: typeof systemPrompt) => { systemPrompt = source; } };
}

interface RuntimeDependencies {
  drivers: ReturnType<typeof composeDrivers>;
  pluginHost?: PluginHost;
  pluginWiring?: ReturnType<typeof wirePlugins>;
  groupManager: LarkGroupManager;
  workbenchHttp: ReturnType<typeof createWorkbenchFetch>;
  capabilities: TurnAuthority;
  relayCapabilities: RelayCapabilityRegistry;
  herdr: HerdrSessions;
  agentTools: LarkAgentToolsService;
  agentModelSettings: AgentModelSettings;
  isAutomatedTask: (id: string) => boolean;
}

// The runtime calls these ports during recovery or a turn, after their owning
// services have been constructed with this runtime.
interface RuntimePorts {
  workItems(): WorkItemService;
  delegations(): LeaderDelegationService;
  collaboration(): ReturnType<typeof createCollaborationIntegration>;
  schedules(): { automation: SessionAutomationService; ciWebhook?: CiWebhookService; pullRequests: PullRequestService };
  awaitingAnswer(id: string): boolean;
}

export function composeRuntime({ config, repos, env, log, options, channel, lifecycle }: ComposeContext,
  deps: RuntimeDependencies, ports: RuntimePorts) {
  const { pluginHost, pluginWiring, groupManager, workbenchHttp, capabilities, relayCapabilities, herdr,
    agentTools, agentModelSettings, isAutomatedTask, drivers: { terminalSettings, ptyProvider, bindSystemPrompt } } = deps;
  const { readLarkConfigs, readLarkConfig, createLarkCardService, withClaudeAutoMemoryMarker, deliverLarkSessionNotice, workItemRiskPolicy, larkHookStatus, processGuardedAgent, upgradeInstalledLarkHook, withholdLarkNotice } = channel;
  const withholdDeps = { store: repos.config, groups: groupManager, client: (bot: StoredLarkConfig) => createLarkCardService(env, workbenchHttp.fetch, bot), log: { warn: (details: unknown, message: string) => log.warn(details, message) } };
  // 用量账本：runtime 每轮交来读数、派发新任务前查月度上限。子步骤的根任务取自下方的工作项与 Leader 委托。
  const usageLedger = new UsageLedger({
    repositories: repos,
    pricing: withExtraPricing(parseUsagePricing(env.DUTYDECK_USAGE_PRICING_JSON), env.DUTYDECK_USAGE_PRICING_EXTRA_JSON),
    backgroundLimits: parseUsageBackgroundLimits(env.DUTYDECK_USAGE_BACKGROUND_LIMITS_JSON),
    parentOf: async session => {
      const binding = session.source === 'work_item' ? await ports.workItems().parentForSession(session.id) : await ports.delegations().parentForSession(session.id);
      return binding ? { parentSessionId: binding.parentSessionId, ...(binding.parentTaskId ? { parentTaskId: binding.parentTaskId } : {}) } : undefined;
    },
    sourceSession: session => ports.schedules().automation.sourceSessionId(session.id),
    isProactive: async (appId, chatId, messageId) => (await repos.collaboration.listActions({ appId, chatId }, COLLABORATION_LIST_LIMIT))
      .some(action => action.kind === 'participation.dispatch' && action.payload.messageId === messageId),
    notify: async (target, text, idempotencyKey, actorId) => {
      const bot = (await readLarkConfigs(repos.config)).find(entry => entry.appId === target.appId);
      if (!bot?.appSecret) throw new Error('机器人凭证缺失，无法发送用量提醒');
      const service = createLarkCardService(env, workbenchHttp.fetch, bot);
      if ('chatId' in target) {
        if (!await withholdLarkNotice(withholdDeps, { ...target, openId: actorId }, `usage:${idempotencyKey}`, text)) await service.sendText({ chatId: target.chatId, text, idempotencyKey });
      } else await service.sendDirectText({ openId: target.openId, text, idempotencyKey });
    },
    log: { warn: (details, message) => log.warn(details, message) }
  });
  const projectMemory = new ProjectMemoryService(repos.config, async id => {
    const session = await repos.sessions.get(id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', '会话不存在。', 404);
    return session;
  });
  const matters = new MattersService(repos);
  // 只认飞书用户亲自发起的轮次：定时、自动化、CI/PR 触发的不按工作区规则放行。
  const workspaceApprovals = repos.workspaceApprovalRules ? new WorkspaceApprovals({
    rules: repos.workspaceApprovalRules,
    getSession: id => repos.sessions.get(id),
    humanRequester: taskId => {
      const request = repos.execution.getAcceptedTask(taskId)?.request;
      return request && !isAutomatedRequest(request) && request.actor.kind === 'channel' ? request.actor.id : undefined;
    }
  }) : undefined;
  const roleBoundaries = new RoleBoundaries({
    store: repos.config, sessions: repos.sessions, agents: repos.agents,
    originOf: async id => await ports.schedules().automation.sourceSessionId(id)
      ?? (await ports.workItems().parentForSession(id) ?? await ports.delegations().parentForSession(id))?.parentSessionId,
    processGuarded: processGuardedAgent, hookStatus: larkHookStatus, upgradeHook: upgradeInstalledLarkHook
  });
  const hostCommands = { reads: [...toolTable.filter(tool => tool.risk === 'read').map(tool => tool.name), 'risk.request'],
    writes: toolTable.filter(tool => tool.risk !== 'read' && tool.name !== 'risk.request').map(tool => tool.name) };
  // claudeAutoMemory 的会话标记要读机器人配置（异步），所以放在这里而不是同步的 sessionEnvironment。
  const sessionAgentConfig = async (agent: import('@dutydeck/shared').AgentConfig, session: Session) => roleBoundaries.markAgent(await withClaudeAutoMemoryMarker(
    await agentModelSettings.resolveForSession(agent, session, async id => await ports.workItems().parentForSession(id) ?? await ports.delegations().parentForSession(id)),
    session, appId => readLarkConfig(repos.config, appId, { readOnly: true })), session);
  const sessionPromptSources: Parameters<typeof createSessionPrompt>[0] = {
    channelTools: (session, active) => agentTools.toolPromptContributor(session, { active }),
    plugins: pluginHost, tokens: capabilities, isAutomatedTask, command: options.groupToolsCommand ?? 'dutydeck',
    projectMemory, scheduleResult: session => ports.schedules().automation.resultContext(session), herdr,
    roleBoundary: async session => { const boundary = await roleBoundaries.forSession(session); return boundary && roleBoundaryPrompt(boundary); }
  };
  const baseRiskPolicy: (sessionId: string, fallback?: ToolRiskPolicy) => Promise<ToolRiskPolicy | undefined> = async (sessionId, fallback) => {
    const scheduled = await ports.schedules().automation.executionSource(sessionId);
    if (scheduled) return groupManager.riskPolicy(scheduled.sessionId, fallback, undefined, runtime.getActiveTaskContext(sessionId)?.actorId ?? scheduled.actorId);
    const background = await ports.collaboration().riskPolicy(sessionId, fallback);
    if (background) return background.policy;
    const binding = await ports.workItems().parentForSession(sessionId) ?? await ports.delegations().parentForSession(sessionId);
    if (binding) return workItemRiskPolicy(repos, groupManager, binding.parentSessionId, binding.actorId, fallback, env, workbenchHttp.fetch, capturedRiskPolicy(repos, binding.parentTaskId));
    const active = runtime.getActiveTaskContext(sessionId);
    if (!active?.attemptId) return groupManager.riskPolicy(sessionId, fallback);
    const session = await repos.sessions.get(sessionId);
    if (session?.source !== 'lark') return groupManager.riskPolicy(sessionId, fallback);
    const host = capabilities.environmentFor(session);
    return groupManager.riskPolicy(sessionId, fallback, { ...active, token: capabilities.finalTurnToken(sessionId, active.taskId, active.attemptId),
      command: host.dutydeck_group_tools_command!, url: host.dutydeck_group_tools_url! });
  };
  const events = new RuntimeEventBus();
  const observeTurn = createTurnDiffObserver(repos.config, { log: { warn: (details, message) => log.warn(details, message) } });
  events.subscribe('host', event => {
    switch (event.type) {
      case 'matter.session': return matters.session(event.sessionId, event.input);
      case 'task.accepted': return matters.accepted(event.session, event.task);
      case 'turn.started': return observeTurn(event.session, event.taskId, 'start');
      case 'usage.reading': return usageLedger.record(event.session, event.attempt, event.reading);
      case 'notice': return deliverLarkSessionNotice(repos, bot => createLarkCardService(env, workbenchHttp.fetch, bot), event.session, event.notice, log, groupManager);
    }
  });
  if (pluginWiring) events.subscribe('plugin', pluginWiring.onRuntimeEvent);
  const runtime: DutydeckRuntime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(ptyProvider),
    events, beforeSettlement: (session, taskId) => observeTurn(session, taskId, 'end'),
    matterSummary: id => matters.summary(id),
    sessionKinds: dutydeckSessionKinds, renderNotice: renderSessionNotice,
    launchContext: {
      // 拦不住档案要求的 Agent 在这里就不启动进程，各种会话的启动和重连都经过它。
      configureAgent: async (agent, session) => { await roleBoundaries.assertEnforceable(session, undefined, agent); return sessionAgentConfig(agent, session); }, acpxCommand: config.acpxCommand,
      terminalBackend: () => terminalSettings.current(),
      environment: session => backgroundKindFor(session.source)?.injectHost === false ? {} : ({ ...capabilities.environmentFor(session), ...relayCapabilities.environmentFor(session.id), ...herdr.environmentFor(session.id),
        ...(session.protocol === 'pty-cli' && isFrozenCollaborationSession(session) ? { dutydeck_frozen_materials: 'true' } : {}) }),
    },
    executionPolicy: {
      channelAppId: channelExecutionAppId,
      admit: async (session, request) => {
        await usageLedger.admit(session, request);
        await pluginWiring?.hooks.taskReceived(session, request);
      },
      release: request => usageLedger.release(request),
      reviewPermission: pluginWiring?.reviewPermission,
      authorize: async request => {
        if (request.phase === 'start') {
          const { sessionId, actorId } = request;
          if (await ports.schedules().automation.authorizeExecutionSession(sessionId, actorId)) return;
          if (await ports.collaboration().background.authorizeExecution(sessionId, actorId)) return;
          // work item 授权先行判断并自行短路；其余会话把 prepareTurn 返回的可选本地提交
          // 交回 Runtime，由其短写序列在归属校验后执行（prepare 不写运行身份）。
          if (await ports.workItems().authorizeExecution(sessionId, actorId)) return;
          return groupManager.prepareTurn(sessionId, actorId);
        }
        if (request.phase === 'control') {
          const { sessionId, actor } = request;
          if (await ports.workItems().authorizeControl(sessionId, actor)) return;
          if (await ports.collaboration().background.authorizeControl(sessionId, actor)) return;
          if (actor.kind !== 'installation_owner' && actor.kind !== 'unspecified') await groupManager.prepareTurn(sessionId, actor.id);
          return;
        }
        const { session, task, phase } = request;
        await ports.collaboration().background.authorizeTask(session, task);
        await ports.schedules().automation.authorizeTask(task, phase);
        await ports.schedules().ciWebhook?.authorizeTask(task, phase);
        await ports.schedules().pullRequests.authorizeTask(task, phase);
        await ports.workItems().authorizeTask(session, task, phase);
        if (phase === 'prepare') {
          const input = repos.execution.getAcceptedTask(task.id)?.input;
          await roleBoundaries.assertEnforceable(session, input?.version === 2 ? input.executionOptions.permissionMode : undefined);
        }
      },
      riskPolicy: async (sessionId, previous) => {
        // 驱动会把上一次的结果当作回退值传回来；边界每次都按当前配置重算，不沿用旧的。
        const { boundary: _stale, ...fallback } = previous ?? {} as ToolRiskPolicy;
        const policy = await baseRiskPolicy(sessionId, previous && fallback);
        const session = await repos.sessions.get(sessionId);
        const host = session && backgroundKindFor(session.source)?.injectHost !== false ? capabilities.environmentFor(session) : {};
        const active = runtime.getActiveTaskContext(sessionId);
        const human = session?.source === 'lark' && active?.attemptId && active.actorId && !isAutomatedTask(active.taskId)
          && repos.execution.getAcceptedTask(active.taskId)?.request?.actor.kind === 'channel';
        return roleBoundaries.attach(session, policy, {
          ...(host.dutydeck_group_tools_command ? { host: { prefixes: [host.dutydeck_group_tools_command], ...hostCommands } } : {}),
          ...(human && host.dutydeck_group_tools_url ? { gate: { url: `${host.dutydeck_group_tools_url}/risk/operations`, turn: capabilities.finalTurnToken(sessionId, active.taskId, active.attemptId!) } } : {})
        });
      },
    },
    promptAssembler: {
      atAccept: createAcceptPrompt(async session => {
        const parent = await ports.workItems().parentForSession(session.id) ?? await ports.delegations().parentForSession(session.id);
        if (parent?.parentTaskId) {
          const task = repos.execution.getAcceptedTask(parent.parentTaskId)?.task;
          return { version: task?.executionContext?.promptPolicyVersion ?? 'legacy-v1' };
        }
        const policy = await readTokenEfficiencyPolicy(repos.config);
        return { version: promptTemplateVersion(policy.mode), ...(policy.diagnosticReason ? { diagnosticReason: policy.diagnosticReason } : {}) };
      }, async (session, prompt, skills, context) => {
        if (backgroundKindFor(session.source)?.injectHost === false) {
          const prepared: PrepareSkillPromptResult = { agentPrompt: prompt, skillDeliveries: [], ...(context?.promptParts ? { promptParts: context.promptParts } : {}) };
          return pluginWiring ? pluginWiring.hooks.beforeRun(session, prepared, context?.promptPolicyVersion) : prepared;
        }
        return pluginWiring ? prepareBoundTaskPrompt(pluginHost!, pluginWiring.hooks, session, prompt, skills, context)
          : prepareSkillPrompt(session.cwd, prompt, skills, context);
      }),
      atExecute: createSessionPrompt(sessionPromptSources),
    },
    driverIdleTimeoutMs: config.driverIdleTimeoutMs,
    driverIdleCpuAction: config.driverIdleCpuAction,
    cleanupIntervalMs: config.cleanupIntervalMs,
    awaitingAnswer: ports.awaitingAnswer,
    log: { warn: (...args: unknown[]) => log.warn(...args as [unknown, string]), info: (data, message) => log.info(data, message) }
  });
  /** 改了档案、规则或绑定后，正在执行的轮次马上换成新边界；空闲会话在下一轮开始时重算。 */
  const refreshRoleBoundaries = async () => {
    for (const session of await runtime.listSessions()) {
      const active = runtime.getActiveTaskContext(session.id);
      if (!active) continue;
      await runtime.setRiskPolicy(session.id, repos.execution.getAcceptedTask(active.taskId)?.input?.executionContext.riskPolicy)
        .catch(error => log.warn({ error, sessionId: session.id }, '刷新职责边界失败，下一轮开始时重算'));
    }
  };
  lifecycle.register('runtime', () => runtime.shutdown());
  // A Claude terminal launched for a turn receives that turn's session-fixed blocks as its system prompt.
  const sessionSystemPrompt = createSessionSystemPrompt(sessionPromptSources);
  bindSystemPrompt(async sessionId => {
    const session = await repos.sessions.get(sessionId);
    if (!session) return undefined;
    const active = runtime.getActiveTaskContext(sessionId);
    const context = active ? repos.execution.getAcceptedTask(active.taskId)?.input?.executionContext : undefined;
    return sessionSystemPrompt(session, context, active);
  });
  return { runtime, roleBoundaries, refreshRoleBoundaries, sessionAgentConfig, usageLedger, workspaceApprovals, projectMemory };
}
