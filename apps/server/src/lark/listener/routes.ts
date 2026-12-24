import { composeLarkChannel } from '../../compose/lark-channel.js';
import type { ReplyPolish } from '../delivery/reply-polish.js';
import { queryDispositions } from '../inbox/disposition.js';
import { unrecordedPromptUsages, promptHistory, promptVersion, promptLineDiff } from '../../bots/prompt-versions.js';
import { isAbsolute } from 'node:path';
import { createWorkbenchFetch } from '../../platform/workbench-fetch.js';
import type { LarkGroupParticipation } from '../participation/group-participation.js';
import { LarkAppCreationJobManager } from '../open-platform/app-creation.js';
import { registerLarkAppCreationRoutes } from '../open-platform/app-creation-routes.js';
import type { RelayAskBroker } from '@dutydeck/relay';
import { registerLarkGroupManagementRoutes, type LarkGroupManager } from '../groups/management.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { type LarkHookDraft, agentWeightsSchema, larkGroupRulesSchema, larkHookDraftSchema, validateHighRiskPattern, type AgentRepository, type ChannelMappingRepository, type ConfigRepository, type PolicyAction, type PolicyDecision } from '@dutydeck/shared';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { createLarkCardService, LarkServiceError, type LarkBotConfigInput, type LarkCardService, type LarkSendInput, type LarkUpdateInput } from '../api/client.js';
import { larkConfigurationStatus } from '../api/env-config.js';
import { detectUnusableOwnerEntries, type ContactLookup } from '../api/owner-identity.js';
import { backfillBotPromptVersions, defaultHighRiskPattern, deleteLarkConfig, larkExecutionConfirmed, publicLarkConfigs, readLarkConfig, readLarkConfigs, resolveRiskControlModeInput, roleBoundarySettings, saveLarkConfig, type SaveLarkConfigInput, type StoredLarkConfig } from '../../bots/config.js';
import { LarkLongConnectionListenerPool, type LarkListenerPool } from './listener.js';
import { installLarkHook, larkHookStatus } from '../security/hooks.js';
import { registerLarkAgentToolRoutes } from '../../agent-host/routes.js';
import type { LarkAgentToolsService } from '../agent-tools/tools.js';
import { larkMemoryEnabled } from '../../memory/model.js';
import { larkMemoryErrorLabel } from '../../memory/labels.js';
import type { LarkMemoryStore } from '../../memory/store.js';
import type { LarkMemoryPipeline } from '../../memory/pipeline.js';
import { OpenPlatformConfigurationJobManager } from '../open-platform/jobs.js';
import { isValidLarkAppId, larkSlashCommandDefinitions } from '../open-platform/configurator.js';
import type { LoginLinkStore } from '../../auth/auth.js';
import { WATCH_PREFIX, watchDeliveryWarning } from '../../doctor/watch.js';

export type { LarkHookDraft } from '@dutydeck/shared';

type LarkSendRequest = LarkSendInput & { bot?: LarkBotConfigInput; botAppId?: string };
type LarkUpdateRequest = LarkUpdateInput & { bot?: LarkBotConfigInput; botAppId?: string };
export type SaveLarkConfigRequest = SaveLarkConfigInput & { promptSource?: 'cli' | 'agent'; allowedUserNames?: string[]; allowedBotNames?: string[]; highRiskAllowedUserNames?: string[] };

/** LarkServiceError 按其状态码回给调用方，其他错误原样抛出。 */
const larkError = (reply: FastifyReply, error: unknown) => {
  if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
  throw error;
};

