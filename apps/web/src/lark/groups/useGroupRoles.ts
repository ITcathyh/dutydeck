import { useState } from 'react';
import type { RoleAssignment } from '@dutydeck/shared';
import { type GroupOperateScope, type GroupRoleKind } from './group-draft';
import type { RoleChange } from '../../api';
import type { GroupBotDraft } from '../draft-store';

export function useGroupRoles({ currentDraft, updateDraft }: {
  currentDraft: GroupBotDraft | undefined;
  updateDraft(patch: Partial<GroupBotDraft>): void;
}) {
  const [newRolePrincipal, setNewRolePrincipal] = useState('');
  const [newRoleKind, setNewRoleKind] = useState<GroupRoleKind>('can_talk');
  const [newRoleOperateScope, setNewRoleOperateScope] = useState<GroupOperateScope>('own_runs');

  // 添加 Role 变更
  const handleAddRole = () => {
    if (!newRolePrincipal.trim() || !currentDraft) return;
    const change: RoleChange = {
      kind: 'create',
      principalId: newRolePrincipal.trim(),
      role: newRoleKind,
      operateScope: newRoleKind === 'can_operate' ? newRoleOperateScope : 'none',
      actionGates: {
        terminalWrite: false,
        highRisk: false,
        groupToolsSend: false
      }
    };
    updateDraft({
      roleChanges: [...currentDraft.roleChanges, change]
    });
    setNewRolePrincipal('');
  };

  // 撤销已有 Role
  const handleRevokeRole = (role: RoleAssignment) => {
    if (!currentDraft) return;
    const change: RoleChange = {
      kind: 'update',
      id: role.id,
      expectedRevision: role.revision,
      patch: {
        state: 'revoked'
      }
    };
    updateDraft({
      roleChanges: [...currentDraft.roleChanges, change]
    });
  };

  return {
    newRolePrincipal,
    setNewRolePrincipal,
    newRoleKind,
    setNewRoleKind,
    newRoleOperateScope,
    setNewRoleOperateScope,
    handleAddRole,
    handleRevokeRole
  };
}
