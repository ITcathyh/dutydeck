import type { ManagedGroup } from '../../../api';
import { InboxDispositions } from '../InboxDispositions';
import type { LarkBotConfig } from '../../../api';
import { Button, Card } from '../../../ui/primitives';

export function GroupsSection({ activeBot, botGroups, onSelectGroup }: {
  activeBot: LarkBotConfig;
  botGroups: ManagedGroup[];
  onSelectGroup: (chatId: string, appId?: string) => void;
}) {
  return (
    <>
      <InboxDispositions appId={activeBot.appId}/>
      <Card padding="lg" className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-body font-semibold text-primary">已参与的群聊 ({botGroups.length})</h3>
            <p className="mt-0.5 text-caption text-subtle">
              此 Bot 在各群中的配置与覆盖状态；点击可直接跳转到对应群聊进行精确调整。
            </p>
          </div>
        </div>

        {botGroups.length === 0 ? (
          <div className="rounded-md border border-subtle bg-muted p-4 text-center text-caption text-subtle">
            暂未发现该 Bot 参与的群聊。可前往「群聊」页面同步群列表或入群后查看。
          </div>
        ) : (
          <ul className="divide-y divide-subtle rounded-md border border-subtle bg-surface">
            {botGroups.map(group => {
              const groupBot = group.bots.find(b => b.appId === activeBot.appId);
              const hasOverride = Boolean(groupBot?.binding);
              return (
                <li key={group.key} className="flex items-center justify-between p-3">
                  <div className="min-w-0 flex-1">
                    <strong className="block truncate text-caption font-semibold text-primary">
                      {group.name}
                    </strong>
                    <div className="mt-0.5 flex items-center gap-2 text-meta text-subtle">
                      <span className="font-mono">{group.chatId}</span>
                      <span>·</span>
                      <span>{hasOverride ? '已单独配置' : '继承 Bot 默认'}</span>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onSelectGroup(group.chatId, activeBot.appId)}
                  >
                    配置本群
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </>
  );
}
