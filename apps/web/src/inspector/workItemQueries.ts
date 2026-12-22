import { workItemRequestsQuery, workItemsQuery } from '../queries';
import { useQuery } from '@tanstack/react-query';
import type { WorkItem } from '@dutydeck/shared';

export const workStatusLabels: Record<string, string> = { awaiting_confirmation: '待确认', pending: '待执行', preparing: '准备中', accepted: '执行端已接收', running: '执行中', waiting: '等待回答', completed: '已完成', failed: '失败', interrupted: '已中断', skipped: '已跳过', cancelling: '正在取消', cancelled: '已取消', blocked: '需要处理' };

/** 多份对比停在「等待」时是等人挑一份，不是等回答。 */
export const workItemStatusLabel = (item: WorkItem) => item.compare && item.status === 'waiting' ? '待你挑选' : workStatusLabels[item.status];

export function useWorkItems(sessionId: string, enabled = true) {
  return useQuery({ ...workItemsQuery(sessionId), enabled });
}

export function useWorkItemRequests(sessionId: string, item: WorkItem | undefined, enabled = true) {
  const active = enabled && Boolean(item?.steps.some(step => step.status === 'running'));
  return useQuery({ ...workItemRequestsQuery(sessionId, item?.id), enabled: active });
}
