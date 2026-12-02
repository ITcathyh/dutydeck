import { X } from 'lucide-react';
import type { useFollowups } from './useFollowups';
import { Banner, Button, Dialog, Field, Input, Textarea } from '../../ui/primitives';
import { imeCompositionHandlers, isImeKey } from '../../lib/ime';

export function NewFollowupDialog({ ctl }: {
  ctl: ReturnType<typeof useFollowups>;
}) {
  const { createFollowupOpen, followupFrozenPayloadRef, newFollowupGoal, setNewFollowupGoal, newFollowupProgress, setNewFollowupProgress, newFollowupOwnerId, setNewFollowupOwnerId, newFollowupDueAt, setNewFollowupDueAt, newFollowupSteps, setNewFollowupSteps, newStepInput, setNewStepInput, followupError, setFollowupError, closeNewFollowupDialog, createFollowupMutation, submitCreateFollowup, isFollowupFormFrozen } = ctl;
  return (
    <Dialog
      open={createFollowupOpen}
      onClose={closeNewFollowupDialog}
      closeOnEscape={!createFollowupMutation.isPending}
      closeOnScrim={!createFollowupMutation.isPending}
      label="新建待办事项"
      size="md"
    >
      <Dialog.Header>
        <h3 className="text-body font-semibold text-primary">新建待办事项</h3>
      </Dialog.Header>
      <Dialog.Body className="space-y-4">
        {/*
          请求 pending 或失败后冻结表单：服务端按 id 幂等，相同 id 必须配相同 payload。
          此时只允许重试或取消后重开（生成新 id），不能改内容再用旧 id 提交。
        */}
        <fieldset disabled={isFollowupFormFrozen} className="space-y-4">
        <Field label="目标" required>
          <Input
            disabled={isFollowupFormFrozen}
            value={newFollowupGoal}
            onChange={e => {
              setNewFollowupGoal(e.target.value);
              setFollowupError(null);
            }}
            placeholder="例如：梳理本周接口改造方案与依赖"
          />
        </Field>
        <Field label="初始进展">
          <Textarea
            disabled={isFollowupFormFrozen}
            rows={2}
            value={newFollowupProgress}
            onChange={e => setNewFollowupProgress(e.target.value)}
            placeholder="当前背景或已有进展…"
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="负责人 ID（可选）">
            <Input
              disabled={isFollowupFormFrozen}
              value={newFollowupOwnerId}
              onChange={e => setNewFollowupOwnerId(e.target.value)}
              placeholder="成员 ID"
            />
          </Field>
          <Field label="截止时间（可选）">
            <Input
              disabled={isFollowupFormFrozen}
              type="datetime-local"
              value={newFollowupDueAt}
              onChange={e => setNewFollowupDueAt(e.target.value)}
            />
          </Field>
        </div>
        <div className="space-y-2">
          <div className="text-caption font-semibold text-primary">拆解步骤</div>
          {newFollowupSteps.length > 0 && (
            <ul className="space-y-1">
              {newFollowupSteps.map((step, idx) => (
                <li
                  key={idx}
                  className="flex items-center justify-between rounded bg-muted px-2.5 py-1 text-caption"
                >
                  <span>{step}</span>
                  <button
                    type="button"
                    disabled={isFollowupFormFrozen}
                    aria-label={`移除步骤 ${step}`}
                    onClick={() => setNewFollowupSteps(newFollowupSteps.filter((_, i) => i !== idx))}
                  >
                    <X size={12} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex gap-2">
            <Input
              disabled={isFollowupFormFrozen}
              value={newStepInput}
              onChange={e => setNewStepInput(e.target.value)}
              placeholder="输入步骤后回车或点添加"
              {...imeCompositionHandlers}
              onKeyDown={e => {
                if (e.key === 'Enter' && !isImeKey(e) && newStepInput.trim() && !isFollowupFormFrozen) {
                  e.preventDefault();
                  setNewFollowupSteps([...newFollowupSteps, newStepInput.trim()]);
                  setNewStepInput('');
                }
              }}
            />
            <Button
              variant="secondary"
              disabled={isFollowupFormFrozen || !newStepInput.trim()}
              onClick={() => {
                setNewFollowupSteps([...newFollowupSteps, newStepInput.trim()]);
                setNewStepInput('');
              }}
            >
              添加
            </Button>
          </div>
        </div>
        </fieldset>
        {createFollowupMutation.isError && Boolean(followupFrozenPayloadRef.current) && (
          <Banner tone="warning">
            创建请求失败，已冻结当前内容与 ID。请直接「重试创建事项」（相同内容不会重复创建）；如需修改内容，请取消后重新新建。
          </Banner>
        )}
        {followupError && createFollowupOpen && <Banner tone="danger">{followupError}</Banner>}
      </Dialog.Body>
      <Dialog.Footer>
        <Button variant="ghost" disabled={createFollowupMutation.isPending} onClick={closeNewFollowupDialog}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={!newFollowupGoal.trim() && !followupFrozenPayloadRef.current}
          loading={createFollowupMutation.isPending}
          onClick={submitCreateFollowup}
        >
          {followupFrozenPayloadRef.current ? '重试创建事项' : '创建事项'}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
}
