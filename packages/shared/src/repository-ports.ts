import type { AgentConfig } from './agent-config.js';
import type { ToolCallData, PermissionRequestData, AgentEvent, TaskConversationEvent, Session, TaskRecord, RunSummaryRecord, EventWindowOptions, ChannelMapping, HistoryRetentionResult } from './session-model.js';
import type { SecretRefMetadata, CreateSecretRefInput, UpdateSecretRefInput, ChannelBotFoundation, CreateChannelBotInput, UpdateChannelBotInput, ChannelBotFoundationReadiness } from './foundation-types.js';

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

export type QueueTaskState = Pick<TaskRecord, 'id' | 'status' | 'currentAttemptId'>;

export interface TaskRepository {
  listRunSummaries?(): Promise<RunSummaryRecord[]>;
  save(task: TaskRecord): Promise<void>;
  listBySession(sessionId: string): Promise<TaskRecord[]>;
  /** Latest update of a previous completed, interrupted or failed task, in milliseconds as parsed by Date.parse. */
  getPreviousTaskActivity?(sessionId: string, taskId: string): Promise<number>;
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
  /** Queued and running tasks in receipt order, including the requested task even if it just finished. */
  listQueueTaskStates?(sessionId: string, taskId?: string): Promise<QueueTaskState[]>;
  /** Queued prompts in receipt order, including storage insertion order for equal creation times. */
  listQueuedPrompts?(sessionId: string): Promise<Array<Pick<TaskRecord, 'id' | 'prompt'> & { firstQueuedAt?: string }>>;
}

export interface RecentEventExpansion {
  /** Read successively doubled windows up to maxLimit, keeping the whole window containing the first match. */
  maxLimit: number;
  until(event: AgentEvent): boolean;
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
  listRecent(sessionId: string, limit: number, expand?: RecentEventExpansion): Promise<AgentEvent[]>;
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
  listByJsonField?(prefix: string, filter: { field: 'status' | 'runStatus' | 'delivery.status' | 'sessionId' | 'scheduleId' | 'state' | 'taskId'; values: string[]; scheduleId?: string; sessionId?: string }): Promise<Array<{ key: string; value: string }>>;
  /** Pending ask candidates ordered by config key. Callers still verify that the waiter is live. */
  listPendingLarkAsks?(appId: string, sessionId?: string): Promise<Array<{ key: string; value: string }>>;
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
  /** CAS 删除已恢复巡检记录、state=ignored 飞书 Inbox 记录、待办巡检的提醒记录与旧卡片，或 bot_prompt_version/pending/ 准备快照；其他配置键不可删除。 */
  remove?(key: string, expected: string): Promise<boolean>;
  list?(prefix: string): Promise<Array<{ key: string; value: string }>>;
}

export interface ChannelMappingRepository {
  get(channel: string, externalId: string): Promise<ChannelMapping | undefined>;
  /** SQLite returns a session's mappings by externalId. Unscoped reads retain their existing database order. */
  list(channel: string, sessionId?: string): Promise<ChannelMapping[]>;
  /** Stop at the first matching request in a chat and time window. The caller validates the stored mapping. */
  someLarkRequestCandidate?(input: { channel: string; chatId: string; senderOpenId: string; startedAt: number; windowMs: number },
    matches: (mapping: Pick<ChannelMapping, 'externalId' | 'extra'>) => boolean): Promise<boolean>;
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
  conclusions: import('./conclusions.js').ConclusionRepository;
  teamMemory: import('./team-memory.js').TeamMemoryRepository;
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
