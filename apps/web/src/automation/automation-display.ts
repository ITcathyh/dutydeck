import { installationOwnerTaskActor, renderScheduleMentions, type PublicSessionSchedule } from '@dutydeck/shared';
import { formatZhDateTime24h } from '../lib/format-time';
/** 计划跟进状态；旧实例没有时不显示。 */
export const runStateLabels: Record<string, string> = { waiting: '正常，等待下次运行', running: '本轮执行中', awaiting_human: '等待人工（审批、提问或核对）', failed: '最近一轮失败', completed: '已完成（Agent 确认达成）', deadline_reached: '已到截止，未确认完成', disabled: '已停用' };
export const runLabels: Record<string, string> = { pending: '等待执行', accepted: '已接收', completed: '已完成', failed: '执行失败', interrupted: '已中断', skipped: '已跳过', error: '执行出错', invalidated: '已失效', blocked: '执行受阻' };

export function occurrenceRunLabel(occurrence: { runStatus: string; workItemId?: string; error?: string }) {
  if (occurrence.runStatus === 'interrupted' && occurrence.error === '结果未知（已结案）') return occurrence.error;
  if (occurrence.runStatus === 'completed') return occurrence.workItemId ? '工作项已创建' : '本轮已结束';
  return runLabels[occurrence.runStatus] ?? occurrence.runStatus;
}

export function automationTime(value: string | undefined, timezone: string) {
  return value ? `${formatZhDateTime24h(value, timezone)} · ${timezone}` : '未记录';
}

const waitStateLabels = { draft: '等待确认启用', waiting: '在等', fired: '已等到', timed_out: '到时没等到', stopped: '已停止' } as const;
/** 等待看它等到没有；其他计划沿用跟进状态，旧实例没有时只看启停。 */
export function scheduleStateLabel(item: PublicSessionSchedule, runState?: string) {
  return item.wait ? waitStateLabels[item.wait.state] : runState ? runStateLabels[runState] : item.enabled ? '已启用' : '已停用';
}

/** 已经等到或到时的等待不会再触发，也不用取消。 */
export const waitEnded = (item: PublicSessionSchedule) => item.wait?.state === 'fired' || item.wait?.state === 'timed_out';

export function scheduleWaitLines(item: PublicSessionSchedule): string[] {
  const { wait } = item;
  if (!wait) return [];
  return [`最多等到：${automationTime(wait.until, item.timezone)}（没等到就${wait.onTimeout === 'wake' ? '唤醒一次并说明' : '只在对话里说一声，不启动任务'}）`,
    ...(wait.repeat ? [`持续等待，最多触发 ${wait.maxFires} 次，已触发 ${wait.fireCount} 次`] : []),
    ...(wait.lastEvent ? [`最近等到：${wait.lastEvent.summary} · ${automationTime(wait.lastEvent.at, item.timezone)}`] : []),
    ...(wait.checkError ? [`最近一次没查成，会继续重试：${wait.checkError}`] : [])];
}

const person = (id: string) => id === installationOwnerTaskActor ? 'Web 管理员' : `成员 ${id}`;
export function scheduleOwnershipLines(item: PublicSessionSchedule): string[] {
  const { ownership } = item;
  if (!ownership) return [];
  const { responsibleId, runsAs, lastChange, transfer } = ownership;
  return [ownership.scope === 'personal' ? '归属：个人' : `归属：本群 · 负责人：${responsibleId ? `${person(responsibleId)}${ownership.accepted ? '' : '（尚未确认）'}` : '第一个确认启用的人'} · 执行身份：${runsAs ? person(runsAs) : '待确认'}${ownership.identityRule === 'responsible' ? '（始终用负责人）' : ''}`,
    ...(transfer ? [`正在转${transfer.to === 'group' ? '给本群' : '回个人'}，还差 ${transfer.waitingFor.map(person).join('、')} 确认`] : []),
    ...(lastChange ? [`最后修改：${person(lastChange.actorId)} · ${lastChange.action} · ${automationTime(lastChange.at, item.timezone)}`] : [])];
}

export function disabledReasonText(reason: string) {
  return reason === 'Session is no longer active' ? '来源任务已结束或归档' : reason === 'Schedule authorization is no longer available' ? '计划执行权限已失效' : renderScheduleMentions(reason, person);
}
