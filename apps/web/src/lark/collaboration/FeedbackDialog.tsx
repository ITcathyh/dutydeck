import type { useDecisions } from './useDecisions';
import { Banner, Button, Dialog, Field, Select, Textarea } from '../../ui/primitives';

export function FeedbackDialog({ ctl }: {
  ctl: ReturnType<typeof useDecisions>;
}) {
  const { feedbackDecision, setFeedbackDecision, feedbackCorrection, setFeedbackCorrection, feedbackExpectedAction, setFeedbackExpectedAction, feedbackError, addFeedbackMutation } = ctl;
  return (
    <Dialog
      open={Boolean(feedbackDecision)}
      onClose={() => setFeedbackDecision(null)}
      label="人工纠正决策"
      size="md"
    >
      <Dialog.Header>
        <h3 className="text-body font-semibold text-primary">人工纠正决策</h3>
      </Dialog.Header>
      <Dialog.Body className="space-y-4">
        {feedbackDecision && (
          <div className="space-y-1 rounded bg-muted p-3 text-caption">
            <div>
              <span className="text-subtle">原判定：</span>
              <strong className="text-primary">{feedbackDecision.action}</strong>
            </div>
            <div className="text-secondary">
              <span className="text-subtle">原因：</span>
              {feedbackDecision.reason}
            </div>
          </div>
        )}
        <Field label="纠正说明" required>
          <Textarea
            rows={3}
            maxLength={4000}
            value={feedbackCorrection}
            onChange={e => setFeedbackCorrection(e.target.value)}
            placeholder="说明此场景下应当如何处理，作为回放与后续判定的样本。"
          />
        </Field>
        <Field label="期望动作">
          <Select
            value={feedbackExpectedAction}
            onChange={e =>
              setFeedbackExpectedAction(e.target.value as 'silent' | 'reply' | 'act' | '')
            }
          >
            <option value="">不改变动作分类</option>
            <option value="silent">应当静默</option>
            <option value="reply">应当回复</option>
            <option value="act">应当执行动作</option>
          </Select>
        </Field>
        {feedbackError && <Banner tone="danger">{feedbackError}</Banner>}
      </Dialog.Body>
      <Dialog.Footer>
        <Button variant="ghost" onClick={() => setFeedbackDecision(null)}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={!feedbackCorrection.trim()}
          loading={addFeedbackMutation.isPending}
          onClick={() =>
            feedbackDecision &&
            addFeedbackMutation.mutate({
              decisionId: feedbackDecision.id,
              correction: feedbackCorrection.trim(),
              expectedAction: feedbackExpectedAction || undefined
            })
          }
        >
          提交纠正
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
}
