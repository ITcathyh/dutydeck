import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { roleProfilesApi } from '../../../api';
import { queryKeys, roleProfilesQuery } from '../../../queries';
import { Banner, Field, Select } from '../../../ui/primitives';

/** 本群的权限档案。它和机器人自己的档案同时生效，两份都允许才算允许，所以只会更严。 */
export function GroupRoleProfile({ appId, chatId, botProfileId }: { appId: string; chatId: string; botProfileId: string | undefined }) {
  const client = useQueryClient();
  const query = useQuery(roleProfilesQuery());
  const bind = useMutation({ mutationFn: roleProfilesApi.bindGroup, onSettled: () => client.invalidateQueries({ queryKey: queryKeys.roleProfiles() }) });
  if (!query.data?.profiles.length) return null;
  const current = query.data.groups.find(group => group.appId === appId && group.chatId === chatId)?.profileId ?? '';
  const botProfile = query.data.profiles.find(profile => profile.id === botProfileId)?.name;
  return <div className="space-y-2 border-t border-subtle pt-4">
    <Field label="本群的权限档案" hint={`${botProfile ? `和机器人的档案「${botProfile}」同时生效` : '只限制本群'}，只能收紧、不能放宽。选择后立即保存。`}>
      <Select value={current} disabled={bind.isPending} onChange={event => bind.mutate({ appId, chatId, profileId: event.target.value || null, expectedProfileId: current || null })}>
        <option value="">不额外收紧</option>
        {query.data.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
      </Select>
    </Field>
    {bind.error && <Banner tone="danger">{bind.error.message}</Banner>}
  </div>;
}
