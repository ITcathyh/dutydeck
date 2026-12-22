import { Check, X, Edit3 } from 'lucide-react';
import type { CollaborationFollowup } from '../../api';
import type { OverviewQuery } from './collaboration-utils';
import type { useFollowups } from './useFollowups';
import { Badge, Banner, Button, Card, Textarea } from '../../ui/primitives';

export function FollowupCard({ item, ctl, overviewQuery, formatTime }: {
  item: CollaborationFollowup;
  ctl: ReturnType<typeof useFollowups>;
  overviewQuery: OverviewQuery;
  formatTime: (value?: string) => string;
}) {
  const { updateFollowupMutation, editingProgressId, setEditingProgressId, progressDrafts, setProgressDrafts, progressConflictId, setProgressConflictId, progressError, setProgressError, startEditProgress, saveProgressMutation } = ctl;
  const isOpen = item.status === 'open';
  const pending = updateFollowupMutation.isPending;
  const isEditingProgress = editingProgressId === item.id;
  const isConflict = progressConflictId === item.id;

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-body font-semibold text-primary">{item.goal}</strong>
            <Badge
              tone={
                item.status === 'open'
                  ? 'accent'
                  : item.status === 'completed'
                  ? 'success'
                  : 'neutral'
              }
            >
              {item.status === 'open' ? '进行中' : item.status === 'completed' ? '已完成' : '已取消'}
            </Badge>
            <span className="text-meta text-subtle">rev {item.revision}</span>
          </div>
          {item.progress && !isEditingProgress && (
            <p className="mt-1 text-caption text-secondary">
              <span className="font-semibold">进展：</span>
              {item.progress}
            </p>
          )}
          {item.result && (
            <p className="mt-1 text-caption text-secondary">
              <span className="font-semibold">结果：</span>
              {item.result}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {isOpen && !isEditingProgress && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => startEditProgress(item.id, item.progress ?? '', item.revision)}
            >
              <Edit3 size={14} className="mr-1" />
              编辑进展
            </Button>
          )}
          {isOpen && (
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={() =>
                  updateFollowupMutation.mutate({
                    id: item.id,
                    expectedRevision: item.revision,
                    patch: { status: 'completed' }
                  })
                }
              >
                <Check size={14} className="mr-1 text-success" />
                完成
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() =>
                  updateFollowupMutation.mutate({
                    id: item.id,
                    expectedRevision: item.revision,
                    patch: { status: 'cancelled' }
                  })
                }
              >
                <X size={14} className="mr-1 text-danger" />
                取消
              </Button>
            </>
          )}
        </div>
      </div>

      {/* 进展编辑面板 */}
      {isEditingProgress && (
        <div className="space-y-2 rounded border border-subtle bg-muted p-3">
          <div className="flex items-center justify-between">
            <span className="text-caption font-semibold text-primary">编辑事项进展</span>
            <span className="text-meta text-subtle">基于 rev {progressDrafts[item.id]?.baseRevision}</span>
          </div>

          {isConflict && (
            <Banner
              tone="danger"
              action={{
                label: '重新读取当前版本',
                onClick: async () => {
                  const result = await overviewQuery.refetch();
                  const current = result.data?.followups.find(followup => followup.id === item.id);
                  if (result.isError || !current) {
                    setProgressError(result.error?.message ?? '当前事项不可用，草稿仍保留。');
                    return;
                  }
                  setProgressDrafts(prev => ({ ...prev, [item.id]: { ...prev[item.id], baseRevision: current.revision } }));
                  setProgressConflictId(null);
                  setProgressError(null);
                }
              }}
            >
              更新进展冲突：服务端事项已被他人更新。你的进展草稿已保留，请比较后再次保存。
            </Banner>
          )}
          {progressError && <Banner tone="danger">{progressError}</Banner>}

          <Textarea
            rows={3}
            disabled={saveProgressMutation.isPending}
            value={progressDrafts[item.id]?.value ?? ''}
            onChange={e => {
              setProgressDrafts(prev => ({ ...prev, [item.id]: { ...prev[item.id], value: e.target.value } }));
              setProgressError(null);
            }}
            placeholder="填写事项最新进展情况…"
          />

          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={saveProgressMutation.isPending}
              onClick={() => {
                setEditingProgressId(null);
                setProgressConflictId(null);
                setProgressError(null);
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={saveProgressMutation.isPending}
              disabled={isConflict}
              onClick={() =>
                saveProgressMutation.mutate({
                  id: item.id,
                  expectedRevision: progressDrafts[item.id]!.baseRevision,
                  progress: progressDrafts[item.id]!.value
                })
              }
            >
              保存进展
            </Button>
          </div>
        </div>
      )}

      {item.steps.length > 0 && (
        <div className="space-y-1.5 rounded bg-muted p-2.5">
          <div className="text-meta font-semibold text-subtle">步骤</div>
          {item.steps.map(step => (
            <label key={step.id} className="flex cursor-pointer items-center gap-2 text-caption">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 rounded border-default text-action focus:ring-action"
                checked={step.status === 'done'}
                disabled={!isOpen || pending}
                onChange={e => {
                  const steps = item.steps.map(s =>
                    s.id === step.id
                      ? { ...s, status: (e.target.checked ? 'done' : 'open') as 'done' | 'open' }
                      : s
                  );
                  updateFollowupMutation.mutate({
                    id: item.id,
                    expectedRevision: item.revision,
                    patch: { steps }
                  });
                }}
              />
              <span className={step.status === 'done' ? 'text-subtle line-through' : 'text-primary'}>
                {step.label}
              </span>
            </label>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-meta text-subtle">
        {item.ownerId && <span>负责人：{item.ownerId}</span>}
        {item.dueAt && <span>截止：{formatTime(item.dueAt)}</span>}
        <span>来源：{item.provenance}</span>
        <span>更新：{formatTime(item.updatedAt)}</span>
      </div>
    </Card>
  );
}
