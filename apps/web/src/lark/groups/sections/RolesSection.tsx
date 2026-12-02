import type { Dispatch, SetStateAction } from 'react';
import { ChevronDown, ChevronRight, Shield, UserPlus } from 'lucide-react';
import type { useGroupEditorQueries } from '../useGroupEditorQueries';
import type { useGroupRoles } from '../useGroupRoles';
import { type GroupOperateScope, type GroupRoleKind } from '../group-draft';
import type { ManagedGroupBot } from '../../../api';
import { Badge, Button, Input, Select } from '../../../ui/primitives';
import type { GroupBotDraft } from '../../draft-store';

export function RolesSection({ currentDraft, activeBotEntry, rolesOpen, setRolesOpen, queries, roles }: {
  currentDraft: GroupBotDraft;
  activeBotEntry: ManagedGroupBot;
  rolesOpen: boolean;
  setRolesOpen: Dispatch<SetStateAction<boolean>>;
  queries: ReturnType<typeof useGroupEditorQueries>;
  roles: ReturnType<typeof useGroupRoles>;
}) {
  const { members, memberName } = queries;
  const { newRolePrincipal, setNewRolePrincipal, newRoleKind, setNewRoleKind, newRoleOperateScope, setNewRoleOperateScope, handleAddRole, handleRevokeRole } = roles;
  return (
    <div className="space-y-3 border-t border-subtle pt-4">
      <button
        type="button"
        onClick={() => setRolesOpen(v => !v)}
        className="flex w-full items-center justify-between text-left text-body font-semibold text-primary"
      >
        <span className="flex items-center gap-2">
          <Shield size={16} className="text-sidebar-accent" />
          成员使用与操作授权 ({activeBotEntry.roles.length} 条)
        </span>
        {rolesOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      </button>

      {rolesOpen && (
        <div className="space-y-3 pt-2">
          <p className="text-caption text-subtle">
            细化控制谁可以在本群与此 Bot 对话 (`can_talk`)，以及谁能操作/终止任务 (`can_operate`)。
          </p>

          {/* 已有角色列表 */}
          {activeBotEntry.roles.length === 0 ? (
            <div className="rounded bg-muted p-3 text-caption text-subtle">
              尚未为该群配置独立角色授权；默认遵循群访问策略。
            </div>
          ) : (
            <ul className="divide-y divide-subtle rounded border border-subtle">
              {activeBotEntry.roles.map(role => {
                const isRevoked = role.state === 'revoked';
                return (
                  <li key={role.id} className="flex items-center justify-between p-2.5 text-caption">
                    <div>
                      <div className="font-medium text-primary">
                        {memberName(role.principalId)}
                      </div>
                      {/* 名字解析不出来时不再重复打印同一串 ID。 */}
                      {memberName(role.principalId) !== role.principalId && (
                        <div className="font-mono text-meta text-subtle">{role.principalId}</div>
                      )}
                      <div className="text-meta text-subtle">
                        {role.role === 'can_talk' ? '可对话 (can_talk)' : role.role === 'admin' ? '管理员 (admin)' : `可操作 (can_operate · ${role.operateScope})`}
                      </div>
                    </div>
                    <div>
                      {isRevoked ? (
                        <Badge tone="danger">已撤销</Badge>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleRevokeRole(role)}
                          className="text-danger hover:bg-danger-soft"
                        >
                          撤销授权
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {/* 待提交的 Role 变更 */}
          {currentDraft.roleChanges.length > 0 && (
            <div className="rounded-md border border-warning-border bg-warning-soft p-3 text-caption">
              <strong className="block text-warning font-semibold">待提交的角色变更：</strong>
              <ul className="mt-1 list-disc pl-4 space-y-0.5">
                {currentDraft.roleChanges.map((rc, idx) => (
                  <li key={idx}>
                    {rc.kind === 'create'
                      ? `新增授权：${memberName(rc.principalId)} -> ${rc.role === 'can_talk' ? '可对话' : `可操作（${rc.operateScope}）`}`
                      : `更新授权：${rc.id} -> ${rc.patch.state ?? 'active'}`}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* 添加角色表单 */}
          <div className="flex flex-wrap items-end gap-2 rounded-md bg-muted p-3">
            <div className="w-full sm:w-auto sm:flex-1">
              <label className="mb-1 block text-meta font-medium text-secondary" htmlFor="group-role-principal">
                成员
              </label>
              {members.length > 0 ? (
                <Select
                  id="group-role-principal"
                  value={newRolePrincipal}
                  onChange={e => setNewRolePrincipal(e.target.value)}
                >
                  <option value="">选择群成员…</option>
                  {members.map(m => (
                    <option key={m.principalId} value={m.principalId}>
                      {m.name}（{m.principalId}）
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  id="group-role-principal"
                  value={newRolePrincipal}
                  onChange={e => setNewRolePrincipal(e.target.value)}
                  placeholder="输入 principal_xxx"
                  className="font-mono text-meta"
                />
              )}
            </div>

            <div className="w-full sm:w-32">
              <label className="mb-1 block text-meta font-medium text-secondary" htmlFor="group-role-kind">权限</label>
              {/*
                只有对话与操作两档。admin 是跨群管理授权，从「配置这一个群」
                的动作里授出去会溢出到别的群，所以这里根本不提供。
              */}
              <Select
                id="group-role-kind"
                value={newRoleKind}
                onChange={e => setNewRoleKind(e.target.value as GroupRoleKind)}
              >
                <option value="can_talk">对话 (talk)</option>
                <option value="can_operate">操作 (operate)</option>
              </Select>
            </div>

            {newRoleKind === 'can_operate' && (
              <div className="w-full sm:w-36">
                <label className="mb-1 block text-meta font-medium text-secondary" htmlFor="group-role-scope">范围</label>
                {/*
                  范围最大到本群。bot_runs 会让这个人能操作该 Bot 在**所有群**
                  里的任务，同样是从本群配置里溢出，所以不作为选项。
                */}
                <Select
                  id="group-role-scope"
                  value={newRoleOperateScope}
                  onChange={e => setNewRoleOperateScope(e.target.value as GroupOperateScope)}
                >
                  <option value="own_runs">仅本人任务</option>
                  <option value="group_runs">本群全部任务</option>
                </Select>
              </div>
            )}

            <Button
              variant="secondary"
              disabled={!newRolePrincipal.trim()}
              onClick={handleAddRole}
            >
              <UserPlus size={14} className="mr-1" />
              添加
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
