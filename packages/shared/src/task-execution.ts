import { z } from 'zod';
import { permissionModes } from './configuration-primitives.js';
import type { AgentEvent, EventWindowOptions, Session, TaskExecutionContext, TaskRecord } from './session-model.js';
import type { RuntimeControlClaim } from './database-control.js';
import type { DriverTurnRecovery } from './driver.js';
import { nativeContextExpectedSchema, nativeContextRefSchema, resourceOperationScopeSchema, type ResourceOperationScope, type NativeContextExpected, type NativeContextIdentity, type NativeContextRef, type NativeContextSelection, type NativeContextBinding, type NativeContextReplacement } from './driver-resources.js';

export const taskStatuses = ['queued', 'running', 'reconcile_required', 'completed', 'failed', 'interrupted', 'cancelled'] as const;
export type TaskStatus = typeof taskStatuses[number];
/** Statuses after which a task never runs again. `reconcile_required` is not terminal: its outcome is still unknown. */
export const terminalTaskStatuses = ['completed', 'failed', 'interrupted', 'cancelled'] as const satisfies readonly TaskStatus[];
export function isTerminalTaskStatus(status: string | null | undefined): status is typeof terminalTaskStatuses[number] {
  return (terminalTaskStatuses as readonly string[]).includes(status ?? '');
}
export const attemptStates = ['preparing', 'active', 'suspended', 'reconcile_required', 'legacy_unresolved', 'settled'] as const;
export type AttemptState = typeof attemptStates[number];
export type SubmissionState = 'not_submitted' | 'intent_recorded' | 'acknowledged' | 'legacy_unknown';
export type AttemptOutcome = 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'unknown';
/** Host-owned durable handoff; driver-generated status events cannot impersonate it. */
export function deferredConfirmationId(events: AgentEvent[], taskId: string): string | undefined {
  const event = events.find(item => item.taskId === taskId && item.type === 'status' && item.attemptId && item.id === `deferred:${item.attemptId}`);
  const data = event?.data as { state?: string; askId?: string } | undefined;
  return data?.state === 'confirmation_deferred' && typeof data.askId === 'string' ? data.askId : undefined;
}
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** Reject lossy JSON coercion, accessors, cycles, sparse arrays and non-plain objects. */
export function canonicalExecutionJson(value: unknown): string {
  const seen = new Set<object>();
  const visit = (item: unknown): string => {
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (!item || typeof item !== 'object' || seen.has(item)) throw new Error('EXECUTION_INVALID_JSON');
    seen.add(item);
    try {
      if (Array.isArray(item)) {
        if (Object.getPrototypeOf(item) !== Array.prototype || Reflect.ownKeys(item).length !== item.length + 1) throw new Error('EXECUTION_INVALID_JSON');
        const values: string[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          if (!descriptor || !('value' in descriptor)) throw new Error('EXECUTION_INVALID_JSON');
          values.push(visit(descriptor.value));
        }
        return '[' + values.join(',') + ']';
      }
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error('EXECUTION_INVALID_JSON');
      if (Object.getOwnPropertySymbols(item).length) throw new Error('EXECUTION_INVALID_JSON');
      if (Object.getOwnPropertyNames(item).length !== Object.keys(item).length) throw new Error('EXECUTION_INVALID_JSON');
      const fields = Object.keys(item).sort().map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!('value' in descriptor)) throw new Error('EXECUTION_INVALID_JSON');
        return `${JSON.stringify(key)}:${visit(descriptor.value)}`;
      });
      return '{' + fields.join(',') + '}';
    } finally { seen.delete(item); }
  };
  return visit(value);
}
export const executionJsonSchema = z.custom<JsonValue>(value => { try { canonicalExecutionJson(value); return true; } catch { return false; } });
const id = z.string().min(1).max(1024);
export const executionDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const executionActorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('installation_owner'), id: z.literal('installation_owner') }).strict(),
  z.object({ kind: z.literal('channel'), id, appId: id }).strict(),
  z.object({ kind: z.literal('unspecified') }).strict()
]);
export type ExecutionActor = z.infer<typeof executionActorSchema>;
export const taskRequestV1Schema = z.object({
  version: z.literal(1), namespace: z.enum(['runtime', 'lark', 'work_item', 'automation', 'schedule']), key: id, sessionId: id,
  actor: executionActorSchema, prompt: z.string(), mode: z.enum(['queue', 'interrupt']), skills: z.array(id),
  options: z.object({ model: id.optional(), reasoningEffort: id.optional(), permissionMode: z.enum(permissionModes).optional() }).strict(),
  sources: z.array(z.object({ kind: id, id, version: id.optional(), digest: id.optional() }).strict()), sourcePayload: executionJsonSchema
}).strict();
export type TaskRequestV1 = z.infer<typeof taskRequestV1Schema>;
export interface AcceptedTaskInputV1 {
  version: 1; prompt: string; executionContext: TaskExecutionContext;
  contentSources: Array<{ kind: string; id: string; version?: string; digest: string }>;
  digest: string;
}
const recoverySchema = z.object({ kind: z.literal('pty-jsonl-v1'), turnId: id, transcript: z.object({ path: id.optional(), offset: z.number().int().nonnegative() }).strict() }).strict();
export const promptPartSchema = z.object({
  kind: z.enum(['host_rules', 'dynamic_context', 'skill', 'user_request', 'reference', 'memory', 'collaboration_artifact']),
  sourceId: id.optional(), version: id.optional(), digest: executionDigestSchema.optional(), trustScope: id,
  content: z.string(), complete: z.boolean().optional(), prefix: z.string().optional(), suffix: z.string().optional()
}).strict();
const promptDiagnosticsSchema = z.object({
  templateVersion: id, beforeChars: z.number().int().nonnegative().safe(), afterChars: z.number().int().nonnegative().safe(),
  deduplicatedParts: z.number().int().nonnegative().safe(), fallbackReason: id.optional(),
  parts: z.array(z.object({ kind: promptPartSchema.shape.kind, chars: z.number().int().nonnegative().safe(), sha256: executionDigestSchema,
    sourceIdDigest: executionDigestSchema.optional(), versionDigest: executionDigestSchema.optional(), complete: z.boolean() }).strict())
}).strict();
export const acceptedTaskInputV1Schema = z.object({
  version: z.literal(1), prompt: z.string(),
  executionContext: z.object({ actorId: id.optional(), agentPrompt: z.string(), idleCompactHours: z.number().positive().optional(),
    skillDeliveries: z.array(z.object({ name: id, path: id, source: z.enum(['workspace', 'user', 'plugin']), digest: id, mode: z.literal('prompt'), ref: id.optional(), status: z.enum(['included', 'replaced']).optional(), required: z.boolean().optional(), binding: z.object({ id, revision: z.number().int().positive() }).strict().optional(), resources: z.array(z.object({ path: id, digest: id }).strict()).max(16).optional() }).strict()).optional(),
    riskPolicy: z.object({ approvalRequestId: id.optional(), enabled: z.boolean(), authorized: z.boolean(), pattern: z.string(), actorEmail: z.string().optional(), reason: z.string().optional() }).strict().optional(),
    recovery: recoverySchema.optional(),
    promptPolicyVersion: z.enum(['legacy-v1', 'optimized-v1']).optional(),
    promptParts: z.array(promptPartSchema).optional(), promptDiagnostics: promptDiagnosticsSchema.optional()
  }).strict(),
  contentSources: z.array(z.object({ kind: id, id, version: id.optional(), digest: executionDigestSchema }).strict()), digest: executionDigestSchema
}).strict();
export const taskExecutionOptionsSchema = z.object({
  model: id.optional(), reasoningEffort: id.optional(),
  permissionMode: z.enum(permissionModes)
}).strict();
export type TaskExecutionOptions = z.infer<typeof taskExecutionOptionsSchema>;
export interface AcceptedTaskInputV2 extends Omit<AcceptedTaskInputV1, 'version'> {
  version: 2;
  executionOptions: TaskExecutionOptions;
}
export type AcceptedTaskInput = AcceptedTaskInputV1 | AcceptedTaskInputV2;
export const acceptedTaskInputV2Schema = acceptedTaskInputV1Schema.extend({ version: z.literal(2), executionOptions: taskExecutionOptionsSchema });
export const acceptedTaskInputSchema = z.discriminatedUnion('version', [acceptedTaskInputV1Schema, acceptedTaskInputV2Schema]);
export const taskAdmissionV1Schema = executionJsonSchema.pipe(z.discriminatedUnion('kind', [
  z.object({ version: z.literal(1), kind: z.literal('canonical'), taskIdVersion: z.literal('v1'), taskId: id, request: taskRequestV1Schema }).strict(),
  z.object({ version: z.literal(1), kind: z.literal('legacy_partial'), taskIdVersion: z.enum(['legacy', 'v1']), taskId: id, request: taskRequestV1Schema.optional() }).strict()
]));
export type TaskAdmissionV1 = z.infer<typeof taskAdmissionV1Schema>;
export const attemptResultV1Schema = executionJsonSchema.pipe(z.object({
  version: z.literal(1), taskId: id, attemptId: id, settlementId: id, throughSequence: z.number().int().positive().safe(),
  outcome: z.enum(['completed', 'failed', 'interrupted', 'cancelled']),
  output: z.object({ text: z.string(), digest: executionDigestSchema }).strict()
}).strict());
export type AttemptResultV1 = z.infer<typeof attemptResultV1Schema>;
export interface AttemptRef { taskId: string; attemptId: string }
export interface SessionFence { sessionId: string; runId: string }
export interface AttemptFence extends SessionFence, AttemptRef { expectedRevision: number }
export interface ExecutionController { accessId: string; instanceId: string; generation: number }
export interface ResourceRef { resourceId: string; identityId: string }
export interface ResourceCheckRef { resourceId: string; expectedRevision: number; observationId: string }
export interface SubmissionIntent {
  submissionId: string; inputDigest: string; resourceRefs: ResourceRef[];
  recovery?: DriverTurnRecovery; authorizationRefs: string[];
  nativeContextRef?: NativeContextRef; contextProofId?: string; driverInstanceId?: string;
}
export interface SubmissionReceipt { submissionId: string; kind: 'provider_accepted'; provider: string; receiptRef: string; digest: string }
export interface RecoveryDecisionInput {
  decisionId: string; actor: ExecutionActor; action: 'cancel' | 'confirm_result' | 'retry';
  evidenceRefs: string[]; resourceChecks: ResourceCheckRef[]; allowDuplicateEffects?: boolean;
}
export type SettlementEvidence =
  | { kind: 'driver_result'; submissionId: string; outcome: 'completed' | 'failed' | 'interrupted' | 'cancelled'; outputDigest: string; stopReason: string; complete: true }
  /** submissionId：记过提交意图、但驱动确认 prompt 没写入（PROMPT_NOT_WRITTEN）时指向那次意图。 */
  | { kind: 'not_submitted'; outcome: 'failed' | 'cancelled'; reason: string; submissionId?: string }
  | { kind: 'manual'; outcome: AttemptOutcome; decision: RecoveryDecisionInput; verifiedOutput?: { eventId: string; digest: string } };
