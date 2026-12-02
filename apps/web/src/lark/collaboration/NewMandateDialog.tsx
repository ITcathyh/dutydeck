import type { CollaborationFollowup } from '../../api';
import { TriggerFields } from './TriggerFields';
import type { useMandates } from './useMandates';
import { Banner, Button, Dialog, Field, Input, Select, Textarea } from '../../ui/primitives';

export function NewMandateDialog({ ctl, followups }: {
  ctl: ReturnType<typeof useMandates>;
  followups: CollaborationFollowup[];
}) {
  const { createMandateOpen, mandateFrozenPayloadRef, newMandateGoal, setNewMandateGoal, newMandateMode, setNewMandateMode, newMandatePrompt, setNewMandatePrompt, newMandateFollowupId, setNewMandateFollowupId, newSchedule, setNewSchedule, newMandateCondition, setNewMandateCondition, newMandateCatchup, setNewMandateCatchup, mandateError, setMandateError, closeNewMandateDialog, createMandateMutation, submitCreateMandate, isMandateFormFrozen } = ctl;
  return (
    <Dialog
      open={createMandateOpen}
      onClose={closeNewMandateDialog}
      closeOnEscape={!createMandateMutation.isPending}
      closeOnScrim={!createMandateMutation.isPending}
      label="新建委托任务"
      size="md"
    >
      <Dialog.Header>
        <h3 className="text-body font-semibold text-primary">新建委托任务</h3>
      </Dialog.Header>
      <Dialog.Body className="space-y-4">
        {/* 请求 pending 或提交失败后冻结表单：服务端按 id 幂等，相同 id 必须配相同 payload。 */}
        <fieldset disabled={isMandateFormFrozen} className="space-y-4">
        <Field label="委托目标" required>
          <Input
            disabled={isMandateFormFrozen}
            value={newMandateGoal}
            onChange={e => {
              setNewMandateGoal(e.target.value);
              setMandateError(null);
            }}
            placeholder="例如：每个工作日巡检群内提单状态并提醒"
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="模式" required>
            <Select
              disabled={isMandateFormFrozen}
              value={newMandateMode}
              onChange={e => setNewMandateMode(e.target.value as 'notify' | 'agent')}
            >
              <option value="agent">Agent 分析</option>
              <option value="notify">固定提醒</option>
            </Select>
          </Field>
          <Field label="关联待办事项（可选）">
            <Select
              disabled={isMandateFormFrozen}
              value={newMandateFollowupId}
              onChange={e => setNewMandateFollowupId(e.target.value)}
            >
              <option value="">不关联</option>
              {followups.map(f => (
                <option key={f.id} value={f.id}>
                  {f.goal}（{f.status}）
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label="执行提示词" required>
          <Textarea
            disabled={isMandateFormFrozen}
            rows={3}
            maxLength={8000}
            value={newMandatePrompt}
            onChange={e => {
              setNewMandatePrompt(e.target.value);
              setMandateError(null);
            }}
            placeholder="每次触发时发给 Agent 的任务提示词…"
          />
        </Field>

        <div className="space-y-3 rounded-lg border border-subtle bg-muted p-3">
          <div className="text-caption font-semibold text-primary">调度</div>
          <TriggerFields
            draft={newSchedule}
            disabled={isMandateFormFrozen}
            cronHint="例如 0 9 * * 1-5 表示工作日每天 9 点。"
            onChange={patch => {
              setNewSchedule({ ...newSchedule, ...patch });
              setMandateError(null);
            }}
          />
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="时区">
              <Input
                disabled={isMandateFormFrozen}
                value={newSchedule.timezone}
                onChange={e => {
                  setNewSchedule({ ...newSchedule, timezone: e.target.value });
                  setMandateError(null);
                }}
              />
            </Field>
            <Field label="触发条件">
              <Select
                disabled={isMandateFormFrozen}
                value={newMandateCondition}
                onChange={e =>
                  setNewMandateCondition(e.target.value as 'always' | 'followup_open' | 'no_progress')
                }
              >
                <option value="always">总是执行</option>
                <option value="followup_open">关联事项进行中</option>
                <option value="no_progress">长时间无进展</option>
              </Select>
            </Field>
            <Field label="错过后的堆积处理">
              <Select
                disabled={isMandateFormFrozen}
                value={newMandateCatchup}
                onChange={e => setNewMandateCatchup(e.target.value as 'skip' | 'coalesce')}
              >
                <option value="skip">跳过</option>
                <option value="coalesce">合并执行一次</option>
              </Select>
            </Field>
          </div>
        </div>
        </fieldset>
        {createMandateMutation.isError && Boolean(mandateFrozenPayloadRef.current) && (
          <Banner tone="warning">
            创建请求失败，已冻结当前计划与 ID。请直接「重试创建委托」（相同内容不会重复创建）；如需修改内容，请取消后重新新建。
          </Banner>
        )}
        {mandateError && createMandateOpen && <Banner tone="danger">{mandateError}</Banner>}
      </Dialog.Body>
      <Dialog.Footer>
        <Button variant="ghost" disabled={createMandateMutation.isPending} onClick={closeNewMandateDialog}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={(!newMandateGoal.trim() || !newMandatePrompt.trim()) && !mandateFrozenPayloadRef.current}
          loading={createMandateMutation.isPending}
          onClick={submitCreateMandate}
        >
          {mandateFrozenPayloadRef.current ? '重试创建委托' : '创建委托'}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
}
