import { registerNodeRoutes, type NodeRouteOptions } from './nodes/routes.js';
import { NODE_JOIN_PATH } from './nodes/protocol.js';
import { registerTaskRoutes, taskClient, auditTaskClient, taskRows } from './tasks/routes.js';
import { matterStatusForSessions, isSupersededMatterSession, cleanPermissionRejectReason, freeTextInputMaxBytes, freeTextInputViolation, permissionRejectReasonMaxLength } from '@dutydeck/shared';
import { appLoggerOptions, createAppLogger } from './platform/app-logger.js';
import { registerConfigurationExplanationRoutes, type ConfigurationExplanationOptions } from './prompt/configuration-explanation.js';
import { registerArtifactSnapshotRoutes, type ArtifactSnapshotRouteOptions } from './workspace/artifact-snapshot-routes.js';
import { registerPluginBusinessToolRoutes, type PluginBusinessToolRoutes } from './plugins/tool-routes.js';
import { registerFollowupRoutes, type FollowupRoutesOptions } from './followup/routes.js';
import { registerTeamMemoryRoutes, type TeamMemoryRoutesOptions } from './team-memory/routes.js';
import { registerPluginCredentialRoutes, type PluginCredentialRoutes } from './plugins/credential-routes.js';
import { registerPluginBindingRoutes, type PluginBindingRoutes } from './plugins/binding-routes.js';
import { registerPluginResultRoutes, type PluginResultRoutes } from './plugins/result-routes.js';
import { readTaskAuthorization } from './tasks/authorization.js';
import { readLarkConfig } from './bots/config.js';
import { createLarkSessionSourceResolver } from './lark/session/source.js';
import type { AgentModelSettings } from './models/agent-model-settings.js';
import type { TerminalSettings } from './terminal/settings.js';
import { registerRecoveryRoutes, type RecoveryRouteOptions } from './tasks/recovery-routes.js';
import { registerWorkspaceGroupRoutes, type WorkspaceGroupRouteOptions } from './workspace/group-routes.js';
import { registerSessionNameRoutes, type SessionNameRouteOptions } from './workspace/session-name-routes.js';
import { registerQuotaResumeRoutes, type QuotaResumeRouteOptions } from './tasks/quota-resume-routes.js';
import { registerNativeSessionRoutes, type NativeSessionRouteOptions } from './native-sessions/routes.js';
import { registerPlanRoutes, type PlanRouteOptions } from './tasks/plan-routes.js';
import { registerInboxRoutes } from './work/inbox.js';
import { listPendingLarkDecisionCards, readDeferredQuestionStatuses } from './lark/workflow/interactions.js';
import { publicRunSummaries } from './tasks/run-excerpt.js';
import { z, ZodError } from 'zod';
import { registerCollaborationRoutes, type CollaborationRouteOptions } from './collaboration/routes.js';
import { AgentGroupToolError } from './lark/agent-tools/tools.js';
import { registerLarkAgentToolTurnGuard } from './agent-host/turn-authority.js';
import { AgentCommandParamError } from './lark/agent-tools/command.js';
import { LarkServiceError } from './lark/api/client.js';
import Fastify, { type FastifyBaseLogger, type FastifyReply, type FastifyRequest } from 'fastify';
import { open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { extname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { botAppIdOfSession, installationOwnerTaskActor, permissionModes, supportsCodexProfiles, RuntimeError, toPublicAgent, type AgentEvent, type ExecutionActor, type PermissionMode, type PolicyAction, type PolicyDecision } from '@dutydeck/shared';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { createLarkRouteServices, mountLarkRoutes, type LarkRoutesOptions } from './lark/listener/routes.js';
import { discoverAgentModels } from './models/agent-models.js';
import { discoverSessionAgentModels } from './models/session-model-probe.js';
import { registerSystemRoutes, type SystemRoutesOptions } from './workspace/system-routes.js';
import { accessMode, isValidPresentedAccessCredential, isValidSessionShareCredential, SHARE_TOKEN_QUERY_KEY, registerAuthMiddleware, registerBrowserAuthRoutes, type AuthMiddlewareOptions } from './auth/auth.js';
import { registerTerminalRoutes, type TerminalRouteAuth, type TerminalStreamProvider } from './terminal/terminal-ws.js';
import { isSharedInstanceRead, registerInstanceProxy, rewriteSharedSessionProxyUrl, type PeerInstance } from './daemon/instance-proxy.js';
import { isRelayCapabilityRequest, registerRelayRoutes, type RelayRoutesOptions } from './relay/routes.js';
import { registerFoundationManagementRoutes, type FoundationManagementOptions } from './policy/foundation-routes.js';
import { registerScheduleManagementRoutes, type ScheduleManagementOptions } from './collaboration/schedule-routes.js';
import { registerWorkItemTools, type WorkItemToolsOptions } from './work/work-item-tools.js';
import { registerAgentRequestTools, type AgentRequestToolsOptions } from './lark/agent-tools/request-routes.js';
import { registerLarkMemoryTools, type LarkMemoryToolsOptions } from './lark/memory/tools.js';
import { registerMemoryManagementRoutes, type MemoryManagementOptions } from './memory/management-routes.js';
import { registerProjectMemoryRoutes, type ProjectMemoryRouteOptions } from './memory/project-memory-routes.js';
import { registerLarkMemoryTurnRoutes } from './lark/memory/turn-routes.js';
import { registerWorkItemRoutes, type WorkItemRouteOptions } from './work/work-item-routes.js';
import { registerSessionAutomationRoutes, type SessionAutomationRouteOptions } from './automation/session-automation-routes.js';
import { registerIdentityPreflightRoutes, type IdentityPreflightRouteOptions } from './lark/open-platform/identity-preflight-routes.js';
import { registerCiHookRoutes, type CiHookRouteOptions } from './ci/hook-routes.js';
import { registerUsageRoutes, type UsageRouteOptions } from './usage/routes.js';
import { registerRoleBoundaryRoutes, type RoleBoundaryRouteOptions } from './policy/role-boundary.js';
import { registerWorkspaceApprovalRoutes, type WorkspaceApprovalRouteOptions } from './workspace/approvals.js';
import { registerSessionInsightRoutes, type SessionInsightRouteOptions } from './insight/routes.js';
import { isPluginTriggerRequest, registerPluginRoutes, type PluginRouteOptions } from './plugins/routes.js';
import { registerTurnDiffRoutes, type TurnDiffRouteOptions } from './tasks/turn-diff-routes.js';
import { DUTYDECK_PRODUCT, DUTYDECK_PRODUCT_HEADER } from './daemon/health-identity.js';

const installationOwnerActor: ExecutionActor = { kind: 'installation_owner', id: installationOwnerTaskActor };
const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};
// 页面上的 Agent 输出可能被注入，图片只许来自本站、data: 与 blob:，外部图片地址不能被用来带出数据。
const webContentSecurityPolicy = "img-src 'self' data: blob:";

// Web 构建为文本资源生成的预压缩副本。按 Accept-Encoding 的权重选，同权重优先 br；未声明或 q=0 的编码不用。
const precompressedEncodings = [{ name: 'br', suffix: '.br' }, { name: 'gzip', suffix: '.gz' }] as const;
const SESSION_STREAM_ACCESS_RECHECK_MS = 5_000;
const SESSION_STREAM_CHUNK_CHARS = 16 * 1_024;
const JSON_COMPRESSION_MAX_BYTES = 4 * 1024 * 1024;
const gzipJson = promisify(gzip);
/** Same extensions apps/web/vite-precompress.ts writes .br/.gz copies for; other files are served as is. */
const PRECOMPRESSED_FILE = /\.(?:css|html|js|json|map|svg)$/;
function encodingWeights(header: string | string[] | undefined) {
  const weights = new Map<string, number>();
  for (const part of String(header ?? '').split(',')) {
    const [coding, ...params] = part.toLowerCase().split(';');
    const name = coding?.trim();
    if (!name) continue;
    const quality = params.find(param => /^\s*q\s*=/.test(param));
    const weight = quality === undefined ? 1 : Number(quality.slice(quality.indexOf('=') + 1));
    weights.set(name, Number.isFinite(weight) ? weight : 0);
  }
  return weights;
}

function acceptedPrecompressedEncodings(header: string | string[] | undefined) {
  const weights = encodingWeights(header);
  return precompressedEncodings
    .map(encoding => ({ ...encoding, weight: weights.get(encoding.name) ?? weights.get('*') ?? 0 }))
    .filter(encoding => encoding.weight > 0)
    .sort((left, right) => right.weight - left.weight);
}

function jsonResponseCompression(maxActive: number) {
  let active = 0;
  return async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (reply.statusCode !== 200 && reply.statusCode !== 304) return payload;
    const vary = reply.getHeader('Vary');
    reply.header('Vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
    if (reply.statusCode === 304 || typeof payload !== 'string') return payload;

    // Keep the original 200 JSON for ranges and when compression would
    // exceed capacity or fail, even if the client excludes identity.
    if (request.headers.range !== undefined || active >= maxActive || payload.length > JSON_COMPRESSION_MAX_BYTES) return payload;
    const weights = encodingWeights(request.headers['accept-encoding']);
    const quality = weights.get('gzip') ?? weights.get('*') ?? 0;
    const identity = weights.get('identity');
    if (quality <= 0 || quality > 1 || quality < (identity ?? 0)) return payload;
    const requiresGzip = (identity ?? weights.get('*')) === 0;
    const size = Buffer.byteLength(payload);
    if (size > JSON_COMPRESSION_MAX_BYTES || (!requiresGzip && size < 16 * 1024)) return payload;

    active++;
    try {
      const compressed = await gzipJson(payload, { level: 1 });
      if (!requiresGzip && compressed.length >= size) return payload;
      // The JSON digest validates the decoded content, not the gzip bytes.
      const etag = reply.getHeader('ETag');
      if (etag) reply.header('ETag', `W/${etag}`);
      reply.header('Content-Encoding', 'gzip');
      return compressed;
    } catch {
      return payload;
    } finally {
      active--;
    }
  };
}

async function webFileSize(file: string) {
  // Opening preserves the read-permission check without reading the HEAD body.
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Not a regular file');
    return info.size;
  } finally { await handle.close(); }
}