export interface ReconcileReason { reasonId: string; code: string; evidenceRefs: string[] }
export type RecoveryEvidence =
  | { kind: 'unsubmitted_preparation'; decisionId: string; safeResources: ResourceCheckRef[] }
  | { kind: 'original_turn'; decisionId: string; submissionId: string; recovery: DriverTurnRecovery; resources: ResourceCheckRef[]; attached: boolean };
export interface TaskAttempt extends AttemptRef, SessionFence {
  number: number; revision: number; state: AttemptState; submissionState: SubmissionState;
  controller: ExecutionController; recoveryControllers: Array<{ controller: ExecutionController; evidence: RecoveryEvidence }>;
  submissionController?: ExecutionController; submission?: SubmissionIntent; receipt?: SubmissionReceipt;
  settlementId?: string; outcome?: AttemptOutcome; settlement?: SettlementEvidence; reconcileReason?: ReconcileReason;
  /** Durable explanation for input that was held during daemon shutdown before CLI submission. */
  interruption?: { kind: 'daemon_shutdown'; reason: 'not_submitted'; interruptedAt: string };
  legacy?: JsonValue; createdAt: string; updatedAt: string;
  manualRetry?: { causeAttemptId: string; decisionId: string; inputDigest: string };
  automaticRetry?: { reason: 'codex_capacity'; causeAttemptId: string; ordinal: number; dueAt: string; inputDigest: string };
}
export interface ExecutionTask extends Omit<TaskRecord, 'status' | 'revision' | 'digestVersion'> {
  status: TaskStatus; revision: number; digestVersion: 'v1' | 'legacy_unverifiable'; currentAttemptId?: string;
}
export interface ExecutionBlocker { code: string; sessionId: string; taskId?: string; attemptId?: string; resourceId?: string; detail?: string }
export interface AcceptedTask { task: ExecutionTask; input?: AcceptedTaskInput; request?: TaskRequestV1; requestDigest?: string; replayValidation: 'complete' | 'legacy_partial' }
export interface CommitResult {
  task?: ExecutionTask; attempt?: TaskAttempt; session: Session; events: AgentEvent[]; replayed: boolean; blockers: ExecutionBlocker[];
  accepted?: AcceptedTask;
}
export interface QueueOperationInput {
  operationId: string; actor: ExecutionActor; interrupt: boolean;
  /** null means the caller authorized reordering only while idle. */
  expectedTarget?: AttemptRef | null;
}
/** A queued Task delivered through `_session/steering` into a submitted Attempt instead of its own turn. */
export interface SteeringOperation extends SessionFence {
  operationId: string; taskId: string; target: AttemptRef; actor: ExecutionActor; controller: ExecutionController;
  state: 'pending' | 'unknown' | 'delivered' | 'not_delivered' | 'abandoned'; revision: number;
  outcome?: 'injected' | 'startedNewTurn' | 'promptRequired' | 'unsupported';
  decisionId?: string; createdAt: string; updatedAt: string;
}
export interface SteeringOperationInput { operationId: string; actor: ExecutionActor; target: AttemptRef }
/** Only interactive Tasks can be steered: work-item, automation and schedule consumers settle through the Task's own Attempt. */
export const steerableTaskNamespace: TaskRequestV1['namespace'] = 'runtime';
export interface QueueAction extends SessionFence {
  operationId: string; source: 'accept' | 'promote' | 'interrupt'; taskId: string; actor: ExecutionActor; interrupt: boolean; target?: AttemptRef & { runId: string };
  revision: number; state: 'pending' | 'applied' | 'blocked' | 'obsolete'; evidence?: QueueActionEvidence;
}
export interface QueueActionEvidence { evidenceId: string; state: 'applied' | 'blocked' | 'obsolete'; reason: string; resourceChecks: ResourceCheckRef[] }
export type PhysicalResourceKind = 'process' | 'process_group' | 'tmux' | 'remote' | 'local_only' | 'legacy';
export interface ResourceIdentity { identityId: string; kind: PhysicalResourceKind; locator: JsonValue }
export interface ResourceObservation { observationId: string; state: 'live' | 'gone' | 'unknown'; identityId?: string; evidenceRef: string; observedAt: string }
export interface ResourceCreatorIdentity {
  host: string; boot: string; namespace: string; pid: number; start: string;
}
export interface ResourceCreationProvenance {
  protocol: 'dutydeck_driver_resources_v1'; databaseEntity: string;
  controller: ExecutionController; creator: ResourceCreatorIdentity; driverInstanceId: string;
}
export interface ResourceCreationClosure {
  closureId: string; provenanceDigest: string; expectedRevision: number;
  validator: ExecutionController;
  evidence: { version: 1; state: 'dead'; creator: ResourceCreatorIdentity; observer: ResourceCreatorIdentity; observedAt: string };
}
export interface DriverResource extends SessionFence {
  resourceId: string; parentResourceId?: string; kind: 'operation' | PhysicalResourceKind; revision: number;
  controller: ExecutionController; holder?: ExecutionController; stage: 'pending' | 'created' | 'not_created' | 'unknown';
  identity?: ResourceIdentity; observations: ResourceObservation[]; createdAt: string;
  creationProvenance?: ResourceCreationProvenance; creationClosure?: ResourceCreationClosure;
  driverInstanceId?: string; operationScope?: ResourceOperationScope;
  purpose?: 'acp_native_context'; nativeExpected?: NativeContextExpected;
  nativeBindings?: NativeContextBinding[]; nativeReplacement?: NativeContextReplacement;
}
export type SessionExecutionPatch = Partial<Pick<Session, 'state' | 'archivedAt'>> & { error?: string | null };
export interface SessionWorkspaceProof { expectedCwd: string; workspaceRevision: number; workspaceDigest: string }
export type SessionStatePatch = Pick<Session, 'state'> & { error?: string | null };
export interface ExecutionEventInput { id: string; type: AgentEvent['type']; data: JsonValue; sourceId?: string; timestamp?: string; raw?: string }
export interface TaskExecutionProjection { task: ExecutionTask; currentAttempt?: TaskAttempt; attempts: TaskAttempt[]; blockers: ExecutionBlocker[]; steering?: SteeringOperation }
/** Ephemeral adapter proof; the repository validates its current controller and resource evidence. */
export interface TaskExecutionReadContext { claim: RuntimeControlClaim; idleResources: ResourceCheckRef[] }
/**
 * inPlaceOf：接替同一会话里一条从未提交过的任务，沿用它的队列位置和入队时间。它还在排队就在同一事务里取消；
 * 已经开始、已经结束或修订号对不上时整个受理失败，两条都不变。
 */
