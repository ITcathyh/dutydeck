import type { OverviewQuery } from './collaboration-utils';
import { TriggerFields } from './TriggerFields';
import type { useMandates } from './useMandates';
import { Banner, Button, Dialog, Field, Input } from '../../ui/primitives';

export function EditScheduleDialog({ ctl, overviewQuery }: {
  ctl: ReturnType<typeof useMandates>;
  overviewQuery: OverviewQuery;
}) {
  const { editingScheduleMandate, setEditingScheduleMandate, editSchedule, setEditSchedule, editScheduleConflict, setEditScheduleConflict, editScheduleError, setEditScheduleError, editScheduleFrozenPayloadRef, saveEditScheduleMutation, submitEditSchedule } = ctl;
  if (!editingScheduleMandate) return null;

  return (
    <Dialog
      open={Boolean(editingScheduleMandate)}
      onClose={() => {
        if (!saveEditScheduleMutation.isPending) setEditingScheduleMandate(null);
      }}
      closeOnEscape={!saveEditScheduleMutation.isPending}
      closeOnScrim={!saveEditScheduleMutation.isPending}
      label={`委托改期与调频 · ${editingScheduleMandate.goal}`}
      size="md"
    >
      <Dialog.Header>
        <div className="min-w-0 flex-1">
          <h3 className="text-body font-semibold text-primary">改期与调频</h3>
          <p className="mt-0.5 text-caption text-subtle">
            目标：{editingScheduleMandate.goal}（基于 rev {editingScheduleMandate.revision}）
          </p>
        </div>
      </Dialog.Header>
      <Dialog.Body className="space-y-4">
        {editScheduleConflict && (
          <Banner
            tone="danger"
            action={{
              label: '重新读取当前版本',
              onClick: async () => {
                const result = await overviewQuery.refetch();
                const latestMandate = result.data?.mandates.find(m => m.id === editingScheduleMandate.id);
                if (result.isError || !latestMandate) {
                  setEditScheduleError(result.error?.message ?? '当前委托不可用，草稿仍保留。');
                  return;
                }
                setEditingScheduleMandate(latestMandate);
                editScheduleFrozenPayloadRef.current = null;
                saveEditScheduleMutation.reset();
                setEditScheduleConflict(false);
                setEditScheduleError(null);
              }
            }}
          >
            委托计划已被他人更新（版本冲突）。你选择的改期/调频参数已保留，可重新读取最新版本后再次提交。
          </Banner>
        )}
        {editScheduleError && <Banner tone="danger">{editScheduleError}</Banner>}

        <fieldset disabled={Boolean(editScheduleFrozenPayloadRef.current) || saveEditScheduleMutation.isPending} className="space-y-3 rounded-lg border border-subtle bg-muted p-3">
          <TriggerFields
            draft={editSchedule}
            cronHint="例如 0 9 * * 1-5"
            onChange={patch => {
              setEditSchedule({ ...editSchedule, ...patch });
              setEditScheduleError(null);
            }}
          />
          <Field label="时区">
            <Input
              value={editSchedule.timezone}
              onChange={e => {
                setEditSchedule({ ...editSchedule, timezone: e.target.value });
                setEditScheduleError(null);
              }}
            />
          </Field>
        </fieldset>
        {saveEditScheduleMutation.isError && !editScheduleConflict && (
          <Banner tone="warning">请求结果尚未确认，重试将提交同一份改期内容。</Banner>
        )}
      </Dialog.Body>
      <Dialog.Footer>
        <Button variant="ghost" disabled={saveEditScheduleMutation.isPending} onClick={() => setEditingScheduleMandate(null)}>
          取消
        </Button>
        <Button
          variant="primary"
          loading={saveEditScheduleMutation.isPending}
          disabled={editScheduleConflict}
          onClick={submitEditSchedule}
        >
          {saveEditScheduleMutation.isError && !editScheduleConflict ? '重试计划更新' : '保存计划更新'}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
}
