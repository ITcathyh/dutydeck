import { agentsQuery, authStatusQuery, historyOutlineQuery, inboxQuery, instancesQuery, larkConfigQuery, pluginCommandsQuery, queryKeys, runSummariesQuery, sessionCapabilitiesQuery, sessionUsageQuery, sessionsQuery, skillsQuery, systemCapabilitiesQuery, tasksQuery, workspaceGroupsQuery } from '../queries';
import { backgroundKindFor } from '@dutydeck/shared';
import { settingsSearchActions } from '../settings/settings-search';
import { ConfigurationExplanationPanel } from '../settings/ConfigurationExplanationPanel';
import { MemoryManagementPanel } from '../inspector/MemoryManagementPanel';
import { RawHistoryContent } from '../timeline/RawHistoryContent';
import { UsageHud } from '../usage/UsageHud';
import { useEscapeKey } from '../ui/useEscapeKey';
import { BackgroundWorkStatus } from '../inspector/BackgroundWorkStatus';
import { WorkItemProgress } from '../inspector/WorkItemProgress';
import { WorkItemsPanel } from '../inspector/WorkItemsPanel';
import { SessionDeliveryPanel } from '../inspector/SessionDeliveryPanel';
import { VerificationSummary } from '../inspector/VerificationSummary';
import { TurnMemoryPanel } from '../inspector/TurnMemoryPanel';
import { UnknownTasksPanel } from '../inspector/UnknownTasksPanel';
import { QuotaResumeNotice } from '../inspector/QuotaResumeNotice';
import { PlanPanel } from '../inspector/PlanPanel';
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, CalendarClock, ChevronRight, Coins, MessagesSquare, PanelRightClose, Settings2, Terminal, Users, X } from 'lucide-react';
import { api, type DockEvent, type RunSummary, type Session } from '../api';
import { useDockStore } from '../sessions/store';
import { createTimelineProjector, pendingPermissionId, timelineAnswerState } from '../timeline/timeline';
import { Composer } from '../composer/Composer';
import { busyStates, createTaskAffordance, effectiveStatus } from '../sessions/status';
import { Banner, Button, Card, Dialog, IconButton, Spinner } from '../ui/primitives';
import { SessionList } from '../sessions/SessionList';
import { NewSessionDialog } from '../sessions/NewSessionModal';
import { ImportSessionModal } from '../sessions/ImportSessionModal';
import { ImportedHistoryPanel } from '../sessions/ImportedHistoryPanel';
import { HomeTaskComposer } from '../sessions/HomeTaskComposer';
import { useNewSession } from '../sessions/useNewSession';
import { SystemPromptModal } from './SystemPromptModal';
import { SessionNameModal } from '../sessions/SessionNameModal';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { LazyBoundary } from './ErrorBoundary';
import { WorkspaceOverview } from '../sessions/WorkspaceOverview';
import { InboxPanel } from '../inbox/InboxPanel';
import { RoleBoundaryBadge } from '../sessions/RoleBoundaryBadge';
import { RunHeader } from '../sessions/RunHeader';
import { AutomationOverview, OverlayHost } from './OverlayHost';
import { useSessionStream } from '../stream/useSessionStream';
import { commandsFromEvent, createComposerEventProjector, currentContextStats } from '../composer/composer-utils';
import { useEventHistory, useRawHistoryView } from '../stream/useEventHistory';
import { LazyTimelineView as TimelineView } from '../timeline/timeline-view-loader';
import { HISTORY_TURN_PAGE_SIZE } from '../stream/event-history';
import { mergeLocalSummary, sessionDisplayName, summaryFromTasks } from '../sessions/run-summary';
import { observeResults } from '../sessions/unread-results';
import { nextActionForState, sessionWorkspaceName, type WorkbenchView } from '../sessions/workspace-model';
import { useAppLocation } from './app-location';
import { useMediaQuery } from '../ui/useMediaQuery';
import { currentInstance, instanceHomePath } from '../lib/instance';
import { captureDialogOpener } from '../ui/useDialogFocus';
import { CommandPalette, type CommandAction } from './CommandPalette';
import { ToastViewport } from '../ui/ToastViewport';
import { toastStore } from '../ui/useToasts';
import { TopBar } from './TopBar';
import { MobileTabBar } from './MobileTabBar';
import { useTheme } from '../lib/useTheme';
import { taskReadingScopeKey, useTimelineDensityPreference, useViewPreference } from '../lib/view-preferences';
import { shortcutAvailability, useKeyboardShortcuts, workbenchViewShortcutIds } from './useKeyboardShortcuts';
import { ShortcutHelpSheet } from './ShortcutHelpSheet';
import { useSessionActions, type SendFailure } from '../sessions/useSessionActions';

// 终端与控制面都属于低频重功能，避免进入工作台首屏 chunk。
const TerminalView = lazy(() => import('../terminal/TerminalView').then(module => ({ default: module.TerminalView })));
// 机器人 / 群聊是一级视图但不是首屏：多数会话只用任务中心，两块管理界面各自带表单
// 与目录浏览器，进首屏 chunk 只会拖慢每个人的第一次加载。
const BotManagement = lazy(() => import('../lark/bots/BotManagement').then(module => ({ default: module.BotManagement })));
const GroupManagement = lazy(() => import('../lark/groups/GroupManagement').then(module => ({ default: module.GroupManagement })));
const SessionChangesPanel = lazy(() => import('../inspector/SessionChangesPanel').then(module => ({ default: module.SessionChangesPanel })));

const noEvents: DockEvent[] = [];
const emptyList: never[] = [];

type DetailTab = 'timeline' | 'changes' | 'terminal';

