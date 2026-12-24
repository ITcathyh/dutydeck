import type { PermissionMode } from './configuration-primitives.js';
import type { Protocol } from './agent-config.js';

export const sessionStates = ['created', 'starting', 'idle', 'thinking', 'running_tool', 'waiting_for_permission', 'interrupting', 'interrupted', 'completed', 'failed', 'stopped'] as const;
export type SessionState = (typeof sessionStates)[number];
export const eventTypes = ['text', 'thinking', 'tool_call', 'tool_result', 'permission_request', 'status', 'error', 'completed', 'task', 'raw_terminal'] as const;
export type EventType = (typeof eventTypes)[number];
/** A native background task's later answer: a run-level event outside any turn's result. */
export const BACKGROUND_FOLLOWUP = 'background_followup';
export const isBackgroundFollowup = (event: { data?: unknown }) =>
  (event.data as { origin?: unknown } | undefined)?.origin === BACKGROUND_FOLLOWUP;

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
  operation?: { source: 'acp_tool_call' | 'claude_permission_hook'; kind?: string; cwd?: string; resource?: string; resourceCount?: number; command?: string; commandExact?: true;
    /** 首次提取展示字段时记录。旧请求没有此证据，只能拒绝。 */
    disclosure?: 'complete' | 'credentials' | 'truncated' | 'missing' | 'unsupported' | 'hidden' };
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
  /** 权限档案与类别确认规则；与上面的高危名单各自独立生效，完全信任和已授权的人也受它约束。 */
  boundary?: import('./role-boundary.js').RoleBoundary;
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
export interface StartSessionInput { nativeForkSessionId?: string; agentId: string; cwd?: string; model?: string; codexProfile?: string; reasoningEffort?: string; permissionMode?: PermissionMode; source?: string; sourceId?: string; workspaceMode?: import('./workspace.js').WorkspaceMode; fallbackToShared?: boolean;
  /** 受管 worktree 固定从这个提交建出；只有内部编排入口采用，公开启动忽略。 */
  workspaceBaseline?: string }
export interface SendInput { prompt: string }
export interface AgentCapabilities { protocol: Exclude<Protocol, 'auto'>; available: boolean; detail?: string; pause: boolean; resume: boolean }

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
/** One rendered slice of an assembled prompt; concatenating every text yields the prompt. fixed marks a session-fixed block.
 * role: 'request' is what the user (or the handed-over step) asks for; 'data' is quoted material written by others, never instructions. */
export interface PromptSegment { text: string; fixed?: { kind: string; digest: string }; role?: 'request' | 'data' }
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
export type DeferredQuestionStatus = 'awaiting_answer' | 'answer_received' | 'continued' | 'expired' | 'closed';
/** 飞书持久确认没人点的时限；升级前登记的记录没有截止时间，按发卡时间加上它推算。 */
export const larkConfirmationTimeoutMs = 24 * 60 * 60_000;
export const deferredQuestionLabels: Record<DeferredQuestionStatus, string> = {
  awaiting_answer: '待答复',
  answer_received: '已收到答复',
  continued: '已继续',
  expired: '已过期',
  closed: '提问已结束'
};
export type PublicTaskRecord = Omit<TaskRecord, 'executionContext' | 'queuePosition'> & {
  skillDeliveries?: SkillDeliveryMetadata[];
  deferredQuestionStatus?: DeferredQuestionStatus;
};
export interface RunSummary {
  sessionId: string;
  taskId: string;
  prompt: string;
  status: TaskRecord['status'];
  queuedCount: number;
  updatedAt: string;
  /** 最近一次带最终答复的已完成轮次；未读标记按它的事件序号推进。 */
  result?: { taskId: string; attemptId?: string; sequence: number; at: string };
  /** 最近一轮最终答复的第一句；该轮之后有失败、中断或正在执行的轮次时不带。 */
  answerExcerpt?: string;
  /** 正在等用户回答的提问的第一句。 */
  questionExcerpt?: string;
}
/** 存储层挑出的正文行：已去 Markdown 标记并按通用规则脱敏，还没按服务端持有的凭据脱敏；只在服务端内部使用，接口返回前换成摘录。 */
export interface RunSummaryRecord extends RunSummary { answerLine?: string; questionLine?: string }

export interface EventWindowOptions {
  afterSequence?: number;
  beforeSequence?: number;
  limit?: number;
  direction?: 'forward' | 'backward';
}

export interface ChannelMapping { id: string; channel: string; externalId: string; sessionId: string; extra?: string | null; createdAt: string }

/** 一次保留期清理的结果：清空内容的终端帧数，以及删除的状态快照、工具调用镜像和实体修订行数。 */
export interface HistoryRetentionResult { terminalFrames: number; sessionStateCommands: number; toolCalls: number; entityVersions: number }
