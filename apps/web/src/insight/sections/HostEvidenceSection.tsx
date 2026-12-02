import type { HostEvidenceSnapshot } from '@dutydeck/shared';
import { formatRecordedTime } from '../../lib/format-time';

export function HostEvidenceSection({ evidence }: { evidence: HostEvidenceSnapshot | null }) {
  if (!evidence) {
    return <section aria-label="宿主验证与关联任务" className="space-y-2">
      <h3 className="text-body font-semibold">宿主验证与关联任务</h3>
      <div className="rounded-md border border-subtle p-2">
        <p className="text-caption text-subtle">快照中没有关联的宿主执行、验证或费用证据。</p>
      </div>
    </section>;
  }
  return <section aria-label="宿主验证与关联任务" className="space-y-2">
    <h3 className="text-body font-semibold">宿主验证与关联任务</h3>
    <div className="rounded-md border border-subtle p-2">
      <p className="text-caption font-medium text-primary">任务目标（来自执行账本，非日志推断）</p>
      {evidence.taskGoals.length
        ? <ul className="mt-1">{evidence.taskGoals.map(goal => <li key={`${goal.taskId}-${goal.attemptId ?? ''}`} className="text-caption text-secondary">
          {goal.goal} <span className="text-subtle">（任务 {goal.taskId} · {goal.status}）</span>
        </li>)}</ul>
        : <p className="mt-1 text-meta text-subtle">快照中没有任务目标证据。</p>}
      {evidence.omittedGoalsCount > 0 && <p className="mt-1 text-meta text-subtle">另有 {evidence.omittedGoalsCount} 条目标因限量省略。</p>}
    </div>
    {evidence.steeringRelations.length > 0 && <div className="rounded-md border border-subtle p-2">
      <p className="text-caption font-medium text-primary">Steering 投递关系</p>
      <ul className="mt-1">{evidence.steeringRelations.map(relation => <li key={`${relation.steeringTaskId}-${relation.targetTaskId}`} className="text-caption text-secondary">
        {relation.steeringTaskId} → {relation.targetTaskId}{relation.completed ? '，已投递完成（不计独立模型轮次）' : '，未完成'}
      </li>)}</ul>
    </div>}
    <div className="rounded-md border border-subtle p-2">
      <p className="text-caption font-medium text-primary">验证快照</p>
      {evidence.verificationSnapshot.length
        ? <ul className="mt-1">{evidence.verificationSnapshot.map(item => <li key={`${item.taskId}-${item.attemptId ?? ''}`} className="text-caption text-secondary">
          <span className={item.passed ? 'text-success' : 'text-danger'}>{item.passed ? '通过' : '未通过'}</span>
          {item.stale && <span className="text-warning">（记录已过期 stale，不以最新状态改写）</span>}
          {item.summary ? `：${item.summary}` : ''}
        </li>)}</ul>
        : <p className="mt-1 text-meta text-subtle">宿主记录中没有验证结果；日志中的 test 关键词不算验证通过。</p>}
    </div>
    {evidence.modelConfigs.length > 0 && <div className="rounded-md border border-subtle p-2">
      <p className="text-caption font-medium text-primary">任务冻结的模型配置（只作配置证据，不覆盖原生观测）</p>
      <ul className="mt-1">{evidence.modelConfigs.map((config, index) => <li key={`${config.taskId}-${index}`} className="text-caption text-secondary">
        {config.configuredModel}{config.provider ? `（${config.provider}）` : ''}
      </li>)}</ul>
    </div>}
    {evidence.usageLedgerProjection && <div className="rounded-md border border-subtle p-2">
      <p className="text-caption font-medium text-primary">费用账本只读投影</p>
      <p className="mt-1 text-caption text-secondary">
        记账时间 {formatRecordedTime(evidence.usageLedgerProjection.recordedAtRange.start)} – {formatRecordedTime(evidence.usageLedgerProjection.recordedAtRange.end)}
        {evidence.usageLedgerProjection.totalCostEstimate != null && ` · 估算合计 ${evidence.usageLedgerProjection.currency ?? ''}${evidence.usageLedgerProjection.totalCostEstimate.toFixed(4)}`}
        {evidence.usageLedgerProjection.hasUnpricedUsage && ' · 存在有 token 但费用未知的记录'}
      </p>
      <p className="mt-1 text-meta text-subtle">源日志时间与记账时间可能跨天，不据此做对账结论；分析不产生第二笔费用。</p>
    </div>}
  </section>;
}
