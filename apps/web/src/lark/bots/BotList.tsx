import type { useBotData } from './useBotData';
import type { useBotDraft } from './useBotDraft';
import { hasDraftChanges } from './bot-draft';
import type { LarkBotConfig } from '../../api';
import { projectLarkBotStatus } from '../lark-status';
import { Badge, Spinner } from '../../ui/primitives';

export function BotList({ activeBot, filterText, filteredBots, larkListeningDisabled, onSelectBot, data, draft }: {
  activeBot: LarkBotConfig | undefined;
  filterText: string;
  filteredBots: LarkBotConfig[];
  larkListeningDisabled: boolean;
  onSelectBot: (appId: string) => void;
  data: ReturnType<typeof useBotData>;
  draft: ReturnType<typeof useBotDraft>;
}) {
  const { larkConfig } = data;
  const { drafts } = draft;
  return (
    <>
    {larkConfig.isLoading ? (
      <div className="grid h-48 place-items-center">
        <Spinner label="正在读取机器人列表…" />
      </div>
    ) : filteredBots.length === 0 ? (
      <div className="p-6 text-center text-caption text-subtle">
        {filterText ? '没有匹配的机器人' : '暂无配置的飞书 Bot'}
      </div>
    ) : (
      <ul className="space-y-1.5">
        {filteredBots.map(bot => {
          const status = projectLarkBotStatus(bot, larkListeningDisabled);
          const isSelected = activeBot?.appId === bot.appId;
          const hasDraft = drafts[bot.appId] && hasDraftChanges(bot, drafts[bot.appId]);
          return (
            <li key={bot.appId}>
              <button
                type="button"
                onClick={() => onSelectBot(bot.appId)}
                className={`flex w-full flex-col rounded-lg p-3 text-left transition-colors ${
                      isSelected
                        ? 'bg-action-soft text-primary'
                        : 'hover:bg-hover text-secondary'
                    }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <strong className="truncate text-body font-semibold text-primary">
                    {bot.name || '未命名 Bot'}
                  </strong>
                  <Badge tone={status.tone}>{status.label}</Badge>
                </div>
                <div className="mt-1 flex items-center justify-between text-meta text-subtle">
                  <span className="truncate font-mono">{bot.appId}</span>
                  {hasDraft && <span className="text-warning">● 未保存修改</span>}
                </div>
                <div className="mt-1.5 truncate text-caption text-subtle">
                  {bot.defaultAgentId ? `Agent: ${bot.defaultAgentId}` : '未设默认 Agent'}
                  {bot.workspace ? ` · ${bot.workspace}` : ''}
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
