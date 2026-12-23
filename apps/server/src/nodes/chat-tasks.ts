import type { FastifyBaseLogger } from 'fastify';
import { isTerminalTaskStatus, mapLimit, RuntimeError, serialByKey, sleep, type AgentEvent, type ConfigRepository, type NodeAgent, type NodeDispatchState, type NodeSummary, type PolicyAction, type TaskStatus } from '@dutydeck/shared';
import { executionTaskId } from '@dutydeck/storage/helpers';
import { takeCodePoints } from '../bots/card/card-elements.js';
import { jsonSha256 } from '../platform/hash.js';
import { noticeOf, trackNotice, unannounced, type NodeChatNotice, type NodeChatNoticeRecord } from './chat-notices.js';
import { permissionScope, shownText } from './chat-privacy.js';
import type { NodeDispatchQueue } from './dispatches.js';
import { ResponseTooLarge, type NodeHub } from './hub.js';
import type { NodeRegistry } from './registry.js';
import { RemoteRefused, remoteDirectories, RemoteSession, type NodeWait } from './remote-session.js';

const TASKS_KEY = 'nodes.chat_tasks';
/** 记录清理后，飞书里的旧卡片和提醒还在：留下它们原来对应哪台机器的哪个会话，回复时才不会接到别的会话上。 */
const clearedMessageKey = (appId: string, messageId: string) => `nodes.chat_card.${appId}.${messageId}`;
const DRAFT_RETENTION_MS = 24 * 60 * 60_000;
const SETTLED_RETENTION_MS = 7 * 24 * 60 * 60_000;
const MAX_SETTLED = 200;
/** 飞书约一小时内按编号去重；超过后再发可能多出一张卡，所以不再补发。 */
const CARD_RESEND_MS = 50 * 60_000;
/** 卡片一直改不动（例如消息被撤回）时，状态再有变化前不再重试。 */
const CARD_RETRY_MS = 24 * 60 * 60_000;
const MAX_RESULT_ATTEMPTS = 5;
const MAX_VERIFY_ATTEMPTS = 5;
/** 一张卡片最多展示这么长的回答，更长的到会话里看。 */
export const MAX_RESULT_CHARS = 4_000;
/** 与派活接口的上限一致。 */
const MAX_PROMPT_CHARS = 100_000;

/** 命令来自哪条消息。卡片回复到这里，之后的续话也按它归到同一个话题。 */
export interface NodeChatPlace {
  appId: string; chatId: string; chatType: string; scopeId: string;
  messageId: string; replyMessageId?: string; threadId?: string; rootId?: string;
}
export interface NodeChatTask {
  /** 由机器人和消息编号算出，同时是派活编号：同一条消息无论收到几次都只派一次。 */
  id: string;
  place: NodeChatPlace;
  requesterId: string;
  /** dispatch 在那台机器上新建会话；continue 接着已有会话。 */
  kind: 'dispatch' | 'continue';
  /** choosing：还在选机器、目录或等着填任务内容，什么都没派出去。其余同派活状态。 */
  state: 'choosing' | NodeDispatchState;
  /** 完整的任务内容，只保留到那台机器确认收下。 */
  prompt?: string;
  title: string;
  nodeId?: string; nodeName?: string;
  agentId?: string; agentName?: string;
  cwd?: string;
  /** 派活时那台机器离线，用户选择等它上线。 */
  waitForNode?: boolean;
  options?: { directories: string[]; agents: NodeAgent[] };
  /** 表单上的目录和 Agent 只有序号；每次重新选机器都换一个版本，旧表单的序号不能套到新选项上。 */
  formVersion?: number;
  /** 那台机器上已知的目录，群里显示远端文字时据此缩短。 */
  directories?: string[];
  sessionId?: string; taskId?: string; taskStatus?: TaskStatus;
  fullTrust?: boolean;
  waits: NodeWait[];
  stopRequested?: boolean;
  /** 续话重发时被明确拒绝的原因。有它就不再发送，只查之前那次有没有执行。 */
  resendRefused?: string;
  error?: string;
  /** 最近一次操作的结果说明。 */
  note?: string;
  /** 已经脱敏、按聊天范围缩短过路径，只留卡片放得下的长度。 */
  result?: string;
  resultClipped?: boolean;
  resultState?: 'pending' | 'ready' | 'missing';
  /** gone：飞书明确说这张卡不能再更新（例如已撤回）。 */
  card: { messageId?: string; shown?: string; gone?: true };
  notice?: NodeChatNoticeRecord;
  /** 已经发出的提醒消息，用户可能直接回复它们。 */
  noticeIds?: string[];
  /** 已经提醒过的等待事项。 */
  notified?: string[];
  createdAt: string; updatedAt: string;
}
export interface NodeChatView {
  task: NodeChatTask;
  /** 任务所在机器此刻是否连着。 */
  online: boolean;
  machines: NodeSummary[];
}
export interface NodeChatActor { senderTenantKey?: string; tenantKey?: string }
export interface NodeChatChannel {
  /** 这个人此刻在这里能不能做这件事；不能时返回原因，查不到时抛错。 */
  refusal(place: NodeChatPlace, openId: string, action: PolicyAction, requesterId?: string, actor?: NodeChatActor): Promise<string | undefined>;
  /** 本群是否暂停了主动通知。 */
  paused(place: NodeChatPlace): Promise<boolean>;
  digest(view: NodeChatView): string;
  /** 失败时抛 NodeCardError。 */
  send(view: NodeChatView): Promise<string>;
  /** 卡片已经不能更新时抛 definite 的 NodeCardError。 */
  update(view: NodeChatView): Promise<void>;
  /** 这条提醒现在能不能发：hold 稍后再看，drop 不用发了。 */
  noticeGate(place: NodeChatPlace, kind: NodeChatNotice['kind']): Promise<'send' | 'hold' | 'drop'>;
  /** 在原话题另发一条简短提醒，返回消息编号；失败时抛 NodeCardError。 */
  notify(task: NodeChatTask, notice: NodeChatNotice, idempotencyKey: string): Promise<string>;
  /** 从那台机器的事件里取最终回答并脱敏；失败的任务取报错。 */
  outcome(read: (limit: number) => Promise<AgentEvent[]>, sessionId: string, taskId: string, status: TaskStatus): Promise<string | undefined>;
}
export class NodeCardError extends Error {
  /** definite：平台明确拒收；否则可能已经送达。 */
  constructor(message: string, readonly definite: boolean) { super(message); }
}
export type NodeToast = { type: 'success' | 'info' | 'warning' | 'error'; content: string };
export interface NodeChatAction {
  action: 'machines' | 'pick' | 'submit' | 'cancel' | 'stop' | 'approve' | 'reject' | 'answer';
  taskId: string;
  nodeId?: string; waitId?: string; choice?: number;
  directory?: number; agent?: number; prompt?: string; formVersion?: number;
  /** 卡片画的时候那台机器离线，按钮写明了等它上线后开始。 */
  waitForNode?: boolean;
}
export interface NodeChatRequest {
  place: NodeChatPlace; requesterId: string; prompt?: string; nodeId?: string; cwd?: string; agent?: string; waitForNode?: boolean;
}
export interface NodeChatTiming { tickMs: number; offlineGraceMs: number; replyWithinMs: number; retryMinMs: number; retryMaxMs: number; noticeDelayMs: number }
/**
 * offlineGraceMs：主服务重启后机器要几秒才重新连上，刚断开时先不改卡片。
 * noticeDelayMs：等待持续这么久才提醒，几项一起说；很快就处理完或结束的不另外提醒。
 */
