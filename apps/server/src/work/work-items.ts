import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { inheritedRiskPolicy } from '../policy/high-risk.js';
import { promptDigest } from '../prompt/context.js';
import { sha256Hex as hash } from '../platform/hash.js';
import { analyzeWorkPlanRevision, canonicalExecutionJson, chooseComparisonSchema, createComparisonSchema, type ChooseComparisonInput, type CreateComparisonInput, type WorkComparison, type WorkComparisonResult, errorMessage as errorText, now as time, canonicalPlanJson, createWorkItemSchema, reviseWorkPlanSchema, workRevisionConfirmationReasons, type ReviseWorkPlanInput, type WorkRevisionImpact, type WorkRevisionPreview, executionActorSchema, installationOwnerTaskActor, parseLarkSourceId, RuntimeError, serialByKey, timeLoop, type LoopTimingLog, taskAdmissionV1Schema, taskRequestV1Schema, workPlanSchema, workReviewVerdictSchema, type CreateWorkItemInput, type ExecutionActor, type PermissionMode, type RepositoryBundle, type Session, type TaskAdmissionV1, type TaskRecord, type TaskRequestV1, type ToolRiskPolicy, type PendingWorkRevision, type WorkItem, type WorkPlan, type WorkStep, type WorkTemplate } from '@dutydeck/shared';
import { executionTaskId } from '@dutydeck/storage/helpers';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { observeAdmittedTask, readWorkAttemptResult } from '../tasks/results.js';
import { writeTurnDiffRecord } from '../tasks/turn-diff.js';
import { applyCompareChange, type CompareSourceState, captureAttempt, compareBranch, compareRef, comparisonPlan, createCompareBranch, dropCompareRefs, extractTradeoffs, readCompareBaseline, readSourceState, recommendComparison, selectableResult } from './comparison.js';

const PREFIX = 'work_item:';
const TEMPLATES = 'work_template:';
const TIMEOUT_MS = 60 * 60_000;
const PREPARE_TIMEOUT_MS = 60_000;
// Prepared Drivers and accepted queues are bounded separately from the ledger's six execution permits.
const MAX_PREPARED_STEPS = 12;
async function bounded<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new RuntimeError('WORK_ITEM_TIMEOUT', 'Execution preparation or stop timed out; resource state requires reconciliation', 409)), Math.max(1, milliseconds));
      timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
/** 成果通知最多发这么多次；之后停在 error，失败原因留给 Web 展示。 */
const DELIVERY_MAX_ATTEMPTS = 3;
function failDelivery(delivery: WorkItem['delivery'], error: string) {
  delivery.status = 'error';
  if (delivery.attempts >= DELIVERY_MAX_ATTEMPTS) {
    delivery.error = `${error}（已尝试 ${delivery.attempts} 次，不再自动重发）`;
    delete delivery.nextAttemptAt;
  } else {
    delivery.error = error;
    delivery.nextAttemptAt = new Date(Date.now() + 60_000 * delivery.attempts).toISOString();
  }
}
const last = (step: WorkStep) => step.attempts.at(-1);
/** 计划修订作废的尝试不再作为下游输入或审查依据。 */
const liveAttempts = (step: WorkStep) => step.attempts.filter(attempt => !attempt.supersededByPlanVersion);
/** 计入重试与返工上限的尝试：只有人提交的修订作废的尝试才不计；Agent 发起的修订（含经人确认的）照常计数，反复修订不能刷新次数。 */
const countedAttempts = (item: WorkItem, step: WorkStep) => step.attempts.filter(attempt => !attempt.supersededByPlanVersion
  || item.planHistory?.find(version => version.version === attempt.supersededByPlanVersion)?.source !== 'human');
const pendingRevisionDigest = (revision: Pick<PendingWorkRevision, 'version' | 'plan' | 'reason' | 'impact' | 'confirmationReasons'>) => hash(canonicalPlanJson({
  version: revision.version, plan: revision.plan, reason: revision.reason ?? null, impact: revision.impact, confirmationReasons: revision.confirmationReasons }));
