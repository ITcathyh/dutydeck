import type { FileMetrics, Metric } from '@dutydeck/shared';
import { formatMetricByKey, metricMeta, metricTitle, qualityLabels, type MetricKey } from '../SessionInsightShared';

function MetricCell({ metricKey, metric }: { metricKey: MetricKey; metric: Metric }) {
  const unknown = metric.value === null;
  const degraded = metric.status !== 'available';
  return <span
    title={metricTitle(metric)}
    className={`tabular-nums ${unknown ? 'text-subtle' : degraded ? 'text-warning' : 'text-primary'}`}
  >
    {formatMetricByKey(metricKey, metric)}
    {unknown && <span className="ml-1 text-meta">（{qualityLabels[metric.quality]}）</span>}
  </span>;
}

export function MetricGrid({ title, keys, metrics }: { title: string; keys: MetricKey[]; metrics: FileMetrics }) {
  return <section aria-label={title} className="space-y-1">
    <h3 className="text-body font-semibold">{title}</h3>
    <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
      {keys.map(key => <div key={key} className="flex items-baseline justify-between gap-2 border-b border-subtle pb-0.5">
        <dt className="text-caption text-secondary">{metricMeta[key].label}</dt>
        <dd className="shrink-0 text-caption"><MetricCell metricKey={key} metric={metrics[key] as Metric}/></dd>
      </div>)}
    </dl>
  </section>;
}
