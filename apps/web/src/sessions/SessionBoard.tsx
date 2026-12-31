import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff } from 'lucide-react';
import type { Agent, RunSummary, Session } from '../api';
import { Badge, Button, Card, StatusBadge } from '../ui/primitives';
import { fallbackRunTitle, sessionDisplayName } from './run-summary';
import { formatRelativeTime, sessionAttention, sessionWorkspaceName } from './workspace-model';
import { MonitorRoom } from './MonitorRoom';

export type BoardColumnId = 'pending' | 'active' | 'decision' | 'completed';
type BoardOrder = Record<BoardColumnId, string[]>;

export type SessionBoardProps = {
  sessions: Session[];
  summaries: Record<string, RunSummary>;
  agents?: Agent[];
  onSelect(id: string): void;
};

const columns: Array<{ id: BoardColumnId; title: string; description: string }> = [
  { id: 'pending', title: '待处理', description: '可继续或需要恢复的任务' },
  { id: 'active', title: '执行中', description: 'Agent 正在推进的任务' },
  { id: 'decision', title: '等待决定', description: '等待你审批、回答或核对' },
  { id: 'completed', title: '已完成', description: '本轮已经完成的任务' }
];

function columnFor(session: Session, summary?: RunSummary): BoardColumnId {
  const attention = sessionAttention(session, summary);
  if (attention === 'decision') return 'decision';
  if (attention === 'active') return 'active';
  if (attention === 'completed') return 'completed';
  return 'pending';
}

function createOrder(sessions: Session[], summaries: Record<string, RunSummary>): BoardOrder {
  const order: BoardOrder = { pending: [], active: [], decision: [], completed: [] };
  for (const session of sessions) {
    if (session.archivedAt) continue;
    order[columnFor(session, summaries[session.id])].push(session.id);
  }
  return order;
}

function reconcileOrder(current: BoardOrder, sessions: Session[], summaries: Record<string, RunSummary>): BoardOrder {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const next: BoardOrder = { pending: [], active: [], decision: [], completed: [] };
  const seen = new Set<string>();
  for (const column of columns) {
    for (const id of current[column.id]) {
      const session = byId.get(id);
      if (!session || session.archivedAt || seen.has(id) || columnFor(session, summaries[session.id]) !== column.id) continue;
      next[column.id].push(id);
      seen.add(id);
    }
  }
  for (const session of sessions) {
    if (session.archivedAt || seen.has(session.id)) continue;
    next[columnFor(session, summaries[session.id])].push(session.id);
    seen.add(session.id);
  }
  return next;
}

function BoardCard({ session, summary, agent, index, total, watched, onSelect, onMove, onToggleWatch }: {
  session: Session;
  summary?: RunSummary;
  agent?: Agent;
  index: number;
  total: number;
  watched: boolean;
  onSelect(): void;
  onMove(direction: -1 | 1): void;
  onToggleWatch(): void;
}) {
  const title = sessionDisplayName(session, summary?.prompt, fallbackRunTitle(session.source));
  return <li className="rounded-lg border border-default bg-surface p-3 shadow-xs">
    <div className="flex items-start gap-2">
      <button type="button" onClick={onSelect} className="min-w-0 flex-1 text-left"><span className="block truncate text-body font-medium text-primary hover:text-action" title={title}>{title}</span><span className="mt-1 block text-caption text-secondary">{sessionWorkspaceName(session)} · {agent?.name ?? session.agentId}</span></button>
      <StatusBadge session={session} summary={summary}/>
    </div>
    <p className="mt-2 line-clamp-2 text-caption text-secondary">{summary?.questionExcerpt ?? summary?.answerExcerpt ?? '打开任务查看执行记录'}</p>
    <div className="mt-3 flex items-center justify-between gap-2 text-meta text-subtle"><span>{formatRelativeTime(session.updatedAt || session.createdAt)}</span><span className="flex items-center gap-1">
      <button type="button" aria-label={`${watched ? '取消关注' : '加入观察'} ${title}`} title={watched ? '取消关注' : '加入观察'} onClick={onToggleWatch} className="grid min-h-10 min-w-10 place-items-center rounded-md hover:bg-hover hover:text-primary">{watched ? <EyeOff aria-hidden="true" size={15}/> : <Eye aria-hidden="true" size={15}/>}</button>
      <button type="button" aria-label={`上移 ${title}`} disabled={index === 0} onClick={() => onMove(-1)} className="grid min-h-10 min-w-10 place-items-center rounded-md hover:bg-hover disabled:opacity-40"><ArrowUp aria-hidden="true" size={15}/></button>
      <button type="button" aria-label={`下移 ${title}`} disabled={index === total - 1} onClick={() => onMove(1)} className="grid min-h-10 min-w-10 place-items-center rounded-md hover:bg-hover disabled:opacity-40"><ArrowDown aria-hidden="true" size={15}/></button>
    </span></div>
  </li>;
}

export function SessionBoard({ sessions, summaries, agents = [], onSelect }: SessionBoardProps) {
  const [order, setOrder] = useState<BoardOrder>(() => createOrder(sessions, summaries));
  const [watchIds, setWatchIds] = useState<string[]>([]);
  const sessionMap = useMemo(() => new Map(sessions.map(session => [session.id, session])), [sessions]);

  useEffect(() => { setOrder(current => reconcileOrder(current, sessions, summaries)); }, [sessions, summaries]);
  const move = (column: BoardColumnId, index: number, direction: -1 | 1) => setOrder(current => {
    const ids = [...current[column]];
    const target = index + direction;
    if (target < 0 || target >= ids.length) return current;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    return { ...current, [column]: ids };
  });
  const toggleWatch = (id: string) => setWatchIds(current => current.includes(id) ? current.filter(item => item !== id) : current.length < 4 ? [...current, id] : current);

  return <div data-testid="session-board" className="space-y-8">
    <div data-testid="session-board-columns" className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
      {columns.map(column => <section key={column.id} aria-labelledby={`board-column-${column.id}`} className="min-w-0">
        <div className="mb-3 flex items-baseline justify-between gap-2"><div><h2 id={`board-column-${column.id}`} className="text-title font-semibold text-primary">{column.title}</h2><p className="mt-1 text-meta text-subtle">{column.description}</p></div><Badge tone={column.id === 'active' ? 'info' : column.id === 'decision' ? 'warning' : column.id === 'completed' ? 'success' : 'neutral'}>{order[column.id].length}</Badge></div>
        {order[column.id].length ? <ol className="space-y-2">{order[column.id].map((id, index) => { const session = sessionMap.get(id); if (!session) return null; return <BoardCard key={id} session={session} summary={summaries[id]} agent={agents.find(item => item.id === session.agentId)} index={index} total={order[column.id].length} watched={watchIds.includes(id)} onSelect={() => onSelect(id)} onMove={direction => move(column.id, index, direction)} onToggleWatch={() => toggleWatch(id)}/>; })}</ol> : <Card padding="sm"><p className="text-caption text-subtle">暂无任务</p></Card>}
      </section>)}
    </div>
    <MonitorRoom sessions={sessions} summaries={summaries} watchIds={watchIds} onWatchIdsChange={setWatchIds} onSelect={onSelect}/>
  </div>;
}

export { columnFor, createOrder };