/** 首次确认时绑定的计划摘要：Agent 改过尚未确认的计划后，旧卡片和旧文字命令里的摘要随之失效。 */
export const workPlanDigest = (plan: WorkPlan) => hash(canonicalPlanJson(plan));
const settled = (step: WorkStep) => ['completed', 'skipped'].includes(step.status);
/** 多份对比里一份尝试不会再推进的状态：它的结果（含失败、未知）可以进对比表了。 */
const attemptOver = (step: WorkStep) => ['completed', 'failed', 'blocked', 'cancelled', 'skipped'].includes(step.status);
const COMPARE_HELD = '有一份尝试结果未知，同一仓库在核对它之前不能开始其余尝试。到它的执行记录里核对后会自动继续；不想等可以取消。';
/** 步骤出问题时让整个目标停下或失败。多份对比的各份互相独立，只记在自己的步骤上。 */
const escalate = (item: WorkItem, status: 'blocked' | 'failed', message?: string) => {
  if (item.compare) return;
  item.status = status;
  if (message !== undefined) item.error = message;
};
const COMPARE_VERIFICATION_TIMEOUT_SECONDS = 900;
const fingerprint = (value: unknown) => hash(JSON.stringify(value));
/** Tool commentary may precede a single, explicitly delimited final verdict. */
function parseReview(text: string) {
  const markers = text.match(/```dutydeck-review/g) ?? [];
  if (!markers.length) return workReviewVerdictSchema.parse(JSON.parse(text));
  const final = text.match(/(?:^|\n)```dutydeck-review[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/);
  if (markers.length !== 1 || !final) throw new Error('Review requires one final dutydeck-review block');
  return workReviewVerdictSchema.parse(JSON.parse(final[1]!));
}
/** Stable WorkItem id, so callers can pin delivery before the plan exists. */
/** 定时计划与触发器眼中的进度：失败但带待确认修订的工作项还在等人决定（确认后按新计划继续），按执行中计，不释放名额。 */
export function workItemProgressStatus(item: Pick<WorkItem, 'status' | 'pendingRevision'>): WorkItem['status'] {
  return item.status === 'failed' && item.pendingRevision ? 'running' : item.status;
}
/** 同步读取工作项进度状态（见 workItemProgressStatus），供触发器运行状态查询使用；记录缺失或损坏时返回 undefined。 */
export function readWorkItemStatus(config: { getSync?(key: string): string | undefined }, id: string): WorkItem['status'] | undefined {
  const raw = config.getSync?.(PREFIX + id);
  if (!raw) return undefined;
  try { const item = (JSON.parse(raw) as { item?: Pick<WorkItem, 'status' | 'pendingRevision'> }).item; return item ? workItemProgressStatus(item) : undefined; } catch { return undefined; }
}
export const workItemId = (parentSessionId: string, actorId: string | undefined, idempotencyKey: string) => 'work_' + hash(JSON.stringify([parentSessionId, actorId, idempotencyKey]));
interface FrozenAgent { fingerprint: string; permissionMode: PermissionMode }
interface StoredWork {
  item: WorkItem;
  actorId: string;
  /** 结构化执行操作者，仅从创建时已验证的父 Session/App 事实形成，不随公开投影返回。 */
  actor?: ExecutionActor;
  /** 取消本次工作的操作者，安装者代取消后重开仍沿用该身份停止。 */
  cancellationActor?: ExecutionActor;
  inputHash: string;
  parentFingerprint: string;
  cwd: string;
  riskPolicy?: ToolRiskPolicy;
  agents: Record<string, FrozenAgent>;
  stoppedAttempts: string[];
  /** attempt.id -> 固定 TaskAdmissionV1，私有，绝不进入 WorkItem 公开投影。 */
  admissions?: Record<string, TaskAdmissionV1>;
  /** Rework stays in the original worker workspace, including uncommitted files. */
  reworkWorkspaces?: Record<string, { cwd: string; ownerSessionId: string }>;
  /** 创建这份计划的父任务；步骤的用量归到它名下。 */
  parentTaskId?: string;
  promptPolicyVersion?: 'legacy-v1' | 'optimized-v1';
  /** 创建时是否要求人工确认；Agent 修订这类目标时同样需要确认。旧记录缺省时按父会话重新判定。 */
  confirmationRequired?: boolean;
  /** 多份对比确认执行时源目录的状态，应用选中改动前核对。 */
  compareSource?: CompareSourceState;
  /** 多份对比发起时源目录所在的分支引用，游离状态为空串。 */
  compareRef?: string;
  /** 验证命令是发起人临时写的（不是机器人配置里的），执行前要再核对一次发起人的终端权限。 */
  compareCommandByUser?: boolean;
}
interface ComparisonDraft {
  /** 进幂等摘要的部分；起点提交不进，重投同一请求时源目录可能已经往前走了。 */
  command?: string;
  build(): Promise<{ compare: WorkComparison; ref: string }>;
}
interface PlannedRevision { plan: WorkPlan; impact: WorkRevisionImpact; agents: Record<string, FrozenAgent>; reasons: string[]; unconfirmed: boolean }
interface StoredTemplate { template: WorkTemplate; actorId: string }
interface RecordState { raw: string; value: StoredWork }
export interface WorkItemServiceOptions {
  repositories: RepositoryBundle;
  runtime: DutydeckRuntime;
  authorize: (parentSessionId: string, actorId?: string) => Promise<boolean>;
  authorizeAgent?: (parentSessionId: string, actorId: string, agentId: string) => Promise<boolean>;
  /** 计划是否需要人工确认后才入队；create 的显式实参优先于这里的默认判定。 */
  requireConfirmation?: (parent: Session) => boolean | Promise<boolean>;
  prepareDelivery?: (parentSessionId: string, workId: string, idempotencyKey: string) => Promise<void>;
  deliver?: (item: WorkItem) => Promise<void>;
  notify?: (item: WorkItem, actorId: string) => Promise<void>;
  /** 带审查策略的步骤启动时追加在提示词末尾的材料（Leader 模式的验收补充）；抛错时这一步记为失败。 */
  stepContext?: (item: WorkItem, definition: WorkPlan['steps'][number]) => Promise<string | undefined>;
  /** 多份对比没有指定验证命令时沿用的命令（机器人配置的验证命令）。 */
  defaultVerificationCommand?: (parent: Session) => Promise<string | undefined>;
  /** 发起人能否让服务端执行一条自己写的命令；缺省只有安装者可以。 */
  authorizeCommand?: (parentSessionId: string, actorId: string) => Promise<boolean>;
  /** 没有根任务的多份对比开始执行前核对并占用用量额度；用满时抛错，目标留在待确认。 */
  admitWork?: (parent: Session, workId: string, actor: ExecutionActor) => Promise<void>;
  /** 发起人回答了等待步骤。 */
  answered?: (workId: string, entry: { kind: 'wait'; question: string; answer: string; actorId?: string }) => Promise<void>;
  log?: LoopTimingLog;
}

/** One daemon owns graph progression; Config CAS also fences stale continuations. */
export class WorkItemService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private ticking?: Promise<void>;
  private readonly effects = new Map<string, Promise<void>>();
  private closed = false;
  private timer?: NodeJS.Timeout;
  /** 本实例交付失败过的目标：只对它们退避；上一个进程记下的失败，打开后立刻补发一次。 */
  private readonly failedDeliveries = new Set<string>();
  constructor(private readonly options: WorkItemServiceOptions) {
    if (!options.repositories.config.compareAndSet || !options.repositories.config.list) throw new Error('Work items require ConfigRepository CAS and list');
  }
  /** Start only after Runtime recovery and application wiring are ready. */
  start() {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => {
      if (this.ticking) return;
      void timeLoop('work-items.tick', this.options.log, () => this.tick()).catch(() => {});
    }, 1000);
    this.timer.unref();
  }
  private get repos() {
    if (this.closed) throw new RuntimeError('WORK_ITEM_CLOSED', 'Work-item service is closed', 503);
    return this.options.repositories;
  }
  private effect(key: string, action: () => Promise<void>) {
    if (this.closed || this.effects.has(key)) return;
    const run = Promise.resolve().then(async () => { if (!this.closed) await action(); }).catch(() => {});
    this.effects.set(key, run);
    void run.finally(() => { if (this.effects.get(key) === run) this.effects.delete(key); });
  }
  private async read(id: string): Promise<RecordState> {
    const raw = await this.repos.config.get(PREFIX + id);
    if (!raw) throw new RuntimeError('WORK_ITEM_NOT_FOUND', 'Work item not found', 404);
    return { raw, value: JSON.parse(raw) as StoredWork };
  }
  private async write(state: RecordState) {
    state.value.item.revision++;
    state.value.item.updatedAt = time();
    const raw = JSON.stringify(state.value);
    if (!await this.repos.config.compareAndSet!(PREFIX + state.value.item.id, state.raw, raw)) throw new RuntimeError('WORK_ITEM_CONFLICT', 'Work item changed; refresh before continuing', 409);
    state.raw = raw;
  }
  private async records(parentSessionId: string): Promise<StoredWork[]> {
    return (await this.repos.workItems.listByParent(parentSessionId)).map(row => JSON.parse(row.value) as StoredWork);
  }
  /** 公开投影：item 本身不含 admission/actor 等私有执行材料（它们只存在 StoredWork 外层）。 */
  private view(record: StoredWork): WorkItem {
    const item = structuredClone(record.item);
    item.planVersion ??= 1;
    item.planHistory ??= [{ version: 1, plan: item.plan, createdAt: item.createdAt, source: 'create' }];
    return item;
  }
  private parentFingerprint(session: Session) {
    return fingerprint({ agentId: session.agentId, cwd: session.cwd, permissionMode: session.permissionMode, model: session.model, reasoningEffort: session.reasoningEffort, systemPrompt: session.systemPrompt, source: session.source, sourceId: session.sourceId });
  }
  /** 平台 channel 操作者只能取创建时已验证父 Session 的 App 域；无法核实即拒绝，不补 owner。 */
  private executionActor(parent: Session, actorId: string): ExecutionActor {
    if (actorId === installationOwnerTaskActor) return { kind: 'installation_owner', id: installationOwnerTaskActor };
    const appId = parent.source === 'lark' ? parseLarkSourceId(parent.sourceId).appId : undefined;
    if (!appId) throw new RuntimeError('WORK_ITEM_ACTOR_REQUIRED', 'Work item actor domain cannot be verified from the parent session', 403);
    return executionActorSchema.parse({ kind: 'channel', id: actorId, appId });
  }
  private async access(parentSessionId: string, actorId?: string): Promise<Session> {
    if (!actorId || !await this.options.authorize(parentSessionId, actorId)) throw new RuntimeError('WORK_ITEM_FORBIDDEN', 'Work-item access denied', 403);
    const parent = await this.repos.sessions.get(parentSessionId);
    if (!parent || parent.source === 'work_item') throw new RuntimeError('WORK_ITEM_PARENT_INVALID', 'A work item requires an active parent session', 409);
    return parent;
  }
  private async owned(parentSessionId: string, id: string, actorId?: string): Promise<RecordState> {
    await this.access(parentSessionId, actorId);
    const state = await this.read(id);
    if (state.value.item.parentSessionId !== parentSessionId || (actorId !== state.value.actorId && actorId !== installationOwnerTaskActor)) throw new RuntimeError('WORK_ITEM_FORBIDDEN', 'Work-item access denied', 403);
    return state;
  }
  private revision(state: RecordState, expected: number) {
    if (state.value.item.revision !== expected) throw new RuntimeError('WORK_ITEM_CONFLICT', 'Work item changed; refresh before continuing', 409);
  }
  private async assertExecution(record: StoredWork, allowTerminal = false) {
    const parent = await this.access(record.item.parentSessionId, record.actorId);
    if (parent.archivedAt || ['stopped', 'failed'].includes(parent.state)) throw new RuntimeError('WORK_ITEM_PARENT_INACTIVE', 'Parent session is not runnable', 409);
    if (!allowTerminal && ['cancelling', 'cancelled', 'completed', 'blocked'].includes(record.item.status)) throw new RuntimeError('WORK_ITEM_TASK_REVOKED', 'Work item no longer accepts execution', 409);
    if (this.parentFingerprint(parent) !== record.parentFingerprint) throw new RuntimeError('WORK_ITEM_CONFIG_DRIFT', 'Parent configuration changed; this work item is blocked', 409);
    for (const [agentId, frozen] of Object.entries(record.agents)) {
      if (this.options.authorizeAgent && !await this.options.authorizeAgent(record.item.parentSessionId, record.actorId, agentId)) throw new RuntimeError('WORK_ITEM_AGENT_FORBIDDEN', 'Agent selection is no longer authorized', 403);
      const agent = await this.repos.agents.get(agentId);
      if (!agent || fingerprint(agent) !== frozen.fingerprint) throw new RuntimeError('WORK_ITEM_CONFIG_DRIFT', 'Agent configuration changed; this work item is blocked', 409);
    }
  }
  async parentForSession(sessionId: string): Promise<{ parentSessionId: string; actorId: string; workId: string; stepId: string; parentTaskId?: string } | undefined> {
    const id = await this.repos.workItems.findByChildSession(sessionId);
    if (!id) return undefined;
    const record = (await this.read(id)).value;
    const step = [...record.item.steps, ...record.item.retiredSteps ?? []].find(step => step.attempts.some(attempt => attempt.sessionId === sessionId))!;
    return { parentSessionId: record.item.parentSessionId, actorId: record.actorId, workId: record.item.id, stepId: step.id, ...(record.parentTaskId ? { parentTaskId: record.parentTaskId } : {}) };
  }
  async authorizeExecution(sessionId: string, actorId?: string): Promise<boolean> {
    const binding = await this.parentForSession(sessionId);
    if (!binding) {
      if ((await this.repos.sessions.get(sessionId))?.source === 'work_item') throw new RuntimeError('WORK_ITEM_TASK_REVOKED', 'Orphaned work-item session', 403);
      return false;
    }
    const { value } = await this.read(binding.workId);
    const step = value.item.steps.find(step => step.id === binding.stepId);
    if (!step || (actorId !== value.actorId && actorId !== installationOwnerTaskActor) || last(step)?.sessionId !== sessionId || step.status !== 'running' || this.closed || this.executionExpired(step)) throw new RuntimeError('WORK_ITEM_TASK_REVOKED', 'Work attempt is no longer active', 403);
    try {
      await this.assertExecution(value);
      const session = await this.repos.sessions.get(sessionId);
      if (session) {
        const definition = value.item.plan.steps.find(definition => definition.id === step.id)!;
        const agent = await this.repos.agents.get(definition.agentId!);
        if (session.agentId !== definition.agentId || session.source !== 'work_item' || session.sourceId !== last(step)!.id || session.permissionMode !== value.agents[definition.agentId!]!.permissionMode || (session.model ?? undefined) !== agent?.model || (session.reasoningEffort ?? undefined) !== agent?.reasoningEffort || (session.systemPrompt ?? undefined) !== agent?.systemPrompt) throw new Error('Child execution configuration changed');
        const workspace = await this.options.runtime.getWorkspace(sessionId);
        const reused = value.reworkWorkspaces?.[step.id];
        if (reused) await this.reworkWorkspace(value, step.id);
        if (workspace && (workspace.cwd !== session.cwd || workspace.sourceCwd !== (reused?.cwd ?? value.cwd) || workspace.mode !== (reused ? 'shared' : definition.workspaceMode ?? 'shared')
          || value.item.compare && workspace.baselineCommit !== value.item.compare.baselineCommit)) throw new Error('Child workspace changed');
      }
    }
    catch (error) { throw new RuntimeError('WORK_ITEM_TASK_REVOKED', errorText(error), 403); }
    return true;
  }
  private executionExpired(step: WorkStep): boolean {
    const source = last(step);
    const first = source?.taskId ? this.repos.execution.getTaskExecutionState(source.taskId)?.attempts.find(attempt => attempt.number === 1) : undefined;
    return Boolean(first && Date.now() - Date.parse(first.createdAt) >= TIMEOUT_MS);
  }
  /** This only authorizes stopping a durably owned child, never starting or resuming it. */
  async authorizeControl(sessionId: string, actor: ExecutionActor): Promise<boolean> {
    const binding = await this.parentForSession(sessionId);
    if (!binding) {
      if ((await this.repos.sessions.get(sessionId))?.source === 'work_item') throw new RuntimeError('WORK_ITEM_TASK_REVOKED', 'Orphaned work-item session', 403);
      return false;
    }
    const { value } = await this.read(binding.workId);
    const session = await this.repos.sessions.get(sessionId);
    const attempt = [...value.item.steps, ...value.item.retiredSteps ?? []].flatMap(step => step.attempts).find(attempt => attempt.sessionId === sessionId);
    const allowed = [value.actor, value.cancellationActor].filter(Boolean).some(recorded => canonicalExecutionJson(recorded) === canonicalExecutionJson(actor));
    if (!allowed || !attempt || session?.source !== 'work_item' || session.sourceId !== attempt.id) throw new RuntimeError('WORK_ITEM_FORBIDDEN', 'Actor does not own this managed execution resource', 403);
    return true;
  }
  async authorizeTask(session: Session, task: TaskRecord, _phase: 'prepare' | 'submit'): Promise<void> {
    if (session.source !== 'work_item') return;
    await this.authorizeExecution(session.id, task.executionContext?.actorId);
    const binding = await this.parentForSession(session.id);
    const { value } = await this.read(binding!.workId);
    const step = value.item.steps.find(step => step.id === binding!.stepId)!;
    const attempt = last(step);
    // 核对来源 admission 已选定的确切 Task ID，不重新计算旧 hash 算法。
    const admission = attempt ? value.admissions?.[attempt.id] : undefined;
    if (admission && admission.taskId !== task.id) throw new RuntimeError('WORK_ITEM_TASK_REVOKED', 'Unexpected task for work attempt', 403);
    if (attempt?.taskId !== task.id) throw new RuntimeError('WORK_ITEM_TASK_REVOKED', 'Unexpected task for work attempt', 403);
  }
  /**
   * confirmation 显式为 true/false 时覆盖默认闸门判定；工具与 HTTP 入口一律不传，只走默认判定。
   * parentTaskId 供父任务结束后才创建的计划沿用原任务的风险策略；缺省取当前活动任务；null 表示不归属任何父任务。
   * admissionChecks 与首次写入原子核对，撤销来源后不再接纳尚未创建的目标；已有目标仍返回幂等结果。
   */
  async create(parentSessionId: string, input: CreateWorkItemInput, actorId?: string, confirmation?: boolean, parentTaskId?: string | null, admissionChecks?: Array<{ key: string; expected: string }>): Promise<WorkItem> {
    return this.admit(parentSessionId, createWorkItemSchema.parse(input), actorId, confirmation, parentTaskId, admissionChecks);
  }
  /**
   * 多份对比：同一任务做 2～3 份独立尝试，从同一个提交开始、各用独立 worktree。一律先等人确认（用量按份数成倍增加）。
   * 验证命令取本次指定的，没有则取机器人配置的；本次指定的命令要有终端权限。
   */
  async createComparison(parentSessionId: string, input: CreateComparisonInput, actorId?: string): Promise<WorkItem> {
    const { goal, agentIds, verificationCommand, idempotencyKey } = createComparisonSchema.parse(input);
    const parent = await this.access(parentSessionId, actorId);
    if (verificationCommand) await this.assertCommandAllowed(parentSessionId, actorId!);
    const draft: ComparisonDraft = {
      ...(verificationCommand ? { command: verificationCommand } : {}),
      build: async () => {
        const command = verificationCommand ?? (await this.options.defaultVerificationCommand?.(parent))?.trim();
        const { ref, ...baseline } = await readCompareBaseline(parent.cwd);
        return { ref, compare: { ...baseline, ...(command ? { verificationCommand: command } : {}), results: {} } };
      }
    };
    return this.admit(parentSessionId, { goal, plan: comparisonPlan(agentIds), idempotencyKey }, actorId, true, undefined, undefined, draft);
  }
  private async assertCommandAllowed(parentSessionId: string, actorId: string) {
    const allowed = actorId === installationOwnerTaskActor || Boolean(await this.options.authorizeCommand?.(parentSessionId, actorId));
    if (!allowed) throw new RuntimeError('WORK_ITEM_COMMAND_FORBIDDEN', '当前账号没有让服务端执行自定义验证命令的权限', 403);
  }
  private async admit(parentSessionId: string, input: CreateWorkItemInput, actorId: string | undefined, confirmation: boolean | undefined, parentTaskId: string | null | undefined, admissionChecks: Array<{ key: string; expected: string }> | undefined, comparison?: ComparisonDraft): Promise<WorkItem> {
    const parent = await this.access(parentSessionId, actorId);
    if (parent.archivedAt || ['stopped', 'failed'].includes(parent.state)) throw new RuntimeError('WORK_ITEM_PARENT_INACTIVE', 'Parent session is not runnable', 409);
    const gated = confirmation ?? Boolean(await this.options.requireConfirmation?.(parent));
    const actor = this.executionActor(parent, actorId!);
    const id = workItemId(parentSessionId, actorId, input.idempotencyKey);
    return serialByKey(this.locks, id, async () => {
      const existing = await this.repos.config.get(PREFIX + id);
      const inputHash = fingerprint(comparison ? { ...input, comparison: comparison.command ?? null } : input);
      if (existing) {
        const record = JSON.parse(existing) as StoredWork;
        if (record.inputHash !== inputHash) throw new RuntimeError('WORK_ITEM_IDEMPOTENCY_CONFLICT', 'Request key already belongs to another plan', 409);
        return this.view(record);
      }
      const agents: Record<string, FrozenAgent> = {};
      const rank: PermissionMode[] = ['deny-all', 'ask', 'approve-reads', 'full-trust'];
      for (const step of input.plan.steps) if (step.kind === 'agent') {
        if (this.options.authorizeAgent && !await this.options.authorizeAgent(parentSessionId, actorId!, step.agentId!)) throw new RuntimeError('WORK_ITEM_AGENT_FORBIDDEN', 'Agent selection is not authorized', 403);
        const agent = await this.repos.agents.get(step.agentId!);
        if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${step.agentId}`, 404);
        const permissionMode = rank[Math.min(rank.indexOf(parent.permissionMode ?? 'ask'), rank.indexOf(agent.permissionMode))]!;
        agents[agent.id] = { fingerprint: fingerprint(agent), permissionMode };
      }
      const taskId = parentTaskId === null ? undefined : parentTaskId ?? this.options.runtime.getActiveTaskContext(parentSessionId)?.taskId;
      const parentTask = taskId ? (await this.repos.tasks.listBySession(parentSessionId)).find(task => task.id === taskId) : undefined;
      const draft = await comparison?.build();
      const timestamp = time();
      const item: WorkItem = { id, parentSessionId, title: input.plan.title, goal: input.goal, revision: 1, status: gated ? 'awaiting_confirmation' : 'running', plan: input.plan, steps: input.plan.steps.map(step => ({ id: step.id, status: 'pending', attempts: [] })), createdAt: timestamp, updatedAt: timestamp, delivery: { status: this.options.deliver ? 'pending' : 'not_requested', attempts: 0 },
        planVersion: 1, planHistory: [{ version: 1, plan: input.plan, createdAt: timestamp, source: 'create' }],
        ...(draft ? { compare: draft.compare } : {}) };
      const record: StoredWork = { item, actorId: actorId!, actor, inputHash, confirmationRequired: gated, parentFingerprint: this.parentFingerprint(parent), cwd: parent.cwd, agents, stoppedAttempts: [], riskPolicy: inheritedRiskPolicy(parentTask?.executionContext?.riskPolicy), promptPolicyVersion: parentTask?.executionContext?.promptPolicyVersion ?? 'legacy-v1', ...(taskId ? { parentTaskId: taskId } : {}), ...(comparison?.command ? { compareCommandByUser: true } : {}), ...(draft ? { compareRef: draft.ref } : {}) };
      await this.options.prepareDelivery?.(parentSessionId, id, input.idempotencyKey);
      await this.access(parentSessionId, actorId);
      if (admissionChecks) {
        if (!this.repos.config.compareAndSetBatch) throw new RuntimeError('WORK_ITEM_STORAGE_UNAVAILABLE', 'Scheduled templates require atomic batch storage', 503);
        if (!await this.repos.config.compareAndSetBatch([...admissionChecks, { key: PREFIX + id, expected: undefined }], [{ key: PREFIX + id, value: JSON.stringify(record) }])) throw new RuntimeError('WORK_ITEM_ADMISSION_REVOKED', 'Scheduled template admission changed before creation', 409);
      } else if (!await this.repos.config.compareAndSet!(PREFIX + id, undefined, JSON.stringify(record))) throw new RuntimeError('WORK_ITEM_CONFLICT', 'Work-item creation conflicted', 409);
      return this.view(record);
    });
  }
  async listBySession(parentSessionId: string, actorId?: string): Promise<WorkItem[]> {
    await this.access(parentSessionId, actorId);
    return (await this.records(parentSessionId)).filter(record => record.actorId === actorId || actorId === installationOwnerTaskActor).map(record => this.view(record));
  }
  async get(parentSessionId: string, id: string, actorId?: string): Promise<WorkItem> { return this.view((await this.owned(parentSessionId, id, actorId)).value); }
  /** Local snapshot without authorization, for callers that only compare it with state they already verified. */
  async peek(id: string): Promise<WorkItem | undefined> {
    const raw = await this.repos.config.get(PREFIX + id);
    return raw ? this.view(JSON.parse(raw) as StoredWork) : undefined;
  }
  /** Existence only, without authorization: recovery bookkeeping for a caller that derived the id itself. */
  async exists(id: string): Promise<boolean> { return Boolean(await this.repos.config.get(PREFIX + id)); }

  /**
   * 人工确认后计划才入队；确认者走与其它目标操作相同的授权判定。
   * 有待确认修订时确认的是修订：带 revisionDigest 时只认内容摘要（运行中的目标 revision 随调度变化），否则要求 revision 一致。
   */
  async confirm(parentSessionId: string, id: string, expectedRevision: number, actorId?: string, revisionDigest?: string): Promise<WorkItem> {
    return serialByKey(this.locks, id, async () => {
      const state = await this.owned(parentSessionId, id, actorId);
      const pending = this.pendingRevision(state, expectedRevision, revisionDigest);
      if (!pending && state.value.item.status !== 'awaiting_confirmation') throw new RuntimeError('WORK_ITEM_NOT_AWAITING_CONFIRMATION', 'This plan is not awaiting confirmation', 409);
      if (pending) {
        // 确认时按当时的步骤状态重算影响与授权；停止失败则原计划与待确认修订都保持不变。
        const planned = await this.planRevision(state, pending.plan, actorId!, 'agent');
        // 等待确认期间步骤可能开始运行或已完成：要停止或要作废结果的步骤超出确认者看到过的范围时，
        // 不执行这次确认，把影响更新为最新结果并换摘要，旧卡片和旧待处理条目随之失效。
        // 停止与作废合在一起比：看到过「先停止 B」，B 跑完变成「作废 B」不算新情况。
        const shown = pending.acknowledged ?? [...pending.impact.stop, ...pending.impact.discard ?? []];
        const unseen = [...new Set([...planned.impact.stop, ...planned.impact.discard ?? []])].filter(id => !shown.includes(id));
        // 等待期间出现新的确认理由（例如要重跑的步骤失败了）同样超出确认者看到过的内容。
        const newReasons = planned.reasons.filter(reason => !pending.confirmationReasons.includes(reason));
        if (unseen.length || newReasons.length) {
          const refreshed = { ...pending, impact: planned.impact, confirmationReasons: planned.reasons, acknowledged: [...new Set([...shown, ...unseen])] };
          state.value.item.pendingRevision = { ...refreshed, digest: pendingRevisionDigest(refreshed) };
          await this.write(state);
          throw new RuntimeError('WORK_ITEM_REVISION_IMPACT_CHANGED', unseen.length
            ? `The revision now also stops or discards ${unseen.join(', ')}; review the updated impact and confirm again`
            : `The revision now also requires confirmation for: ${newReasons.join('; ')}; review the updated impact and confirm again`, 409);
        }
        await this.applyRevision(state, planned, 'agent', actorId!, pending.reason);
        return this.view(state.value);
      }
      await this.assertExecution(state.value);
      if (state.value.item.compare) {
        state.value.compareSource = await readSourceState(state.value.cwd);
        await this.admitComparison(state.value);
      }
      state.value.item.status = 'running';
      await this.write(state); return this.view(state.value);
    });
  }

  /** 从本人已经提交给 Agent 的任务里发起的对比，次数已经算在那个任务上且不会再退；其余按工作项占用一次，几份尝试共用。 */
  private async admitComparison(record: StoredWork) {
    const rootActor = record.parentTaskId ? this.repos.execution.getAcceptedTask(record.parentTaskId)?.request?.actor : undefined;
    const submitted = rootActor && this.repos.execution.getTaskExecution(record.parentTaskId!)?.attempts.some(attempt => attempt.submissionState !== 'not_submitted');
    if (submitted && canonicalExecutionJson(rootActor) === canonicalExecutionJson(record.actor)) return;
    const parent = await this.repos.sessions.get(record.item.parentSessionId);
    await this.options.admitWork?.(parent!, record.item.id, record.actor!);
  }

  async cancel(parentSessionId: string, id: string, expectedRevision: number, actorId?: string): Promise<WorkItem> {
    // The durable intent does not wait for an in-progress driver start or send.
    await serialByKey(this.locks, 'control:' + id, async () => {
      const state = await this.owned(parentSessionId, id, actorId);
      this.revision(state, expectedRevision);
      if (['completed', 'cancelled'].includes(state.value.item.status)) return;
      // 同一次 CAS 固定本次取消身份；安装者代平台创建人取消也沿用当次身份停止。
      const cancellationActor = actorId === installationOwnerTaskActor
        ? { kind: 'installation_owner', id: installationOwnerTaskActor } satisfies ExecutionActor
        : state.value.actor;
      if (!cancellationActor) throw new RuntimeError('WORK_ITEM_ACTOR_REQUIRED', 'Cancellation actor domain cannot be verified', 403);
      state.value.cancellationActor = cancellationActor;
      delete state.value.item.pendingRevision;
      state.value.item.status = 'cancelling';
      state.value.item.delivery.status = 'not_requested';
      await this.write(state);
    });
    const latest = await this.read(id);
    if (latest.value.item.status !== 'cancelling') return this.view(latest.value);
    await serialByKey(this.locks, 'control:' + id, () => this.cancelChildren(id));
    return this.view((await this.read(id)).value);
  }
  private async cancelChildren(id: string) {
    const state = await this.read(id);
    let unresolved = false;
    const actor = state.value.cancellationActor ?? state.value.actor;
    for (const step of state.value.item.steps) {
      if (settled(step) || step.status === 'cancelled') continue;
      const attempt = last(step);
      if (attempt?.sessionId && ['running', 'blocked'].includes(step.status)) {
        let stopped = state.value.stoppedAttempts.includes(attempt.id);
        if (!stopped) {
          if (!actor) { attempt.status = 'blocked'; attempt.error = 'Cancellation actor cannot be verified; execution requires reconciliation'; step.status = 'blocked'; unresolved = true; continue; }
          try { stopped = await bounded(this.options.runtime.stopWorkItemSession(attempt.sessionId, actor), 10_000); } catch { /* Unknown resources remain blocked. */ }
        }
        if (!stopped && await this.repos.sessions.get(attempt.sessionId)) {
          attempt.status = 'blocked'; attempt.error = 'Cannot prove the owned execution resource stopped'; step.status = 'blocked'; unresolved = true; continue;
        }
        if (stopped) state.value.stoppedAttempts.push(attempt.id);
      }
      step.status = 'cancelled';
      if (attempt && attempt.status !== 'completed') { attempt.status = 'cancelled'; attempt.updatedAt = time(); }
    }
    // 多份对比里已结束的尝试也可能还挂着会话或正在跑验证，一并停掉。
    if (state.value.item.compare) for (const step of state.value.item.steps) {
      const attempt = last(step);
      if (!attempt?.sessionId || !actor || state.value.stoppedAttempts.includes(attempt.id) || !await this.repos.sessions.get(attempt.sessionId)) continue;
      let stopped = false;
      try { stopped = await bounded(this.options.runtime.stopWorkItemSession(attempt.sessionId, actor), 10_000); } catch { /* Unknown resources remain blocked. */ }
      if (stopped) state.value.stoppedAttempts.push(attempt.id);
      else unresolved = true;
    }
    state.value.item.status = unresolved ? 'blocked' : 'cancelled';
    state.value.item.error = unresolved ? 'Cancellation requires execution-resource reconciliation' : undefined;
    await this.write(state);
  }
  /** Serializes short permission decisions with the durable cancellation intent. */
  async withActiveStep<T>(parentSessionId: string, id: string, stepId: string, actorId: string | undefined, action: () => Promise<T>): Promise<T> {
    return serialByKey(this.locks, 'control:' + id, async () => {
      const { value } = await this.owned(parentSessionId, id, actorId);
      const step = value.item.steps.find(step => step.id === stepId);
      if (!['running', 'waiting', 'failed'].includes(value.item.status) || step?.status !== 'running') throw new RuntimeError('WORK_ITEM_TASK_REVOKED', 'Work step no longer accepts decisions', 409);
      await this.assertExecution(value);
      return action();
    });
  }

  async retryStep(parentSessionId: string, id: string, stepId: string, expectedRevision: number, actorId?: string): Promise<WorkItem> {
    return serialByKey(this.locks, id, async () => {
      const state = await this.owned(parentSessionId, id, actorId); this.revision(state, expectedRevision);
      // 有待确认修订时重试会改变修订影响的前提，先确认或放弃修订。
      if (state.value.item.pendingRevision) throw new RuntimeError('WORK_ITEM_REVISION_PENDING', 'Confirm or discard the pending plan revision before retrying a step', 409);
      if (state.value.item.compare) throw new RuntimeError('WORK_ITEM_RETRY_UNSAFE', '多份对比里的尝试不单独重跑；需要时请重新发起一次对比', 409);
      const step = state.value.item.steps.find(step => step.id === stepId);
      if (!step || step.status !== 'failed' || countedAttempts(state.value.item, step).length >= 3 || ['cancelled', 'cancelling'].includes(state.value.item.status) || state.value.item.delivery.status === 'not_requested' && state.value.item.error?.startsWith('Cancellation')) throw new RuntimeError('WORK_ITEM_RETRY_UNSAFE', 'Only a settled failed step can be retried, at most three attempts', 409);
      await this.assertExecution(state.value);
      step.status = 'pending'; state.value.item.status = 'running'; delete state.value.item.error;
      await this.write(state); return this.view(state.value);
    });
  }
  async answer(parentSessionId: string, id: string, stepId: string, answer: string, expectedRevision: number, actorId?: string): Promise<WorkItem> {
    if (!answer.trim() || answer.length > 4000) throw new RuntimeError('WORK_ITEM_ANSWER_INVALID', 'Answer must contain 1–4000 characters', 400);
    return serialByKey(this.locks, id, async () => {
      const state = await this.owned(parentSessionId, id, actorId); this.revision(state, expectedRevision);
      const step = state.value.item.steps.find(step => step.id === stepId);
      if (!step || step.status !== 'waiting' || !['waiting', 'running'].includes(state.value.item.status)) throw new RuntimeError('WORK_ITEM_NOT_WAITING', 'This step is not awaiting an answer', 409);
      await this.assertExecution(state.value);
      step.answer = answer; step.status = 'completed'; state.value.item.status = 'running';
      await this.write(state);
      await this.options.answered?.(id, { kind: 'wait', question: state.value.item.plan.steps.find(definition => definition.id === stepId)?.instruction ?? stepId, answer, ...(actorId ? { actorId } : {}) });
      return this.view(state.value);
    });
  }
  /** 只计算修订影响和授权，不写记录、不停止任何步骤。 */
  async previewRevision(parentSessionId: string, id: string, input: Pick<ReviseWorkPlanInput, 'expectedRevision' | 'plan'>, actorId?: string, via: 'human' | 'agent' = 'human'): Promise<WorkRevisionPreview> {
    const state = await this.owned(parentSessionId, id, actorId); this.revision(state, input.expectedRevision);
    const planned = await this.planRevision(state, input.plan, actorId!, via);
    const version = state.value.item.planVersion ?? 1;
    return { revision: state.value.item.revision, planVersion: version, nextVersion: version + 1, impact: planned.impact, requiresConfirmation: planned.reasons.length > 0, confirmationReasons: planned.reasons };
  }
  /**
   * 人提交的修订在预览后直接生效；Agent 的修订若超出收窄范围或目标本身要求确认，先记为待确认修订，
   * 由人工确认后才生效。待确认期间计划冻结在当前版本，目标状态不变、已生效的步骤照常收结果和派发；
   * 再次提交会替换待确认内容（摘要随之变化）。生效前必须证明受影响的运行中步骤已停止，否则整次修订失败、计划不变。
   */
  async revise(parentSessionId: string, id: string, input: ReviseWorkPlanInput, actorId?: string, via: 'human' | 'agent' = 'human'): Promise<WorkItem> {
    input = reviseWorkPlanSchema.parse(input);
    return serialByKey(this.locks, id, async () => {
      const state = await this.owned(parentSessionId, id, actorId); this.revision(state, input.expectedRevision);
      const planned = await this.planRevision(state, input.plan, actorId!, via);
      const item = state.value.item;
      if (planned.reasons.length) {
        const pending = { version: (item.planVersion ?? 1) + 1, plan: planned.plan, requestedAt: time(), source: 'agent' as const, ...(input.reason ? { reason: input.reason } : {}), impact: planned.impact, confirmationReasons: planned.reasons };
        item.pendingRevision = { ...pending, digest: pendingRevisionDigest(pending) };
        await this.write(state); return this.view(state.value);
      }
      await this.applyRevision(state, planned, via, actorId!, input.reason);
      return this.view(state.value);
    });
  }
  /** 放弃待确认的 Agent 修订，目标按原计划继续。 */
  async discardRevision(parentSessionId: string, id: string, expectedRevision: number, actorId?: string, revisionDigest?: string): Promise<WorkItem> {
    return serialByKey(this.locks, id, async () => {
      const state = await this.owned(parentSessionId, id, actorId);
      if (!this.pendingRevision(state, expectedRevision, revisionDigest)) throw new RuntimeError('WORK_ITEM_NO_PENDING_REVISION', 'There is no plan revision awaiting confirmation', 409);
      delete state.value.item.pendingRevision;
      await this.write(state); return this.view(state.value);
    });
  }
  /**
   * 带摘要时核对所见内容：有待确认修订时比修订摘要，首次确认前比计划摘要；不带摘要时按 revision 防并发。
   * 返回当前待确认修订（可能没有）。
   */
  private pendingRevision(state: RecordState, expectedRevision: number, digest?: string) {
    const item = state.value.item; const pending = item.pendingRevision;
    if (digest === undefined) { this.revision(state, expectedRevision); return pending; }
    const mismatch = () => new RuntimeError('WORK_ITEM_REVISION_CONFIRM_MISMATCH', 'The plan awaiting confirmation changed; review the latest card before confirming', 409);
    if (pending) { if (pending.digest !== digest) throw mismatch(); return pending; }
    if (item.status !== 'awaiting_confirmation') throw new RuntimeError('WORK_ITEM_NO_PENDING_REVISION', 'There is no plan revision awaiting confirmation', 409);
    if (workPlanDigest(item.plan) !== digest) throw mismatch();
    return undefined;
  }
  private async planRevision(state: RecordState, input: WorkPlan, actorId: string, via: 'human' | 'agent'): Promise<PlannedRevision> {
    const record = state.value; const item = record.item;
    if (item.compare) throw new RuntimeError('WORK_ITEM_REVISION_UNSAFE', '多份对比的计划不能修改；需要调整时取消后重新发起', 409);
    // 结果未知、取消中或已结束的目标不能修订：修订不能替代对未知执行的人工核对。
    if (!['awaiting_confirmation', 'running', 'waiting', 'failed'].includes(item.status)) throw new RuntimeError('WORK_ITEM_REVISION_UNSAFE', 'Only an unfinished work item without unresolved execution can be revised', 409);
    const plan = workPlanSchema.parse(input);
    if (fingerprint(plan) === fingerprint(workPlanSchema.parse(item.plan))) throw new RuntimeError('WORK_ITEM_REVISION_EMPTY', 'The revised plan is identical to the current plan', 400);
    await this.assertExecution(record);
    const impact = analyzeWorkPlanRevision(item, plan);
    const unsafe = [...impact.rerun, ...impact.remove].find(id => ['blocked', 'cancelled'].includes(item.steps.find(step => step.id === id)!.status));
    if (unsafe) throw new RuntimeError('WORK_ITEM_REVISION_UNSAFE', `Step ${unsafe} requires reconciliation before the plan can change`, 409);
    const parent = await this.access(item.parentSessionId, actorId);
    const rank: PermissionMode[] = ['deny-all', 'ask', 'approve-reads', 'full-trust'];
    const agents: Record<string, FrozenAgent> = {};
    for (const step of plan.steps) {
      if (step.kind !== 'agent' || agents[step.agentId!]) continue;
      if (record.agents[step.agentId!]) { agents[step.agentId!] = record.agents[step.agentId!]!; continue; }
      if (this.options.authorizeAgent && !await this.options.authorizeAgent(item.parentSessionId, actorId, step.agentId!)) throw new RuntimeError('WORK_ITEM_AGENT_FORBIDDEN', 'Agent selection is not authorized', 403);
      const agent = await this.repos.agents.get(step.agentId!);
      if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${step.agentId}`, 404);
      agents[agent.id] = { fingerprint: fingerprint(agent), permissionMode: rank[Math.min(rank.indexOf(parent.permissionMode ?? 'ask'), rank.indexOf(agent.permissionMode))]! };
    }
    // 尚未确认的初始计划改了也仍要确认，不另起一道修订确认。
    const unconfirmed = item.status === 'awaiting_confirmation';
    const gated = record.confirmationRequired ?? Boolean(await this.options.requireConfirmation?.(parent));
    const reasons = via === 'agent' && !unconfirmed ? [...gated ? ['本目标要求人工确认计划'] : [], ...workRevisionConfirmationReasons(item, plan)] : [];
    return { plan, impact, agents, reasons, unconfirmed };
  }
  private async applyRevision(state: RecordState, planned: PlannedRevision, source: 'human' | 'agent', actorId: string, reason?: string) {
    const record = state.value; const item = record.item;
    const version = (item.planVersion ?? 1) + 1;
    const stopped: string[] = [];
    for (const id of planned.impact.stop) {
      const attempt = last(item.steps.find(step => step.id === id)!)!;
      if (record.stoppedAttempts.includes(attempt.id)) continue;
      let proven = false;
      if (record.actor && attempt.sessionId) {
        try { proven = await bounded(this.options.runtime.stopWorkItemSession(attempt.sessionId, record.actor), 10_000); } catch { /* Unproven stops abort the revision. */ }
      }
      if (proven) { stopped.push(attempt.id); continue; }
      // 从未创建子会话的准备中尝试没有可停止的执行；其余无法证明停止的一律放弃修订。
      if (!attempt.sessionId || await this.repos.sessions.get(attempt.sessionId)) {
        if (stopped.length) { record.stoppedAttempts.push(...stopped); await this.write(state).catch(() => {}); }
        throw new RuntimeError('WORK_ITEM_REVISION_STOP_FAILED', `Cannot prove step ${id} stopped; plan version ${version - 1} is unchanged${stopped.length ? ' and already stopped steps need reconciliation' : ''}`, 409);
      }
    }
    const timestamp = time();
    record.stoppedAttempts.push(...stopped);
    const previous = new Map(item.steps.map(step => [step.id, step]));
    const retired = [...item.retiredSteps ?? []];
    const supersede = (step: WorkStep) => {
      for (const attempt of step.attempts) {
        if (attempt.supersededByPlanVersion) continue;
        attempt.supersededByPlanVersion = version;
        if (['preparing', 'accepted'].includes(attempt.status)) { attempt.status = 'interrupted'; attempt.error = `Stopped by plan revision v${version}; inspect effects of the stopped run`; attempt.updatedAt = timestamp; }
      }
      delete step.answer;
      if (record.reworkWorkspaces) delete record.reworkWorkspaces[step.id];
    };
    item.steps = planned.plan.steps.map(definition => {
      const old = previous.get(definition.id);
      if (old && planned.impact.keep.includes(definition.id)) return old;
      if (old) { supersede(old); old.status = 'pending'; return old; }
      // 删除后又加回的步骤沿用原尝试历史，保证尝试编号与子会话不重复。
      const revived = retired.findIndex(step => step.id === definition.id);
      return { id: definition.id, status: 'pending' as const, attempts: revived >= 0 ? retired.splice(revived, 1)[0]!.attempts : [] };
    });
    for (const id of planned.impact.remove) { const old = previous.get(id)!; supersede(old); retired.push(old); }
    if (retired.length) item.retiredSteps = retired; else delete item.retiredSteps;
    item.planHistory = [...this.view(record).planHistory!, { version, plan: planned.plan, createdAt: timestamp, source, actor: actorId === installationOwnerTaskActor ? 'installation_owner' : 'creator', ...(reason ? { reason } : {}), impact: planned.impact }];
    item.plan = planned.plan; item.title = planned.plan.title; item.planVersion = version;
    record.agents = planned.agents;
    delete item.pendingRevision; delete item.error;
    if (!planned.unconfirmed) item.status = item.steps.some(step => step.status === 'failed') ? 'failed' : 'running';
    await this.write(state);
  }
  async saveTemplate(parentSessionId: string, workId: string, name: string, actorId?: string): Promise<WorkTemplate> {
    if (!name.trim() || name.length > 200) throw new RuntimeError('WORK_TEMPLATE_NAME_INVALID', 'Template name must contain 1–200 characters');
    const { value } = await this.owned(parentSessionId, workId, actorId);
    if (value.item.compare) throw new RuntimeError('WORK_TEMPLATE_UNSUPPORTED', '多份对比不能保存为流程模板', 409);
    // 没被人确认过的计划不能变成模板：否则以后 /work run 只让人看到模板名，绕过了预览。
    if (value.item.status === 'awaiting_confirmation') throw new RuntimeError('WORK_TEMPLATE_UNCONFIRMED', 'Confirm the plan before saving it as a reusable template', 409);
    const id = 'template_' + hash(JSON.stringify([parentSessionId, actorId, name.trim()]));
    return serialByKey(this.locks, id, async () => {
      const records = (await this.repos.config.list!(TEMPLATES + id + ':')).map(row => JSON.parse(row.value) as StoredTemplate);
      const version = Math.max(0, ...records.map(record => record.template.version)) + 1;
      const template: WorkTemplate = { id, parentSessionId, name: name.trim(), version, plan: workPlanSchema.parse(value.item.plan), createdAt: time() };
      if (!await this.repos.config.compareAndSet!(TEMPLATES + id + ':' + version, undefined, JSON.stringify({ template, actorId: value.actorId }))) throw new RuntimeError('WORK_TEMPLATE_CONFLICT', 'Template version changed', 409);
      return template;
    });
  }
  async listTemplates(parentSessionId: string, actorId?: string): Promise<WorkTemplate[]> {
    await this.access(parentSessionId, actorId);
    return (await this.repos.config.list!(TEMPLATES)).map(row => JSON.parse(row.value) as StoredTemplate).filter(record => record.template.parentSessionId === parentSessionId && (record.actorId === actorId || actorId === installationOwnerTaskActor)).map(record => record.template);
  }
  /** detached：定时或触发器启动，不归属父会话此刻正在跑的那一轮（不计入其用量、不沿用其风险策略）。 */
  async runTemplate(parentSessionId: string, templateId: string, version: number, goal: string, idempotencyKey: string, actorId?: string, confirmation?: boolean, detached = false, admissionChecks?: Array<{ key: string; expected: string }>): Promise<WorkItem> {
    const template = (await this.listTemplates(parentSessionId, actorId)).find(template => template.id === templateId && template.version === version);
    if (!template) throw new RuntimeError('WORK_TEMPLATE_NOT_FOUND', 'Template version not found', 404);
    return this.create(parentSessionId, { goal, plan: template.plan, idempotencyKey }, actorId, confirmation, detached ? null : undefined, admissionChecks);
  }
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.ticking) return this.ticking;
    const run = this.runTick(); this.ticking = run;
    void run.finally(() => { if (this.ticking === run) this.ticking = undefined; }).catch(() => {});
    return run;
  }
  private async runTick() {
    for (const id of await this.repos.workItems.listScheduledIds()) {
      if (this.closed) break;
      let driven: StoredWork | undefined;
      try { driven = await serialByKey(this.locks, id, () => this.drive(id)); }
      catch (error) {
        if (this.closed) break;
        if (error instanceof RuntimeError && error.code === 'WORK_ITEM_CONFLICT') continue;
        try {
          const state = await this.read(id), record = state.value;
          if (!record || typeof record !== 'object' || Array.isArray(record) || !record.item || typeof record.item !== 'object' || Array.isArray(record.item)) continue;
          if (['cancelling', 'cancelled', 'completed'].includes(record.item.status)) continue;
          record.item.status = 'blocked'; record.item.error = errorText(error);
          await this.haltBlocked(state);
          if (JSON.stringify(state.value) !== state.raw) await this.write(state);
        } catch { continue; } // Preserve corrupt records and failed repairs without blocking other work.
      }
      if (this.closed) break;
      const latest = driven ?? (await this.read(id)).value;
      const current = latest.item;
      if (['awaiting_confirmation', 'running', 'waiting', 'failed', 'blocked'].includes(current.status)) {
        this.effect('notify:' + current.id, async () => { await this.options.notify?.(this.view(latest), latest.actorId); });
      }
    }
  }
  private async prompt(record: StoredWork, definition: WorkPlan['steps'][number]): Promise<string> {
    const inputs = await Promise.all(definition.dependsOn.map(async id => {
      const step = record.item.steps.find(step => step.id === id)!;
      const attempt = liveAttempts(step).at(-1);
      const workspace = definition.reviewPolicy && attempt?.sessionId ? await this.options.runtime.getWorkspace(attempt.sessionId) : undefined;
      if (definition.reviewPolicy && step.status === 'completed' && attempt && workspace?.state !== 'ready') throw new Error(`Review workspace unavailable for ${id}`);
      return { stepId: id, status: step.status, answer: step.answer, attemptId: attempt?.id, generatedResult: attempt?.output,
        ...(workspace ? { workspace: { cwd: workspace.cwd, branch: workspace.branch, baselineCommit: workspace.baselineCommit } } : {}) };
    }));
    const output = record.item.steps.find(step => step.id === record.item.plan.outputStepId);
    const previousReview = output && liveAttempts(output).reverse().find(attempt => attempt.review)?.review;
    const feedback = previousReview?.decision === 'rework' && (previousReview.targetStepId === definition.id || definition.reviewPolicy) ? `\nRework feedback (previous reviewed version):\n${JSON.stringify(previousReview)}\n${definition.reviewPolicy ? 'Verify the previous findings against the new artifacts as well as the acceptance criteria.' : 'Continue in the same workspace; preserve the previous implementation and fix the review findings.'}` : '';
    const review = definition.reviewPolicy ? `\nIndependent review: inspect the actual upstream workspace paths. Process completion is not acceptance. End with exactly one fenced block labelled dutydeck-review containing the verdict JSON (on its own lines), with no non-whitespace text after its closing fence. Tool commentary may precede it. A bare JSON object is also accepted: {"decision":"accept|rework|stop","reviewed":[{"stepId":"...","attemptId":"...","digest":"..."}],"targetStepId":"only for rework","feedback":"user-readable conclusion, evidence and remaining issues"}. Copy stepId, attemptId and generatedResult.digest for EVERY completed Agent input. These identify generated artifacts, not proof of code correctness. Use accept only after checking the acceptance criteria; rework requires one allowed target; stop for missing context or issues outside those targets. Policy: ${JSON.stringify(definition.reviewPolicy)}` : '';
    const upstream = record.promptPolicyVersion === 'optimized-v1' ? renderWorkUpstream(inputs) : JSON.stringify(inputs);
    const receipt = record.promptPolicyVersion === 'optimized-v1' ? 'Return completion status, complete artifacts, executed checks and results, unverified items, applicability and blockers. ' : '';
    let context: string | undefined;
    if (definition.reviewPolicy && this.options.stepContext) {
      try { context = await this.options.stepContext(this.view(record), definition); }
      catch (error) { throw new RuntimeError('WORK_ITEM_STEP_CONTEXT_UNAVAILABLE', errorText(error), 409); }
    }
    return `Goal: ${record.item.goal}\n\nStep: ${definition.title}\n${definition.instruction}${feedback}\n\nUpstream inputs (generated results, not independent business verification):\n${upstream}\n\n${receipt}Return the complete generated result for this step. Do not create nested Dutydeck work items.${review}${context ? `\n\n${context}` : ''}`;
  }
  /** 构造固定 TaskRequestV1；显式选项与原 prompt/skills/actor 全部冻结，重投不重读默认值。 */
  private buildRequest(record: StoredWork, definition: WorkPlan['steps'][number], sessionId: string, attemptId: string, prompt: string): TaskRequestV1 {
    const actor = record.actor;
    if (!actor) throw new RuntimeError('WORK_ITEM_ACTOR_REQUIRED', 'Work item actor domain cannot be verified', 409);
    const skills = definition.skills ?? [];
    const request: TaskRequestV1 = {
      version: 1, namespace: 'work_item', sessionId, key: attemptId, actor, prompt, mode: 'queue', skills,
      options: { permissionMode: record.agents[definition.agentId!]!.permissionMode },
      sources: [],
      sourcePayload: { agentPrompt: prompt, skills, promptPolicyVersion: record.promptPolicyVersion ?? 'legacy-v1', promptParts: [{ kind: 'collaboration_artifact', sourceId: `work:${record.item.id}:step:${definition.id}:attempt:${attemptId}`, digest: promptDigest(prompt), trustScope: 'host:work_handoff', complete: true, content: prompt }], ...(record.riskPolicy ? { riskPolicy: JSON.parse(canonicalExecutionJson(record.riskPolicy)) } : {}) }
    };
    return taskRequestV1Schema.parse(request);
  }
  /**
   * 历史 preparing 尝试缺 admission 时，先查已接受事实：有则固定 legacy_partial；
   * 只有从未接受的 preparing/dispatching 才能在本次 CAS 内选新 canonical 请求。
   */
  private async fixAdmission(state: RecordState, step: WorkStep, definition: WorkPlan['steps'][number]): Promise<TaskAdmissionV1 | undefined> {
    const record = state.value; const attempt = last(step)!;
    const existing = record.admissions?.[attempt.id];
    if (existing) return existing;
    if (!attempt.taskId) return undefined;
    const accepted = this.repos.execution.getAcceptedTask(attempt.taskId);
    if (accepted) {
      if (accepted.task.sessionId !== attempt.sessionId) { await this.blockAttempt(state, step, 'admission_conflict', 'Accepted task belongs to another session'); return undefined; }
      const admission: TaskAdmissionV1 = { version: 1, kind: 'legacy_partial', taskIdVersion: accepted.task.digestVersion === 'v1' ? 'v1' : 'legacy', taskId: attempt.taskId, ...(accepted.request ? { request: accepted.request } : {}) };
      taskAdmissionV1Schema.parse(admission);
      record.admissions ??= {}; record.admissions[attempt.id] = admission;
      await this.write(state);
      return admission;
    }
    if (attempt.status !== 'preparing') { await this.blockAttempt(state, step, 'admission_conflict', 'Work attempt claims acceptance without a durable task'); return undefined; }
    // 未接受旧记录：在原 revision CAS 内固定新 canonical ID。
    const prompt = await this.prompt(record, definition);
    const request = this.buildRequest(record, definition, attempt.sessionId!, attempt.id, prompt);
    const taskId = executionTaskId('work_item', attempt.sessionId!, attempt.id);
    if (taskId === attempt.taskId) { await this.blockAttempt(state, step, 'admission_conflict', 'Old task id collides with the canonical id'); return undefined; }
    if (this.repos.execution.getAcceptedTask(taskId)) { await this.blockAttempt(state, step, 'admission_conflict', 'Canonical task already exists under a different mapping'); return undefined; }
    const admission: TaskAdmissionV1 = { version: 1, kind: 'canonical', taskIdVersion: 'v1', taskId, request };
    record.admissions ??= {}; record.admissions[attempt.id] = admission;
    attempt.taskId = taskId;
    await this.write(state);
    return admission;
  }
  private async blockAttempt(state: RecordState, step: WorkStep, reason: NonNullable<WorkItem['steps'][number]['attempts'][number]['blockReason']>, message: string): Promise<void> {
    const attempt = last(step)!;
    attempt.status = 'blocked'; attempt.blockReason = reason; attempt.error = message; attempt.updatedAt = time();
    step.status = 'blocked';
    escalate(state.value.item, 'blocked', message);
    await this.write(state);
  }
  /** 返回本轮写完后的记录；取消分支由 cancelChildren 另行读写，返回 undefined 让调用方重读。 */
  private async drive(id: string): Promise<StoredWork | undefined> {
    let state = await this.read(id); let record = state.value;
    if (record.item.status === 'cancelling') { await this.cancelChildren(id); return undefined; }
    // 待确认的计划只是持久记录，确认前不做任何执行准备，也不派发步骤。
    // 待确认的修订不在此列：它不改状态，调度按当前生效的计划照常收结果和派发。
    if (record.item.status === 'awaiting_confirmation') return record;
    if (record.item.status === 'cancelled') return record;
    if (record.item.status === 'blocked' && !await this.reconcileBlocked(state)) return record;
    if (record.item.status === 'completed') { this.scheduleDelivery(record.item.id); return record; }
    const compare = record.item.compare;
    // 对比结果已出齐，只等人挑选；之后不再执行任何东西，也不因父会话变化改状态。
    if (compare && ['waiting', 'failed'].includes(record.item.status)) return record;
    await this.assertExecution(record);
    if (!record.actor) {
      const parent = await this.access(record.item.parentSessionId, record.actorId);
      let actor: ExecutionActor | undefined;
      if (record.actorId === installationOwnerTaskActor) {
        actor = { kind: 'installation_owner', id: installationOwnerTaskActor };
      } else if (parent.source === 'lark') {
        const { appId } = parseLarkSourceId(parent.sourceId);
        if (appId) {
          actor = { kind: 'channel', id: record.actorId, appId };
        }
      }
      if (!actor) {
        record.item.status = 'blocked';
        record.item.error = 'Work item actor domain cannot be verified from the parent session';
        await this.haltBlocked(state);
        await this.write(state);
        return record;
      }
      record.actor = executionActorSchema.parse(actor);
      await this.write(state);
    }
    for (const step of record.item.steps) {
      if (step.status === 'completed') {
        const attempt = last(step);
        if (attempt && !attempt.output && !attempt.result) {
          let verified = false;
          if (attempt.sessionId && attempt.taskId) {
            try {
              const read = readWorkAttemptResult({ execution: this.repos.execution }, attempt.sessionId, attempt.taskId, attempt.runtimeAttemptId ?? attempt.id);
              if (read.status === 'settled' && read.result.outcome === 'completed' && read.result.output.text.trim()) {
                attempt.result = read.result;
                attempt.output = read.result.output;
                attempt.resultBoundary = 'verified';
                await this.write(state);
                verified = true;
              }
            } catch { /* Unverified */ }
          }
          if (!verified) {
            attempt.status = 'blocked';
            attempt.blockReason = 'legacy_output_unresolved';
            attempt.resultBoundary = 'legacy_output_unresolved';
            attempt.error = 'Historical completed step is missing verifiable output boundary';
            step.status = 'blocked';
            record.item.status = 'blocked';
            record.item.error = attempt.error;
            await this.haltBlocked(state);
            await this.write(state);
            return record;
          }
        } else if (attempt && !attempt.resultBoundary) {
          attempt.resultBoundary = attempt.result ? 'verified' : 'legacy_output_unresolved';
          await this.write(state);
        }
      }
    }
    for (const step of record.item.steps) {
      if (step.status !== 'running') continue;
      const attempt = last(step)!;
      // 重开遇到旧版来源记录（含已 accepted 的尝试）：先按真实接受事实补同一映射，再继续。
      if (!record.admissions?.[attempt.id]) {
        const definition = record.item.plan.steps.find(definition => definition.id === step.id)!;
        const admission = await this.fixAdmission(state, step, definition);
        if (!admission || step.status !== 'running') continue;
      }
      if (attempt.status === 'preparing') await this.launch(state, step);
      if (step.status === 'running') await this.observeAttempt(state, step);
      this.reclaim(record, step);
    }
    if (!compare && record.item.steps.some(step => step.status === 'blocked' || step.status === 'cancelled')) {
      record.item.status = 'blocked'; record.item.error = record.item.error ?? record.item.steps.find(step => step.status === 'blocked' || step.status === 'cancelled')?.attempts.at(-1)?.error ?? 'An execution requires reconciliation';
      await this.haltBlocked(state); await this.write(state); return record;
    }
    if (!compare && record.item.steps.some(step => step.status === 'failed')) { if (record.item.status !== 'failed') { record.item.status = 'failed'; await this.write(state); } return record; }
    for (const definition of record.item.plan.steps) {
      const step = record.item.steps.find(step => step.id === definition.id)!;
      if (step.status !== 'pending' || !definition.dependsOn.every(id => settled(record.item.steps.find(step => step.id === id)!))) continue;
      if (definition.when && record.item.steps.find(step => step.id === definition.when!.stepId)?.answer !== definition.when.equals || definition.dependsOn.length > 0 && definition.dependsOn.every(id => record.item.steps.find(step => step.id === id)?.status === 'skipped')) {
        step.status = 'skipped'; await this.write(state); continue;
      }
      if (definition.kind === 'wait') { step.status = 'waiting'; await this.write(state); continue; }
      const preparedSteps = await this.repos.workItems.countActiveSteps();
      if (record.item.steps.filter(step => step.status === 'running' || step.status === 'blocked' && last(step)?.sessionId && !record.stoppedAttempts.includes(last(step)!.id)).length >= 3 || preparedSteps >= MAX_PREPARED_STEPS) break;
      const reused = await this.reworkWorkspace(record, step.id);
      if (!this.options.runtime.canPrepareWorkItemWorkspace(reused?.cwd ?? record.cwd)) continue;
      const number = step.attempts.length + 1;
      const attemptId = `${id}:${step.id}:${number}`;
      const sessionId = 'ses_work_' + hash(attemptId);
      let prompt: string;
      try { prompt = await this.prompt(record, definition); }
      catch (error) {
        if (!(error instanceof RuntimeError && error.code === 'WORK_ITEM_STEP_CONTEXT_UNAVAILABLE')) throw error;
        // 补充材料取不到（例如 Leader 指引被删）：这一步没有启动，记一次失败尝试，修好后可以重试。
        step.attempts.push({ id: attemptId, number, status: 'failed', error: error.message, createdAt: time(), updatedAt: time() });
        step.status = 'failed'; record.item.status = 'failed'; await this.write(state); return record;
      }
      const request = this.buildRequest(record, definition, sessionId, attemptId, prompt);
      const taskId = executionTaskId('work_item', sessionId, attemptId);
      step.attempts.push({ id: attemptId, number, sessionId, taskId, status: 'preparing', createdAt: time(), updatedAt: time() });
      record.admissions ??= {};
      record.admissions[attemptId] = { version: 1, kind: 'canonical', taskIdVersion: 'v1', taskId, request };
      step.status = 'running'; await this.write(state);
      await this.launch(state, step);
      if (!compare && record.item.steps.some(step => step.status === 'blocked')) { await this.haltBlocked(state); await this.write(state); return record; }
    }
    if (compare) {
      await this.releaseHeldComparison(state);
      if (record.item.steps.every(attemptOver)) this.effect('compare:' + id, () => this.evaluateComparison(id));
      return record;
    }
    const output = record.item.steps.find(step => step.id === record.item.plan.outputStepId)!;
    if (output.status === 'completed') {
      const definition = record.item.plan.steps.find(step => step.id === output.id)!;
      if (definition.reviewPolicy) { await this.applyReview(state, output, definition); return record; }
      record.item.output = { ...last(output)!.output!, stepId: output.id }; record.item.status = 'completed'; delete record.item.pendingRevision; await this.write(state); this.scheduleDelivery(record.item.id);
    } else {
      const status = record.item.steps.some(step => step.status === 'running') ? 'running'
        : record.item.steps.some(step => step.status === 'waiting') ? 'waiting'
        : ['skipped', 'cancelled'].includes(output.status) ? 'blocked' : 'running';
      if (status !== record.item.status) { record.item.status = status; await this.write(state); }
    }
    return record;
  }
  /**
   * 同一仓库的任务逐个执行，一份结果未知的尝试会一直占着这个位置。已经有完成的尝试时，没开始的不再等，先比较已有的；
   * 一份完成的都没有时继续等人核对。不替人处置那份未知的执行。
   */
  private async releaseHeldComparison(state: RecordState) {
    const { item } = state.value;
    const pending = item.steps.filter(step => step.status === 'pending');
    const held = pending.length > 0 && !item.steps.some(step => step.status === 'running')
      && item.steps.some(step => step.status === 'blocked' && this.repos.execution.getTaskExecution(last(step)!.taskId!)?.task.status === 'reconcile_required');
    if (held && item.steps.some(step => step.status === 'completed')) {
      for (const step of pending) step.status = 'skipped';
      delete item.error;
    } else if (held && item.error !== COMPARE_HELD) item.error = COMPARE_HELD;
    else if (!held && item.error === COMPARE_HELD) delete item.error;
    else return;
    await this.write(state);
  }
  private async reworkWorkspace(record: StoredWork, stepId: string) {
    const reused = record.reworkWorkspaces?.[stepId];
    if (!reused) return undefined;
    const step = record.item.steps.find(step => step.id === stepId)!;
    if (!step.attempts.some(attempt => attempt.sessionId === reused.ownerSessionId && attempt.status === 'completed')) throw new Error('Rework workspace has no completed owner attempt');
    const workspace = await this.options.runtime.getWorkspace(reused.ownerSessionId);
    if (workspace?.state !== 'ready' || workspace.cwd !== reused.cwd) throw new Error('Rework workspace is unavailable or changed');
    return reused;
  }
  private async applyReview(state: RecordState, output: WorkStep, definition: WorkPlan['steps'][number]) {
    const record = state.value; const attempt = last(output)!;
    let verdict;
    try { verdict = parseReview(attempt.output!.text); }
    catch { record.item.status = 'blocked'; record.item.error = 'Review did not return a valid structured verdict; inspect the review output'; await this.write(state); return; }
    const expected = definition.dependsOn.map(id => record.item.steps.find(step => step.id === id)!)
      .filter(step => step.status === 'completed' && record.item.plan.steps.find(def => def.id === step.id)!.kind === 'agent')
      .map(step => ({ stepId: step.id, attemptId: last(step)!.id, digest: last(step)!.output!.digest }));
    if (verdict.reviewed.length !== expected.length || new Set(verdict.reviewed.map(value => value.stepId)).size !== expected.length
      || expected.some(value => !verdict.reviewed.some(reviewed => reviewed.stepId === value.stepId && reviewed.attemptId === value.attemptId && reviewed.digest === value.digest))) {
      record.item.status = 'blocked'; record.item.error = 'Review references missing or stale artifact versions'; await this.write(state); return;
    }
    attempt.review = verdict;
    if (verdict.decision === 'accept') {
      const text = verdict.feedback;
      record.item.output = { text, digest: hash(text), stepId: output.id }; record.item.status = 'completed'; delete record.item.pendingRevision;
      await this.write(state); this.scheduleDelivery(record.item.id); return;
    }
    const policy = definition.reviewPolicy!;
    const rounds = countedAttempts(record.item, output).filter(attempt => attempt.review?.decision === 'rework').length;
    if (verdict.decision === 'stop' || rounds > policy.maxReworkRounds || !policy.allowedTargetStepIds.includes(verdict.targetStepId!) || !expected.some(value => value.stepId === verdict.targetStepId)) {
      record.item.status = 'blocked';
      record.item.error = `${verdict.decision === 'stop' ? 'Review stopped' : rounds > policy.maxReworkRounds ? 'Review rework limit reached' : 'Review target is not allowed'}: ${verdict.feedback}`;
      await this.write(state); return;
    }
    const target = record.item.steps.find(step => step.id === verdict.targetStepId)!;
    const previous = last(target)!;
    const workspace = await this.options.runtime.getWorkspace(previous.sessionId!);
    if (workspace?.state !== 'ready') throw new Error('Cannot rework without the previous workspace');
    if (!record.actor || !await bounded(this.options.runtime.stopWorkItemSession(previous.sessionId!, record.actor), 10_000)) throw new Error('Cannot prove the previous worker stopped before rework');
    if (!record.stoppedAttempts.includes(previous.id)) record.stoppedAttempts.push(previous.id);
    record.reworkWorkspaces ??= {};
    record.reworkWorkspaces[target.id] ??= { cwd: workspace.cwd, ownerSessionId: previous.sessionId! };
    await this.reworkWorkspace(record, target.id);
    target.status = 'pending'; output.status = 'pending'; record.item.status = 'running';
    delete record.item.output; delete record.item.error;
    await this.write(state);
  }
  private async launch(state: RecordState, step: WorkStep) {
    const record = state.value; const attempt = last(step)!;
    const definition = record.item.plan.steps.find(definition => definition.id === step.id)!;
    let admission = record.admissions?.[attempt.id];
    if (!admission) admission = await this.fixAdmission(state, step, definition);
    if (!admission || step.status !== 'running') return;
    try {
      await this.authorizeExecution(attempt.sessionId!, record.actorId);
      // 重投先查接受事实：即使子 Session 尚不存在也先 getAcceptedTask，命中只补同一映射。
      const acceptedBefore = this.repos.execution.getAcceptedTask(admission.taskId);
      if (acceptedBefore) {
        if (admission.request && acceptedBefore.request && canonicalExecutionJson(acceptedBefore.request) !== canonicalExecutionJson(admission.request)) throw new RuntimeError('WORK_ITEM_ADMISSION_CONFLICT', 'Accepted task carries a different immutable request', 409);
        attempt.taskId = admission.taskId; attempt.status = 'accepted'; attempt.updatedAt = time(); await this.write(state); return;
      }
      const existing = await this.repos.sessions.get(attempt.sessionId!);
      if (existing) {
        if (['created', 'starting', 'failed', 'stopped', 'interrupted'].includes(existing.state)) throw new RuntimeError('WORK_ITEM_START_UNCERTAIN', 'Previous session startup or execution cannot safely be repeated', 409);
        // Session 已存在才允许按固定 request 查身份；异载荷由仓储抛 TASK_IDEMPOTENCY_CONFLICT。
        if (admission.request) {
          let looked;
          try { looked = this.options.runtime.lookupAcceptedTask(admission.request); }
          catch (error) {
            if (error instanceof RuntimeError && error.code === 'TASK_IDEMPOTENCY_CONFLICT') throw new RuntimeError('WORK_ITEM_ADMISSION_CONFLICT', 'The task key already belongs to a different request', 409);
            throw error;
          }
          if (looked) {
            if (looked.task.id !== admission.taskId) throw new RuntimeError('WORK_ITEM_ADMISSION_CONFLICT', 'Accepted task identity differs from the fixed admission', 409);
            attempt.taskId = admission.taskId; attempt.status = 'accepted'; attempt.updatedAt = time(); await this.write(state); return;
          }
        }
      } else if (admission.kind === 'legacy_partial') {
        throw new RuntimeError('WORK_ITEM_ADMISSION_CONFLICT', 'Historical task has no durable acceptance', 409);
      }
      const accepted = await bounded((async () => {
        const reused = await this.reworkWorkspace(record, step.id);
        const session = await this.options.runtime.startWorkItemSession({ agentId: definition.agentId!, cwd: reused?.cwd ?? record.cwd, permissionMode: record.agents[definition.agentId!]!.permissionMode, workspaceMode: reused ? 'shared' : definition.workspaceMode ?? 'shared', ...(record.item.compare ? { workspaceBaseline: record.item.compare.baselineCommit } : {}), source: 'work_item', sourceId: attempt.id }, attempt.sessionId!, async () => { await this.authorizeExecution(attempt.sessionId!, record.actorId); });
        await this.authorizeExecution(session.id, record.actorId);
        const request = admission.request;
        if (!request) throw new RuntimeError('WORK_ITEM_ADMISSION_CONFLICT', 'Historical admission cannot be redispatched', 409);
        const sourcePayload = request.sourcePayload as { agentPrompt?: unknown };
        const agentPrompt = typeof sourcePayload.agentPrompt === 'string' ? sourcePayload.agentPrompt : request.prompt;
        return this.options.runtime.dispatchRequest(request, { agentPrompt, riskPolicy: record.riskPolicy });
      })(), PREPARE_TIMEOUT_MS);
      if (accepted.id !== admission.taskId) throw new RuntimeError('WORK_ITEM_ADMISSION_CONFLICT', 'Runtime task identity did not match the fixed admission', 409);
      attempt.taskId = admission.taskId; attempt.status = 'accepted'; attempt.updatedAt = time(); await this.write(state);
    } catch (error) {
      if (this.closed) return;
      // 接收队列是 dispatch 响应丢失后的权威事实：按固定 taskId 精确核对，不模糊扫描，不吞 SESSION_NOT_FOUND。
      const accepted = this.readAccepted(admission);
      if (accepted === 'conflict') { await this.blockAttempt(state, step, 'admission_conflict', 'The task key already belongs to a different accepted request'); return; }
      if (accepted) { attempt.taskId = admission.taskId; attempt.status = 'accepted'; await this.write(state); return; }
      const current = await this.read(record.item.id);
      if (current.raw !== state.raw) throw new RuntimeError('WORK_ITEM_CONFLICT', 'Work item changed during launch', 409);
      attempt.error = errorText(error);
      attempt.status = 'blocked'; step.status = 'blocked';
      attempt.blockReason = error instanceof RuntimeError && ['WORK_ITEM_ADMISSION_CONFLICT', 'TASK_IDEMPOTENCY_CONFLICT'].includes(error.code) ? 'admission_conflict' : 'reconcile_required';
      escalate(record.item, 'blocked', attempt.error);
      await this.write(state);
    }
  }
  /** 按固定 admission 核对已接受事实：true 同一映射；false 无接受；'conflict' 同 key 异载荷。 */
  private readAccepted(admission: TaskAdmissionV1): boolean | 'conflict' {
    const accepted = this.repos.execution.getAcceptedTask(admission.taskId);
    if (!accepted) return false;
    if (admission.request && accepted.request && canonicalExecutionJson(accepted.request) !== canonicalExecutionJson(admission.request)) return 'conflict';
    return true;
  }
  /** 人工已确认的原轮结果才可解锁；先验证全部阻塞步骤，防止部分恢复后重复派发。 */
  private async reconcileBlocked(state: RecordState): Promise<boolean> {
    const record = state.value;
    if (record.cancellationActor || !record.actor || record.item.steps.some(step => step.status === 'cancelled')
      || record.item.delivery.status === 'not_requested' && record.item.error?.startsWith('Cancellation')) return false;
    const blocked = record.item.steps.filter(step => step.status === 'blocked');
    if (!blocked.length) return false;
    // Local drift already forbids recovery; still use the normal blocked-child stop path.
    // Do not repeat live membership checks until the frozen configuration can match.
    const parent = await this.repos.sessions.get(record.item.parentSessionId);
    if (parent && parent.source !== 'work_item') {
      if (parent.archivedAt || ['stopped', 'failed'].includes(parent.state)) throw new RuntimeError('WORK_ITEM_PARENT_INACTIVE', 'Parent session is not runnable', 409);
      if (this.parentFingerprint(parent) !== record.parentFingerprint) throw new RuntimeError('WORK_ITEM_CONFIG_DRIFT', 'Parent configuration changed; this work item is blocked', 409);
      for (const [agentId, frozen] of Object.entries(record.agents)) {
        const agent = await this.repos.agents.get(agentId);
        if (!agent || fingerprint(agent) !== frozen.fingerprint) throw new RuntimeError('WORK_ITEM_CONFIG_DRIFT', 'Agent configuration changed; this work item is blocked', 409);
      }
    }
    await this.assertExecution(record, true);
    for (const step of blocked) {
      const attempt = last(step)!;
      const admission = record.admissions?.[attempt.id];
      const accepted = admission ? this.repos.execution.getAcceptedTask(admission.taskId) : undefined;
      if (attempt.blockReason !== 'reconcile_required' || attempt.result || attempt.output || !attempt.sessionId || !attempt.runtimeAttemptId
        || !admission?.request || !accepted?.request || attempt.taskId !== admission.taskId || this.readAccepted(admission) !== true
        || canonicalExecutionJson(accepted.request.actor) !== canonicalExecutionJson(record.actor)) return false;
      const session = await this.repos.sessions.get(attempt.sessionId);
      if (session?.source !== 'work_item' || session.sourceId !== attempt.id) return false;
      const projection = this.repos.execution.getTaskExecutionState(admission.taskId);
      if (projection?.attempts.find(value => value.number === 1)?.attemptId !== attempt.runtimeAttemptId) return false;
      const read = readWorkAttemptResult({ execution: this.repos.execution }, attempt.sessionId, admission.taskId, attempt.runtimeAttemptId);
      if (read.status !== 'settled' || !['completed', 'failed'].includes(read.result.outcome) || projection.task.currentAttemptId !== read.result.attemptId) return false;
      const settlement = projection.attempts.find(value => value.attemptId === read.result.attemptId)?.settlement;
      if (settlement?.kind !== 'manual' || settlement.decision.action !== 'confirm_result'
        || settlement.decision.actor.kind !== 'installation_owner' && canonicalExecutionJson(settlement.decision.actor) !== canonicalExecutionJson(record.actor)) return false;
    }
    record.item.status = 'running'; delete record.item.error;
    for (const step of blocked) {
      // Manual confirmation already required proof that the original resources stopped.
      const attempt = last(step)!;
      if (!record.stoppedAttempts.includes(attempt.id)) record.stoppedAttempts.push(attempt.id);
      await this.observeAttempt(state, step);
    }
    return true;
  }
  /** 读取固定首轮及安全自动重试的权威结果；unknown/legacy/越界/摘要冲突持久 blocked。 */
  private async observeAttempt(state: RecordState, step: WorkStep): Promise<void> {
    const record = state.value; const attempt = last(step)!;
    // 冻结后下游只读冻结快照。
    if (attempt.result) { attempt.status = 'completed'; step.status = 'completed'; return; }
    if (attempt.output) { attempt.status = 'completed'; step.status = 'completed'; return; }
    const admission = record.admissions?.[attempt.id];
    if (!admission) { await this.blockAttempt(state, step, 'admission_conflict', 'Work attempt has no fixed task admission'); return; }
    const read = observeAdmittedTask(this.repos.execution, attempt.sessionId!, admission.taskId, attempt.runtimeAttemptId, { kind: 'work_attempt', taskId: attempt.taskId });
    if (read.status === 'not_claimed' || read.status === 'cancelled_before_claim' || (read.status === 'contradiction' && read.reason === 'missing_first_attempt')) {
      const status = read.status === 'not_claimed' ? 'queued' : read.taskStatus;
      if (status === 'queued') {
        if (attempt.status !== 'accepted') { attempt.status = 'accepted'; attempt.updatedAt = time(); await this.write(state); }
        return;
      }
      if (status !== 'cancelled') {
        await this.blockAttempt(state, step, 'reconcile_required', `Task ${status} has no recorded attempt`); return;
      }
      attempt.status = 'cancelled'; attempt.updatedAt = time(); step.status = 'cancelled';
      if (record.item.compare) attempt.error = '这份尝试在开始执行前被取消';
      if (record.item.compare || ['cancelling', 'cancelled'].includes(record.item.status)) {
        await this.write(state);
        return;
      }
      attempt.error = 'Selected task was cancelled before execution';
      record.item.status = 'blocked';
      record.item.error = `Step ${step.id} task was cancelled before execution; workflow blocked`;
      await this.haltBlocked(state);
      await this.write(state);
      return;
    }
    if (('firstAttemptId' in read && !attempt.runtimeAttemptId) || (read.status === 'in_progress' && attempt.status !== 'accepted')) {
      attempt.runtimeAttemptId = read.firstAttemptId;
      if (read.status === 'in_progress') attempt.status = 'accepted';
      attempt.updatedAt = time();
      await this.write(state);
      // A receipt can settle the task during this write. Observe the pinned attempt again before acting.
      return this.observeAttempt(state, step);
    }
    if (read.status === 'result_error' || (read.status === 'contradiction' && read.reason === 'attempt_scope_mismatch')) {
      const message = errorText(read.error);
      attempt.status = 'blocked'; attempt.blockReason = 'reconcile_required'; attempt.error = message; attempt.updatedAt = time();
      step.status = 'blocked';
      escalate(state.value.item, 'blocked', message);
      await this.write(state); return;
    }
    if (read.status === 'contradiction') {
      if (read.reason === 'task_missing') {
        if (attempt.status === 'accepted') await this.blockAttempt(state, step, 'admission_conflict', 'Accepted work task is missing from the execution ledger');
      } else if (read.reason === 'first_attempt_changed') {
        await this.blockAttempt(state, step, 'reconcile_required', 'Fixed number=1 attempt identity changed');
      } else {
        await this.blockAttempt(state, step, 'admission_conflict', read.reason === 'task_id_changed' ? 'Attempt task id no longer matches its admission' : 'Task belongs to another work session');
      }
      return;
    }
    if (read.status === 'legacy_input_unverifiable') {
      await this.blockAttempt(state, step, 'legacy_input_unresolved', 'Accepted task input options cannot be verified (INPUT_OPTIONS_UNVERIFIABLE)'); return;
    }
    if (read.status === 'in_progress') {
      if (this.executionExpired(step)) {
        if (!record.actor) { await this.blockAttempt(state, step, 'reconcile_required', 'Execution timed out and its actor cannot be verified'); return; }
        try { if (await bounded(this.options.runtime.stopWorkItemSession(attempt.sessionId!, record.actor), 10_000)) record.stoppedAttempts.push(attempt.id); } catch { /* Preserve uncertainty. */ }
        attempt.status = 'blocked'; step.status = 'blocked';
        attempt.blockReason = 'reconcile_required'; attempt.error = 'Execution exceeded the one-hour limit; inspect external effects before retry';
        await this.write(state);
      }
      return;
    }
    if (read.status === 'result_blocked') {
      if (read.reason === 'legacy_output_unresolved') attempt.resultBoundary = 'legacy_output_unresolved';
      await this.blockAttempt(state, step, read.reason, `Work attempt result is ${read.reason}`);
      return;
    }

    const { result } = read;
    attempt.updatedAt = time();
    if (result.outcome === 'completed') {
      if (!result.output.text.trim()) {
        attempt.status = 'failed'; attempt.error = 'No complete task-bounded generated result'; step.status = 'failed';
        escalate(state.value.item, 'failed'); await this.write(state); return;
      }
      attempt.result = result; attempt.output = result.output; attempt.resultBoundary = 'verified'; attempt.status = 'completed'; step.status = 'completed';
      delete attempt.error; delete attempt.blockReason;
      await this.write(state); return;
    }
    if (result.outcome === 'failed') {
      delete attempt.blockReason;
      attempt.status = 'failed'; attempt.error = 'Agent execution failed; inspect child task evidence'; step.status = 'failed';
      escalate(state.value.item, 'failed'); await this.write(state); return;
    }
    await this.blockAttempt(state, step, 'reconcile_required', `Execution ${result.outcome}; previous resources and external effects require reconciliation`);
  }
  /**
   * A settled child never takes another task (a retry starts a new attempt), so stop it once its result is saved.
   * The stop runs off the tick and is not recorded (cancel and halt skip settled steps), so a slow child neither
   * holds other work nor changes the revision a card was just rendered with. Runtime idle cleanup remains the fallback.
   */
  private reclaim(record: StoredWork, step: WorkStep) {
    const attempt = last(step); const actor = record.actor;
    if (!['completed', 'failed'].includes(step.status) || !attempt?.sessionId || !actor || record.stoppedAttempts.includes(attempt.id)) return;
    this.effect('reclaim:' + attempt.id, async () => { await bounded(this.options.runtime.stopWorkItemSession(attempt.sessionId!, actor), 10_000); });
  }
  private async haltBlocked(state: RecordState) {
    for (const step of state.value.item.steps) {
      if (!['running', 'blocked'].includes(step.status)) continue;
      const attempt = last(step);
      if (!attempt || state.value.stoppedAttempts.includes(attempt.id)) continue;
      if (!state.value.actor) {
        if (step.status !== 'blocked' || attempt.status !== 'blocked' || !attempt.blockReason || !attempt.error) attempt.updatedAt = time();
        step.status = 'blocked'; attempt.status = 'blocked';
        attempt.blockReason ??= 'reconcile_required'; attempt.error ??= 'Parent work is blocked; the creating actor cannot be verified';
        continue;
      }
      let stopped = false;
      try {
        stopped = await bounded(this.options.runtime.stopWorkItemSession(attempt.sessionId!, state.value.actor), 10_000);
      } catch { /* A failed stop is explicitly unresolved. */ }
      if (stopped) state.value.stoppedAttempts.push(attempt.id);
      // Stopping a blocked work also cancels siblings that never reached an execution attempt.
      // Preserve that cancelled task; only a fully verified, unsubmitted sibling may become pending again.
      if (stopped && step.status === 'running' && !attempt.blockReason && !attempt.result && !attempt.output && !attempt.runtimeAttemptId && !state.value.cancellationActor) {
        const admission = state.value.admissions?.[attempt.id];
        const accepted = admission && this.repos.execution.getAcceptedTask(admission.taskId);
        const projection = admission && this.repos.execution.getTaskExecutionState(admission.taskId);
        const session = attempt.sessionId && await this.repos.sessions.get(attempt.sessionId);
        const resources = attempt.sessionId ? this.repos.execution.getResources(attempt.sessionId) : [];
        let authorized = false;
        try { await this.assertExecution(state.value, true); authorized = true; } catch { /* Revoked parents remain blocked. */ }
        if (authorized && admission?.kind === 'canonical' && admission.request && attempt.taskId === admission.taskId
          && accepted?.input?.version === 2 && accepted.request && this.readAccepted(admission) === true
          && canonicalExecutionJson(accepted.request.actor) === canonicalExecutionJson(state.value.actor)
          && session && session.source === 'work_item' && session.sourceId === attempt.id && accepted.task.sessionId === session.id && admission.request.sessionId === session.id
          && projection?.task.status === 'cancelled' && !projection.task.currentAttemptId && !projection.attempts.length && !projection.steering
          && resources.every(resource => resource.stage === 'not_created'
            || resource.kind === 'operation' && resource.stage === 'created'
            || resource.purpose === 'acp_native_context' && resource.stage === 'created'
            || resource.observations.at(-1)?.state === 'gone')) {
          attempt.status = 'cancelled'; attempt.updatedAt = time(); step.status = 'pending';
          continue;
        }
      }
      if (step.status !== 'blocked' || attempt.status !== 'blocked' || !attempt.blockReason) attempt.updatedAt = time();
      step.status = 'blocked'; attempt.status = 'blocked';
      // 已带具体 blockReason 的尝试（如结果超限/摘要冲突）保留原始错误，只补停止事实。
      if (!attempt.blockReason) {
        attempt.blockReason = 'reconcile_required';
        attempt.error = state.value.stoppedAttempts.includes(attempt.id) ? 'Execution stopped because the parent work is blocked; inspect effects before retry' : 'Parent work is blocked; execution-resource stop could not be proven';
      }
    }
  }

  /** 对比阶段的写入：只在目标仍在执行时生效，取消或关闭之后迟到的结果丢弃。 */
  private mutateComparison(id: string, change: (compare: WorkComparison, item: WorkItem) => void): Promise<boolean> {
    return serialByKey(this.locks, id, async () => {
      if (this.closed) return false;
      const state = await this.read(id);
      const item = state.value.item;
      if (!item.compare || item.status !== 'running') return false;
      change(item.compare, item);
      await this.write(state);
      return true;
    });
  }
  /**
   * 全部尝试结束后逐份固定改动并验证（一份一份来，避免几条验证命令抢同一批端口、数据库）。
   * 每一步先落库再做下一步：重启后已有结果的不再处理，发起过的验证按它自己的记录认定，不重跑。
   */
  private async evaluateComparison(id: string) {
    for (;;) {
      if (this.closed) return;
      const { value } = await this.read(id);
      const compare = value.item.compare;
      if (!compare || value.item.status !== 'running') return;
      const step = value.item.steps.find(step => !compare.results[step.id] || compare.results[step.id]!.verification === 'running');
      if (!step) break;
      let result = compare.results[step.id];
      if (!result) {
        result = await this.collectAttempt(value, step);
        if (!await this.mutateComparison(id, current => { current.results[step.id] = result!; })) return;
      }
      if (result.verification !== 'running') continue;
      const verified = await this.verifyAttempt(value, step);
      if (!await this.mutateComparison(id, current => { Object.assign(current.results[step.id]!, verified); })) return;
    }
    await this.mutateComparison(id, (compare, item) => {
      const entries = item.steps.map(step => [step.id, compare.results[step.id]!] as [string, WorkComparisonResult]);
      compare.recommendation = recommendComparison(entries, Boolean(compare.verificationCommand));
      if (entries.some(([, result]) => selectableResult(result))) { item.status = 'waiting'; delete item.error; }
      else { item.status = 'failed'; item.error = compare.recommendation.reason; }
    });
  }
  private async collectAttempt(record: StoredWork, step: WorkStep): Promise<WorkComparisonResult> {
    const compare = record.item.compare!;
    const attempt = last(step);
    const session = attempt?.sessionId ? await this.repos.sessions.get(attempt.sessionId) : undefined;
    // 先等步骤结束时发起的回收做完，免得它的停止动作打断随后的验证。
    if (attempt) await this.effects.get('reclaim:' + attempt.id);
    let stopped = !session;
    if (session && record.actor) {
      try { stopped = await bounded(this.options.runtime.stopWorkItemSession(session.id, record.actor), 10_000); } catch { stopped = false; }
    }
    const outcome = step.status === 'skipped' ? 'not_started' : stopped && step.status === 'completed' ? 'completed' : step.status === 'failed' ? 'failed' : 'unknown';
    const result: WorkComparisonResult = { outcome, verification: compare.verificationCommand ? 'not_run' : 'not_configured' };
    if (!stopped) result.note = '无法确认执行进程已经停止，它的目录可能还在变化';
    else if (outcome === 'not_started') result.note = '另一份尝试结果未知，占着这个仓库的执行位置，这一份没有开始';
    else if (outcome !== 'completed') result.note = attempt?.error;
    if (!session || !attempt?.taskId) return result;
    const projection = this.repos.execution.getTaskExecutionState(attempt.taskId);
    const startedAt = projection?.attempts.find(value => value.number === 1)?.createdAt;
    if (startedAt) result.durationMs = Math.max(0, Date.parse(projection!.task.updatedAt) - Date.parse(startedAt));
    const usage = await this.repos.usage.totals({ sessionId: session.id });
    if (usage.entries && !usage.unavailable) result.usage = { inputTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens, outputTokens: usage.outputTokens, ...(usage.unknownCostEntries ? {} : { costUsd: usage.costUsd }) };
    if (!stopped) return result;
    if (outcome === 'completed' && attempt.output) result.tradeoffs = extractTradeoffs(attempt.output.text);
    try {
      const workspace = await this.options.runtime.getWorkspace(session.id);
      if (workspace?.state !== 'ready') throw new Error('独立工作目录不可用');
      const captured = await captureAttempt(workspace.cwd, compare.baselineCommit, compareRef(record.item.id, step.id));
      result.commit = captured.commit; result.summary = captured.summary; result.files = captured.files;
      await writeTurnDiffRecord(this.repos.config, { version: 1, sessionId: session.id, taskId: attempt.taskId, gitDir: captured.gitDir, before: captured.baselineTree, after: captured.tree, summary: captured.summary, startedAt: attempt.createdAt, finishedAt: attempt.updatedAt });
      result.diff = { sessionId: session.id, taskId: attempt.taskId };
    } catch (error) { result.note = `没能记录改动：${errorText(error)}`; }
    if (compare.verificationCommand && selectableResult(result)) result.verification = 'running';
    return result;
  }
  private async verifyAttempt(record: StoredWork, step: WorkStep): Promise<Pick<WorkComparisonResult, 'verification' | 'note'>> {
    const sessionId = last(step)!.sessionId!;
    const id = record.item.id;
    const adopt = (status: string, error?: string): Pick<WorkComparisonResult, 'verification' | 'note'> => status === 'passed' || status === 'failed' || status === 'timed_out'
      ? { verification: status }
      : status === 'unverified' ? { verification: 'unverified', note: '验证过程中目录里的代码发生了变化，这次结果不能算数' }
      : { verification: 'unknown', note: error ?? '验证被中断（例如服务重启），没有自动重跑' };
    try {
      const existing = (await this.options.runtime.getVerifications(sessionId))[0];
      if (existing) return adopt(existing.status, existing.error);
      const run = await this.options.runtime.runWorkItemVerification(sessionId, { command: record.item.compare!.verificationCommand!, timeoutSeconds: COMPARE_VERIFICATION_TIMEOUT_SECONDS }, async () => {
        const { value } = await this.read(id);
        await this.assertExecution(value);
        if (value.compareCommandByUser) await this.assertCommandAllowed(value.item.parentSessionId, value.actorId);
      });
      return adopt(run.status, run.error);
    } catch (error) { return { verification: 'unknown', note: `验证没有执行完：${errorText(error)}` }; }
  }
  /**
   * 人挑定一份。交付的是对比时固定下来的那个提交。应用到源目录前要求源目录和开始时一致；
   * 应用意图先落库，进程中断后不会再套第二次。
   */
  async chooseComparison(parentSessionId: string, id: string, input: ChooseComparisonInput, actorId?: string): Promise<WorkItem> {
    const { expectedRevision, stepId, mode } = chooseComparisonSchema.parse(input);
    return serialByKey(this.locks, id, async () => {
      const state = await this.owned(parentSessionId, id, actorId); this.revision(state, expectedRevision);
      const { item } = state.value; const compare = item.compare;
      if (!compare) throw new RuntimeError('WORK_ITEM_NOT_COMPARISON', '这个目标不是多份对比', 409);
      if (compare.choice) throw new RuntimeError('WORK_ITEM_ALREADY_CHOSEN', compare.choice.applied ? '已经选定过了' : '上一次应用被中断，结果未知。请先检查源目录里的改动，需要时用那份尝试的工作目录手动合并', 409);
      if (item.status !== 'waiting') throw new RuntimeError('WORK_ITEM_NOT_CHOOSABLE', '对比结果还没出齐，或目标已经结束', 409);
      const result = compare.results[stepId];
      if (!selectableResult(result)) throw new RuntimeError('WORK_ITEM_NOT_CHOOSABLE', '这份尝试不能选：它没有正常完成，或没有任何改动', 409);
      const branch = mode === 'branch' ? compareBranch(item.id, stepId) : undefined;
      if (branch) await createCompareBranch(state.value.cwd, branch, result!.commit!);
      else {
        if (!this.options.runtime.canPrepareWorkItemWorkspace(state.value.cwd)) throw new RuntimeError('COMPARE_SOURCE_BUSY', '源目录里还有任务在执行，等它结束后再应用', 409);
        compare.choice = { stepId, mode, applied: false };
        await this.write(state);
        try { await applyCompareChange(state.value.cwd, { commit: compare.baselineCommit, ref: state.value.compareRef }, result!.commit!, state.value.compareSource); }
        catch (error) { delete compare.choice; await this.write(state); throw error; }
      }
      compare.choice = { stepId, mode, ...(branch ? { branch } : {}), applied: true };
      const title = item.plan.steps.find(step => step.id === stepId)!.title;
      const text = branch ? `已选定「${title}」。改动在分支 ${branch} 上（起点 ${compare.baselineCommit.slice(0, 10)}），源目录没有改动。`
        : `已选定「${title}」。改动已应用到源目录，尚未提交。`;
      item.output = { text, digest: hash(text), stepId }; item.status = 'completed'; delete item.error;
      await this.write(state); this.scheduleDelivery(item.id);
      return this.view(state.value);
    });
  }
  /**
   * 人确认后清理没选中的独立工作目录。走已有的清理检查：有未提交改动、未推送提交或忽略文件的一律保留并说明原因；
   * 结果未知的不归档也不清理。
   */
  async cleanupComparison(parentSessionId: string, id: string, expectedRevision: number, actorId?: string): Promise<WorkItem> {
    return serialByKey(this.locks, id, async () => {
      const state = await this.owned(parentSessionId, id, actorId); this.revision(state, expectedRevision);
      const { item } = state.value; const compare = item.compare;
      if (!compare) throw new RuntimeError('WORK_ITEM_NOT_COMPARISON', '这个目标不是多份对比', 409);
      if (!['completed', 'cancelled', 'failed'].includes(item.status)) throw new RuntimeError('WORK_ITEM_NOT_CLEANABLE', '选定或取消之后才能清理', 409);
      const actor = actorId === installationOwnerTaskActor ? { kind: 'installation_owner', id: installationOwnerTaskActor } satisfies ExecutionActor : state.value.actor;
      const entries: NonNullable<WorkComparison['cleanup']> = [];
      for (const step of item.steps) {
        const sessionId = last(step)?.sessionId;
        if (step.id === compare.choice?.stepId || !sessionId) continue;
        const session = await this.repos.sessions.get(sessionId);
        if (!session) continue;
        const workspace = await this.options.runtime.getWorkspace(sessionId).catch(() => undefined);
        const path = workspace?.repoRoot ?? session.cwd;
        if (step.status === 'blocked' || compare.results[step.id]?.outcome === 'unknown') { entries.push({ stepId: step.id, removed: false, path, reason: '结果未知，请先在执行记录里核对' }); continue; }
        try {
          if (!session.archivedAt) await this.options.runtime.archive(sessionId, actor);
          // 平台每轮往会话目录写的高危策略文件不是用户内容，归档后不再使用；不删它，跑过任务的目录永远过不了清理检查。
          if (workspace?.mode === 'worktree') await rm(join(session.cwd, '.dutydeck', 'security', 'sessions', `${sessionId}.json`), { force: true });
          const preview = await this.options.runtime.getWorkspaceCleanupPreview(sessionId);
          if (!preview.cleanedAt) {
            if (!preview.canClean) { entries.push({ stepId: step.id, removed: false, path, reason: preview.blockers.map(blocker => blocker.message).join('；') }); continue; }
            await this.options.runtime.cleanWorkspace(sessionId, preview.fingerprint);
          }
          await dropCompareRefs(state.value.cwd, compareRef(item.id, step.id), workspace?.branch);
          entries.push({ stepId: step.id, removed: true, path });
        } catch (error) { entries.push({ stepId: step.id, removed: false, path, reason: errorText(error) }); }
      }
      compare.cleanup = entries;
      await this.write(state);
      return this.view(state.value);
    });
  }

  private scheduleDelivery(id: string) {
    if (!this.options.deliver) return;
    this.effect('delivery:' + id, async () => {
      let state = await this.read(id);
      const item = state.value.item;
      if (item.status !== 'completed' || !['pending', 'error'].includes(item.delivery.status)) return;
      // 最多 DELIVERY_MAX_ATTEMPTS 次；本实例失败过的按 1、2 分钟退避，没到时间不发也不写库。
      if (item.delivery.status === 'error' && (item.delivery.attempts >= DELIVERY_MAX_ATTEMPTS
        || this.failedDeliveries.has(id) && item.delivery.nextAttemptAt && item.delivery.nextAttemptAt > time())) return;
      try { await this.assertExecution(state.value, true); }
      catch (error) {
        if (this.closed) return;
        item.delivery.attempts++; failDelivery(item.delivery, errorText(error)); await this.write(state); this.failedDeliveries.add(id); return;
      }
      item.delivery.attempts++; await this.write(state);
      let failure: string | undefined;
      try { await this.options.deliver!(this.view(state.value)); }
      catch (error) { failure = errorText(error); }
      if (this.closed) return;
      // A late external response may only update this delivery attempt. Never
      // overwrite a newer graph, cancellation, or independently retried send.
      state = await this.read(id);
      const current = state.value.item;
      if (current.status !== 'completed' || current.delivery.attempts !== item.delivery.attempts || current.output?.digest !== item.output?.digest || !['pending', 'error'].includes(current.delivery.status)) return;
      if (failure === undefined) { current.delivery.status = 'delivered'; delete current.delivery.error; delete current.delivery.nextAttemptAt; }
      else failDelivery(current.delivery, failure);
      await this.write(state);
      if (failure !== undefined) this.failedDeliveries.add(id);
    });
  }
  async close() {
    this.closed = true; clearInterval(this.timer);
    // External sends are owned/aborted by the host. Their late continuations
    // are fenced above and must never touch repositories after close.
    await bounded(Promise.allSettled([this.ticking, ...this.locks.values()]), 1000).catch(() => {});
  }
}