export type QueuePlacement = 'front' | 'back' | { inPlaceOf: string; expectedRevision: number };
export interface BoundExecutionRepository {
  lookupAccepted(request: TaskRequestV1): AcceptedTask | undefined;
  acceptTask(f: SessionFence, request: TaskRequestV1, input: AcceptedTaskInputV2, position: QueuePlacement): CommitResult;
  /** Preparation hint only; claimNext remains the atomic execution authority. */
  canPrepareWorkspace(cwd: string, idleResources?: ResourceCheckRef[]): boolean;
  claimNext(f: SessionFence, idleResources?: ResourceCheckRef[], clearedApprovalTaskId?: string, ordinaryWhileWaiting?: string): CommitResult | undefined;
  promoteQueued(f: SessionFence, taskId: string, expectedTaskRevision: number, operation: QueueOperationInput): CommitResult;
  beginQueuedSteering(f: SessionFence, taskId: string, expectedTaskRevision: number, input: SteeringOperationInput, idleResources?: ResourceCheckRef[]): CommitResult;
  resolveQueuedSteering(f: SessionFence, operationId: string, controller: ExecutionController, outcome: 'injected' | 'startedNewTurn' | 'promptRequired' | 'unsupported' | 'unknown'): CommitResult;
  /** reuseOwned：资源核对按本运行时持有的驱动可复用处理（与 claimNext 开下一轮同一口径），由运行时先确认驱动空闲。 */
  confirmSteeringRecovery(f: SessionFence, input: import('./execution-recovery.js').SteeringRecoveryDecision, actor: ExecutionActor, reuseOwned?: boolean): CommitResult;
  getPendingQueueActions(f: SessionFence): QueueAction[];
  settleQueueAction(f: SessionFence, operationId: string, expectedRevision: number, evidence: QueueActionEvidence): QueueAction;
  markSubmissionPending(f: AttemptFence, input: SubmissionIntent): CommitResult;
  markSubmitted(f: AttemptFence, receipt: SubmissionReceipt): CommitResult;
  settleAttempt(f: AttemptFence, settlementId: string, evidence: SettlementEvidence): CommitResult;
  /** Atomically settle a proven capacity failure and reserve a bounded successor. */
  settleCapacityRetry(f: AttemptFence, settlementId: string, evidence: Extract<SettlementEvidence, { kind: 'driver_result' }>): CommitResult;
  cancelCapacityRetries(f: SessionFence, reason: string): CommitResult[];
  confirmAttemptRecovery(f: AttemptFence, settlementId: string, evidence: Extract<SettlementEvidence, { kind: 'manual' }>, verifiedOutputText?: string, reuseOwned?: boolean): CommitResult;
  suspendUnsubmitted(f: AttemptFence): CommitResult;
  cancelQueued(f: SessionFence, taskId: string, expectedTaskRevision: number, decision: RecoveryDecisionInput): CommitResult;
  markReconcileRequired(f: AttemptFence, reason: ReconcileReason): CommitResult;
  markOrphanedAttempt(f: AttemptFence, reason: ReconcileReason): CommitResult;
  recoverAttempt(f: AttemptFence, evidence: RecoveryEvidence): CommitResult;
  retryAttempt(f: AttemptFence, decision: RecoveryDecisionInput, safeResources: ResourceCheckRef[], reuseOwned?: boolean): CommitResult;
  appendEvent(f: SessionFence | AttemptFence, event: ExecutionEventInput): AgentEvent;
  patchSession(f: SessionFence, patch: SessionExecutionPatch): Session;
  finalizeSessionWorkspace(f: SessionFence, proof: SessionWorkspaceProof): Session;
  recordInterruptIntent(f: AttemptFence, input: { operationId: string; actor: ExecutionActor }): CommitResult & { action: QueueAction };
  patchSessionState(f: SessionFence | AttemptFence, operationId: string, patch: SessionStatePatch): CommitResult;
  createSession(session: Session): Session;
  replaceSessionRun(f: SessionFence, newRunId: string, safeResources: ResourceCheckRef[]): Session;
  beforeCreate(f: SessionFence, input: { resourceId: string; kind: DriverResource['kind']; parentResourceId?: string }): DriverResource;
  /** Reserved for Runtime's controlled driver protocol; never exposed to drivers or legacy bridges. */
  beforeControlledOperation(f: SessionFence, input: { resourceId: string; driverInstanceId: string; parentResourceId?: string; scope?: ResourceOperationScope }): DriverResource;
  reserveNativeContext(f: SessionFence, input: { resourceId: string; parentResourceId: string; expected: NativeContextExpected }): DriverResource;
  confirmRecoveredNativeContext(f: SessionFence, resourceId: string, expectedRevision: number, identity: NativeContextIdentity): NativeContextSelection;
  assertDriverSubmission(f: SessionFence, input: {taskId:string;attemptId:string;submissionId:string;driverInstanceId:string;inputDigest:string}): void;
  authorizeNativeContextControl(f: SessionFence, actor: ExecutionActor): void;
  probePhysicalResource(f: SessionFence, resourceId: string, expectedRevision: number): DriverResource;
  clearVerifiedStopBlock(f: SessionFence, expectedValue: string): boolean;
  confirmNativeContext(f: SessionFence, resourceId: string, expectedRevision: number, identity: NativeContextIdentity): NativeContextSelection;
  confirmNativeContextRestore(f: SessionFence, input: { operationId: string; context: NativeContextRef; expectedRevision: number; selectionRevision: number; proofId: string; identity: NativeContextIdentity }): NativeContextBinding;
  replaceNativeContext(f: SessionFence, decision: NativeContextReplacement): void;
  closeAbandonedCreation(f: SessionFence, resourceId: string, expectedRevision: number): DriverResource;
  spawned(f: SessionFence, resourceId: string, expectedRevision: number, identity: ResourceIdentity): DriverResource;
  creationFinished(f: SessionFence, resourceId: string, expectedRevision: number, result: 'created' | 'not_created' | 'unknown'): DriverResource;
  /** Internal runtime adoption after revalidating an idle tmux receipt retained for an unconfirmed Claude source. */
  adoptIdleTmux(f: SessionFence, resourceId: string, expectedRevision: number, receipt: string, observation: ResourceObservation): DriverResource;
  observed(f: SessionFence, resourceId: string, expectedRevision: number, observation: ResourceObservation): DriverResource;
  /**
   * 进程内终端句柄（local_only）记为已消失：宿主已证明物理终端不存在，这里再核对记录的所有者运行时已退出
   * （不是当前认领者，且同进程的旧实例已释放、或其他进程的访问记录已因退出被清除）。所有者仍在时拒绝。
   */
  observeDetachedLocalResource(f: SessionFence, resourceId: string, expectedRevision: number, observation: ResourceObservation): DriverResource;
  /**
   * 人工受控收尾一对「从未出生」的本地资源（retire-pty 的 pending 合成对路径）：
   * 子 local_only（pending + runtime-adapter 合成身份 + 零观察）在单个事务内翻 created 并追加 gone 观察
   * （revision 相对 expectedChildRevision 共 +2）；父 operation（pending 无身份）翻 not_created（+1），
   * 父行若带自洽 creationClosure 则在同一事务原子删除。所有者退出闸门与 observeDetachedLocalResource 相同，
   * 因此可由已退出旧运行时留下的行、经新 claim 调用。任一前置/CAS/闸门不满足抛既有错误码且两行保持原样。
   */
  closeUnbornLocalPair(
    f: SessionFence,
    input: {
      childResourceId: string;
      expectedChildRevision: number;
      parentResourceId: string;
      expectedParentRevision: number;
      observation: ResourceObservation;
    },
  ): { child: DriverResource; parent: DriverResource };
}
export interface ExecutionUpgradeCounts {
  tasks: number;
  attempts: number;
  resources: number;
  registeredAccess: number;
}
export interface ExecutionUpgradeSnapshot {
  before: {
    authority: 'legacy' | 'ledger_v1';
    counts: ExecutionUpgradeCounts;
  };
  after: {
    authority: 'legacy' | 'ledger_v1';
    counts: ExecutionUpgradeCounts;
  };
  blockers: ExecutionBlocker[];
  legacy: { unresolvedSessions: number; retiredSessions: number; evidenceIncomplete: number };
}
export type LegacyRetirementEvidence =
  | {
      kind: 'pty_tmux_absent'; socketPath: string; targetName: string; owner: string;
      outcome: 'already_missing' | 'stopped_owned'; targetId?: string;
      paneProcesses: ResourceCreatorIdentity[];
    }
  | {
      kind: 'acp_recorded_agent_pid_absent'; recordPath: string; acpxRecordId: string;
      pid: number; agentStartedAt: string;
    };
