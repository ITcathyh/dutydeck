export * from './watch-finding.js';
export * from './task-authorization.js';
export * from './history.js';
export * from './event-content.js';
export * from './task-report.js';
export * from './plugin-results.js';
export * from './loop-timing.js';
export * from './caught-error.js';
export * from './records.js';
import { z } from 'zod';
import {
  channelBotBrands,
  permissionModes,
  type PermissionMode
} from './configuration-primitives.js';
import { supportsAgentModelService } from './agent-model-service.js';
import { supportsRemoteApproval } from './remote-approval.js';

export * from './configuration-primitives.js';
export * from './web-base-url.js';

export const protocols = ['auto', 'acp', 'jsonl', 'pipe', 'pty', 'pty-cli'] as const;
export type Protocol = (typeof protocols)[number];
export const sessionStates = ['created', 'starting', 'idle', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting', 'interrupted', 'completed', 'failed', 'stopped'] as const;
export type SessionState = (typeof sessionStates)[number];
export const eventTypes = ['text', 'thinking', 'tool_call', 'tool_result', 'permission_request', 'status', 'error', 'completed', 'task', 'raw_terminal'] as const;
export type EventType = (typeof eventTypes)[number];
/** A native background task's later answer: a run-level event outside any turn's result. */
export const BACKGROUND_FOLLOWUP = 'background_followup';
export const isBackgroundFollowup = (event: { data?: unknown }) =>
  (event.data as { origin?: unknown } | undefined)?.origin === BACKGROUND_FOLLOWUP;

export const agentConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  protocol: z.enum(protocols).default('auto'),
  /** CLI behavior to reuse for a custom pty-cli command; defaults to id. */
  adapterId: z.string().min(1).optional(),
  model: z.string().optional(),
  /** Named Codex config profile, applied only by the Codex CLI adapter. */
  codexProfile: z.string().trim().min(1).max(128).optional(),
  reasoningEffort: z.string().optional(),
  version: z.string().optional(),
  cwd: z.string().optional(),
  env: z.record(z.string()).default({}),
  systemPrompt: z.string().optional(),
  permissionMode: z.enum(permissionModes).default('ask'),
  timeout: z.number().positive().refine(seconds => {
    const milliseconds = seconds * 1000;
    const rounded = Math.round(milliseconds);
    // 例如 1.001 * 1000 略小于 1001；只容忍浮点计算误差，不放行真正的亚毫秒精度。
    return Number.isSafeInteger(rounded) && rounded >= 1 && rounded <= 2_147_483_647
      && Math.abs(milliseconds - rounded) <= Number.EPSILON * Math.max(1, milliseconds) * 4;
  }, 'timeout must convert to integer milliseconds between 1 and 2147483647').default(600),
  capabilities: z.object({ pause: z.boolean().default(false), resume: z.boolean().default(true) }).default({ pause: false, resume: true }),
  builtin: z.boolean().default(false),
  /** 由哪个插件提供（`plugin:<name>`）；启动时配置里不再有该插件的 Agent 会被清掉。只由宿主写入。 */
  origin: z.string().regex(/^plugin:.+/).optional()
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

/**
 * Browser-safe Agent projection. Keep this as an explicit allowlist: AgentConfig
 * also contains launch commands, paths, environment values and system prompts.
 */
export const publicAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().optional(),
  model: z.string().optional(),
  codexProfile: z.string().trim().min(1).max(128).optional(),
  protocol: z.enum(protocols),
  permissionMode: z.enum(permissionModes),
  /** 工具确认能否在飞书逐项审批（见 supportsRemoteApproval）；不能时飞书机器人只能以完全信任运行。toPublicAgent 总会给出。 */
  remoteApproval: z.boolean().optional(),
  modelServiceSettings: z.boolean().optional()
}).strict();
export type PublicAgent = z.infer<typeof publicAgentSchema>;

export function toPublicAgent(agent: AgentConfig): PublicAgent {
  return publicAgentSchema.parse({
    id: agent.id,
    name: agent.name,
    version: agent.version,
    model: agent.model,
    codexProfile: agent.codexProfile,
    protocol: agent.protocol,
    permissionMode: agent.permissionMode,
    remoteApproval: supportsRemoteApproval(agent),
    ...(supportsAgentModelService(agent) ? { modelServiceSettings: true } : {})
  });
}

