import { queryOptions } from '@tanstack/react-query';
import { api, scheduleApi } from '../api';
import { queryKeys } from './keys';

export const automationQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.automation(sessionId),
  queryFn: () => api.automation(sessionId),
  retry: false,
  refetchInterval: query => query.state.error ? false : 10_000
});

export const automationSchedulesQuery = (sourceId: string | null, search: URLSearchParams) => queryOptions({
  queryKey: queryKeys.automationSchedules(sourceId, search),
  queryFn: () => api.automationSchedules(search, sourceId),
  retry: false,
  refetchInterval: query => query.state.error ? false : 10_000,
  refetchIntervalInBackground: false
});

export const automationHistoryQuery = (sessionId: string, scheduleId: string, offset: number) => queryOptions({
  queryKey: queryKeys.automationHistory(sessionId, scheduleId, offset),
  queryFn: () => api.automationHistory(sessionId, scheduleId, offset),
  retry: false
});

export const automationRunQuery = (sessionId: string, scheduleId: string, occurrenceId: string) => queryOptions({
  queryKey: queryKeys.automationRun(sessionId, scheduleId, occurrenceId),
  queryFn: () => api.automationRun(sessionId, scheduleId, occurrenceId),
  retry: false,
  refetchInterval: query => query.state.error ? false : 10_000
});

export const ciProvidersQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.ciProviders(sessionId),
  queryFn: () => api.ciProviders(sessionId),
  retry: false
});

export const pullRequestsQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.pullRequests(sessionId),
  queryFn: () => api.pullRequests(sessionId),
  retry: false,
  refetchInterval: query => query.state.error ? false : 10_000
});

export const workTemplatesQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.workTemplates(sessionId),
  queryFn: () => api.workItems(sessionId),
  retry: false
});

export const scheduleCapabilitiesQuery = () => queryOptions({
  queryKey: queryKeys.scheduleCapabilities(),
  queryFn: scheduleApi.capabilities,
  retry: false
});

export const schedulesQuery = () => queryOptions({
  queryKey: queryKeys.schedules(),
  queryFn: scheduleApi.list,
  retry: false
});

export const archivedIntegrationsQuery = (channelBotId: string) => queryOptions({
  queryKey: queryKeys.archivedIntegrations(channelBotId),
  queryFn: () => scheduleApi.archivedIntegrations(channelBotId),
  retry: false
});
