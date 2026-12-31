import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { isTerminalTaskStatus, mapLimit, nodeDispatchInputSchema, RuntimeError, type ConfigRepository, type NodeDispatch, type NodeDispatchInput } from '@dutydeck/shared';
import { DispatchUnreadable, ResponseTooLarge, type NodeHub } from './hub.js';
import type { NodeRegistry } from './registry.js';
import { DISPATCH_RETENTION_MS, MAX_SYNC_DISPATCHES, type DispatchOutcome } from './protocol.js';
import { RemoteRefused, RemoteSession } from './remote-session.js';

const DISPATCHES_KEY = 'nodes.dispatches';
/** 过了保留期的记录每项单独存一条，只剩编号、内容摘要和去向，长期用来认出重复的编号。 */
const ARCHIVE_PREFIX = 'nodes.dispatch.';
const MAX_WAITING_PER_NODE = 50;
const PROMPT_PREVIEW_CHARS = 200;

/** input 只在还可能重发时保留；机器确认收下后只留目标的开头。 */
type StoredDispatch = Omit<NodeDispatch, 'nodeName'> & { fingerprint: string; input?: NodeDispatchInput };
export const dispatchFingerprint = (input: NodeDispatchInput) => createHash('sha256')
  .update(JSON.stringify([input.id, input.agentId, input.prompt, input.cwd, input.permissionMode, input.workspaceMode, input.model])).digest('hex');
const inputLabels: Record<string, string> = { id: '派活编号', agentId: 'Agent', prompt: '任务内容', cwd: '工作目录', model: '模型' };
/** 所有入口都在这里校验：那台机器读不懂的内容不能进队列。 */
function checkedInput(input: NodeDispatchInput): NodeDispatchInput {
  const parsed = nodeDispatchInputSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map(issue => inputLabels[String(issue.path[0])] ?? String(issue.path[0] ?? '参数')))].join('、');
  throw new RuntimeError('NODE_DISPATCH_INVALID', `没有派活：${fields}不符合要求，可能是空的、太长或格式不对。`, 400);
}
const waiting = (item: StoredDispatch) => item.state === 'queued' || item.state === 'delivering';
const settled = (item: StoredDispatch) => !waiting(item) && (item.state !== 'accepted' || isTerminalTaskStatus(item.taskStatus));

/**
 * 主服务派给远端机器的任务。每条只属于一台机器，由主服务推送，不存在多台机器抢同一条。
 * 先落盘再发送；发出后没收到确认就保持 delivering，重新连上后带同一个编号再发，由那台机器按编号去重。
 */
export class NodeDispatchQueue {
  private readonly sending = new Map<string, Promise<void>>();
  /** 每台机器下一次心跳从第几项问起，正在补查的机器。 */
  private readonly cursors = new Map<string, number>();
  private readonly rechecking = new Set<string>();
  private saving: Promise<unknown> = Promise.resolve();

  private constructor(private readonly config: ConfigRepository, private items: StoredDispatch[], private readonly registry: NodeRegistry,
    private readonly hub: NodeHub, private readonly log: Pick<FastifyBaseLogger, 'warn'>) {}

  static async load(config: ConfigRepository, registry: NodeRegistry, hub: NodeHub, log: Pick<FastifyBaseLogger, 'warn'>) {
    const stored = await config.get(DISPATCHES_KEY);
    const queue = new NodeDispatchQueue(config, stored ? (JSON.parse(stored) as { dispatches: StoredDispatch[] }).dispatches : [], registry, hub, log);
    hub.listener = queue;
    return queue;
  }

