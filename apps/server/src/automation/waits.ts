import type { AutomationScheduler } from './scheduler.js';
import { createHash } from 'node:crypto';
import {
  describeScheduleWait,
  installationOwnerTaskActor,
  isTerminalTaskStatus,
  parseLarkSourceId,
  readStoredSessionSchedule,
  renderScheduleMentions,
  resolveScheduleDeadline,
  RuntimeError,
  SCHEDULE_WAIT_DEFAULT_REPEAT_FIRES,
  SCHEDULE_WAIT_MAX_EVENTS_PER_FIRE,
  SCHEDULE_WAIT_MAX_FIRES_PER_HOUR,
  SCHEDULE_WAIT_MAX_HANDLED,
  SCHEDULE_WAIT_MAX_PER_SESSION,
  SCHEDULE_WAIT_MAX_SECONDS,
  scheduleWaitInputSchema,
  scheduleWaitRecordSchema,
  sessionScheduleSchema,
  wrapUntrusted,
  type PublicScheduleWait,
  type ScheduleWaitEvent,
  type ScheduleWaitInput,
  type ScheduleWaitRecord,
  type ScheduleWaitSource,
  type Session,
  type SessionSchedule,
  type SessionScheduleOccurrenceV2,
  type TaskRecord
} from '@dutydeck/shared';
import { eventTime } from '../ci/common.js';
import { readTaskOutput } from '../tasks/results.js';
import { clipTail, errorMessage, iso, plus, scheduleKey, taskBindingKey, taskBindingSchema } from './store.js';

const WAIT_PREFIX = 'session_automation/wait/';
export const waitKey = (scheduleId: string) => `${WAIT_PREFIX}${scheduleId}`;
/** 查外部平台（CI、PR、飞书任务）的间隔。 */
const REMOTE_CHECK_MS = 60_000;
/** 回复平时靠推送；另外每隔这么久补查一次，覆盖长连接断开期间漏收的消息。 */
const REPLY_CHECK_MS = 10 * 60_000;
/** 补查时往回多看一点，避免两边时钟差漏掉边界上的消息；重复的按消息编号去掉。 */
const REPLY_OVERLAP_MS = 60_000;
/** 完成后还能重新打开、再完成一次的对象；两次完成的编号相同，重新启用时要忘掉上次那件事。 */
const reopenable = new Set<ScheduleWaitSource['kind']>(['pull_request', 'lark_task']);
/** 触发链里同一条等待第三次出现、中间没有人参与，就当作互相触发。 */
const CHAIN_REPEAT_LIMIT = 2;

type Reply = Extract<ScheduleWaitSource, { kind: 'reply' }>;
type Stored<T> = { raw: string; value: T };
type CiWaitEvent = { kind: 'pipeline' | 'merge_request'; repository: string; headSha?: string; mrIid?: number; state: string; pipelineId?: string; url?: string; occurredAt?: number };

export interface AutomationInboundMessage {
  appId: string; chatId: string; messageId: string; rootId?: string; parentId?: string; threadId?: string;
  senderOpenId?: string;
  /** 发送者是机器人；self 表示就是本机器人自己。 */
  bot: boolean; self: boolean;
  at: string; text: string;
}
/** 需要访问外部平台的补查，由集成层注入；没有注入的来源不能补查。 */
export interface AutomationWaitSources {
  replies?(source: Reply, sinceMs: number): Promise<{ messages: AutomationInboundMessage[]; complete: boolean }>;
  /** 只有这条任务的创建人、负责人或关注人能读，其他人抛 SCHEDULE_WAIT_LARK_TASK_FORBIDDEN；机器人看不到任务时抛 SCHEDULE_WAIT_LARK_TASK_INVISIBLE。 */
  larkTask?(sessionId: string, taskGuid: string, actorId?: string): Promise<{ title?: string; completedAt?: string }>;
  /** 子任务会话所属的上级会话：按上级会话判断能不能看。 */
  parentSession?(sessionId: string): Promise<string | undefined>;
}

function matchesReply(source: Reply, message: AutomationInboundMessage) {
  if (message.self || message.appId !== source.appId || message.chatId !== source.chatId) return false;
  // 其他机器人的消息只在明确指定等它时才算。
  if (source.fromOpenId ? message.senderOpenId !== source.fromOpenId : message.bot) return false;
  if (source.messageId) return message.messageId !== source.messageId && (message.rootId === source.messageId || message.parentId === source.messageId);
  if (source.rootMessageId) return message.messageId !== source.rootMessageId && (message.rootId === source.rootMessageId || message.parentId === source.rootMessageId);
  return !message.threadId;
}

/**
 * 收结果的聊天能不能看到目标的内容：同一个聊天可以；群里的任务还可以带到设等待的人自己的私聊（他能不能看另外核对）；
 * 私聊的任务只能留在原私聊，别的群和 Web 任务都不行。Web 任务只有安装管理员能看，只能在 Web 任务里等。
 */
function readableIn(target: Session, receiver: Session, actorId?: string) {
  const from = parseLarkSourceId(target.source === 'lark' ? target.sourceId : undefined), to = parseLarkSourceId(receiver.source === 'lark' ? receiver.sourceId : undefined);
  const sameChat = Boolean(from.appId && from.chatId) && from.appId === to.appId && from.chatId === to.chatId;
  if (target.source === 'lark' && from.chatType !== 'group') return sameChat;
  if (receiver.source !== 'lark') return true;
  return sameChat || Boolean(from.appId) && from.appId === to.appId && to.chatType === 'p2p' && actorId !== installationOwnerTaskActor;
}