export interface LegacyRetirementReceipt extends SessionFence {
  version: 1; receiptId: string; databaseEntity: string; snapshotDigest: string;
  protocol: 'pty-cli' | 'acp'; verifiedAt: string; archivedAt: string;
  verifier: { hostname: string; uid: number; process: ResourceCreatorIdentity };
  evidence: LegacyRetirementEvidence;
}
export interface LegacyRetirementCandidate extends SessionFence {
  databaseEntity: string; snapshotDigest: string; agentId: string; cwd: string;
  protocol?: Session['protocol']; state: Session['state']; archivedAt?: string;
  receipt?: LegacyRetirementReceipt; blockers: ExecutionBlocker[];
}
export interface LegacyRetirementResult {
  session: Session; receipt: LegacyRetirementReceipt; replayed: boolean;
}
export interface LegacyRetirementMaintenance {
  listCandidates(): LegacyRetirementCandidate[];
  retireSession(receipt: LegacyRetirementReceipt): LegacyRetirementResult;
  close(): void;
}
/** getAttemptActivity 的结果；与「读出这次执行的全部事件再过滤」得到的事件数、事件时间逐项相同。 */
export interface AttemptActivity {
  eventCount: number;
  /** 非 task/status 事件的时间，原样字符串，按序号排列。 */
  activityTimestamps: string[];
}

