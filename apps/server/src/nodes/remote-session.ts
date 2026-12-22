import { z } from 'zod';
import { canApproveOperation, taskStatuses, type AgentEvent, type PermissionRequestData, type TaskStatus } from '@dutydeck/shared';
import type { NodeHub } from './hub.js';

const READ_TIMEOUT_MS = 10_000;
/** 批准、停止这类操作等得久一点：对方可能在等执行端确认。 */
const WRITE_TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 4_000;
/** 那台机器正在停止或还没就绪，什么都没执行。 */
const TRANSIENT_CODES = new Set(['RUNTIME_SHUTTING_DOWN', 'RUNTIME_NOT_INITIALIZED']);

/** 那台机器明确拒绝，什么都没执行。其他错误（超时、断线、5xx）都不能当作没有执行。 */
export class RemoteRefused extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const tasksSchema = z.array(z.object({ id, status: z.enum(taskStatuses).catch('reconcile_required') }));
const sessionSchema = z.object({ state: z.string().max(100), cwd: z.string().max(4096), permissionMode: z.string().max(40).optional() });
const asksSchema = z.object({ asks: z.array(z.object({
  id, question: z.string(), questionBody: z.string().optional(), taskId: z.string().optional(), multiple: z.boolean().optional(),
  choices: z.array(z.object({ label: z.string().min(1).max(200), value: z.string().min(1).max(200).optional(), description: z.string().max(4_000).optional() })).max(50).optional()
})) });
const eventsSchema = z.array(z.object({ sequence: z.number().int(), type: z.string(), timestamp: z.string(), data: z.record(z.unknown()) }).passthrough());
const text = z.string().max(20_000).optional();
const permissionSchema = z.object({
  id, status: z.string().optional(), title: z.string().max(20_000).catch(''),
  operation: z.object({ source: z.enum(['acp_tool_call', 'claude_permission_hook']), kind: text, cwd: text, resource: text, resourceCount: z.number().optional(), command: text, commandExact: z.literal(true).optional(),
    disclosure: z.enum(['complete', 'credentials', 'truncated', 'missing', 'unsupported', 'hidden']).optional() }).optional().catch(undefined)
});
const errorSchema = z.object({ error: z.object({ code: z.string().max(200), message: z.string() }) });

export type NodeWait =
  | { kind: 'permission'; id: string; title: string; operation?: PermissionRequestData['operation']; approvable: boolean }
  | { kind: 'question'; id: string; question: string; choices: Array<{ label: string; value: string; description?: string }>; multiple: boolean }
  /** 知道在等审批，但拿不到具体内容（例如只在终端里显示）。 */
  | { kind: 'unknown' };

/** 经隧道访问那台机器上的一个会话，只用它本来就开放给主服务的接口，旧版本机器同样可用。 */
export class RemoteSession {
  constructor(private readonly hub: Pick<NodeHub, 'request'>, private readonly nodeId: string, private readonly sessionId: string) {}