type Dependencies = Pick<AutomationScheduler,
  'ci' | 'clock' | 'closed' | 'disableSchedule' | 'freshReservation' | 'hasPendingOccurrence' | 'isolate' | 'materializeOccurrence'
  | 'occurrences' | 'options' | 'retireFreshSessions' | 'service' | 'store' | 'warn' | 'watchSession'>;

const unavailableTarget = () => new RuntimeError('SCHEDULE_WAIT_TARGET_UNAVAILABLE', '找不到要等的会话或任务，或者它的内容不能带到这里。你要有权查看它；群里的任务只能在本群或你自己的私聊里等，私聊里的任务只能在原私聊里等', 404);

export class AutomationWaits {
  /** 本进程已经补查过的等待：重启后的第一轮扫描一定补查一次。 */
  private readonly checked = new Set<string>();

  constructor(private readonly automation: Dependencies) {}

  private get store() { return this.automation.store; }

  read(scheduleId: string) { return this.store.getRecord(waitKey(scheduleId), value => scheduleWaitRecordSchema.parse(value)); }
  private list() { return this.store.listRecords(WAIT_PREFIX, value => scheduleWaitRecordSchema.parse(value)); }
  async records() { return new Map((await this.list()).map(item => [item.value.scheduleId, item.value])); }