export interface LarkRoutesOptions {
  polishReply?: ReplyPolish;
  resultImages?: import('../delivery/result-images.js').LarkResultImageUploads;
  scheduleRequests?: import('../agent-tools/schedule-request.js').LarkScheduleRequests;
  workspaceApprovals?: import('../workflow/types.js').LarkWorkspaceApprovals;
  /** 权限档案与类别确认规则；refresh 让正在执行的会话马上换成新边界。 */
  roleBoundaries?: { service: import('../../policy/role-boundary.js').RoleBoundaries; refresh(): Promise<void> };
  clearBotModelSettings?: (appId: string) => Promise<void>;
  renameBotModelSettings?: (oldAppId: string, newAppId: string) => Promise<void>;
  participation?: LarkGroupParticipation;
  followups?: Pick<import('../../followup/patrol.js').FollowupPatrols, 'act'>;
  teamMemory?: import('../integration/team-memory.js').LarkTeamMemory;
  nodeTasks?: import('../../nodes/chat-tasks.js').NodeChatTasks;
  usage?: import('../../usage/ledger.js').UsageLedger;
  workbench?: import('../workflow/workbench.js').LarkWorkbench;
  automation?: import('../../automation/session-automation.js').SessionAutomationService;
  relayBroker?: RelayAskBroker;
  groupManager?: LarkGroupManager;
  /** 只认安装管理员，任务凭证一律拒绝；缺省时机器人管理员名单不能查看或修改。 */
  authorizeOwner?: (request: FastifyRequest) => Promise<boolean> | boolean;
  env?: NodeJS.ProcessEnv;
  service?: LarkCardService;
  config?: ConfigRepository;
  resourceRoot?: string;
  agents?: AgentRepository;
  cardMappings?: ChannelMappingRepository;
  fetcher?: typeof globalThis.fetch;
  listener?: LarkListenerPool;
  runtime?: DutydeckRuntime;
  listeningDisabled?: boolean;
  agentTools?: LarkAgentToolsService;
  appCreationJobs?: Pick<LarkAppCreationJobManager, 'start' | 'get' | 'cancel' | 'retry' | 'getSetup'>;
  openPlatformJobs?: Pick<OpenPlatformConfigurationJobManager, 'start' | 'get'>;
  memory?: {
    store: LarkMemoryStore;
    pipeline?: LarkMemoryPipeline;
  };
  /** StoredLarkConfig is the isolated legacy path during the compatibility period. */
  executionPolicy?: {
    integrationMode: 'legacy_unmanaged';
    authorize(boundary: 'listener' | 'session' | 'high_risk', action: PolicyAction): Promise<PolicyDecision>;
  };
  /** 会话所用账号的窗口用量，用在 /status。 */
  accountQuotas?: Pick<import('../../usage/accounts.js').AccountQuotas, 'forSession'>;
  /** Web 要求登录时由服务端注入，卡片「查看详情」据此改为私信一次性登录链接。 */
  loginLinks?: LoginLinkStore;
}

