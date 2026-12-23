import { z } from 'zod';

/**
 * 事件条件：一条「仅一次」的计划，触发时间就是最长等待时间；等什么、等到了什么另存一条记录，不写进计划本身。
 * 旧程序因此照常读计划，只会把它当成到点执行一次。
 */
export const SCHEDULE_WAIT_MAX_PER_SESSION = 10;
export const SCHEDULE_WAIT_MAX_FIRES_PER_HOUR = 12;
export const SCHEDULE_WAIT_MAX_SECONDS = 30 * 24 * 60 * 60;
export const SCHEDULE_WAIT_DEFAULT_REPEAT_FIRES = 10;
const MAX_FIRES = 50;
/** 一次触发最多交给 Agent 的事件数；多出来的留在队列里，等下一次触发。 */
export const SCHEDULE_WAIT_MAX_EVENTS_PER_FIRE = 20;
const MAX_EVENTS = MAX_FIRES * SCHEDULE_WAIT_MAX_EVENTS_PER_FIRE;
/** 记住多少件处理过的事：要盖住一条等待能处理的全部事件，补查重读同一段历史时才不会再触发一次。 */
export const SCHEDULE_WAIT_MAX_HANDLED = 2 * MAX_EVENTS;

const timestamp = z.string().datetime({ offset: true });
const messageId = z.string().regex(/^om_[A-Za-z0-9_-]+$/);
const openId = z.string().regex(/^ou_[A-Za-z0-9_-]+$/);
const id = z.string().trim().min(1).max(200);
const repository = z.object({ owner: z.string(), name: z.string(), slug: z.string().min(1) }).strict();

const waitOptions = {
  /** 到最长等待时间仍没等到：wake 唤醒一次并说明没等到，notify 只在回报位置说一声。 */
  onTimeout: z.enum(['wake', 'notify']).default('wake'),
  /** 缺省触发一次即结束。 */
  repeat: z.boolean().default(false),
  maxFires: z.number().int().min(1).max(MAX_FIRES).optional()
};
const ciResult = z.enum(['any', 'success', 'failed']);
const pullRequestState = z.enum(['any', 'merged', 'closed']);

export const scheduleWaitInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reply'), messageId: messageId.optional(), fromOpenId: openId.optional(), ...waitOptions }).strict(),
  z.object({ kind: z.literal('session_end'), sessionId: id, ...waitOptions }).strict(),
  z.object({ kind: z.literal('task_end'), taskId: id, ...waitOptions }).strict(),
  z.object({ kind: z.literal('ci'), workflow: z.string().trim().min(1).max(255).optional(), result: ciResult.default('any'), ...waitOptions }).strict(),
  z.object({ kind: z.literal('pull_request'), pullRequest: z.string().trim().min(1).max(500).optional(), state: pullRequestState.default('any'), ...waitOptions }).strict(),
  z.object({ kind: z.literal('lark_task'), taskGuid: z.string().regex(/^[A-Za-z0-9-]{8,100}$/), ...waitOptions }).strict()
]).superRefine((value, context) => {
  if (value.repeat && !['reply', 'session_end', 'ci'].includes(value.kind)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['repeat'], message: '这种事件只会发生一次，不能持续等待' });
  if (value.maxFires !== undefined && !value.repeat) context.addIssue({ code: z.ZodIssueCode.custom, path: ['maxFires'], message: '只有持续等待才能限制次数' });
});
export type ScheduleWaitInput = z.input<typeof scheduleWaitInputSchema>;

/** 创建时解析并冻结的来源：之后换提交、换分支都不影响在等什么。 */
export const scheduleWaitSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reply'), appId: z.string().min(1), chatId: z.string().min(1),
    /** 有话题时是话题根消息；没有时等的是整个会话里不属于其他话题的消息。 */
    rootMessageId: messageId.optional(), messageId: messageId.optional(), fromOpenId: openId.optional() }).strict(),
  z.object({ kind: z.literal('session_end'), sessionId: id, title: z.string().max(200).optional() }).strict(),
  z.object({ kind: z.literal('task_end'), taskId: id, sessionId: id, title: z.string().max(200).optional() }).strict(),
  z.object({ kind: z.literal('ci'), provider: z.string().min(1), providerName: z.string(), repository, headSha: z.string().regex(/^[a-f0-9]{40}$/),
    workflow: z.string().optional(), result: ciResult, polling: z.boolean() }).strict(),
  z.object({ kind: z.literal('pull_request'), provider: z.string().min(1), repository, number: z.number().int().positive(), label: z.string(), state: pullRequestState, polling: z.boolean() }).strict(),
  z.object({ kind: z.literal('lark_task'), taskGuid: z.string().min(1), title: z.string().max(200).optional() }).strict()
]);
export type ScheduleWaitSource = z.infer<typeof scheduleWaitSourceSchema>;

