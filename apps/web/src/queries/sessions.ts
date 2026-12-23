import { isTerminalTaskStatus, type WorkAttempt } from '@dutydeck/shared';
import { queryOptions } from '@tanstack/react-query';
import { api } from '../api';
import { queryKeys } from './keys';
import { loadSessions } from './session-list';

const sessionListRefresh = { retry: false, refetchInterval: 15_000, refetchIntervalInBackground: false };

export const sessionsQuery = () => queryOptions({
  queryKey: queryKeys.sessions(),
  queryFn: ({ client, signal }) => loadSessions(client, signal),
  ...sessionListRefresh
});

export const sharedSessionsQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.sessions(),
  queryFn: async () => [await api.session(sessionId)],
  ...sessionListRefresh
});

export const instanceSessionsQuery = (instance: string | null) => queryOptions({
  queryKey: queryKeys.instanceSessions(instance),
  queryFn: ({ signal }) => api.sessions(signal),
  ...sessionListRefresh
});

export const sessionQuery = (instance: string | null | undefined, sessionId?: string) => queryOptions({
  queryKey: queryKeys.session(instance, sessionId),
  queryFn: () => api.session(sessionId!),
  retry: false
});

export const tasksQuery = (sessionId: string | undefined, { attempts, instance }: { attempts?: WorkAttempt[]; instance?: string | null } = {}) => queryOptions({
  queryKey: instance === undefined ? queryKeys.tasks(sessionId) : queryKeys.instanceTasks(instance, sessionId),
  queryFn: () => api.tasks(sessionId!),
  retry: false,
  refetchInterval: query => {
    if (query.state.status === 'error') return false;
    if (query.state.data?.some(task => task.deferredQuestionStatus === 'awaiting_answer' || task.deferredQuestionStatus === 'answer_received')) return 30_000;
    return attempts?.some(attempt => attempt.sessionId === sessionId && isTerminalTaskStatus(attempt.status)
      && !isTerminalTaskStatus(query.state.data?.find(task => task.id === attempt.taskId)?.status)) ? 5_000 : false;
  }
});

export const sessionUsageQuery = (sessionId: string | undefined) => queryOptions({
  queryKey: queryKeys.sessionUsage(sessionId),
  queryFn: () => api.sessionUsage(sessionId!),
  retry: false,
  refetchInterval: 15_000,
  refetchIntervalInBackground: false
});

export const runSummariesQuery = () => queryOptions({
  queryKey: queryKeys.runSummaries(),
  queryFn: api.runSummaries,
  refetchInterval: 15_000,
  refetchIntervalInBackground: false
});

export const inboxQuery = () => queryOptions({
  queryKey: queryKeys.inbox(),
  queryFn: api.inbox,
  // 标签页标题靠它更新：后台也继续拉，但放慢。
  refetchInterval: () => document.visibilityState === 'hidden' ? 60_000 : 15_000,
  refetchIntervalInBackground: true,
  retry: false
});

export const workspaceGroupsQuery = () => queryOptions({
  queryKey: queryKeys.workspaceGroups(),
  queryFn: api.workspaceGroups,
  refetchInterval: 15_000,
  refetchIntervalInBackground: false
});

export const workspaceQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.workspace(sessionId),
  queryFn: () => api.workspace(sessionId)
});
