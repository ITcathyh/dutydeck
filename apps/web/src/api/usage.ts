import type {
  AccountQuota,
  SessionUsageSnapshot,
  UsageBackgroundBudget,
  UsageCapStatus,
  UsageCapTarget,
  UsageGroup,
  UsageReport,
  UsageReportQuery,
  UsageSummaryWindow as SharedUsageSummaryWindow,
  UsageTaskPage,
  UsageTotals
} from '@dutydeck/shared';
import { json, send } from './client';

type UsageCoverage = Pick<UsageTotals, 'unpriced' | 'pricedEntries' | 'unknownCostEntries' | 'costCoverage'>;
/** Older instances omit coverage fields; absence means unknown, not zero. */
export type UsageTotalsResponse = Omit<UsageTotals, keyof UsageCoverage> & Partial<UsageCoverage>;
export type UsageGroupResponse = Omit<UsageGroup, keyof UsageCoverage> & Partial<UsageCoverage>;

export type UsageSummaryWindow = SharedUsageSummaryWindow<UsageTotalsResponse, UsageGroupResponse>;

export type UsageSummary = { month: UsageSummaryWindow; week: UsageSummaryWindow; caps: UsageCapStatus[]; backgroundBudget?: UsageBackgroundBudget };
/** own：本任务自己的执行；subSteps：归到本任务名下的编排子步骤与 Leader 规划。 */
export type SessionUsage = { own: UsageTotalsResponse; subSteps: UsageTotalsResponse; snapshot?: SessionUsageSnapshot };

const usageQuery = (query: UsageReportQuery & { limit?: number; offset?: number }) => new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)])).toString();
/** 没给的指标保持原值，null 清除。 */
export type UsageCapInput = UsageCapTarget & { monthlyCostUsd?: number | null; monthlyTokens?: number | null; monthlyTasks?: number | null };

export const usageRequests = {
  usageReport: (query: UsageReportQuery) => json<UsageReport>(`/api/usage/report?${usageQuery(query)}`, { cache: 'no-store' }),
  usageTasks: (query: UsageReportQuery & { limit: number; offset: number }) => json<UsageTaskPage>(`/api/usage/tasks?${usageQuery(query)}`, { cache: 'no-store' }),
  usageAccounts: () => json<{ accounts: AccountQuota[] }>('/api/usage/accounts', { cache: 'no-store' }),
  usageSummary: () => json<UsageSummary>('/api/usage/summary', { cache: 'no-store' }),
  setUsageCap: (body: UsageCapInput) => send<UsageCapStatus>('PUT', '/api/usage/caps', body),
  deleteUsageCap: ({ scope, appId, chatId, actorId }: UsageCapTarget) => json<{ deleted: boolean }>(`/api/usage/caps?${new URLSearchParams({ scope, appId, ...(chatId ? { chatId } : {}), ...(actorId ? { actorId } : {}) })}`, { method: 'DELETE' }),
  sessionUsage: (id: string) => json<SessionUsage>(`/api/sessions/${encodeURIComponent(id)}/usage`),
};