/** 等到的一件事；text 是外部内容，只能按不可信材料使用。 */
export const scheduleWaitEventSchema = z.object({
  /** 同一件事无论由推送还是补查发现，key 都相同。 */
  key: z.string().min(1).max(300), at: timestamp, summary: z.string().max(500), text: z.string().max(4_000).optional(),
  /** 引起这件事的计划编号，从最早到最近；没有计划参与（例如真人操作）时为空。 */
  chain: z.array(z.string()).max(20).default([])
}).strict();
export type ScheduleWaitEvent = z.infer<typeof scheduleWaitEventSchema>;

export const scheduleWaitRecordSchema = z.object({
  version: z.literal(1), scheduleId: z.string().min(1), sessionId: z.string().min(1),
  source: scheduleWaitSourceSchema, onTimeout: z.enum(['wake', 'notify']), repeat: z.boolean(), maxFires: z.number().int().positive(),
  /** 早于它的事件不算。创建时就开始算，等确认期间发生的也算数；重新启用时改为启用的时刻。 */
  armedAt: timestamp, activatedAt: timestamp.optional(),
  /** 设等待的人：确认启用之前他自己在话题里说的话（改主意、补充要求）不算等到。 */
  requestedBy: z.string().optional(),
  queued: z.array(scheduleWaitEventSchema).max(MAX_EVENTS), handled: z.array(z.string()).max(SCHEDULE_WAIT_MAX_HANDLED),
  fires: z.array(z.object({ occurrenceId: z.string(), at: timestamp, events: z.array(scheduleWaitEventSchema).max(SCHEDULE_WAIT_MAX_EVENTS_PER_FIRE), chain: z.array(z.string()).max(20) }).strict()).max(20),
  fireCount: z.number().int().nonnegative(),
  timedOutAt: timestamp.optional(),
  /** 结束之后改过内容、还没重新启用：现在的内容需要启用，不再显示上一次的结果。启用时清掉。 */
  revisedAt: timestamp.optional(),
  checkedAt: timestamp.optional(), nextCheckAt: timestamp.optional(),
  /** 补查没做成的原因；到期说明里会写明这段时间可能漏掉。 */
  checkError: z.string().max(300).optional(), uncheckedSince: timestamp.optional(),
  updatedAt: timestamp
}).strict();
export type ScheduleWaitRecord = z.infer<typeof scheduleWaitRecordSchema>;

export interface PublicScheduleWait {
  /** 在等什么，一句给人看的话。 */
  description: string;
  kind: ScheduleWaitSource['kind'];
  /** 最多等到这个时间。 */
  until: string;
  onTimeout: 'wake' | 'notify';
  repeat: boolean;
  maxFires: number;
  fireCount: number;
  /** draft 等确认启用；waiting 在等；fired 等到了；timed_out 到时没等到；stopped 被取消或暂停。 */
  state: 'draft' | 'waiting' | 'fired' | 'timed_out' | 'stopped';
  lastEvent?: { at: string; summary: string };
  checkError?: string;
}

/** 文案里提到的人写成 `{@ou_…}`：飞书换成真正的 @ 或名字，其他地方只留编号。 */
export const scheduleMention = (openId: string) => `{@${openId}}`;
export const renderScheduleMentions = (text: string, render: (openId: string) => string = openId => openId) => text.replace(/\{@(ou_[A-Za-z0-9_-]+)\}/g, (_match, openId: string) => render(openId));

/** 在等什么：确认卡、列表、提示词与 Web 共用同一句话。 */
export function describeScheduleWait(source: ScheduleWaitSource): string {
  switch (source.kind) {
    case 'reply': return `${source.fromOpenId ? scheduleMention(source.fromOpenId) : '有人'}${source.messageId ? '回复指定的消息' : source.rootMessageId ? '在本话题回复' : '在本会话发言'}`;
    case 'session_end': return `会话「${source.title ?? source.sessionId}」里的任务结束`;
    case 'task_end': return `任务「${source.title ?? source.taskId}」结束`;
    case 'ci': return `${source.repository.slug} 的提交 ${source.headSha.slice(0, 12)}${source.workflow ? `（工作流 ${source.workflow}）` : ''}的 CI ${{ any: '跑完', success: '全部通过', failed: '出现失败' }[source.result]}`;
    case 'pull_request': return `${source.repository.slug} 的 ${source.label} ${{ any: '合并或关闭', merged: '合并', closed: '关闭' }[source.state]}`;
    case 'lark_task': return `飞书任务「${source.title ?? source.taskGuid}」完成`;
  }
}

