import { queryOptions } from '@tanstack/react-query';
import { api } from '../api';
import { queryKeys } from './keys';

/** 有验证正在运行时跟进进度的轮询间隔。 */
export const RUNNING_VERIFICATION_POLL_MS = 5_000;

/** 没有运行中的验证时的低频刷新：仓库变了，「代码已变化」最多晚这么久出现。 */
export const IDLE_VERIFICATION_POLL_MS = 60_000;

export const verificationsQuery = (sessionId: string, active: boolean) => queryOptions({
  queryKey: queryKeys.verifications(sessionId),
  queryFn: () => api.verifications(sessionId),
  refetchInterval: current => active || current.state.data?.some(record => record.status === 'running')
    ? RUNNING_VERIFICATION_POLL_MS : IDLE_VERIFICATION_POLL_MS,
  refetchOnWindowFocus: false
});

export const workItemsQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.workItems(sessionId),
  queryFn: () => api.workItems(sessionId),
  staleTime: 5_000,
  refetchInterval: 5_000
});

export const workItemRequestsQuery = (sessionId: string, itemId: string | undefined) => queryOptions({
  queryKey: queryKeys.workItemRequests(sessionId, itemId),
  queryFn: () => api.workItemRequests(sessionId, itemId!),
  staleTime: 5_000,
  refetchInterval: 5_000
});
