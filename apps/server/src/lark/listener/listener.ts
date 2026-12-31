import type { LarkRuntime } from './runtime.js';
import type { ReplyPolish } from '../delivery/reply-polish.js';
import { withTimeout } from '@dutydeck/shared';
import { Agent } from 'node:https';
import type { Socket } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import { normalizeCardCallback } from '../inbox/card-action-forwarding.js';
import { runLarkEventPipeline } from '../inbox/event-pipeline.js';
import type { LarkAgentCommandHandler, LarkAgentCommands } from '../agent-tools/command.js';
import { createWorkbenchFetch } from '../../platform/workbench-fetch.js';
import type { LarkGroupParticipation } from '../participation/group-participation.js';
import type { LarkScenarioAdoption } from '../scenarios/direct.js';
import type { SessionAutomationService } from '../../automation/session-automation.js';
import type { RelayAskBroker } from '@dutydeck/relay';
import type * as Lark from '@larksuiteoapi/node-sdk';
import type { ChannelMappingRepository, ConfigRepository, PolicyAction, PolicyDecision } from '@dutydeck/shared';
import type { LarkGroupManager } from '../groups/management.js';
import { isBotSenderType } from '../../bots/card-mentions.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import { createLarkCardService, LarkServiceError, type LarkCardService } from '../api/client.js';
import { larkConfigurationStatus } from '../api/env-config.js';
import { setLarkGateLog } from '../api/gate.js';
import { createLarkChatModeResolver, getChatMode } from '../inbox/chat-mode.js';
import { larkCommandCapabilities } from '../commands/commands.js';
import type { LarkMessageCoordinator } from '../coordinator/coordinator.js';
import type { LarkMemoryStore } from '../../memory/store.js';
import type { LarkMemoryPipeline } from '../../memory/pipeline.js';
import { createLarkWelcomeService, type LarkWelcomeService } from './welcome.js';
import { describeWebBaseUrlReachability, larkConfigBlockingError, larkExecutionConfirmed, readLarkConfigs } from '../../bots/config.js';
import { buildEditedMessageEvent } from '../inbox/edited-message.js';
import { LarkCardCallbackDeduper, larkCardCallbackKeys } from '../inbox/card-callback-dedup.js';
import { isTaskAssigneesUpdateEvent } from '../inbox/task-agent.js';
import type { LoginLinkStore } from '../../auth/auth.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { larkListenerStatusKey, type LarkListenerStatus } from '../../bots/listener-status.js';
export type { LarkRuntime } from './runtime.js';

// 飞书长连接监听：只负责 WebSocket 事件接入、事件组装与协调器装配。
// 消息协调见 coordinator.ts，卡片渲染见 lark/cards/renderer.ts，会话路由见 lark/session/resolver.ts，
// 卡片终态对账见 reconciler.ts。本文件同时 re-export 卡片渲染的公开符号，
// 保持既有 import 路径（'./listener.js'）不变。

// The SDK is a multi-megabyte bundle only the listener needs; load it on first connect instead of at
// process start. Only a successfully loaded module is kept, so a failed import is retried next connect.
let larkSdk: typeof Lark | undefined;
async function loadLarkSdk(): Promise<typeof Lark> {
  larkSdk = await import('@larksuiteoapi/node-sdk');
  return larkSdk;
}

export type ListenerLog = {
  debug?(details: unknown, message?: string): void;
  info(details: unknown, message?: string): void;
  warn(details: unknown, message?: string): void;
  error(details: unknown, message?: string): void;
};

const defaultReconnectStallMs = 600_000;
const minReconnectStallMs = 60_000;
/** 计时器按 stallMs + 1 设置；超过 2^31-1 毫秒时 Node 会改成 1 毫秒触发，变成不停重建。 */
const maxReconnectStallMs = 2_147_483_646;
/** 拉取长连接配置的总时限，比 SDK 自带的 15 秒请求超时长，健康时不会先到。 */
const wsConfigRequestTimeoutMs = 30_000;
/** destroy() 之后的 close 确认上限；超时只能保留 setup 租约，不能当作已关闭。 */
const forceCloseConfirmationTimeoutMs = 5_000;

/** SDK 自己重连卡住多久后重建长连接：未设置时 10 分钟，`0` 关闭，小于 1 分钟按 1 分钟，超过计时器上限（约 24.8 天）按上限。 */
function readReconnectStallMs(env: NodeJS.ProcessEnv, log: ListenerLog) {
  const raw = env.DUTYDECK_LARK_RECONNECT_STALL_MS?.trim();
  if (!raw) return defaultReconnectStallMs;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    log.warn({ value: raw, stallMs: defaultReconnectStallMs }, 'DUTYDECK_LARK_RECONNECT_STALL_MS 不是非负整数毫秒，按默认值处理');
    return defaultReconnectStallMs;
  }
  return value === 0 ? 0 : Math.min(Math.max(value, minReconnectStallMs), maxReconnectStallMs);
}

// WSClient 只在拉取长连接配置时调用 request。不要对 defaultHttpInstance 加拦截器或改 defaults：
// 它是进程内所有机器人和 lark.Client 共用的单例。它的响应拦截器返回 resp.data，SDK 按这个形状解构结果。
// 其他成员（post、get、defaults……）原样转给 defaultHttpInstance，但不带撤销和总时限；SDK 升级时要确认拉配置仍走 request。
// 只在用到时读取 defaultHttpInstance：不少测试的 SDK mock 没有这个导出。
function abortableWsHttp(lark: typeof Lark, clientSignal: AbortSignal) {
  const request = async (config: Parameters<typeof Lark.defaultHttpInstance.request>[0]) => {
    const controller = new AbortController();
    const abort = () => controller.abort(clientSignal.reason);
    if (clientSignal.aborted) abort(); else clientSignal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('Lark WebSocket config request timed out')), wsConfigRequestTimeoutMs);
    timer.unref?.();
    try {
      const response = await lark.defaultHttpInstance.request({ ...config, signal: controller.signal });
      // An HTTP implementation may settle successfully after ignoring an abort. Never
      // let that late response advance the SDK into WebSocket construction after stop.
      clientSignal.throwIfAborted();
      return response;
    }
    finally { clearTimeout(timer); clientSignal.removeEventListener('abort', abort); }
  };
  return new Proxy({ request }, {
    get(target, property) {
      if (property === 'request') return target.request;
      const shared = lark.defaultHttpInstance;
      const value: unknown = Reflect.get(shared, property);
      return typeof value === 'function' ? value.bind(shared) : value;
    }
  }) as unknown as Lark.HttpInstance;
}

