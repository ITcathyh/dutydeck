import { dirname } from 'node:path';
import { PluginBusinessToolService } from '../plugins/tool-service.js';
import { PluginToolLedger } from '../plugins/tool-ledger.js';
import { PluginToolGrants } from '../plugins/tool-grants.js';
import { TaskPluginToolIdentity } from '../plugins/tool-identity.js';
import { PluginHost } from '../plugins/host.js';
import { CredentialTurns } from '../plugins/credential-identity.js';
import { CredentialGrants } from '../plugins/credential-grants.js';
import { PluginCredentialService, type CredentialServiceDeps } from '../plugins/credential-service.js';
import { credentialLoginCallbackPath } from '../plugins/credential-authorization.js';
import type { LocalFileSecretProvider } from '@dutydeck/secret-provider';
import { PluginResultService } from '../plugins/result-service.js';
import { PluginResultToolRegistry } from '../plugins/result-tools.js';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { isTerminalTaskStatus, timeLoop } from '@dutydeck/shared';
import { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import { TurnAuthority } from '../agent-host/turn-authority.js';
import { RelayCapabilityRegistry } from '@dutydeck/relay';
import { wirePlugins } from '../plugins/service-wiring.js';
import type { StoredLarkConfig } from '../bots/config.js';
import type { ComposeContext } from './context.js';
import type { LarkGroupManager } from '../lark/groups/management.js';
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

export function composePluginResults({ repos, config, options, log, env, channel, lifecycle }: ComposeContext,
  deps: {
    pluginHost?: PluginHost; pluginWiring?: ReturnType<typeof wirePlugins>; runtime: DutydeckRuntime;
    relayCapabilities: RelayCapabilityRegistry; capabilities: TurnAuthority; groupManager: LarkGroupManager;
    workbenchHttp: ReturnType<typeof createWorkbenchFetch>; legacyExecutionPolicy: Awaited<ReturnType<typeof composeAuth>>['legacyExecutionPolicy'];
    secrets?: LocalFileSecretProvider; canUseBot: CredentialServiceDeps['canUseBot'];
  }) {
  const { pluginHost, pluginWiring, runtime, relayCapabilities, capabilities, groupManager, workbenchHttp, legacyExecutionPolicy, secrets, canUseBot } = deps;
  const { LarkPluginResultIdentity, LarkPluginResultAdapter, readLarkConfigs, createLarkCardService, larkRequestAuthor, sendLarkPrivateText } = channel;
  const loopLog = { warn: (details: Record<string, unknown>, message: string) => log.warn(details, message) };
  const businessToolGrants = new PluginToolGrants(repos.config);
  const businessTools = pluginHost ? new PluginBusinessToolService(pluginHost, businessToolGrants, new PluginToolLedger(repos.config), new TaskPluginToolIdentity(repos, relayCapabilities, capabilities, runtime), 30_000, pluginWiring?.hooks) : undefined;
  const botClient = async (appId: string) => {
    const bot = (await readLarkConfigs(repos.config)).find(item => item.appId === appId);
    if (!bot) throw new Error('机器人已不存在');
    return createLarkCardService(env, workbenchHttp.fetch, bot);
  };
  // 插件停用或卸载后仍要能查看、撤销留下的个人授权，所以不论有没有提供方都装配。
  const credentials = new PluginCredentialService({
    host: pluginHost ?? PluginHost.empty(dirname(config.databaseUrl)), config: repos.config, grants: new CredentialGrants(repos.config, secrets),
    turns: new CredentialTurns(repos.execution, capabilities, runtime, (appId, messageId) => larkRequestAuthor(repos.config, appId, messageId)),
    identity: new LarkPluginResultIdentity(repos.config, options.pluginResultIdentity, credentialLoginCallbackPath),
    notify: async (requester, text, idempotencyKey) => sendLarkPrivateText(await botClient(requester.appId), requester.openId, text, idempotencyKey),
    personName: async ({ appId, openId }) => (await (await botClient(appId)).getContactUser(openId, 'open_id', { sharedCircuit: false }))?.name,
    canUseBot,
    taskOpen: taskId => { const task = repos.execution.getAcceptedTask(taskId)?.task; return Boolean(task && !isTerminalTaskStatus(task.status)); },
    log: loopLog
  });
  pluginWiring?.onTaskSettled(taskId => credentials.taskSettled(taskId));
  let credentialTimer: NodeJS.Timeout | undefined;
  lifecycle.register('pluginCredentials', () => { clearInterval(credentialTimer); return credentials.close(); });
  const maintainCredentials = () => void timeLoop('credential-maintenance', loopLog, async () => {
    await credentials.pruneUses();
    if (env.DUTYDECK_DISABLE_LARK_LISTENER !== 'true') await credentials.remindExpiring();
  }).catch(() => log.warn({ code: 'CREDENTIAL_MAINTENANCE_FAILED' }, '外部凭据的审计清理或到期提醒失败'));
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
    credentialTimer = setInterval(maintainCredentials, 60 * 60_000);
    credentialTimer.unref();
    maintainCredentials();
  };
  return { start: { pluginResults: start }, businessToolGrants, businessTools, credentials, pluginResultIdentity, pluginResultRegistry, pluginResultAdapter, pluginResultService };
}
