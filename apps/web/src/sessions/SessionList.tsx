import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarClock, ChevronRight, Coins, FolderKanban, Home, Inbox, ListTodo, PanelLeftClose, PanelLeftOpen, MessagesSquare, Plus, Settings2, ShieldCheck, SlidersHorizontal, Users } from 'lucide-react';
import type { WorkspaceOrganization } from '@dutydeck/shared';
import type { Agent, LarkBotConfig, RunSummary, Session } from '../api';
import type { PrimaryNav } from '../lib/app-route';
import { useMediaQuery } from '../ui/useMediaQuery';
import { groupSessionsByWorkspace, sessionMatchesView, workbenchTaskSection, type WorkbenchView, type WorkspaceGroup } from './workspace-model';
import { formatLarkNavSummary } from '../lark/lark-status';
import { createTaskAffordance } from './status';
import { DutydeckIcon } from '../ui/DutydeckIcon';
import { IconButton, Skeleton } from '../ui/primitives';
import { RemoteAccessLogout } from '../app/AuthGate';
import { SessionRow } from './SessionRow';
import { observeAttention, useUnreadAttention, useUnreadResults } from './unread-results';
import { SidebarNav, type SidebarNavGroup } from '../app/SidebarNav';
import { useExperimental } from '../settings/experimental';
import { useViewPreference } from '../lib/view-preferences';

export type SessionListProps = {
  open: boolean;
  collapsed?: boolean;
  onToggleCollapsed?(): void;
  onClose(): void;
  sessions: Session[];
  summaries: Record<string, RunSummary>;
  sessionsLoading: boolean;
  agents: Agent[];
  agentsLoading?: boolean;
  larkBots: LarkBotConfig[];
  /** 与总览页协作卡片同源：未就绪时两处必须都说「正在读取」，不得一处谎报「尚未接入」。 */
  larkBotsLoading?: boolean;
  larkListeningDisabled?: boolean;
  /** Bot 状态读取失败：hint 必须说「状态未确认」，不得谎报「尚未配置机器人」。 */
  larkBotsFailed?: boolean;
  activeSessionId?: string;
  view: WorkbenchView;
  onSelect(id?: string): void;
  onNewSession(): void;
  onOpenControlCenter(): void;
  /** 飞书 Bot 绑定向导（?panel=lark-setup）。 */
  onOpenLarkSetup(): void;
  /** 群与权限草稿（?panel=groups）。 */
  onOpenGroups(): void;
  /** 任务执行计划与导入草稿（?panel=automation）。 */
  onOpenSchedules(): void;
  /** 用量与成本汇总、月度上限（?panel=usage）。 */
  onOpenUsage?(): void;
  /** 待办未处理条数。 */
  inboxCount?: number;
  /**
   * 主区一级视图；当前项由调用方维护，切换不改变项目树。
   */
  primaryNav?: PrimaryNav;
  /** 切换主区一级视图。不传时不渲染这一组导航（供仅列任务的用法复用）。 */
  onPrimaryNavChange?(nav: PrimaryNav): void;
  authRequired?: boolean;
  organization?: WorkspaceOrganization;
  onManageWorkspaces?(): void;
};

// Streaming updates rerender the surrounding navigation. Keep the project rows
// subscribed to their own changes (including pins, expansion and unread results).
type ProjectProps = Pick<SessionListProps, 'sessions' | 'summaries' | 'sessionsLoading' | 'agents' | 'larkBots' | 'activeSessionId' | 'view' | 'onSelect' | 'onClose' | 'organization' | 'onManageWorkspaces'>;