/**
 * Setup-only escape hatch for an SDK limitation: WSClient.close() cannot see a
 * WebSocket before its 'open' event saves it. The public WSClient `agent` option
 * lets us retain the TLS sockets from construction instead of reading SDK internals.
 * Closing the agent also rejects any later connection attempt after an aborted config request.
 */
function createForceCloseTransport() {
  // @types/node omits this long-standing public Agent method; https.Agent uses
  // tls.connect, whose options and TLSSocket return value are described here.
  const agent = new Agent() as Agent & {
    createConnection(options: ConnectionOptions, callback?: (error: Error | null, socket: Socket) => void): Socket;
  };
  const createConnection = agent.createConnection.bind(agent);
  const sockets = new Set<Socket>();
  let closed = false;
  let closing: Promise<void> | undefined;
  agent.createConnection = (options, callback) => {
    if (closed) throw new Error('Lark WebSocket transport is closed');
    // https.Agent is documented to return a TLSSocket (a net.Socket subclass).
    const socket = createConnection(options, callback) as Socket;
    sockets.add(socket);
    socket.once('close', () => { sockets.delete(socket); });
    return socket;
  };
  const close = () => {
    if (closing) return closing;
    closed = true;
    // destroy() is synchronous termination; the close events confirm that every
    // captured transport is gone. Until then the caller must retain its lease.
    const allClosed = Promise.all([...sockets].map(socket => new Promise<void>(resolve => {
      socket.once('close', resolve);
      socket.destroy();
    }))).then(() => undefined);
    closing = withTimeout(allClosed, forceCloseConfirmationTimeoutMs,
      () => new Error('Lark WebSocket transport close was not confirmed within 5000ms'));
    return closing;
  };
  return { agent, close };
}

export interface LarkMessageEvent {
  agentAction?: string;
  messageId: string;
  /** 内部合成入站的真实飞书回复锚点；messageId 仍用于入站去重。随 inbox 持久化。 */
  replyMessageId?: string;
  chatId: string;
  chatType: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  createTime?: string;
  messageType: string;
  content: string;
  senderOpenId?: string;
  senderType?: string;
  /** 发送人所在租户，和事件信封上本机器人所在的租户；不同就是外部人员。 */
  senderTenantKey?: string;
  tenantKey?: string;
  mentions: Array<{ key: string; name: string; openId?: string; mentionedType?: string }>;
  /**
   * direct 场景包命中后由群参与合成的请求：带已渲染的指令。这类事件以绑定确认人的身份、在来源消息的话题里发起，
   * 随入站记录持久化，重启恢复时照样按场景请求处理。只有内部 dispatcher 能设置，原始接收和编辑重开时都剥掉。
   */
  scenario?: LarkScenarioAdoption;
  /** Host-owned evidence, stripped at external capture; never part of the task input. */
  authorization?: import('@dutydeck/shared').TaskAuthorizationSource;
  /** 升级前的入站记录里的同类字段（放在原文前的指令），只读不写，见 scenario-legacy.ts。 */
  triage?: string;
  /** Agent 代发命令（lark/agent-tools/command.ts）的回执去重键：同一条请求消息下代发的不同命令各回一张卡。只在内部合成。 */
  replyKey?: string;
}

export interface LarkListener {
  readonly listening: boolean;
  start(config: StoredLarkConfig): Promise<void>;
  stop(): void;
}

export type LarkLongConnectionListenerOptions = LarkConnectionOptions & (
  | { runtime: LarkRuntime; workflowStore: ConfigRepository; cardMappings: ChannelMappingRepository }
  | { runtime?: undefined; workflowStore?: ConfigRepository; cardMappings?: ChannelMappingRepository }
);

interface LarkConnectionOptions {
  /** Setup temporary listeners only: also force termination when start() cleans up its own failed connection. */
  forceCloseOnStop?: boolean;
  participation?: LarkGroupParticipation;
  followups?: Pick<import('../../followup/patrol.js').FollowupPatrols, 'act'>;
  teamMemory?: import('../integration/team-memory.js').LarkTeamMemory;
  nodeTasks?: import('../../nodes/chat-tasks.js').NodeChatTasks;
  usage?: import('../../usage/ledger.js').UsageLedger;
  automation?: SessionAutomationService;
  workbench?: import('../workflow/workbench.js').LarkWorkbench;
  polishReply?: ReplyPolish;
  resultImages?: import('../delivery/result-images.js').LarkResultImageUploads;
  resourceRoot?: string;
  relayBroker?: RelayAskBroker;
  groupManager?: LarkGroupManager;
  /**
   * 欢迎语去重标记的 kv 存储（必须持久化，保证重启不重发）；
   * 缺省时回退复用 workflowStore，两者都没有则不启用欢迎语。
   */
  welcomeStore?: ConfigRepository;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof globalThis.fetch;
  peerBotAuthorized?: (appId: string, chatId: string, senderOpenId: string) => Promise<boolean>;
  /** 群形态查询（话题群 vs 普通群）；未注入时默认走 chat-mode.ts 的 getChatMode（带缓存）。 */
  chatModeResolver?: (appId: string, chatId: string) => Promise<'topic' | 'group' | 'p2p'>;
  memory?: {
    store: LarkMemoryStore;
    pipeline?: LarkMemoryPipeline;
  };
  /** Existing StoredLarkConfig listeners are always explicitly legacy_unmanaged. */
  executionPolicy?: {
    integrationMode: 'legacy_unmanaged';
    authorize(boundary: 'listener' | 'session' | 'high_risk', action: PolicyAction): Promise<PolicyDecision>;
  };
  /** 会话所用账号的窗口用量，用在 /status。 */
  accountQuotas?: Pick<import('../../usage/accounts.js').AccountQuotas, 'forSession'>;
  /** Web 要求登录时提供；卡片「查看详情」改为给管理员私信一次性登录链接。 */
  loginLinks?: LoginLinkStore;
  /** Agent 代发命令（dutydeck agent、dutydeck command）的登记表：监听启动后把本机器人的处理器登记进去。 */
  agentCommands?: LarkAgentCommands;
  scheduleRequests?: import('../agent-tools/schedule-request.js').LarkScheduleRequests;
  saveBotConfig?(input: import('../../bots/config.js').SaveLarkConfigInput): Promise<unknown>;
  /** 按工作区记住的审批规则（审批卡「本工作区允许此类命令」）。 */
  workspaceApprovals?: import('../workflow/types.js').LarkWorkspaceApprovals;
  roleBoundaries?: Pick<import('../../policy/role-boundary.js').RoleBoundaries, 'summary'>;
  /** 见 LarkWorkflowInteractionsOptions.deferredCloseMs。 */
  deferredCloseMs?: number;
}

