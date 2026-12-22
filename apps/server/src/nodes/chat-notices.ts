// 派给其他机器的任务什么时候要另发一条提醒。只看任务记录的前后变化；能不能发、怎么发由调用方决定。
import { isTerminalTaskStatus } from '@dutydeck/shared';
import type { NodeChatTask } from './chat-tasks.js';
import type { NodeWait } from './remote-session.js';

/** 还没发出的提醒，随任务一起落盘。 */
export interface NodeChatNoticeRecord {
  kind: 'waiting' | 'end';
  at: string;
  /** 第一次尝试发送的时间；之后只用同一编号重发。 */
  attemptedAt?: string;
  /** 这条提醒说的是哪几项，尝试发送时定下。 */
  items?: string[];
}
export interface NodeChatNotice {
  kind: 'completed' | 'failed' | 'unsent' | 'unknown' | 'waiting';
  approvals: number;
  questions: number;
}

const ended = (task: NodeChatTask) => ['failed', 'cancelled', 'unknown'].includes(task.state) || task.state === 'accepted' && isTerminalTaskStatus(task.taskStatus);
/** 用户取消、任务被停止不算；机器被移除而没发出去的带着原因，要提醒。 */
function ending(task: NodeChatTask): NodeChatNotice['kind'] | undefined {
  if (task.state === 'unknown') return 'unknown';
  if (task.state === 'failed' || task.state === 'cancelled' && task.error) return 'unsent';
  return task.state === 'accepted' && (task.taskStatus === 'completed' || task.taskStatus === 'failed') ? task.taskStatus : undefined;
}
const itemOf = (wait: NodeWait) => wait.kind === 'unknown' ? 'unknown' : wait.id;
const approvalItems = (task: NodeChatTask) => task.waits.filter(wait => wait.kind !== 'question').map(itemOf);

/** 此刻要人处理的事项。 */
function attention(task: NodeChatTask): string[] {
  if (task.state !== 'accepted') return [];
  if (task.taskStatus === 'reconcile_required') return ['reconcile'];
  return task.stopRequested ? [] : task.waits.map(itemOf);
}
export const unannounced = (task: NodeChatTask) => attention(task).filter(item => !task.notified?.includes(item));

/** 任务记录变化时更新待发的提醒，和这次变化一起落盘。 */
export function trackNotice(task: NodeChatTask, before: NodeChatTask, at: string): void {
  if (ended(task)) {
    if (ended(before)) return;
    const kind = ending(task);
    const repeated = kind === 'unknown' ? before.notified?.includes('reconcile') : before.stopRequested;
    // 结束后不再提醒「等待处理」，还没发出的也一并作废。
    task.notice = kind && !repeated && task.card.messageId ? { kind: 'end', at } : undefined;
    return;
  }
  // 同一项审批可能一会儿读得到内容、一会儿读不到，不能因此再提醒一次。
  const now = approvalItems(task), told = approvalItems(before).filter(item => task.notified?.includes(item));
  if (told.length && [...told, ...now].includes('unknown')) task.notified = [...new Set([...task.notified!, ...now])];
  if (!now.includes('unknown') && task.notified?.includes('unknown')) task.notified = task.notified.filter(item => item !== 'unknown');
  const current = attention(task);
  if (task.notice?.attemptedAt && task.notice.items?.some(item => current.includes(item))) return;
  task.notice = unannounced(task).length ? { kind: 'waiting', at: task.notice?.attemptedAt ? at : task.notice?.at ?? at } : undefined;
}

export function noticeOf(task: NodeChatTask): NodeChatNotice | undefined {
  const { notice } = task;
  if (!notice) return undefined;
  if (notice.kind === 'end') { const kind = ending(task); return kind && { kind, approvals: 0, questions: 0 }; }
  const items = notice.items ?? unannounced(task);
  if (items.includes('reconcile')) return { kind: 'unknown', approvals: 0, questions: 0 };
  const waits = task.waits.filter(wait => items.includes(itemOf(wait))), questions = waits.filter(wait => wait.kind === 'question').length;
  return { kind: 'waiting', approvals: waits.length - questions, questions };
}
