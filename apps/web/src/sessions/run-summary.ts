import { RUN_SUMMARY_ENDPOINT, type RunSummary, type Task } from '../api';
export { RUN_SUMMARY_ENDPOINT };

export function summaryFromTasks(sessionId: string, tasks: Task[] | undefined): RunSummary | undefined {
  let task: Task | undefined;
  let latest: Task | undefined;
  let queuedCount = 0;
  for (const item of tasks ?? []) {
    if (!item.prompt.trim() || item.status === 'cancelled') continue;
    if (!task || item.createdAt.localeCompare(task.createdAt) < 0) task = item;
    if (!latest || (item.updatedAt || item.createdAt).localeCompare(latest.updatedAt || latest.createdAt) > 0) latest = item;
    if (item.status === 'queued') queuedCount++;
  }
  if (!task) return;
  return { sessionId, taskId: task.id, prompt: task.prompt.trim(), status: task.status, queuedCount, updatedAt: latest?.updatedAt || latest?.createdAt || task.updatedAt || task.createdAt };
}

/** 服务端那一行叠加本地任务推出的概况。本地已看到结论之后又有一轮开始或结束时，立即撤下旧摘录，不等下一次刷新。 */
export function mergeLocalSummary(previous: RunSummary | undefined, local: RunSummary, tasks: Task[] | undefined): RunSummary {
  const merged = { ...previous, ...local };
  const result = previous?.result;
  // 只取消了排队项不算新的一轮；停在飞书确认上的那一轮状态也是 cancelled，靠确认状态区分。
  if (result && tasks?.some(task => task.id !== result.taskId && task.status !== 'queued' && (task.status !== 'cancelled' || task.deferredQuestionStatus)
    && (task.status === 'running' || task.updatedAt > result.at))) delete merged.answerExcerpt;
  return merged;
}

export const fallbackRunTitle = (source?: string) => source === 'lark' ? '来自飞书的任务' : '尚未获取任务目标';

export function sessionDisplayName(
  session?: { name?: string } | null,
  prompt?: string | null,
  fallback = ''
): string {
  const customName = session?.name?.trim();
  if (customName) return customName;
  const taskPrompt = prompt?.trim();
  if (taskPrompt) return taskPrompt;
  return fallback;
}