export class LarkLongConnectionListener implements LarkListener {
  private client?: Lark.WSClient;
  private http?: ReturnType<typeof createWorkbenchFetch>;
  private service?: LarkCardService;
  private coordinator?: LarkMessageCoordinator;
  private agentCommand?: LarkAgentCommandHandler;
  private welcome?: LarkWelcomeService;
  private credentials?: string;
  private config?: StoredLarkConfig;
  private readonly cardCallbacks = new LarkCardCallbackDeduper();
  listening = false;
  /** 连上之后断线、SDK 正在自己重连的起始时间；重连成功或停止后清空，重建长连接时保留。 */
  reconnectingSince?: string;
  /** 重连卡住后最近一次重建长连接的时间；恢复或停止后清空。 */
  rebuiltAt?: string;
  private readonly stallMs: number;
  private stallTimer?: NodeJS.Timeout;
  private clientAbort?: AbortController;
  private clientTransport?: ReturnType<typeof createForceCloseTransport>;
  private readonly forceTransports = new Set<ReturnType<typeof createForceCloseTransport>>();
  private forceClose?: Promise<void>;
  private dispatcher?: Lark.EventDispatcher;
  private domain?: string;

  constructor(private readonly log: ListenerLog, private readonly options: LarkLongConnectionListenerOptions = {}, private readonly connectionLost?: (error: unknown) => void, private readonly connectionChanged?: () => void) {
    this.stallMs = readReconnectStallMs(options.env ?? process.env, log);
  }

  async start(config: StoredLarkConfig) {
    const blockingError = larkConfigBlockingError(config);
    if (blockingError) {
      const stopping = this.stop();
      if (stopping) await stopping;
      throw new LarkServiceError('INVALID_LARK_CONFIG', blockingError, 400);
    }
    // api-gate 是模块级单例（per-appId 限流状态必须跨会话共享），没有构造注入点。
    // 在监听装配处接上真实日志，让限流等待、退避重试和熔断跳闸可观测。
    setLarkGateLog(this.log);
    // S7：webBaseUrl 留空/仅本机可达时，审批问答卡没有手机可达的网页出口。
    // 每次启动（含同凭证早退路径）都明示，不静默降级成「看似可用」。
    const webReachability = describeWebBaseUrlReachability(config.webBaseUrl);
    if (webReachability.kind !== 'public' && webReachability.message) {
      this.log.warn({ appId: config.appId, kind: webReachability.kind }, webReachability.message);
    }
    const domain = larkConfigurationStatus(this.options.env ?? process.env, config).baseUrl;
    const credentials = `${config.appId}\u0000${config.appSecret}\u0000${domain}`;
    if (this.listening && this.credentials === credentials) {
      const participationChanged = this.config?.defaultGroupParticipation !== config.defaultGroupParticipation
        || JSON.stringify(this.config?.groupRules ?? []) !== JSON.stringify(config.groupRules ?? []);
      this.service?.clearIdentityFailures();
      this.config = config;
      try { await this.coordinator?.startReconciliation(config); }
      catch (error) { this.log.warn({ error, appId: config.appId }, '飞书卡片终态对账刷新失败，继续保持消息监听'); }
      if (participationChanged) void this.options.participation?.refresh(config.appId).catch(error => this.log.warn({ error, appId: config.appId }, '默认群参与刷新失败'));
      this.requestRuleConfirmations(config.appId);
      return;
    }
    const previousStop = this.stop();
    if (previousStop) await previousStop;
    this.forceTransports.clear();
    this.clientTransport = undefined;
    this.forceClose = undefined;

    const http = createWorkbenchFetch(this.options.fetcher);
    this.http = http;
    this.config = config;
    try { await this.connect(config, domain, credentials, http); }
    catch (error) {
      if (this.http === http) {
        const stopping = this.stop();
        if (stopping) await stopping;
      }
      throw error;
    }
  }