type TaskView = { tab: DetailTab; inspector: boolean; inspectorChosen?: boolean; terminalVisited?: boolean; changesVisited?: boolean };
type MainQueryFailure = { label: string; message: string; hasData: boolean; retrying: boolean; retry(): Promise<void> };
export default function App() {
  const qc = useQueryClient();
  const { activeSessionId, setActive, rawVisible, toggleRaw } = useDockStore();
  const matchesDesktop = useMediaQuery('(min-width: 768px)');
  const mobile = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !matchesDesktop;
  const [newOpen, setNewOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const rawSideBySide = useMediaQuery('(min-width: 1536px)');
  const toggleRawPanel = useCallback(() => { if (!rawVisible) captureDialogOpener(); toggleRaw(); }, [rawVisible, toggleRaw]);
  const [systemPromptOpen, setSystemPromptOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useViewPreference('sidebar-width', 234, (value): value is number => typeof value === 'number' && value >= 208 && value <= 320);
  const [sidebarCollapsed, setSidebarCollapsed] = useViewPreference('sidebar-collapsed', false, (value): value is boolean => typeof value === 'boolean');
  const [taskViews, setTaskViews] = useViewPreference<Record<string, TaskView>>('task-views', {}, (value): value is Record<string, TaskView> => value !== null && typeof value === 'object' && Object.values(value).every((item: unknown) => item !== null && typeof item === 'object' && 'tab' in item && ['timeline', 'changes', 'terminal'].includes(String(item.tab)) && 'inspector' in item && typeof item.inspector === 'boolean'));
  const detailTab = taskViews[activeSessionId ?? '']?.tab ?? 'timeline';
  const updateTaskView = (patch: Partial<TaskView>) => { if (activeSessionId) setTaskViews(current => ({ ...current, [activeSessionId]: { ...(current[activeSessionId] ?? { tab: 'timeline', inspector: false }), ...patch } })); };
  const setDetailTab = (tab: DetailTab | ((current: DetailTab) => DetailTab)) => {
    const next = typeof tab === 'function' ? tab(detailTab) : tab;
    updateTaskView({ tab: next, ...(next === 'terminal' ? { terminalVisited: true } : next === 'changes' ? { changesVisited: true } : {}) });
  };
  const inspectorSideBySide = useMediaQuery('(min-width: 1280px)');
  // 宽屏默认打开结果检视：≥ 1880px 所有任务，≥ 1600px 已完成的任务。用户在某个任务里手动开关过就以那次选择为准。
  const inspectorDefaultAll = useMediaQuery('(min-width: 1880px)');
  const inspectorDefaultCompleted = useMediaQuery('(min-width: 1600px)');
  const [actionError, setActionError] = useState<string>();
  const [sendFailure, setSendFailure] = useState<SendFailure>();
  const [workItemPanel, setWorkItemPanel] = useState<{ sessionId: string; itemId: string } | null>(null);
  const applySessionSelection = useCallback((id?: string) => {
    if (useDockStore.getState().activeSessionId === id) return;
    setActive(id);
    setWorkItemPanel(null);
    setActionError(undefined);
    setSendFailure(undefined);
  }, [setActive]);

  const navigation = useAppLocation(applySessionSelection);
  const {
    location, route, overlay, primaryNav, selectedAppId, selectedChatId, experimental,
    sidebarOpen, setSidebarOpen, taskFilters, workbenchView, updateTaskFilters, setWorkbenchView,
    navigate, openOverlay, closeOverlay, selectSession, setPrimaryNav, selectBot, selectGroup,
    openSettings, openLarkSetup
  } = navigation;
  const [density, setDensity] = useTimelineDensityPreference();
  const [runSummaries, setRunSummaries] = useState<Record<string, RunSummary>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [workspaceGroupsOpen, setWorkspaceGroupsOpen] = useState(false);
  const [renameSession, setRenameSession] = useState<Session | null>(null);
  const theme = useTheme();
  const navigationTrigger = useRef<HTMLElement | null>(null);
  const inspectorOpener = useRef<HTMLElement | null>(null);
  const mobileNavigationOpen = mobile && sidebarOpen;
  const closeSidebar = useCallback(() => setSidebarOpen(false), [setSidebarOpen]);
  const manageWorkspaces = useCallback(() => { captureDialogOpener(); setSidebarOpen(false); setWorkspaceGroupsOpen(true); }, [setSidebarOpen]);
  const openMobileNavigation = () => {
    navigationTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSidebarOpen(true);
  };


  const agents = useQuery(agentsQuery());
  // 非当前任务没有 SSE，低频同步用于捕获飞书创建等外部变化；当前任务状态仍由 SSE 即时写入缓存。
  const sessions = useQuery(sessionsQuery());
  const summaries = useQuery(runSummariesQuery());
  const inbox = useQuery(inboxQuery());
  const workspaceGroups = useQuery(workspaceGroupsQuery());
  const larkConfig = useQuery(larkConfigQuery());
  const systemCapabilities = useQuery(systemCapabilitiesQuery());
  const authStatus = useQuery(authStatusQuery());
  const peerInstances = useQuery(instancesQuery());

  const taskCreation = useNewSession({ agents: agents.data ?? [], onCreated: (session, task) => {
    setRunSummaries(current => ({ ...current, [session.id]: { sessionId: session.id, taskId: task.id, prompt: task.prompt, status: task.status, queuedCount: task.status === 'queued' ? 1 : 0, updatedAt: task.updatedAt || task.createdAt } }));
    selectSession(session.id);
    setNewOpen(false);
    setActionError(undefined);
  } });
  const openCreateTask = () => openCreateTaskForAgent();
  const openCreateTaskForAgent = (agentId?: string) => {
    taskCreation.selectInitialAgent(agentId);
    setActionError(undefined);
    if (!agents.data?.length && !taskCreation.draft.createdSession) {
      openSettings('agents');
      return;
    }
    captureDialogOpener();
    setNewOpen(true);
    setSidebarOpen(false);
  };
  // 命令面板与帮助面板都要先记下触发者，关闭后焦点才能回到原处。
  const openPalette = () => { captureDialogOpener(); setPaletteOpen(true); };
  const openHelp = () => { captureDialogOpener(); setHelpOpen(true); };
  const openRenameSession = (target: Session) => { captureDialogOpener(); setRenameSession(target); };

  useEffect(() => {
    if (matchesDesktop) setSidebarOpen(false);
  }, [matchesDesktop]);

  useEffect(() => {
    if (!mobileNavigationOpen) return;
    const frame = requestAnimationFrame(() => document.querySelector<HTMLElement>('[aria-label="Dutydeck 工作台导航"] button')?.focus());
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setSidebarOpen(false); };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown);
      navigationTrigger.current?.focus();
      navigationTrigger.current = null;
    };
  }, [mobileNavigationOpen]);

  const currentNode = peerInstances.data?.instances?.find(item => item.kind === 'node' && item.id === currentInstance());
  const nodeOffline = currentNode?.online === false;
  // 机器重新连上后立即核对：断线期间的任务可能已经结束。
  const wasNodeOffline = useRef(false);
  useEffect(() => {
    if (wasNodeOffline.current && !nodeOffline) void qc.invalidateQueries();
    wasNodeOffline.current = nodeOffline;
  }, [nodeOffline, qc]);
  const sortedSessions = useMemo(() => (sessions.data ?? [])
    .map(session => nodeOffline && !session.archivedAt && (busyStates.has(session.state) || session.state === 'waiting_for_answer') ? { ...session, state: 'machine_offline' } : session)
    .sort((left, right) => (right.updatedAt ?? right.createdAt).localeCompare(left.updatedAt ?? left.createdAt)), [sessions.data, nodeOffline]);
  // 目标步骤（work_item）、飞书记忆提取（lark-memory）和文字优化都不是用户下达的任务：
  // 后者会以 .dutydeck/memory/<app>/<chat> 为工作区出现在侧栏，并以「已取消」挤进待你处理。
  // 直接打开链接仍能查看，active 取自 sortedSessions。
  const visibleSessions = useMemo(() => sortedSessions.filter(session => session.source !== 'work_item' && !backgroundKindFor(session.source)?.hidden), [sortedSessions]);
  const active = useMemo(() => sortedSessions.find(session => session.id === activeSessionId), [sortedSessions, activeSessionId]);
  const sidebarSessions = useMemo(() => active && !visibleSessions.some(session => session.id === active.id) ? [...visibleSessions, active] : visibleSessions, [active, visibleSessions]);
  const handleSelectAttention = useCallback((id: string) => {
    const target = sortedSessions.find(session => session.id === id);
    const terminal = target?.state === 'waiting_for_permission' && agents.data?.find(agent => agent.id === target.agentId)?.protocol === 'pty-cli';
    selectSession(id);
    setTaskViews(current => ({ ...current, [id]: { ...current[id], inspector: false, inspectorChosen: true, tab: terminal ? 'terminal' : 'timeline', ...(terminal ? { terminalVisited: true } : {}) } }));
  }, [sortedSessions, agents.data, selectSession]);
  const inspectorPreference = active ? taskViews[active.id] : undefined;
  const inspectorByDefault = Boolean(active && (inspectorDefaultAll || (inspectorDefaultCompleted && active.state === 'completed')));
  const inspectorOpen = Boolean(primaryNav === 'tasks' && active && (overlay?.kind === 'workspace' || (inspectorPreference?.inspectorChosen ? inspectorPreference.inspector : inspectorPreference?.inspector || inspectorByDefault)));
  const openInspector = () => {
    inspectorOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    captureDialogOpener();
    updateTaskView({ inspector: true, inspectorChosen: true });
  };
  const closeInspector = () => {
    updateTaskView({ inspector: false, inspectorChosen: true });
    if (overlay?.kind === 'workspace') closeOverlay();
    if (inspectorSideBySide) requestAnimationFrame(() => {
      const opener = inspectorOpener.current;
      if (opener?.isConnected && opener !== document.body) opener.focus();
      else document.querySelector<HTMLElement>('[data-result-inspector-trigger]')?.focus();
      inspectorOpener.current = null;
    });
  };
  const resizeSidebar = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const origin = event.clientX;
    const startWidth = sidebarWidth;
    const handle = event.currentTarget;
    const move = (next: PointerEvent) => setSidebarWidth(Math.min(320, Math.max(208, startWidth + next.clientX - origin)));
    const stop = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', stop); handle.removeEventListener('pointercancel', stop); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  };
  const traceOpen = Boolean(overlay?.kind === 'trace' && route.kind === 'session' && active);
  // A session link starts reading its history outline alongside the session list; events
  // and tasks still wait until the list confirms the session.
  useEffect(() => { if (activeSessionId && sessions.isPending) void qc.prefetchQuery(historyOutlineQuery(activeSessionId, HISTORY_TURN_PAGE_SIZE)); }, [activeSessionId, sessions.isPending, qc]);
  // Keep complete history out of the query object captured by workbench callbacks.
  const { rawEvents, loadingRaw, rawError, loadAll, releaseRaw, ...events } = useEventHistory(activeSessionId, Boolean(active), HISTORY_TURN_PAGE_SIZE);
  const tasks = useQuery({ ...tasksQuery(activeSessionId), enabled: Boolean(active) });
  const sessionUsage = useQuery({ ...sessionUsageQuery(activeSessionId), enabled: Boolean(active) });
  const missingActiveSession = Boolean(route.kind === 'session' && sessions.isSuccess && !active);
  const busy = busyStates.has(active?.state ?? '');
  const { data: capabilities, isSuccess, refetch: refreshCapabilities } = useQuery({ ...sessionCapabilitiesQuery(activeSessionId ?? ''), enabled: busy });
  const steering = isSuccess ? capabilities.steering : undefined;
  const steeringKnown = steering === 'available' || steering === 'unavailable';
  const previousBusySession = useRef<Session | undefined>(undefined);
  useEffect(() => {
    const previous = previousBusySession.current;
    previousBusySession.current = busy ? active : undefined;
    if (!steeringKnown && busy && active && previous?.id === active.id && previous.state !== active.state) void refreshCapabilities();
  }, [active, busy, steeringKnown, refreshCapabilities]);
  const activeAgent = useMemo(() => agents.data?.find(agent => agent.id === active?.agentId), [agents.data, active?.agentId]);
  const steerable = steeringKnown ? steering === 'available' : activeAgent?.protocol === 'acp';
  const activeOutputLabel = active?.model ?? activeAgent?.name ?? active?.agentId ?? 'Agent';
  const streamStatus = useSessionStream(activeSessionId, active?.runId, events.isSuccess);
  const {
    composerDraft, composerInput, prompt, composerReferences, sendMode, steerUnavailable, defaultSendMode, changeDefaultSendMode, planFirst, pendingSends,
    archiveConfirm, setArchiveConfirm, bulkArchiveIds, setBulkArchiveIds, retryQueuedEdits,
    send, submit, act, cancelQueued, cancelQueueTask, steerQueued, injectQueued, archive, bulkArchive,
    restart, resolvePermission, resolveActivePermission, pickComposerFile, activeModels, refreshModels,
    switchModel, switchReasoningEffort, modelReadiness
  } = useSessionActions(activeSessionId, { active, steerable, tasks, selectSession, setActionError, setSendFailure });
  useEffect(() => {
    const draft = sendFailure?.retry;
    if (draft && (draft.text !== prompt || draft.references !== composerReferences || draft.planFirst !== planFirst)) {
      setSendFailure({ ...sendFailure, retry: undefined });
    }
  }, [sendFailure, prompt, composerReferences, planFirst]);
  const skillCatalog = useQuery({ ...skillsQuery(active), enabled: Boolean(active && !active.archivedAt) });
  const pluginCommands = useQuery({ ...pluginCommandsQuery(active?.cwd), enabled: Boolean(active && !active.archivedAt) });
  const eventList = events.data?.events ?? noEvents;
  const projectComposerEvents = useMemo(() => createComposerEventProjector(), [activeSessionId]);
  const { context, latestCommandsEvent } = useMemo(() => projectComposerEvents(events.data), [projectComposerEvents, events.data]);
  const taskContext = useMemo(() => currentContextStats(context, sessionUsage.data?.snapshot?.context), [context, sessionUsage.data?.snapshot?.context]);
  const commandCatalog = events.data?.outline?.commandCatalog;
  // 依赖找到的那条事件而不是整个列表：新到的其他事件不会生成新的命令数组。
  const eventCommands = useMemo(() => {
    const live = commandsFromEvent(latestCommandsEvent);
    return !commandCatalog || latestCommandsEvent && latestCommandsEvent.sequence >= commandCatalog.sequence ? live : commandCatalog.commands;
  }, [latestCommandsEvent, commandCatalog]);
  const advertisedCommands = useMemo(() => [...eventCommands, ...(pluginCommands.data ?? [])], [eventCommands, pluginCommands.data]);
  const projectTimeline = useMemo(() => createTimelineProjector(), [activeSessionId]);
  const historyTurns = events.data?.outline?.turns;
  const historyPlaces = events.data?.outline?.places;
  const visibleTasks = useMemo(() => { const summarized = new Set(historyPlaces ? historyPlaces.map(place => place[3] ?? undefined) : historyTurns?.map(turn => turn.taskId)); return tasks.data?.filter(task => !summarized.has(task.id)); }, [tasks.data, historyTurns, historyPlaces]);
  const { timeline, timelineSections } = useMemo(() => projectTimeline(eventList, visibleTasks, events.data?.hasOlder, events.data), [projectTimeline, eventList, visibleTasks, events.data?.hasOlder]);
  const { completeRawEvents, raw, rawAvailable } = useRawHistoryView(activeSessionId, rawVisible, rawEvents, events.data);
  const fullHistoryNeeded = rawVisible || traceOpen;
  useEffect(() => { if (fullHistoryNeeded) void loadAll(); else releaseRaw(); }, [fullHistoryNeeded, activeSessionId, loadAll, releaseRaw]);
  useEffect(() => {
    const showSource = () => { setDetailTab('timeline'); if (inspectorOpen) closeInspector(); };
    window.addEventListener('dutydeck:show-history-turn', showSource);
    return () => window.removeEventListener('dutydeck:show-history-turn', showSource);
  }, [activeSessionId, inspectorOpen]);
  const queuedTasks = useMemo(() => tasks.data?.filter(task => task.status === 'queued') ?? [], [tasks.data]);
  const blockingPermissionId = useMemo(() => active?.state === 'waiting_for_permission' ? pendingPermissionId(timeline) : undefined, [active?.state, timeline]);
  const { latestUserIndex, awaitingAnswer, hasOngoingActivity } = useMemo(() => timelineAnswerState(timeline, timelineSections, busy), [timeline, timelineSections, busy]);
  const isPtyCli = activeAgent?.protocol === 'pty-cli';
  const currentTurnStartedAt = useMemo(() => {
    if (!active || !busy) return undefined;
    const runningTask = tasks.data?.find(task => task.sessionId === active.id && task.status === 'running');
    if (runningTask?.createdAt) return runningTask.createdAt;
    if (latestUserIndex >= 0 && timeline[latestUserIndex]?.timestamp) {
      return timeline[latestUserIndex].timestamp;
    }
    return undefined;
  }, [active, busy, tasks.data, latestUserIndex, timeline]);

  // 需要处理的事项数带在标签页标题上，切到别的标签页也看得到。
  const pendingCount = inbox.data?.items.length ?? 0;
  useEffect(() => {
    if (!pendingCount) return;
    const title = document.title;
    document.title = `(${pendingCount}) ${title}`;
    return () => { document.title = title; };
  }, [pendingCount]);

  useEffect(() => { if (summaries.data) observeResults(summaries.data); }, [summaries.data]);

  useEffect(() => {
    if (!summaries.data) return;
    const next = Object.fromEntries(summaries.data.map(summary => [summary.sessionId, summary]));
    const summary = activeSessionId ? summaryFromTasks(activeSessionId, tasks.data) : undefined;
    // 本地任务只推得出概况；摘录、结果序号等沿用服务端那一行。
    if (summary) next[summary.sessionId] = mergeLocalSummary(next[summary.sessionId], summary, tasks.data);
    setRunSummaries(next);
    // 这里只响应摘要列表刷新；任务更新由下方 effect 合并，保留其他会话的本地摘要。
  }, [summaries.data]);

  useEffect(() => {
    if (!activeSessionId) return;
    const summary = summaryFromTasks(activeSessionId, tasks.data);
    if (summary) setRunSummaries(current => {
      const previous = current[activeSessionId];
      const merged = mergeLocalSummary(previous, summary, tasks.data);
      return previous?.taskId === merged.taskId && previous.status === merged.status && previous.queuedCount === merged.queuedCount && previous.updatedAt === merged.updatedAt && previous.answerExcerpt === merged.answerExcerpt ? current : { ...current, [activeSessionId]: merged };
    });
  }, [activeSessionId, tasks.data]);

  const mainQueryFailures: MainQueryFailure[] = [
    ...(agents.isError ? [{ label: 'Agent 信息', message: agents.error.message, hasData: agents.data !== undefined, retrying: agents.isFetching, retry: async () => { await agents.refetch(); } }] : []),
    ...(sessions.isError ? [{ label: '任务列表', message: sessions.error.message, hasData: sessions.data !== undefined, retrying: sessions.isFetching, retry: async () => { await sessions.refetch(); } }] : []),
    ...(summaries.isError ? [{ label: '任务摘要', message: summaries.error.message, hasData: summaries.data !== undefined, retrying: summaries.isFetching, retry: async () => { await summaries.refetch(); } }] : [])
  ];
  const blockingMainQueryFailures = mainQueryFailures.filter(failure => !failure.hasData);
  const staleMainQueryFailures = mainQueryFailures.filter(failure => failure.hasData);
  const retryingMainQueries = mainQueryFailures.some(failure => failure.retrying);

  const openArchive = () => {
    if (!active || active.archivedAt) return;
    archive.reset();
    setArchiveConfirm({ id: active.id, name: sessionDisplayName(active, runSummaries[active.id]?.prompt, active.id) });
  };
  // 有浮层占用键盘时整套快捷键停用，避免和弹窗内的按键语义打架。
  const overlayOpen = Boolean(overlay && !(overlay.kind === 'workspace' && inspectorSideBySide)) || newOpen || importOpen || Boolean(archiveConfirm) || bulkArchiveIds.length > 0 || systemPromptOpen || paletteOpen || helpOpen || Boolean(renameSession) || (rawVisible && !rawSideBySide) || (inspectorOpen && !inspectorSideBySide);
  useEscapeKey(inspectorOpen && inspectorSideBySide && !overlayOpen, closeInspector);
  const shortcutHandlers = {
    'command-palette': openPalette,
    'toggle-help': () => setHelpOpen(open => !open),
    'focus-search': openPalette,
    'create-task': openCreateTask,
    'go-task-center': () => selectSession(undefined),
    'go-settings': () => openSettings('agents'),
    'go-lark-setup': openLarkSetup,
    'toggle-navigation': () => mobile ? setSidebarOpen(open => !open) : setSidebarCollapsed(!sidebarCollapsed),
    ...Object.fromEntries(Object.entries(workbenchViewShortcutIds).map(([view, id]) => [id, () => { setWorkbenchView(view as WorkbenchView); setPrimaryNav('tasks'); }])),
    // session 作用域：没有打开任务时 shortcutAvailability 会自动判为不可用，这里无需再判。
    ...(active ? {
      'interrupt-run': () => { if (busyStates.has(active.state)) void act('interrupt'); },
      'restart-run': () => { if (active.state === 'failed' || active.state === 'stopped') restart.mutate(active.id); },
      'archive-run': openArchive,
      'toggle-detail-tab': () => { setDetailTab(tab => tab === 'timeline' ? 'changes' : tab === 'changes' && isPtyCli ? 'terminal' : 'timeline'); },
      'toggle-raw-log': () => { if (rawAvailable) toggleRawPanel(); }
    } : {})
  };
  useKeyboardShortcuts(shortcutHandlers, { enabled: !overlayOpen, sessionOpen: Boolean(active) });
  /**
   * 帮助面板的可用性标注刻意不传 enabled。
   *
   * 运行期在浮层打开时停用整套快捷键是对的，但展示层不能共用这个判断：帮助面板自己
   * 就是浮层，一打开 overlayOpen 即为 true，于是 21 条快捷键会有 20 条被标成「当前
   * 不可用」——面板存在的意义正是告诉用户能按什么，那样它每次都在撒谎。这里只按
   * 作用域（是否打开了任务）与 handler 是否存在来判定。
   */
  const shortcutsAvailable = shortcutAvailability(shortcutHandlers, { sessionOpen: Boolean(active) });

  const paletteActions: CommandAction[] = [
    ...settingsSearchActions(larkConfig.data?.bots ?? [], destination => destination.kind === 'bot-settings' ? navigate({ route: { kind: 'overview' }, nav: 'bots', appId: destination.appId, botField: destination.field }) : openOverlay(destination), agents.data ?? []),
    { id: 'create-task', label: '创建任务', hint: agents.data?.length ? '描述目标后立即开始执行' : undefined, group: '任务', keywords: 'new task 新建 创建', shortcut: 'N', disabled: agents.isLoading, disabledReason: agents.isLoading ? '正在检测可用 Agent，稍候即可创建' : undefined, run: openCreateTask },
    { id: 'open-agent-settings', label: '打开 Agent 设置', hint: '配置执行者、模型和权限', group: 'Agent 与设置', keywords: 'agent model profile 配置 模型', run: () => openSettings('agents') },
    { id: 'open-plugin-skills', label: '打开插件与 Skills', hint: '管理已安装插件和可用技能', group: 'Agent 与设置', keywords: 'plugin plugins skill skills 插件 技能', run: () => openSettings('plugins') },
    { id: 'open-automation-settings', label: '打开自动化设置', hint: '查看任务计划与自动化入口', group: 'Agent 与设置', keywords: 'automation schedule cron 自动化 计划', run: () => openSettings('automation') },
    { id: 'go-task-center', label: '回到任务中心', hint: '查看待你处理、进行中与最近的任务', group: '导航', keywords: 'home overview 总览 首页', run: () => selectSession(undefined) },
    { id: 'open-usage', label: '查看用量与上下文', hint: '查看 token、上下文占用和费用', group: '导航', keywords: 'usage context token cost 用量 上下文 token 费用', run: () => openOverlay({ kind: 'usage', view: 'insight' }) },
    { id: 'open-decision-board', label: '打开群决策看板', hint: '进入群管理查看决策与批量回放', group: '导航', keywords: 'decision board replay 决策 看板 回放 群', run: () => { setPrimaryNav('groups'); } },
    { id: 'open-settings', label: '打开设置与接入', hint: '管理 Agent、飞书 Bot 与自动化', group: '导航', keywords: 'settings agent 设置', run: () => openSettings('agents') },
    { id: 'open-lark', label: '绑定或管理飞书 Bot', hint: '在飞书中下达任务并接收结果', group: '导航', keywords: 'lark feishu 飞书 bot', run: openLarkSetup },
    { id: 'toggle-help', label: '查看键盘快捷键', group: '帮助', keywords: 'help shortcut 快捷键 帮助', shortcut: '?', run: openHelp },
    ...(active && !active.archivedAt ? [
      { id: 'interrupt-run', label: '中断当前任务', hint: '请求停止正在执行的操作，保留已有历史记录', group: '任务', keywords: 'interrupt stop 中断', disabled: !busyStates.has(active.state), disabledReason: '当前任务没有在执行中的步骤', run: () => void act('interrupt') },
      { id: 'archive-run', label: '归档当前任务', hint: '归档后只读，需二次确认', group: '任务', keywords: 'archive 归档', run: openArchive }
    ] satisfies CommandAction[] : [])
  ];
  /**
   * 移动端导航入口现在只有一枚，在顶栏里（TopBar 的 md:hidden 汉堡）。
   *
   * 在顶栏出现之前，这里还有一枚绝对定位在 <main> 上的浮动汉堡，另一枚在
   * RunHeader 里，三处共用同一个无障碍名「打开工作台导航」。顶栏是常驻的，
   * 再留着那两枚就等于同一时刻有两个同名按钮：读屏用户听到两遍、
   * getByRole 直接抛 "found multiple elements"，而它们做的是同一件事。
   *
   * 顺带解决了浮动汉堡的老问题——它压在滚动内容上，得靠不透明底 + 边框 + 阴影
   * 才不至于和任务卡片正文糊在一起。挪进顶栏后它在自己的行里，不再需要这些补丁。
   */
  const showTabBar = mobile && !mobileNavigationOpen && route.kind !== 'not-found' && (route.kind === 'overview' || primaryNav === 'inbox' || primaryNav === 'automation' || primaryNav === 'bots' || primaryNav === 'groups' || primaryNav === 'more');
  const renderNotFound = (kind: 'page' | 'session') => <div className="relative grid min-h-0 flex-1 place-items-center overflow-auto p-6">
    <Card as="section" padding="lg" className="w-full max-w-md text-center">
      <p className="text-meta font-semibold uppercase tracking-[.12em] text-warning">{kind === 'page' ? '页面不存在' : '任务不存在'}</p>
      <h1 className="mt-2 text-heading font-semibold text-primary">{kind === 'page' ? '找不到这个页面' : '找不到这个任务'}</h1>
      <p className="mt-2 text-caption text-subtle">{kind === 'page' ? '当前链接不是有效的 Dutydeck 页面。' : '它可能已被删除，或当前链接不属于这个 Dutydeck 实例。'}</p>
      <div className="mt-5 flex justify-center"><Button variant="primary" onClick={() => selectSession(undefined)}>回到任务中心</Button></div>
    </Card>
  </div>;

  const renderBlockingFailure = () => <div className="relative grid min-h-0 flex-1 place-items-center overflow-auto p-6">
    <Card as="section" role="alert" padding="lg" className="w-full max-w-lg">
      <p className="text-meta font-semibold uppercase tracking-[.12em] text-danger">数据未就绪</p>
      <h1 className="mt-2 text-heading font-semibold text-primary">无法加载任务中心</h1>
      <p className="mt-1 text-caption text-subtle">以下关键数据加载失败。为避免把故障显示成空列表，任务内容已暂停展示。</p>
      <ul className="mt-4 space-y-2">{mainQueryFailures.map(failure => <li key={failure.label} className="rounded-md bg-danger-soft px-3 py-2 text-caption text-danger"><strong>{failure.label}</strong><span className="ml-2">{failure.message}</span></li>)}</ul>
      <Button variant="primary" className="mt-5" loading={retryingMainQueries} onClick={() => void Promise.all(mainQueryFailures.map(failure => failure.retry()))}>{retryingMainQueries ? '正在重试…' : '重新加载'}</Button>
    </Card>
  </div>;

  // 检视栏：交付证据在前；用量、记忆与配置来源是低频的只读或管理项，收在后面，不再占对话上方的位置。
  const inspectorBody = (session: Session) => <>
    <SessionDeliveryPanel key={session.id} session={session} tasks={tasks.data ?? []} summary={runSummaries[session.id]} onClose={closeInspector} presentation="inspector"/>
    <details className="mt-4"><summary className="min-h-10 cursor-pointer text-caption text-secondary">详细用量</summary><UsageHud usage={sessionUsage.data} context={taskContext} loading={sessionUsage.isLoading} error={sessionUsage.isError}/></details>
    <div className="mt-3 space-y-2"><MemoryManagementPanel key={`memory-${session.id}`} session={session}/><ConfigurationExplanationPanel key={`configuration-${session.id}`} sessionId={session.id}/></div>
  </>;

  const inboxProps = {
    items: inbox.data?.items ?? [],
    loading: inbox.isLoading,
    failed: inbox.isError,
    onRetry: () => void inbox.refetch(),
    call: api.inboxAction,
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.inbox() });
      void qc.invalidateQueries({ queryKey: queryKeys.sessions() });
      void qc.invalidateQueries({ queryKey: queryKeys.runSummaries() });
    }
  };
  const detailRail = active && primaryNav === 'tasks' ? (inspectorOpen && inspectorSideBySide ? 384 : 0) + (rawVisible && rawSideBySide ? 420 : 0) : 0;
  const createTask = createTaskAffordance({ agents: agents.data ?? [], agentsLoading: agents.isLoading, onCreate: openCreateTask, onPrepareAgents: () => openSettings('agents') });
  return <div style={{ '--sidebar-w': `${!mobile && sidebarCollapsed ? 68 : sidebarWidth}px`, '--main-inset': 'calc(var(--sidebar-w) + var(--shell-gap) * 2)', '--detail-rail': `${detailRail}px` } as React.CSSProperties} className="relative flex h-[100dvh] min-h-[100dvh] flex-col overflow-hidden bg-canvas font-sans text-primary md:bg-chrome">
    <div className="shrink-0 md:ml-main-inset md:mr-2 md:mt-2 md:overflow-hidden md:rounded-t-lg md:border md:border-b-0 md:border-default"><TopBar align={primaryNav === 'bots' || primaryNav === 'groups' ? 'full' : active && primaryNav === 'tasks' ? 'thread' : 'page'} hidden={mobileNavigationOpen} onOpenNavigation={openMobileNavigation} onGoHome={() => selectSession(undefined)} onOpenSearch={openPalette} onOpenShortcuts={openHelp} themePreference={theme.preference} themeResolved={theme.resolved} onThemeChange={theme.setPreference} instances={peerInstances.data?.instances} instance={currentInstance()} onInstanceChange={id => { if (id !== currentInstance()) window.location.assign(instanceHomePath(id)); }} showCreateTask={!active} onCreateTask={createTask.onClick} createTaskDisabled={createTask.disabled} createTaskLabel={createTask.label}/></div>
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      {mobileNavigationOpen && <button type="button" aria-label="关闭工作台导航" onClick={() => setSidebarOpen(false)} className="ui-overlay fixed inset-0 z-sticky bg-scrim backdrop-blur-[1px] md:hidden"/>}
      <SessionList open={sidebarOpen} onClose={closeSidebar} sessions={sidebarSessions} summaries={runSummaries} sessionsLoading={sessions.isLoading} agents={agents.data ?? emptyList} agentsLoading={agents.isLoading} larkBots={larkConfig.data?.bots ?? emptyList} larkBotsLoading={larkConfig.isLoading} larkListeningDisabled={larkConfig.data?.listeningDisabled ?? false} larkBotsFailed={larkConfig.isError} activeSessionId={activeSessionId} view="all" collapsed={sidebarCollapsed} onToggleCollapsed={() => setSidebarCollapsed(!sidebarCollapsed)} onSelect={selectSession} onNewSession={openCreateTask} onOpenControlCenter={() => openSettings('agents')} onOpenLarkSetup={() => openLarkSetup()} onOpenGroups={() => openOverlay({ kind: 'groups' })} onOpenSchedules={() => openOverlay({ kind: 'automation' })} onOpenUsage={() => openOverlay({ kind: 'usage' })} inboxCount={inbox.data?.items.length ?? 0} primaryNav={primaryNav} onPrimaryNavChange={setPrimaryNav} authRequired={authStatus.data?.required} organization={workspaceGroups.data?.organization} onManageWorkspaces={manageWorkspaces}/>
      {!sidebarCollapsed && <div role="separator" aria-label="调整侧栏宽度" aria-orientation="vertical" aria-valuemin={208} aria-valuemax={320} aria-valuenow={sidebarWidth} tabIndex={0} onPointerDown={resizeSidebar} onKeyDown={event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); setSidebarWidth(Math.min(320, Math.max(208, sidebarWidth + (event.key === 'ArrowRight' ? 8 : -8)))); }
        if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); setSidebarWidth(event.key === 'Home' ? 208 : 320); }
      }} style={{ left: `${sidebarWidth}px` }} className="fixed inset-y-0 z-sticky hidden w-2 -translate-x-1/2 cursor-col-resize touch-none rounded-sm hover:bg-action-soft focus-visible:bg-action-soft md:block"/>}
      <main aria-hidden={mobileNavigationOpen || undefined} inert={mobileNavigationOpen || undefined} className={`flex min-w-0 flex-1 flex-col bg-canvas ${showTabBar ? 'ui-tabbar-space' : ''} md:mb-2 md:mr-2 md:ml-main-inset md:overflow-hidden md:rounded-b-lg md:border md:border-t-0 md:border-default`}>
      {currentNode && nodeOffline && <div className="shrink-0 px-4 py-2"><Banner tone="warning">机器「{currentNode.name}」离线，正在执行的任务状态未知。下面是断线前的内容；它重新连上后会自动更新，不会重复执行。</Banner></div>}
      {route.kind !== 'not-found' && !nodeOffline && !blockingMainQueryFailures.length && staleMainQueryFailures.length > 0 && <div className="shrink-0 px-4 py-2"><Banner tone="warning" action={{ label: retryingMainQueries ? '重试中…' : '重试', busy: retryingMainQueries, onClick: () => void Promise.all(staleMainQueryFailures.map(failure => failure.retry())) }}><span className="block min-w-0 truncate" title={staleMainQueryFailures.map(failure => `${failure.label}：${failure.message}`).join('\n')}>部分数据可能不是最新：{staleMainQueryFailures.map(failure => failure.label).join('、')}</span></Banner></div>}
      {/*
        主区分派。机器人 / 群聊排在最前面：它们是用户刚点过的一级视图，
        任务列表加载失败或当前任务不存在都不该把这两块管理界面挡掉——
        「改配置」与「看任务」是两条独立的路，一条断了不该连坐另一条。
      */}
      {primaryNav === 'bots' ? <LazyBoundary fallback={<div className="grid min-h-0 flex-1 place-items-center"><Spinner label="正在打开机器人管理…"/></div>}><BotManagement selectedAppId={selectedAppId} field={location.botField} onSelectBot={selectBot} onOpenLarkSetup={openLarkSetup} onSelectGroup={selectGroup} agents={agents.data ?? []} larkListeningDisabled={larkConfig.data?.listeningDisabled ?? false}/></LazyBoundary>
      : primaryNav === 'groups' ? <LazyBoundary fallback={<div className="grid min-h-0 flex-1 place-items-center"><Spinner label="正在打开群聊管理…"/></div>}><GroupManagement selectedChatId={selectedChatId} selectedAppId={selectedAppId} onSelectGroup={selectGroup} onNavigateToBot={selectBot} agents={agents.data ?? []}/></LazyBoundary>
      : primaryNav === 'automation' ? <div className="min-h-0 flex-1 overflow-y-auto"><div className="ui-page py-6 sm:py-8"><h1 className="mb-5 text-display font-semibold">自动化</h1><LazyBoundary fallback={<Spinner label="正在读取任务自动化…"/>}><AutomationOverview agents={agents.data ?? []} capabilities={systemCapabilities.data} onOpenAgentSetup={() => openSettings('agents')} sessions={visibleSessions} summaries={runSummaries} onSelectSession={selectSession}/></LazyBoundary></div></div>
      : primaryNav === 'inbox' ? <div className="min-h-0 flex-1 overflow-y-auto"><div className="ui-page py-6 sm:py-8"><header className="mb-6"><p className="text-caption text-subtle">人的决定是执行的一部分</p><h1 className="mt-1 text-display font-semibold">待办</h1><p className="mt-1 text-body text-secondary">权限、提问和结果核对集中在这里。高风险授权只在任务卡里完成。</p></header><InboxPanel {...inboxProps} onOpen={handleSelectAttention}/></div></div>
      : primaryNav === 'more' ? <div className="min-h-0 flex-1 overflow-y-auto"><div className="ui-page py-6 sm:py-8"><header className="mb-6"><p className="text-caption text-subtle">管理与偏好</p><h1 className="mt-1 text-display font-semibold">更多</h1></header>
          <div className="overflow-hidden rounded-xl border border-default bg-surface shadow-card divide-y divide-subtle">
            <button type="button" onClick={() => setPrimaryNav('automation')} className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition-colors hover:bg-hover">
              <div className="flex items-center gap-3">
                <CalendarClock size={18} className="text-subtle"/>
                <div><div className="text-body font-medium text-primary">自动化</div><div className="text-caption text-subtle">定时任务与执行计划</div></div>
              </div>
              <ChevronRight size={16} className="text-subtle"/>
            </button>
            <button type="button" onClick={() => setPrimaryNav('bots')} className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition-colors hover:bg-hover">
              <div className="flex items-center gap-3">
                <MessagesSquare size={18} className="text-subtle"/>
                <div><div className="text-body font-medium text-primary">机器人与群聊</div><div className="text-caption text-subtle">飞书应用绑定与群协作</div></div>
              </div>
              <ChevronRight size={16} className="text-subtle"/>
            </button>
            {!experimental && <button type="button" onClick={() => setPrimaryNav('groups')} className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition-colors hover:bg-hover">
              <div className="flex items-center gap-3">
                <Users size={18} className="text-subtle"/>
                <div><div className="text-body font-medium text-primary">群聊管理</div><div className="text-caption text-subtle">群内每个 Bot 的目录与触发</div></div>
              </div>
              <ChevronRight size={16} className="text-subtle"/>
            </button>}
            <button type="button" onClick={() => openOverlay({ kind: 'usage' })} className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition-colors hover:bg-hover">
              <div className="flex items-center gap-3">
                <Coins size={18} className="text-subtle"/>
                <div><div className="text-body font-medium text-primary">用量与成本</div><div className="text-caption text-subtle">按 Bot、群、触发人汇总</div></div>
              </div>
              <ChevronRight size={16} className="text-subtle"/>
            </button>
            <button type="button" onClick={() => openSettings('agents')} className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition-colors hover:bg-hover">
              <div className="flex items-center gap-3">
                <Settings2 size={18} className="text-subtle"/>
                <div><div className="text-body font-medium text-primary">偏好与设置</div><div className="text-caption text-subtle">Agent 模型、系统提示词与安全</div></div>
              </div>
              <ChevronRight size={16} className="text-subtle"/>
            </button>
            <button type="button" onClick={openHelp} className="flex min-h-12 w-full items-center justify-between px-4 py-3 text-left transition-colors hover:bg-hover">
              <div className="flex items-center gap-3">
                <BookOpen size={18} className="text-subtle"/>
                <div><div className="text-body font-medium text-primary">快捷键与帮助</div><div className="text-caption text-subtle">全站键盘流与操作说明</div></div>
              </div>
              <ChevronRight size={16} className="text-subtle"/>
            </button>
          </div>
        </div></div>
      : route.kind === 'not-found' ? renderNotFound('page') : blockingMainQueryFailures.length ? renderBlockingFailure() : route.kind === 'session' && sessions.isPending ? <div className="grid min-h-0 flex-1 place-items-center"><Spinner label="正在加载任务…"/></div> : missingActiveSession ? renderNotFound('session') : active ? <div className="flex min-h-0 flex-1"><div className="flex min-w-0 flex-1 flex-col">
        <RunHeader session={active} summary={runSummaries[active.id]} taskPrompt={runSummaries[active.id]?.prompt} streamStatus={streamStatus} queuedTasks={queuedTasks} rawVisible={rawVisible} rawAvailable={rawAvailable} restarting={restart.isPending} onInterrupt={() => void act('interrupt')} onRestart={() => restart.mutate(active.id)} onOpenPrompt={() => setSystemPromptOpen(true)} onArchive={openArchive} onToggleRaw={toggleRawPanel} onRename={() => openRenameSession(active)} onOpenInsight={() => openOverlay({ kind: 'insight' })} onOpenTrace={() => openOverlay({ kind: 'trace' })} tools={<><RoleBoundaryBadge session={active}/>{active.source !== 'work_item' && <WorkItemsPanel session={active} agents={agents.data ?? []} onSelectSession={selectSession} control={{ open: workItemPanel?.sessionId === active.id, selectedId: workItemPanel?.sessionId === active.id ? workItemPanel.itemId : '', onOpenChange: open => setWorkItemPanel(open ? { sessionId: active.id, itemId: '' } : null), onSelectItem: itemId => setWorkItemPanel(current => current?.sessionId === active.id ? { sessionId: active.id, itemId } : current) }}/>}</>} onBack={() => selectSession(undefined)} backLabel={primaryNav === 'home' ? '返回总览' : '返回任务'} inspectorOpen={inspectorOpen} onToggleInspector={inspectorOpen ? closeInspector : openInspector} detailTab={!isPtyCli && detailTab === 'terminal' ? 'timeline' : detailTab} onDetailTabChange={setDetailTab} terminalAvailable={Boolean(isPtyCli)} density={density} onDensityChange={setDensity} startedAt={currentTurnStartedAt}/>
        {commandCatalog?.truncated && <div className="ui-thread shrink-0 py-2"><Banner tone="info">原生命令列表未完整显示；可直接输入已知命令。</Banner></div>}
        {events.isError && <div className="ui-thread shrink-0 py-2"><Banner tone="danger">历史记录加载失败：{events.error.message}<Button size="sm" variant="secondary" onClick={() => void events.refetch()}>重试加载记录</Button></Banner></div>}
        {actionError && <div className="ui-thread shrink-0 py-2"><Banner tone="danger" onDismiss={() => setActionError(undefined)}>{actionError}</Banner></div>}
        {sendFailure && sendFailure.sessionId === activeSessionId && <div className="ui-thread shrink-0 py-2"><Banner tone="danger" onDismiss={() => setSendFailure(undefined)} action={sendFailure.retry ? { label: '重试', busy: send.isPending, onClick: submit } : undefined}>{sendFailure.message}{sendFailure.retry && '可重试同一草稿；若服务端已接受，将返回原任务，不会重复执行。'}</Banner></div>}
        {isPtyCli && active.permissionMode === 'ask' && active.state === 'waiting_for_permission' && <div className="ui-thread shrink-0 py-2"><Banner tone="warning" action={{ label: '打开终端', onClick: () => setDetailTab('terminal') }}>{active.source === 'work_item' ? '此步骤终端只读。需要确认时，请在原飞书话题使用 /work terminal 查看并按提示输入。' : '此 CLI 的操作确认在终端中完成；若任务等待响应，请前往终端处理。'}</Banner></div>}
        <section className="flex min-h-0 min-w-0 flex-1 flex-col"><BackgroundWorkStatus key={`background-${active.id}`} events={eventList}/>{isPtyCli && (detailTab === 'terminal' || taskViews[active.id]?.terminalVisited) && <div hidden={detailTab !== 'terminal'} id="tabpanel-terminal" role="tabpanel" aria-labelledby="tab-terminal" tabIndex={0} className={detailTab === 'terminal' ? 'min-h-0 flex-1 py-3' : 'hidden'}><div className="ui-thread h-full overflow-hidden rounded-md bg-terminal-bg p-2"><LazyBoundary resetKey={active.id} fallback={<div className="grid h-full place-items-center"><Spinner label="终端加载中…"/></div>}><TerminalView sessionId={active.id} readOnly={active.source === 'work_item'} className="h-full"/></LazyBoundary></div></div>}<div hidden={detailTab !== 'timeline' && (isPtyCli || detailTab !== 'terminal')} id="tabpanel-timeline" role="tabpanel" aria-labelledby="tab-timeline" tabIndex={0} className={detailTab === 'timeline' || (!isPtyCli && detailTab === 'terminal') ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}><ImportedHistoryPanel key={active.id} sessionId={active.id}/><LazyBoundary resetKey={active.id} fallback={<div className="grid min-h-0 flex-1 place-items-center"><Spinner label="正在加载执行记录…"/></div>}><TimelineView sourceEvents={eventList} historyTurns={historyTurns} historyPlaces={historyPlaces} key={activeSessionId} readingScopeKey={taskReadingScopeKey(active.id)} visible={detailTab === 'timeline' || (!isPtyCli && detailTab === 'terminal')} hasOlder={events.data?.hasOlder} loadedEventCount={events.data?.events.length} activeSessionId={activeSessionId} eventsLoading={events.isLoading} onResolvePermission={active.source === 'work_item' ? undefined : resolveActivePermission} resolvingPermissionId={resolvePermission.isPending ? resolvePermission.variables?.permissionId : undefined} timeline={timeline} timelineSections={timelineSections} awaitingAnswer={awaitingAnswer} hasOngoingActivity={hasOngoingActivity} latestUserIndex={latestUserIndex} activeOutputLabel={activeOutputLabel} density={density} renderProgress={active.source !== 'work_item' ? emptyState => <WorkItemProgress emptyState={emptyState} session={active} agents={agents.data ?? []} onOpenItem={itemId => setWorkItemPanel({ sessionId: active.id, itemId })} onSelectSession={selectSession}/> : undefined} footer={<><UnknownTasksPanel session={active} tasks={tasks.data ?? []}/><PlanPanel session={active} tasks={tasks.data ?? []}/><QuotaResumeNotice session={active} tasks={tasks.data ?? []}/><VerificationSummary session={active} onOpenEvidence={openInspector}/>{active.source === 'lark' && <TurnMemoryPanel session={active}/>}</>} /></LazyBoundary></div>{(detailTab === 'changes' || taskViews[active.id]?.changesVisited) && <div hidden={detailTab !== 'changes'} id="tabpanel-changes" role="tabpanel" aria-labelledby="tab-changes" tabIndex={0} className={detailTab === 'changes' ? 'min-h-0 flex-1 overflow-auto' : 'hidden'}><LazyBoundary resetKey={active.id} fallback={<Spinner label="正在读取本轮改动…"/>}><SessionChangesPanel key={active.id} session={active} onBack={() => setDetailTab('timeline')}/></LazyBoundary></div>} {active.source === 'work_item' ? <div className="border-t border-default bg-surface px-4 py-3 text-caption text-subtle">此后台步骤由目标管理，请从原目标处理问题、授权、重试或停止。</div> : active.archivedAt ? <div className="border-t border-default bg-surface px-4 py-3 text-center text-caption text-subtle">该任务已归档，只能查看历史记录。</div> : <Composer key={`composer-${active.id}`} inputRef={composerInput} planFirst={planFirst} onPlanFirstChange={value => composerDraft.update({ planFirst: value })} state={active.state} value={prompt} references={composerReferences} sending={pendingSends > 0} mode={sendMode} queuedTasks={queuedTasks} retryQueuedEdits={retryQueuedEdits} cancellingTaskId={cancelQueued.isPending ? cancelQueued.variables?.taskId : undefined} steeringTaskId={steerQueued.isPending ? steerQueued.variables?.taskId : undefined} injectingTaskId={injectQueued.isPending ? injectQueued.variables?.taskId : undefined} steerable={steerable} blockingPermissionId={blockingPermissionId} rejectingPermission={resolvePermission.isPending} onRejectPermission={permissionId => resolvePermission.mutate({ sessionId: active.id, permissionId, approved: false })} skills={skillCatalog.data?.skills ?? []} skillCatalogStatus={{ partial: skillCatalog.data?.partial ?? false, diagnostics: skillCatalog.isError ? [{ path: active.cwd, code: 'CATALOG_UNAVAILABLE', message: skillCatalog.error.message }] : skillCatalog.data?.diagnostics ?? [] }} models={activeModels.data?.models ?? []} reasoningEfforts={activeModels.data?.reasoningEfforts ?? []} currentModel={active.model ?? activeModels.data?.defaultModel} currentReasoningEffort={active.reasoningEffort ?? activeModels.data?.defaultReasoningEffort} advertisedCommands={advertisedCommands} filePicker={Boolean(systemCapabilities.data?.filePicker)} modelReadiness={modelReadiness} switchingModel={switchModel.isPending || busyStates.has(active.state)} switchingReasoningEffort={switchReasoningEffort.isPending || busyStates.has(active.state)} refreshingModels={activeModels.isFetching || refreshModels.isPending} onChange={value => composerDraft.update({ text: value })} onReferencesChange={references => composerDraft.update({ references })} onModeChange={mode => composerDraft.update({ mode })} defaultMode={defaultSendMode} onDefaultModeChange={changeDefaultSendMode} steerUnavailable={steerUnavailable} onSubmit={submit} onInterrupt={() => void act('interrupt')} onCancelQueued={taskId => cancelQueueTask(active.id, taskId)} onEditQueued={taskId => cancelQueueTask(active.id, taskId, composerDraft.key)} onSteerQueued={taskId => steerQueued.mutate({ sessionId: active.id, taskId })} onInjectQueued={taskId => injectQueued.mutate({ sessionId: active.id, taskId })} onPickFile={async () => (await pickComposerFile.mutateAsync()).path} onModelChange={nextModel => switchModel.mutate({ sessionId: active.id, nextModel })} onReasoningEffortChange={nextReasoningEffort => switchReasoningEffort.mutate({ sessionId: active.id, nextReasoningEffort })} onRefreshModels={() => refreshModels.mutate({ agentId: active.agentId, currentModel: active.model })} session={active} onShowStatus={() => { const status = effectiveStatus(active, runSummaries[active.id]); toastStore.push({ kind: 'info', key: 'composer-status', title: `${status.label} · ${activeAgent?.name ?? active.agentId}`, description: `${sessionWorkspaceName(active)}｜${queuedTasks.length ? `待执行指令 ${queuedTasks.length} 条｜` : ''}${status.archived ? '已归档任务只读' : nextActionForState(active.state)}` }); }} onRestart={() => restart.mutate(active.id)} onCreateTask={openCreateTask} onOpenHelp={openHelp}/>}</section></div>
          {inspectorOpen && inspectorSideBySide && <aside aria-label="结果检视" className="ui-side-panel flex w-96 shrink-0 flex-col border-l border-default bg-surface"><div className="flex h-12 shrink-0 items-center border-b border-default px-4"><h2 className="text-body font-semibold">结果检视</h2><span className="ml-auto"><IconButton label="关闭结果检视" onClick={closeInspector}><X size={16}/></IconButton></span></div><div className="min-h-0 flex-1 overflow-y-auto p-4">{inspectorBody(active)}</div></aside>}
          {inspectorOpen && !inspectorSideBySide && <Dialog open onClose={closeInspector} label="结果检视" size="lg" variant={mobile ? 'sheet' : 'modal'}><Dialog.Header><h2 className="text-title font-semibold">结果检视</h2><span className="ml-auto"><IconButton label="关闭结果检视" onClick={closeInspector}><X size={16}/></IconButton></span></Dialog.Header><Dialog.Body>{inspectorBody(active)}</Dialog.Body></Dialog>}
          {rawVisible && (rawSideBySide
            ? <aside aria-label="原始日志" className="ui-side-panel flex w-[420px] shrink-0 flex-col border-l border-code-border bg-code-surface text-code-header-text"><div className="flex h-11 items-center border-b border-code-border px-3 text-caption font-medium"><Terminal size={13} className="mr-2"/>原始日志<span className="ml-auto"><IconButton label="关闭原始日志" onClick={toggleRawPanel}><PanelRightClose size={14}/></IconButton></span></div><RawHistoryContent sessionId={active.id} text={raw} events={completeRawEvents} readComplete={loadAll} loading={loadingRaw} error={rawError} retry={() => void loadAll()}/></aside>
            : <Dialog open onClose={toggleRawPanel} label="原始日志" size="lg"><Dialog.Header><Terminal size={16}/><h2 className="text-title font-semibold">原始日志</h2><span className="ml-auto"><IconButton label="关闭原始日志" onClick={toggleRawPanel}><PanelRightClose size={16}/></IconButton></span></Dialog.Header><Dialog.Body className="bg-code-surface"><RawHistoryContent sessionId={active.id} text={raw} events={completeRawEvents} readComplete={loadAll} loading={loadingRaw} error={rawError} retry={() => void loadAll()}/></Dialog.Body></Dialog>)}
        </div>
      : <WorkspaceOverview homeComposer={<HomeTaskComposer creation={taskCreation} onOpenSettings={openCreateTask}/>} mode={primaryNav === 'tasks' ? 'tasks' : 'home'} filters={primaryNav === 'home' ? { query: '', project: '' } : { query: taskFilters.query, project: taskFilters.project }} onFiltersChange={filters => updateTaskFilters(filters)} inbox={inboxProps} onSelectAttention={handleSelectAttention} onOpenChanges={(id: string) => { selectSession(id); setTaskViews(current => ({ ...current, [id]: { ...current[id], tab: 'changes', changesVisited: true, inspector: false, inspectorChosen: true } })); }} sessions={visibleSessions} summaries={runSummaries} agents={agents.data ?? []} loading={sessions.isLoading} agentsLoading={agents.isLoading} larkBots={larkConfig.data?.bots ?? []} larkBotsLoading={larkConfig.isLoading} larkListeningDisabled={larkConfig.data?.listeningDisabled ?? false} larkBotsFailed={larkConfig.isError} larkBotsRetrying={larkConfig.isFetching} onRetryLarkBots={() => void larkConfig.refetch()} view={primaryNav === 'home' ? 'all' : workbenchView} onViewChange={view => { setWorkbenchView(view); setPrimaryNav('tasks'); }} onSelect={selectSession} onBulkArchive={ids => { captureDialogOpener(); bulkArchive.reset(); setBulkArchiveIds(ids); }} onCreate={openCreateTask} onOpenAgentSetup={() => openSettings('agents')} onOpenLarkSetup={() => openLarkSetup('new')} onManageBots={() => setPrimaryNav('bots')}/>}
    </main>
    </div>
    {showTabBar && <MobileTabBar current={primaryNav} onNavigate={setPrimaryNav} inboxCount={inbox.data?.items.length ?? 0}/>}
    {newOpen && <NewSessionDialog open creation={taskCreation} onClose={() => setNewOpen(false)} onOpenAgentSetup={() => { setNewOpen(false); openSettings('agents'); }} onImport={() => { setNewOpen(false); setImportOpen(true); }} agents={agents.data ?? []} capabilities={systemCapabilities.data}/>}
    {importOpen && <ImportSessionModal onClose={() => setImportOpen(false)} onOpenSession={id => { setImportOpen(false); selectSession(id); }}/>}
    <OverlayHost location={navigation} agents={agents.data ?? []} larkConfig={larkConfig}
      capabilities={systemCapabilities.data} authRequired={authStatus.data?.required}
      visibleSessions={visibleSessions} runSummaries={runSummaries}
      applySessionSelection={applySessionSelection} openCreateTaskForAgent={openCreateTaskForAgent}
      trace={traceOpen && active ? { session: active, agent: activeAgent, events: completeRawEvents ?? eventList,
        loading: loadingRaw || events.isPending, error: rawError ?? (events.error instanceof Error ? events.error.message : undefined),
        historyLoaded: Boolean(completeRawEvents), streamStatus, onRetry: () => void loadAll() } : undefined}
      workspaceGroupsOpen={workspaceGroupsOpen} closeWorkspaceGroups={() => setWorkspaceGroupsOpen(false)} workspaceGroups={workspaceGroups}/>
    <ConfirmDialog open={Boolean(archiveConfirm && archiveConfirm.id === active?.id)} tone="danger" title="归档此任务？" description={`「${archiveConfirm?.name}」归档后将变为只读且无法恢复，历史指令和执行记录会继续保留。`} confirmLabel="确认归档" busy={archive.isPending} error={archive.error?.message} onCancel={() => { if (!archive.isPending) setArchiveConfirm(undefined); }} onConfirm={() => { if (archiveConfirm && archiveConfirm.id === active?.id) archive.mutate(archiveConfirm.id); }}/>
    <ConfirmDialog open={bulkArchiveIds.length > 0} tone="danger" title={`清理所选的 ${bulkArchiveIds.length} 个任务？`} description="所选任务将归档为只读且无法恢复；正在执行的任务会停止，排队指令会取消。历史指令和执行记录会保留，可在「已归档」中查看。" confirmLabel={bulkArchive.data?.failures.length ? '重试失败项' : '确认清理'} busy={bulkArchive.isPending} error={bulkArchive.data?.failures.length ? `${bulkArchive.data.failures.length} 个任务未清理。首个错误：${bulkArchive.data.failures[0].message}` : undefined} onCancel={() => { if (!bulkArchive.isPending) setBulkArchiveIds([]); }} onConfirm={() => { if (bulkArchiveIds.length && !bulkArchive.isPending) bulkArchive.mutate(bulkArchiveIds); }}/>
    <SystemPromptModal open={systemPromptOpen} session={active} onClose={() => setSystemPromptOpen(false)}/>
    <SessionNameModal open={Boolean(renameSession)} session={renameSession} onClose={() => setRenameSession(null)}/>
    <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} sessions={visibleSessions} summaries={runSummaries} agents={agents.data ?? []} actions={paletteActions} onSelectSession={selectSession}/>
    <ShortcutHelpSheet open={helpOpen} onClose={() => setHelpOpen(false)} available={shortcutsAvailable}/>
    <ToastViewport/>
  </div>;
}
