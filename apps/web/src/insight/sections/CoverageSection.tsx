import type { SessionInsightSourceSummary } from '@dutydeck/shared';
import { clientLabels } from '../SessionInsightShared';
import { formatRecordedTime } from '../../lib/format-time';

export function CoverageSection({ sources }: { sources: SessionInsightSourceSummary[] }) {
  return <section aria-label="数据覆盖与质量" className="space-y-2">
    <h3 className="text-body font-semibold">数据覆盖与质量</h3>
    {sources.map(source => {
      const { coverage } = source;
      const roleName = source.scopeRole === 'primary'
        ? '主来源'
        : source.scopeRole === 'subagent'
          ? `子 Agent${source.streamIdentity.kind === 'subagent' ? ` (${source.streamIdentity.nativeAgentId})` : ''}`
          : '已排除来源';
      const clientName = clientLabels[source.client] ?? source.client;
      const title = `${roleName}（${clientName}）`;
      const rows: Array<[string, string]> = [
        ['原始行数', coverage.rawLines.toLocaleString('zh-CN')],
        ['成功解析行数', coverage.parsedLines.toLocaleString('zh-CN')],
        ['忽略行数', coverage.ignoredLines.toLocaleString('zh-CN')],
        ['错误行数', coverage.errorLines.toLocaleString('zh-CN')],
        ['缺失时间戳行数', coverage.missingTimestampCount.toLocaleString('zh-CN')],
        ['乱序时间戳行数', coverage.disorderedTimestampCount.toLocaleString('zh-CN')],
        ['保留 Trace / 省略', `${coverage.retainedTraceCount.toLocaleString('zh-CN')} / ${coverage.omittedTraceCount.toLocaleString('zh-CN')}`],
        ['Token 样本可用 / 缺失', `${coverage.tokenSamplesAvailable.toLocaleString('zh-CN')} / ${coverage.tokenSamplesMissing.toLocaleString('zh-CN')}`],
        ['源时间范围', `${formatRecordedTime(coverage.timeRange.start)} – ${formatRecordedTime(coverage.timeRange.end)}`],
        ['子 Agent 发现范围', { none: '无子 Agent', complete: '完整', partial: '部分', unknown: '未知' }[coverage.subagentDiscovery]],
        ['继承历史识别', { none: '无', detected: '检测到继承片段', unsupported: '客户端不支持', unknown: '未知' }[coverage.inheritedHistory]]
      ];
      const omittedCategories = Object.entries(coverage.omittedTraceByCategory);
      return <div key={source.sourceKey} className="space-y-1 rounded-md border border-subtle p-2">
        <div className="flex items-center justify-between">
          <span className="text-caption font-medium text-primary">{title}</span>
          <span className="text-meta text-subtle">{source.sourceKey}</span>
        </div>
        <div className="overflow-hidden rounded-sm border border-subtle">
          <table className="w-full text-caption">
            <tbody className="divide-y divide-subtle">
              {rows.map(([label, value]) => <tr key={label}>
                <td className="px-2 py-0.5 text-secondary">{label}</td>
                <td className="px-2 py-0.5 text-right tabular-nums text-primary">{value}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
        {omittedCategories.length > 0 && <p className="text-meta text-subtle">
          省略事件分类：{omittedCategories.map(([category, count]) => `${category} ${count}`).join('；')}；不是每条事件都能下钻。
        </p>}
      </div>;
    })}
  </section>;
}
