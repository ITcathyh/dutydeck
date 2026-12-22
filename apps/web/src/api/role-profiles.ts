import type { AgentEnforcementReport, RoleProfile, StoredRoleProfile } from '@dutydeck/shared';
import { json, send } from './client';

export type RoleProfileGroup = { appId: string; chatId: string; profileId: string };
export type RoleProfileRow = StoredRoleProfile & { usage: { bots: Array<{ appId: string; name: string }>; groups: RoleProfileGroup[] } };

export const roleProfilesApi = {
  list: () => json<{ profiles: RoleProfileRow[]; groups: RoleProfileGroup[] }>('/api/role-profiles', { cache: 'no-store' }),
  agents: (workspace?: string) => json<{ agents: AgentEnforcementReport[] }>(`/api/role-profiles/agents?workspace=${encodeURIComponent(workspace ?? '')}`, { cache: 'no-store' }),
  /** expectedRevision：0 表示新建。 */
  save: (profile: RoleProfile, expectedRevision: number) => send<{ profile: StoredRoleProfile }>('POST', '/api/role-profiles', { profile, expectedRevision }),
  remove: (id: string) => json<{ removed: string }>(`/api/role-profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  bindGroup: ({ appId, chatId, profileId }: { appId: string; chatId: string; profileId: string | null }) =>
    send<{ groups: RoleProfileGroup[] }>('PUT', `/api/role-profiles/groups/${encodeURIComponent(appId)}/${encodeURIComponent(chatId)}`, { profileId })
};
