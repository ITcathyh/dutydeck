import { PluginBusinessToolService, type PluginToolBoundary } from '../plugins/tool-service.js';
import { PluginToolLedger } from '../plugins/tool-ledger.js';
import { PluginToolGrants } from '../plugins/tool-grants.js';
import { TaskPluginToolIdentity } from '../plugins/tool-identity.js';
import { PluginHost } from '../plugins/host.js';
import { PluginResultService } from '../plugins/result-service.js';
import { PluginResultToolRegistry } from '../plugins/result-tools.js';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { timeLoop } from '@dutydeck/shared';
import { matchOperationRules, roleBoundaryReason } from '@dutydeck/shared/role-boundary';
import { isAutomatedRequest } from '../agent-host/automated-request.js';
import type { RoleBoundaries } from '../policy/role-boundary.js';
import { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import { TurnAuthority } from '../agent-host/turn-authority.js';
import { RelayCapabilityRegistry } from '@dutydeck/relay';
import { wirePlugins } from '../plugins/service-wiring.js';
import type { StoredLarkConfig } from '../bots/config.js';
import type { ComposeContext } from './context.js';
import type { LarkGroupManager } from '../lark/groups/management.js';
import type { LarkAgentToolsService } from '../lark/agent-tools/tools.js';
import type { PluginWiringDeps } from '../plugins/service-wiring.js';
import type { composeAuth } from './auth.js';

export function composePlugins({ repos, config, log, env, lifecycle, channel }: ComposeContext,
  pluginHost: PluginHost | undefined, workbenchHttp: ReturnType<typeof createWorkbenchFetch>,
  ports: Pick<PluginWiringDeps, 'runtime' | 'workItems'>) {
  const { readLarkConfigs, createLarkCardService, setLarkPluginCommands } = channel;
  const pluginWiring = pluginHost ? wirePlugins(pluginHost, {
    runtime: ports.runtime,
    repositories: repos,
    readBot: async appId => (await readLarkConfigs(repos.config)).find(bot => bot.appId === appId),
    fallbackAgentId: () => config.agents[0]?.id,
    sendText: (bot, input) => createLarkCardService(env, workbenchHttp.fetch, bot as StoredLarkConfig).sendText(input),
    workItems: ports.workItems,
    log: { warn: (details, message) => log.warn(details, message) },
    registerChatCommands: setLarkPluginCommands
  }) : undefined;
  if (pluginWiring) lifecycle.register('pluginDispose', () => pluginWiring.dispose());
  return pluginWiring;
}

export function composePluginResults({ repos, options, log, env, channel, lifecycle }: ComposeContext,
  deps: {
    roleBoundaries: RoleBoundaries; agentTools: LarkAgentToolsService;
    pluginHost?: PluginHost; pluginWiring?: ReturnType<typeof wirePlugins>; runtime: DutydeckRuntime;
    relayCapabilities: RelayCapabilityRegistry; capabilities: TurnAuthority; groupManager: LarkGroupManager;
    workbenchHttp: ReturnType<typeof createWorkbenchFetch>; legacyExecutionPolicy: Awaited<ReturnType<typeof composeAuth>>['legacyExecutionPolicy'];
  }) {
  const { roleBoundaries, agentTools, pluginHost, pluginWiring, runtime, relayCapabilities, capabilities, groupManager, workbenchHttp, legacyExecutionPolicy } = deps;
  const { LarkPluginResultIdentity, LarkPluginResultAdapter, readLarkConfigs, createLarkCardService } = channel;
  const loopLog = { warn: (details: Record<string, unknown>, message: string) => log.warn(details, message) };
  const businessToolGrants = new PluginToolGrants(repos.config);
  // 插件工具在宿主里执行，不依赖 Agent 的 Hook：档案名单和类别确认在这里硬性检查。
  const toolBoundary: PluginToolBoundary = { check: async (identity, call, turn) => {
    const session = await repos.sessions.get(identity.sessionId);
    const boundary = session && await roleBoundaries.forSession(session);
    if (!boundary) return undefined;
    const denied = roleBoundaryReason({ profiles: boundary.profiles }, { tool_name: call.tool, tool_input: {} }, { root: session.cwd });
    if (denied) return denied;
    const operation = { kind: 'tool' as const, name: call.tool, text: call.input, cwd: '', ...(call.category ? { category: call.category } : {}) };
    const [rule] = matchOperationRules(boundary.rules, operation);
    if (!rule) return undefined;
    const reject = (reason: unknown) => `「${rule.category.name}」需要指定的人确认：${typeof reason === 'string' && reason ? reason : '没有拿到批准。没有执行。'}`;
    if (session.source !== 'lark' || identity.actor.kind !== 'channel' || !turn || isAutomatedRequest(repos.execution.getAcceptedTask(identity.taskId)?.request)) return reject('当前任务不是由飞书里的人直接发起的，没有地方发确认卡。没有执行，请告诉用户在飞书里直接发起这一步。');
    try {
      const result = await agentTools.commands.riskRequest(identity.actor.appId, { turnToken: turn, sessionId: identity.sessionId, taskId: identity.taskId, actorId: identity.actor.id,
        command: call.input, summary: call.description, operation: { ...operation, useId: call.callId, attemptId: identity.attemptId } });
      return result.decision === 'allow' || result.decision === 'unmatched' ? undefined : reject(result.reason);
    } catch (error) { return reject(`${error instanceof Error ? error.message : String(error)} 没有执行。`); }
  } };
  const businessTools = pluginHost ? new PluginBusinessToolService(pluginHost, businessToolGrants, new PluginToolLedger(repos.config), new TaskPluginToolIdentity(repos, relayCapabilities, capabilities, runtime), 30_000, pluginWiring?.hooks, toolBoundary) : undefined;
  const pluginResultIdentity = new LarkPluginResultIdentity(repos.config, options.pluginResultIdentity);
  const pluginResultRegistry = pluginHost?.resultTools ?? new PluginResultToolRegistry();
  const pluginResultAdapter = new LarkPluginResultAdapter({ repositories: repos, capabilities, runtime, groupManager,
    identity: pluginResultIdentity, client: bot => createLarkCardService(env, workbenchHttp.fetch, bot),
    authorizePolicy: () => legacyExecutionPolicy.authorize('group_tools', 'group_tools.send') });
  const pluginResultService = new PluginResultService(repos.pluginResults, pluginResultRegistry, pluginResultAdapter);
  let pluginResultSweep: Promise<void> | undefined;
  let pluginResultTimer: ReturnType<typeof setInterval> | undefined;
  const sweepPluginResults = () => pluginResultSweep ??= timeLoop('plugin-result-sweep', loopLog, async () => {
    try { await pluginResultService.sweep(env.DUTYDECK_DISABLE_LARK_LISTENER === 'true' ? [] : env.DUTYDECK_BOT_APP_ID ? [env.DUTYDECK_BOT_APP_ID] : (await readLarkConfigs(repos.config)).filter(bot => bot.listening).map(bot => bot.appId)); }
    catch { log.warn({ code: 'RESULT_RECOVERY_FAILED' }, '受控结果恢复失败'); }
    finally { pluginResultSweep = undefined; }
  });
  const closePluginResults = async () => { if (pluginResultTimer) clearInterval(pluginResultTimer); await pluginResultSweep; };
  lifecycle.register('pluginResults', closePluginResults);
  const start = () => {
    pluginResultTimer = setInterval(() => { void sweepPluginResults(); }, 30_000);
    pluginResultTimer.unref();
    void sweepPluginResults();
  };
  return { start: { pluginResults: start }, businessToolGrants, businessTools, pluginResultIdentity, pluginResultRegistry, pluginResultAdapter, pluginResultService };
}
