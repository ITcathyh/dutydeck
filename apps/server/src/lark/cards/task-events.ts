import { terminalTaskStatuses, type AgentEvent, isBackgroundFollowup } from '@dutydeck/shared';
import type { LarkQueries } from '../listener/runtime.js';

// 任务终态集合：reconcile 与 trace 渲染共用（runtime task 状态机的终态判定）。
export const terminalTaskStates = new Set<string>(terminalTaskStatuses);

const isTaskRunningEvent = (event: AgentEvent, taskId: string) => event.type === 'task'
  && (event.data as any)?.task?.id === taskId && (event.data as any).task.status === 'running';

export const isLarkBackgroundSnapshot = (event: AgentEvent) =>
  event.type === 'status' && (event.data as { state?: unknown } | undefined)?.state === 'background_work';

/** Keep the live tail and the latest background snapshot if it lies outside the tail. */
export function boundLarkTaskEvents(events: AgentEvent[], limit: number): AgentEvent[] {
  const first = events.length - limit;
  if (first <= 0) return events;
  // A snapshot can be evicted only when it appears in the prefix being dropped.
  for (let index = first - 1; index >= 0; index--) {
    if (!isLarkBackgroundSnapshot(events[index]!)) continue;
    for (let rest = first; rest < events.length; rest++) {
      if (isLarkBackgroundSnapshot(events[rest]!)) return events.slice(first);
    }
    if (first === 1) return events;
    const tail = events.slice(first - 1);
    tail[0] = events[index]!;
    return tail;
  }
  return events.slice(first);
}

export function eventsForRuntimeTask(events: AgentEvent[], taskId: string) {
  let start = events.findIndex(event => event.type === 'text' && (event.data as any)?.role === 'user' && (event.data as any)?.taskId === taskId);
  // 用户原话在提交给 Agent 时才写入，提交前就失败的轮次没有这一条，改从它第一次进入运行的那条任务事件算起。
  // 不能退回整段会话：过程卡会数上以前所有轮次的步骤，结果卡会把上一轮的答案当成这一轮的结果。
  // 提交后、回答结束时还会再记「运行中」，所以只有窗口取到受理事件或原话为止（loadLarkTaskWindow）时这条退路才可靠。
  if (start < 0) start = events.findIndex(event => isTaskRunningEvent(event, taskId));
  // 两条边界都没有（排队中就被取消）：这一轮从没开始，窗口里没有属于它的事件。
  if (start < 0) return [];
  const endOffset = events.slice(start + 1).findIndex(event => {
    if (event.type !== 'task') return false;
    const task = (event.data as any)?.task;
    return task?.id === taskId && terminalTaskStates.has(task.status);
  });
  // Background follow-ups are run-level: they never count as this turn's progress or result.
  const end = endOffset < 0 ? events.length : start + 1 + endOffset;
  const attempt = events.slice(start, endOffset < 0 ? end : end + 1)
    .reverse().find(event => event.type === 'task' && event.taskId === taskId && event.attemptId)?.attemptId;
  return events.slice(start + 1, end).filter(event => !isBackgroundFollowup(event) && (!isLarkBackgroundSnapshot(event)
    || (!event.taskId || event.taskId === taskId) && (!event.attemptId || !attempt || event.attemptId === attempt)));

}

export async function loadLarkTaskEvents(
  runtime: Pick<LarkQueries, 'getEvents' | 'getRecentEvents'>,
  sessionId: string, taskId: string, limit: number, attemptId?: string
) {
  return eventsForRuntimeTask(await loadLarkTaskWindow(runtime, sessionId, taskId, limit, attemptId), taskId);
}

const larkTaskWindowMaxEvents = 20_000;

/** 含这一轮起止边界事件的窗口：插话结果就记在边界事件上。 */
export async function loadLarkTaskWindow(
  runtime: Pick<LarkQueries, 'getEvents' | 'getRecentEvents'>,
  sessionId: string, taskId: string, limit: number, attemptId?: string
) {
  // 后台重跑沿用 taskId。先限定执行，再找原话和终态，避免读到第一次中断的那一轮。
  const scoped = (events: AgentEvent[]) => attemptId ? events.filter(event => event.attemptId === attemptId) : events;
  if (!runtime.getRecentEvents) return scoped(await runtime.getEvents!(sessionId));
  // A long streamed answer can span more events than the trace window. Expand
  // until the task boundary is present so the result cannot lose its beginning:
  // the acceptance event precedes every other event of the task, which also covers
  // a task that failed before its prompt was written.
  // A task with neither boundary in the session (legacy data) would otherwise read
  // the whole session on every lookup; past the cap a very long task loses its start.
  const accepted = `accepted:${taskId}`;
  const boundary = (event: AgentEvent) => (!attemptId || event.attemptId === attemptId) && (event.id === accepted
    || (event.type === 'text' && (event.data as any)?.role === 'user' && (event.data as any)?.taskId === taskId));
  // Local reads check the boundary while scanning, even when the entire history
  // is exactly 'limit' rows. Older and remote adapters ignore this option.
  let scanned = false;
  const expand = {
    maxLimit: larkTaskWindowMaxEvents,
    until(event: AgentEvent) { scanned = true; return boundary(event); }
  };
  for (;;) {
    const window = await runtime.getRecentEvents(sessionId, limit, expand);
    if (scanned || window.length < limit || limit >= larkTaskWindowMaxEvents || window.some(boundary)) return scoped(window);
    limit = Math.min(limit * 2, larkTaskWindowMaxEvents);
  }
}

/** 插话送达的 Task 没有自己的轮次，账本在它的终态事件上记着插话结果；没插过话时返回 undefined。 */
export function larkTaskSteering(events: AgentEvent[], taskId: string): string | undefined {
  const settled = events.find(event => event.type === 'task' && (event.data as any)?.task?.id === taskId && (event.data as any)?.steering?.outcome);
  return settled ? String((settled.data as any).steering.outcome) : undefined;
}

export type SteeringPermissionStatus = 'confirmed-none' | 'confirmed-pending' | 'unknown';

/** 插话结果的人话说明：卡面与回执只写实际发生了什么。 */
export const steeringOutcomeText = (outcome: string, permissionStatus: SteeringPermissionStatus = 'confirmed-none') => outcome === 'injected' && permissionStatus !== 'confirmed-none'
  ? permissionStatus === 'confirmed-pending'
    ? '已送进正在执行的这一轮；这一轮还有审批没处理，Agent 有没有读到以它后续的回复为准。'
    : '已送进正在执行的这一轮；审批状态暂时没读到，Agent 有没有读到以后续回复为准。'
  : ({
    injected: '已把这条内容送进正在执行的这一轮。Agent 是否采纳，请看这一轮的后续回复。',
    startedNewTurn: 'Agent 已用这条内容另起了一轮；那一轮不在 Dutydeck 的执行记录里，结果不会回到这张卡片。',
    promptRequired: '正在执行的那一轮此刻接不了插话（还没交给 Agent、正等着你确认，或已经结束）。',
    unsupported: '当前 Agent 不支持插话。',
    incompatible: '这条内容的执行设置（权限模式、模型或高危操作策略）与正在执行的那一轮不同，不能插话。'
  } as Record<string, string>)[outcome] ?? 'Agent 没有接受插话。';