/** Revalidate the final, permission-filtered JSON on every request. */
function sendRevalidatedJson(request: FastifyRequest, reply: FastifyReply, value: unknown[]) {
  const body = JSON.stringify(value);
  const etag = `"${createHash('sha256').update(body).digest('base64url')}"`;
  reply.header('Cache-Control', 'private, no-cache').header('Vary', 'Cookie, Authorization').header('ETag', etag);
  const previous = request.headers['if-none-match'];
  if (previous === etag || previous === `W/${etag}`) return reply.header('ETag', previous).code(304).send();
  return reply.type('application/json; charset=utf-8').send(body);
}

export interface TerminalRouteOptions {
  /** 由 service 从 runtime driver 暴露的会话终端流访问器。 */
  provider: TerminalStreamProvider;
  /** WS 升级认证；不传 = 不认证 */
  auth?: TerminalRouteAuth;
  /** New GroupBinding terminal authorization. Legacy sessions are explicitly unmanaged. */
  authorize?: (request: import('node:http').IncomingMessage, sessionId: string, action: 'terminal.read' | 'terminal.write') => Promise<PolicyDecision>;
}

export interface SessionExecutionPolicy {
  authorize(request: FastifyRequest, sessionId: string, boundary: 'session' | 'high_risk', action: PolicyAction): Promise<PolicyDecision>;
  /**
   * Same decisions as calling authorize for each id, in the same order; lets list routes read sessions once.
   * `sessions` is the caller's own runtime.listSessions() result; when given, it is used instead of reading again.
   */
  authorizeMany?(request: FastifyRequest, sessionIds: string[], boundary: 'session' | 'high_risk', action: PolicyAction, sessions?: import('@dutydeck/shared').Session[]): Promise<PolicyDecision[]>;
}

export interface BuildAppOptions {
  matters?: import('@dutydeck/shared').MatterRepository;
  artifactSnapshots?: ArtifactSnapshotRouteOptions;
  pluginBindings?: PluginBindingRoutes;
  pluginResults?: PluginResultRoutes;
  pluginBusinessTools?: PluginBusinessToolRoutes;
  pluginCredentials?: PluginCredentialRoutes;
  followups?: FollowupRoutesOptions;
  teamMemory?: TeamMemoryRoutesOptions;
  configurationExplanation?: ConfigurationExplanationOptions;
  agentModelSettings?: AgentModelSettings;
  /** 会话实际启动用的 Agent 配置（机器人级模型设置、父会话继承），切换模型前按它探测可选值。 */
  sessionAgentConfig?: (agent: import('@dutydeck/shared').AgentConfig, session: import('@dutydeck/shared').Session) => Promise<import('@dutydeck/shared').AgentConfig>;
  terminalSettings?: TerminalSettings;
  recovery?: RecoveryRouteOptions;
  workspaceGroups?: WorkspaceGroupRouteOptions;
  sessionNames?: SessionNameRouteOptions;
  nativeSessions?: NativeSessionRouteOptions;
  /** 先出计划（/api/sessions/:id/plan*）；不传 = 不注册。 */
  plan?: PlanRouteOptions;
  quotaResume?: QuotaResumeRouteOptions;
  collaboration?: CollaborationRouteOptions;
  usage?: UsageRouteOptions;
  /** 工作区审批规则的查看与撤销（/api/workspace-approval-rules）；不传 = 不注册。 */
  workspaceApprovals?: WorkspaceApprovalRouteOptions;
  /** 权限档案的管理接口（/api/role-profiles*），以及会话详情里的职责边界；不传 = 不注册。 */
  roleBoundaries?: RoleBoundaryRouteOptions;
  /**
   * 会话分析 API（/api/sessions/:id/insight*、/api/insights/*）。
   * 未提供或未提供 authorize 时所有分析路由 fail-closed（403）；
   * authorize 通过但 service 缺失时返回 503。由 service.ts 注入安装管理员校验。
   */
  insight?: SessionInsightRouteOptions;
  workItems?: WorkItemRouteOptions;
  workItemTools?: WorkItemToolsOptions;
  agentRequests?: AgentRequestToolsOptions;
  memoryTools?: LarkMemoryToolsOptions;
  memoryManagement?: MemoryManagementOptions;
  projectMemory?: ProjectMemoryRouteOptions;
  automation?: SessionAutomationRouteOptions;
  /** CI webhook 入口 `POST /api/hooks/<provider>`；没有配置 webhook 的 CI 插件时一律 404。 */
  ciHooks?: CiHookRouteOptions;
  /** 插件命令列表与触发器入口（/api/plugins/*）；没有启用的插件时不注册。 */
  plugins?: PluginRouteOptions;
  webRoot?: string;
  lark?: LarkRoutesOptions;
  system?: SystemRoutesOptions;
  /** 访问认证中间件选项；不传 = 不启用认证（仅 loopback 场景） */
  auth?: AuthMiddlewareOptions;
  /** 终端 WS 代理；不传 = 不注册 /api/terminal/:sessionId */
  terminal?: TerminalRouteOptions;
  /** 同机其他 Dutydeck 实例，dashboard 经 /api/instances/<id>/... 转发访问；不传 = 列表为空。 */
  instances?: PeerInstance[];
  /** 主动连进来的远端机器，以及本机作为远端机器接入别的主服务；不传 = 不注册。 */
  nodes?: NodeRouteOptions;
  /** 通用会话回传通道；不传 = 不注册 /api/relay/* */
  relay?: RelayRoutesOptions;
  /** WP1a offline management only. Production service wiring is deferred to WP1b. */
  foundation?: FoundationManagementOptions;
  /** v13 disabled Schedule management. No executor is registered here. */
  schedule?: ScheduleManagementOptions;
  /** Explicit read-only App×Chat verification. Never starts a listener. */
  identityPreflight?: IdentityPreflightRouteOptions;
  /** Fail-closed policy edge for sessions associated with a new GroupBinding. */
  executionPolicy?: SessionExecutionPolicy;
  /** 每一轮的改动（「查看改动」页与行评论）；不传 = 不注册。 */
  turnDiffs?: TurnDiffRouteOptions;
  /** 已建好的日志实例，请求日志从它派生；不传 = 按 NODE_ENV 自建。 */
  loggerInstance?: FastifyBaseLogger;
}

export { appLoggerOptions, createAppLogger };

