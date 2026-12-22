import { Shield } from 'lucide-react';
import type { CollaborationAction } from '../../api';
import { Badge, Card, EmptyState } from '../../ui/primitives';

export function ActionsTab({ externalActions, formatTime }: {
  externalActions: CollaborationAction[];
  formatTime: (value?: string) => string;
}) {
  return (
    <div className="space-y-4 pt-1">
      <div>
        <h4 className="text-body font-semibold text-primary">外部动作核对</h4>
        <p className="text-caption text-subtle">
          委托或判定产生的外部投递动作。unknown 表示结果不明，需人工核对，系统不会自动重发；内部指令不在此等待通知。
        </p>
      </div>
      {externalActions.length === 0 ? (
        <EmptyState
          icon={<Shield size={32} className="text-subtle" />}
          title="暂无外部动作记录"
          description="发生外部投递动作后在此沉淀审计与核对记录。"
        />
      ) : (
        <div className="space-y-3">
          {externalActions.map(action => (
            <Card
              key={action.id}
              tone={action.status === 'unknown' ? 'muted' : 'default'}
              className={action.status === 'unknown' ? 'border border-warning-border' : undefined}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-body font-semibold text-primary">{action.kind}</strong>
                  <Badge
                    tone={
                      action.status === 'succeeded'
                        ? 'success'
                        : action.status === 'failed'
                        ? 'danger'
                        : action.status === 'unknown'
                        ? 'warning'
                        : 'neutral'
                    }
                  >
                    {action.status === 'unknown' ? '待核对' : action.status}
                  </Badge>
                  <span className="font-mono text-meta text-subtle">{action.id}</span>
                </div>
                <span className="text-meta text-subtle">{formatTime(action.createdAt)}</span>
              </div>
              {action.error && (
                <div className="rounded bg-danger-soft p-2 text-caption text-danger">错误：{action.error}</div>
              )}
              {action.receipt && (
                <div className="text-meta text-subtle">
                  回执：<span className="font-mono">{action.receipt}</span>
                </div>
              )}
              <div className="flex flex-wrap gap-x-4 text-meta text-subtle">
                <span>发起者：{action.requesterId}</span>
                {action.mandateId && <span>关联委托：{action.mandateId}</span>}
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