export const defaultNodeChatTiming: NodeChatTiming = { tickMs: 3_000, offlineGraceMs: 20_000, replyWithinMs: 2_000, retryMinMs: 3_000, retryMaxMs: 5 * 60_000, noticeDelayMs: 10_000 };

const invalid = (message: string, code = 'NODE_CHAT_REFUSED') => new RuntimeError(code, message, 409);
const tooLong = () => invalid('任务内容超过 10 万字，没有派活。请精简后重试。');
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
export const nodeChatSettled = (task: NodeChatTask) => ['failed', 'cancelled', 'unknown'].includes(task.state)
  || task.state === 'accepted' && isTerminalTaskStatus(task.taskStatus) && task.resultState !== 'pending';
/** 对方确认收下了；如果已经跑完，还要去取回答。 */
const accepted = (taskStatus: TaskStatus | undefined): Partial<NodeChatTask> => ({ state: 'accepted', taskStatus, ...(taskStatus === 'completed' || taskStatus === 'failed' ? { resultState: 'pending' as const } : {}) });
const unconfirmed = '没有收到那台机器的确认，不确定有没有生效，也没有自动重试。卡片会按它的记录更新。';
const actionPolicy: Record<NodeChatAction['action'], PolicyAction> = {
  machines: 'task.create', pick: 'task.create', submit: 'task.create', cancel: 'run.interrupt', stop: 'run.interrupt',
  approve: 'high_risk.execute', reject: 'run.interrupt', answer: 'turn.append'
};

/**
 * 从飞书派给其他机器的任务：一条命令对应一条记录和一张卡片，状态以派活队列和那台机器的记录为准。
 * 先记下来、再发卡、再派活，每一步都能重做；{@link advance} 从任何一步接着往下走，重启后也靠它继续。
 */
export class NodeChatTasks {
  private saving: Promise<unknown> = Promise.resolve();
  private readonly busy = new Map<string, Promise<unknown>>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly offlineSince = new Map<string, number>();
  private readonly cardRetry = new Map<string, { count: number; at: number }>();
  private readonly resultAttempts = new Map<string, number>();
  private readonly verifyAttempts = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  private constructor(private items: NodeChatTask[], private readonly options: {
    config: ConfigRepository; registry: NodeRegistry; hub: NodeHub; dispatches: NodeDispatchQueue; channel: NodeChatChannel;
    log: Pick<FastifyBaseLogger, 'warn'>; timing: NodeChatTiming;
  }) {}

  static async load(options: Omit<NodeChatTasks['options'], 'timing'> & { timing?: NodeChatTiming }) {
    const stored = await options.config.get(TASKS_KEY);
    return new NodeChatTasks(stored ? (JSON.parse(stored) as { tasks: NodeChatTask[] }).tasks : [], { ...options, timing: options.timing ?? defaultNodeChatTiming });
  }