  private update<T>(change: (items: StoredDispatch[]) => T | Promise<T>): Promise<T> {
    const run = this.saving.then(async () => {
      const cutoff = Date.now() - DISPATCH_RETENTION_MS;
      const expired = (item: StoredDispatch) => settled(item) && Date.parse(item.updatedAt) <= cutoff;
      const current = structuredClone(this.items);
      for (const item of current) {
        if (item.state !== 'queued' || Date.parse(item.createdAt) > cutoff) continue;
        item.state = 'failed';
        item.updatedAt = new Date().toISOString();
        item.error = '这项任务等待超过 30 天，没有发出。';
      }
      const draft = current.filter(item => !expired(item));
      for (const { prompt: _prompt, input: _input, ...item } of current.filter(expired)) await this.config.set(ARCHIVE_PREFIX + item.id, JSON.stringify(item));
      const result = await change(draft);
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

  private async archived(id: string): Promise<StoredDispatch | undefined> {
    const stored = await this.config.get(ARCHIVE_PREFIX + id);
    return stored ? { ...JSON.parse(stored), prompt: '' } as StoredDispatch : undefined;
  }
  /** 包括已经归档的。 */
  async lookup(id: string): Promise<NodeDispatch | undefined> {
    const item = this.items.find(candidate => candidate.id === id) ?? await this.archived(id);
    return item && this.publicView(item);
  }

  /** 返回时可能仍是 delivering：机器启动 Agent 较慢时不让调用方一直等。编号用过就返回原来那项的去向，不管过了多久。 */
  async create(nodeId: string, request: NodeDispatchInput, waitForNode: boolean, waitMs = 10_000): Promise<NodeDispatch> {
    const input = checkedInput(request), fingerprint = dispatchFingerprint(input);
    const existing = await this.update(async items => {
      const node = this.registry.find(nodeId);
      if (!node) throw new RuntimeError('NODE_NOT_FOUND', '没有这台机器，可能已经被移除。', 404);
      const used = items.find(item => item.id === input.id) ?? await this.archived(input.id);
      if (used) {
        if (used.nodeId !== nodeId || used.fingerprint !== fingerprint) throw new RuntimeError('NODE_DISPATCH_CONFLICT', '这个派活编号已经用于另一项任务，请重新提交。', 409);
        return { ...used, prompt: input.prompt.slice(0, PROMPT_PREVIEW_CHARS) };
      }
      if (!waitForNode && !this.hub.isOnline(nodeId)) throw new RuntimeError('NODE_OFFLINE', `机器「${node.name}」现在离线，没有创建任务。可以选择等它上线后自动开始，或改派到别的机器。`, 409);
      if (items.filter(item => item.nodeId === nodeId && waiting(item)).length >= MAX_WAITING_PER_NODE) throw new RuntimeError('NODE_QUEUE_FULL', `机器「${node.name}」已有 ${MAX_WAITING_PER_NODE} 项任务在等待，请先取消一些。`, 409);
      const at = new Date().toISOString();
      items.push({ id: input.id, nodeId, agentId: input.agentId, ...(input.cwd ? { cwd: input.cwd } : {}), prompt: input.prompt.slice(0, PROMPT_PREVIEW_CHARS), state: 'queued', createdAt: at, updatedAt: at, fingerprint, input });
      return undefined;
    });
    if (existing) return this.publicView(existing);
    if (this.hub.isOnline(nodeId)) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.send(input.id), new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    return this.get(input.id)!;
  }

  /** 只有还没发出的能取消；已发出的要等机器回应，之后在它的会话里停止。 */
  async cancel(id: string): Promise<NodeDispatch> {
    await this.update(async items => {
      const item = items.find(candidate => candidate.id === id) ?? await this.archived(id);
      if (!item) throw new RuntimeError('NODE_DISPATCH_NOT_FOUND', '没有这条派活记录。', 404);
      // 过期的排队任务仍保留原始输入，已收到远端结果的任务会清掉它。
      if (item.state === 'cancelled' || (item.state === 'failed' && item.input)) return;
      if (item.state !== 'queued' || this.sending.has(id)) throw new RuntimeError('NODE_DISPATCH_ALREADY_SENT', '这项任务已经发给那台机器，不能在这里取消。请打开对应会话停止它。', 409);
      item.state = 'cancelled';
      item.updatedAt = new Date().toISOString();
      delete item.input;
    });
    return (await this.lookup(id))!;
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

  private unfinished(nodeId: string, id: string) { return this.items.find(item => item.id === id && item.nodeId === nodeId && item.state === 'accepted' && !settled(item)); }

  /** 一次问不完时轮着问，前面的一直不结束也不会挡住后面的。 */
  unsettled(nodeId: string) {
    const ids = this.items.filter(item => item.nodeId === nodeId && item.state === 'accepted' && !settled(item)).map(item => item.id);
    if (ids.length <= MAX_SYNC_DISPATCHES) return ids;
    const start = (this.cursors.get(nodeId) ?? 0) % ids.length;
    this.cursors.set(nodeId, start + MAX_SYNC_DISPATCHES);
    return [...ids, ...ids].slice(start, start + MAX_SYNC_DISPATCHES);
  }

  async synced(nodeId: string, outcomes: DispatchOutcome[], asked: string[]) {
    const known = new Set<string>();
    for (const outcome of outcomes) {
      if (outcome.state === 'accepted' && !outcome.taskStatus) continue;
      known.add(outcome.id);
      const item = this.unfinished(nodeId, outcome.id);
      if (item && item.taskStatus !== outcome.taskStatus) await this.apply(outcome);
    }
    // 不等补查完成，理由同下。
    void this.recheck(nodeId, asked.filter(id => !known.has(id)));
    // 不等投递完成：一项任务启动得慢，不能拖住下一次心跳。
    for (const item of this.items.filter(candidate => candidate.nodeId === nodeId && waiting(candidate))) void this.send(item.id);
  }

  /** 那台机器的账本答不上来的，直接到会话里找这项任务；会话里也没有，就说明结果未知，不能一直显示原来的状态。 */
  private async recheck(nodeId: string, ids: string[]) {
    if (!ids.length || this.rechecking.has(nodeId)) return;
    this.rechecking.add(nodeId);
    await mapLimit(ids, 4, async id => {
      const { sessionId, taskId } = this.unfinished(nodeId, id) ?? {};
      if (!sessionId || !taskId) return;
      try {
        const taskStatus = await new RemoteSession(this.hub, nodeId, sessionId).taskStatus(taskId).catch(error => {
          if (error instanceof ResponseTooLarge || error instanceof RemoteRefused && error.code === 'SESSION_NOT_FOUND') return undefined;
          throw error;
        });
        if (this.unfinished(nodeId, id)) await this.patch(id, taskStatus ? { taskStatus } : { state: 'unknown', error: '从那台机器上查不到这项任务了，结果未知，请到那台机器上查看。' });
      } catch (error) { this.log.warn({ dispatchId: id, reason: error instanceof Error ? error.message : String(error) }, '补查派活状态失败，下次同步时再查'); }
    });
    this.rechecking.delete(nodeId);
  }

  private apply({ id, state, sessionId, workspaceMode, taskId, taskStatus, error }: DispatchOutcome) {
    return this.patch(id, { state, sessionId, workspaceMode, taskId, taskStatus, error, input: undefined });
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
      if (!current || !waiting(current)) return undefined;
      if (current.state === 'delivering') return 'resent';
      current.state = 'delivering';
      current.updatedAt = new Date().toISOString();
      return 'first';
    });
    if (!claimed) return;
    const outcome = await this.hub.dispatch(item.nodeId, { createdAt: item.createdAt, input: item.input }).catch(error => {
      if (error instanceof DispatchUnreadable) return undefined;
      throw error;
    });
    if (!outcome) {
      // 之前发过、没收到确认的，不能凭这一次的拒绝断定没有执行。
      await this.patch(id, { input: undefined, ...(claimed === 'first' ? { state: 'failed', error: '那台机器看不懂这次派活的内容，没有执行。请检查两边的 Dutydeck 版本后重新派活。' }
        : { state: 'unknown', error: '之前发出过、没有收到确认，现在那台机器看不懂重发的内容，不确定有没有执行。请到那台机器上查看。' }) });
      return;
    }
    if (outcome.id !== id) throw new Error('Node answered for another dispatch');
    // 等待期间机器可能已被移除，这时保留「结果未知」。
    if (this.items.find(candidate => candidate.id === id)?.state === 'delivering') await this.apply(outcome);
  }
}