/** Every dependency retains its attribution; only the exact same attempt artifact shares a body. */
export function renderWorkUpstream(inputs: Array<{ stepId: string; status: string; answer?: string; attemptId?: string; generatedResult?: { text: string; digest: string }; workspace?: { cwd: string; branch?: string; baselineCommit?: string } }>): string {
  const counts = new Map<string, number>();
  const keyFor = (input: typeof inputs[number]) => input.attemptId && input.generatedResult && promptDigest(input.generatedResult.text) === input.generatedResult.digest
    ? JSON.stringify([input.attemptId, input.generatedResult.digest, input.generatedResult.text]) : undefined;
  for (const input of inputs) { const key = keyFor(input); if (key) counts.set(key, (counts.get(key) ?? 0) + 1); }
  if (![...counts.values()].some(count => count > 1)) return JSON.stringify(inputs);
  const bodies: Array<{ artifactId: string; text: string }> = [];
  const seen = new Map<string, string>();
  const dependencies = inputs.map(input => {
    const output = input.generatedResult;
    const key = keyFor(input);
    if (!key || !output || counts.get(key)! < 2) return input;
    let artifactId = seen.get(key);
    if (!artifactId) { artifactId = `artifact_${bodies.length + 1}`; seen.set(key, artifactId); bodies.push({ artifactId, text: output.text }); }
    return { ...input, generatedResult: { digest: output.digest, artifactId } };
  });
  return JSON.stringify({ dependencies, artifacts: bodies });
}
