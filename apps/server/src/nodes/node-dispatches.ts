import type { ConfigRepository, TaskStatus } from '@dutydeck/shared';
import type { z } from 'zod';
import { dispatchFingerprint } from './dispatches.js';
import { DISPATCH_RETENTION_MS, type DispatchOutcome, type dispatchRequestSchema } from './protocol.js';

const LEDGER_KEY = 'nodes.link.dispatches';
interface LedgerEntry { id: string; fingerprint: string; createdAt: string; sessionId?: string; taskId?: string; error?: string }
type DispatchRequest = z.infer<typeof dispatchRequestSchema>;

export interface NodeDispatchExecutor {
  /** 校验权限和目录后创建空闲会话，返回会话编号。 */
  createSession(input: DispatchRequest['input']): Promise<string>;
  /** 带幂等键发送目标；同一个键重复发送返回原来的任务。 */
  send(sessionId: string, prompt: string, idempotencyKey: string): Promise<string>;
  taskStatus(sessionId: string, taskId: string): Promise<TaskStatus | undefined>;
}

/** 明确被拒绝、什么都没执行；其他错误都可能已经生效，交给主服务用同一编号再问。 */
export class DispatchRefused extends Error {}

/**
 * 远端机器上的派活账本。主服务断线后会用同一个编号重发，这里按编号保证只执行一次：
 * 目标只在带幂等键的发送里交给 Agent；创建会话后、记下编号前崩溃，只会多出一个没有任务的空闲会话。
 */
export class NodeDispatchLedger {
  private readonly running = new Map<string, Promise<DispatchOutcome>>();
  private saving: Promise<unknown> = Promise.resolve();
  constructor(private readonly config: ConfigRepository, private readonly executor: NodeDispatchExecutor) {}

  private async read(): Promise<LedgerEntry[]> {
    const stored = await this.config.get(LEDGER_KEY);
    return stored ? (JSON.parse(stored) as { dispatches: LedgerEntry[] }).dispatches : [];
  }
  private save(entry: LedgerEntry): Promise<void> {
    const run = this.saving.then(async () => {
      const cutoff = Date.now() - DISPATCH_RETENTION_MS;
      const others = (await this.read()).filter(item => item.id !== entry.id && Date.parse(item.createdAt) > cutoff);
      await this.config.set(LEDGER_KEY, JSON.stringify({ version: 1, dispatches: [...others, entry] }));
    });
    this.saving = run.catch(() => {});
    return run;
  }

  async outcomes(ids: string[]): Promise<DispatchOutcome[]> {
    const wanted = new Set(ids);
    return Promise.all((await this.read()).filter(entry => wanted.has(entry.id) && (entry.taskId || entry.error)).map(entry => this.outcome(entry)));
  }
  private async outcome({ id, sessionId, taskId, error }: LedgerEntry): Promise<DispatchOutcome> {
    const taskStatus = sessionId && taskId ? await this.executor.taskStatus(sessionId, taskId) : undefined;
    return { id, state: error === undefined ? 'accepted' : 'failed', ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}), ...(taskStatus ? { taskStatus } : {}), ...(error === undefined ? {} : { error: error.slice(0, 2_000) }) };
  }

  dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    const { id } = request.input;
    // 断线重连后，上一次请求可能还在启动 Agent：并到同一次执行上，再各自核对内容是否一致。
    const previous = this.running.get(id) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.execute(request));
    this.running.set(id, run);
    const settle = () => { if (this.running.get(id) === run) this.running.delete(id); };
    run.then(settle, settle);
    return run;
  }

  private async execute({ createdAt, input }: DispatchRequest): Promise<DispatchOutcome> {
    const fingerprint = dispatchFingerprint(input);
    const entry: LedgerEntry = (await this.read()).find(item => item.id === input.id) ?? { id: input.id, fingerprint, createdAt };
    if (entry.fingerprint !== fingerprint) return { id: input.id, state: 'failed', error: '这个派活编号在这台机器上已经对应另一项任务，没有执行。' };
    if (entry.taskId || entry.error !== undefined) return this.outcome(entry);
    try {
      if (Date.parse(createdAt) <= Date.now() - DISPATCH_RETENTION_MS) throw new DispatchRefused('这项任务等待超过 30 天，没有执行。仍需要时请重新派活。');
      if (!entry.sessionId) {
        entry.sessionId = await this.executor.createSession(input);
        await this.save(entry);
      }
      entry.taskId = await this.executor.send(entry.sessionId, input.prompt, input.id);
    } catch (error) {
      if (!(error instanceof DispatchRefused)) throw error;
      entry.error = error.message;
    }
    await this.save(entry);
    return this.outcome(entry);
  }
}