  private async connect(config: StoredLarkConfig, domain: string, credentials: string, http: ReturnType<typeof createWorkbenchFetch>) {
    const service = createLarkCardService(this.options.env ?? process.env, http.fetch, { ...config, resolveShowAgentName: () => (this.config ?? config).showAgentName === true });
    this.service = service;
    const startedAt = Date.now();
    // SDK 加载与机器人身份查询并行：重启后第一次建连两者都要等，串行会拉长收不到事件的窗口。
    // 加载失败留到下面 await 时再抛，先处理身份查询的错误。
    const sdk = larkSdk ? Promise.resolve(larkSdk) : loadLarkSdk();
    sdk.catch(() => {});
    let botOpenId: string;
    try { botOpenId = await service.getBotOpenId(); }
    catch (error) { http.close(); throw new LarkServiceError('LARK_LISTENER_START_FAILED', `Failed to resolve Lark bot identity: ${error instanceof Error ? error.message : String(error)}`, 502); }
    const lark = await sdk;
    const identityMs = Date.now() - startedAt;
    // 只有接管消息时才需要协调器；它拖入大半个服务，只注册路由的进程（和大量测试）不必加载。
    const coordinatorModule = this.options.runtime ? await import('../coordinator/coordinator.js') : undefined;
    http.fetch.signal!.throwIfAborted();
    // 话题群种子消息需要按群形态路由：默认用带缓存的 getChatMode，也允许注入（测试/自定义路由）。
    const chatModeResolver = this.options.chatModeResolver ?? createLarkChatModeResolver((appId, chatId) => getChatMode(appId, config.appSecret, chatId, {
      domain,
      read: () => service.callOpenApi(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}?user_id_type=open_id`, { method: 'GET' })
    }));
    const coordinator = this.options.runtime && coordinatorModule ? new coordinatorModule.LarkMessageCoordinator(
      this.options.runtime,
      service,
      this.log,
      Math.random,
      botOpenId,
      (chatId, senderOpenId) => this.options.peerBotAuthorized?.(config.appId, chatId, senderOpenId) ?? Promise.resolve(false),
      this.options.cardMappings,
      chatModeResolver,
      this.options.executionPolicy,
      this.options.groupManager,
      { store: this.options.workflowStore, polishReply: this.options.polishReply, resultImages: this.options.resultImages, resourceRoot: this.options.resourceRoot, broker: this.options.relayBroker, automation: this.options.automation, workbench: this.options.workbench, memory: this.options.memory, participation: this.options.participation, usage: this.options.usage, accountQuotas: this.options.accountQuotas, loginLinks: this.options.loginLinks, saveBotConfig: this.options.saveBotConfig, scheduleRequests: this.options.scheduleRequests,
        workspaceApprovals: this.options.workspaceApprovals, roleBoundaries: this.options.roleBoundaries, followups: this.options.followups, teamMemory: this.options.teamMemory, nodeTasks: this.options.nodeTasks, deferredCloseMs: this.options.deferredCloseMs },
    ) : undefined;
    this.coordinator = coordinator;
    await coordinator?.initializeWorkflows(config);
    const recoveryMs = Date.now() - startedAt - identityMs;
    http.fetch.signal!.throwIfAborted();
    if (coordinator) this.options.participation?.setDispatcher(config.appId, (event, current) => coordinator.adopt(event, current), (scope, actor) => coordinator.canConfirmParticipation(scope, actor),
      (current, chatId, senderOpenId) => coordinator.trustsBotSender(current, chatId, senderOpenId));
    if (coordinator && this.options.agentCommands) {
      this.agentCommand = request => coordinator.agentCommand(request);
      this.options.agentCommands.set(config.appId, this.agentCommand, request => coordinator.agentView(request), request => coordinator.agentSettings(request), request => coordinator.requestRiskApproval(request));
    }
    void this.options.participation?.recover(config.appId).catch(error => this.log.warn({ error, appId: config.appId }, '群观察恢复失败'));
    try { await coordinator?.startReconciliation(config); }
    catch (error) { this.log.warn({ error, appId: config.appId }, '飞书卡片终态对账启动失败，继续建立消息监听'); }
    const reconcileMs = Date.now() - startedAt - identityMs - recoveryMs;
    http.fetch.signal!.throwIfAborted();
    // 欢迎语：kv 必须是持久化存储，重启后才能靠标记不重发；无存储则不启用。
    const welcomeKv = this.options.welcomeStore ?? this.options.workflowStore;
    if (welcomeKv) {
      const capabilities = this.options.runtime
        ? {
          ...larkCommandCapabilities(this.options.runtime),
          // 与 coordinator.routeChatCommand 的 /tasks 能力判定保持同源。
          tasks: Boolean(this.options.runtime.getTasks)
        }
        : undefined;
      this.welcome = createLarkWelcomeService({
        appId: config.appId,
        kv: welcomeKv,
        enabled: () => (this.config ?? config).welcomeEnabled !== false,
        routing: async (chatId, chatType) => {
          const current = this.config ?? config;
          try {
            if (chatType === 'group') await this.options.groupManager?.ensureParticipationGroup(current.appId, chatId);
            const effective = chatType === 'group' && this.options.groupManager
              ? await this.options.groupManager.resolved(current, chatId) : current;
            // 身份边界文案的触发条件：托管群看生效的 access（值班群等同全员），
            // 未托管群看部署级白名单是否为空——两种形态下「全员都能使唤」的判据不同。
            const access = chatType === 'group' && this.options.groupManager
              ? await this.options.groupManager.groupAccess(current.appId, chatId) : undefined;
            const allChatMembers = access
              ? access.oncall || access.effective.mode === 'all_chat_members'
              : !current.allowedUsers.length && !current.allowedEmails.length;
            return { ...effective, ...(chatType === 'group' ? { chatMode: await chatModeResolver(current.appId, chatId), allChatMembers,
              participation: await this.options.participation?.mode({ appId: current.appId, chatId }) } : {}) };
          } catch {
            return { ...current, unavailableReason: '无法确认当前群配置与触发方式。' };
          }
        },
        ...(capabilities ? { capabilities } : {}),
        log: this.log,
        send: (chatId, content) => service.send({
          chatId,
          state: 'completed',
          readOnly: true,
          retryable: false,
          taskName: content.title,
          elements: content.elements,
          idempotencyKey: `lark_welcome_${chatId}`.slice(0, 50)
        }).then(() => undefined)
      });
    }
    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.warn }).register({
      'im.message.receive_v1': async event => {
        const result = await runLarkEventPipeline(this.config ?? config, 'im.message.receive_v1', event, http.fetch, this.log);
        if (result.decision === 'stop') return;
        const message = event.message;
        // 事件 ID 区分平台重投（同一 ID）与另一条事件（不同 ID）。
        const arrival = { messageId: message.message_id, chatId: message.chat_id, chatType: message.chat_type,
          eventType: event.event_type ?? 'im.message.receive_v1', eventId: event.event_id };
        // 告警群里绝大多数是其他机器人的消息，逐条记会把日志里别的内容很快挤出轮转；它们的去向在入站记录里可查。
        if (isBotSenderType(event.sender?.sender_type)) this.log.debug?.(arrival, '收到飞书消息事件');
        else this.log.info(arrival, '收到飞书消息事件');
        await coordinator?.receive({
          messageId: message.message_id,
          chatId: message.chat_id,
          chatType: message.chat_type,
          ...(message.root_id ? { rootId: message.root_id } : {}),
          ...(message.parent_id ? { parentId: message.parent_id } : {}),
          ...(message.thread_id ? { threadId: message.thread_id } : {}),
          ...(message.create_time ? { createTime: message.create_time } : {}),
          messageType: message.message_type,
          content: message.content,
          ...(event.sender?.sender_id?.open_id ? { senderOpenId: event.sender.sender_id.open_id } : {}),
          ...(event.sender?.sender_type ? { senderType: event.sender.sender_type } : {}),
          ...(event.sender?.tenant_key ? { senderTenantKey: event.sender.tenant_key } : {}),
          ...(event.tenant_key ? { tenantKey: event.tenant_key } : {}),
          mentions: (message.mentions ?? []).map(mention => ({ key: mention.key, name: mention.name, ...(mention.id.open_id ? { openId: mention.id.open_id } : {}), ...(mention.mentioned_type ? { mentionedType: mention.mentioned_type } : {}) }))
        }, this.config ?? config);
        // 欢迎独立于接收，存储失败穿透 SDK；远程欢迎失败不会改变已经落库的接收结果。
        if (message.chat_type === 'p2p' && message.chat_id) {
          void Promise.resolve().then(() => this.welcome?.welcomeP2pChat(message.chat_id)).catch(error => {
            this.log.error({ error, chatId: message.chat_id }, '处理飞书私聊欢迎失败，继续派发消息');
          });
        }
      },
      // 内置按钮重复推送只处理一次；外部事件的持久化去重由接收服务负责。
      'card.action.trigger': async (raw: any) => {
        const receivedAt = Date.now(), event = normalizeCardCallback(raw);
        const result = await runLarkEventPipeline(this.config ?? config, 'card.action.trigger', event, http.fetch, this.log);
        if (result.decision === 'stop') return result.toast ? { toast: result.toast } : undefined;
        return this.cardCallbacks.run(larkCardCallbackKeys(event), async () => {
          const operatorOpenId = event.operator?.open_id;
          const value = event.action.value;
          const result = await coordinator?.handleAction(value, operatorOpenId, {
            receivedAt,
            messageId: event.context?.open_message_id ?? event.open_message_id ?? event.message_id,
            chatId: event.context?.open_chat_id ?? event.open_chat_id ?? event.chat_id,
            ...(event.operator?.tenant_key ? { senderTenantKey: event.operator.tenant_key } : {}),
            ...(event.tenant_key ?? raw?.header?.tenant_key ? { tenantKey: event.tenant_key ?? raw?.header?.tenant_key } : {}),
            // overflow 菜单：behaviors.value 全组共用，被点选项只在 action.option。
            // 传给主控做白名单门（目前只放行 'reject'），防 multi_url 等未证实项误触发回调。
            ...(event.action?.tag === 'overflow' ? { actionTag: 'overflow', option: event.action.option } : {})
          });
          if (!result) return;
          return { toast: result };
        });
      },
      // bot 被拉入群：发一次入群欢迎卡（welcome 内部 kv 去重，重复事件/重启不重发）。
      // 存量应用需先经 /repair 增量订阅该事件并发布通过审核后才能收到。
      'im.chat.member.bot.added_v1': (event: any) => {
        const chatId = typeof event?.chat_id === 'string' ? event.chat_id : '';
        this.log.info({ chatId, eventId: event?.event_id }, '收到飞书机器人入群事件');
        if (!chatId) return;
        void (async () => {
          const groups = this.options.groupManager;
          const at = Number(event?.create_time);
          await groups?.noteBotAdded(config.appId, chatId, { ...(typeof event?.name === 'string' && event.name.trim() ? { name: event.name.trim() } : {}),
            ...(typeof event?.external === 'boolean' ? { external: event.external } : {}), ...(at > 0 ? { at } : {}) });
          // 外部群不响应时，入群也不发欢迎卡、不读群历史；有人 @ 时再说明，见 lark/coordinator/inbound.ts。
          if ((await groups?.externalStatus(this.config ?? config, chatId))?.denied) return;
          void this.options.participation?.bootstrap({ appId: config.appId, chatId }).catch(error => this.log.warn({ error, chatId }, '入群上下文初始化失败'));
          await this.welcome?.welcomeBotAdded(chatId);
        })().catch(error => {
          this.log.error({ error, chatId }, '处理飞书机器人入群欢迎失败');
        });
      },
      // 真人添加已配置的表情可以发起确认。机器人回执会回流成事件，只有 user 操作者才进入判定。
      'im.message.reaction.created_v1': event => {
        const { message_id: messageId, reaction_type: reaction, user_id: user } = event;
        if (!coordinator || event.operator_type !== 'user' || !messageId || !reaction?.emoji_type || !user?.open_id || user.open_id === botOpenId) return;
        return coordinator.handleReaction(messageId, reaction.emoji_type, user.open_id, this.config ?? config);
      },
      // 撤回表情不取消待确认的请求或已经开始的任务。
      'im.message.reaction.deleted_v1': () => undefined,
      // 有人入群：本产品不处理，但应用订阅了它时 SDK 会对未登记的事件逐条告警。
      'im.chat.member.user.added_v1': () => undefined,
      // 飞书任务指派人变更：立即触发一次与定时轮询相同的认领，重复事件由认领账本 CAS 去重。
      // 仅响应 task_assignees_update；任务标题/完成状态等其它变更与「是否该接单」无关。
      // 该事件订阅本身需在飞书开发者后台开启（task.task.update_user_access_v2，scope task:task:read）。
      'task.task.update_user_access_v2': (event: any) => {
        if (!coordinator || !isTaskAssigneesUpdateEvent(event)) return;
        this.log.info({ appId: config.appId, taskGuid: typeof event?.task_guid === 'string' ? event.task_guid : undefined }, '收到飞书任务指派人变更事件，触发即时认领');
        coordinator.handleTaskAssigneesUpdate(this.config ?? config);
      },
      // 原消息被撤回：还没执行的不再执行，已经开始的只在过程卡上说明。事件里只认消息编号。
      // 存量应用需先经 /repair 增量订阅该事件并发布通过审核后才能收到；没订阅时行为和以前一样。
      'im.message.recalled_v1': (event: any) => {
        const messageId = typeof event?.message_id === 'string' ? event.message_id : '';
        if (!coordinator || !messageId) return;
        this.log.info({ messageId, chatId: event.chat_id, recallType: event.recall_type }, '收到飞书消息撤回事件');
        return coordinator.recalled({ messageId, ...(typeof event.chat_id === 'string' ? { chatId: event.chat_id } : {}) }, this.config ?? config);
      },
      // 消息「修改」事件：解决「原消息发出时没 @ 本 bot（从未触发任务），用户编辑补 @」。
      // 事件 payload 的正文/mentions 不可靠，一律只取 message_id 回读权威消息；原作者、
      // 正文、mentions、话题字段全部以详情为准，编辑操作者绝不进入事件。是否已触发由
      // coordinator 的持久 inbox 幂等保证：未唤醒时不 claim，已 claim 的消息不会重跑。
      'im.message.updated_v1': (event: any) => {
        if (!coordinator) return;
        const eventMessageId = typeof event?.message?.message_id === 'string' ? event.message.message_id : '';
        if (!eventMessageId) {
          this.log.warn({ eventId: event?.event_id }, '飞书消息编辑事件缺少 message_id，忽略');
          return;
        }
        return (async () => {
          let detail;
          try {
            detail = await service.getMessage(eventMessageId);
          } catch (error) {
            // 权限错误/网络错误都不绕过：@ 状态无从确认，降级为忽略并记日志。
            this.log.warn({ error, messageId: eventMessageId }, '回读编辑消息详情失败，忽略编辑事件');
            return;
          }
          let editedEvent: LarkMessageEvent | undefined;
          try {
            editedEvent = await buildEditedMessageEvent({
              eventMessageId, detail, botOpenId, appId: config.appId,
              // 请求还没开始执行：去掉 @、私聊或话题续聊里没 @ 的修改也要让它知道。
              requireMention: !await coordinator.awaitsEdit(eventMessageId, config.appId),
              resolveChatType: chatModeResolver,
              ...(typeof event.tenant_key === 'string' && event.tenant_key ? { tenantKey: event.tenant_key } : {})
            });
          } catch (error) {
            // 群形态查询失败等：不猜测 chatType，不触发。
            this.log.warn({ error, messageId: eventMessageId }, '解析编辑消息上下文失败，忽略编辑事件');
            return;
          }
          if (!editedEvent) {
            this.log.info({ messageId: eventMessageId }, '编辑消息不满足触发条件（已删除/非人类/未显式@本bot等），忽略');
            return;
          }
          await coordinator.handleEdited(editedEvent, this.config ?? config, editedEvent.mentions.some(mention => mention.openId === botOpenId)).catch(error => {
            this.log.error({ error, messageId: eventMessageId, chatId: editedEvent!.chatId }, '处理飞书消息编辑事件失败');
          });
        })();
      }
    });
    const { client, controller, ready, connectionFailed, transport } = this.createClient(lark, config, domain, () => ({ identity: identityMs, recovery: recoveryMs, reconcile: reconcileMs, total: Date.now() - startedAt }));
    this.client = client;
    this.clientAbort = controller;
    this.clientTransport = transport;
    const abortStart = () => connectionFailed(http.fetch.signal!.reason);
    http.fetch.signal!.addEventListener('abort', abortStart, { once: true });
    const connectionTimeout = setTimeout(() => connectionFailed(new Error('WebSocket connection readiness timed out')), 20_000);
    try {
      // SDK start() returns before the handshake; only onReady confirms it.
      http.fetch.signal!.throwIfAborted();
      await Promise.all([client.start({ eventDispatcher: dispatcher }), ready]);
      http.fetch.signal!.throwIfAborted();
      this.client = client;
      this.dispatcher = dispatcher;
      this.domain = domain;
      this.coordinator = coordinator;
      this.credentials = credentials;
      this.config = config;
      this.listening = true;
      this.requestRuleConfirmations(config.appId);
    } catch (error) {
      throw new LarkServiceError('LARK_LISTENER_START_FAILED', `Failed to start Lark listener: ${error instanceof Error ? error.message : String(error)}`, 502);
    } finally {
      clearTimeout(connectionTimeout);
      http.fetch.signal!.removeEventListener('abort', abortStart);
    }
  }

  /** 群名规则里还没确认的场景包：给负责人发确认卡。监听着才发，不然卡片点了没反应。 */
  private requestRuleConfirmations(appId: string) {
    void this.options.participation?.groupRules?.requestConfirmations(appId).catch(error => this.log.warn({ error, appId }, '发送群名规则确认卡失败'));
  }

  /** 每个 WSClient 有自己的就绪信号和撤销句柄；回调只在它仍是当前连接时改动监听状态。 */
  private createClient(lark: typeof Lark, config: StoredLarkConfig, domain: string, connectMs?: () => Record<string, number>) {
    const controller = new AbortController();
    let connected!: () => void;
    let connectionFailed!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { connected = resolve; connectionFailed = reject; });
    const transport = this.options.forceCloseOnStop ? createForceCloseTransport() : undefined;
    if (transport) this.forceTransports.add(transport);
    const client: Lark.WSClient = new lark.WSClient({
      appId: config.appId,
      appSecret: config.appSecret,
      domain,
      httpInstance: abortableWsHttp(lark, controller.signal),
      ...(transport ? { agent: transport.agent } : {}),
      loggerLevel: lark.LoggerLevel.warn,
      autoReconnect: true,
      // 握手超时：避免 TCP 已建立但 WebSocket 升级无响应时，重连循环的 connect() 永远挂起。
      handshakeTimeoutMs: 15_000,
      // 存活检测：超过该时长未收到任何入站帧（含 pong）则主动断开并触发重连，
      // 防止连接半开（TCP 看起来正常但实际已不通）时监听静默失效。
      wsConfig: { pingTimeout: 120 },
      onReady: () => {
        connected();
        // 各阶段耗时：重启后收不到事件的窗口主要落在这里，记下来供部署后核对。重建出来的连接不带。
        this.log.info({ appId: config.appId, ...(connectMs ? { connectMs: connectMs() } : {}) }, '飞书消息监听已连接');
        // 重建出来的连接第一次连上报的是 onReady，不是 onReconnected。
        this.clientRecovered(client);
      },
      onReconnecting: () => {
        this.log.warn({ appId: config.appId }, '飞书消息监听正在重连');
        if (this.client !== client) return;
        this.reconnectingSince ??= new Date().toISOString();
        this.connectionChanged?.();
        this.armStallTimer(client);
      },
      onReconnected: () => {
        this.log.info({ appId: config.appId }, '飞书消息监听已恢复');
        if (this.client !== client) return;
        this.clientRecovered(client);
      },
      onError: error => {
        connectionFailed(error);
        this.log.error({ error, appId: config.appId }, '飞书消息监听异常');
        // 连上之后断线由 SDK 自己重连，它只在放弃重连（次数用尽或不可重试的错误）时才报 onError，交回连接池退避重连。
        if (this.client === client) this.connectionLost?.(error);
      }
    });
    return { client, controller, ready, connectionFailed, transport };
  }

  private clientRecovered(client: Lark.WSClient) {
    if (this.client !== client || !this.reconnectingSince) return;
    clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
    this.reconnectingSince = undefined;
    this.rebuiltAt = undefined;
    this.connectionChanged?.();
  }

  private armStallTimer(client: Lark.WSClient) {
    if (!this.stallMs || this.stallTimer) return;
    // 卡住超过阈值才重建，正好满阈值时还不算。
    this.stallTimer = setTimeout(() => this.rebuildClient(client), this.stallMs + 1);
    this.stallTimer.unref?.();
  }

  /**
   * SDK 的重连可能卡在拉取配置上不返回（代理不回包），既不恢复也不报 onError。这里只换掉 WSClient，
   * 协调器、事件分发器和进行中的会话都不动；不走 connectionLost，那条路径会拆掉整个监听。
   */
  private rebuildClient(stale: Lark.WSClient) {
    this.stallTimer = undefined;
    const config = this.config, dispatcher = this.dispatcher, domain = this.domain, since = this.reconnectingSince;
    // 停用、换配置或已经恢复之后，迟到的计时器什么也不做。
    if (!this.listening || this.client !== stale || !since || !config || !dispatcher || !domain || !larkSdk) return;
    const previous = { client: stale, abort: this.clientAbort, transport: this.clientTransport };
    // 先换成新连接再关旧的：旧连接关闭时同步或异步报出的回调都按「不是当前连接」早退。
    const next = this.createClient(larkSdk, config, domain);
    this.client = next.client;
    this.clientAbort = next.controller;
    this.clientTransport = next.transport;
    this.rebuiltAt = new Date().toISOString();
    previous.abort?.abort(new Error('Lark WebSocket client replaced after a stalled reconnect'));
    try { previous.client.close(); }
    catch (error) { this.log.warn({ error, appId: config.appId }, '关闭卡住的飞书长连接失败'); }
    void previous.transport?.close().catch(error => this.log.warn({ error, appId: config.appId }, '关闭卡住的飞书底层传输失败'));
    this.log.warn({ appId: config.appId, since, stallMs: this.stallMs }, '飞书消息监听重连卡住，已重建长连接');
    this.connectionChanged?.();
    // 新连接第一次连不上时 SDK 不报 onReconnecting，这里直接计时，仍然卡住就按同一阈值再重建。
    this.armStallTimer(next.client);
    next.ready.catch(() => {});
    next.client.start({ eventDispatcher: dispatcher }).catch(error => this.log.warn({ error, appId: config.appId }, '重建的飞书长连接启动失败'));
  }

  private cardRepair?: { coordinator: LarkMessageCoordinator; http: NonNullable<LarkLongConnectionListener['http']>; done: Promise<void> };
  get pendingCardRepairs() { return this.cardRepair?.done; }
  async disable() {
    const coordinator = this.coordinator, http = this.http, appId = this.config?.appId;
    try { if (appId) await coordinator?.endDurableConfirmations(appId); }
    finally {
      // Close message/callback entry points now; keep only the HTTP client needed
      // for already-terminal card PATCH retries, released after success or the cap.
      this.http = undefined;
      this.stop();
      if (coordinator && http && appId) {
        const done = coordinator.repairClosedCards(appId).catch(error => this.log.warn({ error, appId }, 'Closing disabled bot cards failed'))
          .finally(() => { http.close(); this.cardRepair = undefined; });
        this.cardRepair = { coordinator, http, done };
      } else http?.close();
    }
  }

  stop(options?: { force?: boolean }): void | Promise<void> {
    const force = options?.force === true || this.options.forceCloseOnStop === true;
    if (this.cardRepair) { this.cardRepair.coordinator.stop(); this.cardRepair.http.close(); this.cardRepair = undefined; }
    this.http?.close();
    this.http = undefined;
    this.service = undefined;
    if (this.config) this.options.participation?.closeApp(this.config.appId);
    if (this.config && this.agentCommand) this.options.agentCommands?.delete(this.config.appId, this.agentCommand);
    this.agentCommand = undefined;
    clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
    this.clientAbort?.abort();
    this.clientAbort = undefined;
    // The SDK's force path terminates the socket instead of waiting for a close-handshake response.
    if (force) {
      try { this.client?.close({ force: true }); }
      catch (error) { this.log.warn({ error, appId: this.config?.appId }, '强制关闭飞书长连接时出现异常，继续销毁底层传输'); }
      this.forceClose ??= Promise.all([...this.forceTransports].map(transport => transport.close())).then(() => undefined);
    } else this.client?.close();
    this.coordinator?.stop();
    this.client = undefined;
    this.clientTransport = undefined;
    this.coordinator = undefined;
    this.dispatcher = undefined;
    this.domain = undefined;
    this.welcome = undefined;
    this.credentials = undefined;
    this.config = undefined;
    this.listening = false;
    this.reconnectingSince = undefined;
    this.rebuiltAt = undefined;
    return force ? this.forceClose : undefined;
  }
}

export interface LarkListenerPool {
  readonly listening: boolean;
  readonly activeAppIds: string[];
  waitForReady?(appId: string): boolean | Promise<boolean>;
  finishDiscovery?(): void;
  sync(configs: StoredLarkConfig[]): Promise<void>;
  stop(): void;
}

/** 连接失败后的重连间隔：第一次 30 秒，之后每次翻倍，最长 5 分钟。 */
export const larkListenerRetryDelayMs = (attempt: number) => Math.min(30_000 * 2 ** (attempt - 1), 300_000);

interface LarkListenerRetry { attempt: number; error: string; failedAt: string; nextRetryAt: number; timer: NodeJS.Timeout }

export class LarkLongConnectionListenerPool implements LarkListenerPool {
  private readonly listeners = new Map<string, LarkLongConnectionListener>();
  private readonly starting = new Set<LarkLongConnectionListener>();
  private readonly repairing = new Set<LarkLongConnectionListener>();
  /** 连接失败、等待重连的机器人。一直重连，直到连上、配置被删除或关闭监听。 */
  private readonly retries = new Map<string, LarkListenerRetry>();
  private syncTail: Promise<void> = Promise.resolve();
  private closed = false;

  // A confirmation handler can be registered before inbound recovery finishes.
  // Keep the admission state separate from the handler registry and the WebSocket status report.
  private discovering = true;
  private readonly readiness = new Map<string, 'starting' | 'ready'>();
  private readonly waiters = new Set<() => void>();

  finishDiscovery() {
    this.discovering = false;
    this.notifyWaiters();
  }

  private notifyWaiters() {
    for (const check of this.waiters) check();
  }

  waitForReady(appId: string): boolean | Promise<boolean> {
    const status = () => {
      if (this.closed) return false;
      const state = this.readiness.get(appId);
      if (this.discovering || state === 'starting') return undefined;
      return state === 'ready';
    };
    const immediate = status();
    if (immediate !== undefined) return immediate;
    return new Promise(resolve => {
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(ready);
      };
      const check = () => {
        const ready = status();
        if (ready !== undefined) finish(ready);
      };
      const timer = setTimeout(() => finish(false), 30_000);
      timer.unref?.();
      this.waiters.add(check);
    });
  }

  constructor(private readonly log: ListenerLog, private readonly options: LarkLongConnectionListenerOptions = {}) {}

  get listening() { return this.listeners.size > 0; }
  get activeAppIds() { return [...this.listeners.keys()]; }

  sync(configs: StoredLarkConfig[]): Promise<void> {
    return this.enqueue(() => this.syncConfiguredListeners(configs));
  }

  /** 同步、重连、断线接管都排在同一条队列上，同一个机器人不会同时有两条连接。 */
  private enqueue(operation: () => Promise<void>) {
    const run = this.syncTail.then(operation);
    this.syncTail = run.catch(() => {});
    return run;
  }

  private async syncConfiguredListeners(configs: StoredLarkConfig[]) {
    if (this.closed) return;
    // 手动同步或保存配置：已排定的重连作废，按这次的配置从头开始。
    for (const retry of this.retries.values()) clearTimeout(retry.timer);
    this.retries.clear();
    const enabled = new Map(configs.filter(config => config.listening && larkExecutionConfirmed(config)).map(config => [config.appId, config]));
    for (const appId of this.readiness.keys()) if (!enabled.has(appId)) this.readiness.delete(appId);
    for (const appId of enabled.keys()) if (!this.readiness.has(appId)) this.readiness.set(appId, 'starting');
    this.finishDiscovery();
    for (const [appId, listener] of this.listeners) {
      if (enabled.has(appId)) continue;
      await listener.disable();
      this.listeners.delete(appId);
      if (listener.pendingCardRepairs) {
        this.repairing.add(listener);
        void listener.pendingCardRepairs.finally(() => this.repairing.delete(listener));
      }
    }
    const failures: unknown[] = [];
    await Promise.all([...enabled].map(async ([appId, config]) => {
      try {
        await this.startListener(appId, config);
      } catch (error) {
        failures.push(error);
        this.scheduleRetry(appId, 1, error);
      }
    }));
    await this.publishStatus();
    if (failures.length) throw failures[0];
  }

  private async startListener(appId: string, config: StoredLarkConfig) {
    if (this.closed) return;
    const listener = this.listeners.get(appId) ?? this.createListener(appId);
    this.starting.add(listener);
    this.readiness.set(appId, 'starting');
    try {
      await listener.start(config);
      if (this.closed) listener.stop();
      else {
        this.listeners.set(appId, listener);
        this.readiness.set(appId, 'ready');
      }
    } catch (error) {
      listener.stop();
      this.listeners.delete(appId);
      this.readiness.delete(appId);
      throw error;
    } finally { this.starting.delete(listener); this.notifyWaiters(); }
  }

  private createListener(appId: string): LarkLongConnectionListener {
    const listener: LarkLongConnectionListener = new LarkLongConnectionListener(this.log, this.options, error => void this.enqueue(async () => {
      if (this.listeners.get(appId) !== listener) return;
      listener.stop();
      this.listeners.delete(appId);
      this.readiness.delete(appId);
      this.scheduleRetry(appId, 1, error);
      await this.publishStatus();
    }), () => void this.enqueue(() => this.publishStatus()));
    return listener;
  }

  private scheduleRetry(appId: string, attempt: number, error: unknown) {
    if (this.closed) return;
    const delayMs = larkListenerRetryDelayMs(attempt);
    const retry: LarkListenerRetry = {
      attempt,
      error: redactTraceText(error instanceof Error ? error.message : String(error)).slice(0, 300),
      failedAt: new Date().toISOString(),
      nextRetryAt: Date.now() + delayMs,
      timer: setTimeout(() => void this.enqueue(() => this.retry(appId, retry)), delayMs)
    };
    retry.timer.unref?.();
    this.retries.set(appId, retry);
    this.log.warn({ error, appId, attempt, retryInMs: delayMs }, '飞书消息监听连接失败，稍后自动重连');
  }

  private async retry(appId: string, scheduled: LarkListenerRetry) {
    // 已被新的同步或关闭作废。
    if (this.closed || this.retries.get(appId) !== scheduled) return;
    this.retries.delete(appId);
    try {
      // 每次重连前读最新配置：机器人被删除或关闭监听后不再重连。
      const config = (await readLarkConfigs(this.options.workflowStore))
        .find(item => item.appId === appId && item.listening && larkExecutionConfirmed(item));
      if (config) {
        await this.startListener(appId, config);
        this.log.info({ appId, attempt: scheduled.attempt }, '飞书消息监听已重新连上');
      }
    } catch (error) {
      this.scheduleRetry(appId, scheduled.attempt + 1, error);
    }
    await this.publishStatus();
  }

  /** 写给 `dutydeck doctor`：它在另一个进程里跑，只能从库里读实际连上了哪些机器人。 */
  private async publishStatus() {
    const status: LarkListenerStatus = {
      pid: process.pid,
      updatedAt: new Date().toISOString(),
      // SDK 正在重连的连接实例还在，但收不到消息，不算已连上。
      active: [...this.listeners].filter(([, listener]) => !listener.reconnectingSince).map(([appId]) => appId),
      retrying: [...this.retries].map(([appId, retry]) => ({ appId, error: retry.error, failedAt: retry.failedAt, nextRetryAt: new Date(retry.nextRetryAt).toISOString() })),
      reconnecting: [...this.listeners].flatMap(([appId, listener]) => listener.reconnectingSince
        ? [{ appId, since: listener.reconnectingSince, ...(listener.rebuiltAt ? { rebuiltAt: listener.rebuiltAt } : {}) }] : [])
    };
    try { await this.options.workflowStore?.set(larkListenerStatusKey, JSON.stringify(status)); }
    catch (error) { this.log.warn({ error }, '记录飞书监听状态失败'); }
  }

  stop() {
    this.closed = true;
    this.readiness.clear();
    this.notifyWaiters();
    for (const listener of this.repairing) listener.stop();
    this.repairing.clear();
    for (const retry of this.retries.values()) clearTimeout(retry.timer);
    this.retries.clear();
    for (const listener of new Set([...this.listeners.values(), ...this.starting])) listener.stop();
    this.listeners.clear();
    this.starting.clear();
  }
}

// 保持既有 import 路径（'./listener.js'）不变的 re-export。
export { isLarkMessageRateLimit, larkRateLimitBackoffMs, isLarkCardContentRejected, isLarkMessageUnupdatable, patchRejectedCardDelta } from '../cards/renderer-errors.js';
export { renderLarkCardElements, renderLarkTrace } from '../cards/renderer.js';
export type { TraceEntry, TraceGroup, LarkCardElement } from '../cards/renderer-errors.js';
export type { LarkGroup, LarkTask, LarkTaskState, PersistedLarkCardTask } from '../coordinator/coordinator.js';
export type {
  LarkChatModeResolver
} from '../session/resolver.js';
export { getChatMode, getCachedChatMode, clearLarkChatModeCache } from '../inbox/chat-mode.js';
export type { LarkChatMode } from '../inbox/chat-mode.js';
