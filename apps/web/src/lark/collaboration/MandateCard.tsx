import { X, Play, Pause, Bell, BellOff, Edit3 } from 'lucide-react';
import type { MandatePatch } from './schedule-draft';
import type { useMandates } from './useMandates';
import type { CollaborationMandateDetail } from '../../api';
import { Badge, Button, Card } from '../../ui/primitives';

export function MandateCard({ mandate, ctl, formatTime }: {
  mandate: CollaborationMandateDetail;
  ctl: ReturnType<typeof useMandates>;
  formatTime: (value?: string) => string;
}) {
  const { updateMandateMutation, openEditSchedule } = ctl;
  const terminal = mandate.status === 'cancelled' || mandate.status === 'completed';
  const active = mandate.status === 'active';
  const paused = mandate.status === 'paused';
  const pending = updateMandateMutation.isPending;
  const patch = (p: Omit<MandatePatch, 'expectedRevision'>) =>
    updateMandateMutation.mutate({
      id: mandate.id,
      expectedRevision: mandate.revision,
      patch: p
    });

  return (
    <Card key={mandate.id} className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-body font-semibold text-primary">{mandate.goal}</strong>
            <Badge tone={mandate.mode === 'agent' ? 'accent' : 'neutral'}>
              {mandate.mode === 'agent' ? 'Agent 分析' : '固定提醒'}
            </Badge>
            <Badge tone={active ? 'success' : paused ? 'warning' : 'neutral'}>
              {active ? '运行中' : paused ? '已暂停' : mandate.status === 'cancelled' ? '已取消' : '已完成'}
            </Badge>
            <Badge tone={mandate.deliveryPaused ? 'warning' : 'neutral'}>
              {mandate.deliveryPaused ? '投递已暂停' : '投递正常'}
            </Badge>
            <span className="text-meta text-subtle">rev {mandate.revision}</span>
          </div>
          <p className="mt-1 text-caption text-secondary">
            <span className="font-semibold">提示词：</span>
            {mandate.prompt}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!terminal && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openEditSchedule(mandate)}
            >
              <Edit3 size={14} className="mr-1" />
              改期/调频
            </Button>
          )}
          {active && (
            <Button variant="secondary" size="sm" disabled={pending} onClick={() => patch({ status: 'paused' })}>
              <Pause size={14} className="mr-1" />
              暂停执行
            </Button>
          )}
          {paused && !terminal && (
            <Button variant="secondary" size="sm" disabled={pending} onClick={() => patch({ status: 'active' })}>
              <Play size={14} className="mr-1 text-success" />
              恢复执行
            </Button>
          )}
          {!terminal && mandate.deliveryPaused ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              title="恢复向群内主动投递，不改变委托执行状态"
              onClick={() => patch({ deliveryPaused: false })}
            >
              <Bell size={14} className="mr-1 text-success" />
              恢复投递
            </Button>
          ) : null}
          {!terminal && !mandate.deliveryPaused ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              title="只暂停投递，不关闭委托或关联事项"
              onClick={() => patch({ deliveryPaused: true })}
            >
              <BellOff size={14} className="mr-1" />
              暂停投递
            </Button>
          ) : null}
          {!terminal && (
            <Button
              variant="ghost"
              size="sm"
              className="text-danger hover:bg-danger-soft"
              disabled={pending}
              onClick={() => patch({ status: 'cancelled' })}
            >
              <X size={14} className="mr-1" />
              取消委托
            </Button>
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-meta text-subtle">
        {mandate.nextDueAt && (
          <span className="font-semibold text-primary">下次执行：{formatTime(mandate.nextDueAt)}</span>
        )}
        <span>
          条件：
          {mandate.condition === 'always'
            ? '总是执行'
            : mandate.condition === 'followup_open'
            ? '关联事项进行中'
            : '长时间无进展'}
        </span>
        {mandate.schedule?.timezone && <span>时区：{mandate.schedule.timezone}</span>}
        {mandate.followupId && <span>关联事项：{mandate.followupId}</span>}
        <span>堆积：{mandate.catchupPolicy === 'skip' ? '跳过' : '合并'}</span>
        <span>委托人：{mandate.requesterId}</span>
      </div>
    </Card>
  );
}
