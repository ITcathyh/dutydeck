import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { isTerminalTaskStatus, RuntimeError, type ConfigRepository, type NodeDispatch, type NodeDispatchInput } from '@dutydeck/shared';
import type { NodeHub } from './hub.js';
import type { NodeRegistry } from './registry.js';
import { DISPATCH_RETENTION_MS, type DispatchOutcome } from './protocol.js';

const DISPATCHES_KEY = 'nodes.dispatches';
const MAX_WAITING_PER_NODE = 50;
const PROMPT_PREVIEW_CHARS = 200;

/** input 只在还可能重发时保留；机器确认收下后只留目标的开头。 */
type StoredDispatch = Omit<NodeDispatch, 'nodeName'> & { fingerprint: string; input?: NodeDispatchInput };
export const dispatchFingerprint = (input: NodeDispatchInput) => createHash('sha256')
  .update(JSON.stringify([input.id, input.agentId, input.prompt, input.cwd, input.permissionMode, input.workspaceMode, input.model])).digest('hex');
const waiting = (item: StoredDispatch) => item.state === 'queued' || item.state === 'delivering';
const settled = (item: StoredDispatch) => !waiting(item) && (item.state !== 'accepted' || isTerminalTaskStatus(item.taskStatus));

/**
 * 主服务派给远端机器的任务。每条只属于一台机器，由主服务推送，不存在多台机器抢同一条。
 * 先落盘再发送；发出后没收到确认就保持 delivering，重新连上后带同一个编号再发，由那台机器按编号去重。
 */
export class NodeDispatchQueue {
  private readonly sending = new Map<string, Promise<void>>();
  private saving: Promise<unknown> = Promise.resolve();

  private constructor(private readonly config: ConfigRepository, private items: StoredDispatch[], private readonly registry: NodeRegistry,
    private readonly hub: NodeHub, private readonly log: Pick<FastifyBaseLogger, 'warn'>) {}

  static async load(config: ConfigRepository, registry: NodeRegistry, hub: NodeHub, log: Pick<FastifyBaseLogger, 'warn'>) {
    const stored = await config.get(DISPATCHES_KEY);
    const queue = new NodeDispatchQueue(config, stored ? (JSON.parse(stored) as { dispatches: StoredDispatch[] }).dispatches : [], registry, hub, log);
    hub.listener = queue;
    return queue;
  }

  private update<T>(change: (items: StoredDispatch[]) => T): Promise<T> {
    const run = this.saving.then(async () => {
      const cutoff = Date.now() - DISPATCH_RETENTION_MS;
      const draft = structuredClone(this.items).filter(item => !settled(item) || Date.parse(item.updatedAt) > cutoff);
      const result = change(draft);
      await this.config.set(DISPATCHES_KEY, JSON.stringify({ version: 1, dispatches: draft }));
      this.items = draft;
      return result;
    });
    this.saving = run.catch(() => {});
    return run;
  }
  private patch(id: string, patch: Partial<StoredDispatch>) {
    return this.update(items => {
      const item = items.find(candidate => candidate.id === id);
      if (item) Object.assign(item, patch, { updatedAt: new Date().toISOString() });
    });
  }

  private publicView({ fingerprint: _fingerprint, input: _input, ...item }: StoredDispatch): NodeDispatch {
    return { ...item, nodeName: this.registry.find(item.nodeId)?.name ?? item.nodeId };
  }
  list(): NodeDispatch[] {
    return [...this.items].sort((left, right) => right.createdAt.localeCompare(left.createdAt)).map(item => this.publicView(item));
  }
  get(id: string): NodeDispatch | undefined {
    const item = this.items.find(candidate => candidate.id === id);
    return item && this.publicView(item);
  }

