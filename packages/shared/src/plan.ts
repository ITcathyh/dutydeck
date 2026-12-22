/** 会话里最近一份计划的状态。operable=false 表示要回飞书计划卡处理。 */
export type PlanState = { state: 'none' | 'planning' | 'pending' | 'approved' | 'needs_changes' | 'cancelled' | 'expired'; taskId?: string; expiresAt?: string; operable?: boolean };

/** 新任务会让旧计划失效；创建时间相同取列表中靠后的任务。 */
export function latestTaskForPlan<T extends { createdAt: string }>(tasks: readonly T[]): T | undefined {
  return tasks.reduce<T | undefined>((last, task) => !last || Date.parse(task.createdAt) >= Date.parse(last.createdAt) ? task : last, undefined);
}
/** 会话已排期的自动继续（额度恢复后接着做）。 */
export type QuotaResumeView = { state: 'none' | 'waiting' | 'submitting'; dueAt?: string };