export const secretRefKinds = ['lark_app_secret', 'agent_env', 'generic'] as const;
export type SecretRefKind = (typeof secretRefKinds)[number];
export const secretRefStatuses = ['configured', 'invalid'] as const;
export type SecretRefStatus = (typeof secretRefStatuses)[number];

/** Provider metadata only. There is deliberately no value/secret/env field. */
export const secretRefMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  revision: z.number().int().positive(),
  kind: z.enum(secretRefKinds),
  provider: z.string().min(1),
  referenceKey: z.string().min(1),
  status: z.enum(secretRefStatuses),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict();
export type SecretRefMetadata = z.infer<typeof secretRefMetadataSchema>;

export const createSecretRefInputSchema = secretRefMetadataSchema.pick({
  id: true,
  kind: true,
  provider: true,
  referenceKey: true,
  status: true
}).strict();
export type CreateSecretRefInput = z.infer<typeof createSecretRefInputSchema>;

export const updateSecretRefInputSchema = z.object({
  expectedRevision: z.number().int().positive(),
  kind: z.enum(secretRefKinds).optional(),
  provider: z.string().min(1).optional(),
  referenceKey: z.string().min(1).optional(),
  status: z.enum(secretRefStatuses).optional()
}).strict().refine(input => Object.keys(input).some(key => key !== 'expectedRevision'), { message: 'At least one field must be updated' });
export type UpdateSecretRefInput = z.infer<typeof updateSecretRefInputSchema>;

export const channelBotStates = ['staged', 'disabled'] as const;
export type ChannelBotState = (typeof channelBotStates)[number];

/**
 * WP0 cannot represent an enabled listener or confirmed full trust. Later work
 * must introduce those transitions deliberately instead of relaxing this type.
 */