const SessionProjects = memo(function SessionProjects({ sessions, summaries, sessionsLoading, agents, larkBots, activeSessionId, view, onSelect, onClose, organization, onManageWorkspaces }: ProjectProps) {
  const [pinnedIds, setPinnedIds] = useViewPreference<string[]>('pinned-sessions', [], (value): value is string[] => Array.isArray(value) && value.every(id => typeof id === 'string'));
  useEffect(() => {
    if (!pinnedIds.length) return;
    const archivedIds = new Set(sessions.filter(session => session.archivedAt).map(session => session.id));
    if (pinnedIds.some(id => archivedIds.has(id))) setPinnedIds(current => current.filter(id => !archivedIds.has(id)));
  }, [pinnedIds, sessions]);
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const pinRank = (session: Session) => session.archivedAt || !pinned.has(session.id) ? 1 : 0;
  const togglePin = useCallback((id: string) => setPinnedIds(current => current.includes(id) ? current.filter(pinnedId => pinnedId !== id) : [...current, id]), [setPinnedIds]);
  const { liveSessions, liveSessionIds } = useMemo(() => {
    const liveSessions = sessions.flatMap(session => {
      const section = workbenchTaskSection(session, summaries[session.id]);
      return section === 'attention' || section === 'active' ? [{ session, section }] : [];
    }).sort((a, b) => Number(pinned.has(b.session.id)) - Number(pinned.has(a.session.id))
      || Number(b.section === 'attention') - Number(a.section === 'attention')
      || (b.session.updatedAt || b.session.createdAt).localeCompare(a.session.updatedAt || a.session.createdAt)
    ).map(({ session }) => session);
    return { liveSessions, liveSessionIds: new Set(liveSessions.map(session => session.id)) };
  }, [sessions, summaries, pinned]);

  const workspaces = useMemo(() => {
    const groups = groupSessionsByWorkspace(sessions, view, summaries, organization);
    const active = sessions.find(session => session.id === activeSessionId);
    if (!active || groups.some(group => group.sessions.some(session => session.id === active.id))) return groups;
    const activeGroup = groupSessionsByWorkspace([active], active.archivedAt ? 'archived' : 'all', summaries, organization).find(group => group.sessions.length);
    if (!activeGroup) return groups;
    const existing = groups.find(group => group.id === activeGroup.id);
    return existing ? groups.map(group => group.id === existing.id ? { ...group, sessions: [...group.sessions, active] } : group) : [...groups, activeGroup];
  }, [sessions, summaries, view, organization, activeSessionId]);
  const activeOutsideView = sessions.some(session => session.id === activeSessionId && !sessionMatchesView(session, view, summaries[session.id]));
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const containsActive = (workspace: WorkspaceGroup) => workspace.sessions.some(session => session.id === activeSessionId);
  const autoExpanded = (workspace: WorkspaceGroup) => workspaces.length === 1 || workspace.sessions.length === 1 || containsActive(workspace);
  const isExpanded = (workspace: WorkspaceGroup) => overrides[workspace.id] ?? autoExpanded(workspace);
  const selectRow = useCallback((id: string) => { onSelect(id); onClose(); }, [onSelect, onClose]);
  const isUnread = useUnreadResults();
  const isAttentionUnread = useUnreadAttention();
  useEffect(() => { observeAttention(sessions, summaries); }, [sessions, summaries]);
  const sessionRow = (session: Session, key: string) => <SessionRow key={key} session={session} unread={isUnread(session.id, summaries[session.id]?.result)} needsHandlingUnread={isAttentionUnread(session.id, session, summaries[session.id])} summary={summaries[session.id]} agent={agents.find(item => item.id === session.agentId)}
    botName={larkBots.find(bot => session.sourceId?.startsWith(`${bot.appId}:`))?.name} active={activeSessionId === session.id} onSelect={selectRow}
    pinned={pinRank(session) === 0} onTogglePin={session.archivedAt || session.source === 'work_item' ? undefined : togglePin}/>;

  return <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2">
    {liveSessions.length > 0 && <section aria-label="进行中任务" className="mb-3 border-b border-sidebar-border pb-2">
      <div className="flex items-center px-1.5 pb-1 text-caption font-semibold text-sidebar-text-muted">
        <span>进行中</span>
        <span className="ml-auto font-mono text-meta">{liveSessions.length}</span>
      </div>
      <div className="space-y-0.5">
        {liveSessions.map(session => sessionRow(session, `live-${session.id}`))}
      </div>
    </section>}
    <div className="flex items-center px-1.5 pb-2 text-caption font-semibold text-sidebar-text-muted"><FolderKanban size={13} className="mr-2"/>项目<span className="ml-auto font-mono text-meta">{workspaces.length}</span>{onManageWorkspaces && <span className="ml-1 -mr-2"><IconButton label="整理分组" size="sm" onClick={onManageWorkspaces}><SlidersHorizontal size={13}/></IconButton></span>}</div>{sessionsLoading
      ? <Skeleton variant="block" lines={2} className="px-1 [&>div]:bg-sidebar-hover"/>
      : workspaces.length ? workspaces.map(workspace => {
        const expanded = isExpanded(workspace);
        return <section key={workspace.id} className="mb-1.5">
          <button
            type="button"
            onClick={() => setOverrides(current => ({ ...current, [workspace.id]: !expanded }))}
            aria-expanded={expanded}
            title={workspace.cwd}
            className="flex min-h-10 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left transition-colors duration-fast ease-out hover:bg-sidebar-hover"
          >
            <ChevronRight aria-hidden="true" size={13} className={`shrink-0 text-sidebar-text-muted transition-transform duration-fast ${expanded ? 'rotate-90' : ''}`}/>
            <span className="min-w-0 flex-1 truncate text-caption font-semibold text-sidebar-text">{workspace.name}</span>
            <span className="ml-1 shrink-0 font-mono text-meta text-sidebar-text-muted">{workspace.sessions.length}</span>
          </button>
          {(expanded || containsActive(workspace)) && <div className="ml-4 mt-0.5 border-l border-sidebar-border pl-1.5">{!expanded && <p className="px-2 text-meta text-sidebar-text-muted">当前任务</p>}{activeOutsideView && containsActive(workspace) && <p className="px-2 text-meta text-sidebar-text-muted">当前任务不在此筛选中</p>}{workspace.sessions.filter(session => (expanded || session.id === activeSessionId) && !liveSessionIds.has(session.id)).sort((a, b) => pinRank(a) - pinRank(b)).map(session => sessionRow(session, session.id))}</div>}
        </section>;
      })
      : <div className="rounded-lg border border-dashed border-sidebar-border px-4 py-6 text-center text-caption text-sidebar-text-muted">当前视图没有任务。</div>}</div>;
});

