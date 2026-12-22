import { queryOptions } from '@tanstack/react-query';
import { api, artifactSnapshotsApi, configurationApi, type HistoryTurnPlace, type HistoryTurnSummary } from '../api';
import { HISTORY_TURN_PAGE_SIZE, loadProjectedHistory, loadTurnHistory, mergeReconciledEvents, type EventWindow } from '../stream/event-history';
import { queryKeys } from './keys';

export const historyOutlineQuery = (sessionId: string | undefined, tail?: number) => queryOptions({
  queryKey: queryKeys.historyOutline(sessionId, tail),
  queryFn: ({ signal }) => api.sessionHistory(sessionId!, signal, tail ? { tail } : undefined),
  staleTime: 30_000,
  refetchInterval: 10_000
});

export const historyPageQuery = (sessionId: string, places: HistoryTurnPlace[], page: number) => {
  const start = page * HISTORY_TURN_PAGE_SIZE, end = Math.min(places.length, start + HISTORY_TURN_PAGE_SIZE) - 1;
  const from = places[start]![1], through = places[end]![2];
  return queryOptions({
    queryKey: queryKeys.historyPage(sessionId, from, through),
    queryFn: ({ signal }) => api.sessionHistoryTurns(sessionId, from, through, signal),
    staleTime: Infinity
  });
};

export const eventsQuery = (sessionId: string | undefined, tail?: number) => queryOptions({
  queryKey: queryKeys.events(sessionId),
  queryFn: async ({ client, signal }) => {
    const outline = await client.fetchQuery(historyOutlineQuery(sessionId, tail));
    signal.throwIfAborted();
    const next = await loadProjectedHistory(sessionId!, outline, signal);
    const cached = client.getQueryData<EventWindow>(queryKeys.events(sessionId));
    return cached ? { ...mergeReconciledEvents({ ...cached, events: cached.events.filter(event => event.sequence > outline.liveAfter) }, next.events), outline, highWaterMark: next.highWaterMark } : next;
  },
  staleTime: Infinity,
  structuralSharing: false
});

export const historyDetailQuery = (sessionId: string, summary: HistoryTurnSummary | undefined, reading: boolean) => queryOptions({
  queryKey: reading ? queryKeys.historyDetail(sessionId, summary?.firstSequence, summary?.lastSequence) : queryKeys.closedHistoryDetail(),
  queryFn: ({ signal }) => loadTurnHistory(sessionId, summary!, signal),
  enabled: reading,
  // A defined empty result releases the observer’s previous data when the detail closes.
  initialData: reading ? undefined : [],
  staleTime: Infinity,
  // Keep offline details until the last observer can release them online.
  gcTime: reading ? Infinity : 0
});

export const planQuery = (sessionId: string, taskId?: string, status?: string) => queryOptions({
  queryKey: queryKeys.plan(sessionId, taskId, status),
  queryFn: () => api.planState(sessionId),
  retry: false
});

export const quotaResumeQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.quotaResume(sessionId),
  queryFn: () => api.quotaResume(sessionId),
  retry: false,
  refetchInterval: 30_000,
  refetchIntervalInBackground: false
});

export const unknownTasksQuery = (sessionId: string, pending: string) => queryOptions({
  queryKey: queryKeys.unknownTasks(sessionId, pending),
  queryFn: () => api.unknownTasks(sessionId),
  retry: false
});

export const taskAuthorizationsQuery = (sessionId: string, taskIds: string) => queryOptions({
  queryKey: queryKeys.taskAuthorizations(sessionId, taskIds),
  queryFn: () => api.taskAuthorizations(sessionId),
  refetchInterval: 5_000
});

export const configurationQuery = (sessionId: string, taskId: string, attemptId: string) => queryOptions({
  queryKey: queryKeys.configuration(sessionId, taskId, attemptId),
  queryFn: () => configurationApi.explain(sessionId, taskId || undefined, attemptId || undefined)
});

export const artifactPreviewQuery = (sessionId: string, snapshotId: string) => queryOptions({
  queryKey: queryKeys.artifactPreview(sessionId, snapshotId),
  queryFn: () => artifactSnapshotsApi.preview(sessionId, snapshotId)
});

export const artifactSnapshotsQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.artifactSnapshots(sessionId),
  queryFn: () => artifactSnapshotsApi.list(sessionId)
});

export const turnDiffsQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.turnDiffs(sessionId),
  queryFn: () => api.turnDiffs(sessionId),
  refetchInterval: 10_000
});

export const turnDiffQuery = (sessionId: string, taskId: string) => queryOptions({
  queryKey: queryKeys.turnDiff(sessionId, taskId),
  queryFn: () => api.turnDiff(sessionId, taskId),
  retry: false
});

export const sessionCapabilitiesQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.sessionCapabilities(sessionId),
  queryFn: () => api.sessionCapabilities(sessionId)
});
