import { useState, useMemo, useEffect } from 'react';
import { Users, RefreshCw } from 'lucide-react';
import { useGroupData } from './useGroupData';
import { useGroupSync } from './useGroupSync';
import { useGroupSave } from './useGroupSave';
import { useGroupEditorQueries } from './useGroupEditorQueries';
import { useGroupRoles } from './useGroupRoles';
import { useParticipationLevel } from './useParticipationLevel';
import { GroupList } from './GroupList';
import { MasterDetailLayout } from '../MasterDetailLayout';
import { useTextFilter } from '../useTextFilter';
import { GroupScopeCard } from './GroupScopeCard';
import { FollowupPatrolCard } from './FollowupPatrolCard';
import { GroupBotEditor } from './GroupBotEditor';
import { effectiveText } from './group-draft';
import type { Agent, ManagedGroup, ManagedGroupBot } from '../../api';
import { Badge, Banner, Button, Card, ConflictBanner, EmptyState } from '../../ui/primitives';
import { CollaborationPanel } from '../collaboration/CollaborationPanel';

const groupSearchFields = (group: ManagedGroup) => [group.name, group.chatId];

export type GroupManagementProps = {
  selectedChatId?: string;
  selectedAppId?: string;
  onSelectGroup(chatId: string, appId?: string): void;
  onNavigateToBot(appId: string): void;
  agents: Agent[];
};