export function SessionList({ open, collapsed = false, onToggleCollapsed, onClose, sessions, summaries, sessionsLoading, agents, agentsLoading = false, larkBots, larkBotsLoading = false, larkListeningDisabled = false, larkBotsFailed = false, activeSessionId, view, onSelect, onNewSession, onOpenControlCenter, onOpenLarkSetup, onOpenGroups, onOpenSchedules, onOpenUsage, inboxCount = 0, primaryNav = 'tasks', onPrimaryNavChange, authRequired, organization, onManageWorkspaces }: SessionListProps) {
  const matchesDesktop = useMediaQuery('(min-width: 768px)');
  const desktop = typeof window === 'undefined' || typeof window.matchMedia !== 'function' ? true : matchesDesktop;
  const compact = collapsed && desktop;
  const [experimental] = useExperimental();
  const createTask = createTaskAffordance({ agents, agentsLoading, onCreate: onNewSession, onPrepareAgents: onOpenControlCenter });
  const hiddenOnMobile = !desktop && !open;
  const taskCount = useMemo(() => sessions.filter(session => !session.archivedAt).length, [sessions]);
  const primaryNavGroups: SidebarNavGroup[] = onPrimaryNavChange ? [{ id: 'workspace', title: '工作', items: [
    { id: 'nav-home', label: '总览', hint: '概览与最近工作', Icon: Home, active: primaryNav === 'home', onClick: () => { onPrimaryNavChange('home'); onClose(); } },
    { id: 'nav-tasks', label: '任务', hint: `${taskCount} 个任务 · 创建与跟进`, Icon: ListTodo, active: primaryNav === 'tasks', onClick: () => { onPrimaryNavChange('tasks'); onClose(); } },
    { id: 'nav-inbox', label: '待办', hint: `${inboxCount} 项需要决定`, Icon: Inbox, active: primaryNav === 'inbox', onClick: () => { onPrimaryNavChange('inbox'); onClose(); } },
    { id: 'nav-automation', label: '自动化', hint: '任务执行计划', Icon: CalendarClock, active: primaryNav === 'automation', onClick: () => { onPrimaryNavChange('automation'); onClose(); } }
  ] }] : [];

  const navGroups: SidebarNavGroup[] = [
    { id: 'management', title: onPrimaryNavChange ? '管理' : '接入与设置', items: [
      { id: 'settings', label: 'Agent 与设置', hint: `${agents.length} 个 Agent${larkBots.length ? ` · ${larkBots.length} 个 Bot` : ''}`, Icon: Settings2, onClick: onOpenControlCenter },
      { id: 'lark', label: onPrimaryNavChange ? '机器人与群聊' : '飞书接入', hint: formatLarkNavSummary({ bots: larkBots, listeningDisabled: larkListeningDisabled, loading: larkBotsLoading, failed: larkBotsFailed }), Icon: MessagesSquare, active: primaryNav === 'bots', onClick: () => { if (onPrimaryNavChange) onPrimaryNavChange('bots'); else onOpenLarkSetup(); onClose(); } },
      ...(onPrimaryNavChange && !experimental ? [{ id: 'groups', label: '群聊', hint: '群内每个 Bot 的目录与触发', Icon: Users, active: primaryNav === 'groups', onClick: () => { onPrimaryNavChange('groups'); onClose(); } }] : []),
      ...(onOpenUsage ? [{ id: 'usage', label: '用量与成本', hint: '按 Bot、群、触发人、来源汇总 · 月度上限', Icon: Coins, onClick: onOpenUsage }] : [])
    ] },
    ...(!onPrimaryNavChange ? [{ id: 'automation-tools', title: '自动化', items: [
      { id: 'schedules', label: '定时任务', hint: experimental ? '任务执行计划与草稿' : '任务执行计划', Icon: CalendarClock, onClick: onOpenSchedules }
    ] }] : []),
    ...(experimental ? [{ id: 'experimental-tools', title: '实验功能', items: [
      { id: 'groups', label: '群与权限', hint: '策略草稿 · 尚未接入运行时', Icon: Users, onClick: onOpenGroups }
    ] }] : [])
  ];

  return <aside
    aria-label="Dutydeck 工作台导航"
    aria-hidden={hiddenOnMobile || undefined}
    inert={hiddenOnMobile || undefined}
    className={`ui-sidebar fixed inset-y-0 left-0 z-drawer flex w-sidebar flex-col overflow-hidden border-r border-sidebar-border bg-sidebar-surface text-sidebar-text transition-transform duration-normal ease-emphasized md:bottom-shell-gap md:left-shell-gap md:top-0 md:translate-x-0 md:border-r-0 ${open ? 'translate-x-0' : '-translate-x-full'}`}
  >
    <div className={`flex shrink-0 items-center gap-2 ${compact ? 'h-auto flex-col px-0 pt-3 pb-1 md:mt-2' : 'h-14 px-3 md:mt-2 md:h-topbar'}`}>
      <DutydeckIcon className="h-7 w-7 shrink-0"/><strong className={`min-w-0 flex-1 text-title font-semibold tracking-[-.025em] text-sidebar-text-strong ${compact ? 'hidden' : ''}`}>dutydeck</strong>
      {onToggleCollapsed && <span className="hidden md:block"><IconButton label={collapsed ? '展开侧栏' : '收起侧栏'} onClick={onToggleCollapsed}>{collapsed ? <PanelLeftOpen size={16}/> : <PanelLeftClose size={16}/>}</IconButton></span>}
    </div>

    <div className={`shrink-0 pt-2 md:pt-3 ${compact ? 'px-2.5' : 'px-3'}`}>
      <button type="button" disabled={createTask.disabled} onClick={createTask.onClick} className={`flex min-h-10 w-full items-center justify-center gap-2 rounded-md border border-sidebar-border text-body font-medium text-sidebar-text transition-colors duration-fast ease-out hover:bg-sidebar-hover hover:text-sidebar-text-strong active:translate-y-px disabled:opacity-60 ${compact ? 'p-0' : 'px-3'}`}><Plus aria-hidden="true" size={16}/><span className={compact ? 'sr-only' : undefined}>{createTask.label}</span></button>
    </div>

    {onPrimaryNavChange && <div className="mt-1 shrink-0"><SidebarNav groups={primaryNavGroups} compact={compact}/></div>}

    <div className={`ui-sidebar-projects mt-3 min-h-0 flex-1 flex-col ${compact ? 'hidden' : 'flex'}`}>
      <SessionProjects sessions={sessions} summaries={summaries} sessionsLoading={sessionsLoading} agents={agents} larkBots={larkBots}
        activeSessionId={activeSessionId} view={view} onSelect={onSelect} onClose={onClose} organization={organization} onManageWorkspaces={onManageWorkspaces}/>
    </div>

    <div className="mt-auto min-h-0 shrink overflow-y-auto border-t border-sidebar-border py-2"><SidebarNav groups={navGroups} compact={compact}/></div>
    <div className="flex shrink-0 items-center border-t border-sidebar-border pl-4 pr-2 text-meta text-sidebar-text-faint"><span className={`min-w-0 flex-1 py-2 ${compact ? 'hidden' : ''}`}>{authRequired === false ? <span className="flex items-center gap-1.5 text-sidebar-accent"><ShieldCheck size={12}/>受信开发机模式 · 无需 token</span> : '本机运行'}</span><RemoteAccessLogout/></div>
  </aside>;
}
