import { RuntimeError, type AgentDriver, type DriverTranscriptSourceObservation, type RepositoryBundle, type SessionInsightLiveSourcesWriter, type Session, type TranscriptSourceObservation } from '@dutydeck/shared';
import type { RuntimeSessionMutations } from '../ownership.js';
import { canonicalizeDataRoot, createTranscriptSourceKeys } from '../session-insight-source.js';
import type { DriverRegistry } from './driver-registry.js';
import type { DriverSupervisor } from './driver-supervisor.js';
import type { RuntimeHost } from './host-ports.js';

/** 启动期（资源尚未 ready）driver transcript source 观察的有界缓冲上限。 */
const INSIGHT_SOURCE_MAX_PENDING = 64;

/** 一条 transcript source 订阅的冻结上下文与启动期 pending 缓冲。 */
export interface InsightSourceSubscription {
  readonly sessionId: string;
  readonly driverInstanceId: string;
  readonly generation: number;
  readonly driver: AgentDriver;
  /** 取消 driver 侧订阅的回调（subscribe 返回后填充）。 */
  unsubscribe?: () => void;
  /** false=启动期，观察入 pending；true=资源 ready 后，观察直接核验入队。 */
  ready: boolean;
  /** ready 前的有界观察缓冲，按到达顺序，采纳后 flush 一次。 */
  pending: DriverTranscriptSourceObservation[];
}

interface InsightSourceDependencies {
  registry: Pick<DriverRegistry, 'supports' | 'method'>;
  repos: Pick<RepositoryBundle, 'sessions'>;
  options: Pick<RuntimeHost, 'log'>;
  supervisor: Pick<DriverSupervisor, 'drivers'>;
  sessionGenerations: ReadonlyMap<string, number>;
  /** 每个 driver 一条 transcript source 订阅状态（含启动期有界 pending 缓冲）。 */
  insightSourceSubs: WeakMap<AgentDriver, InsightSourceSubscription>;
  /** Session Insight live 来源写入器，initialize 建立真实 claim 后绑定一次。 */
  insightWriter(): SessionInsightLiveSourcesWriter | undefined;
  /** 本实例稳定 ID（configs: insight.instance_id），重启不变；sourceSessionKey 的组成部分。 */
  insightInstanceId(): string | undefined;
  hasBinding(): boolean;
  shuttingDown(): boolean;
}

/** Session Insight transcript source 订阅与受控写路径；状态字段留在 DutydeckRuntime 上。 */
export class InsightSources {
  constructor(private readonly mutations: RuntimeSessionMutations, private readonly deps: InsightSourceDependencies) {}

  /**
   * 在 start/attach 前订阅 driver 的 transcript source 观察。
   * driverInstanceId 必须与 T2 anchor 严格一致（绝不新造 ID）：
   *  - controlled-v1（ACP）：lifecycle operation 行 id（context.driverInstanceId）。
   *  - local-only（PTY）：local_only 子资源行 id（context.driverInstanceId，即 resourceId）。
   *
   * 启动期（资源尚未 created / 当前 driver 尚未就绪）driver 就可能上报 launch / native
   * 观察；这些观察先进有界 pending 缓冲，driver 被采纳且资源 ready 后由
   * flushInsightSources 落库，绝不静默丢弃。换 driver / stop / 未采纳时整段缓冲随订阅取消丢弃。
   */
  subscribeInsightSources(
    session: Session,
    driver: AgentDriver,
    generation: number,
    driverInstanceId: string
  ): void {
    if (!this.deps.registry.supports(driver, 'subscribeTranscriptSource')) return;
    // 同 driver 重复订阅（不应发生）时先取消旧的，避免重复回调。
    this.deps.insightSourceSubs.get(driver)?.unsubscribe?.();
    const sub: InsightSourceSubscription = {
      sessionId: session.id,
      driverInstanceId,
      generation,
      driver,
      ready: false,
      pending: []
    };
    this.mutations.capture(sub);
    const unsubscribe = driver.subscribeTranscriptSource(observation => {
      this.acceptInsightSourceObservation(sub, observation);
    });
    sub.unsubscribe = unsubscribe;
    this.deps.insightSourceSubs.set(driver, sub);
  }

  unsubscribeInsightSources(driver: AgentDriver): void {
    const sub = this.deps.insightSourceSubs.get(driver);
    if (!sub) return;
    this.deps.insightSourceSubs.delete(driver);
    // 取消即作废启动期缓冲（未采纳 / 已换 driver / stop），杜绝迟到回调落库。
    sub.pending.length = 0;
    if (sub.unsubscribe) { try { sub.unsubscribe(); } catch { /* 取消失败不影响 stop / 结算。 */ } }
  }

  /**
   * 接收一条观察：ready 前入有界缓冲；ready 后直接异步核验并入队。
   * 不做 setTimeout 轮询——ready 由 reconnect / attach 采纳路径显式触发 flush。
   */
  private acceptInsightSourceObservation(
    sub: InsightSourceSubscription,
    raw: DriverTranscriptSourceObservation
  ): void {
    if (!sub.ready) {
      if (sub.pending.length >= INSIGHT_SOURCE_MAX_PENDING) sub.pending.shift();
      sub.pending.push(raw);
      return;
    }
    // best-effort: Insight observations are independent of task execution.
    void this.processInsightSourceObservation(sub, raw).catch(() => {});
  }