export async function buildApp(runtime: DutydeckRuntime, options: BuildAppOptions = {}) {
  const sessionSource = createLarkSessionSourceResolver(options.lark ?? {});
  // Fastify 同时收到 logger 与 loggerInstance 会抛错，只能二选一；注入实例未必带上面的序列化器，在子实例上补齐。
  const app = Fastify({ rewriteUrl: rewriteSharedSessionProxyUrl,
    ...options.loggerInstance ? { loggerInstance: options.loggerInstance.child({}, appLoggerOptions) } : { logger: process.env.NODE_ENV !== 'test' && appLoggerOptions } });
  const streams = new Set<import('node:http').ServerResponse>();
  const requireSessionExecution = async (request: FastifyRequest, sessionId: string, boundary: 'session' | 'high_risk', action: PolicyAction) => {
    if (!options.executionPolicy) return;
    const decision = await options.executionPolicy.authorize(request, sessionId, boundary, action);
    if (!decision.allowed) throw new RuntimeError(decision.code, decision.reason, 403);
    return decision;
  };
  const canViewSession = async (request: FastifyRequest, sessionId: string) => {
    if (!options.executionPolicy) return true;
    return (await options.executionPolicy.authorize(request, sessionId, 'session', 'task.view_result')).allowed;
  };
  /** Keep the items the caller may view, preserving order. */
  const filterViewable = async <T>(request: FastifyRequest, items: T[], sessionId: (item: T) => string, sessions?: import('@dutydeck/shared').Session[]): Promise<T[]> => {
    const policy = options.executionPolicy;
    if (!policy) return items;
    const allowed = policy.authorizeMany
      ? (await policy.authorizeMany(request, items.map(sessionId), 'session', 'task.view_result', sessions)).map(decision => decision.allowed)
      : await Promise.all(items.map(item => canViewSession(request, sessionId(item))));
    return items.filter((_item, index) => allowed[index]);
  };
  app.addHook('preClose', async () => { for (const stream of streams) stream.end(); streams.clear(); });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') } });
    if (error instanceof AgentGroupToolError || error instanceof AgentCommandParamError) return reply.code(error.statusCode).send(error.response());
    if (error instanceof RuntimeError || error instanceof LarkServiceError) {
      if (error.statusCode >= 500 || error.code === 'NATIVE_CONFIGURATION_RESTORE_FAILED') app.log.error({ err: error, code: error.code, requestId: request.id }, 'Request failed');
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    app.log.error({ err: error, code: 'INTERNAL_ERROR', requestId: request.id }, 'Unhandled request error');
    reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: error.message } });
  });

  app.get('/health', async (_request, reply) => {
    void reply.header(DUTYDECK_PRODUCT_HEADER, DUTYDECK_PRODUCT);
    return { ok: true };
  });
  // 就绪：启动时要建立的外部入口（飞书长连接）都已有结果。部署与重启等它再认定新进程接管了服务。
  const larkOptions: LarkRoutesOptions = {
    ...options.lark, runtime: options.lark?.runtime ?? runtime,
    clearBotModelSettings: appId => options.agentModelSettings?.clearBot(appId) ?? Promise.resolve(),
    renameBotModelSettings: (from, to) => options.agentModelSettings?.renameBot(from, to) ?? Promise.resolve(),
  };
  const lark = createLarkRouteServices(app.log, larkOptions);
  app.get('/health/ready', async (_request, reply) => {
    void reply.header(DUTYDECK_PRODUCT_HEADER, DUTYDECK_PRODUCT);
    const pending = [lark.readiness()].filter((reason): reason is string => reason !== undefined);
    return { ok: true, ready: pending.length === 0, pending };
  });
  if (options.auth) {
    registerBrowserAuthRoutes(app, options.auth);
    // 中央豁免规则（所有调用方一致）：
    //  - 非 /api/ 路径（静态 web 壳）公开：HTML/JS/CSS 不含会话数据，API 仍全部要 token
    //  - /api/lark/agent-tools/* 有自己的 Bearer 机制（agentGroupToolBearerToken），不重复门禁
    //  - relay send/ask 精确使用会话 HMAC；同一个 Authorization 头无法再放 access token
    //  - /api/hooks/* 是 CI 回调，路由自己校验令牌或签名、时间戳和 event-id
    //  - 远端机器凭一次性口令加入时还没有登录凭据，路由自己校验口令
    //  - 飞书卡片回调（card.action.trigger）走长连接监听、不经 HTTP，天然不受影响
    const userExempt = options.auth.exempt;
    registerAuthMiddleware(app, {
      ...options.auth,
      isSharedSessionProxy: request => isSharedInstanceRead(request, options.instances ?? []),
      exempt: (method, pathname) =>
        !pathname.startsWith('/api/')
        || pathname === '/api/auth/status'
        || pathname === '/api/auth/login'
        // 登录链接：GET（及自动生成的 HEAD）只回确认页，POST 才兑换；其余方法照常鉴权。
        || (pathname === '/api/auth/link' && (method === 'GET' || method === 'HEAD' || method === 'POST'))
        || pathname === '/api/auth/logout'
        || (options.pluginResults !== undefined && pathname.startsWith('/api/plugin-results/'))
        || (options.pluginBusinessTools !== undefined && ['/api/plugin-tools/list', '/api/plugin-tools/summary', '/api/plugin-tools/describe', '/api/plugin-tools/manual', '/api/plugin-tools/revision', '/api/plugin-tools/call', '/api/plugin-tools/reconcile', '/api/plugin-tools/mcp'].includes(pathname))
        || (options.pluginCredentials !== undefined && pathname.startsWith('/api/credential-authorizations/'))
        || pathname.startsWith('/api/lark/agent-tools/')
        || isRelayCapabilityRequest(method, pathname)
        || pathname.startsWith('/api/hooks/')
        || (options.nodes !== undefined && method === 'POST' && pathname === NODE_JOIN_PATH)
        || (options.plugins !== undefined && isPluginTriggerRequest(method, pathname))
        || userExempt?.(method, pathname) === true
    });
  }
  if (options.lark?.agentTools) registerLarkAgentToolTurnGuard(app, options.lark.agentTools);
  registerConfigurationExplanationRoutes(app, options.configurationExplanation);
  registerArtifactSnapshotRoutes(app, options.artifactSnapshots);
  registerPluginBindingRoutes(app, options.pluginBindings);
  if (options.pluginResults) registerPluginResultRoutes(app, options.pluginResults);
  if (options.pluginCredentials) registerPluginCredentialRoutes(app, options.pluginCredentials);
  if (options.followups) registerFollowupRoutes(app, options.followups);
  if (options.teamMemory) registerTeamMemoryRoutes(app, options.teamMemory);
  if (options.pluginBusinessTools) registerPluginBusinessToolRoutes(app, options.pluginBusinessTools);
  registerRecoveryRoutes(app, runtime, options.recovery);
  registerWorkspaceGroupRoutes(app, options.workspaceGroups);
  registerSessionNameRoutes(app, runtime, options.sessionNames);
  registerNativeSessionRoutes(app, options.nativeSessions);
  if (options.plan) registerPlanRoutes(app, runtime, requireSessionExecution, options.plan);
  if (options.quotaResume) registerQuotaResumeRoutes(app, requireSessionExecution, options.quotaResume);
  if (options.terminal) registerTerminalRoutes(app, options.terminal);
  const nodes = options.nodes;
  if (nodes) registerNodeRoutes(app, nodes, (options.instances ?? []).map(peer => peer.id));
  await registerInstanceProxy(app, options.instances ?? [], options.terminal?.auth, options.lark?.config,
    nodes && { list: () => nodes.hub.summaries(), connect: id => nodes.hub.connect(id) });
  registerRelayRoutes(app, { ...options.relay, runtime: options.relay?.runtime ?? runtime,
    authorize: async (request, sessionId, action) => { await requireSessionExecution(request, sessionId, 'session', action); } });
  await registerFoundationManagementRoutes(app, options.foundation);
  await registerIdentityPreflightRoutes(app, options.identityPreflight);
  await registerScheduleManagementRoutes(app, options.schedule);
  if (options.automation) await registerSessionAutomationRoutes(app, options.automation);
  if (options.ciHooks) await registerCiHookRoutes(app, options.ciHooks);
  if (options.plugins) await registerPluginRoutes(app, options.plugins);
  if (options.workItems) await registerWorkItemRoutes(app, options.workItems);
  {
    const store = options.plan?.store ?? options.lark?.config;
    const workItems = options.workItems;
    registerInboxRoutes(app, runtime, {
      canViewMany: (request, items, listed) => filterViewable(request, items, session => session.id, listed),
      sources: {
        runtime, store,
        ...(options.relay?.broker ? { asks: (sessionId: string) => options.relay!.broker!.listPending(sessionId) } : {}),
        ...(workItems ? { workItems: { list: (sessionId, actorId) => workItems.service.listBySession(sessionId, actorId), ...(workItems.interactions ? { requests: (sessionId, workId, actorId) => workItems.interactions!.list(sessionId, workId, actorId) } : {}) } } : {}),
        ...(options.automation?.service.pullRequests ? { pullRequests: options.automation.service.pullRequests } : {}),
        ...(store?.list ? { larkCards: () => listPendingLarkDecisionCards(store) } : {})
      },
      ...(workItems ? { workItemActor: async (request, sessionId) => {
        const decision = await workItems.authorize(request, sessionId, 'task.view_result');
        return decision && typeof decision === 'object' && decision.allowed && 'actorId' in decision ? decision.actorId : undefined;
      } } : {})
    });
  }
  if (options.workItemTools) await registerWorkItemTools(app, options.workItemTools);
  if (options.agentRequests) await registerAgentRequestTools(app, { ...options.agentRequests, waitForListener: lark.waitForListener });
  if (options.memoryTools) await registerLarkMemoryTools(app, options.memoryTools);
  if (options.memoryTools) await registerLarkMemoryTurnRoutes(app, { store: options.memoryTools.store,
    authorize: (request, sessionId) => requireSessionExecution(request, sessionId, 'session', 'task.view_result') });
  if (options.memoryManagement) registerMemoryManagementRoutes(app, options.memoryManagement);
  if (options.projectMemory) registerProjectMemoryRoutes(app, options.projectMemory);
  if (options.collaboration) await registerCollaborationRoutes(app, options.collaboration);
  if (options.usage) registerUsageRoutes(app, options.usage, (request, sessionId) => requireSessionExecution(request, sessionId, 'session', 'task.view_result'));
  if (options.roleBoundaries) registerRoleBoundaryRoutes(app, options.roleBoundaries);
  if (options.workspaceApprovals) registerWorkspaceApprovalRoutes(app, options.workspaceApprovals);
  // 无论是否提供 insight 选项都注册：缺 authorize/service 时由路由层 fail-closed，
  // 不依赖 service.ts 是否已接线，share 白名单也不包含分析路径。
  registerSessionInsightRoutes(app, options.insight);
  if (options.turnDiffs) registerTurnDiffRoutes(app, runtime, { ...options.turnDiffs, waitForListener: lark.waitForListener, getShareSecret: options.auth?.getShareSecret,
    authorize: (request, sessionId, action) => requireSessionExecution(request, sessionId, 'session', action) });
  await registerSystemRoutes(app, options.system);
  await mountLarkRoutes(app, larkOptions, lark);
  app.get<{ Querystring: { excludeSessionId?: string; restart?: string } }>('/api/system/activity', async request => {
    const excludeSessionId = request.query.excludeSessionId?.trim() || undefined;
    return request.query.restart === 'true' ? runtime.getRestartActivity(excludeSessionId)
      : { runningTasks: runtime.getRunningTaskCount(excludeSessionId) };
  });
  // restart / deploy 等待任务结束期间进入排空：新消息照常入队，但不开始新的轮次，重启后由新进程执行。
  // 排空带租约，调用方每轮查询时续租；它中途退出（Ctrl-C、被杀）时租约到期自动恢复，队列不会一直停着。
  let drainLease: NodeJS.Timeout | undefined;
  const endDrain = (reason: string) => {
    if (drainLease) clearTimeout(drainLease);
    drainLease = undefined;
    if (!runtime.isQueueHeld()) return;
    runtime.setQueueHeld(false);
    app.log.info({ reason }, '退出排空，恢复执行排队任务');
  };
  app.addHook('onClose', async () => { if (drainLease) clearTimeout(drainLease); drainLease = undefined; });
  const drainBody = z.object({ draining: z.boolean(), leaseSeconds: z.number().int().min(1).max(3600).default(60) });
  app.post('/api/system/drain', async request => {
    const { draining, leaseSeconds } = drainBody.parse(request.body ?? {});
    if (!draining) {
      endDrain('released');
      return { draining: false };
    }
    if (drainLease) clearTimeout(drainLease);
    else app.log.info({ leaseSeconds }, '进入排空：新任务照常入队，暂不开始执行');
    runtime.setQueueHeld(true);
    drainLease = setTimeout(() => endDrain('lease_expired'), leaseSeconds * 1000);
    drainLease.unref();
    return { draining: true, leaseSeconds };
  });
  if (options.terminalSettings) {
    app.get('/api/settings/terminal', () => options.terminalSettings!.get());
    app.put<{ Body: unknown }>('/api/settings/terminal', async request => {
      if (!options.sessionNames || !await options.sessionNames.authorize(request)) throw new RuntimeError('TERMINAL_SETTINGS_OWNER_REQUIRED', 'Installation owner authorization is required', 403);
      return options.terminalSettings!.set(request.body);
    });
  }
  if (options.agentModelSettings) {
    const authorizeBotSettings = async (request: FastifyRequest, appId: string) => {
      if (!options.sessionNames || !await options.sessionNames.authorize(request)) throw new RuntimeError('AGENT_SETTINGS_OWNER_REQUIRED', 'Installation owner authorization is required', 403);
      if (!await readLarkConfig(options.lark?.config, appId)) throw new RuntimeError('LARK_BOT_NOT_FOUND', '机器人尚未注册', 404);
    };
    app.get<{ Params: { appId: string; id: string } }>('/api/lark/bots/:appId/agents/:id/model-settings', async request => {
      await authorizeBotSettings(request, request.params.appId);
      return options.agentModelSettings!.get(request.params.id, request.params.appId);
    });
    app.put<{ Params: { appId: string; id: string }; Body: unknown }>('/api/lark/bots/:appId/agents/:id/model-settings', async request => {
      await authorizeBotSettings(request, request.params.appId);
      return options.agentModelSettings!.set(request.params.id, request.body, request.params.appId);
    });
    app.get<{ Params: { appId: string; id: string }; Querystring: { model?: string; refresh?: string } }>('/api/lark/bots/:appId/agents/:id/models', async request => {
      await authorizeBotSettings(request, request.params.appId);
      const agent = (await runtime.listAgents()).find(item => item.id === request.params.id);
      if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', 'Unknown agent', 404);
      return discoverAgentModels(await options.agentModelSettings!.resolve(agent, request.params.appId), request.query.model?.trim() || undefined, request.query.refresh === '1' || request.query.refresh === 'true');
    });
    app.get<{ Params: { id: string } }>('/api/agents/:id/model-settings', async request => {
      if (!options.sessionNames || !await options.sessionNames.authorize(request)) throw new RuntimeError('AGENT_SETTINGS_OWNER_REQUIRED', 'Installation owner authorization is required', 403);
      return options.agentModelSettings!.get(request.params.id);
    });
    app.put<{ Params: { id: string }; Body: unknown }>('/api/agents/:id/model-settings', async request => {
      if (!options.sessionNames || !await options.sessionNames.authorize(request)) throw new RuntimeError('AGENT_SETTINGS_OWNER_REQUIRED', 'Installation owner authorization is required', 403);
      return options.agentModelSettings!.set(request.params.id, request.body);
    });
  }
  app.get('/api/agents', async () => (await runtime.listAgents()).map(toPublicAgent));
  const agentConfigPatchSchema = z.object({ codexProfile: z.string().trim().min(1).max(128).nullable() }).strict();
  app.get<{ Params: { id: string } }>('/api/agents/:id/config', async request => {
    if (!options.sessionNames || !await options.sessionNames.authorize(request)) throw new RuntimeError('AGENT_SETTINGS_OWNER_REQUIRED', 'Installation owner authorization is required', 403);
    const agent = (await runtime.listAgents()).find(item => item.id === request.params.id);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', 'Unknown agent', 404);
    if (!supportsCodexProfiles(agent)) throw new RuntimeError('AGENT_CONFIG_UNSUPPORTED', 'Only terminal Codex agents support this configuration', 400);
    return { id: agent.id, codexProfile: agent.codexProfile ?? '' };
  });
  app.patch<{ Params: { id: string }; Body: unknown }>('/api/agents/:id/config', async request => {
    if (!options.sessionNames || !await options.sessionNames.authorize(request)) throw new RuntimeError('AGENT_SETTINGS_OWNER_REQUIRED', 'Installation owner authorization is required', 403);
    const agents = options.lark?.agents;
    if (!agents) throw new RuntimeError('AGENT_CONFIG_UNAVAILABLE', 'Agent configuration persistence is unavailable', 503);
    const agent = await agents.get(request.params.id);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', 'Unknown agent', 404);
    if (!supportsCodexProfiles(agent)) throw new RuntimeError('AGENT_CONFIG_UNSUPPORTED', 'Only terminal Codex agents support this configuration', 400);
    const patch = agentConfigPatchSchema.parse(request.body);
    if (patch.codexProfile) {
      const discovered = await discoverAgentModels(agent, undefined, true);
      if (!discovered.profiles?.some(profile => profile.id === patch.codexProfile)) throw new RuntimeError('AGENT_PROFILE_NOT_FOUND', `Codex profile not found: ${patch.codexProfile}`, 400);
    }
    await agents.save({ ...agent, ...(patch.codexProfile ? { codexProfile: patch.codexProfile } : { codexProfile: undefined }) });
    return toPublicAgent((await agents.get(request.params.id))!);
  });
  app.get<{ Params: { id: string }; Querystring: { model?: string; refresh?: string } }>('/api/agents/:id/models', async request => {
    const agent = (await runtime.listAgents()).find(item => item.id === request.params.id);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${request.params.id}`, 404);
    return discoverAgentModels(await options.agentModelSettings?.resolve(agent) ?? agent, request.query.model?.trim() || undefined, request.query.refresh === '1' || request.query.refresh === 'true');
  });
  /** 各会话的收尾报告；运行时有批量接口时一次查完。 */
  const sessionTaskReports = async (sessionIds: string[]): Promise<Map<string, import('@dutydeck/shared').TaskReport | undefined>> => {
    if (typeof runtime.getSessionTaskReports === 'function') return runtime.getSessionTaskReports(sessionIds);
    return new Map(await Promise.all(sessionIds.map(async id => [id, await runtime.getSessionTaskReport?.(id)] as const)));
  };
  registerTaskRoutes(app, runtime, { broker: options.relay?.broker,
    filterViewable: (request, sessions) => filterViewable(request, sessions, s => s.id, sessions),
    authorize: requireSessionExecution, source: sessionSource,
    can: async (request, id, boundary, action) => !options.executionPolicy || (await options.executionPolicy.authorize(request, id, boundary, action)).allowed
  });
  // Keep both history slots available during list refreshes and leave one
  // thread in the default libuv pool for other work.
  const listResponse = { onSend: jsonResponseCompression(1) };
  const historyResponse = { onSend: jsonResponseCompression(2) };
  app.get('/api/sessions', listResponse, async (request, reply) => {
    const sessions = await runtime.listSessions();
    const visible = await filterViewable(request, sessions, session => session.id, sessions);
    const matters = options.matters;
    if (!matters || !visible.length) return sendRevalidatedJson(request, reply, visible);
    const mattersBySession = matters.listBySessions?.(visible.map(session => session.id));
    const membership = new Map<string, string>();
    const groups = new Map<string, { matter: import('@dutydeck/shared').Matter; links: import('@dutydeck/shared').MatterLink[]; sessions: typeof visible }>();
    for (const session of visible) {
      const listed = mattersBySession?.get(session.id);
      const matter = mattersBySession ? listed?.matter : matters.find('session', session.id);
      if (!matter) continue;
      membership.set(session.id, matter.id);
      let group = groups.get(matter.id);
      if (!group) { group = { matter, links: listed?.links ?? matters.links(matter.id), sessions: [] }; groups.set(matter.id, group); }
      group.sessions.push(session);
    }
    if (!groups.size) return sendRevalidatedJson(request, reply, visible);
    const ids = new Set(visible.map(session => session.id));
    const projections = new Map<string, { id: string; title: string; status: import('@dutydeck/shared').Matter['status']; superseded: Set<string> }>();
    const reports = await sessionTaskReports([...groups.values()].flatMap(group => group.sessions.map(session => session.id)));
    for (const [id, { matter, links, sessions }] of groups) {
      const reportedSessions = sessions.map(session => ({ ...session, taskReport: reports.get(session.id) }));
      const origin = links.find(link => link.kind === 'session' && link.relation === 'origin');
      const superseded = new Set<string>();
      for (const link of links.filter(link => link.kind === 'reply_target' && link.refId.startsWith('session:'))) {
        const sourceId = link.refId.slice(8);
        if (ids.has(sourceId) && !(await taskRows(runtime, sourceId) ?? []).some(task => ['reconcile_required', 'legacy_unresolved'].includes(task.status))) superseded.add(sourceId);
      }
      const current = reportedSessions.filter(session => !isSupersededMatterSession(session, superseded.has(session.id) ? [session.id] : [], undefined, session.taskReport));
      projections.set(id, { id, title: !origin || ids.has(origin.refId) ? matter.title : '事项', status: matterStatusForSessions(current.length ? current : reportedSessions), superseded });
    }
    const response = visible.map(session => {
      const id = membership.get(session.id);
      const matter = id ? projections.get(id) : undefined;
      return matter ? { ...session, matter: { id: matter.id, title: matter.title, status: matter.status, sessionIds: [session.id], supersededSessionIds: matter.superseded.has(session.id) ? [session.id] : [] } } : session;
    });
    return sendRevalidatedJson(request, reply, response);
  });
  app.get<{ Params: { id: string } }>('/api/matters/:id', async request => {
    const matter = options.matters?.get(request.params.id);
    if (!matter) throw new RuntimeError('MATTER_NOT_FOUND', '事项不存在。', 404);
    const links = options.matters!.links(matter.id);
    const sessions = [];
    for (const link of links.filter(link => link.kind === 'session')) {
      if (!await canViewSession(request, link.refId)) continue;
      const session = await runtime.getSession(link.refId);
      if (session) sessions.push(session);
    }
    if (!sessions.length) throw new RuntimeError('MATTER_NOT_FOUND', '事项不存在。', 404);
    const visibleIds = new Set(sessions.map(session => session.id));
    const schedules = new Map<string, import('@dutydeck/shared').PublicSessionSchedule>();
    for (const session of sessions) {
      if (!options.automation?.authorize) continue;
      const access = await options.automation.authorize(request, session.id, 'task.view_result');
      if (access !== true && !(typeof access === 'object' && access.allowed)) continue;
      const actorId = typeof access === 'object' && 'actorId' in access ? access.actorId : undefined;
      for (const schedule of (await options.automation.service.listBySession(session.id, actorId)).schedules) {
        if (visibleIds.has(schedule.sessionId)) schedules.set(schedule.id, schedule);
      }
    }
    const origin = links.find(link => link.kind === 'session' && link.relation === 'origin');
    const originVisible = !origin || visibleIds.has(origin.refId);
    const originUrl = originVisible && matter.originChatId && matter.originMessageId
      ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(matter.originChatId)}&messageId=${encodeURIComponent(matter.originMessageId)}` : undefined;
    const superseded = links.filter(link => link.kind === 'reply_target' && link.refId.startsWith('session:')).map(link => link.refId.slice(8));
    const reports = await sessionTaskReports([...visibleIds]);
    const current = [];
    for (const session of sessions) {
      const taskReport = reports.get(session.id);
      if (!isSupersededMatterSession(session, superseded, undefined, taskReport) || (await taskRows(runtime, session.id) ?? []).some(task => ['reconcile_required', 'legacy_unresolved'].includes(task.status))) current.push({ ...session, taskReport });
    }
    return { id: matter.id, title: originVisible ? matter.title : '事项', status: matterStatusForSessions(current.length ? current : sessions), sessions, schedules: [...schedules.values()], ...(originUrl ? { originUrl } : {}) };
  });
  app.get('/api/sessions/summaries', listResponse, async (request, reply) => {
    const respond = async (summaries: unknown[]) => {
      const ids = summaries.map(value => (value as { sessionId: string }).sessionId);
      const reports = await sessionTaskReports(ids);
      const contexts = await options.usage?.contexts?.().catch(() => undefined);
      summaries = summaries.map(value => {
        const id = (value as { sessionId: string }).sessionId;
        const report = reports.get(id);
        const context = contexts?.get(id);
        return report || context ? { ...(value as object), ...(report ? { taskReport: report } : {}), ...(context ? { context } : {}) } : value;
      });
      return sendRevalidatedJson(request, reply, summaries);
    };
    if (typeof runtime.listRunSummaries === 'function') {
      const summaries = publicRunSummaries(await runtime.listRunSummaries(), options.relay?.broker?.listPending());
      if (!options.executionPolicy) return respond(summaries);
      return respond(await filterViewable(request, summaries, summary => summary.sessionId));
    }
    const listed = await runtime.listSessions();
    const sessions = await filterViewable(request, listed, session => session.id);
    const summaries = await Promise.all(sessions.map(async session => {
      let first: any;
      let latest: any;
      let queuedCount = 0;
      for (const task of await taskRows(runtime, session.id)) {
        if (typeof task.prompt !== 'string' || !task.prompt.trim() || task.status === 'cancelled') continue;
        if (!first || task.createdAt.localeCompare(first.createdAt) < 0) first = task;
        const taskUpdatedAt = task.updatedAt || task.createdAt;
        if (!latest || taskUpdatedAt.localeCompare(latest.updatedAt || latest.createdAt) > 0) latest = task;
        if (task.status === 'queued') queuedCount++;
      }
      if (!first) return undefined;
      return { sessionId: session.id, taskId: first.id, prompt: first.prompt.trim(), status: first.status, queuedCount, updatedAt: latest.updatedAt || latest.createdAt };
    }));
    return respond(summaries.filter(Boolean));
  });
  app.post<{ Body: { agentId: string; cwd?: string; model?: string; codexProfile?: string; reasoningEffort?: string; permissionMode?: PermissionMode; workspaceMode?: 'shared' | 'worktree'; fallbackToShared?: boolean } }>('/api/sessions', async request => {
    if (request.body.permissionMode !== undefined && !permissionModes.includes(request.body.permissionMode)) throw new RuntimeError('INVALID_PERMISSION_MODE', `Unknown permission mode: ${String(request.body.permissionMode)}`, 400);
    return runtime.start(request.body);
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const session = await runtime.getSession(request.params.id);
    if (!session) return reply.code(404).send({ error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } });
    const sourceContext = await sessionSource(session);
    const roleBoundary = await options.roleBoundaries?.service.summary(session).catch(() => undefined);
    return sourceContext || roleBoundary ? { ...session, ...(sourceContext ? { sourceContext } : {}), ...(roleBoundary ? { roleBoundary } : {}) } : session;
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/capabilities', async request => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const driver = runtime.getDriver(request.params.id);
    const availability = (supported: boolean) => !driver ? 'unverified' : supported ? 'available' : 'unavailable';
    return {
      observedAt: new Date().toISOString(), protocol: session.protocol,
      steering: availability(runtime.supportsSteering(request.params.id)),
      structuredApproval: availability(typeof driver?.resolvePermission === 'function'),
      terminal: availability(typeof driver?.createTerminalStream === 'function'),
      turnRecovery: driver && !driver.recover ? 'unavailable' : 'unverified',
      verification: process.platform === 'linux' ? 'available' : 'unavailable',
      localFileDelivery: process.platform === 'linux' ? 'available' : 'unavailable'
    };
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/workspace', async request => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    return await runtime.getWorkspace(request.params.id) ?? null;
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/workspace/cleanup', async request => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    return runtime.getWorkspaceCleanupPreview(request.params.id);
  });
  app.post<{ Params: { id: string }; Body: { fingerprint?: string } }>('/api/sessions/:id/workspace/cleanup', async request => {
    await requireSessionExecution(request, request.params.id, 'high_risk', 'high_risk.execute');
    const fingerprint = request.body?.fingerprint;
    if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
      throw new RuntimeError('INVALID_FINGERPRINT', '清理请求必须提供有效的工作区指纹', 400);
    }
    return runtime.cleanWorkspace(request.params.id, fingerprint.trim());
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/verifications', async request => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    return runtime.getVerifications(request.params.id);
  });
  app.post<{ Params: { id: string }; Body: { command: string; timeoutSeconds?: number } }>('/api/sessions/:id/verifications', async request => {
    const decision = await requireSessionExecution(request, request.params.id, 'session', 'terminal.write');
    return runtime.runVerification(request.params.id, request.body, decision?.source === 'owner' ? installationOwnerTaskActor : undefined);
  });
  app.post<{ Params: { id: string }; Body: { prompt: string; mode?: 'queue' | 'interrupt' | 'steer'; skillRequests?: string[]; client?: string; strictSteer?: boolean; idempotencyKey?: string } }>('/api/sessions/:id/send', async (request, reply) => {
    const client = taskClient(request.body);
    const prompt = request.body?.prompt?.trim();
    const requested = request.body?.mode ?? 'queue';
    const idempotencyKey = request.body?.idempotencyKey;
    if (!prompt) throw new RuntimeError('INVALID_PROMPT', 'Prompt must not be empty', 400);
    if (requested !== 'queue' && requested !== 'interrupt' && requested !== 'steer') throw new RuntimeError('INVALID_SEND_MODE', `Unknown send mode: ${String(requested)}`, 400);
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 128)) throw new RuntimeError('INVALID_IDEMPOTENCY_KEY', 'Idempotency key must be a non-empty string of at most 128 characters', 400);
    if (requested === 'steer' && idempotencyKey !== undefined) throw new RuntimeError('STEER_IDEMPOTENCY_UNSUPPORTED', 'Steering does not support idempotency keys; check existing tasks before retrying', 400);
    // 插话先按排队接收（完整的任务链路），再尝试送进正在执行的那一轮；送不进去就照常排队。
    const mode = requested === 'steer' ? 'queue' : requested;
    const skillRequests = request.body.skillRequests;
    if (skillRequests !== undefined && (!Array.isArray(skillRequests) || skillRequests.length > 16 || skillRequests.some(path => typeof path !== 'string' || !path.trim() || path.length > 4096))) throw new RuntimeError('INVALID_SKILL_REQUESTS', '请选择目录中的 Skill，最多 16 项', 400);
    const decision = await requireSessionExecution(request, request.params.id, 'session', 'turn.append');
    if (requested === 'steer' && request.body.strictSteer) {
      const id = request.params.id;
      if (!runtime.getDriver(id)?.steer || !(await (runtime.getQueueTaskStates?.(id) ?? runtime.getTasks(id))).some(task => task.status === 'running')) {
        throw new RuntimeError('invalid_argument', 'Steering requires a running turn that supports it', 400);
      }
    }
    await auditTaskClient(runtime, request.params.id, 'send', client);
    // 插件斜杠命令在这里换成模板展开后的 prompt；时间线仍显示用户输入的原文。
    const pluginPrompt = options.plugins && prompt.startsWith('/')
      ? options.plugins.commands.expand(prompt, { cwd: (await runtime.getSession(request.params.id))?.cwd }) : undefined;
    const agentPrompt = pluginPrompt ?? prompt;
    const actor = decision?.source === 'owner' ? installationOwnerTaskActor : undefined;
    const task = await runtime.dispatch(request.params.id, prompt, mode, agentPrompt, undefined, actor, idempotencyKey, skillRequests);
    if (requested !== 'steer') return reply.code(202).send({ accepted: true, task });
    // 这一条已经开跑（没有排队）也算按正常新一轮处理。
    let steering: { task: unknown; outcome: string; error?: string } = { task, outcome: 'promptRequired' };
    if (task.status === 'queued') {
      try { steering = await runtime.injectQueued(request.params.id, task.id, decision?.source === 'owner' ? installationOwnerTaskActor : undefined); }
      catch (error) {
        // 持久投递意图可能已写入；异常后不能再用派发时的 queued 快照。
        const currentTask = runtime.getTask ? await runtime.getTask(request.params.id, task.id)
          : (await runtime.getTasks(request.params.id)).find(item => item.id === task.id);
        if (!currentTask) throw error;
        steering = error instanceof RuntimeError && error.code === 'QUEUED_TASK_NOT_FOUND'
          ? { task: currentTask, outcome: 'moved' }
          : { task: currentTask, outcome: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    }
    if (request.body.strictSteer && ['unknown', 'failed'].includes(steering.outcome)) throw new RuntimeError('unknown_outcome', 'Steering delivery is not confirmed; read the task before retrying', 409);
    if (request.body.strictSteer && steering.outcome === 'unsupported') {
      // No native steering was issued. Withdraw the queued fallback before rejecting.
      try { await runtime.cancelQueued(request.params.id, task.id, decision?.source === 'owner' ? installationOwnerTaskActor : undefined); }
      catch { throw new RuntimeError('unknown_outcome', 'Steering was unsupported and the queued fallback could not be withdrawn; read the task before retrying', 409); }
      throw new RuntimeError('invalid_argument', 'This session does not support steering', 400);
    }
    return reply.code(202).send({ accepted: true, task: steering.task, steering: { outcome: steering.outcome, ...(steering.error ? { error: steering.error } : {}) } });
  });
  /** 切换前对照 Agent 公布的可选值（与飞书 /model、/effort 同一份探测和缓存）；10 秒内读不到列表或 Agent 不公布时交给 runtime 判定。 */
  const rejectUnofferedSessionConfig = async (sessionId: string, field: 'model' | 'reasoningEffort', value: string) => {
    const session = await runtime.getSession(sessionId);
    const agent = session && (await runtime.listAgents()).find(item => item.id === session.agentId);
    if (!session || !agent || !['acp', 'auto'].includes(agent.protocol)) return;
    const probeModel = session.model ?? agent.model;
    const found = await discoverSessionAgentModels({ ...(await options.sessionAgentConfig?.(agent, session) ?? agent), ...(probeModel ? { model: probeModel } : {}), cwd: session.cwd }, probeModel).catch(() => undefined);
    const offered = (field === 'model' ? found?.models : found?.reasoningEfforts)?.map(item => item.id) ?? [];
    if (offered.length && !offered.includes(value)) throw new RuntimeError('INVALID_SESSION_CONFIG', field === 'model'
      ? `Agent 未提供模型 ${value}，配置没有改动。请从可选模型里选择。`
      : `当前模型未提供思考强度 ${value}，配置没有改动。请从可选档位里选择。`, 422);
  };
  app.patch<{ Params: { id: string }; Body: { model?: string; reasoningEffort?: string } }>('/api/sessions/:id/config', async request => {
    const model = request.body?.model?.trim();
    if (model) {
      await requireSessionExecution(request, request.params.id, 'session', 'run.change_model');
      await rejectUnofferedSessionConfig(request.params.id, 'model', model);
      return runtime.setModel(request.params.id, model);
    }
    const reasoningEffort = request.body?.reasoningEffort?.trim();
    if (reasoningEffort) {
      await requireSessionExecution(request, request.params.id, 'session', 'run.change_model');
      await rejectUnofferedSessionConfig(request.params.id, 'reasoningEffort', reasoningEffort);
      return runtime.setReasoningEffort(request.params.id, reasoningEffort);
    }
    throw new RuntimeError('INVALID_SESSION_CONFIG', 'Model or reasoning effort is required', 400);
  });
  app.delete<{ Params: { id: string; taskId: string } }>('/api/sessions/:id/queue/:taskId', async request => {
    const decision = await requireSessionExecution(request, request.params.id, 'session', 'queue.cancel');
    const operationId = z.string().min(1).max(100).regex(/^[A-Za-z0-9_:-]+$/).optional().parse(request.headers['x-dutydeck-operation-id']);
    const actorId = decision?.source === 'owner' ? installationOwnerTaskActor : undefined;
    const { id, taskId } = request.params;
    if (operationId === undefined) return runtime.cancelQueued(id, taskId, actorId);
    return runtime.cancelQueued(id, taskId, actorId, undefined, `queue_cancel:${operationId}`);
  });
  app.post<{ Params: { id: string; taskId: string } }>('/api/sessions/:id/queue/:taskId/steer', async request => {
    const decision = await requireSessionExecution(request, request.params.id, 'session', 'queue.promote');
    return runtime.steerQueued(request.params.id, request.params.taskId, decision?.source === 'owner' ? installationOwnerTaskActor : undefined);
  });
  app.post<{ Params: { id: string; taskId: string } }>('/api/sessions/:id/queue/:taskId/inject', async request => {
    const decision = await requireSessionExecution(request, request.params.id, 'session', 'queue.promote');
    return runtime.injectQueued(request.params.id, request.params.taskId, decision?.source === 'owner' ? installationOwnerTaskActor : undefined);
  });
  const sessionActionPolicy: Record<'interrupt' | 'pause' | 'resume' | 'stop' | 'restart', PolicyAction> = {
    interrupt: 'run.interrupt', pause: 'run.pause', resume: 'run.resume', stop: 'run.interrupt', restart: 'run.restart'
  };
  for (const action of ['interrupt', 'pause', 'resume', 'stop', 'restart'] as const) {
    app.post<{ Params: { id: string } }>(`/api/sessions/:id/${action}`, async request => {
      const client = taskClient(request.body);
      const decision = await requireSessionExecution(request, request.params.id, 'session', sessionActionPolicy[action]);
      await auditTaskClient(runtime, request.params.id, action, client);
      // 账本里的管理操作要有具名操作者；本机所有者以安装者身份记录，其余请求维持原样。
      const owner = decision?.source === 'owner';
      // 带上任务编号时只停这一轮：它刚好结束、下一轮已经开始时，不会误停下一轮。
      const taskId = z.string().min(1).max(200).optional().parse((request.body as { taskId?: unknown } | undefined)?.taskId);
      const result = action === 'interrupt' ? await runtime.interrupt(request.params.id, taskId, owner ? installationOwnerTaskActor : undefined)
        : action === 'pause' ? await runtime.pause(request.params.id, owner ? installationOwnerTaskActor : undefined)
        : action === 'resume' ? await runtime.resume(request.params.id)
        : await runtime[action](request.params.id, owner ? installationOwnerActor : undefined);
      return result ?? { ok: true };
    });
  }
  app.post<{ Params: { id: string }; Body: { client?: string } }>('/api/sessions/:id/archive', async request => {
    const client = taskClient(request.body);
    const decision = await requireSessionExecution(request, request.params.id, 'session', 'run.interrupt');
    await auditTaskClient(runtime, request.params.id, 'archive', client);
    return runtime.archive(request.params.id, decision?.source === 'owner' ? installationOwnerActor : undefined);
  });
  app.post<{ Params: { id: string; permissionId: string }; Body: { approved: boolean; reason?: string; client?: string } }>('/api/sessions/:id/permissions/:permissionId', async request => {
    await requireSessionExecution(request, request.params.id, 'high_risk', 'high_risk.execute');
    const { approved, reason: rawReason } = request.body;
    if (rawReason !== undefined && typeof rawReason !== 'string') throw new RuntimeError('INVALID_PERMISSION_REASON', 'reason must be a string', 400);
    const reason = rawReason === undefined ? undefined : cleanPermissionRejectReason(rawReason);
    if (reason && approved) throw new RuntimeError('INVALID_PERMISSION_REASON', 'reason is only allowed when the request is rejected', 400);
    const violation = reason ? freeTextInputViolation(reason, permissionRejectReasonMaxLength) : undefined;
    if (violation) throw new RuntimeError('INVALID_PERMISSION_REASON', violation === 'bytes' ? `reason must not exceed ${freeTextInputMaxBytes} bytes` : `reason must not exceed ${permissionRejectReasonMaxLength} characters`, 400);
    return runtime.resolvePermission(request.params.id, request.params.permissionId, approved, reason, { handledBy: taskClient(request.body) ?? 'Web' });
  });
  const parseEventCursor = (value: string | undefined, name: string) => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new RuntimeError('INVALID_EVENT_CURSOR', `${name} must be a non-negative integer`, 400);
    return parsed;
  };
  const parseEventLimit = (value: string | undefined) => {
    const parsed = parseEventCursor(value, 'limit');
    if (parsed !== undefined && (parsed < 1 || parsed > 1_000)) throw new RuntimeError('INVALID_EVENT_LIMIT', 'limit must be an integer between 1 and 1000', 400);
    return parsed;
  };
  app.get<{ Params: { id: string }; Querystring: { tail?: string } }>('/api/sessions/:id/history', historyResponse, async request => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const tail = parseEventCursor(request.query.tail, 'tail');
    if (tail !== undefined && (tail < 1 || tail > 1_000)) throw new RuntimeError('INVALID_HISTORY_TAIL', 'tail must be an integer between 1 and 1000', 400);
    return tail === undefined ? runtime.getHistoryOutline(request.params.id) : runtime.getHistoryOutline(request.params.id, { tail });
  });
  app.get<{ Params: { id: string }; Querystring: { from?: string; through?: string } }>('/api/sessions/:id/history/turns', historyResponse, async request => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const from = parseEventCursor(request.query.from, 'from'), through = parseEventCursor(request.query.through, 'through');
    if (from === undefined || through === undefined || from > through) throw new RuntimeError('INVALID_HISTORY_RANGE', 'from and through must be sequences with from <= through', 400);
    return { turns: await runtime.getHistoryTurns(request.params.id, from, through) };
  });
  app.get<{ Params: { id: string }; Querystring: { after?: string; before?: string; limit?: string; direction?: string } }>('/api/sessions/:id/events', historyResponse, async request => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const { after, before, limit, direction } = request.query;
    if (direction !== undefined && direction !== 'forward' && direction !== 'backward') throw new RuntimeError('INVALID_EVENT_DIRECTION', `Unknown event direction: ${direction}`, 400);
    return runtime.getEventWindow(request.params.id, {
      afterSequence: parseEventCursor(after, 'after'),
      beforeSequence: parseEventCursor(before, 'before'),
      limit: parseEventLimit(limit),
      direction: (direction ?? (after !== undefined ? 'forward' : 'backward')) as 'forward' | 'backward'
    });
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/task-authorizations', async request => {
    const sessionId = request.params.id;
    await requireSessionExecution(request, sessionId, 'session', 'task.view_result');
    const records = await Promise.all((await taskRows(runtime, sessionId)).map(task => readTaskAuthorization(options.lark?.config, task.id, sessionId)));
    return records.filter(record => record !== undefined);
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/tasks', listResponse, async (request, reply) => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const tasks = await runtime.getTasks(request.params.id);
    const respond = (rows: typeof tasks) => Object.prototype.hasOwnProperty.call(request.query, SHARE_TOKEN_QUERY_KEY)
      ? rows : sendRevalidatedJson(request, reply, rows);
    const store = options.lark?.config;
    if (!store?.listByJsonField) return respond(tasks);
    const candidates = tasks.filter(task => task.status === 'cancelled').map(task => task.id);
    if (!candidates.length) return respond(tasks);
    const session = await runtime.getSession(request.params.id);
    const appId = session && botAppIdOfSession(session);
    if (!appId) return respond(tasks);
    const states = await readDeferredQuestionStatuses(store, appId, request.params.id, candidates);
    return respond(tasks.map(task => {
      const deferredQuestionStatus = states.get(task.id);
      return deferredQuestionStatus ? { ...task, deferredQuestionStatus } : task;
    }));
  });
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/sessions/:id/stream', async (request, reply) => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const fromHeader = request.headers['last-event-id'];
    const queryAfter = parseEventCursor(request.query.after, 'after') ?? 0;
    const rawHeaderAfter = (Array.isArray(fromHeader) ? fromHeader[0] : fromHeader);
    const headerAfter = parseEventCursor(rawHeaderAfter, 'Last-Event-ID') ?? 0;
    const after = Math.max(queryAfter, headerAfter);
    reply.hijack();
    streams.add(reply.raw);
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let sharePoll: ReturnType<typeof setInterval> | undefined;
    let shareDeadline: ReturnType<typeof setTimeout> | undefined;
    let shareCheck: Promise<boolean> | undefined;
    let cancelShareCheck: (() => void) | undefined;
    const shared = Boolean(options.auth) && Object.prototype.hasOwnProperty.call(request.query, SHARE_TOKEN_QUERY_KEY);
    const shareToken = (request.query as Record<string, unknown>)[SHARE_TOKEN_QUERY_KEY];
    // The access credential was checked once at connect; a token rotation or
    // password reset must also end streams that are already open.
    const accessAuth = !shared && options.auth && accessMode(options.auth) === 'token' ? options.auth : undefined;
    let accessPoll: ReturnType<typeof setInterval> | undefined;
    let accessChecking = false;
    const sharedSessionId = request.params.id;
    let delivered = after;
    let replaying = true;
    let unsubscribe = () => {};
    let livePump: Promise<void> | undefined;
    const pendingLive: AgentEvent[] = [];
    const drainClosers = new Set<() => void>();
    const maxPendingLive = 1_000;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      replaying = false;
      pendingLive.length = 0;
      if (heartbeat) clearInterval(heartbeat);
      if (sharePoll) clearInterval(sharePoll);
      if (accessPoll) clearInterval(accessPoll);
      if (shareDeadline) clearTimeout(shareDeadline);
      cancelShareCheck?.();
      cancelShareCheck = undefined;
      unsubscribe();
      for (const close of drainClosers) close();
      drainClosers.clear();
      streams.delete(reply.raw);
    };
    const waitForDrain = () => new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (drained: boolean) => {
        if (settled) return;
        settled = true;
        reply.raw.off('drain', onDrain);
        drainClosers.delete(onClose);
        resolve(drained);
      };
      const onDrain = () => finish(true);
      const onClose = () => finish(false);
      drainClosers.add(onClose);
      reply.raw.once('drain', onDrain);
      if (closed || reply.raw.destroyed) onClose();
    });
    const disconnect = () => {
      cleanup();
      reply.raw.destroy();
    };
    // Read the current persisted secret, including rotations made by another
    // process. One in-flight check and a deadline also bound a stalled getter.
    const checkShare = (): Promise<boolean> => {
      if (closed) return Promise.resolve(false);
      if (shareCheck) return shareCheck;
      shareDeadline = setTimeout(disconnect, 1_000);
      shareCheck = (async () => {
        try {
          const valid = await Promise.race([
            isValidSessionShareCredential(shareToken, sharedSessionId, options.auth!.getShareSecret),
            new Promise<boolean>(resolve => { cancelShareCheck = () => resolve(false); })
          ]);
          if (closed) return false;
          if (!valid) disconnect();
          return valid && !closed;
        } catch {
          disconnect();
          return false;
        } finally {
          if (shareDeadline) clearTimeout(shareDeadline);
          shareDeadline = undefined;
          shareCheck = undefined;
          cancelShareCheck = undefined;
        }
      })();
      return shareCheck;
    };
    const writeChunk = async (chunk: string) => {
      if (shared && !await checkShare()) return false;
      if (closed || reply.raw.destroyed) return false;
      const drained = reply.raw.write(chunk) || await waitForDrain();
      return drained && !closed && !reply.raw.destroyed;
    };
    const frameEvent = (event: AgentEvent) => `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    const writeReplay = async (events: AgentEvent[]) => {
      let chunk = '';
      let sequence = delivered;
      for (let index = 0; index < events.length; index++) {
        const event = events[index]!;
        chunk += frameEvent(event);
        sequence = Math.max(sequence, event.sequence);
        // Write the first frame immediately, then combine history already in
        // memory in bounded chunks. Keep frames separate while rechecking access.
        if (!shared && !accessChecking && index > 0 && chunk.length < SESSION_STREAM_CHUNK_CHARS && index + 1 < events.length) continue;
        if (!await writeChunk(chunk)) return false;
        delivered = sequence;
        chunk = '';
      }
      return true;
    };
    const pumpLive = () => {
      if (livePump || closed || replaying) return;
      livePump = (async () => {
        while (!closed && pendingLive.length > 0) {
          let chunk = '';
          let sequence = delivered;
          do {
            const event = pendingLive.shift()!;
            if (event.sequence <= sequence) continue;
            chunk += frameEvent(event);
            sequence = event.sequence;
          } while (!shared && !accessChecking && chunk.length < SESSION_STREAM_CHUNK_CHARS && pendingLive.length > 0);
          // A newly available frame still writes immediately. Only events
          // that were already queued share a write and its backpressure.
          if (!chunk) continue;
          if (!await writeChunk(chunk)) return;
          delivered = sequence;
        }
      })().catch(disconnect).finally(() => {
        livePump = undefined;
        if (!closed && pendingLive.length > 0) pumpLive();
      });
    };
    const enqueueLive = (event: AgentEvent) => {
      if (closed || event.sequence <= delivered) return;
      if (pendingLive.length >= maxPendingLive) return disconnect();
      pendingLive.push(event);
      pumpLive();
    };
    // Subscribe before replaying persisted events. Otherwise an event emitted
    // between getEvents() and subscribe() is neither in the replay nor live
    // stream and the client can keep stale task state forever. Sequence-based
    // filtering makes the overlap idempotent.
    unsubscribe = runtime.subscribe(request.params.id, enqueueLive);
    // Install cleanup before the replay await. A client can disconnect while
    // storage is still reading, and Node will not replay an already-fired close.
    request.raw.once('close', cleanup);
    if (shared) sharePoll = setInterval(() => { if (!closed && !shareCheck) void checkShare(); }, 1_000);
    if (accessAuth) accessPoll = setInterval(() => {
      if (closed) return;
      // A check still unresolved a whole period later cannot prove access.
      if (accessChecking) return disconnect();
      accessChecking = true;
      void isValidPresentedAccessCredential(request.headers, accessAuth.getToken, accessAuth.getPasswordHash)
        .then(valid => { if (!valid) disconnect(); }, disconnect)
        .finally(() => { accessChecking = false; });
    }, SESSION_STREAM_ACCESS_RECHECK_MS);
    try {
      if (!await writeChunk(': connected\n\n')) return;
      // A fresh stream only needs the latest visible window; reconnects page
      // forward in bounded batches so storage and heap never materialize an
      // unbounded session history at once. Waiting for drain also bounds the
      // socket buffer when a reconnecting client reads slowly.
      if (after === 0) {
        const replay = await runtime.getEventWindow(request.params.id, { direction: 'backward', limit: 200 });
        if (closed || !await writeReplay(replay)) return;
      } else {
        while (!closed) {
          const cursor = delivered;
          const replay = await runtime.getEventWindow(request.params.id, { afterSequence: cursor, direction: 'forward', limit: 1_000 });
          if (closed || !await writeReplay(replay)) return;
          if (replay.length < 1_000) break;
          if (delivered <= cursor) break;
        }
      }
      replaying = false;
      pendingLive.sort((left, right) => left.sequence - right.sequence);
      pumpLive();
    } catch (error) {
      const disconnected = closed;
      cleanup();
      if (disconnected) return;
      reply.raw.end();
      throw error;
    }
    if (!closed) heartbeat = setInterval(() => { if (!closed && !reply.raw.writableNeedDrain) void writeChunk(`event: heartbeat\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`).catch(disconnect); }, 15_000);
  });

  if (options.webRoot) {
    const webRoot = resolve(options.webRoot);
    const indexFile = resolve(webRoot, 'index.html');
    app.setNotFoundHandler(async (request, reply) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
      const pathname = new URL(request.url, 'http://dutydeck.local').pathname;
      if (pathname.startsWith('/api/') || pathname === '/api') return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'API route not found' } });

      let requestedFile: string;
      try { requestedFile = resolve(webRoot, decodeURIComponent(pathname).replace(/^\/+/, '')); }
      catch { return reply.code(400).send({ error: { code: 'INVALID_PATH', message: 'Invalid URL path' } }); }
      if (requestedFile !== webRoot && !requestedFile.startsWith(`${webRoot}${sep}`)) return reply.code(404).send();

      const head = request.method === 'HEAD';
      // 本服务不实现 Range（总是回完整 200），带 Range 的请求仍回原文件，免得字节区间落在压缩数据上。
      // 只有 vite-precompress 处理过的类型才可能有副本；没有扩展名的路径会回退到 index.html。
      const mayHaveCopies = !extname(pathname) || PRECOMPRESSED_FILE.test(requestedFile);
      const encodings = request.headers.range === undefined && mayHaveCopies ? acceptedPrecompressedEncodings(request.headers['accept-encoding']) : [];
      // 可能改发压缩副本时，先只确认原文件可读，正文再从副本读，避免读两份。
      const probeOnly = head || encodings.length > 0;
      let file = requestedFile;
      let body: Buffer | undefined;
      let size: number | undefined;
      const locate = async (path: string) => { if (probeOnly) size = await webFileSize(path); else body = await readFile(path); };
      try { await locate(file); }
      catch {
        if (extname(pathname)) return reply.code(404).send();
        file = indexFile;
        try { await locate(file); }
        catch { return reply.code(404).send({ error: { code: 'WEB_UI_NOT_FOUND', message: 'Web UI is not installed' } }); }
      }
      let contentEncoding: string | undefined;
      for (const encoding of encodings) {
        try {
          if (head) size = await webFileSize(`${file}${encoding.suffix}`);
          else body = await readFile(`${file}${encoding.suffix}`);
          contentEncoding = encoding.name;
          break;
        } catch { /* 没有这个预压缩副本，试下一个或回退原文件 */ }
      }
      if (!head && body === undefined) body = await readFile(file);
      const type = contentTypes[extname(file).toLowerCase()] ?? 'application/octet-stream';
      if (pathname.startsWith('/assets/')) reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      if (type.startsWith('text/html')) reply.header('Content-Security-Policy', webContentSecurityPolicy);
      reply.header('Vary', 'Accept-Encoding');
      if (contentEncoding) reply.header('Content-Encoding', contentEncoding);
      if (head) reply.header('Content-Length', size);
      return reply.type(type).send(head ? undefined : body);
    });
  }
  return app;
}
