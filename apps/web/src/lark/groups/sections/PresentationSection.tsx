import type { useGroupEditorQueries } from '../useGroupEditorQueries';
import { accessModeLabels } from '../group-draft';
import type { ManagedGroupBot } from '../../../api';
import { Button, Select } from '../../../ui/primitives';
import type { GroupAccessMode, GroupBotDraft } from '../../draft-store';

export function PresentationSection({ currentDraft, updateDraft, activeBotEntry, queries }: {
  currentDraft: GroupBotDraft;
  updateDraft: (patch: Partial<GroupBotDraft>) => void;
  activeBotEntry: ManagedGroupBot;
  queries: ReturnType<typeof useGroupEditorQueries>;
}) {
  const { membersQuery, members, memberName } = queries;
  return (
    <div className="space-y-3 border-t border-subtle pt-4">
      <h4 className="text-body font-semibold text-primary">谁能在本群使用</h4>
      <div>
        <label className="mb-1 block text-caption font-medium text-secondary" htmlFor="group-access-mode">
          访问范围
        </label>
        <Select
          id="group-access-mode"
          value={currentDraft.accessMode}
          onChange={e => updateDraft({ accessMode: e.target.value as GroupAccessMode })}
        >
          {(Object.keys(accessModeLabels) as GroupAccessMode[]).map(mode => (
            <option key={mode} value={mode}>{accessModeLabels[mode]}</option>
          ))}
        </Select>
        <p className="mt-1 text-meta text-subtle">
          当前生效：{accessModeLabels[(activeBotEntry.effective?.access.mode ?? 'inherit') as GroupAccessMode] ?? '按现有默认行为'}
          {activeBotEntry.effective?.access.source === 'bot_default' ? '（来自 Bot 默认）' : ''}
        </p>
      </div>

      {currentDraft.accessMode === 'allowlist' && (
        <div className="space-y-2 rounded-md bg-muted p-3">
          <div className="text-caption font-medium text-secondary">
            允许使用的成员（{currentDraft.accessPrincipalIds.length} 人）
          </div>

          {currentDraft.accessPrincipalIds.length === 0 ? (
            <p className="text-meta text-warning">
              名单为空时保存会被拒绝：请至少选择一位成员，或改回其他访问范围。
            </p>
          ) : (
            <ul className="space-y-1">
              {currentDraft.accessPrincipalIds.map(principalId => (
                <li key={principalId} className="flex items-center justify-between rounded bg-surface px-2.5 py-1.5 text-caption">
                  <span className="min-w-0">
                    <span className="font-medium text-primary">{memberName(principalId)}</span>
                    <span className="ml-2 font-mono text-meta text-subtle">{principalId}</span>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => updateDraft({ accessPrincipalIds: currentDraft.accessPrincipalIds.filter(id => id !== principalId) })}
                  >
                    移出名单
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-end gap-2">
            <div className="w-full sm:w-auto sm:flex-1">
              <label className="mb-1 block text-meta font-medium text-secondary" htmlFor="group-access-member">
                添加群成员
              </label>
              {members.length > 0 ? (
                <Select
                  id="group-access-member"
                  value=""
                  onChange={e => {
                    const id = e.target.value;
                    if (id && !currentDraft.accessPrincipalIds.includes(id)) {
                      updateDraft({ accessPrincipalIds: [...currentDraft.accessPrincipalIds, id] });
                    }
                  }}
                >
                  <option value="">选择群成员…</option>
                  {members
                    .filter(m => !currentDraft.accessPrincipalIds.includes(m.principalId))
                    .map(m => <option key={m.principalId} value={m.principalId}>{m.name}（{m.principalId}）</option>)}
                </Select>
              ) : (
                <p className="text-meta text-subtle">
                  {membersQuery.isLoading ? '正在读取群成员…' : membersQuery.isError ? `无法读取群成员：${membersQuery.error.message}` : '该群暂无可选成员。'}
                </p>
              )}
            </div>
            {membersQuery.isError && (
              <Button variant="secondary" size="sm" onClick={() => void membersQuery.refetch()}>
                重试读取成员
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
