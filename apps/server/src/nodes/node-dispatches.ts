import { isTerminalTaskStatus, serialByKey, type ConfigRepository, type TaskStatus, type WorkspaceMode } from '@dutydeck/shared';
import type { z } from 'zod';
import { dispatchFingerprint } from './dispatches.js';
import { DISPATCH_RETENTION_MS, type DispatchOutcome, type dispatchRequestSchema } from './protocol.js';

const LEDGER_PREFIX = 'nodes.link.dispatch.';
interface LedgerEntry { id: string; fingerprint: string; createdAt: string; sessionId?: string; workspaceMode?: WorkspaceMode; taskId?: string; taskStatus?: TaskStatus; error?: string }
type DispatchRequest = z.infer<typeof dispatchRequestSchema>;
const ledgerKey = (link: string, id: string) => `${LEDGER_PREFIX}${link}.${id}`;

export interface NodeDispatchExecutor {
  /** 校验权限和目录后创建空闲会话。 */
  createSession(input: DispatchRequest['input']): Promise<{ id: string; workspaceMode?: WorkspaceMode }>;
  /** 带幂等键发送目标；同一个键重复发送返回原来的任务。 */
  send(sessionId: string, prompt: string, idempotencyKey: string): Promise<string>;
  acceptedTaskId(sessionId: string, key: string): string | undefined;
  taskStatus(sessionId: string, taskId: string): Promise<TaskStatus | undefined>;
}

/** 明确被拒绝、什么都没执行；其他错误都可能已经生效，交给主服务用同一编号再问。 */
export class DispatchRefused extends Error {}

/**
 * 远端机器上的派活账本。主服务断线后会用同一个编号重发，这里按编号保证只执行一次：
 * 目标只在带幂等键的发送里交给 Agent；创建会话后、记下编号前崩溃，只会多出一个没有任务的空闲会话。
 * 每项一条记录，不含任务内容，长期保留。按接入身份分开：改接另一个主服务后，同样的编号是另一项任务。
 */
export class NodeDispatchLedger {
  private readonly running = new Map<string, Promise<unknown>>();
  constructor(private readonly config: ConfigRepository, private readonly executor: NodeDispatchExecutor, private readonly link: () => string) {}

  private async read(key: string): Promise<LedgerEntry | undefined> {
    const stored = await this.config.get(key);
    return stored ? JSON.parse(stored) as LedgerEntry : undefined;
  }
  private save(key: string, entry: LedgerEntry) { return this.config.set(key, JSON.stringify(entry)); }

  async outcomes(ids: string[]): Promise<DispatchOutcome[]> {
    const link = this.link();
    const found = await Promise.all(ids.map(async id => {
      const key = ledgerKey(link, id), entry = await this.read(key);
      return entry && (entry.taskId || entry.error !== undefined) ? this.outcome(key, entry) : undefined;
    }));
    return found.filter(outcome => outcome !== undefined);
  }
  private async outcome(key: string, entry: LedgerEntry): Promise<DispatchOutcome> {
    const { id, sessionId, workspaceMode, taskId, error } = entry;
    // 会话以后可能被清理，任务结束时把结果记进账本。
    const taskStatus = entry.taskStatus ?? (sessionId && taskId ? await this.executor.taskStatus(sessionId, taskId) : undefined);
    if (!entry.taskStatus && isTerminalTaskStatus(taskStatus)) await this.save(key, { ...entry, taskStatus });
    return { id, state: error === undefined ? 'accepted' : 'failed', ...(sessionId ? { sessionId } : {}), ...(workspaceMode ? { workspaceMode } : {}), ...(taskId ? { taskId } : {}), ...(taskStatus ? { taskStatus } : {}), ...(error === undefined ? {} : { error: error.slice(0, 2_000) }) };
  }

  dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    const key = ledgerKey(this.link(), request.input.id);
    // 断线重连后，上一次请求可能还在启动 Agent：并到同一次执行上，再各自核对内容是否一致。
    return serialByKey(this.running, key, () => this.execute(key, request));
  }

  private async execute(key: string, { createdAt, input }: DispatchRequest): Promise<DispatchOutcome> {
    const fingerprint = dispatchFingerprint(input);
    const entry: LedgerEntry = await this.read(key) ?? { id: input.id, fingerprint, createdAt };
    if (entry.fingerprint !== fingerprint) return { id: input.id, state: 'failed', error: '这个派活编号在这台机器上已经对应另一项任务，没有执行。' };
    if (entry.taskId || entry.error !== undefined) return this.outcome(key, entry);
    if (entry.sessionId) {
      entry.taskId = this.executor.acceptedTaskId(entry.sessionId, entry.id);
      if (entry.taskId) {
        await this.save(key, entry);
        return this.outcome(key, entry);
      }
    }
    try {
      if (Date.parse(entry.createdAt) <= Date.now() - DISPATCH_RETENTION_MS) {
        if (entry.sessionId) return { id: entry.id, sessionId: entry.sessionId, state: 'unknown', error: '派活已过期，结果未知，请到原会话核对。' };
        throw new DispatchRefused('这项任务等待超过 30 天，没有执行。仍需要时请重新派活。');
      }
      if (!entry.sessionId) {
        const session = await this.executor.createSession(input);
        entry.sessionId = session.id;
        entry.workspaceMode = session.workspaceMode;
        await this.save(key, entry);
      }
      entry.taskId = await this.executor.send(entry.sessionId, input.prompt, input.id);
    } catch (error) {
      if (!(error instanceof DispatchRefused)) throw error;
      entry.error = error.message;
    }
    await this.save(key, entry);
    return this.outcome(key, entry);
  }
}
