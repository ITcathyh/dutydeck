import { queryOptions } from '@tanstack/react-query';
import { api, type UsageReportQuery } from '../api';
import { queryKeys } from './keys';

export const usageSummaryQuery = () => queryOptions({
  queryKey: queryKeys.usageSummary(),
  queryFn: api.usageSummary,
  retry: false,
  refetchInterval: 30_000,
  refetchIntervalInBackground: false
});

export const usageAccountsQuery = () => queryOptions({
  queryKey: queryKeys.usageAccounts(),
  queryFn: api.usageAccounts,
  retry: false,
  refetchInterval: 60_000,
  refetchIntervalInBackground: false
});

export const usageReportQuery = (query: UsageReportQuery) => queryOptions({
  queryKey: queryKeys.usageReport(query),
  queryFn: () => api.usageReport(query),
  retry: false,
  placeholderData: previous => previous
});

export const usageTasksQuery = (query: UsageReportQuery, offset: number, limit: number) => queryOptions({
  queryKey: queryKeys.usageTasks(query, offset),
  queryFn: () => api.usageTasks({ ...query, limit, offset }),
  retry: false,
  placeholderData: previous => previous
});
