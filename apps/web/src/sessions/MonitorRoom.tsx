import { useEffect, useMemo, useState } from 'react';
import { Eye, EyeOff, Radio } from 'lucide-react';
import type { RunSummary, Session } from '../api';
import { useSessionStream, type SessionSyncState } from '../stream/useSessionStream';
import { Badge, Button, Card, StatusBadge } from '../ui/primitives';
import { formatRelativeTime, sessionWorkspaceName } from './workspace-model';
import { fallbackRunTitle, sessionDisplayName } from './run-summary';

const MAX_WATCHED_SESSIONS = 4;

type MonitorRoomProps = {
  sessions: Session[];
  summaries: Record<string, RunSummary>;
  watchIds?: string[];
  onWatchIdsChange?(ids: string[]): void;
  onSelect?(id: string): void;
};

const streamLabel = (stream: SessionSyncState): string => {
  if (stream.transport === 'open' && stream.content === 'ready') return '已连接';
  if (stream.content === 'failed') return stream.retrying ? '重连中' : '连接失败';
  return stream.transport === 'reconnecting' ? '重连中' : '连接中';
};

function MonitorItem({ session, summary, stream, onSelect, onRemove }: {
  session: Session;
  summary?: RunSummary;
  stream: SessionSyncState;
  onSelect?(): void;
  onRemove(): void;
}) {
  const title = sessionDisplayName(session, summary?.prompt, fallbackRunTitle(session.source));
  const activity = summary?.questionExcerpt ?? summary?.answerExcerpt ?? '等待最新活动';
  return <li className="rounded-md border border-default bg-surface p-3">
    <div className="flex items-start gap-3">
      <span className="mt-1 shrink-0 text-info" aria-hidden="true"><Radio size={14}/></span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {onSelect ? <button type="button" className="min-w-0 truncate text-left text-body font-medium text-primary hover:text-action" onClick={onSelect}>{title}</button> : <strong className="min-w-0 truncate text-body font-medium text-primary">{title}</strong>}
          <StatusBadge session={session} summary={summary}/>
        </div>
        <p className="mt-1 line-clamp-2 text-caption text-secondary">{activity}</p>
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-meta text-subtle"><span>{sessionWorkspaceName(session)}</span><span aria-hidden="true">·</span><span>最近更新于 {formatRelativeTime(session.updatedAt || session.createdAt)}</span><span aria-hidden="true">·</span><Badge tone={stream.content === 'failed' ? 'danger' : stream.transport === 'open' ? 'success' : 'info'}>{streamLabel(stream)}</Badge></p>
      </div>
      <button type="button" aria-label={`取消关注 ${title}`} title="取消关注" onClick={onRemove} className="grid min-h-10 min-w-10 shrink-0 place-items-center rounded-md text-subtle hover:bg-hover hover:text-primary"><EyeOff aria-hidden="true" size={16}/></button>
    </div>
  </li>;
}

export function MonitorRoom({ sessions, summaries, watchIds: controlledWatchIds, onWatchIdsChange, onSelect }: MonitorRoomProps) {
  const [localWatchIds, setLocalWatchIds] = useState<string[]>([]);
  const watchIds = controlledWatchIds ?? localWatchIds;
  const watched = useMemo(() => watchIds.map(id => sessions.find(session => session.id === id)).filter((session): session is Session => Boolean(session)).slice(0, MAX_WATCHED_SESSIONS), [sessions, watchIds]);
  const streams = [
    useSessionStream(watched[0]?.id, watched[0]?.runId, Boolean(watched[0])),
    useSessionStream(watched[1]?.id, watched[1]?.runId, Boolean(watched[1])),
    useSessionStream(watched[2]?.id, watched[2]?.runId, Boolean(watched[2])),
    useSessionStream(watched[3]?.id, watched[3]?.runId, Boolean(watched[3]))
  ];

  useEffect(() => {
    const current = watchIds.filter(id => sessions.some(session => session.id === id)).slice(0, MAX_WATCHED_SESSIONS);
    if (current.length !== watchIds.length || current.some((id, index) => id !== watchIds[index])) {
      if (onWatchIdsChange) onWatchIdsChange(current);
      else setLocalWatchIds(current);
    }
  }, [onWatchIdsChange, sessions, watchIds]);

  const updateWatchIds = (next: string[]) => {
    const limited = next.slice(0, MAX_WATCHED_SESSIONS);
    if (onWatchIdsChange) onWatchIdsChange(limited);
    else setLocalWatchIds(limited);
  };
  const remove = (id: string) => updateWatchIds(watchIds.filter(item => item !== id));

  return <section aria-label="观察室" className="mt-8">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div><h2 className="flex items-center gap-2 text-title font-semibold text-primary"><Eye aria-hidden="true" size={17}/>观察室</h2><p className="mt-1 text-caption text-secondary">关注最多 4 个任务，查看状态和最近活动。这里不会改变任务状态。</p></div>
      <span className="text-caption tabular-nums text-subtle">{watched.length}/{MAX_WATCHED_SESSIONS}</span>
    </div>
    {watched.length ? <Card padding="sm"><ul className="space-y-2">{watched.map((session, index) => <MonitorItem key={session.id} session={session} summary={summaries[session.id]} stream={streams[index]!} onSelect={onSelect ? () => onSelect(session.id) : undefined} onRemove={() => remove(session.id)}/>)}</ul></Card> : <Card padding="sm"><p className="text-caption text-secondary">在看板任务卡片上选择“加入观察”，这里会显示它的实时连接状态和最近活动。</p></Card>}
  </section>;
}

export { MAX_WATCHED_SESSIONS };