export interface ExecutionRepository {
  readTransaction<T>(read: () => T): T;
  /** Current session authority, without asynchronous display metadata. */
  getSessionScope(sessionId: string): (SessionFence & Pick<Session, 'state' | 'archivedAt'>) | undefined;
  authority(): 'legacy' | 'ledger_v1';
  upgradeLegacy(): ExecutionUpgradeSnapshot;
  beginLegacyRetirement(): LegacyRetirementMaintenance;
  bind(claim: RuntimeControlClaim): BoundExecutionRepository;
  lookupAccepted(request: TaskRequestV1): AcceptedTask | undefined;
  getAcceptedTask(taskId: string): AcceptedTask | undefined;
  getRecoveryDecision(decisionId: string): (SessionFence & { attemptId?: string; decision: RecoveryDecisionInput }) | undefined;
  /** Durable task facts only; execution admission must use the full blocker projection. */
  getTaskExecutionState(taskId: string): Omit<TaskExecutionProjection, 'blockers'> | undefined;
  getTaskExecution(taskId: string, context?: TaskExecutionReadContext): TaskExecutionProjection | undefined;
  getAttempt(ref: AttemptRef & SessionFence): TaskAttempt | undefined;
  getSessionExecutions(sessionId: string, context?: TaskExecutionReadContext): TaskExecutionProjection[];
  /** Whether the session currently has queued or running Tasks, without decoding execution history. */
  hasQueuedOrRunningTasks(sessionId: string, excludeWaitingApprovals?: boolean): boolean;
  getUnresolvedTasks(sessionId: string): Array<{ id: string; status: ExecutionTask['status'] }>;
  /** 所有会话里停在结果未知、等人处理的当前执行（任务与执行都是 reconcile_required）。 */
  getReconcileRequiredAttempts(): TaskAttempt[];
  /** Turn output needs text, tool calls, thinking/tool result boundaries and the host's deferred confirmation. Raw payloads are optional, and repositories may return full events. */
  getAttemptEvents(attemptId: string, window?: EventWindowOptions & { projection?: 'turnOutput' }): AgentEvent[];
  getLastAttemptOutputAt(attemptId: string): string | undefined;
  /** 一次执行的事件数与活动时间，按 attempt 索引只读 type、timestamp 两列。 */
  getAttemptActivity(sessionId: string, attemptId: string): AttemptActivity;
  /** 一次执行的工具调用与结果事件（按序号），按 attempt 索引读，不解析其他事件。 */
  getAttemptToolEvents(sessionId: string, attemptId: string): AgentEvent[];
  getSessionResourceBlockers(sessionId: string): ExecutionBlocker[];
  getResources(sessionId: string): DriverResource[];
  getNativeContext(sessionId: string): { selection: NativeContextSelection; resource: DriverResource } | undefined;
}

