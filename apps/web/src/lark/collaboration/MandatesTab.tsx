import { Plus, Clock } from 'lucide-react';
import type { CollaborationFollowup } from '../../api';
import type { OverviewQuery } from './collaboration-utils';
import type { useMandates } from './useMandates';
import { MandateCard } from './MandateCard';
import { NewMandateDialog } from './NewMandateDialog';
import { EditScheduleDialog } from './EditScheduleDialog';
import type { CollaborationMandateDetail } from '../../api';
import { Banner, Button, EmptyState } from '../../ui/primitives';

export function MandatesTab({ ctl, mandates, followups, overviewQuery, formatTime }: {
  ctl: ReturnType<typeof useMandates>;
  mandates: CollaborationMandateDetail[];
  followups: CollaborationFollowup[];
  overviewQuery: OverviewQuery;
  formatTime: (value?: string) => string;
}) {
  const { createMandateOpen, mandateError, openNewMandateDialog } = ctl;
  return (
    <div className="space-y-4 pt-1">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-body font-semibold text-primary">委托任务与调度</h4>
          <p className="text-caption text-subtle">固定提醒或周期性 Agent 分析，可关联待办事项。</p>
        </div>
        <Button variant="primary" size="sm" onClick={openNewMandateDialog}>
          <Plus size={14} className="mr-1" />
          新建委托
        </Button>
      </div>

      {/* 新建对话框打开时创建错误在对话框内显示，避免重复 */}
      {mandateError && !createMandateOpen && <Banner tone="danger">{mandateError}</Banner>}

      {mandates.length === 0 ? (
        <EmptyState
          icon={<Clock size={32} className="text-subtle" />}
          title="暂无委托任务"
          description="可以创建固定提醒或周期性 Agent 巡检。"
        />
      ) : (
        <div className="space-y-3">
          {mandates.map(mandate => (
            <MandateCard key={mandate.id} mandate={mandate} ctl={ctl} formatTime={formatTime} />
          ))}
        </div>
      )}

      {/* 新建委托对话框 */}
      <NewMandateDialog ctl={ctl} followups={followups} />

      <EditScheduleDialog ctl={ctl} overviewQuery={overviewQuery} />
    </div>
  );
}