  private async call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
    const { status, json } = await this.hub.request(this.nodeId, method, path, body, { timeoutMs: method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS, maxBytes: MAX_BYTES });
    if (status >= 200 && status < 300) return json;
    const known = errorSchema.safeParse(json);
    if (status >= 400 && status < 500 && known.success && !TRANSIENT_CODES.has(known.data.error.code)) throw new RemoteRefused(status, known.data.error.code, known.data.error.message.slice(0, 2_000));
    throw new Error(`Node returned HTTP ${status}`);
  }
  private path(suffix = '') { return `/api/sessions/${this.sessionId}${suffix}`; }

  async taskStatus(taskId: string): Promise<TaskStatus | undefined> {
    return tasksSchema.parse(await this.call('GET', this.path('/tasks'))).find(task => task.id === taskId)?.status;
  }
  async info() { return sessionSchema.parse(await this.call('GET', this.path())); }

  /** 同一个幂等键重复发送，那台机器只执行一次并返回原来的任务。 */
  async send(prompt: string, idempotencyKey: string) {
    const { task } = z.object({ task: z.object({ id, status: z.enum(taskStatuses) }) }).parse(await this.call('POST', this.path('/send'), { prompt, mode: 'queue', idempotencyKey }));
    return task;
  }

  /** 最近的事件，按时间先后；超过上限时只有最后一段。 */
  async recentEvents(limit: number): Promise<AgentEvent[]> {
    const wanted = Math.min(limit, MAX_EVENTS);
    let events: z.infer<typeof eventsSchema> = [];
    while (events.length < wanted) {
      const size = Math.min(1_000, wanted - events.length);
      const page = eventsSchema.parse(await this.call('GET', this.path(`/events?direction=backward&limit=${size}${events.length ? `&before=${events[0]!.sequence}` : ''}`)));
      events = [...page, ...events];
      if (page.length < size) break;
    }
    return events as unknown as AgentEvent[];
  }

  async waits(taskId: string, waitingForPermission: boolean): Promise<NodeWait[]> {
    const waits: NodeWait[] = [];
    if (waitingForPermission) {
      const pending = new Map<string, NodeWait>();
      for (const event of await this.recentEvents(1_000)) {
        if (event.type !== 'permission_request' || event.taskId && event.taskId !== taskId) continue;
        const parsed = permissionSchema.safeParse(event.data);
        if (!parsed.success) continue;
        const { id, status, title, operation } = parsed.data;
        if (status && status !== 'pending') pending.delete(id);
        else pending.set(id, { kind: 'permission', id, title, ...(operation ? { operation } : {}), approvable: canApproveOperation(operation) });
      }
      waits.push(...pending.size ? pending.values() : [{ kind: 'unknown' as const }]);
    }
    const { asks } = asksSchema.parse(await this.call('GET', `/api/relay/sessions/${this.sessionId}/asks`));
    for (const ask of asks) if (!ask.taskId || ask.taskId === taskId) {
      waits.push({ kind: 'question', id: ask.id, question: [ask.question, ...ask.questionBody ? [ask.questionBody] : []].join('\n\n').slice(0, 20_000),
        choices: (ask.choices ?? []).map(({ label, value, description }) => ({ label, value: value ?? label, ...(description ? { description } : {}) })), multiple: ask.multiple === true });
    }
    return waits.slice(0, 20);
  }

  async decide(permissionId: string, approved: boolean) { await this.call('POST', this.path(`/permissions/${permissionId}`), { approved, client: 'lark' }); }
  async answer(askId: string, answer: string) { await this.call('POST', `/api/relay/sessions/${this.sessionId}/asks/${askId}/answer`, { answer, client: 'lark' }); }
  async cancelQueued(taskId: string) { await this.call('DELETE', this.path(`/queue/${taskId}`)); }
  /** 返回 false 表示那台机器上已经没有在执行的一轮。 */
  async interrupt(taskId: string): Promise<boolean> {
    return z.object({ interrupted: z.boolean() }).parse(await this.call('POST', this.path('/interrupt'), { taskId, client: 'lark' })).interrupted;
  }
}

/** 一台机器允许使用的目录：开放的根目录，加上它们下面一层的子目录。读不到子目录时只给根目录。 */
export async function remoteDirectories(hub: Pick<NodeHub, 'request'>, nodeId: string, roots: string[]): Promise<string[]> {
  const listed = await Promise.all(roots.slice(0, 8).map(async root => {
    try {
      const { status, json } = await hub.request(nodeId, 'GET', `/api/system/directories?path=${encodeURIComponent(root)}`, undefined, { timeoutMs: 5_000 });
      if (status !== 200) return [];
      return z.object({ entries: z.array(z.object({ name: z.string(), path: z.string().min(1).max(4096) })) }).parse(json).entries.filter(entry => !entry.name.startsWith('.')).map(entry => entry.path);
    } catch { return []; }
  }));
  return [...new Set([...roots, ...listed.flat()])].slice(0, 100);
}