export const channelBotFoundationSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  revision: z.number().int().positive(),
  channel: z.literal('lark'),
  externalAppId: z.string().min(1),
  displayName: z.string().min(1),
  brand: z.enum(channelBotBrands),
  credentialRef: z.string().min(1).optional(),
  state: z.enum(channelBotStates),
  desiredListenerState: z.literal('disabled'),
  fullTrustConfirmed: z.literal(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict();
export type ChannelBotFoundation = z.infer<typeof channelBotFoundationSchema>;

export const createChannelBotInputSchema = channelBotFoundationSchema.pick({
  id: true,
  channel: true,
  externalAppId: true,
  displayName: true,
  brand: true,
  credentialRef: true,
  state: true
}).strict();
export type CreateChannelBotInput = z.infer<typeof createChannelBotInputSchema>;

export const updateChannelBotInputSchema = z.object({
  expectedRevision: z.number().int().positive(),
  externalAppId: z.string().min(1).optional(),
  displayName: z.string().min(1).optional(),
  brand: z.enum(channelBotBrands).optional(),
  credentialRef: z.string().min(1).nullable().optional(),
  state: z.enum(channelBotStates).optional()
}).strict().refine(input => Object.keys(input).some(key => key !== 'expectedRevision'), { message: 'At least one field must be updated' });
export type UpdateChannelBotInput = z.infer<typeof updateChannelBotInputSchema>;

export const channelBotBlockerCodes = [
  'channel_bot_credential_required',
  'channel_bot_credential_invalid',
  'channel_bot_credential_unreadable',
  'channel_bot_activation_unavailable'
] as const;
export type ChannelBotBlockerCode = (typeof channelBotBlockerCodes)[number];
export interface ChannelBotFoundationReadiness {
  credentialStatus: 'missing' | 'configured' | 'invalid' | 'unreadable';
  listenerEligible: false;
  blockers: Array<{ code: ChannelBotBlockerCode; message: string }>;
}

export type SecretRefAvailability = 'available' | 'missing' | 'unreadable' | 'unchecked';

export function getChannelBotFoundationReadiness(bot: ChannelBotFoundation, secretRef?: SecretRefMetadata, availability: SecretRefAvailability = 'unchecked'): ChannelBotFoundationReadiness {
  const blockers: ChannelBotFoundationReadiness['blockers'] = [];
  let credentialStatus: ChannelBotFoundationReadiness['credentialStatus'];
  if (!bot.credentialRef || !secretRef || secretRef.id !== bot.credentialRef) {
    credentialStatus = 'missing';
    blockers.push({ code: 'channel_bot_credential_required', message: 'A configured SecretRef is required' });
  } else if (secretRef.status !== 'configured') {
    credentialStatus = 'invalid';
    blockers.push({ code: 'channel_bot_credential_invalid', message: 'The referenced credential metadata is invalid' });
  } else if (availability === 'missing' || availability === 'unreadable') {
    credentialStatus = 'unreadable';
    blockers.push({ code: 'channel_bot_credential_unreadable', message: 'The referenced credential value is missing or unreadable' });
  } else {
    credentialStatus = 'configured';
  }
  blockers.push({ code: 'channel_bot_activation_unavailable', message: 'WP0 ChannelBots cannot activate a listener' });
  return { credentialStatus, listenerEligible: false, blockers };
}

export const publicChannelBotFoundationSchema = channelBotFoundationSchema.omit({ credentialRef: true }).extend({
  selectedSecretRefId: z.string().min(1).optional(),
  credentialStatus: z.enum(['missing', 'configured', 'invalid', 'unreadable']),
  blockerCodes: z.array(z.enum(channelBotBlockerCodes))
}).strict();
export type PublicChannelBotFoundation = z.infer<typeof publicChannelBotFoundationSchema>;

export function toPublicChannelBotFoundation(bot: ChannelBotFoundation, secretRef?: SecretRefMetadata, availability: SecretRefAvailability = 'unchecked'): PublicChannelBotFoundation {
  const readiness = getChannelBotFoundationReadiness(bot, secretRef, availability);
  return publicChannelBotFoundationSchema.parse({
    schemaVersion: bot.schemaVersion,
    id: bot.id,
    revision: bot.revision,
    channel: bot.channel,
    externalAppId: bot.externalAppId,
    displayName: bot.displayName,
    brand: bot.brand,
    selectedSecretRefId: bot.credentialRef,
    state: bot.state,
    desiredListenerState: bot.desiredListenerState,
    fullTrustConfirmed: bot.fullTrustConfirmed,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
    credentialStatus: readiness.credentialStatus,
    blockerCodes: readiness.blockers.map(blocker => blocker.code)
  });
}

export interface ToolCallData {
  id: string;
  name: string;
  input?: unknown;
  output?: unknown;
  parts?: import('./event-content.js').EventContentPart[];
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string;
}

export interface PermissionRequestData {
  /** Display-only audit channel; never grants authority. */
  handledBy?: string;
  id: string;
  toolCallId?: string;
  /**
   * Bounded, redacted facts supplied by the ACP tool call or the Claude PermissionRequest hook; never raw input.
   * kind follows ACP tool kinds (execute / edit / delete / move / read / search / fetch / other);
   * resourceCount is how many files the operation touches when more than one is known.
   * commandExact：command 是执行端交来的字符串原文，没有被脱敏、截断或去掉控制字符；只有这样的命令才能按工作区规则匹配。
   */
  operation?: { source: 'acp_tool_call' | 'claude_permission_hook'; kind?: string; cwd?: string; resource?: string; resourceCount?: number; command?: string; commandExact?: true };
  title: string;
  options?: Array<{ id: string; label: string; kind?: string }>;
  status: 'pending' | 'approved' | 'rejected';
  /** 拒绝时用户（或自动拒绝）给出的说明，已脱敏并截断；只在 status 为 rejected 时出现。 */
  reason?: string;
  /** 按工作区规则自动允许时命中的规则（多条以「、」连接）；只在 status 为 approved 时出现。 */
  workspaceRule?: string;
}

export interface ToolRiskPolicy {
  /** Reference to the original request. The host must verify its decision and current execution before granting. */
  approvalRequestId?: string;
  /** Live fields are never part of the accepted task input. */
  approvedAttempt?: string;
  approvalCheckUrl?: string;
  requestPrefix?: string;
  enabled: boolean;
  authorized: boolean;
  pattern: string;
  actorEmail?: string;
  reason?: string;
}

export interface AgentEvent<T = unknown> {
  taskId?: string;
  attemptId?: string;
  settlementId?: string;
  id: string;
  sessionId: string;
  sequence: number;
  type: EventType;
  timestamp: string;
  data: T;
  raw?: string;
}
/** Internal task-detail input; text carries the unfiltered stream predecessor's task identity. */
export type TaskConversationEvent = AgentEvent & { previousTaskId?: string | null };

export interface Session {
  id: string;
  agentId: string;
  state: SessionState;
  cwd: string;
  model?: string;
  codexProfile?: string;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
  source?: string;
  sourceId?: string;
  archivedAt?: string;
  protocol?: Exclude<Protocol, 'auto'>;
  terminalBackend?: 'tmux' | 'herdr';
  runId: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
  systemPrompt?: string;
  workspaceMode?: import('./workspace.js').WorkspaceMode;
  /** Canonical cwd requested before an optional managed worktree was allocated. */
  workspaceSourceCwd?: string;
  name?: string;
}

/** Read-only origin metadata, resolved for the session response rather than persisted on Session. */
export interface SessionSourceContext {
  channel: 'lark';
  chat: { id: string; name: string; type: 'group' | 'p2p'; url: string };
  topic?: { id: string; title: string; url: string };
  initiator?: { id: string; name: string; type?: 'user' | 'bot' };
  originAvailable: boolean;
}

export interface StartSessionInput { nativeForkSessionId?: string; agentId: string; cwd?: string; model?: string; codexProfile?: string; reasoningEffort?: string; permissionMode?: PermissionMode; source?: string; sourceId?: string; workspaceMode?: import('./workspace.js').WorkspaceMode; fallbackToShared?: boolean }
export interface SendInput { prompt: string }
export interface AgentCapabilities { protocol: Exclude<Protocol, 'auto'>; available: boolean; detail?: string; pause: boolean; resume: boolean }

export { RuntimeError } from './runtime-error.js';

export interface AgentRepository {
  list(): Promise<AgentConfig[]>;
  get(id: string): Promise<AgentConfig | undefined>;
  save(agent: AgentConfig): Promise<void>;
  delete(id: string): Promise<void>;
}
export interface SessionRepository {
  list(): Promise<Session[]>;
  get(id: string): Promise<Session | undefined>;
  save(session: Session): Promise<void>;
}
export const installationOwnerTaskActor = 'installation_owner';
export interface PromptPart {
  kind: 'host_rules' | 'dynamic_context' | 'skill' | 'user_request' | 'reference' | 'memory' | 'collaboration_artifact';
  sourceId?: string;
  version?: string;
  digest?: string;
  trustScope: string;
  content: string;
  complete?: boolean;
  /** Wrappers preserve each occurrence's attribution and coverage when the body is shared. */
  prefix?: string;
  suffix?: string;
}
/** Session-fixed prompt text a terminal Agent can receive once, at launch, as its system prompt. digest is promptDigest(content). */
export interface SessionPromptBlock { kind: string; digest: string; content: string }
/** One rendered slice of an assembled prompt; concatenating every text yields the prompt. fixed marks a session-fixed block. */
export interface PromptSegment { text: string; fixed?: { kind: string; digest: string } }
export interface PromptSourceDiagnostics {
  templateVersion: string;
  beforeChars: number;
  afterChars: number;
  deduplicatedParts: number;
  fallbackReason?: string;
  parts: Array<{ kind: PromptPart['kind']; chars: number; sha256: string; sourceIdDigest?: string; versionDigest?: string; complete: boolean }>;
}
export interface TaskExecutionContext {
  /** Trusted channel actor captured at enqueue time; activated only when this task runs. */
  actorId?: string;
  /** 实际发送给 Agent 的 prompt；可能包含来源通道补充的上下文。 */
  agentPrompt: string;
  /** Installation policy and immutable source snapshots selected at task acceptance. */
  promptPolicyVersion?: 'legacy-v1' | 'optimized-v1';
  promptParts?: PromptPart[];
  promptDiagnostics?: PromptSourceDiagnostics;
  /** Channel policy captured at acceptance; absent means no proactive compaction. */
  idleCompactHours?: number;
  /** Metadata for the immutable Skill content already included in agentPrompt. */
  skillDeliveries?: SkillDeliveryMetadata[];
  riskPolicy?: ToolRiskPolicy;
  /** Original turn's output boundary; never exposed in public task responses. */
  recovery?: import('./driver.js').DriverTurnRecovery;
}
export interface SkillDeliveryMetadata {
  ref?: string;
  status?: 'included' | 'replaced';
  required?: boolean;
  resources?: Array<{ path: string; digest: string }>;
  binding?: { id: string; revision: number };
  name: string;
  path: string;
  source: 'workspace' | 'user' | 'plugin';
  digest: string;
  mode: 'prompt';
}
export interface TaskRecord {
  revision?: number;
  digestVersion?: 'v1' | 'legacy_unverifiable';
  currentAttemptId?: string;
  id: string;
  sessionId: string;
  prompt: string;
  status: string;
  executionContext?: TaskExecutionContext;
  createdAt: string;
  updatedAt: string;
  /** 中断操作者的通道身份（如飞书 open_id）；与任务发起人 executionContext.actorId 语义不同，仅在被中断时落库。 */
  interruptedByActor?: string;
  /** 内部队列排序序号，仅对 status=queued 有序排列，不向 PublicTaskRecord 暴露。 */
  queuePosition?: number;
}
export type PublicTaskRecord = Omit<TaskRecord, 'executionContext' | 'queuePosition'> & { skillDeliveries?: SkillDeliveryMetadata[] };
export interface RunSummary {
  sessionId: string;
  taskId: string;
  prompt: string;
  status: TaskRecord['status'];
  queuedCount: number;
  updatedAt: string;
}
export interface TaskRepository {
  listRunSummaries?(): Promise<RunSummary[]>;
  save(task: TaskRecord): Promise<void>;
  listBySession(sessionId: string): Promise<TaskRecord[]>;
  getInboxTasks?(sessionId: string): Promise<Array<Pick<TaskRecord, 'id' | 'sessionId' | 'prompt' | 'status' | 'createdAt' | 'updatedAt'>>>;
  /** Last two receipts, oldest first; same-time receipts retain storage insertion order. */
  listRecentBySession?(sessionId: string): Promise<TaskRecord[]>;
  /** Last receipt references for the requested sessions, or for every session if omitted. */
  listLatestPerSession?(sessionIds?: readonly string[]): Promise<Array<Pick<TaskRecord, 'id' | 'sessionId' | 'createdAt'>>>;
  get?(id: string): Promise<TaskRecord | undefined>;
  create?(task: TaskRecord): Promise<boolean>;
  enqueue?(task: TaskRecord, position: 'front' | 'back'): Promise<{ task: TaskRecord; created: boolean }>;
  promoteQueued?(sessionId: string, taskId: string): Promise<TaskRecord | undefined>;
  listQueued?(sessionId: string): Promise<TaskRecord[]>;
}
export interface EventWindowOptions {
  afterSequence?: number;
  beforeSequence?: number;
  limit?: number;
  direction?: 'forward' | 'backward';
}
export interface EventRepository {
  listHistoryOutline?(sessionId: string, query?: import('./history.js').HistoryOutlineQuery): Promise<import('./history.js').HistoryOutline>;
  /** Summaries of the completed turns inside `from..through`. */
  listHistoryTurns?(sessionId: string, from: number, through: number): Promise<import('./history.js').HistoryTurnSummary[]>;
  highWaterMark(sessionId: string): number;
  append(event: AgentEvent): Promise<void>;
  list(sessionId: string, afterSequence?: number): Promise<AgentEvent[]>;
  /** Only the external task-detail conversation projection; unrelated event consumers keep list/listWindow. */
  listTaskConversation?(sessionId: string): Promise<TaskConversationEvent[]>;
  listRecent(sessionId: string, limit: number): Promise<AgentEvent[]>;
  hasPermissionRequest(sessionId: string, nativeId: string): Promise<boolean>;
  getLatestPermissionRequest(sessionId: string, taskId: string, nativeId: string): Promise<AgentEvent | undefined>;
  getDeferredConfirmationId(sessionId: string, taskId: string): Promise<string | undefined>;
  /** Latest context and each quota window, independent of the timeline window. */
  listLatestUsage?(sessionId: string): Promise<AgentEvent[]>;
  /** 一次查询取出每个会话最近一条带有效 `used` 的用量事件（只含会话、时间和数据，不含原始载荷）；没有用量事件的会话不返回。 */
  listLatestContexts?(): Promise<Array<{ sessionId: string; timestamp: string; data: { used?: unknown; size?: unknown } }>>;
  /** 有硬上限的游标窗口；无论查询方向如何，结果均按 sequence 升序。 */
  listWindow(sessionId: string, options?: EventWindowOptions): Promise<AgentEvent[]>;
}
export type BotProjectionTransaction = FoundationTransactionContext & Pick<import('./group-policy.js').GroupPolicyTransactionContext, 'config' | 'channelBotPolicies'>;

export interface ConfigRepository {
  readonly databasePath?: string;
  /** Optional synchronous lookup for consumers whose live read contract is synchronous. */
  getSync?(key: string): string | undefined;
  /** Indexed JSON discriminator lookup; source rows remain authoritative. */
  listByJsonField?(prefix: string, filter: { field: 'status' | 'runStatus' | 'delivery.status' | 'sessionId' | 'scheduleId' | 'state'; values: string[]; scheduleId?: string; sessionId?: string }): Promise<Array<{ key: string; value: string }>>;
  /** Read only the named JSON paths (dot-separated, absent → undefined) of each row, ordered by key; full values never leave SQLite. `fields` is undefined for a row that is not valid JSON; a null filter value selects rows missing the field (including invalid JSON). */
  listJsonFields?(prefix: string, paths: readonly string[], filter?: { field: 'state' | 'disposition.reason'; values: Array<string | null> }): Promise<Array<{ key: string; fields: Record<string, unknown> | undefined }>>;
  /** 飞书去向列表：已忽略且未被群参与处理/回复的入站记录，receivedAt 不早于 since，按时间倒序走索引取最近 limit 条，只读 paths。 */
  listRecentIgnoredLarkInbox?(input: { appId?: string; since: string; chatId?: string; limit: number; paths: readonly string[] }): Promise<Array<{ key: string; fields: Record<string, unknown> | undefined }>>;
  /**
   * 一个飞书机器人的已忽略入站记录：其他机器人的消息和其余消息各自删掉 receivedAt 早于 receivedBefore 的、并各自只留最近 keep 条；
   * bodyExpiresAt 早于 now 的记录正文换成摘要（snippet）。只动 state=ignored 的行，走索引，在存储里一次完成。
   */
  pruneIgnoredLarkInbox?(appId: string, options: { receivedBefore: string; keep: number; now: string }): Promise<{ removed: number; slimmed: number }>;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  compareAndSet?(key: string, expected: string | undefined, value: string): Promise<boolean>;
  /** Atomically check config values and apply all writes, or change nothing. */
  compareAndSetBatch?(checks: Array<{ key: string; expected: string | undefined }>, writes: Array<{ key: string; value: string }>, project?: (tx: BotProjectionTransaction) => void): Promise<boolean>;
  /** Atomically CAS a channel mapping and its accompanying config records. */
  compareAndSetMappingAndConfig?(mapping: { id: string; expected: string; extra: string },
    checks: Array<{ key: string; expected: string | undefined }>, writes: Array<{ key: string; value: string }>): Promise<boolean>;
  /** CAS 删除已恢复巡检记录、state=ignored 飞书 Inbox 记录或 bot_prompt_version/pending/ 准备快照；其他配置键不可删除。 */
  remove?(key: string, expected: string): Promise<boolean>;
  list?(prefix: string): Promise<Array<{ key: string; value: string }>>;
}
export interface ChannelMapping { id: string; channel: string; externalId: string; sessionId: string; extra?: string | null; createdAt: string }
export interface ChannelMappingRepository {
  get(channel: string, externalId: string): Promise<ChannelMapping | undefined>;
  list(channel: string): Promise<ChannelMapping[]>;
  save(mapping: ChannelMapping): Promise<void>;
  compareAndSetExtra(id: string, expectedExtra: string | null | undefined, extra: string): Promise<boolean>;
}
export interface ArtifactRepository {
  ensureLocalProject(cwd: string): Promise<void>;
  saveToolCall(sessionId: string, data: ToolCallData): Promise<void>;
  savePermission(sessionId: string, data: PermissionRequestData): Promise<void>;
  saveError(sessionId: string, message: string, details?: unknown): Promise<void>;
}

export interface SecretRefRepository {
  list(): Promise<SecretRefMetadata[]>;
  get(id: string): Promise<SecretRefMetadata | undefined>;
  create(input: CreateSecretRefInput): Promise<SecretRefMetadata>;
  update(id: string, input: UpdateSecretRefInput): Promise<SecretRefMetadata>;
  remove(id: string, expectedRevision: number): Promise<SecretRefMetadata>;
}

export interface ChannelBotFoundationRepository {
  list(): Promise<ChannelBotFoundation[]>;
  get(id: string): Promise<ChannelBotFoundation | undefined>;
  create(input: CreateChannelBotInput): Promise<ChannelBotFoundation>;
  update(id: string, input: UpdateChannelBotInput): Promise<ChannelBotFoundation>;
  readiness(id: string): Promise<ChannelBotFoundationReadiness>;
}

/** Synchronous by design so better-sqlite3 can keep one transaction open. */
export interface FoundationTransactionContext {
  secretRefs: {
    get(id: string): SecretRefMetadata | undefined;
    create(input: CreateSecretRefInput): SecretRefMetadata;
    update(id: string, input: UpdateSecretRefInput): SecretRefMetadata;
    remove(id: string, expectedRevision: number): SecretRefMetadata;
  };
  channelBots: {
    get(id: string): ChannelBotFoundation | undefined;
    getByAppId(appId: string): ChannelBotFoundation | undefined;
    create(input: CreateChannelBotInput): ChannelBotFoundation;
    update(id: string, input: UpdateChannelBotInput): ChannelBotFoundation;
  };
}

export type FoundationEntityKind = 'secret_ref' | 'channel_bot';
export type FoundationRollbackResult =
  | { entityKind: FoundationEntityKind; entityId: string; action: 'restored'; revision: number }
  | { entityKind: FoundationEntityKind; entityId: string; action: 'deleted'; deletedRevision: number };

export interface FoundationRepository {
  transact<T>(work: (repositories: FoundationTransactionContext) => T): Promise<T>;
  rollbackLast(entityKind: FoundationEntityKind, entityId: string, expectedRevision: number): Promise<FoundationRollbackResult>;
}

/** 一次保留期清理的结果：清空内容的终端帧数，以及删除的状态快照、工具调用镜像和实体修订行数。 */
export interface HistoryRetentionResult { terminalFrames: number; sessionStateCommands: number; toolCalls: number; entityVersions: number }

export interface ConfigReader {
  get(key: string): string | undefined;
  list(prefix: string, options?: { ignoreAsciiCase: boolean }): Array<{ key: string; value: string }>;
}

export interface RepositoryBundle {
  readonly configReader: ConfigReader;
  transaction<T>(work: (tx: Pick<import('./group-policy.js').GroupPolicyTransactionContext, 'config'>) => T): T;
  matters?: import('./matters.js').MatterRepository;
  /** 按工作区记住的审批规则；内存仓储与旧测试替身可以不提供，此时不出现「本工作区允许」。 */
  workspaceApprovalRules?: import('./workspace-approval-rules.js').WorkspaceApprovalRuleRepository;
  pluginResults: import('./plugin-results.js').PluginResultRepository;
  workItems: {
    listScheduledIds(): Promise<string[]>;
    listByParent(parentSessionId: string): Promise<Array<{ key: string; value: string }>>;
    findByChildSession(sessionId: string): Promise<string | undefined>;
    countActiveSteps(): Promise<number>;
  };
  memoryJobs: import('./memory-jobs.js').MemoryJobRepository;
  collaboration: import('./collaboration.js').CollaborationRepository;
  ciWebhook: import('./ci-webhook.js').CiWebhookRepository;
  usage: import('./usage.js').UsageLedgerRepository;
  /** 历史数据保留期清理；分批执行，只动已结束任务的数据。 */
  retention: { prune(options?: { now?: number; signal?: AbortSignal }): Promise<HistoryRetentionResult> };
  control: import('./database-control.js').DatabaseControl;
  execution: import('./task-execution.js').ExecutionRepository;
  agents: AgentRepository;
  sessions: SessionRepository;
  tasks: TaskRepository;
  events: EventRepository;
  config: ConfigRepository;
  channelMappings: ChannelMappingRepository;
  artifacts: ArtifactRepository;
  secretRefs: SecretRefRepository;
  channelBots: ChannelBotFoundationRepository;
  foundation: FoundationRepository;
  groupBindings: import('./group-policy.js').GroupBindingRepository;
  channelBotPolicies: import('./group-policy.js').ChannelBotGroupPolicyRepository;
  remoteChatFacts: import('./group-policy.js').RemoteChatFactRepository;
  remoteIdentityFacts: import('./group-policy.js').RemoteIdentityFactRepository;
  remoteFacts: import('./group-policy.js').RemoteFactRepository;
  roleAssignments: import('./group-policy.js').RoleAssignmentRepository;
  groupPolicy: import('./group-policy.js').GroupPolicyRepository;
  scheduleDefinitions: import('./schedule-foundation.js').ScheduleDefinitionRepository;
  scheduleGenerations: import('./schedule-foundation.js').ScheduleGenerationRepository;
  scheduleOccurrences: import('./schedule-foundation.js').ScheduleOccurrenceRepository;
  scheduleWatermarks: import('./schedule-foundation.js').ScheduleWatermarkRepository;
  scheduleLeases: import('./schedule-foundation.js').ScheduleLeaseRepository;
  archivedHammerIntegrations: import('./schedule-foundation.js').ArchivedHammerIntegrationRepository;
  insight: import('./session-insight-repository.js').SessionInsightRepository;
  close(): void;
}

export const now = () => new Date().toISOString();
export const makeId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;

export * from './driver.js';
export * from './group-policy.js';
export * from './schedule-foundation.js';
export * from './workspace.js';
export * from './workspace-organization.js';
export * from './verification.js';

export * from './session-automation.js';
export * from './pull-requests.js';
export * from './inbox.js';
export * from './work-items.js';

export * from './permission-display.js';
export * from './credential-redaction.js';
export * from './agent-command-approval.js';
export * from './workspace-approval-rules.js';
export * from './remote-approval.js';
export * from './cli-capabilities.js';
export * from './agent-model-service.js';

export * from './database-control.js';

export * from './task-execution.js';

export * from './lark-config.js';
export * from './bot-setting-fields.js';

export * from './driver-resources.js';

export * from './collaboration.js';
export * from './ci-webhook.js';
export * from './usage.js';

export * from './execution-recovery.js';

export * from './session-name.js';
export * from './background-kinds.js';
export * from './session-kinds.js';
export * from './session-notice-template.js';
export * from './lark-source-id.js';
export type { LarkAppCreationJob } from './lark-app-creation.js';

export * from './session-usage.js';

export * from './memory-jobs.js';
export * from './session-insight.js';
export * from './session-insight-repository.js';
export * from './plugins.js';
export * from './scenarios.js';

export * from './plugin-tools.js';
export * from './action-transition.js';
export * from './plugin-bindings.js';

export * from './event-content.js';

export type { ConfigurationField, ConfigurationSection, ConfigurationExplanation } from './configuration-explanation.js';
export type { ArtifactSnapshot, ArtifactSnapshotReference, ArtifactSnapshotPreview } from './history.js';

export * from './matters.js';
export * from './proc-stat.js';

export { runtimeStateKeys } from './runtime-state-keys.js';
export * from './plan.js';
export * from './browser-auth.js';
export * from './skills.js';
export * from './turn-diff.js';

export type * from './driver-provider.js';
