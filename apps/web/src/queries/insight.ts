import type { RefreshState, SessionInsightCompareRequest } from '@dutydeck/shared';
import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import { insightApi, type InsightEventFilters, type InsightSummaryFilters } from '../api';
import { insightQueryKeys } from './keys';

/** 作业是否仍在进行中：只有 queued / running 需要轮询。 */
export const isRefreshInFlight = (state: RefreshState) => state === 'queued' || state === 'running';

export const insightDetailsQuery = (instance: string | undefined, sessionId: string) => queryOptions({
  queryKey: insightQueryKeys.details(instance, sessionId, null),
  queryFn: ({ signal }) => insightApi.details(sessionId, null, signal),
  refetchInterval: query => {
    const state = query.state.data?.status.refreshState;
    return state && isRefreshInFlight(state) ? 2_000 : false;
  }
});

export const insightCompareQuery = (instance: string | undefined, request: SessionInsightCompareRequest) => queryOptions({
  queryKey: insightQueryKeys.compare(instance, request),
  queryFn: ({ signal }) => insightApi.compare(request, signal)
});

export const insightEventsQuery = (instance: string | undefined, sessionId: string, snapshotId: string, filters: InsightEventFilters) => queryOptions({
  queryKey: insightQueryKeys.events(instance, sessionId, snapshotId, filters),
  queryFn: ({ signal }) => insightApi.events(sessionId, { snapshotId, ...filters }, signal)
});

export const insightSummaryQuery = (instance: string | undefined, filters: InsightSummaryFilters) => infiniteQueryOptions({
  queryKey: insightQueryKeys.summary(instance, filters),
  initialPageParam: undefined as string | undefined,
  queryFn: ({ signal, pageParam }) => insightApi.summary({ ...filters, limit: 100, cursor: pageParam }, signal),
  getNextPageParam: lastPage => lastPage.nextCursor ?? undefined
});