export function GroupManagement({
  selectedChatId,
  selectedAppId,
  onSelectGroup,
  onNavigateToBot,
  agents
}: GroupManagementProps) {
  const [filterText, setFilterText] = useState('');
  const [filterType, setFilterType] = useState<'all' | 'custom' | 'issues'>('all');
  const [activeEditingAppId, setActiveEditingAppId] = useState<string | null>(selectedAppId ?? null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [rolesOpen, setRolesOpen] = useState(false);

  useEffect(() => {
    if (selectedAppId) {
      setActiveEditingAppId(selectedAppId);
    }
  }, [selectedAppId]);

  const data = useGroupData();
  const { groupsQuery, botsMap, groups } = data;
  const sync = useGroupSync({ botsMap });
  const { syncFailures, setSyncFailures, syncMutation } = sync;

  /*
    当前选中的群。

    同一个 chatId 可能在多个租户下各出现一次（服务端刻意不按名字或 ID 合并，
    保留各自的 group.key）。所以选中时先按 appId 收窄到「这个 Bot 所在的那一个」，
    只有在没有 appId 线索时才退回首项——否则跨租户同 ID 会让用户改到另一个群上。
  */
  const activeGroup = useMemo(() => {
    // 没有 selectedChatId 就是「在列表页」，不自动选首项——否则窄屏点「返回群聊
    // 列表」后详情立刻又占满屏幕，永远退不回去。
    if (!selectedChatId) return undefined;
    const matches = groups.filter(g => g.chatId === selectedChatId);
    if (matches.length === 0) return undefined;
    if (matches.length > 1 && selectedAppId) {
      const scoped = matches.find(g => g.bots.some(b => b.appId === selectedAppId));
      if (scoped) return scoped;
    }
    return matches[0];
  }, [groups, selectedChatId, selectedAppId]);

  const activeChatId = activeGroup?.chatId;
  const activeGroupKey = activeGroup?.key;

  // 过滤群聊
  const matchingGroups = useTextFilter(groups, filterText, groupSearchFields);
  const filteredGroups = useMemo(() => {
    return matchingGroups.filter(g => {

      if (filterType === 'custom') {
        return g.bots.some(b => Boolean(b.binding));
      }
      if (filterType === 'issues') {
        return g.bots.some(b => b.membership !== 'member' || Boolean(b.error));
      }
      return true;
    });
  }, [matchingGroups, filterType]);

  // 当前正在编辑的 Bot
  const activeBotEntry: ManagedGroupBot | undefined = useMemo(() => {
    if (!activeGroup) return undefined;
    if (activeEditingAppId) {
      const found = activeGroup.bots.find(b => b.appId === activeEditingAppId);
      if (found) return found;
    }
    return activeGroup.bots[0];
  }, [activeGroup, activeEditingAppId]);

  const save = useGroupSave({ activeBotEntry, activeChatId, activeGroupKey, groupsQuery });
  const { editingAppId, draftKey, currentDraft, updateDraft, conflicts, discardAndReload } = save;
  const queries = useGroupEditorQueries({ rolesOpen, currentDraft, editingAppId, activeChatId, botsMap });
  const roles = useGroupRoles({ currentDraft, updateDraft });

  const botConfig = editingAppId ? botsMap.get(editingAppId) : undefined;
  const botDisplayName = botConfig?.name || editingAppId || 'Bot';

  const level = useParticipationLevel({ editingAppId, activeChatId, activeBotEntry, botConfig });

  return (
    <MasterDetailLayout
      title="群聊管理"
      description="选择群聊，再配置群内机器人。"
      headerAction={
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            loading={syncMutation.isPending}
            disabled={!botsMap.size}
            onClick={() => syncMutation.mutate({ appIds: [...botsMap.keys()], automatic: false })}
            className="shrink-0 text-caption"
            title="逐个同步所有已配置机器人可见的群聊"
          >
            <RefreshCw size={14} className="mr-1.5" />
            同步群聊
          </Button>
        </div>
      }
      notice={syncFailures.length > 0 && (
        <div className="shrink-0 px-4 pt-3 sm:px-6">
          <Banner tone="warning" onDismiss={() => setSyncFailures([])}>
            <div>
              <strong className="block">
                {syncFailures.length === botsMap.size ? '群聊同步失败' : `${botsMap.size - syncFailures.length} 个机器人同步成功，${syncFailures.length} 个失败`}
              </strong>
              <ul className="mt-1 space-y-0.5 text-caption">
                {syncFailures.map(f => <li key={f.appId}>{f.name}：{f.message}</li>)}
              </ul>
            </div>
          </Banner>
        </div>
      )}
      search={{ value: filterText, onChange: setFilterText, placeholder: '搜索群名称或 Chat ID…' }}
      filters={
        <div className="flex gap-1 text-meta">
          {([['all', `全部 (${groups.length})`], ['custom', '单独配置'], ['issues', '待处理']] as const).map(([type, label]) => (
            <button
              key={type}
              type="button"
              onClick={() => setFilterType(type)}
              className={`rounded px-2 py-0.5 ${filterType === type ? 'bg-inverse text-surface font-medium' : 'text-secondary hover:bg-hover'}`}
            >
              {label}
            </button>
          ))}
        </div>
      }
      list={
        <GroupList
          filterText={filterText}
          setActiveEditingAppId={setActiveEditingAppId}
          activeGroup={activeGroup}
          filteredGroups={filteredGroups}
          onSelectGroup={onSelectGroup}
          data={data}
          sync={sync}
        />
      }
      hasSelection={Boolean(activeGroup)}
      contentClassName="mx-auto w-full min-w-0 max-w-4xl space-y-4"
      onBack={() => onSelectGroup('')}
      backLabel="返回群聊列表"
      emptyState={
        <EmptyState
          icon={<Users size={36} className="text-subtle" />}
          title="未选择群聊"
          description="请从左侧选择群聊，查看和调整群内机器人的设置。"
        />
      }
    >
      {activeGroup && (
        <>
          {/* 冲突提示 */}
          {draftKey && conflicts[draftKey] && (
            <ConflictBanner
              title="别人刚改过这个群的设置"
              message={conflicts[draftKey]}
              advice="可以放弃自己的修改、载入最新设置后重来。"
              busy={groupsQuery.isFetching}
              onDiscard={() => void discardAndReload()}
            />
          )}

          <div className="flex items-center justify-between gap-2">
            <h2 className="text-title font-semibold text-primary">{activeGroup.name || '未命名群聊'}</h2>
            <span className="truncate font-mono text-meta text-subtle">{activeGroup.chatId}</span>
          </div>
          {activeBotEntry?.error && <Banner tone="warning">{activeBotEntry.error}</Banner>}

          {/* 该群已知 Bot 清单 */}
          <Card padding="md" className="space-y-2">
            <div>
              <h3 className="text-body font-semibold text-primary">群内机器人</h3>
            </div>

            <div className="divide-y divide-subtle rounded-md border border-subtle bg-surface">
              {activeGroup.bots.map(b => {
                const bConfig = botsMap.get(b.appId);
                const isCurrentEditing = activeBotEntry?.appId === b.appId;
                const hasCustom = Boolean(b.binding);
                return (
                  <div
                    key={b.appId}
                    className={`flex flex-wrap items-center justify-between gap-2 p-2.5 ${
                      isCurrentEditing ? 'bg-hover' : ''
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="truncate text-body font-semibold text-primary">
                          {bConfig?.name || b.appId}
                        </strong>
                        <Badge tone={b.membership === 'member' ? 'success' : 'neutral'}>
                          {b.membership === 'member' ? '已在群' : '状态未知'}
                        </Badge>
                        {hasCustom ? (
                          <Badge tone={b.applied ? 'accent' : 'warning'}>{b.applied ? '已生效' : '未生效'}</Badge>
                        ) : (
                          <Badge tone="neutral">继承 Bot 默认</Badge>
                        )}
                      </div>
                      <div className="mt-1 hidden flex-wrap items-center gap-x-2 text-caption text-subtle md:flex">
                        <span>Agent: {effectiveText(b.effective?.agent, bConfig?.defaultAgentId ?? '按现有默认行为')}</span>
                        <span aria-hidden="true">·</span>
                        <span>目录: {effectiveText(b.effective?.workspace, bConfig?.workspace ?? '按现有默认行为')}</span>
                        <span aria-hidden="true">·</span>
                        <span>模型: {effectiveText(b.effective?.model, bConfig?.defaultModel ?? '按现有默认行为')}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant={isCurrentEditing ? 'primary' : 'secondary'}
                        size="sm"
                        /*
                          走 URL 而不是只改本地 state：刷新或分享链接要能回到
                          「这个群里的这个 Bot」，否则刷新后又落回第一个 Bot。
                        */
                        onClick={() => { setActiveEditingAppId(b.appId); onSelectGroup(activeGroup.chatId, b.appId); }}
                      >
                        {isCurrentEditing ? '正在编辑' : '配置'}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>

          {activeBotEntry && <GroupScopeCard key={`${activeBotEntry.appId}:${activeGroup.chatId}`} entry={activeBotEntry} chatId={activeGroup.chatId} botConfig={botConfig} />}

          {activeBotEntry && <FollowupPatrolCard key={`followup:${activeBotEntry.appId}:${activeGroup.chatId}`} appId={activeBotEntry.appId} chatId={activeGroup.chatId} />}

          {/* 群内具体 Bot 的详细配置编辑器 */}
          {activeBotEntry && currentDraft && (
            <GroupBotEditor currentDraft={currentDraft} activeGroup={activeGroup} activeBotEntry={activeBotEntry} activeChatId={activeChatId} activeGroupKey={activeGroupKey} botConfig={botConfig} botDisplayName={botDisplayName} agents={agents} onNavigateToBot={onNavigateToBot} rolesOpen={rolesOpen} setRolesOpen={setRolesOpen} advancedOpen={advancedOpen} setAdvancedOpen={setAdvancedOpen} save={save} queries={queries} data={data} roles={roles} level={level} />
          )}

          {/* 通用协作管理：按群 + Bot 隔离，panel 内部以 appId:chatId 为 key 重建 */}
          {activeBotEntry && (
            <CollaborationPanel
              appId={activeBotEntry.appId}
              chatId={activeGroup.chatId}
              groupName={activeGroup.name}
              botName={botsMap.get(activeBotEntry.appId)?.name}
            />
          )}
        </>
      )}
    </MasterDetailLayout>
  );
}
