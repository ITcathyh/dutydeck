import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import type { RefreshState, SessionInsightManifest, SessionInsightSummary } from '@dutydeck/shared';
import { downloadAttachment } from './download-attachment';
import { MetricGrid } from './sections/MetricGrid';
import { CoverageSection } from './sections/CoverageSection';
import { SourcesSection } from './sections/SourcesSection';
import { HostEvidenceSection } from './sections/HostEvidenceSection';
import { insightQueryKeys, insightDetailsQuery, instanceSessionsQuery, isRefreshInFlight } from '../queries';
import { insightApi, ApiError } from '../api';
import { currentInstance } from '../lib/instance';
import { Badge, Banner, Button, Dialog, EmptyState, Spinner } from '../ui/primitives';
import { SessionInsightPulseChart } from './SessionInsightPulseChart';
import { SessionInsightEvents } from './SessionInsightEvents';
import { SessionInsightCompare } from './SessionInsightCompare';
import { availabilityLabels, freshnessLabels, refreshStateLabels, type MetricKey } from './SessionInsightShared';
import { formatRecordedTime } from '../lib/format-time';
import { errorMessage } from '../lib/errors';
import { QueryErrorBanner } from '../ui/QueryErrorBanner';

const tokenMetricKeys: MetricKey[] = ['inputUncached', 'cacheRead', 'cacheWrite', 'output', 'reasoningOutput', 'totalTracked', 'rawInput', 'rawOutput', 'rawTotal', 'peakContext', 'contextWindow'];
const durationMetricKeys: MetricKey[] = ['elapsedDurationMs', 'activeDurationMs', 'idleDurationMs', 'pairedToolDurationMs'];
const turnMetricKeys: MetricKey[] = ['userTurns', 'assistantTurns', 'toolCalls', 'toolFailures', 'toolSuccesses', 'toolUnknowns', 'toolFailureRate', 'compactionCount', 'subagentCount'];

type SessionInsightPanelProps = {
  sessionId: string;
  /** 深链 ?compare=<sessionId> 恢复的对比会话；在当前实例内选取。 */
  compareSessionId?: string | null;
  onCompareSessionChange(sessionId: string | null): void;
  onClose(): void;
};

