import { queryOptions } from '@tanstack/react-query';
import { api, collaborationApi, type LarkAppCreationJob, type TeamMemoryFilters } from '../api';
import { queryKeys } from './keys';

export const larkConfigQuery = () => queryOptions({
  queryKey: queryKeys.larkConfig(),
  queryFn: api.larkConfig,
  staleTime: 0,
  refetchOnWindowFocus: true
});

export const managementGroupsQuery = () => queryOptions({
  queryKey: queryKeys.managementGroups(),
  queryFn: api.managementGroups,
  staleTime: 15_000
});

export const botAdminsQuery = (appId: string) => queryOptions({
  queryKey: queryKeys.botAdmins(appId),
  queryFn: () => api.botAdmins(appId),
  staleTime: 15_000
});

export const groupRulesQuery = (appId: string) => queryOptions({
  queryKey: queryKeys.groupRules(appId),
  queryFn: () => api.groupRules(appId),
  staleTime: 15_000
});

export const groupRulePreviewQuery = (appId: string, match: string) => queryOptions({
  queryKey: queryKeys.groupRulePreview(appId, match),
  queryFn: () => api.previewGroupRule(appId, match),
  staleTime: 15_000
});

export const followupPatrolQuery = (appId: string, chatId: string) => queryOptions({
  queryKey: queryKeys.followupPatrol(appId, chatId),
  queryFn: () => api.followupPatrol(appId, chatId),
  staleTime: 15_000,
  // 刚保存或正在发送时，结果几秒后才有。
  refetchInterval: query => { const patrol = query.state.data?.patrol; return patrol && (patrol.lastRun?.outcome === 'running' || patrol.state === 'preview' && !patrol.lastRun) ? 5_000 : false; }
});

export const groupMembersQuery = (appId: string | undefined, chatId: string | undefined) => queryOptions({
  queryKey: queryKeys.groupMembers(appId, chatId),
  queryFn: async () => {
    const members = [];
    let pageToken: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await api.groupMembers(appId!, chatId!, pageToken);
      members.push(...page.members);
      if (!page.hasMore) return { members };
      if (!page.pageToken || seen.has(page.pageToken)) throw new Error('群成员列表未完整返回，请重试。');
      pageToken = page.pageToken; seen.add(pageToken);
    } while (true);
  },
  staleTime: 60_000
});

export const collaborationQuery = (appId: string | undefined, chatId: string | undefined) => queryOptions({
  queryKey: queryKeys.collaboration(appId, chatId),
  queryFn: () => collaborationApi.getOverview(appId!, chatId!),
  retry: false
});

export const hookRoutingQuery = (appId: string | undefined, workspace: string | undefined, routingAgentIds: string[]) => queryOptions({
  queryKey: queryKeys.hookRouting(appId, workspace, routingAgentIds),
  queryFn: () => Promise.all(routingAgentIds.map(id => api.larkHookStatus(appId!, id, workspace)))
});

export const hookSummaryQuery = (appId: string | undefined, workspace: string, defaultAgentId: string, fallbackAgentId: string, weightIds: string[], routingAgentIds: string[]) => queryOptions({
  queryKey: queryKeys.hookSummary(appId, workspace, defaultAgentId, fallbackAgentId, weightIds),
  queryFn: async () => {
    const statuses = await Promise.all(routingAgentIds.map(id => api.larkHookStatus(appId!, id, workspace)));
    const failed = statuses.find(status => !status.supported || !status.installed || !status.writable || status.nativeReady === false);
    return failed && routingAgentIds.length > 1 ? { ...failed, reason: `${failed.agentId}: ${failed.reason ?? '尚未配置可写 Hook'}` } : failed ?? statuses[0]!;
  }
});

export const inboxDispositionsQuery = (appId: string, since: string) => queryOptions({
  queryKey: queryKeys.inboxDispositions(appId, since),
  queryFn: () => api.larkInbox(appId, since)
});

export const leaderSkillsQuery = (appId: string | undefined, workspace?: string) => queryOptions({
  queryKey: queryKeys.leaderSkills(appId, workspace),
  queryFn: () => api.skills(workspace || undefined, appId!),
  staleTime: 60_000
});

export const botPromptHistoryQuery = (appId: string) => queryOptions({
  queryKey: queryKeys.botPromptHistory(appId),
  queryFn: () => api.botPromptHistory(appId)
});

export const botPromptDiffQuery = (appId: string, a: number, b: number) => queryOptions({
  queryKey: queryKeys.botPromptDiff(appId, a, b),
  queryFn: () => api.botPromptDiff(appId, a, b)
});

export const botPromptShowQuery = (appId: string, revision: number) => queryOptions({
  queryKey: queryKeys.botPromptShow(appId, revision),
  queryFn: () => api.botPromptShow(appId, revision)
});

export const larkMemoryStatusQuery = (appId?: string) => queryOptions({
  queryKey: queryKeys.larkMemoryStatus(appId),
  queryFn: () => api.larkMemoryStatus(appId!),
  staleTime: 30_000,
  refetchInterval: query => query.state.data?.groups?.running ? 10_000 : false
});

export const teamMemoryStatusQuery = (appId: string | undefined) => queryOptions({
  queryKey: queryKeys.teamMemoryStatus(appId),
  queryFn: () => api.teamMemoryStatus(appId!),
  staleTime: 15_000,
  retry: false
});

export const teamMemoryListQuery = (appId: string, filters: TeamMemoryFilters) => queryOptions({
  queryKey: [...queryKeys.teamMemoryList(appId), filters],
  queryFn: () => api.teamMemory(appId, filters),
  retry: false
});

/** 列表里没带出来的单条；挂在列表的键下面，跟着列表一起重读。 */
export const teamMemoryItemQuery = (appId: string, number: number) => queryOptions({
  queryKey: [...queryKeys.teamMemoryList(appId), 'item', number],
  queryFn: () => api.teamMemoryItem(appId, number),
  retry: false
});

export const appCreationFinished = (job?: LarkAppCreationJob) => Boolean(job && ['completed', 'pending_review', 'failed', 'cancelled'].includes(job.status));

export const appCreationQuery = (requestId?: string) => queryOptions({
  queryKey: queryKeys.appCreation(requestId),
  queryFn: () => api.larkAppCreationJob(requestId!),
  retry: false,
  refetchInterval: query => appCreationFinished(query.state.data) ? false : 1_000
});

export const openPlatformJobQuery = (jobId: string) => queryOptions({
  queryKey: queryKeys.openPlatformJob(jobId),
  queryFn: () => api.larkOpenPlatformSetupJob(jobId),
  refetchInterval: query => ['preparing', 'waiting_for_scan', 'configuring'].includes(query.state.data?.status ?? '') ? 1_000 : false
});