  start() {
    this.stopped = false;
    let running = false;
    const tick = () => {
      if (running) return;
      running = true;
      this.detach(this.tick().finally(() => { running = false; }));
    };
    this.timer = setInterval(tick, this.options.timing.tickMs);
    this.timer.unref();
    tick();
  }
  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    while (this.background.size) await Promise.all(this.background);
  }
  private detach(work: Promise<unknown>) {
    const tracked = work.catch(error => this.options.log.warn({ reason: messageOf(error) }, '更新飞书里的远端任务失败，稍后重试')).finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  // ---- 记录 ----

  private static id(appId: string, messageId: string) { return `chat-${jsonSha256(['node-chat', appId, messageId]).slice(0, 40)}`; }
  private find(id: string) { return this.items.find(task => task.id === id); }
  owns(appId: string, messageId: string) { return Boolean(this.find(NodeChatTasks.id(appId, messageId))); }
  list(): readonly NodeChatTask[] { return this.items; }

  /** 到期要清理的记录。还没发出的提醒只受保留时间限制，不会被较新的任务挤掉。 */
  private static expired(items: readonly NodeChatTask[]): Set<NodeChatTask> {
    const older = (task: NodeChatTask, ms: number) => Date.parse(task.updatedAt) < Date.now() - ms;
    const settled = items.filter(nodeChatSettled).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return new Set([...settled.filter(task => !task.notice).slice(MAX_SETTLED), ...settled.filter(task => older(task, SETTLED_RETENTION_MS)), ...items.filter(task => task.state === 'choosing' && older(task, DRAFT_RETENTION_MS))]);
  }

  private write<T>(change: (items: NodeChatTask[]) => T): Promise<T> {
    const run = this.saving.then(async () => {
      const draft = structuredClone(this.items);
      const result = change(draft);
      const expired = NodeChatTasks.expired(draft);
      const kept = draft.filter(task => !expired.has(task));
      for (const { place, card, noticeIds = [], nodeId, nodeName, sessionId } of expired) for (const messageId of [...card.messageId ? [card.messageId] : [], ...noticeIds]) await this.options.config.set(clearedMessageKey(place.appId, messageId), JSON.stringify({ nodeId, nodeName, sessionId }));
      await this.options.config.set(TASKS_KEY, JSON.stringify({ version: 1, tasks: kept }));
      this.items = kept;
      return result;
    });
    this.saving = run.catch(() => {});
    return run;
  }
  private patch(id: string, patch: Partial<NodeChatTask>): Promise<NodeChatTask> {
    return this.write(items => {
      const task = items.find(item => item.id === id);
      if (!task) throw invalid('这条任务的记录已经清理。');
      const before = { ...task }, at = new Date().toISOString();
      Object.assign(task, patch, { updatedAt: at });
      trackNotice(task, before, at);
      return structuredClone(task);
    });
  }

  // ---- 机器 ----

  machines(): NodeSummary[] { return this.options.hub.summaries(); }
  private online(nodeId: string | undefined): boolean {
    if (!nodeId || !this.options.registry.find(nodeId)) return false;
    if (this.options.hub.isOnline(nodeId)) { this.offlineSince.delete(nodeId); return true; }
    const since = this.offlineSince.get(nodeId) ?? Date.now();
    this.offlineSince.set(nodeId, since);
    return Date.now() - since < this.options.timing.offlineGraceMs;
  }
  /** 刚断开的宽限只给已经派出去的任务；表单要按此刻的真实状态决定是直接派还是排队。 */
  private view(task: NodeChatTask): NodeChatView {
    return { task, online: task.state === 'choosing' ? Boolean(task.nodeId) && this.options.hub.isOnline(task.nodeId!) : this.online(task.nodeId), machines: this.machines() };
  }
  private machine(nodeId: string) {
    const node = this.machines().find(item => item.id === nodeId);
    if (!node) throw invalid('没有这台机器，可能已经被移除。请重新发送 /node 选择。');
    if (!node.info) throw invalid(`机器「${node.name}」还没有上报目录和 Agent，请等它连上后再试。`);
    if (!node.info.allow.includes('tasks')) throw invalid(`机器「${node.name}」没有开放新建和继续任务。需要时请在那台机器上运行 dutydeck node permissions 开放 tasks。`);
    return { ...node, info: node.info };
  }

  // ---- 命令 ----

  refusal(place: NodeChatPlace, openId: string, actor?: NodeChatActor) { return this.options.channel.refusal(place, openId, 'task.create', undefined, actor); }

  /** 收到 /node 派活命令。信息齐了直接派，缺什么就发一张卡片让用户选。调用方已核对权限。 */
  async open(request: NodeChatRequest): Promise<void> {
    const { place, prompt } = request, id = NodeChatTasks.id(place.appId, place.messageId);
    if (prompt && prompt.length > MAX_PROMPT_CHARS) throw tooLong();
    await serialByKey(this.busy, id, async () => {
      if (this.find(id)) return;
      const at = new Date().toISOString();
      let task: NodeChatTask = { id, place, requesterId: request.requesterId, kind: 'dispatch', state: 'choosing', title: titleOf(prompt), waits: [], card: {}, createdAt: at, updatedAt: at,
        ...(prompt ? { prompt } : {}) };
      if (request.nodeId) {
        const chosen = await this.choose(request.nodeId);
        const { directories, agents } = chosen.options!;
        const notes: string[] = [];
        const cwd = request.cwd?.startsWith('/') ? request.cwd : pickOne(directories.filter(path => lastSegment(path) === request.cwd));
        if (request.cwd && !cwd) notes.push('没有找到你写的目录，请从下面选。');
        const agent = request.agent ? pickOne(agents.filter(item => item.id === request.agent || item.name === request.agent)) : pickOne(agents);
        if (request.agent && !agent) notes.push('没有找到你写的 Agent，请从下面选。');
        task = { ...task, ...chosen, ...(cwd ? { cwd } : {}), ...(agent ? { agentId: agent.id, agentName: agent.name } : {}), ...(notes.length ? { note: notes.join('') } : {}) };
        if (prompt && cwd && agent) task = { ...task, ...this.ready(chosen.nodeId!, request.waitForNode === true) };
      }
      await this.write(items => { items.push(task); });
      await this.begin(id);
    });
    this.throwUndelivered(id);
  }

  /** 接着交代本话题里那台机器上的会话。找不到或分不清是哪一个时说明原因，不猜。 */
  async continue(request: NodeChatRequest & { prompt: string; quoted: string[] }): Promise<void> {
    const { place, prompt } = request, id = NodeChatTasks.id(place.appId, place.messageId);
    if (this.find(id)) return;
    if (prompt.length > MAX_PROMPT_CHARS) throw tooLong();
    const inChat = this.items.filter(task => task.place.appId === place.appId && task.place.chatId === place.chatId);
    const here = inChat.filter(task => task.nodeId && task.state !== 'choosing');
    const [reference] = request.quoted;
    // 话题里的普通消息，父消息就是话题的根消息，不算引用。
    const quoting = Boolean(reference) && (!place.threadId || reference !== place.rootId);
    // 普通消息先接本话题里的任务，话题里没有时再看根消息是不是任务卡或提醒。
    // 明确引用了别的消息时只认它，认不出就问，不按话题另挑一个会话。
    let related = quoting || !place.threadId ? [] : here.filter(task => task.place.threadId === place.threadId || task.place.messageId === reference);
    if (reference && !related.length) {
      related = inChat.filter(task => task.card.messageId === reference || task.noticeIds?.includes(reference));
      if (!related.length && await this.options.config.get(clearedMessageKey(place.appId, reference))) throw invalid('这张任务卡的记录已经清理，不能接着它继续。请到那台机器的会话里继续，或用 /node 重新派活。');
      if (!related.length && quoting) {
        related = inChat.filter(task => task.place.messageId === reference);
        if (!related.length) throw invalid('认不出你回复的这条消息属于哪台机器，没有发送。请回复话题里能正常更新的任务卡，再发送 /node continue <要求>；找不到时请到那台机器的会话里继续。');
      }
    }
    // 私聊默认整段共用一个会话，不在话题里时按会话范围找。
    if (!related.length) related = here.filter(task => task.place.scopeId === place.scopeId);
    if (!related.length) throw invalid('这个话题里还没有派给其他机器的任务。请先用 /node 选一台机器派活。');
    const sessions = related.filter(task => task.sessionId);
    if (!sessions.length) throw invalid('上一项任务还没有被那台机器确认收下，现在不能接着交代。');
    if (new Set(sessions.map(task => `${task.nodeId} ${task.sessionId}`)).size > 1) throw invalid('这个话题里有几项派给其他机器的任务。请回复要继续的那张任务卡，再发送 /node continue <要求>。');
    const last = sessions.at(-1)!;
    const node = this.options.registry.find(last.nodeId!);
    if (!node) throw invalid(`机器「${last.nodeName}」已经从主服务移除，不能继续它的任务。`);
    this.machine(node.id);
    const at = new Date().toISOString();
    await serialByKey(this.busy, id, async () => {
      if (this.find(id)) return;
      const { nodeId, agentId, agentName, cwd, sessionId, directories, fullTrust } = last;
      await this.write(items => { items.push({ id, place, requesterId: request.requesterId, kind: 'continue', title: titleOf(prompt), prompt, nodeId, nodeName: node.name, agentId, agentName, cwd, sessionId, directories, fullTrust,
        waits: [], card: {}, createdAt: at, updatedAt: at, ...this.ready(node.id, request.waitForNode === true) } as NodeChatTask); });
      await this.begin(id);
    });
    this.throwUndelivered(id);
  }
  /** 已经记下来了：这里没走完的由定时轮询接着做，不能让用户以为要重发命令。 */
  private async begin(id: string) {
    try { await this.advance(id, true); }
    catch (error) { this.options.log.warn({ taskId: id, reason: messageOf(error) }, '更新飞书里的远端任务失败，稍后重试'); }
  }
  private throwUndelivered(id: string) {
    const task = this.find(id);
    if (task?.state === 'failed' && !task.card.messageId) throw invalid(task.error ?? '任务卡没有发出去，没有派活。');
  }

  private async choose(nodeId: string): Promise<Partial<NodeChatTask>> {
    const { name, info } = this.machine(nodeId);
    const directories = this.options.hub.isOnline(nodeId) ? await remoteDirectories(this.options.hub, nodeId, info.directories) : info.directories;
    return { nodeId, nodeName: name, directories: info.directories, options: { directories, agents: info.agents }, note: undefined, cwd: undefined, agentId: undefined, agentName: undefined };
  }
  private ready(nodeId: string, waitForNode: boolean): Partial<NodeChatTask> {
    const { name } = this.machine(nodeId);
    if (!waitForNode && !this.options.hub.isOnline(nodeId)) throw invalid(`机器「${name}」现在离线，没有派活。加上 --wait 可以等它上线后自动开始。`);
    return { state: 'queued', waitForNode, options: undefined, note: undefined };
  }

  // ---- 推进 ----

  async tick() {
    // 平时随其他写入一起清理；一直没有写入时在这里清。
    if (NodeChatTasks.expired(this.items).size) await this.write(() => {});
    const cardDue = (task: NodeChatTask) => {
      if (!task.card.messageId) return !nodeChatSettled(task);
      // 机器刚断开时先不重画表单，免得它马上连回来却清掉了正在填的内容。
      if (task.state === 'choosing') return !this.online(task.nodeId) || this.options.hub.isOnline(task.nodeId!);
      return !nodeChatSettled(task) || Date.now() - Date.parse(task.updatedAt) < CARD_RETRY_MS;
    };
    // 卡片不再重试之后，因为暂停通知而留着的提醒仍然要看能不能发了。
    const due = this.items.filter(task => !this.busy.has(task.id) && (cardDue(task) || task.card.messageId && task.notice)).map(task => ({ id: task.id, work: cardDue(task) ? () => this.advance(task.id) : () => this.remind(task.id) }));
    await mapLimit(due, 8, async ({ id, work }) => {
      if (this.stopped || this.busy.has(id)) return;
      try { await serialByKey(this.busy, id, work); }
      catch (error) { this.options.log.warn({ taskId: id, reason: messageOf(error) }, '更新飞书里的远端任务失败，稍后重试'); }
    });
  }

  private async advance(id: string, first = false) {
    const task = this.find(id);
    if (!task || this.stopped) return;
    if (!task.card.messageId && !await this.deliverCard(task, first)) return;
    await this.sync(id);
    await this.redraw(id);
    await this.remind(id);
  }
  private async remind(id: string) {
    await this.announce(id).catch(error => { this.retryLater(noticeRetry(id)); this.options.log.warn({ taskId: id, reason: messageOf(error) }, '发送远端任务的提醒失败，稍后重试'); });
  }

  /** 发出待发的提醒。先记下已尝试再发，没收到确认就用同一编号重发；发不出去不影响任务。 */
  private async announce(id: string) {
    const task = this.find(id), notice = task?.notice, message = task && noticeOf(task), retry = noticeRetry(id);
    if (!task || !notice || !message || !this.retryDue(retry)) return;
    const age = (at: string) => Date.now() - Date.parse(at);
    const done = (notified = task.notified, noticeIds = task.noticeIds) => { this.cardRetry.delete(retry); return this.patch(id, { notice: undefined, notified, noticeIds }); };
    if (notice.attemptedAt && age(notice.attemptedAt) > CARD_RESEND_MS) { await done(); return; }
    // 完成的任务等回答取回来、卡片更新好再提醒，但不无限等。
    if (!notice.attemptedAt && age(notice.at) < this.options.timing.noticeDelayMs && !(notice.kind === 'end' && nodeChatSettled(task))) return;
    if (notice.kind === 'waiting' && !this.options.hub.isOnline(task.nodeId!)) return;
    const items = notice.items ?? (notice.kind === 'waiting' ? unannounced(task) : []), notified = [...new Set([...task.notified ?? [], ...items])];
    const gate = await this.options.channel.noticeGate(task.place, message.kind);
    if (gate === 'hold') { this.retryLater(retry); return; }
    if (gate === 'drop') { await done(notified); return; }
    const sending = await this.patch(id, { notice: { ...notice, items, attemptedAt: notice.attemptedAt ?? new Date().toISOString() }, notified });
    let noticeIds = task.noticeIds;
    try { noticeIds = [...noticeIds ?? [], await this.options.channel.notify(sending, message, `${id}:${notice.kind}${items.length ? `:${jsonSha256(items)}` : ''}`)]; }
    catch (error) {
      if (!(error instanceof NodeCardError && error.definite)) throw error;
      this.options.log.warn({ taskId: id, reason: error.message }, '远端任务的提醒被拒收，不再发送');
    }
    await done(notified, noticeIds);
  }

  /** 卡片确定送达之后才派活：不会有任务在跑、话题里却什么都看不到。 */
  private async deliverCard(task: NodeChatTask, first: boolean): Promise<boolean> {
    if (nodeChatSettled(task)) return false;
    if (!first) {
      if (Date.now() - Date.parse(task.createdAt) > CARD_RESEND_MS) { await this.patch(task.id, { state: 'failed', prompt: undefined, error: '任务卡没有发出去，没有派活。' }); return false; }
      // 补发的卡片对群里来说是主动消息。
      if (!this.retryDue(task.id) || await this.options.channel.paused(task.place)) return false;
    }
    const view = this.view(task);
    try {
      const messageId = await this.options.channel.send(view);
      this.cardRetry.delete(task.id);
      await this.patch(task.id, { card: { messageId, shown: this.options.channel.digest(view) } });
      return true;
    } catch (error) {
      if (error instanceof NodeCardError && error.definite) await this.patch(task.id, { state: 'failed', prompt: undefined, error: `任务卡没有发出去，没有派活：${error.message}` });
      else { this.retryLater(task.id); this.options.log.warn({ taskId: task.id, reason: messageOf(error) }, '不确定远端任务卡有没有送达，稍后用同一编号重发'); }
      return false;
    }
  }
  private retryDue(id: string) { return (this.cardRetry.get(id)?.at ?? 0) <= Date.now(); }
  private retryLater(id: string) {
    const count = (this.cardRetry.get(id)?.count ?? 0) + 1, { retryMinMs, retryMaxMs } = this.options.timing;
    this.cardRetry.set(id, { count, at: Date.now() + Math.min(retryMaxMs, retryMinMs * 2 ** Math.min(count - 1, 10)) });
  }

  private async redraw(id: string) {
    const task = this.find(id);
    if (!task?.card.messageId || task.card.gone || !this.retryDue(id)) return;
    const view = this.view(task), shown = this.options.channel.digest(view);
    if (shown === task.card.shown) return;
    try { await this.options.channel.update(view); }
    catch (error) {
      if (error instanceof NodeCardError && error.definite) await this.patchCard(id, { gone: true });
      else this.retryLater(id);
      this.options.log.warn({ taskId: id, reason: messageOf(error) }, error instanceof NodeCardError && error.definite ? '远端任务卡已经不能更新，不再重试' : '更新远端任务卡失败，稍后重试');
      return;
    }
    this.cardRetry.delete(id);
    await this.patchCard(id, { shown });
  }
  /** 只改卡片的显示情况，不算任务有变化。 */
  private patchCard(id: string, card: Partial<NodeChatTask['card']>) {
    return this.write(items => { const item = items.find(candidate => candidate.id === id); if (item) Object.assign(item.card, card); });
  }

  /** 按派活队列和那台机器的记录更新状态。读不到时保持原样，不推断结果。 */
  private async sync(id: string) {
    let task = this.find(id)!;
    if (task.state === 'choosing' || nodeChatSettled(task)) return;
    if (task.state === 'queued' || task.state === 'delivering') task = await (task.kind === 'dispatch' ? this.handOver(task) : this.sendContinuation(task));
    if (task.state !== 'accepted' || nodeChatSettled(task)) return;
    if (!this.options.registry.find(task.nodeId!)) { await this.lost(task); return; }
    if (!this.options.hub.isOnline(task.nodeId!)) return;
    const remote = this.remote(task), taskId = task.taskId!;
    try {
      const status = isTerminalTaskStatus(task.taskStatus) ? task.taskStatus : await remote.taskStatus(taskId).catch(error => { if (error instanceof ResponseTooLarge) return 'unreadable' as const; throw error; });
      if (status === 'unreadable') { await this.patch(id, { state: 'unknown', waits: [], error: '那台机器上这个会话的历史太长，这里读不到任务状态。结果未知，请到那台机器上查看。' }); return; }
      if (!status) throw new RemoteRefused(404, 'TASK_NOT_FOUND', '');
      const patch: Partial<NodeChatTask> = { taskStatus: status, waits: [] };
      if (status === 'running') {
        const info = await remote.info();
        patch.waits = await remote.waits(taskId, info.state === 'waiting_for_permission');
        patch.fullTrust = info.permissionMode === 'full-trust';
        if (!task.directories?.includes(info.cwd)) patch.directories = [...task.directories ?? [], info.cwd];
      } else if (isTerminalTaskStatus(status)) {
        patch.stopRequested = undefined;
        if (status === 'completed' || status === 'failed') {
          await this.change(task, { ...patch, resultState: 'pending' });
          Object.assign(patch, await this.outcome(task, remote, status));
        }
      }
      await this.change(this.find(id)!, patch);
    } catch (error) {
      if (!(error instanceof RemoteRefused)) throw error;
      if (['SESSION_NOT_FOUND', 'TASK_NOT_FOUND'].includes(error.code)) await this.patch(id, { state: 'unknown', waits: [], error: '那台机器上找不到这项任务了：会话可能已被清理，或不再允许主服务访问。结果未知，请到那台机器上查看。' });
      else this.options.log.warn({ taskId: id, code: error.code }, '那台机器拒绝了状态查询');
    }
  }
  /** 只有真的变了才写库。 */
  private async change(task: NodeChatTask, patch: Partial<NodeChatTask>) {
    if (Object.entries(patch).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(task[key as keyof NodeChatTask]))) await this.patch(task.id, patch);
  }
  private remote(task: NodeChatTask) { return new RemoteSession(this.options.hub, task.nodeId!, task.sessionId!); }

  private async outcome(task: NodeChatTask, remote: RemoteSession, status: TaskStatus): Promise<Partial<NodeChatTask>> {
    try {
      const result = await this.options.channel.outcome(limit => remote.recentEvents(limit), task.sessionId!, task.taskId!, status);
      this.resultAttempts.delete(task.id);
      if (!result) return { resultState: 'missing' };
      // 先缩短路径再截断：反过来会在截断处留下认不出来的半截完整路径。
      const shown = shownText(result, this.find(task.id)!), kept = takeCodePoints(shown, MAX_RESULT_CHARS);
      return { result: kept, resultState: 'ready', ...(kept.length < shown.length ? { resultClipped: true } : {}) };
    } catch (error) {
      const attempts = (this.resultAttempts.get(task.id) ?? 0) + 1;
      this.resultAttempts.set(task.id, attempts);
      this.options.log.warn({ taskId: task.id, reason: messageOf(error) }, '读取远端任务的回答失败');
      return { resultState: attempts >= MAX_RESULT_ATTEMPTS ? 'missing' : 'pending' };
    }
  }

  private lost(task: NodeChatTask) {
    if (isTerminalTaskStatus(task.taskStatus)) return this.patch(task.id, { resultState: 'missing' });
    return this.patch(task.id, task.state === 'queued' ? { state: 'cancelled', prompt: undefined, error: '机器已从主服务移除，任务没有发出。' }
      : { state: 'unknown', prompt: undefined, waits: [], error: '机器已从主服务移除，结果未知，请到那台机器上查看。' });
  }

  private async handOver(task: NodeChatTask): Promise<NodeChatTask> {
    const { dispatches, registry } = this.options;
    // 没有监听飞书期间，任务可能已经完成并归档。
    let record = await dispatches.lookup(task.id);
    if (!record) {
      // 之前交出去过、队列里却没有了，不能当作没执行再派一次。
      if (!registry.find(task.nodeId!)) return this.lost(task);
      if (task.state !== 'queued') return this.patch(task.id, { state: 'unknown', prompt: undefined, error: '主服务上没有这次派活的记录了，结果未知，请到那台机器上查看。' });
      const refused = await this.options.channel.refusal(task.place, task.requesterId, 'task.create');
      if (refused) return this.patch(task.id, { state: 'failed', prompt: undefined, error: `没有派活：${refused}` });
      // 派活时在线、卡片发出后才断开的，也留在队列里等它上线；卡片上能取消。
      try { record = await dispatches.create(task.nodeId!, { id: task.id, agentId: task.agentId!, prompt: task.prompt!, cwd: task.cwd! }, true, 0); }
      catch (error) {
        if (!(error instanceof RuntimeError)) throw error;
        return this.patch(task.id, { state: 'failed', prompt: undefined, error: error.message });
      }
    }
    const { state, sessionId, taskId, taskStatus, error } = record;
    const patch: Partial<NodeChatTask> = { sessionId, taskId, error, ...(state === 'accepted' ? accepted(taskStatus) : { state }), ...(state === 'queued' ? {} : { prompt: undefined }) };
    await this.change(task, patch);
    return this.find(task.id)!;
  }

  /** 续话直接发进已有会话。先记下「已发出」再发送；没收到确认就用同一编号再问，由那台机器去重。 */
  private async sendContinuation(task: NodeChatTask): Promise<NodeChatTask> {
    if (!this.options.registry.find(task.nodeId!)) return this.lost(task);
    if (!this.options.hub.isOnline(task.nodeId!)) return task;
    if (task.resendRefused !== undefined) return this.verifySent(task);
    const resent = task.state === 'delivering';
    if (!resent) {
      const refused = await this.options.channel.refusal(task.place, task.requesterId, 'task.create');
      if (refused) return this.patch(task.id, { state: 'failed', prompt: undefined, error: `没有发送：${refused}` });
      task = await this.patch(task.id, { state: 'delivering' });
    }
    try {
      const sent = await this.remote(task).send(task.prompt!, task.id);
      return await this.patch(task.id, { ...accepted(sent.status), taskId: sent.id, prompt: undefined });
    } catch (error) {
      if (!(error instanceof RemoteRefused)) throw error;
      if (!resent) return this.patch(task.id, { state: 'failed', prompt: undefined, error: error.message });
      return this.verifySent(await this.patch(task.id, { resendRefused: error.message }));
    }
  }
  /** 之前发出过、没收到确认：这次被拒绝不代表那次没有执行。任务编号由会话和幂等键算出，直接到会话里找；一直查不到就如实说不知道。 */
  private async verifySent(task: NodeChatTask): Promise<NodeChatTask> {
    const taskId = executionTaskId('runtime', task.sessionId!, task.id);
    let status: TaskStatus | undefined;
    try { status = await this.remote(task).taskStatus(taskId); }
    catch (error) {
      if (!(error instanceof RemoteRefused || error instanceof ResponseTooLarge)) {
        // 查询途中断线不算，等它重新连上再查。
        if (!this.options.hub.isOnline(task.nodeId!)) return task;
        const attempts = (this.verifyAttempts.get(task.id) ?? 0) + 1;
        this.verifyAttempts.set(task.id, attempts);
        if (attempts < MAX_VERIFY_ATTEMPTS) throw error;
      }
    }
    this.verifyAttempts.delete(task.id);
    return this.patch(task.id, status ? { ...accepted(status), taskId, prompt: undefined }
      : { state: 'unknown', prompt: undefined, error: `之前已经发给那台机器、没有收到确认，再次发送又被拒绝，查不到那次有没有执行。结果未知，请到那台机器上查看，再决定要不要重发。拒绝原因：${task.resendRefused}` });
  }

  // ---- 卡片按钮 ----

  async act(appId: string, input: NodeChatAction, openId: string | undefined, source: { messageId?: string; chatId?: string } & NodeChatActor = {}): Promise<NodeToast> {
    const task = this.find(input.taskId);
    if (!task || task.place.appId !== appId || !source.messageId || source.messageId !== task.card.messageId || source.chatId && source.chatId !== task.place.chatId) return { type: 'warning', content: '这张卡片已失效，请重新发送 /node。' };
    if (!openId) return { type: 'warning', content: '无法确认你的身份，请稍后重试。' };
    const allowed = async (): Promise<NodeToast | undefined> => {
      try {
        const refused = await this.options.channel.refusal(task.place, openId, actionPolicy[input.action], task.requesterId, source);
        return refused ? { type: 'warning', content: refused } : undefined;
      } catch { return { type: 'warning', content: '暂时无法确认你的权限，没有执行，请稍后重试。' }; }
    };
    const refused = await allowed();
    if (refused) return refused;
    let late = false;
    const work = serialByKey(this.busy, task.id, async (): Promise<NodeToast> => {
      // 排队等前一次操作期间，权限可能已经收回。
      const toast = await allowed() ?? await this.perform(task.id, input, openId).catch((error): NodeToast => {
        if (error instanceof RuntimeError || error instanceof RemoteRefused) return { type: 'warning', content: error.message };
        this.options.log.warn({ taskId: task.id, reason: messageOf(error) }, '远端任务卡的操作没有得到确认');
        return { type: 'warning', content: unconfirmed };
      });
      if (this.find(task.id)) {
        if (late && toast.type !== 'success') await this.patch(task.id, { note: toast.content });
        this.detach(this.follow(task.id));
      }
      return toast;
    });
    this.detach(work);
    return Promise.race([work, sleep(this.options.timing.replyWithinMs).then((): NodeToast => { late = true; return { type: 'info', content: '正在处理，结果会更新在这张卡片上。' }; })]);
  }
  private async follow(id: string) { await serialByKey(this.busy, id, () => this.advance(id)); }

  private async perform(id: string, input: NodeChatAction, openId: string): Promise<NodeToast> {
    const task = this.find(id);
    if (!task) return { type: 'warning', content: '这张卡片已失效，请重新发送 /node。' };
    switch (input.action) {
      case 'machines': case 'pick': case 'submit': return this.fillIn(task, input, openId);
      case 'cancel': case 'stop': return this.stop(task);
      default: return this.respond(task, input);
    }
  }

  private async fillIn(task: NodeChatTask, input: NodeChatAction, openId: string): Promise<NodeToast> {
    if (task.state !== 'choosing') return { type: 'info', content: task.state === 'cancelled' ? '已经取消了，请重新发送 /node。' : '已经派出去了，不会重复派活。' };
    const formVersion = (task.formVersion ?? 0) + 1;
    if (input.action === 'machines') {
      await this.patch(task.id, { formVersion, nodeId: undefined, nodeName: undefined, options: undefined, note: undefined });
      return { type: 'success', content: '已刷新机器列表。' };
    }
    if (input.action === 'pick') {
      await this.patch(task.id, { ...await this.choose(input.nodeId ?? ''), formVersion });
      return { type: 'success', content: '请选择目录和 Agent。' };
    }
    if (input.nodeId !== task.nodeId || input.formVersion !== (task.formVersion ?? 0)) {
      this.cardRetry.delete(task.id);
      await this.patchCard(task.id, { shown: undefined });
      return { type: 'warning', content: '机器或选项已经换过，你看到的是旧表单，没有派活。请按更新后的卡片重新选择再提交。' };
    }
    const cwd = task.options?.directories[input.directory ?? -1], agent = task.options?.agents[input.agent ?? -1];
    const prompt = task.prompt ?? input.prompt?.trim();
    if (!task.nodeId || !cwd || !agent) return { type: 'warning', content: '请先选好目录和 Agent。' };
    if (!prompt) return { type: 'warning', content: '请填写要交给那台机器的任务。' };
    if (!input.waitForNode && !this.options.hub.isOnline(task.nodeId)) return { type: 'warning', content: '那台机器刚刚断开，没有派活。请稍后重试，或换一台机器。' };
    await this.patch(task.id, { ...this.ready(task.nodeId, true), requesterId: openId, cwd, agentId: agent.id, agentName: agent.name, prompt, title: titleOf(prompt) });
    return { type: 'success', content: '已提交，进展会更新在这张卡片上。' };
  }

  private async stop(task: NodeChatTask): Promise<NodeToast> {
    if (nodeChatSettled(task) || isTerminalTaskStatus(task.taskStatus)) return { type: 'info', content: '这项任务已经结束了。' };
    if (task.state === 'delivering') return { type: 'warning', content: '任务已经发给那台机器、还没收到确认，现在不能取消。确认后再停止。' };
    if (task.state === 'choosing' || task.state === 'queued') {
      // 派活队列自己判定有没有发出：已经发出的会拒绝。
      if (await this.options.dispatches.lookup(task.id)) await this.options.dispatches.cancel(task.id);
      await this.patch(task.id, { state: 'cancelled', prompt: undefined, options: undefined, note: undefined });
      return { type: 'success', content: '已取消，任务没有发出。' };
    }
    this.requireOnline(task);
    const remote = this.remote(task), taskId = task.taskId!;
    const status = await remote.taskStatus(taskId);
    if (status === 'queued') await remote.cancelQueued(taskId);
    else if (status === 'running') { if (!await remote.interrupt(taskId)) return { type: 'info', content: '那台机器上这项任务已经不在执行。' }; }
    else return { type: 'info', content: isTerminalTaskStatus(status) ? '这项任务已经结束了。' : '那台机器上这项任务的结果需要先核对，请打开会话处理。' };
    await this.patch(task.id, { stopRequested: true, note: undefined });
    return { type: 'success', content: '已请求停止，以那台机器的回执为准。' };
  }

  private requireOnline(task: NodeChatTask) {
    if (!this.options.hub.isOnline(task.nodeId!)) throw invalid(`机器「${task.nodeName}」现在离线，请求没有发出。任务状态未知，等它重新连上后再操作。`);
  }

  private async respond(task: NodeChatTask, { action, waitId, choice }: NodeChatAction): Promise<NodeToast> {
    const wait = task.waits.find(item => item.kind !== 'unknown' && item.id === waitId);
    if (!wait || wait.kind === 'unknown') return { type: 'info', content: '这项请求已经处理过，或不再等待了。' };
    this.requireOnline(task);
    const remote = this.remote(task);
    let done: string;
    try {
      if (wait.kind === 'permission') {
        if (action !== 'approve' && action !== 'reject') return { type: 'error', content: '无法识别这个操作。' };
        if (action === 'approve' && !permissionScope(wait, task).approvable) return { type: 'warning', content: '这项操作没有完整展示，不能在这里批准，请打开会话处理。' };
        await remote.decide(wait.id, action === 'approve');
        done = action === 'approve' ? '已批准这次操作。' : '已拒绝这次操作。';
      } else {
        const chosen = action === 'answer' && !wait.multiple ? wait.choices[choice ?? -1] : undefined;
        if (!chosen) return { type: 'error', content: '无法识别这个操作。' };
        await remote.answer(wait.id, chosen.value);
        done = '已提交回答。';
      }
    } catch (error) {
      if (error instanceof RemoteRefused && ['PERMISSION_NOT_FOUND', 'RELAY_ASK_SETTLED', 'RELAY_ASK_NOT_FOUND'].includes(error.code)) {
        await this.patch(task.id, { waits: task.waits.filter(item => item !== wait) });
        return { type: 'info', content: '这项请求已经在别处处理过，或不再等待了。' };
      }
      throw error;
    }
    await this.patch(task.id, { waits: task.waits.filter(item => item !== wait), note: undefined });
    return { type: 'success', content: done };
  }
}

const noticeRetry = (id: string) => `${id}:notice`;
const pickOne = <T>(values: T[]): T | undefined => values.length === 1 ? values[0] : undefined;
export const lastSegment = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
const titleOf = (prompt: string | undefined) => Array.from((prompt ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 200).join('');