  /** 返回时可能仍是 delivering：机器启动 Agent 较慢时不让调用方一直等。 */
  async create(nodeId: string, input: NodeDispatchInput, waitForNode: boolean, waitMs = 10_000): Promise<NodeDispatch> {
    const fingerprint = dispatchFingerprint(input);
    const created = await this.update(items => {
      const node = this.registry.find(nodeId);
      if (!node) throw new RuntimeError('NODE_NOT_FOUND', '没有这台机器，可能已经被移除。', 404);
      const existing = items.find(item => item.id === input.id);
      if (existing) {
        if (existing.nodeId !== nodeId || existing.fingerprint !== fingerprint) throw new RuntimeError('NODE_DISPATCH_CONFLICT', '这个派活编号已经用于另一项任务，请重新提交。', 409);
        return false;
      }
      if (!waitForNode && !this.hub.isOnline(nodeId)) throw new RuntimeError('NODE_OFFLINE', `机器「${node.name}」现在离线，没有创建任务。可以选择等它上线后自动开始，或改派到别的机器。`, 409);
      if (items.filter(item => item.nodeId === nodeId && waiting(item)).length >= MAX_WAITING_PER_NODE) throw new RuntimeError('NODE_QUEUE_FULL', `机器「${node.name}」已有 ${MAX_WAITING_PER_NODE} 项任务在等待，请先取消一些。`, 409);
      const at = new Date().toISOString();
      items.push({ id: input.id, nodeId, agentId: input.agentId, ...(input.cwd ? { cwd: input.cwd } : {}), prompt: input.prompt.slice(0, PROMPT_PREVIEW_CHARS), state: 'queued', createdAt: at, updatedAt: at, fingerprint, input });
      return true;
    });
    if (created && this.hub.isOnline(nodeId)) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.send(input.id), new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    return this.get(input.id)!;
  }

  /** 只有还没发出的能取消；已发出的要等机器回应，之后在它的会话里停止。 */
  async cancel(id: string): Promise<NodeDispatch> {
    await this.update(items => {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new RuntimeError('NODE_DISPATCH_NOT_FOUND', '没有这条派活记录。', 404);
      if (item.state === 'cancelled') return;
      if (item.state !== 'queued' || this.sending.has(id)) throw new RuntimeError('NODE_DISPATCH_ALREADY_SENT', '这项任务已经发给那台机器，不能在这里取消。请打开对应会话停止它。', 409);
      item.state = 'cancelled';
      item.updatedAt = new Date().toISOString();
      delete item.input;
    });
    return this.get(id)!;
  }

  async nodeRemoved(nodeId: string) {
    await this.update(items => {
      for (const item of items.filter(candidate => candidate.nodeId === nodeId && !settled(candidate))) {
        item.error = item.state === 'queued' ? '机器已从主服务移除，任务没有发出。' : '机器已从主服务移除，结果未知，请到那台机器上查看。';
        item.state = item.state === 'queued' ? 'cancelled' : 'unknown';
        item.updatedAt = new Date().toISOString();
        delete item.input;
      }
    });
  }

  unsettled(nodeId: string) { return this.items.filter(item => item.nodeId === nodeId && item.state === 'accepted' && !settled(item)).slice(0, 200).map(item => item.id); }

  async synced(nodeId: string, outcomes: DispatchOutcome[]) {
    for (const outcome of outcomes) {
      const item = this.items.find(candidate => candidate.id === outcome.id);
      if (item?.nodeId === nodeId && item.state === 'accepted' && item.taskStatus !== outcome.taskStatus) await this.apply(outcome);
    }
    // 不等投递完成：一项任务启动得慢，不能拖住下一次心跳。
    for (const item of this.items.filter(candidate => candidate.nodeId === nodeId && waiting(candidate))) void this.send(item.id);
  }

  private apply({ id, state, sessionId, taskId, taskStatus, error }: DispatchOutcome) {
    return this.patch(id, { state, sessionId, taskId, taskStatus, error, input: undefined });
  }

  private send(id: string): Promise<void> {
    const running = this.sending.get(id);
    if (running) return running;
    const run = this.deliver(id).catch(error => {
      this.log.warn({ dispatchId: id, reason: error instanceof Error ? error.message : String(error) }, '派活没有得到远端机器确认，下次同步时用同一编号重试');
    }).finally(() => this.sending.delete(id));
    this.sending.set(id, run);
    return run;
  }
  private async deliver(id: string) {
    const item = this.items.find(candidate => candidate.id === id);
    if (!item?.input || !waiting(item)) return;
    // 与取消在同一个写队列里判定先后：取消先落盘的就不再发出。
    const claimed = await this.update(items => {
      const current = items.find(candidate => candidate.id === id);
      if (!current || !waiting(current)) return false;
      if (current.state === 'queued') { current.state = 'delivering'; current.updatedAt = new Date().toISOString(); }
      return true;
    });
    if (!claimed) return;
    const outcome = await this.hub.dispatch(item.nodeId, { createdAt: item.createdAt, input: item.input });
    if (outcome.id !== id) throw new Error('Node answered for another dispatch');
    // 等待期间机器可能已被移除，这时保留「结果未知」。
    if (this.items.find(candidate => candidate.id === id)?.state === 'delivering') await this.apply(outcome);
  }
}