/** `90m`、`8h`、`3d` 换成秒；不合法返回 undefined。 */
export function parseWaitDuration(value: string): number | undefined {
  const match = /^([1-9]\d{0,5})(m|h|d)$/.exec(value.trim());
  const seconds = match ? Number(match[1]) * { m: 60, h: 3_600, d: 86_400 }[match[2] as 'm' | 'h' | 'd'] : 0;
  return seconds > 0 && seconds <= SCHEDULE_WAIT_MAX_SECONDS ? seconds : undefined;
}

/** 某个时刻在指定时区的 `YYYY-MM-DDTHH:mm:ss`。 */
export function localDateTimeIn(date: Date, timezone: string): string {
  return date.toLocaleString('sv-SE', { timeZone: timezone, hour12: false }).replace(' ', 'T');
}

/** 归属：personal 跟着个人权限走；group 归本群，由负责人兜底。没有这条记录的计划都是 personal。 */
export const scheduleIdentityRules = ['confirmer', 'responsible'] as const;
export type ScheduleIdentityRule = (typeof scheduleIdentityRules)[number];

export const scheduleOwnershipInputSchema = z.object({
  scope: z.literal('group'),
  /** 省略时，第一次点「确认启用」的人就是负责人。 */
  responsibleId: openId.optional(),
  /** confirmer：用最近一次确认内容的人的身份执行，他失去权限后由负责人接手；responsible：始终用负责人的身份。 */
  identityRule: z.enum(scheduleIdentityRules).default('confirmer')
}).strict();
export type ScheduleOwnershipInput = z.input<typeof scheduleOwnershipInputSchema>;

export const scheduleTransferInputSchema = z.discriminatedUnion('to', [
  z.object({ to: z.literal('group'), responsibleId: openId.optional(), identityRule: z.enum(scheduleIdentityRules).optional() }).strict(),
  z.object({ to: z.literal('personal'), ownerId: openId.optional() }).strict()
]);
export type ScheduleTransferInput = z.infer<typeof scheduleTransferInputSchema>;

const transferSchema = z.object({
  id: z.string().min(1), to: z.enum(['group', 'personal']),
  /** 转到本群时是负责人，转回个人时是新的所有者。 */
  targetId: openId, identityRule: z.enum(scheduleIdentityRules),
  requestedBy: z.string().min(1), requestedAt: timestamp, expiresAt: timestamp,
  /** 发起时的执行内容版本；之后内容变过，这次确认作废。 */
  generation: z.number().int().positive(),
  parties: z.array(z.object({ actorId: z.string().min(1), approvedAt: timestamp.optional() }).strict()).min(1).max(2)
}).strict();
export type ScheduleTransfer = z.infer<typeof transferSchema>;

export const scheduleOwnershipRecordSchema = z.object({
  version: z.literal(1), scheduleId: z.string().min(1), scope: z.enum(['personal', 'group']),
  responsibleId: openId.optional(), acceptedAt: timestamp.optional(), identityRule: z.enum(scheduleIdentityRules).default('confirmer'),
  /** 归群计划当前的执行内容版本，以及亲自确认过这一版的人；内容一改版本加一、确认清空。只有确认过这一版的人才能承担执行身份。 */
  content: z.object({ version: z.number().int().positive(), confirmedBy: z.array(z.string().min(1)).max(100) }).strict().default({ version: 1, confirmedBy: [] }),
  transfer: transferSchema.optional(),
  lastChange: z.object({ actorId: z.string().min(1), at: timestamp, action: z.string().max(100) }).strict().optional(),
  /** 换执行身份必须告诉群里：没发出去就留着重试。 */
  notice: z.object({ id: z.string().min(1), text: z.string().max(1_000), attempts: z.number().int().nonnegative(), nextAttemptAt: timestamp.optional() }).strict().optional()
}).strict();
export type ScheduleOwnershipRecord = z.infer<typeof scheduleOwnershipRecordSchema>;

export interface PublicScheduleOwnership {
  scope: 'personal' | 'group';
  responsibleId?: string;
  /** 负责人是否已亲自确认；没确认的不会被用来接手。 */
  accepted?: boolean;
  identityRule?: ScheduleIdentityRule;
  /** 归群计划当前用谁的身份执行。 */
  runsAs?: string;
  /** 当前执行人是否亲自确认过现在的内容；没有就不能执行，手动也不行。 */
  confirmed?: boolean;
  transfer?: { id: string; to: 'group' | 'personal'; targetId: string; identityRule: ScheduleIdentityRule; waitingFor: string[]; expiresAt: string };
  lastChange?: { actorId: string; at: string; action: string };
}