export function SessionInsightPanel({ sessionId, compareSessionId, onCompareSessionChange, onClose }: SessionInsightPanelProps) {
  const qc = useQueryClient();
  const instance = currentInstance();
  const [locateEventId, setLocateEventId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // GET 详情：不触发分析；只在面板可见且作业 queued/running 时轮询，完成即停。
  const details = useQuery(insightDetailsQuery(instance, sessionId));

  // 作业从进行中转为终态：失效跨会话汇总（覆盖分母可能变化）。
  // 详情不在这里再失效：轮询的最后一次响应已是终态，刷新/取消 mutation 的 onSuccess
  // 也已失效详情；重复失效只会在取消后多发一次请求。
  const wasInFlight = useRef(false);
  const refreshState: RefreshState | undefined = details.data?.status.refreshState;
  useEffect(() => {
    const inFlight = refreshState ? isRefreshInFlight(refreshState) : false;
    if (wasInFlight.current && !inFlight) {
      void qc.invalidateQueries({ queryKey: insightQueryKeys.summaries(instance) });
    }
    wasInFlight.current = inFlight;
  }, [refreshState, instance, qc]);

  const refresh = useMutation({
    mutationFn: () => insightApi.refresh(sessionId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: insightQueryKeys.details(instance, sessionId, null) }),
    onError: () => { /* 错误在按钮下方统一展示 */ }
  });

  const cancel = useMutation({
    mutationFn: (requestId: string) => insightApi.cancel(sessionId, requestId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: insightQueryKeys.details(instance, sessionId, null) })
  });

  const exportReport = async (
    format: 'markdown' | 'html',
    compareRefs?: {
      left: { sessionId: string; snapshotId: string };
      right: { sessionId: string; snapshotId: string };
    }
  ) => {
    const currentSnapshotId = details.data?.summary?.snapshotId;
    if (!compareRefs && !currentSnapshotId) return;
    setExporting(true);
    setExportError(null);
    try {
      const result = await insightApi.exportReport(compareRefs
        ? { kind: 'comparison', left: compareRefs.left, right: compareRefs.right, format }
        : { kind: 'session', sessionId, snapshotId: currentSnapshotId!, format });
      downloadAttachment(result.blob, result.filename);
    } catch (error) {
      setExportError(errorMessage(error, '导出失败'));
    } finally {
      setExporting(false);
    }
  };

  const status = details.data?.status;
  const summary: SessionInsightSummary | null = details.data?.summary ?? null;
  const manifest: SessionInsightManifest | null = details.data?.manifest ?? null;
  const hostEvidence = details.data?.hostEvidence ?? null;
  const inFlight = refreshState ? isRefreshInFlight(refreshState) : false;
  const failedWithOldSnapshot = refreshState === 'failed' && Boolean(summary);

  // 右侧对比会话：深链只给 sessionId，固定版本取该会话当前快照。
  const rightDetails = useQuery({ ...insightDetailsQuery(instance, compareSessionId ?? ''), enabled: Boolean(compareSessionId) });
  const sessionsForCompare = useQuery(instanceSessionsQuery(instance ?? null));

  const currentContextKey = compareSessionId ? `${instance ?? ''}:${sessionId}:${compareSessionId}` : null;
  const currentLeftSnapshotId = status?.currentSnapshotId;
  const currentRightSnapshotId = rightDetails.data?.status.currentSnapshotId;

  // 选定对比时冻结左右两侧 {sessionId, snapshotId}，刷新不漂移；切换上下文或选择重置为新选择的首次可用快照
  const [frozenCompare, setFrozenCompare] = useState<{
    contextKey: string;
    left: { sessionId: string; snapshotId: string };
    right: { sessionId: string; snapshotId: string };
  } | null>(null);

  let activeCompareRefs = (currentContextKey && frozenCompare?.contextKey === currentContextKey)
    ? frozenCompare
    : null;

  if (currentContextKey) {
    if (!activeCompareRefs && currentLeftSnapshotId && currentRightSnapshotId) {
      activeCompareRefs = {
        contextKey: currentContextKey,
        left: { sessionId, snapshotId: currentLeftSnapshotId },
        right: { sessionId: compareSessionId!, snapshotId: currentRightSnapshotId }
      };
      setFrozenCompare(activeCompareRefs);
    } else if (frozenCompare && frozenCompare.contextKey !== currentContextKey) {
      setFrozenCompare(null);
    }
  } else if (frozenCompare) {
    setFrozenCompare(null);
  }

  const evidenceButtons = useMemo(() => {
    if (!summary) return [] as Array<{ id: string; label: string }>;
    return [
      ...summary.keyEvidenceEventIds.failures.slice(0, 20).map(id => ({ id, label: '失败调用' })),
      ...summary.keyEvidenceEventIds.slowCalls.slice(0, 10).map(id => ({ id, label: '最慢调用' })),
      ...summary.keyEvidenceEventIds.highTokenDeltas.slice(0, 10).map(id => ({ id, label: '高 Token' }))
    ];
  }, [summary]);

  const body = (() => {
    if (details.isPending) return <Spinner label="正在读取会话分析…"/>;
    if (details.isError) return <QueryErrorBanner query={details}>
      分析状态读取失败：{details.error.message}
    </QueryErrorBanner>;

    return <div className="space-y-4">
      {/* 状态 / 刷新操作条 */}
      <section aria-label="分析状态" className="flex flex-wrap items-center gap-2">
        <Badge tone={inFlight ? 'queued' : refreshState === 'succeeded' ? 'success' : refreshState === 'failed' ? 'danger' : refreshState === 'cancelled' || refreshState === 'interrupted' ? 'warning' : 'neutral'}>
          {refreshState ? refreshStateLabels[refreshState] : '状态未知'}
        </Badge>
        {status && <>
          <Badge tone={status.availability === 'complete' ? 'success' : status.availability === 'partial' ? 'warning' : 'neutral'} variant="outline">
            {availabilityLabels[status.availability]}
          </Badge>
          <Badge tone={status.freshness === 'current' ? 'success' : status.freshness === 'stale' ? 'warning' : 'neutral'} variant="outline">
            {freshnessLabels[status.freshness]}
          </Badge>
          {status.lastCheckedAt && <span className="text-meta text-subtle">最后检查 {formatRecordedTime(status.lastCheckedAt)}</span>}
        </>}
        <span className="ml-auto flex gap-2">
          {inFlight && status?.requestId && <Button size="sm" variant="danger" loading={cancel.isPending} onClick={() => cancel.mutate(status.requestId!)}>取消刷新</Button>}
          {/* 无快照时操作入口在下方 EmptyState 主 CTA，这里不重复放同名按钮。 */}
          {summary && <Button size="sm" variant="secondary" loading={refresh.isPending || inFlight} onClick={() => refresh.mutate()}>
            重新分析
          </Button>}
        </span>
      </section>

      {refresh.isError && <Banner tone="danger">
        {(refresh.error as ApiError)?.status === 429 || (refresh.error as ApiError)?.code === 'INSIGHT_QUEUE_FULL'
          ? '分析队列已满，此会话未被接纳，请稍候重试。'
          : `刷新请求失败：${refresh.error.message}`}
      </Banner>}
      {cancel.isError && <Banner tone="danger">取消失败：{cancel.error.message}</Banner>}
      {exportError && <Banner tone="danger" onDismiss={() => setExportError(null)}>导出失败：{exportError}</Banner>}

      {/* 原生日志不可用或历史无绑定证据时的说明 */}
      {details.data?.hostExecutionFallback?.unsupportedReason && <Banner tone="info" title="原生日志不可用">
        {details.data.hostExecutionFallback.unsupportedReason}
      </Banner>}

      {/* 未分析：GET 绝不自动触发，只给明确动作。 */}
      {!summary && refreshState !== 'failed' && <EmptyState
        tone="guide"
        title="此会话还没有分析快照"
        description="分析只读取已绑定的原生日志固定快照，不会影响正在运行的任务，也不修改费用或任务状态。"
        primaryAction={{ label: refresh.isPending ? '正在提交…' : '分析此会话', onClick: () => refresh.mutate(), disabled: refresh.isPending }}
      />}

      {/* 失败但有旧快照：保留旧数据并标示，失败不阻塞读取。 */}
      {failedWithOldSnapshot && <Banner tone="warning" title="最近一次分析失败，以下为旧快照">
        失败原因{status?.errorCode ? `（${status.errorCode}）` : ''}见上方状态；旧快照 {summary!.snapshotId} 仍然可读，刷新成功前不会被替换。
      </Banner>}
      {refreshState === 'failed' && !summary && <Banner tone="danger" title="分析失败且没有可读旧快照" action={{
        label: '重新分析',
        busy: refresh.isPending || inFlight,
        onClick: () => refresh.mutate()
      }}>
        错误码：{status?.errorCode ?? '未知'}。可重新分析重试；取消、失败和中断都不会删除已有快照。
      </Banner>}

      {/* 无原生快照时，若有宿主任务记录/验证/费用证据，同样完整呈现，不隐藏执行事实。 */}
      {!summary && hostEvidence && <HostEvidenceSection evidence={hostEvidence}/>}

      {summary && <>
        <section aria-label="快照概要" className="rounded-md border border-subtle bg-muted p-2 text-caption">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-semibold text-primary">快照 {summary.snapshotId}</span>
            <span className="text-meta text-subtle">固定于 {formatRecordedTime(summary.createdAt)}</span>
          </div>
          <p className="mt-1 text-secondary">
            实际模型集合：{summary.models.length
              ? <span className="font-medium">{summary.models.join('、')}{summary.isMultiModel && <Badge tone="info">多模型</Badge>}</span>
              : <span className="text-subtle">未知（模型缺失不影响其他指标展示）</span>}
          </p>
          <details className="mt-1 text-meta text-subtle">
            <summary className="cursor-pointer hover:text-secondary">版本与范围证据</summary>
            <div className="mt-1 space-y-0.5 border-l border-subtle pl-2">
              <p>范围口径：{summary.scopeVersion} · 主来源：{summary.primarySourceKey}</p>
              {manifest && <p>
                引擎 {manifest.versions.engineVersion} · parser {manifest.versions.parserVersion} · 指标口径 {manifest.versions.metricVersion} · 脱敏 {manifest.versions.redactionVersion}
              </p>}
            </div>
          </details>
        </section>

        <MetricGrid title="Token 分布" keys={tokenMetricKeys} metrics={summary.aggregateMetrics}/>
        <MetricGrid title="时间口径" keys={durationMetricKeys} metrics={summary.aggregateMetrics}/>
        <MetricGrid title="轮次、工具与上下文" keys={turnMetricKeys} metrics={summary.aggregateMetrics}/>

        <section aria-label="Token 脉冲" className="space-y-1">
          <h3 className="text-body font-semibold">Token 脉冲</h3>
          <SessionInsightPulseChart buckets={summary.pulseBuckets}/>
        </section>

        {/* 关键证据 → 定位到具体 Trace 事件（设计完成判据：从摘要定位到一条调用）。 */}
        {evidenceButtons.length > 0 && <section aria-label="关键证据定位" className="space-y-1">
          <h3 className="text-body font-semibold">关键证据定位</h3>
          <div className="flex flex-wrap gap-1.5">
            {evidenceButtons.map(item => <Button key={item.id} size="sm" variant="secondary" onClick={() => setLocateEventId(item.id)}>
              {item.label} <code className="ml-1 text-meta">{item.id.slice(0, 18)}…</code>
            </Button>)}
          </div>
        </section>}

        <CoverageSection sources={summary.sources}/>
        <SourcesSection sources={summary.sources}/>
        <HostEvidenceSection evidence={hostEvidence}/>

        <section aria-label="源时间线与事件" className="space-y-1">
          <h3 className="text-body font-semibold">源时间线与事件</h3>
          <SessionInsightEvents sessionId={sessionId} snapshotId={summary.snapshotId} locateEventId={locateEventId} onLocated={() => { /* 高亮与翻页由事件组件管理 */ }}/>
        </section>

        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" loading={exporting} onClick={() => void exportReport('markdown')}>导出 Markdown</Button>
          <Button size="sm" variant="secondary" loading={exporting} onClick={() => void exportReport('html')}>导出 HTML</Button>
        </div>
      </>}

      {/* 对比：在当前实例选第二个会话；两个实例之间不做对比。 */}
      <section aria-label="两会话对比" className="space-y-2 border-t border-subtle pt-3">
        <h3 className="text-body font-semibold">与另一会话对比</h3>
        <label className="flex items-center gap-2 text-caption text-secondary">
          选择当前实例内的会话
          <select
            className="rounded-sm border border-default bg-surface px-2 py-1"
            value={compareSessionId ?? ''}
            onChange={event => onCompareSessionChange(event.target.value || null)}
          >
            <option value="">不对比</option>
            {(sessionsForCompare.data ?? []).filter(item => item.id !== sessionId).map(item =>
              <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
          </select>
        </label>
        {compareSessionId && (rightDetails.isPending
          ? <Spinner label="正在读取对比会话快照…"/>
          : rightDetails.isError
            ? <Banner tone="danger">对比会话读取失败：{rightDetails.error.message}</Banner>
            : !activeCompareRefs && !currentRightSnapshotId
              ? <Banner tone="warning">对比会话 {compareSessionId} 还没有分析快照；两侧都需要固定快照才能对比，且对比不会隐式触发分析。</Banner>
              : !activeCompareRefs && !currentLeftSnapshotId
                ? <Banner tone="warning">当前会话还没有固定快照，无法作为对比左侧。</Banner>
                : activeCompareRefs
                  ? <SessionInsightCompare
                    left={activeCompareRefs.left}
                    right={activeCompareRefs.right}
                    onClose={() => onCompareSessionChange(null)}
                    exporting={exporting}
                    onExport={format => void exportReport(format, activeCompareRefs!)}
                  />
                  : null)}
      </section>
    </div>;
  })();

  return <Dialog open onClose={onClose} label="会话分析" size="xl" closeOnEscape={!inFlight}>
    <Dialog.Header>
      <h2 className="text-title font-semibold">会话分析</h2>
      <span className="truncate text-meta text-subtle">会话 {sessionId}</span>
      <span className="ml-auto"><Button variant="ghost" size="sm" aria-label="关闭会话分析" onClick={onClose} icon={<X size={16}/>}>关闭</Button></span>
    </Dialog.Header>
    <Dialog.Body>{body}</Dialog.Body>
  </Dialog>;
}
