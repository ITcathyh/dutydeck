import { Plus, CheckCircle2 } from 'lucide-react';
import type { CollaborationFollowup } from '../../api';
import type { OverviewQuery } from './collaboration-utils';
import type { useFollowups } from './useFollowups';
import { FollowupCard } from './FollowupCard';
import { NewFollowupDialog } from './NewFollowupDialog';
import { Banner, Button, EmptyState } from '../../ui/primitives';

export function FollowupsTab({ ctl, followups, overviewQuery, formatTime }: {
  ctl: ReturnType<typeof useFollowups>;
  followups: CollaborationFollowup[];
  overviewQuery: OverviewQuery;
  formatTime: (value?: string) => string;
}) {
  const { createFollowupOpen, followupError, openNewFollowupDialog } = ctl;
  return (
    <div className="space-y-4 pt-1">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-body font-semibold text-primary">待办与跟进事项</h4>
          <p className="text-caption text-subtle">跟踪群内讨论出的目标、进展与步骤。</p>
        </div>
        <Button variant="primary" size="sm" onClick={openNewFollowupDialog}>
          <Plus size={14} className="mr-1" />
          新建事项
        </Button>
      </div>

      {/* 新建对话框打开时错误在对话框内显示，避免重复 */}
      {followupError && !createFollowupOpen && <Banner tone="danger">{followupError}</Banner>}

      {followups.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 size={32} className="text-subtle" />}
          title="暂无待办事项"
          description="群内没有待办或跟进任务，可点右上角新建。"
        />
      ) : (
        <div className="space-y-3">
          {followups.map(item => (
            <FollowupCard key={item.id} item={item} ctl={ctl} overviewQuery={overviewQuery} formatTime={formatTime} />
          ))}
        </div>
      )}

      <NewFollowupDialog ctl={ctl} />
    </div>
  );
}
