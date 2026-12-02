import type { SessionInsightSourceSummary } from '@dutydeck/shared';
import { Badge } from '../../ui/primitives';
import { clientLabels, metricValueText } from '../SessionInsightShared';
import { formatRecordedTime } from '../../lib/format-time';

const scopeRoleLabels: Record<SessionInsightSourceSummary['scopeRole'], string> = {
  primary: '主来源',
  subagent: '子 Agent',
  excluded: '已排除（不可加总）'
};

export function SourcesSection({ sources }: { sources: SessionInsightSourceSummary[] }) {
  return <section aria-label="来源与加总范围" className="space-y-1">
    <h3 className="text-body font-semibold">来源与加总范围</h3>
    <ul className="space-y-2">
      {sources.map(source => <li key={source.sourceKey} className="rounded-md border border-subtle p-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-caption font-medium text-primary">{clientLabels[source.client] ?? source.client}</span>
          <Badge tone={source.scopeRole === 'primary' ? 'accent' : source.scopeRole === 'subagent' ? 'info' : 'neutral'}>{scopeRoleLabels[source.scopeRole]}</Badge>
          {source.streamIdentity.kind === 'subagent' && <Badge tone="neutral" variant="outline">子 Agent {source.streamIdentity.nativeAgentId}</Badge>}
          <Badge tone={source.status === 'ok' ? 'success' : source.status === 'partial' ? 'warning' : 'danger'} variant="outline">
            {source.status === 'ok' ? '解析正常' : source.status === 'partial' ? '部分解析' : '解析错误'}
          </Badge>
          <span className="ml-auto text-meta text-subtle">SHA {source.sha256.slice(0, 12)}</span>
        </div>
        {source.aggregation.eligibility === 'excluded' && <p className="mt-1 text-meta text-warning">
          不进入跨会话可加总总量，原因：{source.aggregation.reasonCodes.join('、') || '未说明'}；下列数值仅为该来源独立观察值。
        </p>}
        {source.relationship.kind !== 'none' && <p className="mt-1 text-meta text-secondary">
          来源关系：{source.relationship.kind === 'child' ? '子流' : source.relationship.kind === 'fork' ? 'fork 继承' : '关系未知'}
          {source.relationship.parentNativeSessionId ? ` · 父会话 ${source.relationship.parentNativeSessionId}` : ''}
        </p>}
        <p className="mt-1 text-meta text-subtle">
          时间 {formatRecordedTime(source.coverage.timeRange.start)} – {formatRecordedTime(source.coverage.timeRange.end)}
          {' · '}解析 {source.coverage.parsedLines.toLocaleString('zh-CN')} 行
          {' · '}工具 {metricValueText(source.metrics.toolCalls)} 次（失败 {metricValueText(source.metrics.toolFailures)}，结果未知 {metricValueText(source.metrics.toolUnknowns)}）
        </p>
      </li>)}
    </ul>
  </section>;
}