  /**
   * driver 已采纳、资源 created 后调用：标记 ready 并把启动期缓冲按序 flush。
   * 在 mutations.write 内调用（localResources.ready 同一事务之后），此时当前 run 已确定。
   */
  flushInsightSources(driver: AgentDriver): void {
    const sub = this.deps.insightSourceSubs.get(driver);
    if (!sub || sub.ready) return;
    sub.ready = true;
    const pending = sub.pending.splice(0);
    for (const raw of pending) this.acceptInsightSourceObservation(sub, raw);
  }

  /**
   * 单条 driver 来源观察的受控写路径（设计 3.2）：
   *  1. 回调入口的 sub 已冻结 session/driverInstance/generation/owner/driver。
   *  2. realpath(dataRoot) 等异步核验在 mutation 写队列之外完成；await 前后都复查 fence，
   *     因此跨 replace / claim revoke 的 in-flight 回调在 await 后被丢弃。
   *  3. mutations.run(owner) → mutations.write(sessionId) 内：先 await 读当前 ledger session
   *     （此读在 fence 复查之前），随后同步复查 owner/generation/当前 driver 并用当前 runId
   *     组装 observation，紧接着在无 await 的同一同步段 appendObserved；T2 在同一 BEGIN IMMEDIATE
   *     内再 validateClaim 并核对 run / 资源归属 / native identity。
   * 失败只记脱敏诊断，绝不抛出影响任务结算；不升级 driver 的 proofKind。
   */
  private async processInsightSourceObservation(
    sub: InsightSourceSubscription,
    raw: DriverTranscriptSourceObservation
  ): Promise<void> {
    try {
      // await 前的活 fence 快照；realpath 挂起期间若被 revoke / 换 driver，await 后复查即丢弃。
      if (!this.insightFenceLive(sub)) return;
      const instanceId = this.deps.insightInstanceId();
      if (!this.deps.hasBinding() || !this.deps.insightWriter() || !instanceId) return;
      // 异步 realpath 在写队列外；仅核准非密钥 dataRoot 元信息。
      const canonicalRoot = await canonicalizeDataRoot(raw.dataRoot);
      // await 后复查：owner / generation / 当前 driver 任一变化（replace、revoke、stop）都丢弃。
      if (!this.insightFenceLive(sub)) return;
      const keys = createTranscriptSourceKeys(
        instanceId,
        raw.client,
        canonicalRoot,
        raw.nativeSessionId ?? null,
        raw.streamIdentity
      );
      // mutations.run(owner) 建立 owner ALS scope 并包裹整个 write Promise；write 把同步事务排进
      // 该 session 的串行尾队。
      const persisted = await this.mutations.runCaptured(sub, () =>
        this.mutations.write(sub.sessionId, async () => {
          // 读当前 ledger session（fence 复查之前允许的唯一 await）：activeRunId 以提交瞬间为准，
          // 不能用回调捕获时可能已过期的 run。
          const currentSession = await this.deps.repos.sessions.get(sub.sessionId);
          if (!currentSession) return;
          // 以下内存 fence 复查到 appendObserved 位于同一同步段，中间无 await。
          if (!this.insightFenceLive(sub)) return;
          const observation: TranscriptSourceObservation = {
            ...raw,
            dataRoot: canonicalRoot,
            sessionId: sub.sessionId,
            activeRunId: currentSession.runId,
            driverInstanceId: sub.driverInstanceId,
            ...(keys ? { sourceSessionKey: keys.sourceSessionKey, sourceKey: keys.sourceKey } : {})
          };
          // T2 在同一 BEGIN IMMEDIATE 内再 validateClaim 并核对 run / 资源归属 / native identity。
          this.deps.insightWriter()!.appendObserved(observation);
          return true;
        })
      ).catch((error: unknown) => {
        this.logInsightSourceDiagnostic(error, raw.observationId, sub.sessionId);
      });
      if (persisted && this.insightFenceLive(sub)) this.deps.registry.method(sub.driver, 'confirmTranscriptSource')?.(raw.observationId);
    } catch (error) {
      this.logInsightSourceDiagnostic(error, raw.observationId, sub.sessionId);
    }
  }

  /**
   * 同步复查一条订阅的 fence 是否仍活（不访问数据库、不产生 await）：
   * 未 shutdown、owner 未 revoke、generation 未变、当前 driver 仍是订阅对象且已 ready。
   */
  private insightFenceLive(sub: InsightSourceSubscription): boolean {
    return !this.deps.shuttingDown()
      && this.mutations.validCaptured(sub)
      && this.deps.sessionGenerations.get(sub.sessionId) === sub.generation
      && this.deps.supervisor.drivers.get(sub.sessionId) === sub.driver;
  }

  /** 只记 requestId / observationId / 错误码级别诊断，不打印路径或 JSONL。 */
  private logInsightSourceDiagnostic(error: unknown, observationId: string, sessionId: string): void {
    const code = error instanceof RuntimeError ? error.code : 'INSIGHT_SOURCE_OBSERVE_FAILED';
    this.deps.options.log?.warn(
      { sessionId, observationId, code },
      'session insight source observation not persisted'
    );
  }
}