  private async mutate(scheduleId: string, change: (value: ScheduleWaitRecord) => ScheduleWaitRecord | undefined): Promise<Stored<ScheduleWaitRecord> | undefined> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const stored = await this.read(scheduleId);
      if (!stored) return undefined;
      const next = change(stored.value);
      if (!next) return stored;
      const value = scheduleWaitRecordSchema.parse({ ...next, updatedAt: iso(this.automation.clock()) });
      if (await this.store.replace(waitKey(scheduleId), stored.raw, value)) return { raw: JSON.stringify(value), value };
    }
    throw new RuntimeError('SCHEDULE_WAIT_CONFLICT', '等待记录持续变化，请稍后重试', 409);
  }

  private deadline(schedule: Pick<SessionSchedule, 'trigger' | 'timezone' | 'nextDueAt' | 'createdAt'>) {
    if (schedule.nextDueAt) return schedule.nextDueAt;
    try { return schedule.trigger.kind === 'at' ? resolveScheduleDeadline(schedule.trigger.localDateTime, schedule.timezone) : schedule.createdAt; }
    catch { return schedule.createdAt; }
  }

  publicWait(schedule: SessionSchedule, record: ScheduleWaitRecord): PublicScheduleWait {
    const last = record.fires.at(-1);
    const event = last?.events.at(-1);
    const expired = schedule.outcome?.kind === 'deadline_reached';
    // 只看现在的内容还需不需要启用：触发过但没用完次数的、结束后又改过内容的，都还能启用。
    const ended = schedule.enabled || !record.revisedAt;
    const state = ended && (record.timedOutAt || expired && !record.fireCount) ? 'timed_out' : schedule.enabled && schedule.nextDueAt ? 'waiting'
      : ended && record.fireCount && (expired || record.fireCount >= record.maxFires && (schedule.enabled || !schedule.disabledReason)) ? 'fired' : record.activatedAt ? 'stopped' : 'draft';
    return { description: describeScheduleWait(record.source), kind: record.source.kind, until: this.deadline(schedule), onTimeout: record.onTimeout,
      repeat: record.repeat, maxFires: record.maxFires, fireCount: record.fireCount, state,
      ...(event ? { lastEvent: { at: event.at, summary: event.summary } } : {}), ...(record.checkError ? { checkError: record.checkError } : {}) };
  }

  /** 等待只能是「仅一次」的计划，且必须能在到期时说出来：不接受会让它静默跳过的设置。 */
  assertDefinition(schedule: Pick<SessionSchedule, 'trigger' | 'timezone' | 'mode' | 'misfirePolicy' | 'maxLatenessSeconds' | 'workTemplate' | 'completionCondition' | 'deadlineAt' | 'condition' | 'createdAt'>, hasPrecondition: boolean) {
    const invalid = (message: string) => new RuntimeError('SCHEDULE_WAIT_INVALID', message, 400);
    if (schedule.trigger.kind !== 'at') throw invalid('等待必须设最长等待时间（触发方式为「一次」），不能改成循环');
    if (schedule.mode === 'independent') throw invalid('等待不能使用独立计划模式');
    if (schedule.misfirePolicy === 'skip' || schedule.maxLatenessSeconds) throw invalid('等待到期后必须给出说明，不能设成错过就跳过');
    if (schedule.workTemplate || schedule.completionCondition || schedule.deadlineAt || schedule.condition.kind !== 'always' || hasPrecondition) throw invalid('等待不能同时使用工作项模板、完成条件、CI 条件或前置命令');
    if (Date.parse(resolveScheduleDeadline(schedule.trigger.localDateTime, schedule.timezone)) - this.automation.clock().getTime() > SCHEDULE_WAIT_MAX_SECONDS * 1_000 + 60_000) throw invalid('最长等待时间不能超过 30 天');
  }

  async assertCapacity(sessionId: string, exceptId?: string) {
    const records = (await this.list()).filter(item => item.value.sessionId === sessionId && item.value.scheduleId !== exceptId);
    let active = 0;
    for (const { value } of records) {
      const schedule = await this.store.readableSchedule(value.scheduleId);
      if (schedule && !schedule.deletedAt && (schedule.enabled && schedule.nextDueAt || !value.activatedAt && Date.parse(this.deadline(schedule)) > this.automation.clock().getTime())) active++;
    }
    if (active >= SCHEDULE_WAIT_MAX_PER_SESSION) throw new RuntimeError('SCHEDULE_WAIT_LIMIT', `每个会话最多同时等 ${SCHEDULE_WAIT_MAX_PER_SESSION} 件事，请先取消不需要的等待`, 409);
  }

  /** 子任务和计划的执行会话按所属的上级会话判断。 */
  private async rootSession(sessionId: string): Promise<Session | undefined> {
    let session = await this.automation.options.runtime.getSession(sessionId);
    for (let depth = 0; session && session.source !== 'lark' && depth < 8; depth++) {
      const parent = await this.automation.service.sourceSessionId(session.id) ?? await this.automation.options.waitSources?.parentSession?.(session.id);
      if (!parent) break;
      session = await this.automation.options.runtime.getSession(parent);
    }
    return session;
  }

  /** 等待会把目标的标题和输出带进设等待的聊天：执行的人和收结果的聊天都要能看。不区分原因，免得借此探听别人的任务。 */
  private async assertTarget(sessionId: string, targetId: string, actorId?: string) {
    const target = await this.rootSession(targetId), receiver = await this.rootSession(sessionId);
    const { canViewTask } = this.automation.options;
    const canView = async (id: string) => canViewTask ? canViewTask(id, actorId) : this.store.requireAuthorized(id, actorId).then(() => true, error => {
      if (error instanceof RuntimeError && error.statusCode === 403) return false;
      throw error;
    });
    if (!target || !receiver || !readableIn(target, receiver, actorId) || !await canView(target.id)) throw unavailableTarget();
  }

  /** 启用时：承担执行身份的人此刻要能看到在等的内容。 */
  async assertReadable(schedule: Pick<SessionSchedule, 'sessionId'>, record: ScheduleWaitRecord, actorId?: string) {
    const { source } = record;
    // 目标已经不存在时没有内容可看，由补查按「已经不存在」收尾。
    if (source.kind !== 'session_end' && source.kind !== 'task_end' || !await this.automation.options.runtime.getSession(source.sessionId)) return;
    await this.assertTarget(schedule.sessionId, source.sessionId, actorId);
  }

  /** 触发时同样核对；看不了时返回停用原因。平台暂时查不到则抛错，稍后重试。 */
  async unreadable(schedule: SessionSchedule, actorId?: string): Promise<string | undefined> {
    const record = (await this.read(schedule.id))?.value;
    if (!record) return undefined;
    try { await this.assertReadable(schedule, record, actorId); return undefined; }
    catch (error) {
      if (error instanceof RuntimeError && error.code === 'SCHEDULE_WAIT_TARGET_UNAVAILABLE') return '执行人或本对话已经没有权限查看要等的任务';
      throw error;
    }
  }

  /** 解析并冻结来源；已经发生的事直接拒绝，让 Agent 当场继续，不白等一轮。 */
  async prepare(session: Session, scheduleId: string, raw: ScheduleWaitInput, actorId?: string): Promise<ScheduleWaitRecord> {
    const input = scheduleWaitInputSchema.parse(raw);
    await this.assertCapacity(session.id);
    const now = iso(this.automation.clock());
    const { source, handled } = await this.resolve(session, scheduleId, input, actorId);
    return scheduleWaitRecordSchema.parse({ version: 1, scheduleId, sessionId: session.id, source, onTimeout: input.onTimeout, repeat: input.repeat,
      maxFires: input.repeat ? input.maxFires ?? SCHEDULE_WAIT_DEFAULT_REPEAT_FIRES : 1, armedAt: now, ...(actorId ? { requestedBy: actorId } : {}),
      queued: [], handled: handled ?? [], fires: [], fireCount: 0, updatedAt: now });
  }

  private async resolve(session: Session, scheduleId: string, input: ReturnType<typeof scheduleWaitInputSchema.parse>, actorId?: string): Promise<{ source: ScheduleWaitSource; handled?: string[] }> {
    const met = (message: string) => new RuntimeError('SCHEDULE_WAIT_ALREADY_MET', message, 409);
    const title = (value?: string) => value ? { title: value.replace(/\s+/g, ' ').trim().slice(0, 100) } : {};
    switch (input.kind) {
      case 'reply': {
        const { appId, chatId, scope } = parseLarkSourceId(session.source === 'lark' ? session.sourceId : undefined);
        if (!appId || !chatId) throw new RuntimeError('SCHEDULE_WAIT_REPLY_UNAVAILABLE', '只有飞书会话能等回复', 400);
        let target: { replyMessageId?: string; replyInThread?: boolean } | undefined;
        try { target = JSON.parse(await this.automation.options.repositories.config.get(`automation.delivery-target.${scheduleId}`) ?? 'null') ?? undefined; } catch { target = undefined; }
        const inTopic = scope[0] === 'thread';
        const root = inTopic ? [scope[1], target?.replyInThread ? target.replyMessageId : undefined].find(value => value?.startsWith('om_')) : undefined;
        if (inTopic && !root && !input.messageId) throw new RuntimeError('SCHEDULE_WAIT_REPLY_UNAVAILABLE', '无法确认本话题的首条消息，请改为等指定消息的回复', 409);
        return { source: { kind: 'reply', appId, chatId, ...(root ? { rootMessageId: root } : {}), ...(input.messageId ? { messageId: input.messageId } : {}), ...(input.fromOpenId ? { fromOpenId: input.fromOpenId } : {}) },
          // 设这条等待的那条消息本身不算回复。
          ...(target?.replyMessageId ? { handled: [`message:${target.replyMessageId}`] } : {}) };
      }
      case 'session_end': {
        if (input.sessionId === session.id) throw new RuntimeError('SCHEDULE_WAIT_SELF', '不能等本会话自己结束', 400);
        await this.assertTarget(session.id, input.sessionId, actorId);
        const target = await this.store.requireSession(input.sessionId);
        const tasks = await this.automation.options.repositories.tasks.listBySession(target.id);
        if (target.archivedAt) throw met('要等的会话已经归档，不用等');
        if (!input.repeat && !tasks.some(task => !isTerminalTaskStatus(task.status))) throw met('要等的会话现在没有在执行或排队的任务，不用等，直接继续即可');
        return { source: { kind: 'session_end', sessionId: target.id, ...title(target.name) } };
      }
      case 'task_end': {
        const task = await this.automation.options.repositories.tasks.get?.(input.taskId);
        if (!task) throw unavailableTarget();
        if (task.sessionId === session.id) throw new RuntimeError('SCHEDULE_WAIT_SELF', '不能等本会话自己的任务结束', 400);
        await this.assertTarget(session.id, task.sessionId, actorId);
        if (isTerminalTaskStatus(task.status)) throw met('要等的任务已经结束，不用等，直接继续即可');
        return { source: { kind: 'task_end', taskId: task.id, sessionId: task.sessionId, ...title(task.prompt) } };
      }
      case 'ci': {
        const head = await this.automation.ci.waitHead(session.cwd);
        const polling = typeof head.provider.getPipelineStatus === 'function';
        // 只推送的平台给出的事件里没有工作流标识，分不清是哪个工作流的结果，宁可不接受也不提前触发。
        if (input.workflow && !polling) throw new RuntimeError('SCHEDULE_WAIT_CI_WORKFLOW_UNSUPPORTED', `${head.provider.displayName} 只推送构建结果，不说明是哪个工作流，不能只等「${input.workflow}」。请去掉工作流，改为等这个提交的任意一次构建结果`, 400);
        return { source: { kind: 'ci', provider: head.provider.id, providerName: head.provider.displayName, repository: head.repository, headSha: head.headSha,
          ...(input.workflow ? { workflow: input.workflow } : {}), result: input.result, polling } };
      }
      case 'pull_request': {
        const { state, ...source } = await this.automation.ci.waitPullRequest(session, input.pullRequest);
        if (state && state !== 'open') throw met(`${source.label} 已经${state === 'merged' ? '合并' : '关闭'}，不用等，直接继续即可`);
        return { source: { kind: 'pull_request', ...source, state: input.state } };
      }
      case 'lark_task': {
        const read = this.automation.options.waitSources?.larkTask;
        if (!read) throw new RuntimeError('SCHEDULE_WAIT_LARK_TASK_UNAVAILABLE', '当前会话不能查询飞书任务', 400);
        const task = await read(session.id, input.taskGuid, actorId);
        if (task.completedAt) throw met('这条飞书任务已经完成，不用等，直接继续即可');
        return { source: { kind: 'lark_task', taskGuid: input.taskGuid, ...title(task.title) } };
      }
    }
  }

  /** 启用时的记录：第一次启用沿用创建以来攒下的事件；取消后重新启用从现在重新等。 */
  activate(record: ScheduleWaitRecord): ScheduleWaitRecord {
    const now = iso(this.automation.clock());
    const fresh = !record.activatedAt;
    return scheduleWaitRecordSchema.parse({ ...record, activatedAt: now, revisedAt: undefined, nextCheckAt: undefined, updatedAt: now,
      ...(fresh ? {} : { armedAt: now, queued: [], handled: reopenable.has(record.source.kind) ? [] : [...record.handled, ...record.queued.map(item => item.key)].slice(-SCHEDULE_WAIT_MAX_HANDLED), fireCount: 0, timedOutAt: undefined, checkedAt: undefined, checkError: undefined, uncheckedSince: undefined }) });
  }

  /** 重新启用之前：等到过的那件事现在还是完成状态，就直接拒绝，不重复执行，也不让人白等。 */
  async assertRearmable(schedule: SessionSchedule, record: ScheduleWaitRecord) {
    const known = new Set([...record.handled, ...record.queued.map(item => item.key)]);
    if (!known.size || !reopenable.has(record.source.kind) && record.source.kind !== 'task_end') return;
    const { events } = await this.poll(schedule, record);
    if (events.some(event => known.has(event.key))) throw new RuntimeError('SCHEDULE_WAIT_ALREADY_MET', `没有启用：${describeScheduleWait(record.source)}，这件事上次已经等到，现在还是这个状态。${record.source.kind === 'task_end' ? '' : '等它重新打开后再启用，或者'}直接继续即可`, 409);
  }

  /** 已经结束的等待改了内容时，配套记录要跟着改成什么：仍启用的从现在重新等，停用的记下需要重新启用。 */
  revise(schedule: SessionSchedule, record: ScheduleWaitRecord): ScheduleWaitRecord | undefined {
    if (!this.finished(record) && schedule.outcome?.kind !== 'deadline_reached') return undefined;
    return schedule.enabled ? this.activate(record) : { ...record, revisedAt: iso(this.automation.clock()) };
  }

  /** 引起一个任务的计划链：任务不是计划触发的就是空，说明中间有人或别的来源参与。 */
  private async causes(taskId: string): Promise<string[]> {
    const binding = (await this.store.getRecord(taskBindingKey(taskId), value => taskBindingSchema.parse(value)))?.value;
    if (binding?.kind !== 'schedule' || binding.schemaVersion !== 2) return [];
    const fire = (await this.read(binding.scheduleId))?.value.fires.find(item => item.occurrenceId === binding.occurrenceId);
    return [...fire?.chain ?? [], binding.scheduleId].slice(-20);
  }

  private async taskEvent(scheduleId: string, key: string, task: TaskRecord, where: string): Promise<{ event?: ScheduleWaitEvent; ignored?: string }> {
    const chain = await this.causes(task.id);
    // 自己触发的那一轮结束不算等到。
    if (chain.at(-1) === scheduleId) return { ignored: key };
    const outcome = { completed: '已完成', failed: '执行失败', interrupted: '被中断', cancelled: '被取消' }[task.status as string] ?? task.status;
    const output = readTaskOutput({ execution: this.store.execution }, task.sessionId, task.id);
    return { event: { key, at: task.updatedAt, summary: `${where}${outcome}`, chain, ...(output ? { text: clipTail(output, 1_500) } : {}) } };
  }

  private replyEvent(source: Reply, record: ScheduleWaitRecord, message: AutomationInboundMessage): ScheduleWaitEvent | undefined {
    if (!matchesReply(source, message)) return undefined;
    if (message.senderOpenId && message.senderOpenId === record.requestedBy && (!record.activatedAt || message.at < record.activatedAt)) return undefined;
    return { key: `message:${message.messageId}`, at: message.at, summary: '收到一条回复', text: `${message.senderOpenId ? `发送人：${message.senderOpenId}\n` : ''}消息编号：${message.messageId}\n${message.text.slice(0, 2_000)}`, chain: [] };
  }

  private async poll(schedule: SessionSchedule, record: ScheduleWaitRecord): Promise<{ events: ScheduleWaitEvent[]; ignored?: string[]; incomplete?: string }> {
    const source = record.source;
    // 平台没给发生时间的，按查到的时刻算；到期后的最后一次补查分不清先后，按截止前已经发生算。
    const until = this.deadline(schedule);
    const now = [iso(this.automation.clock()), until].sort()[0]!;
    switch (source.kind) {
      case 'reply': {
        const read = this.automation.options.waitSources?.replies;
        if (!read) return { events: [], incomplete: '当前实例不能补查历史消息' };
        const { messages, complete } = await read(source, Date.parse(record.checkedAt ?? record.armedAt) - REPLY_OVERLAP_MS);
        return { events: messages.map(message => this.replyEvent(source, record, message)).filter(item => item !== undefined), ...(complete ? {} : { incomplete: '期间消息太多，没有全部补查到' }) };
      }
      case 'session_end': {
        const session = await this.automation.options.runtime.getSession(source.sessionId);
        if (!session || session.archivedAt) return { events: [{ key: `session:${source.sessionId}:closed`, at: session?.archivedAt && session.archivedAt > record.armedAt ? session.archivedAt : now, summary: '要等的会话已经归档或不存在', chain: [] }] };
        this.automation.watchSession(source.sessionId);
        const tasks = await this.automation.options.repositories.tasks.listBySession(source.sessionId);
        const latest = tasks.filter(task => task.updatedAt >= record.armedAt).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).at(-1);
        if (!latest || tasks.some(task => !isTerminalTaskStatus(task.status))) return { events: [] };
        const { event, ignored } = await this.taskEvent(record.scheduleId, `session:${source.sessionId}:${latest.id}`, latest, `会话「${source.title ?? source.sessionId}」最后一个任务`);
        return { events: event ? [event] : [], ignored: ignored ? [ignored] : [] };
      }
      case 'task_end': {
        this.automation.watchSession(source.sessionId);
        const task = await this.automation.options.repositories.tasks.get?.(source.taskId);
        if (!task) return { events: [{ key: `task:${source.taskId}`, at: now, summary: '要等的任务已经不存在', chain: [] }] };
        if (!isTerminalTaskStatus(task.status)) return { events: [] };
        const { event } = await this.taskEvent(record.scheduleId, `task:${task.id}`, task, '任务');
        return { events: event ? [event] : [] };
      }
      case 'ci': {
        if (!source.polling) return { events: [], incomplete: `${source.providerName} 只推送结果、不支持查询` };
        const runs = await this.automation.ci.listRuns(source.provider, source.repository, source.headSha, source.workflow);
        if (!runs.length || runs.some(run => run.status !== 'completed')) return { events: [] };
        const failed = runs.filter(run => run.result === 'failed');
        if (source.result === 'failed' && !failed.length || source.result === 'success' && !runs.every(run => ['success', 'skipped', 'neutral'].includes(run.result ?? ''))) return { events: [] };
        const key = createHash('sha256').update(JSON.stringify(runs.map(run => [run.id, run.attempt]))).digest('hex').slice(0, 32);
        return { events: [{ key: `ci:${source.headSha}:${key}`, at: now, summary: `CI 已跑完：${runs.length} 个构建，${failed.length} 个失败`, chain: [],
          text: runs.slice(0, 20).map(run => `- ${run.name.slice(0, 80)}: ${(run.conclusion ?? run.result ?? 'completed').slice(0, 40)} ${run.url.slice(0, 300)}`).join('\n').slice(0, 4_000) }] };
      }
      case 'pull_request': {
        if (!source.polling) return { events: [], incomplete: '代码平台只推送合并请求的变化、不支持查询' };
        const state = await this.automation.ci.pullRequestState(source.provider, source.repository, source.number);
        return { events: state === 'open' || source.state !== 'any' && source.state !== state ? [] : [this.pullRequestEvent(source, state, now)] };
      }
      case 'lark_task': {
        const read = this.automation.options.waitSources?.larkTask;
        if (!read) return { events: [], incomplete: '当前实例不能查询飞书任务' };
        // 标题是设等待的人带进来的，由他负责；他不再是任务的相关人时停下。
        const task = await read(schedule.sessionId, source.taskGuid, record.requestedBy);
        return { events: task.completedAt ? [{ key: `lark_task:${source.taskGuid}`, at: task.completedAt > record.armedAt ? task.completedAt : record.armedAt, summary: '飞书任务已完成', chain: [], ...(task.title ? { text: task.title.slice(0, 1_000) } : {}) }] : [] };
      }
    }
  }

  private pullRequestEvent(source: Extract<ScheduleWaitSource, { kind: 'pull_request' }>, state: 'merged' | 'closed', at: string): ScheduleWaitEvent {
    return { key: `pull_request:${source.repository.slug}:${source.number}:${state}`, at, summary: `${source.label} 已${state === 'merged' ? '合并' : '关闭'}`, chain: [] };
  }

  /**
   * 先把事件落盘再处理：之后崩溃、断线或执行槽被占用都不会丢，也不会因推送与补查各来一次而重复。
   * 只收截止时间之前发生的；一次触发装不下的留在队列里，还能触发几次就最多留几次的量。
   */
  private enqueue(schedule: SessionSchedule, events: ScheduleWaitEvent[], ignored: string[] = [], patch: Partial<ScheduleWaitRecord> = {}) {
    const until = this.deadline(schedule), now = iso(this.automation.clock());
    const dated = events.map(item => item.at > now ? { ...item, at: now } : item).filter(item => item.at <= until);
    return this.mutate(schedule.id, value => {
      const known = new Set([...value.handled, ...value.queued.map(item => item.key)]);
      const fresh = dated.filter(item => !known.has(item.key) && item.at >= value.armedAt && known.add(item.key));
      const skipped = ignored.filter(key => !known.has(key));
      if (!fresh.length && !skipped.length && !Object.keys(patch).length) return undefined;
      return { ...value, ...patch, queued: [...value.queued, ...fresh].slice(0, Math.max(0, value.maxFires - value.fireCount) * SCHEDULE_WAIT_MAX_EVENTS_PER_FIRE), handled: [...value.handled, ...skipped].slice(-SCHEDULE_WAIT_MAX_HANDLED) };
    });
  }

  /** 到点或刚启动时补查一次；查不成不算没发生，记下原因留给到期说明。 */
  private async collect(stored: Stored<SessionSchedule>, record: ScheduleWaitRecord, force: boolean): Promise<ScheduleWaitRecord | undefined> {
    const now = this.automation.clock();
    const local = record.source.kind === 'session_end' || record.source.kind === 'task_end';
    if (!local && !force && this.checked.has(record.scheduleId) && record.nextCheckAt && record.nextCheckAt > iso(now)) return record;
    const next = plus(now, record.source.kind === 'reply' ? REPLY_CHECK_MS : REMOTE_CHECK_MS);
    this.checked.add(record.scheduleId);
    try {
      const { events, ignored, incomplete } = await this.poll(stored.value, record);
      const patch: Partial<ScheduleWaitRecord> = local ? {} : { nextCheckAt: next, ...(incomplete
        ? { checkError: incomplete.slice(0, 300), uncheckedSince: record.uncheckedSince ?? record.checkedAt ?? record.armedAt }
        : { checkedAt: iso(now), checkError: undefined, uncheckedSince: undefined }) };
      return (await this.enqueue(stored.value, events, ignored, patch))?.value;
    } catch (error) {
      const lost = !(error instanceof RuntimeError) ? undefined
        : error.code === 'SCHEDULE_WAIT_LARK_TASK_FORBIDDEN' ? '设等待的人已经不是这条飞书任务的创建人、负责人或关注人'
        : error.code === 'SCHEDULE_WAIT_LARK_TASK_INVISIBLE' ? '机器人已经看不到要等的飞书任务，或者任务已被删除。请先把机器人加进这条任务，再重新启用' : undefined;
      if (lost) {
        await this.automation.disableSchedule(stored, lost);
        return undefined;
      }
      this.automation.warn({ scheduleId: record.scheduleId, kind: record.source.kind }, '等待的事件这次没查成');
      return (await this.enqueue(stored.value, [], [], { nextCheckAt: next, checkError: errorMessage(error).slice(0, 300), uncheckedSince: record.uncheckedSince ?? record.checkedAt ?? record.armedAt }))?.value;
    }
  }

  private finished(record: ScheduleWaitRecord) { return record.fireCount >= record.maxFires || Boolean(record.timedOutAt); }

  /** 每轮扫描：补查、有事件就触发。返回 true 表示这一轮已由等待处理。 */
  async advance(scheduleId: string): Promise<void> {
    const stored = await this.store.getRecord(scheduleKey(scheduleId), readStoredSessionSchedule);
    const wait = await this.read(scheduleId);
    if (!stored || !wait || !stored.value.enabled || stored.value.deletedAt || !stored.value.nextDueAt || this.finished(wait.value)) return;
    // 到期那一刻由 expire 统一补查和收尾，避免同一轮查两次。
    if (stored.value.nextDueAt <= iso(this.automation.clock()) && !wait.value.queued.length) return;
    const record = await this.collect(stored, wait.value, false);
    if (record?.queued.length) await this.fire(scheduleId);
  }

  /** 到最长等待时间：最后补查一次；真没等到才按设置唤醒或只告知。返回 true 表示不再走「到点执行」。 */
  async expire(stored: Stored<SessionSchedule>): Promise<boolean> {
    const wait = await this.read(stored.value.id);
    if (!wait || wait.value.timedOutAt) return false;
    if (!await this.collect(stored, wait.value, true)) return true;
    // 已经收到、只是还没交到这里的结果先交过来，再决定是不是没等到。
    const { ciWebhook } = this.automation.options;
    const pushed = wait.value.source.kind === 'ci' || wait.value.source.kind === 'pull_request';
    if (pushed) await ciWebhook?.deliverPendingWaits();
    const current = await this.read(stored.value.id);
    if (!current) return true;
    const { value: record, raw } = current;
    if (record.queued.length) { await this.fire(record.scheduleId); return true; }
    // 还有该算数的结果没交成，下一轮再收尾。之后的写入核对这份记录没有变过：中途登记进来的事件会让收尾失败，下一轮照常触发。
    if (pushed && ciWebhook?.pendingWaitEvents().some(item => {
      const event = this.ciEvent(record, item.providerId, item.event, item.receivedAt);
      return event && event.at <= this.deadline(stored.value);
    })) return true;
    const until = this.formatTime(this.deadline(stored.value), stored.value.timezone);
    const at = iso(this.automation.clock());
    if (record.repeat && record.fireCount) {
      await this.automation.disableSchedule(stored, `已到最长等待时间 ${until}，期间等到 ${record.fireCount} 次`, { kind: 'deadline_reached', at }, { key: waitKey(record.scheduleId), expected: raw, value: raw });
      return true;
    }
    const closed = scheduleWaitRecordSchema.parse({ ...record, timedOutAt: at, updatedAt: at });
    if (record.onTimeout === 'notify') {
      await this.automation.disableSchedule(stored, `到 ${until} 仍没等到：${describeScheduleWait(record.source)}。${this.gapNote(record, stored.value.timezone)}没有启动任务`, { kind: 'deadline_reached', at }, { key: waitKey(record.scheduleId), expected: raw, value: JSON.stringify(closed) });
      return true;
    }
    // 补查期间改过计划（例如延长了等待时间）就不写，下一轮按新内容重新看。
    const config = this.store.requireStore();
    if (!config.compareAndSetBatch) throw new RuntimeError('SESSION_AUTOMATION_STORAGE_UNAVAILABLE', 'Event waits require atomic batch storage', 503);
    return !await config.compareAndSetBatch([{ key: scheduleKey(record.scheduleId), expected: stored.raw }, { key: waitKey(record.scheduleId), expected: raw }],
      [{ key: waitKey(record.scheduleId), value: JSON.stringify(closed) }]);
  }

  private formatTime(value: string, timezone: string) { return `${new Date(value).toLocaleString('zh-CN', { timeZone: timezone, hour12: false })}（${timezone}）`; }
  private gapNote(record: ScheduleWaitRecord, timezone: string) {
    return record.checkError ? `从 ${this.formatTime(record.uncheckedSince ?? record.armedAt, timezone)} 起没能完整补查（${record.checkError}），这期间服务断线时发生的事可能漏掉。` : '';
  }

  private async firesInLastHour(sessionId: string) {
    const since = this.automation.clock().getTime() - 60 * 60_000;
    return (await this.list()).filter(item => item.value.sessionId === sessionId).reduce((sum, item) => sum + item.value.fires.filter(fire => Date.parse(fire.at) > since).length, 0);
  }

  /** 把攒下的事件合成一次触发：占用执行槽与取走事件在同一次原子写入里完成，重启不会重复也不会丢。 */
  private async fire(scheduleId: string) {
    const stored = await this.store.getRecord(scheduleKey(scheduleId), readStoredSessionSchedule);
    const wait = await this.read(scheduleId);
    if (!stored || !wait?.value.queued.length || !stored.value.enabled || stored.value.deletedAt || !stored.value.nextDueAt || this.finished(wait.value)) return;
    const schedule = stored.value;
    if (await this.automation.hasPendingOccurrence(schedule)) return;
    const events = wait.value.queued.slice(0, SCHEDULE_WAIT_MAX_EVENTS_PER_FIRE);
    const chain = events.map(item => item.chain).sort((a, b) => b.length - a.length)[0]!;
    if (chain.filter(id => id === scheduleId).length >= CHAIN_REPEAT_LIMIT) {
      await this.automation.disableSchedule(stored, '它和别的等待在互相触发，中间没有人参与，已暂停。确认不会再循环后可以重新启用');
      return;
    }
    if (await this.firesInLastHour(schedule.sessionId) >= SCHEDULE_WAIT_MAX_FIRES_PER_HOUR) {
      await this.automation.disableSchedule(stored, `本会话的等待一小时内已触发 ${SCHEDULE_WAIT_MAX_FIRES_PER_HOUR} 次，已暂停。确认需要后可以重新启用`);
      return;
    }
    const config = this.store.requireStore();
    if (!config.compareAndSetBatch) throw new RuntimeError('SESSION_AUTOMATION_STORAGE_UNAVAILABLE', 'Event waits require atomic batch storage', 503);
    const now = iso(this.automation.clock());
    const id = `occ_${createHash('sha256').update(JSON.stringify([scheduleId, schedule.generation, 'event', events.map(item => item.key)])).digest('hex')}`;
    const last = wait.value.fireCount + 1 >= wait.value.maxFires;
    const restored = await this.automation.occurrences.restoreAfterFreshRetry(schedule);
    const reserved = sessionScheduleSchema.parse({ ...schedule, ...restored ?? this.automation.freshReservation(schedule, id), ...(last ? { nextDueAt: undefined } : {}),
      pendingOccurrence: { id, generation: schedule.generation, scheduledForUtc: now, misfireDecision: { action: 'run' } } });
    const record = scheduleWaitRecordSchema.parse({ ...wait.value, queued: wait.value.queued.slice(events.length), handled: [...wait.value.handled, ...events.map(item => item.key)].slice(-SCHEDULE_WAIT_MAX_HANDLED),
      fires: [...wait.value.fires, { occurrenceId: id, at: now, events, chain }].slice(-20), fireCount: wait.value.fireCount + 1, updatedAt: now });
    if (!await config.compareAndSetBatch([{ key: scheduleKey(scheduleId), expected: stored.raw }, { key: waitKey(scheduleId), expected: wait.raw }],
      [{ key: scheduleKey(scheduleId), value: JSON.stringify(reserved) }, { key: waitKey(scheduleId), value: JSON.stringify(record) }])) return;
    if (restored) await this.automation.retireFreshSessions(reserved);
    const occurrence = await this.automation.materializeOccurrence(reserved);
    if (occurrence.created && occurrence.value.runStatus === 'pending') await this.automation.occurrences.processOccurrence(occurrence);
  }

  /** 这次触发要交给 Agent 的说明；不是等待的计划返回 undefined。 */
  async prompt(schedule: SessionSchedule, occurrence: Pick<SessionScheduleOccurrenceV2, 'id' | 'triggerSource' | 'scheduledForUtc'>): Promise<string | undefined> {
    const record = (await this.read(schedule.id))?.value;
    if (!record) return undefined;
    const description = renderScheduleMentions(describeScheduleWait(record.source));
    // 会话暂不可用时换新会话重跑的那次编号不同，但计划时间相同。
    const fire = record.fires.find(item => item.occurrenceId === occurrence.id) ?? record.fires.find(item => item.at === occurrence.scheduledForUtc);
    const lines = [schedule.prompt, '', '---'];
    if (fire) {
      lines.push(`这是之前设下的等待，现在等到了：${description}。`,
        ...fire.events.map(event => `- ${event.summary}（${this.formatTime(event.at, schedule.timezone)}）`),
        ...fire.events.filter(event => event.text).map(event => `\n${wrapUntrusted(`schedule-wait:${record.source.kind}`, event.text!)}`),
        '', '请按上面的要求接着做。这件事如果已经在本会话里处理过，只说明结论，不要重复做。');
    } else if (occurrence.triggerSource === 'manual') lines.push(`这是之前设下的等待：${description}。现在还没等到，是有人手动唤醒的。`);
    else {
      lines.push(`这是之前设下的等待，但到最长等待时间 ${this.formatTime(occurrence.scheduledForUtc, schedule.timezone)} 仍没等到：${description}。`,
        ...(record.checkError ? [this.gapNote(record, schedule.timezone)] : []), '请在结果里先说明没等到，再按上面的要求决定下一步；不要当作已经等到。');
    }
    return lines.join('\n');
  }

  /** 命中且还在收事件的等待：被取消或暂停的不再收；还没确认启用的先攒着。 */
  private async active(match: (source: ScheduleWaitSource) => boolean) {
    const found: Array<{ record: ScheduleWaitRecord; schedule: SessionSchedule }> = [];
    for (const { value: record } of await this.list()) {
      if (this.finished(record) || !match(record.source)) continue;
      const schedule = await this.store.readableSchedule(record.scheduleId);
      if (schedule && !schedule.deletedAt && (schedule.enabled || !record.activatedAt)) found.push({ record, schedule });
    }
    return found;
  }

  /** 会话里收到一条消息。只登记命中的等待，不影响消息本身的处理。 */
  async observeMessage(message: AutomationInboundMessage) {
    let queued = false;
    for (const { record, schedule } of await this.active(source => source.kind === 'reply' && matchesReply(source, message))) {
      const event = this.replyEvent(record.source as Reply, record, message);
      if (event) { await this.enqueue(schedule, [event]); queued ||= schedule.enabled; }
    }
    if (queued) void this.automation.service.tick().catch(() => { console.warn('SESSION_AUTOMATION_WAKE_FAILED', 'message'); });
  }

  private matchesCi({ source }: ScheduleWaitRecord, provider: string, event: CiWaitEvent) {
    if (source.kind !== 'ci' && source.kind !== 'pull_request' || source.provider !== provider || source.repository.slug.toLowerCase() !== event.repository.toLowerCase()) return false;
    return source.kind === 'ci' ? event.kind === 'pipeline' && source.headSha === event.headSha : event.kind === 'merge_request' && source.number === event.mrIid;
  }

  /** 推送来的结果对这条等待算不算数。receivedAt 是宿主第一次收到它的时刻：这次等待开始之前就收到的是旧结果，不算。 */
  private ciEvent(record: ScheduleWaitRecord, provider: string, event: CiWaitEvent, receivedAt: number): ScheduleWaitEvent | undefined {
    if (!this.matchesCi(record, provider, event) || iso(new Date(receivedAt)) < record.armedAt) return undefined;
    const source = record.source as Extract<ScheduleWaitSource, { kind: 'ci' | 'pull_request' }>;
    if (source.polling) return undefined;
    // 设等待之前就跑完、之后才送到的结果仍然算数，否则会白等到截止。
    const happened = iso(new Date(eventTime(event.occurredAt) ?? receivedAt));
    const at = happened > record.armedAt ? happened : record.armedAt;
    if (source.kind === 'pull_request') {
      const state = event.state === 'merge' ? 'merged' as const : event.state === 'close' ? 'closed' as const : undefined;
      return state && ['any', state].includes(source.state) ? this.pullRequestEvent(source, state, at) : undefined;
    }
    return ['success', 'failed'].includes(event.state) && ['any', event.state].includes(source.result)
      ? { key: `ci:${source.headSha}:${event.pipelineId ?? event.state}`.slice(0, 300), at, summary: `CI ${event.state === 'success' ? '已通过' : '失败'}`, chain: [], ...(event.url ? { text: event.url } : {}) } : undefined;
  }

  /** 代码平台的 webhook：能查询的马上查一次，只能推送的直接登记。同一事件重复交来只算一次；重启后补交时 receivedAt 早于现在。 */
  async observeCiEvent(provider: string, event: CiWaitEvent, receivedAt = this.automation.clock().getTime()) {
    const now = iso(this.automation.clock());
    let changed = false;
    for (const { record, schedule } of await this.active(() => true)) {
      if (!this.matchesCi(record, provider, event)) continue;
      if ('polling' in record.source && record.source.polling) { await this.mutate(record.scheduleId, value => ({ ...value, nextCheckAt: now })); changed = true; continue; }
      const found = this.ciEvent(record, provider, event, receivedAt);
      if (found) { await this.enqueue(schedule, [found]); changed = true; }
    }
    if (changed) void this.automation.service.tick().catch(() => { console.warn('SESSION_AUTOMATION_WAKE_FAILED', 'ci'); });
  }
}
