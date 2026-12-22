import { useQuery } from '@tanstack/react-query';
import { agentModelsQuery, groupMembersQuery } from '../../queries';
import type { LarkBotConfig } from '../../api';
import type { GroupBotDraft } from '../draft-store';

export function useGroupEditorQueries({ rolesOpen, currentDraft, editingAppId, activeChatId, botsMap }: {
  rolesOpen: boolean;
  currentDraft: GroupBotDraft | undefined;
  editingAppId: string | undefined;
  activeChatId: string | undefined;
  botsMap: Map<string, LarkBotConfig>;
}) {
  /*
    群成员，用于「仅指定成员」名单与角色授权两处的 principal 来源。

    两处都要用，所以拉取条件是「展开了角色区 或 选了 allowlist」，不是只看角色区——
    否则用户切到「仅指定成员」会面对一个空下拉，只能手打 principal_ 开头的不透明 ID。
  */
  const needsMembers = rolesOpen || currentDraft?.accessMode === 'allowlist';
  const membersQuery = useQuery({ ...groupMembersQuery(editingAppId, activeChatId), enabled: Boolean(editingAppId && activeChatId && needsMembers) });
  const members = membersQuery.data?.members ?? [];
  const memberName = (principalId: string) => members.find(m => m.principalId === principalId)?.name ?? principalId;

  // 模型选项
  const effectiveAgentId = currentDraft?.agentMode === 'set' && currentDraft.agentValue
    ? currentDraft.agentValue
    : (editingAppId ? botsMap.get(editingAppId)?.defaultAgentId : '');

  const agentOptions = useQuery({ ...agentModelsQuery(effectiveAgentId, currentDraft?.modelMode === 'set' ? currentDraft.modelValue : undefined), enabled: Boolean(effectiveAgentId) });

  return {
    membersQuery,
    members,
    memberName,
    agentOptions
  };
}
