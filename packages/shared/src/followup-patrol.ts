import { z } from 'zod';

/**
 * 待办巡检：每周从一个待办来源读一遍，把停滞、信息不全、反复出现和关闭后又出现的事找出来提醒。
 * 一个群一份，归群所有：汇总发到这个群，负责人本人在飞书里点「开始」之前只有预览。
 */
export const followupChecks = ['stale', 'incomplete', 'recurring', 'reopened', 'closing'] as const;
export type FollowupCheck = (typeof followupChecks)[number];
export const followupCheckLabels: Record<FollowupCheck, string> = {
  stale: '很久没更新或已过预计完成日', incomplete: '缺负责人、日期或优先级', recurring: '反复出现却没有待办', reopened: '关闭后又出现', closing: '话题收尾时列出还没记下的后续'
};
/** 没接外部系统时用的来源：本群的「跟进事项」。 */
export const localFollowupSource = 'local';

const openId = z.string().trim().regex(/^ou_[A-Za-z0-9_-]{1,124}$/, '要写飞书用户的 open_id（ou_ 开头）');
export const followupPatrolSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  /** local，或 `<插件>/<提供方>`。 */
  source: z.string().max(160).regex(/^(?:local|[a-z][a-z0-9-]*\/[A-Za-z0-9_-]+)$/, '来源要写 local 或 <插件>/<提供方>').default(localFollowupSource),
  /** 创建并负责这个巡检的管理员：收预览，点「开始」，巡检出问题时收说明。 */
  responsible: z.object({ openId, name: z.string().trim().max(128).optional() }).strict(),
  /** 每周几（1 是周一，7 是周日）几点汇总，按服务所在机器的时区。 */
  weekday: z.number().int().min(1).max(7).default(1),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间要写成 HH:MM').default('10:00'),
  checks: z.array(z.enum(followupChecks)).min(1).max(followupChecks.length).transform(value => followupChecks.filter(check => value.includes(check))).default([...followupChecks]),
  /** 多少天没更新算停滞。 */
  staleDays: z.number().int().min(1).max(365).default(14),
  /** 看最近多少天的信号；次数和出现天数都达到才算反复出现。 */
  signalWindowDays: z.number().int().min(1).max(90).default(14),
  signalCount: z.number().int().min(2).max(1000).default(3),
  signalDays: z.number().int().min(1).max(90).default(2),
  /** 同一条私信提醒连续几次没有回应后，不再单独私信。 */
  ignoreLimit: z.number().int().min(1).max(10).default(3),
  /** 外部系统里的负责人编号对应到飞书 open_id；系统没有编号时用名字。 */
  owners: z.record(z.string().trim().min(1).max(200), openId).refine(value => Object.keys(value).length <= 500, '最多对应 500 个人').default({})
}).strict().refine(value => value.signalDays <= value.signalWindowDays, { path: ['signalDays'], message: '出现天数不能多于查看的天数' });
export type FollowupPatrolSettings = z.infer<typeof followupPatrolSettingsSchema>;
export type FollowupPatrolSettingsInput = z.input<typeof followupPatrolSettingsSchema>;
export const saveFollowupPatrolSchema = z.object({ expectedRevision: z.number().int().min(0), settings: followupPatrolSettingsSchema }).strict();

export interface FollowupSourceOption {
  id: string; name: string;
  /** 能不能在卡片上直接写回；不能时 note 说明原因。 */
  writable: boolean; note?: string;
  /** 提供反复出现的信号；没有时「反复出现」「关闭后又出现」两类检查不起作用。 */
  signals: boolean;
}
export interface FollowupRunSummary {
  at: string;
  outcome: 'running' | 'sent' | 'unchanged' | 'failed' | 'blocked' | 'stopped';
  message: string;
}
export interface FollowupPatrolView {
  revision: number;
  /** none 还没建；preview 只有负责人看得到；live 已发到群里；paused 需要管理员处理。 */
  state: 'none' | 'off' | 'preview' | 'live' | 'paused';
  message: string;
  settings?: FollowupPatrolSettings;
  lastRun?: FollowupRunSummary;
  sources: FollowupSourceOption[];
}
/** Agent 在话题收尾时提交的一条候选；由人在卡片上决定记不记。 */
export const followupCandidateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(1000).optional(),
  ownerOpenId: openId.optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期要写成 YYYY-MM-DD').optional()
}).strict();
export type FollowupCandidate = z.infer<typeof followupCandidateSchema>;
export const proposeFollowupsSchema = z.object({ items: z.array(followupCandidateSchema).min(1).max(8) }).strict();