export function createLarkRouteServices(log: FastifyInstance['log'], options: LarkRoutesOptions) {
  const env = options.env ?? process.env;
  const http = createWorkbenchFetch(options.fetcher);
  const fetcher = http.fetch;
  const openPlatformJobs = options.openPlatformJobs ?? new OpenPlatformConfigurationJobManager({
    syncSlashCommands: async appId => {
      const saved = await readLarkConfig(options.config, appId);
      if (!saved?.appSecret) return 'skipped_credentials';
      await createLarkCardService(env, fetcher, saved)
        .syncSlashCommands(larkSlashCommandDefinitions());
    }
  });
  let service = options.service;
  let serviceKey: string | undefined;
  const listeningDisabled = options.listeningDisabled === true;
  const channel = composeLarkChannel(log, options, fetcher, saveBotConfig, LarkLongConnectionListenerPool, readLarkConfigs);
  const { listener, syncListeners } = channel;
  const storedBot = async (appId?: string) => {
    const stored = await readLarkConfig(options.config, appId);
    return stored ? { appId: stored.appId, appSecret: stored.appSecret, brand: stored.brand, showAgentName: stored.showAgentName } : undefined;
  };
  const resolveService = async (bot?: LarkBotConfigInput, appId?: string) => {
    if (bot) return createLarkCardService(env, fetcher, bot);
    if (appId) {
      const stored = await storedBot(appId);
      if (!stored) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${appId}`, 404);
      return createLarkCardService(env, fetcher, stored);
    }
    if (options.service) return options.service;
    const stored = await storedBot();
    const key = JSON.stringify([stored?.appId ?? env.LARK_APP_ID, stored?.appSecret ?? env.LARK_APP_SECRET, larkConfigurationStatus(env, stored).baseUrl, stored?.showAgentName === true]);
    if (!service || serviceKey !== key) {
      service = createLarkCardService(env, fetcher, stored);
      serviceKey = key;
    }
    return service;
  };

  async function saveBotConfig(input: SaveLarkConfigRequest): Promise<Awaited<ReturnType<typeof publicLarkConfigs>>> {
    input = { ...input, originalAppId: input.originalAppId?.trim() };
    const target = input.originalAppId || input.appId?.trim();
    const stored = target ? await readLarkConfig(options.config, target, { readOnly: true, includeUnavailable: true }) : undefined;
    const repairing = stored !== undefined && !stored.appSecret;
    const existing = (input.originalAppId || repairing) ? stored : undefined;
    if (existing && input.expectedRevision !== undefined && input.expectedRevision !== (existing.revision ?? 1)) throw new LarkServiceError('LARK_CONFIG_REVISION_CONFLICT', '此 Bot 已被修改，请比较最新配置后再保存。', 409);
    // Keep identity lookups and the saved inherited values on one revision.
    if (existing && input.expectedRevision === undefined) input = { ...input, expectedRevision: existing.revision ?? 1 };
    const appId = input.appId?.trim() || existing?.appId;
    const appSecret = input.appSecret?.trim() || existing?.appSecret;
    const appChanged = Boolean(existing && appId !== existing.appId);
    if (repairing) {
      if (!appSecret || appChanged) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Repair the App Secret for the existing App ID first', 400);
      if (input.stage === 'lark') await createLarkCardService(env, fetcher, { appId, appSecret, brand: stored.brand }).getBotInfo();
      return persistBotConfig({ originalAppId: stored.appId, appSecret, expectedRevision: input.expectedRevision });
    }
    const bot = createLarkCardService(env, fetcher, { appId, appSecret, brand: input.brand ?? existing?.brand });
    const resolvedAllowedUsers = input.allowedUserNames === undefined ? undefined : await bot.resolveChatUsersByNames(input.allowedUserNames);
    const resolvedAllowedBots = input.allowedBotNames === undefined ? undefined : await bot.resolveChatUsersByNames(input.allowedBotNames, ['bot']);
    const resolvedHighRiskUsers = input.highRiskAllowedUserNames === undefined ? undefined : await bot.resolveChatUsersByNames(input.highRiskAllowedUserNames);
    const allowedUsers = resolvedAllowedUsers ?? (input.allowedUsers === undefined ? existing?.allowedUsers ?? [] : Array.isArray(input.allowedUsers) ? input.allowedUsers : []);
    const highRiskUsers = resolvedHighRiskUsers ?? (input.highRiskAllowedUsers === undefined ? existing?.highRiskAllowedUsers ?? [] : Array.isArray(input.highRiskAllowedUsers) ? input.highRiskAllowedUsers : []);
    const allowedBots = resolvedAllowedBots ?? (input.allowedBots === undefined ? existing?.allowedBots ?? [] : Array.isArray(input.allowedBots) ? input.allowedBots : []);
    const lookup: ContactLookup = {
      getUser: (id, idType) => bot.getContactUser(id, idType),
      batchGetIdByEmail: email => bot.batchGetIdByEmail(email),
      batchGetIdByMobile: mobile => bot.batchGetIdByMobile(mobile)
    };
    // Both stages can change credentials and allowlists. Validate the final target,
    // including app-scoped entries inherited when switching applications.
    const ownerEntries = resolvedAllowedUsers === undefined && (appChanged || input.allowedUsers !== undefined) ? allowedUsers : [];
    const riskEntries = resolvedHighRiskUsers === undefined && (appChanged || input.highRiskAllowedUsers !== undefined) ? highRiskUsers : [];
    const rawOpenIds = [...new Set([...ownerEntries, ...riskEntries].map(user => String(user?.openId ?? '').trim()).filter(id => id.startsWith('ou_')))];
    if (!existing && ownerEntries.some(user => String(user?.openId ?? '').trim().startsWith('ou_'))) {
      throw new LarkServiceError('LARK_OWNER_OPENID_CROSS_APP', '保存新机器人时不能直接使用 app-scoped open_id，请先在目标应用下通过姓名解析。', 400);
    }
    const unusable = await detectUnusableOwnerEntries(rawOpenIds, lookup);
    if (unusable.length) throw new LarkServiceError('LARK_OWNER_OPENID_CROSS_APP', `以下白名单 open_id 无法通过目标应用校验，不能保存：${unusable.join(', ')}。请在目标应用下重新解析成员。`, 400);
    // Contact user lookup cannot prove a bot's identity. Require target-app
    // name resolution (or an explicit empty list) before moving peer bots.
    if (appChanged && resolvedAllowedBots === undefined && allowedBots.some(user => String(user?.openId ?? '').trim().startsWith('ou_'))) {
      throw new LarkServiceError('LARK_BOT_OPENID_CROSS_APP', '更换应用后，请通过目标应用重新解析允许的机器人，或先清空机器人名单。', 400);
    }
    input = {
      ...input,
      ...(resolvedAllowedUsers !== undefined ? { allowedUsers: resolvedAllowedUsers, allowedEmails: [] } : {}),
      ...(resolvedAllowedBots !== undefined ? { allowedBots: resolvedAllowedBots } : {}),
      ...(resolvedHighRiskUsers !== undefined ? { highRiskAllowedUsers: resolvedHighRiskUsers, highRiskAllowedEmails: [] } : {})
    };
    if (input.stage === 'lark') {
      const info = await bot.getBotInfo();
      const allowedEmails = input.allowedEmails ?? existing?.allowedEmails ?? [];
      if (!allowedUsers.length && allowedEmails.length) await bot.checkIdentityResolution();
      input = { ...input, name: info.appName, listening: input.listening ?? existing?.listening ?? false };
    }
    const riskControlMode = resolveRiskControlModeInput(input, existing?.riskControlMode ?? 'off');
    const highRiskEmails = input.highRiskAllowedEmails ?? existing?.highRiskAllowedEmails ?? [];
    if ((input.stage === 'agent' || appChanged || input.highRiskAllowedEmails !== undefined) && riskControlMode !== 'off' && !highRiskUsers.length && highRiskEmails.length) await bot.checkIdentityResolution();
    const weightsResult = agentWeightsSchema.safeParse(input.defaultAgentWeights === undefined ? existing?.defaultAgentWeights ?? [] : input.defaultAgentWeights);
    if (!weightsResult.success) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Agent weights must contain distinct Agent IDs and finite positive weights.', 400);
    const fallbackAgentId = input.fallbackAgentId === undefined ? existing?.fallbackAgentId : input.fallbackAgentId.trim();
    const requestedRiskControlMode = resolveRiskControlModeInput(input, existing?.riskControlMode ?? 'off');
    if (requestedRiskControlMode === 'enforced') {
      const agentIds = new Set([input.defaultAgentId?.trim() || existing?.defaultAgentId, ...(fallbackAgentId ? [fallbackAgentId] : []), ...weightsResult.data.map(row => row.agentId)]);
      for (const agentId of agentIds) {
        const hook = await larkHookStatus(agentId, input.workspace === undefined ? existing?.workspace : input.workspace.trim() || undefined, agentId ? await options.agents?.get(agentId) : undefined);
        if (!hook.supported || !hook.installed || !hook.writable || hook.nativeReady === false) throw new LarkServiceError('RISK_CONTROL_HOOK_NOT_READY', `${agentId}: ${hook.reason ?? '请先为当前工作区的默认、兜底和分流 Agent 配置拦截 Hook，再保存强制风控设置。'}`, 409);
      }
    }
    // 场景包是否存在、参数对不对要问已加载的插件；结构由 saveLarkConfig 校验。
    const rules = larkGroupRulesSchema.safeParse(input.groupRules ?? []);
    if (rules.success && appId) options.participation?.groupRules?.validate({ appId, workspace: input.workspace === undefined ? existing?.workspace : input.workspace.trim() || undefined }, rules.data);
    await checkRoleBoundary(input, existing, [input.defaultAgentId?.trim() || existing?.defaultAgentId, fallbackAgentId, ...weightsResult.data.map(row => row.agentId)]);
    return persistBotConfig(input);
  }

  /** 严格模式下绑定了边界，保存时就核对各个 Agent 能不能硬性拦截，不等到第一条消息才报错。 */
  async function checkRoleBoundary(input: SaveLarkConfigRequest, existing: StoredLarkConfig | undefined, agentIds: Array<string | undefined>) {
    const boundaries = options.roleBoundaries?.service;
    if (!boundaries) return;
    const settings = roleBoundarySettings(input, existing);
    const appId = input.appId?.trim() || existing?.appId || '';
    const boundary = await boundaries.effective({ appId }, settings);
    if (!boundary || boundary.mode === 'prompt') return;
    const workspace = input.workspace === undefined ? existing?.workspace : input.workspace.trim() || undefined;
    const permissionMode = input.permissionMode ?? existing?.permissionMode;
    for (const agentId of new Set(agentIds)) {
      const agent = agentId ? await options.agents?.get(agentId) : undefined;
      const problem = agent && await boundaries.enforcementProblem(boundary, agent, workspace, permissionMode);
      if (problem) throw new LarkServiceError('ROLE_BOUNDARY_UNENFORCEABLE', problem, 409);
    }
  }

  async function persistBotConfig(input: SaveLarkConfigRequest) {
    const saved = await saveLarkConfig(options.config, options.agents, listeningDisabled ? { ...input, listening: undefined } : input, { source: input.promptSource === 'cli' || input.promptSource === 'agent' ? input.promptSource : 'web' });
    // Bot 改 appId（跨应用复制配置）后，按 appId 作用域的模型服务设置不会自动跟随记录，
    // 显式搬到新 appId，避免新应用静默回退全局网关凭据。
    const renamedFrom = input.originalAppId?.trim();
    const renamedTo = input.appId?.trim();
    if (renamedFrom && renamedTo && renamedTo !== renamedFrom) await options.renameBotModelSettings?.(renamedFrom, renamedTo);
    if (!listeningDisabled) await syncListeners();
    if (options.runtime) await options.groupManager?.refreshPolicies(options.runtime);
    await options.roleBoundaries?.refresh();
    if (!options.service) service = undefined;
    return publicLarkConfigs(saved, { activeAppIds: listener.activeAppIds, listeningDisabled });
  }

  return { ...channel, fetcher, env, openPlatformJobs, storedBot, resolveService, saveBotConfig, listeningDisabled,
    invalidateService: () => { if (!options.service) service = undefined; },
    closeHttp: () => { http.close(); options.service?.close?.(); } };
}

export async function mountLarkRoutes(app: FastifyInstance, options: LarkRoutesOptions = {},
  services = createLarkRouteServices(app.log, options)) {
  app.addHook('onListen', async () => services.start());
  // Abort before Fastify waits for active requests; onClose would be too late.
  app.addHook('preClose', async () => services.closeHttp());
  app.addHook('onClose', async () => services.stop());
  return registerLarkRoutes(app, options, services);
}

export async function registerLarkRoutes(app: FastifyInstance, options: LarkRoutesOptions = {},
  services = createLarkRouteServices(app.log, options)) {
  const { listener, syncListeners, listeningDisabled, fetcher, env, openPlatformJobs, storedBot, resolveService, saveBotConfig, invalidateService } = services;
  if (options.config) app.get<{ Querystring: { appId?: string; messageId?: string; chatId?: string; since?: string } }>('/api/lark/inbox', request => queryDispositions(options.config!, request.query));
  await registerLarkAgentToolRoutes(app, options.agentTools);
  await registerLarkGroupManagementRoutes(app, options.groupManager, options.authorizeOwner);
  await registerLarkAppCreationRoutes(app, options.appCreationJobs ?? (options.config
    ? new LarkAppCreationJobManager({ config: options.config, agents: options.agents, fetcher })
    : undefined));

  app.get('/api/lark/status', async () => ({
    ...larkConfigurationStatus(env, await storedBot()),
    configuredBots: (await readLarkConfigs(options.config)).length,
    listening: listener.listening,
    activeAppIds: listener.activeAppIds,
    listeningDisabled,
    policyIntegration: options.executionPolicy?.integrationMode ?? 'legacy_unmanaged',
  }));
  app.get('/api/lark/config', async () => {
    const configs = publicLarkConfigs(await readLarkConfigs(options.config, { includeUnavailable: true }), { activeAppIds: listener.activeAppIds, listeningDisabled });
    await Promise.all(configs.bots.map(async bot => {
      const prefix = `${WATCH_PREFIX}${bot.appId}/`;
      const [unreachable, rejected] = await Promise.all([options.config?.get(prefix + 'unreachable'), options.config?.get(prefix + 'rejected')]);
      const warning = watchDeliveryWarning(bot.appId, unreachable, rejected);
      if (warning) bot.watchDeliveryWarning = warning;
    }));
    return configs;
  });
  app.post<{ Params: { appId: string } }>('/api/lark/bots/:appId/listener/sync', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const configs = await readLarkConfigs(options.config);
    const bot = configs.find(config => config.appId === request.params.appId);
    if (!bot) return reply.code(404).send({ error: { code: 'LARK_BOT_NOT_FOUND', message: '机器人配置不存在' } });
    if (listeningDisabled || !bot.listening || !larkExecutionConfirmed(bot)) {
      return reply.code(409).send({ error: { code: 'LARK_LISTENING_DISABLED', message: '当前服务或机器人配置未允许监听' } });
    }
    await syncListeners();
    if (!listener.activeAppIds.includes(bot.appId)) {
      return reply.code(503).send({ error: { code: 'LARK_LISTENER_START_FAILED', message: '监听连接未成功，已保留机器人配置' } });
    }
    return { appId: bot.appId, listening: true, activeListening: true };
  });
  app.post<{ Body: { appId?: string; forceLogin?: boolean } }>('/api/lark/open-platform/configure', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const appId = request.body?.appId?.trim();
    if (!appId || !isValidLarkAppId(appId)) return reply.code(400).send({ error: { code: 'INVALID_LARK_APP_ID', message: '飞书应用 ID 格式无效，应为 cli_*' } });
    try {
      return reply.code(202).send(openPlatformJobs.start(appId, { forceLogin: request.body?.forceLogin === true }));
    } catch (error) {
      return reply.code(400).send({ error: { code: 'LARK_OPEN_PLATFORM_SETUP_FAILED', message: error instanceof Error ? error.message : String(error) } });
    }
  });
  app.get<{ Params: { jobId: string } }>('/api/lark/open-platform/jobs/:jobId', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const job = openPlatformJobs.get(request.params.jobId);
    return job ?? reply.code(404).send({ error: { code: 'LARK_OPEN_PLATFORM_JOB_NOT_FOUND', message: '飞书自动配置任务不存在或已过期' } });
  });
  app.post<{ Body: { appId?: string; appSecret?: string; brand?: 'feishu' | 'lark' } }>('/api/lark/bot/inspect', async (request, reply) => {
    try {
      const bot = createLarkCardService(env, fetcher, { appId: request.body?.appId, appSecret: request.body?.appSecret, brand: request.body?.brand ?? (await readLarkConfig(options.config, request.body?.appId))?.brand });
      return await bot.getBotInfo();
    } catch (error) {
      return larkError(reply, error);
    }
  });
  app.get<{ Params: { appId: string }; Querystring: { pageToken?: string } }>('/api/lark/bots/:appId/chats', async (request, reply) => {
    try {
      return await (await resolveService(undefined, request.params.appId)).listChats(request.query.pageToken);
    } catch (error) {
      return larkError(reply, error);
    }
  });
  app.get<{ Params: { appId: string } }>('/api/lark/bots/:appId/memory/status', async (request, reply) => {
    try {
      await resolveService(undefined, request.params.appId);
      if (!options.memory?.pipeline) {
        throw new LarkServiceError('MEMORY_STATUS_UNAVAILABLE', 'Memory status unavailable', 503);
      }
      const bot = await readLarkConfig(options.config, request.params.appId);
      const enabled = Boolean(bot && larkMemoryEnabled(bot));
      const groups = await options.memory.pipeline.status({
        appId: request.params.appId,
        chatId: 'groups',
        pool: 'groups'
      });
      const lastRunLabel = groups.lastRun && !groups.lastRun.ok ? larkMemoryErrorLabel(groups.lastRun.error) : undefined;
      const lastRun = groups.lastRun ? {
        ...groups.lastRun,
        ...(groups.lastRun.error && !/^[A-Z][A-Z0-9_]*$/.test(groups.lastRun.error) ? { error: undefined } : {})
      } : undefined;
      return {
        appId: request.params.appId,
        enabled,
        groupMemoryScope: bot?.groupMemoryScope ?? 'shared',
        groups: {
          ...groups,
          ...(lastRun ? { lastRun } : {}),
          ...(lastRunLabel !== undefined ? { lastRunLabel } : {})
        }
      };
    } catch (error) {
      return larkError(reply, error);
    }
  });
  app.get<{ Params: { appId: string; chatId: string }; Querystring: { pageToken?: string } }>('/api/lark/bots/:appId/chats/:chatId/members', async (request, reply) => {
    try {
      return await (await resolveService(undefined, request.params.appId)).listChatMembers({
        chatId: request.params.chatId,
        memberTypes: ['user'],
        pageSize: 100,
        ...(request.query.pageToken ? { pageToken: request.query.pageToken } : {})
      });
    } catch (error) {
      return larkError(reply, error);
    }
  });
  app.get<{ Querystring: { appId?: string; agentId?: string; workspace?: string } }>('/api/lark/hooks/status', async (request, reply) => {
    const config = await readLarkConfig(options.config, request.query.appId);
    if (!config) return reply.code(404).send({ error: { code: 'LARK_BOT_NOT_FOUND', message: 'Unknown Lark bot' } });
    const agentId = request.query.agentId?.trim() || config.defaultAgentId;
    return larkHookStatus(agentId, request.query.workspace === undefined ? config.workspace : request.query.workspace.trim(), agentId ? await options.agents?.get(agentId) : undefined);
  });
  app.post<{ Body: { appId?: string; highRiskPattern?: string; expectedRevision?: number; draft?: LarkHookDraft } }>('/api/lark/hooks/install', async (request, reply) => {
    try {
      const config = await readLarkConfig(options.config, request.body?.appId);
      if (!config) throw new LarkServiceError('LARK_BOT_NOT_FOUND', 'Unknown Lark bot', 404);
      if (request.body?.expectedRevision !== undefined && request.body.expectedRevision !== (config.revision ?? 1)) {
        throw new LarkServiceError('LARK_CONFIG_REVISION_CONFLICT', '此 Bot 已被修改，请比较最新配置后再保存。', 409);
      }
      const pattern = request.body?.highRiskPattern === undefined ? config.highRiskPattern : request.body.highRiskPattern.trim() || defaultHighRiskPattern;
      const patternValidation = validateHighRiskPattern(pattern);
      if (!patternValidation.valid) throw new LarkServiceError('INVALID_HIGH_RISK_PATTERN', patternValidation.error, 400);
      const parsedDraft = larkHookDraftSchema.safeParse(request.body?.draft === undefined ? {} : request.body.draft);
      if (!parsedDraft.success) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Hook 准备参数无效，请检查工作区和 Agent 分流权重。', 400);
      const draft = parsedDraft.data;
      const workspace = draft.workspace === undefined ? config.workspace : draft.workspace.trim() || undefined;
      if (workspace && !isAbsolute(workspace)) throw new LarkServiceError('INVALID_LARK_CONFIG', '工作区必须是绝对路径。', 400);
      const defaultAgentId = draft.defaultAgentId?.trim() || config.defaultAgentId;
      const fallbackAgentId = draft.fallbackAgentId === undefined ? config.fallbackAgentId : draft.fallbackAgentId.trim();
      if (fallbackAgentId && fallbackAgentId === defaultAgentId) throw new LarkServiceError('INVALID_LARK_CONFIG', '兜底 Agent 不能与默认 Agent 相同。', 400);
      const agentIds = [...new Set([defaultAgentId, ...(fallbackAgentId ? [fallbackAgentId] : []), ...(draft.defaultAgentWeights ?? config.defaultAgentWeights ?? []).map(row => row.agentId)])];
      const agents = await Promise.all(agentIds.map(async agentId => {
        const agent = agentId ? await options.agents?.get(agentId) : undefined;
        if (!agentId || options.agents && !agent) throw new LarkServiceError('INVALID_LARK_CONFIG', `Agent 不存在：${agentId || '未选择'}`, 400);
        return agent;
      }));
      let hook, unreadyHook;
      for (const [index, agentId] of agentIds.entries()) {
        hook = await installLarkHook(agentId, workspace, agents[index]);
        if (hook.nativeReady === false) unreadyHook ??= hook;
      }
      // 草稿准备只写 Hook 文件。保留编辑起点的版本，正常保存仍走 CAS 和强制风控校验。
      if (request.body?.draft !== undefined) return unreadyHook ?? hook;
      if (config.riskControlMode === 'enforced' && unreadyHook) throw new LarkServiceError('RISK_CONTROL_HOOK_NOT_READY', unreadyHook.reason ?? 'Codex Hook 已生成，但尚未通过原生加载与信任检查。请审核后重新检查。', 409);
      const saved = await saveLarkConfig(options.config, options.agents, {
        stage: 'agent',
        originalAppId: config.appId,
        expectedRevision: config.revision ?? 1,
        ...(request.body?.highRiskPattern !== undefined ? { highRiskPattern: request.body.highRiskPattern } : {}),
        riskControlMode: config.riskControlMode === 'enforced' ? 'enforced' : 'guidance'
      });
      if (!listeningDisabled) await syncListeners();
      if (options.runtime) await options.groupManager?.refreshPolicies(options.runtime);
      return { ...hook, configRevision: saved.find(bot => bot.appId === config.appId)!.revision };
    } catch (error) {
      return larkError(reply, error);
    }
  });
  const groupRules = () => {
    if (!options.participation?.groupRules) throw new LarkServiceError('LARK_GROUP_RULES_UNAVAILABLE', '当前服务不能管理群名规则。', 503);
    return options.participation.groupRules;
  };
  app.get<{ Params: { appId: string } }>('/api/lark/bots/:appId/group-rules', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return groupRules().overview(request.params.appId);
  });
  // 按姓名找规则负责人，和成员名单一样从机器人所在的群里找；重名或找不到时报错，不猜。
  app.post<{ Params: { appId: string }; Body: { name?: unknown } }>('/api/lark/bots/:appId/group-rules/owner', async request => {
    const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
    if (!name) throw new LarkServiceError('INVALID_INPUT', '请填写负责人姓名。', 400);
    const config = await readLarkConfig(options.config, request.params.appId);
    if (!config) throw new LarkServiceError('LARK_BOT_NOT_FOUND', '此机器人已被删除。', 404);
    const [owner] = await createLarkCardService(env, fetcher, config).resolveChatUsersByNames([name]);
    return { owner };
  });
  app.post<{ Params: { appId: string; ruleId: string } }>('/api/lark/bots/:appId/group-rules/:ruleId/confirmation', async request =>
    ({ confirmation: await groupRules().resend(request.params.appId, request.params.ruleId) }));
  app.put<{ Body: SaveLarkConfigRequest }>('/api/lark/config', async (request, reply) => {
    try {
      return await saveBotConfig(request.body ?? {});
    } catch (error) {
      if (error instanceof LarkServiceError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message }, ...(error.code === 'LARK_CONFIG_REVISION_CONFLICT' ? { current: (await publicLarkConfigs(await readLarkConfigs(options.config, { readOnly: true, includeUnavailable: true }))).bots.find(bot => bot.appId === (request.body.originalAppId?.trim() || request.body.appId?.trim())) } : {}) });
      throw error;
    }
  });
  const promptBase = '/api/lark/bots/:appId/prompt-versions';
  app.get<{ Params: { appId: string } }>(promptBase, async (request, reply) => {
    try {
      const bot = await readLarkConfig(options.config, request.params.appId);
      if (!bot || !options.config) throw new LarkServiceError('LARK_BOT_NOT_FOUND', '没有此机器人。', 404);
      await backfillBotPromptVersions(options.config);
      const versions = await promptHistory(options.config, bot.appId);
      return { revision: bot.revision ?? 1, unrecordedUsages: await unrecordedPromptUsages(options.config, bot.appId), versions: versions.map(({ text, ...item }) => ({ ...item, characters: Array.from(text).length,
        current: item.version === versions.at(-1)?.version && text === bot.preInjectPrompt })) };
    } catch (error) { return larkError(reply, error); }
  });
  app.get<{ Params: { appId: string; version: string } }>(promptBase + '/:version', async (request, reply) => {
    try {
      if (!options.config || !await readLarkConfig(options.config, request.params.appId)) throw new LarkServiceError('LARK_BOT_NOT_FOUND', '没有此机器人。', 404);
      return await promptVersion(options.config, request.params.appId, Number(request.params.version));
    } catch (error) { return larkError(reply, error); }
  });
  app.get<{ Params: { appId: string }; Querystring: { a: string; b: string } }>(promptBase + '/diff', async (request, reply) => {
    try {
      if (!options.config || !await readLarkConfig(options.config, request.params.appId)) throw new LarkServiceError('LARK_BOT_NOT_FOUND', '没有此机器人。', 404);
      const a = await promptVersion(options.config, request.params.appId, Number(request.query.a));
      const b = await promptVersion(options.config, request.params.appId, Number(request.query.b));
      return { diff: promptLineDiff(a.text, b.text) };
    } catch (error) { return larkError(reply, error); }
  });
  app.post<{ Params: { appId: string; version: string }; Body: { expectedRevision: number } }>(promptBase + '/:version/rollback', async (request, reply) => {
    try {
      if (!options.config || !await readLarkConfig(options.config, request.params.appId)) throw new LarkServiceError('LARK_BOT_NOT_FOUND', '没有此机器人。', 404);
      if (!Number.isSafeInteger(request.body?.expectedRevision)) throw new LarkServiceError('LARK_CONFIG_REVISION_CONFLICT', '请刷新配置后再回退。', 409);
      const version = await promptVersion(options.config, request.params.appId, Number(request.params.version));
      const saved = await saveLarkConfig(options.config, options.agents, { originalAppId: version.appId,
        expectedRevision: request.body.expectedRevision, preInjectPrompt: version.text }, { source: 'rollback', rollbackFrom: version.version });
      if (!listeningDisabled) await syncListeners();
      return publicLarkConfigs(saved, { activeAppIds: listener.activeAppIds, listeningDisabled });
    } catch (error) { return larkError(reply, error); }
  });
  app.delete<{ Params: { appId: string } }>('/api/lark/config/:appId', async (request, reply) => {
    try {
      const saved = await deleteLarkConfig(options.config, request.params.appId);
      await options.clearBotModelSettings?.(request.params.appId);
      if (!listeningDisabled) await syncListeners();
      if (options.runtime) await options.groupManager?.refreshPolicies(options.runtime);
      invalidateService();
      return publicLarkConfigs(saved, { activeAppIds: listener.activeAppIds, listeningDisabled });
    } catch (error) {
      return larkError(reply, error);
    }
  });
  app.post<{ Body: LarkSendRequest }>('/api/lark/send', async (request, reply) => {
    const { bot, botAppId, ...input } = request.body ?? {};
    try { return await (await resolveService(bot, botAppId)).send(input); }
    catch (error) {
      return larkError(reply, error);
    }
  });
  app.post<{ Body: LarkUpdateRequest }>('/api/lark/update', async (request, reply) => {
    const { bot, botAppId, ...input } = request.body ?? ({} as LarkUpdateRequest);
    try { return await (await resolveService(bot, botAppId)).update(input as LarkUpdateInput); }
    catch (error) {
      return larkError(reply, error);
    }
  });
  return services;
}
