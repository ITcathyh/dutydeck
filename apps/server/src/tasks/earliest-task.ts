// 分身和恢复权限依赖首条任务的发起人，创建时间相同时保留输入顺序。
export function earliestTask<T extends { createdAt: string }>(tasks: readonly T[]): T | undefined {
  if (!tasks.length) return undefined;
  return tasks.reduce((first, task) => task.createdAt.localeCompare(first.createdAt) < 0 ? task : first);
}
