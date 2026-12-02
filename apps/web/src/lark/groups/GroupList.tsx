import type { Dispatch, SetStateAction } from 'react';
import { RefreshCw } from 'lucide-react';
import type { useGroupData } from './useGroupData';
import type { useGroupSync } from './useGroupSync';
import type { ManagedGroup } from '../../api';
import { Badge, Button, Spinner } from '../../ui/primitives';
import { QueryErrorBanner } from '../../ui/QueryErrorBanner';

export function GroupList({ filterText, setActiveEditingAppId, activeGroup, filteredGroups, onSelectGroup, data, sync }: {
  filterText: string;
  setActiveEditingAppId: Dispatch<SetStateAction<string | null>>;
  activeGroup: ManagedGroup | undefined;
  filteredGroups: ManagedGroup[];
  onSelectGroup: (chatId: string, appId?: string) => void;
  data: ReturnType<typeof useGroupData>;
  sync: ReturnType<typeof useGroupSync>;
}) {
  const { groupsQuery, larkConfig, botsMap, groups } = data;
  const { syncMutation, syncingGroups, needsAutoSync } = sync;
  return (
    <>
    {groupsQuery.isError ? (
      <div className="p-4">
        <QueryErrorBanner query={groupsQuery}>
          加载群列表失败：{groupsQuery.error.message}
        </QueryErrorBanner>
      </div>
    ) : groupsQuery.isLoading || !groups.length && (larkConfig.isPending || needsAutoSync || syncingGroups) ? (
      <div className="grid h-48 place-items-center">
        <Spinner label={needsAutoSync || syncingGroups ? '正在同步飞书群聊…' : '正在读取群聊列表…'} />
      </div>
    ) : filteredGroups.length === 0 ? (
      <div className="p-6 text-center space-y-3">
        <p className="text-caption text-subtle">
          {filterText ? '没有找到符合条件的群聊' : '暂未发现任何飞书群聊'}
        </p>
        {!filterText && (
          <Button
            variant="primary"
            size="sm"
            loading={syncMutation.isPending}
            disabled={!botsMap.size}
            onClick={() => syncMutation.mutate({ appIds: [...botsMap.keys()], automatic: false })}
          >
            <RefreshCw size={14} className="mr-1.5" />
            立即同步群聊
          </Button>
        )}
      </div>
    ) : (
      <ul className="space-y-1.5">
        {filteredGroups.map(group => {
          // 按 key 比较而不是 chatId：跨租户同 ID 的两个群否则会同时高亮。
          const isSelected = activeGroup?.key === group.key;
          const hasCustom = group.bots.some(b => Boolean(b.binding));
          const botCount = group.bots.length;
          return (
            <li key={group.key}>
              <button
                type="button"
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => {
                  /*
                    带上这个群里的第一个 Bot 的 appId：URL 里只有 chatId 时，
                    跨租户同 ID 的两个群无法区分，App 侧会退回首项。传了 appId
                    就能收窄到用户真正点的那一个。
                  */
                  onSelectGroup(group.chatId, group.bots[0]?.appId);
                  setActiveEditingAppId(null);
                }}
                className={`flex w-full flex-col rounded-lg p-3 text-left transition-colors ${
                      isSelected
                        ? 'bg-action-soft text-primary'
                        : 'hover:bg-hover text-secondary'
                    }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <strong className="truncate text-body font-semibold text-primary">
                    {group.name || '未命名群聊'}
                  </strong>
                  {hasCustom && <Badge tone="accent">单独配置</Badge>}
                </div>
                <div className="mt-1 flex items-center justify-between text-meta text-subtle">
                  <span className="truncate font-mono">{group.chatId}</span>
                  <span>{botCount} 个 Bot</span>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    )}
    </>
  );
}
