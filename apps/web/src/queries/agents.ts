import { queryOptions } from '@tanstack/react-query';
import { agentConfigApi, agentModelSettingsApi, api, credentialGrantsApi, pluginBindingsApi, roleProfilesApi, terminalSettingsApi, workspaceApprovalRulesApi, type Session } from '../api';
import { loadAgentModels, readCachedAgentModels } from '../agents/model-cache';
import { queryKeys, agentModelsQueryKey } from './keys';
import { fetchSkillCatalog } from '../api/skills';

export const agentsQuery = () => queryOptions({
  queryKey: queryKeys.agents(),
  queryFn: api.agents,
  staleTime: 5 * 60_000
});

export const agentModelsQuery = (agentId?: string, model?: string, appId?: string) => queryOptions({
  queryKey: agentModelsQueryKey(agentId, model, appId),
  queryFn: () => loadAgentModels(agentId!, model, false, appId),
  initialData: () => agentId && !appId ? readCachedAgentModels(agentId, model) : undefined,
  initialDataUpdatedAt: 0,
  refetchOnMount: 'always',
  staleTime: 60_000
});

export const profileModelsQuery = (agentId: string) => queryOptions({
  queryKey: queryKeys.profileModels(agentId),
  queryFn: () => api.agentModels(agentId),
  retry: false
});

export const agentModelSettingsQuery = (agentId: string, botAppId?: string) => queryOptions({
  queryKey: queryKeys.agentModelSettings(agentId, botAppId),
  queryFn: () => botAppId ? agentModelSettingsApi.get(agentId, botAppId) : agentModelSettingsApi.get(agentId),
  retry: false
});

export const codexProfileQuery = (agentId: string) => queryOptions({
  queryKey: queryKeys.codexProfile(agentId),
  queryFn: () => agentConfigApi.get(agentId),
  retry: false
});

export const skillsQuery = (active?: Session) => queryOptions({
  queryKey: queryKeys.skills(active?.cwd, active?.sourceId, active?.workspaceSourceCwd),
  queryFn: () => fetchSkillCatalog(active?.cwd, active?.source === 'lark' || active?.source === 'plugin_trigger' ? active.sourceId?.split(':')[0] : undefined, active?.sourceId?.split(':')[1], active?.workspaceSourceCwd),
  staleTime: 60_000
});

export const pluginCommandsQuery = (cwd?: string) => queryOptions({
  queryKey: queryKeys.pluginCommands(cwd),
  queryFn: () => api.pluginCommands(cwd),
  staleTime: 60_000
});

export const systemDirectoriesQuery = (path: string) => queryOptions({
  queryKey: queryKeys.directories(path),
  queryFn: () => api.systemDirectories(path || undefined),
  staleTime: 10_000
});

export const terminalSettingsQuery = () => queryOptions({
  queryKey: queryKeys.terminalSettings(),
  queryFn: terminalSettingsApi.get,
  retry: false
});

export const approvalRulesQuery = () => queryOptions({
  queryKey: queryKeys.approvalRules(),
  queryFn: workspaceApprovalRulesApi.list,
  retry: false
});

export const roleProfilesQuery = () => queryOptions({
  queryKey: queryKeys.roleProfiles(),
  queryFn: roleProfilesApi.list,
  retry: false
});

export const roleProfileAgentsQuery = (workspace?: string) => queryOptions({
  queryKey: queryKeys.roleProfileAgents(workspace),
  queryFn: () => roleProfilesApi.agents(workspace),
  retry: false
});

export const pluginBindingsQuery = () => queryOptions({
  queryKey: queryKeys.pluginBindings(),
  queryFn: pluginBindingsApi.list
});

export const pluginToolGrantsQuery = () => queryOptions({
  queryKey: queryKeys.pluginToolGrants(),
  queryFn: pluginBindingsApi.toolGrants
});

export const credentialGrantsQuery = () => queryOptions({
  queryKey: queryKeys.credentialGrants(),
  queryFn: credentialGrantsApi.overview
});
