import type { Dispatch, SetStateAction } from 'react';
import { Bot, ExternalLink, Trash2 } from 'lucide-react';
import type { LarkSetupTarget } from '../../lib/app-route';
import type { LarkBotConfig } from '../../api';
import { buildLarkBotAppLink, projectLarkBotStatus } from '../lark-status';
import type { BotDraft } from '../draft-store';
import { Badge, Banner, Button, Card, IconButton } from '../../ui/primitives';

export function BotHeaderCard({ currentDraft, updateCurrentDraft, activeBot, larkListeningDisabled, onOpenLarkSetup, setDeleteConfirmAppId }: {
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
  activeBot: LarkBotConfig;
  larkListeningDisabled: boolean;
  onOpenLarkSetup: (target?: LarkSetupTarget) => void;
  setDeleteConfirmAppId: Dispatch<SetStateAction<string | null>>;
}) {
  return (
    <Card padding="md" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-subtle pb-3">
        <div className="flex items-center gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-info-soft text-info">
            <Bot size={20} />
          </span>
          <div>
            <h2 className="text-title font-semibold text-primary">
              {activeBot.name || '未命名 Bot'}
            </h2>
            <p className="font-mono text-meta text-subtle">{activeBot.appId}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {buildLarkBotAppLink(activeBot.appId) && (
            <a
              href={buildLarkBotAppLink(activeBot.appId)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center rounded-md border border-default bg-surface px-3 py-1.5 text-caption font-medium text-secondary shadow-card hover:bg-hover"
            >
              <ExternalLink size={13} className="mr-1.5" />
              在飞书打开
            </a>
          )}
          <Button variant="secondary" size="sm" onClick={() => onOpenLarkSetup({ appId: activeBot.appId })}>
            重新绑定 / 更新凭据
          </Button>
          <IconButton
            label="删除此 Bot"
            tone="danger"
            onClick={() => setDeleteConfirmAppId(activeBot.appId)}
          >
            <Trash2 size={16} />
          </IconButton>
        </div>
      </div>

      {/* 快速状态条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
        <Badge tone={projectLarkBotStatus(activeBot, larkListeningDisabled).tone}>
          {projectLarkBotStatus(activeBot, larkListeningDisabled).label}
        </Badge>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-secondary font-medium">接收飞书消息</span>
          <input
            type="checkbox"
            checked={currentDraft.listening}
            onChange={e => updateCurrentDraft({ listening: e.target.checked })}
            className="rounded border-default text-action focus:ring-action"
          />
        </label>
      </div>
      {activeBot.watchDeliveryWarning && <Banner tone="warning">{activeBot.watchDeliveryWarning}</Banner>}
    </Card>
  );
}
