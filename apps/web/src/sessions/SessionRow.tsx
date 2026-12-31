import { memo } from 'react';
import { Ellipsis, Pin, PinOff } from 'lucide-react';
import type { Agent, RunSummary, Session } from '../api';
import { fallbackRunTitle, sessionDisplayName } from './run-summary';
import { MenuButton } from '../ui/MenuButton';
import { sidebarStatusVisual } from './status';
import { reportAttentionShown } from './unread-results';

/** 上下文占用达到该比例后在列表项上提示，避免用户进到会话里才发现快满了。 */
export const CONTEXT_BADGE_THRESHOLD = 80;
/** 缺少容量或数值异常时返回 undefined，不显示徽标。 */
export function contextBadgePercent(context: RunSummary['context']): number | undefined {
  if (!context?.size || !Number.isFinite(context.used)) return;
  const percent = Math.min(100, Math.floor(context.used / context.size * 100));
  return percent >= CONTEXT_BADGE_THRESHOLD ? percent : undefined;
}

export type SessionRowProps = { session: Session; summary?: RunSummary; agent?: Agent; botName?: string; active: boolean; prefix?: string; onSelect(id: string): void; pinned?: boolean; onTogglePin?(id: string): void; unread?: boolean; needsHandlingUnread?: boolean };

export const SessionRow = memo(function SessionRow({ session, summary, agent, botName, active, prefix, onSelect, pinned, onTogglePin, unread, needsHandlingUnread }: SessionRowProps) {
  // 状态和身份都保留在可访问树中，导航只显示任务名与静态状态点。
  const status = sidebarStatusVisual(session, summary);
  const title = sessionDisplayName(session, summary?.prompt, fallbackRunTitle(session.source));
  const identity = session.archivedAt
    ? `${agent?.name ?? session.agentId} · 只读`
    : `${agent?.name ?? session.agentId}${session.source === 'lark' ? ` · ${botName ?? '飞书'}` : ''}`;
  const contextPercent = contextBadgePercent(summary?.context);
  const contextLabel = contextPercent === undefined ? undefined : `上下文已用 ${contextPercent}%`;
  const row = <button
    onClick={() => { if (needsHandlingUnread) reportAttentionShown(session.id); onSelect(session.id); }}
    aria-current={active ? 'true' : undefined}
    title={`${prefix ? `${prefix} ` : ''}${title}｜${status.label}｜${identity}${contextLabel ? `｜${contextLabel}` : ''}${unread ? '｜有未看的结果' : ''}`}
    className={`ui-session-row group relative mb-0.5 flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md border px-2.5 text-left transition-[background-color,border-color,box-shadow,transform] duration-fast active:scale-[.99] ${active ? 'border-sidebar-border bg-surface shadow-card' : 'border-transparent hover:border-sidebar-border hover:bg-sidebar-hover'}`}
  >
    <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${status.pulse ? 'ui-status-pulse' : ''} ${status.dotClass}`}/>
    {prefix && <span className="sr-only">{prefix}</span>}
    <span className={`min-w-0 flex-1 truncate text-caption ${active ? 'font-medium text-sidebar-text-strong' : 'text-sidebar-text'}`}>{title}</span>
    <span className={`sr-only ${status.textClass}`}>{status.label}</span>
    <span className="sr-only">{identity}</span>
    {unread && <><span aria-hidden="true" data-testid="unread-dot" className="h-2 w-2 shrink-0 rounded-full bg-action"/><span className="sr-only">有未看的结果</span></>}
    {needsHandlingUnread && <><span aria-hidden="true" data-testid="needs-handling-dot" className="h-2 w-2 shrink-0 rounded-full bg-attention-solid"/><span className="sr-only">需要处理</span></>}
    {contextLabel && <span title={contextLabel} data-testid="context-badge" className="shrink-0 rounded-sm border border-warning-border bg-warning-soft px-1 text-meta font-medium text-warning">
      <span aria-hidden="true">{contextPercent}%</span><span className="sr-only">{contextLabel}</span>
    </span>}
  </button>;
  if (!onTogglePin) return row;
  return <div role="group" aria-label={title} className="flex items-center">
    {row}
    <MenuButton label={pinned ? '会话操作（已置顶）' : '会话操作'} icon={pinned ? <Pin size={14}/> : <Ellipsis size={16}/>}
      items={[{ id: 'pin', label: pinned ? '取消置顶' : '置顶', icon: pinned ? <PinOff size={14}/> : <Pin size={14}/>, onSelect: () => onTogglePin(session.id) }]}/>
  </div>;
});