const resourceChecksSchema = z.array(z.object({ resourceId: id, expectedRevision: z.number().int().positive().safe(), observationId: id }).strict());
const decisionSchema = z.object({ decisionId: id, actor: executionActorSchema, action: z.enum(['cancel', 'confirm_result', 'retry']), evidenceRefs: z.array(id).min(1), resourceChecks: resourceChecksSchema, allowDuplicateEffects: z.boolean().optional() }).strict();
const physicalKinds = ['process', 'process_group', 'tmux', 'remote', 'local_only', 'legacy'] as const;
const fenceSchema = z.object({ sessionId: id, runId: id }).strict();
const controllerSchema = z.object({ accessId: id, instanceId: id, generation: z.number().int().nonnegative().safe() }).strict();
const activeControllerSchema = controllerSchema.extend({ generation: z.number().int().positive().safe() });
const creatorIdentitySchema = z.object({ host: id, boot: id, namespace: id, pid: z.number().int().positive().safe(), start: id }).strict();
const creationProvenanceSchema = z.object({
  protocol: z.literal('dutydeck_driver_resources_v1'), databaseEntity: id,
  controller: activeControllerSchema, creator: creatorIdentitySchema, driverInstanceId: id
}).strict();
const nativeIdentitySchema = nativeContextExpectedSchema.extend({ acpxRecordId: id, backendSessionId: id, agentSessionId: id.optional(), defaults: z.object({model:id.optional(),reasoningEffort:id.optional()}).strict() }).strict();
const nativeSelectionSchema = z.object({version:z.literal(1),revision:z.number().int().positive().safe(),runId:id,context:nativeContextRefSchema}).strict();
const nativeBindingSchema = fenceSchema.extend({proofId:id,context:nativeContextRefSchema,driverInstanceId:id,operationId:id,controller:activeControllerSchema,observedAt:z.string().datetime()}).strict();
const nativeReplacementSchema = z.object({decisionId:id,actor:executionActorSchema,resourceId:id,expectedRevision:z.number().int().positive().safe()}).strict();
const creationClosureSchema = z.object({
  closureId: id, provenanceDigest: executionDigestSchema, expectedRevision: z.number().int().positive().safe(), validator: activeControllerSchema,
  evidence: z.object({ version: z.literal(1), state: z.literal('dead'), creator: creatorIdentitySchema, observer: creatorIdentitySchema, observedAt: z.string().datetime() }).strict()
}).strict();
const legacyRetirementEvidenceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pty_tmux_absent'), socketPath: id, targetName: id, owner: id,
    outcome: z.enum(['already_missing', 'stopped_owned']), targetId: id.optional(),
    paneProcesses: z.array(creatorIdentitySchema)
  }).strict(),
  z.object({
    kind: z.literal('acp_recorded_agent_pid_absent'), recordPath: id, acpxRecordId: id,
    pid: z.number().int().positive().safe(), agentStartedAt: z.string().datetime()
  }).strict()
]);
const legacyRetirementReceiptSchema = fenceSchema.extend({
  version: z.literal(1), receiptId: id, databaseEntity: id, snapshotDigest: executionDigestSchema,
  protocol: z.enum(['pty-cli', 'acp']), verifiedAt: z.string().datetime(), archivedAt: z.string().datetime(),
  verifier: z.object({
    hostname: id, uid: z.number().int().nonnegative().safe(), process: creatorIdentitySchema
  }).strict(),
  evidence: legacyRetirementEvidenceSchema
}).strict();
export const taskExecutionSchemas = {
  nativeRestore: z.object({operationId:id,context:nativeContextRefSchema,expectedRevision:z.number().int().positive().safe(),selectionRevision:z.number().int().positive().safe(),proofId:id,identity:nativeIdentitySchema}).strict(),
  driverSubmission: z.object({taskId:id,attemptId:id,submissionId:id,driverInstanceId:id,inputDigest:executionDigestSchema}).strict(),
  creatorIdentitySchema, legacyRetirementReceiptSchema, nativeReserve: z.object({resourceId:id,parentResourceId:id,expected:nativeContextExpectedSchema}).strict(),
  nativeIdentitySchema, nativeSelectionSchema, nativeBindingSchema, nativeReplacementSchema, nativeContextExpectedSchema, nativeContextRefSchema,
  controllerSchema, id, revision: z.number().int().positive().safe(), fenceSchema,
  attemptFenceSchema: fenceSchema.extend({ taskId: id, attemptId: id, expectedRevision: z.number().int().positive().safe() }),
  checksSchema: resourceChecksSchema, decisionSchema,
  identitySchema: z.object({ identityId: id, kind: z.enum(physicalKinds), locator: executionJsonSchema }).strict(),
  observationSchema: z.object({ observationId: id, state: z.enum(['live', 'gone', 'unknown']), identityId: id.optional(), evidenceRef: id, observedAt: z.string().datetime() }).strict(),
  interruption: z.object({ kind: z.literal('daemon_shutdown'), reason: z.literal('not_submitted'), interruptedAt: z.string().datetime() }).strict(),
  intentSchema: z.object({ submissionId: id, inputDigest: executionDigestSchema, resourceRefs: z.array(z.object({ resourceId: id, identityId: id }).strict()), recovery: recoverySchema.optional(), authorizationRefs: z.array(id), nativeContextRef:nativeContextRefSchema.optional(),contextProofId:id.optional(),driverInstanceId:id.optional() }).strict(),
  sessionSchema: z.object({ id, agentId: id, state: z.enum(['created','starting','idle','thinking','running_tool','waiting_for_permission','interrupting','interrupted','completed','failed','stopped']), cwd: id, runId: id, createdAt: z.string().datetime(), updatedAt: z.string().datetime(), model: z.string().optional(), codexProfile: z.string().optional(), reasoningEffort: z.string().optional(), systemPrompt: z.string().optional(), permissionMode: z.enum(permissionModes).optional(), source: id.optional(), sourceId: id.optional(), archivedAt: z.string().optional(), protocol: z.enum(['acp','jsonl','pipe','pty','pty-cli']).optional(), terminalBackend: z.enum(['tmux','herdr']).optional(), error: z.string().optional(), workspaceMode: z.enum(['shared','worktree']).optional(), workspaceSourceCwd: id.optional() }).strict(),
  driverResult: z.object({ kind:z.literal('driver_result'), submissionId:id, outcome:z.enum(['completed','failed','interrupted','cancelled']), outputDigest:executionDigestSchema, stopReason:id, complete:z.literal(true) }).strict(),
  notSubmitted: z.object({ kind:z.literal('not_submitted'), outcome:z.enum(['failed','cancelled']), reason:id, submissionId:id.optional() }).strict(),
  manual: z.object({ kind:z.literal('manual'), outcome:z.enum(['completed','failed','interrupted','cancelled','unknown']), decision:decisionSchema, verifiedOutput:z.object({eventId:id,digest:executionDigestSchema}).strict().optional() }).strict(),
  position: z.union([z.enum(['front','back']), z.object({ inPlaceOf: id, expectedRevision: z.number().int().positive().safe() }).strict()]),
  queueOperation: z.object({ operationId:id, actor:executionActorSchema, interrupt:z.boolean(), expectedTarget:z.object({ taskId:id, attemptId:id }).strict().nullable().optional() }).strict(),
  steeringOperation: z.object({ operationId:id, actor:executionActorSchema, target:z.object({ taskId:id, attemptId:id }).strict() }).strict(),
  queueEvidence: z.object({ evidenceId:id, state:z.enum(['applied','blocked','obsolete']), reason:id, resourceChecks:resourceChecksSchema }).strict(),
  receipt: z.object({ submissionId:id, kind:z.literal('provider_accepted'), provider:id, receiptRef:id, digest:executionDigestSchema }).strict(),
  reconcile: z.object({ reasonId:id, code:id, evidenceRefs:z.array(id) }).strict(),
  recovery: z.discriminatedUnion('kind',[
    z.object({kind:z.literal('unsubmitted_preparation'),decisionId:id,safeResources:resourceChecksSchema}).strict(),
    z.object({kind:z.literal('original_turn'),decisionId:id,submissionId:id,recovery:recoverySchema,resources:resourceChecksSchema,attached:z.boolean()}).strict()
  ]),
  event: z.object({id,type:z.enum(['text','thinking','tool_call','tool_result','permission_request','status','error','completed','task','raw_terminal']),data:executionJsonSchema,sourceId:id.optional(),timestamp:z.string().datetime().optional(),raw:z.string().optional()}).strict(),
  sessionPatch: z.object({state:z.enum(['created','starting','idle','thinking','running_tool','waiting_for_permission','interrupting','interrupted','completed','failed','stopped']).optional(),error:z.string().nullable().optional(),archivedAt:z.string().datetime().optional()}).strict(),
  workspaceProof: z.object({expectedCwd:id,workspaceRevision:z.number().int().positive().safe(),workspaceDigest:executionDigestSchema}).strict(),
  workspaceProjection: z.object({schemaVersion:z.literal(1),sessionId:id,revision:z.number().int().positive().safe(),state:z.literal('ready'),cwd:id}),
  interruptIntent: z.object({operationId:id,actor:executionActorSchema}).strict(),
  statePatch: z.object({state:z.enum(['created','starting','idle','thinking','running_tool','waiting_for_permission','interrupting','interrupted','completed','failed','stopped']),error:z.string().nullable().optional()}).strict(),
  beforeCreate: z.object({resourceId:id,kind:z.enum(['operation',...physicalKinds]),parentResourceId:id.optional()}).strict(),
  controlledOperation: z.object({resourceId:id,driverInstanceId:id,parentResourceId:id.optional(),scope:resourceOperationScopeSchema.optional()}).strict(),
  creationProvenance: creationProvenanceSchema,
  resource: fenceSchema.extend({
    resourceId: id, parentResourceId: id.optional(), kind: z.enum(['operation', ...physicalKinds]), revision: z.number().int().positive().safe(),
    controller: controllerSchema, holder: controllerSchema.optional(), stage: z.enum(['pending', 'created', 'not_created', 'unknown']),
    identity: z.object({ identityId: id, kind: z.enum(physicalKinds), locator: executionJsonSchema }).strict().optional(),
    observations: z.array(z.object({ observationId: id, state: z.enum(['live', 'gone', 'unknown']), identityId: id.optional(), evidenceRef: id, observedAt: z.string().datetime() }).strict()),
    createdAt: z.string().datetime(), driverInstanceId:id.optional(),operationScope:resourceOperationScopeSchema.optional(),purpose:z.literal('acp_native_context').optional(),nativeExpected:nativeContextExpectedSchema.optional(),nativeBindings:z.array(nativeBindingSchema).optional(),nativeReplacement:nativeReplacementSchema.optional(), creationProvenance: creationProvenanceSchema.optional(), creationClosure: creationClosureSchema.optional()
  }).strict(),
  finish: z.enum(['created','not_created','unknown'])
};
