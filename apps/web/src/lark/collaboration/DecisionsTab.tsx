import { HelpCircle, RotateCw } from 'lucide-react';
import type { CollaborationFeedback } from '../../api';
import type { useDecisions } from './useDecisions';
import { FeedbackDialog } from './FeedbackDialog';
import type { CollaborationDecision } from '../../api';
import { Badge, Banner, Button, Card, EmptyState } from '../../ui/primitives';

export function DecisionsTab({ ctl, decisions, feedbackList, formatTime }: {
  ctl: ReturnType<typeof useDecisions>;
  decisions: CollaborationDecision[];
  feedbackList: CollaborationFeedback[];
  formatTime: (value?: string) => string;
}) {
  const { setFeedbackDecision, setFeedbackCorrection, setFeedbackExpectedAction, setFeedbackError, replayResult, replayError, replayMutation } = ctl;
  return (
    <div className="space-y-4 pt-1">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="text-body font-semibold text-primary">决策看板</h4>
          <p className="text-caption text-subtle">
            当前群的协作判定、人工纠正和批量回放集中在这里；回放为只读判断，不会触发外部动作。
          </p>
        </div>
        {decisions.length > 0 && (
          <Button
            variant="secondary"
            size="sm"
            loading={replayMutation.isPending}
            onClick={() => replayMutation.mutate(decisions.map(d => d.id))}
          >
            <RotateCw size={14} className="mr-1.5" />
            回放全部决策
          </Button>
        )}
      </div>

      {replayError && <Banner tone="danger">{replayError}</Banner>}

      {replayResult && (
        <Card tone="muted" padding="md" className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 border-b border-subtle pb-2">
            <strong className="text-body font-semibold text-primary">回放结果</strong>
            <Badge tone="success">通过 {replayResult.passed}</Badge>
            <Badge tone={replayResult.failed > 0 ? 'danger' : 'neutral'}>失败 {replayResult.failed}</Badge>
            <Badge tone={replayResult.missing > 0 ? 'warning' : 'neutral'}>缺失 {replayResult.missing}</Badge>
            <span className="text-caption text-subtle">缺失不计为通过。</span>
          </div>
          <div className="space-y-2">
            {replayResult.results.map((r, idx) => (
              <div
                key={`${r.decisionId}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded bg-surface p-2 text-caption"
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono text-meta">{r.decisionId}</span>
                  <Badge tone={r.status === 'passed' ? 'success' : r.status === 'failed' ? 'danger' : 'warning'}>
                    {r.status === 'passed' ? '通过' : r.status === 'failed' ? '失败' : '缺失'}
                  </Badge>
                </div>
                {r.reason && <span className="text-meta text-subtle">{r.reason}</span>}
              </div>
            ))}
          </div>
        </Card>
      )}

      {decisions.length === 0 ? (
        <EmptyState
          icon={<HelpCircle size={32} className="text-subtle" />}
          title="暂无决策记录"
          description="机器人在本群产生协作判定后记录在此，可供纠正与回放。"
        />
      ) : (
        <div className="space-y-3">
          {decisions.map(decision => {
            const feedbacks = feedbackList.filter(f => f.decisionId === decision.id);
            return (
              <Card key={decision.id} className="space-y-2">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="text-body font-semibold text-primary">
                        判定：
                        {decision.action === 'silent'
                          ? '静默'
                          : decision.action === 'reply'
                          ? '回复'
                          : '执行动作'}
                      </strong>
                      <Badge tone="neutral">{decision.status}</Badge>
                      <span className="font-mono text-meta text-subtle">{decision.id}</span>
                    </div>
                    <p className="text-caption text-secondary">
                      <span className="font-semibold">原因：</span>
                      {decision.reason}
                    </p>
                    {decision.response && (
                      <p className="rounded bg-muted p-2 text-caption text-primary">
                        <span className="font-semibold">回复：</span>
                        {decision.response}
                      </p>
                    )}
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setFeedbackDecision(decision);
                      setFeedbackCorrection('');
                      setFeedbackExpectedAction('');
                      setFeedbackError(null);
                    }}
                  >
                    人工纠正
                  </Button>
                </div>
                {feedbacks.length > 0 && (
                  <div className="space-y-1 rounded bg-muted p-2.5">
                    <div className="text-meta font-semibold text-subtle">人工纠正</div>
                    {feedbacks.map(f => (
                      <div key={f.id} className="text-caption text-secondary">
                        <span className="font-semibold">{f.actorId}：</span>
                        {f.correction}
                        {f.expectedAction && (
                          <span className="ml-2 text-meta text-subtle">（期望：{f.expectedAction}）</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <div className="text-meta text-subtle">
                  {formatTime(decision.createdAt)} · 策略版本 {decision.policyVersion}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <FeedbackDialog ctl={ctl} />
    </div>
  );
}
