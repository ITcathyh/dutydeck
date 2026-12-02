import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BrainCircuit, Check, ChevronDown, CircleStop, ClipboardList, File, FolderOpen, Gauge, ListEnd, MessageSquarePlus, Plus, RefreshCw, Send, Sparkles, Square, TriangleAlert, X, Zap } from 'lucide-react';
import type { AgentModel, Session, SkillReference, Task } from '../api';
import { replaceSlashQuery, slashQuery, type ComposerReference, type ModelReadiness } from './composer-utils';
import { composerCapabilities, mergeComposerCommands, type ComposerCommandAction } from './composer-commands';
import { imeCompositionHandlers, isImeKey } from '../lib/ime';
import { Badge, Banner, Button, IconButton, Input, Popover, Spinner, usePopoverTrigger } from '../ui/primitives';
import { busyStates } from '../sessions/status';

export type SendMode = 'queue' | 'interrupt' | 'steer';
type ComposerPanel = 'commands' | 'file' | 'models' | 'reasoning' | undefined;
/** 面板里一行命令。available=false 时仍然列出，但禁用并显示 unavailableReason。 */
type VisibleCommand = { name: string; description: string; action: ComposerCommandAction; available: boolean; aliases: string[]; unavailableReason?: string };

/*
  面板触发按钮的共同外形。三颗按钮（斜杠菜单 / 模型 / 思考深度）都必须自报
  aria-expanded 与 aria-haspopup，否则读屏用户完全不知道它们会展开一个面板。

  这里刻意用原生 <button> 而不是 IconButton 原语：IconButton 的 props 形状已冻结
  为 { label, size, tone, disabled, onClick, children }，不透传其余属性，挂不上
  aria-expanded / aria-haspopup。见文末报告里给负责人的原语 API 缺口备注。
*/
const panelTriggerClass = 'flex h-10 min-w-0 items-center gap-1.5 rounded-md px-2 text-caption text-subtle transition-colors duration-fast ease-out hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring';

function useAutoResizeTextarea(value: string, ref: RefObject<HTMLTextAreaElement | null>) {
  useLayoutEffect(() => {
    const textarea = ref.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.min(192, Math.max(64, textarea.scrollHeight))}px`;
  }, [value, ref]);
}

function NowStatusStrip({ state, blockingPermissionId }: { state: Session['state']; blockingPermissionId?: string }) {
  const isAttention = state === 'waiting_for_permission' || Boolean(blockingPermissionId);
  const isBusy = busyStates.has(state);
  const isQueued = state === 'queued';
  const isStopped = state === 'interrupted' || state === 'cancelled';
  const isFailed = state === 'failed';

  if (!isAttention && !isBusy && !isQueued && !isStopped && !isFailed) return null;

  const scrollToDecision = () => {
    const card = document.querySelector('[aria-label="权限审批"], [data-decision]');
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const focusable = card.querySelector<HTMLElement>('input[type="checkbox"], button');
      focusable?.focus();
    }
  };

  const scrollToProcess = () => {
    const processEl = document.querySelector('details.reasoning, [data-timeline-event]');
    if (processEl) {
      processEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  if (isAttention) {
    return <div role="status" className="mx-4 mb-2 flex items-center gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-caption text-warning shadow-sm">
      <TriangleAlert size={14} className="shrink-0 text-warning" aria-hidden="true"/>
      <strong className="text-primary">等你审批</strong>
      <span className="min-w-0 flex-1 truncate text-secondary">后续步骤暂停，直到你完成操作授权。</span>
      <button type="button" onClick={scrollToDecision} className="inline-flex h-7 shrink-0 items-center gap-1 rounded bg-surface px-2.5 font-medium text-primary shadow-sm hover:bg-hover">
        去处理
      </button>
    </div>;
  }

  if (isBusy) {
    return <div role="status" className="mx-4 mb-2 flex items-center gap-2 rounded-lg border border-default bg-muted px-3 py-2 text-caption text-secondary shadow-sm">
      <span className="shrink-0 text-info-solid"><Spinner/></span>
      <strong className="text-primary">执行中</strong>
      <span className="min-w-0 flex-1 truncate text-subtle">Agent 正在推进当前步骤</span>
      <button type="button" onClick={scrollToProcess} className="inline-flex h-7 shrink-0 items-center rounded px-2 font-medium text-action hover:bg-hover">
        查看过程
      </button>
    </div>;
  }

  if (isQueued) {
    return <div role="status" className="mx-4 mb-2 flex items-center gap-2 rounded-lg border border-queued-border bg-queued-soft px-3 py-2 text-caption text-queued shadow-sm">
      <span className="h-2 w-2 shrink-0 rounded-full bg-queued-solid"/>
      <strong>排队中</strong>
      <span className="min-w-0 flex-1 truncate">等待执行资源</span>
    </div>;
  }

  if (isStopped || isFailed) {
    return <div role="status" className="mx-4 mb-2 flex items-center gap-2 rounded-lg border border-default bg-surface px-3 py-2 text-caption text-subtle shadow-sm">
      <CircleStop size={14} className={isFailed ? 'text-danger shrink-0' : 'text-subtle shrink-0'} aria-hidden="true"/>
      <strong className={isFailed ? 'text-danger' : 'text-primary'}>{isFailed ? '已失败' : '已中断'}</strong>
      <span className="min-w-0 flex-1 truncate">{isFailed ? '任务执行失败，已有改动保留，不会自动重试。' : '任务已中断，已有改动保留。'}</span>
    </div>;
  }

  return null;
}

function QueuedTasks({ tasks, cancellingTaskId, steeringTaskId, injectingTaskId, blockingPermissionId, rejectingPermission, onCancel, onEdit, onSteer, onInject, onRejectPermission }: { tasks: Task[]; cancellingTaskId?: string; steeringTaskId?: string; injectingTaskId?: string; blockingPermissionId?: string; rejectingPermission?: boolean; onCancel(id: string): void; onEdit?(id: string): void; onSteer(id: string): void; onInject?(id: string): void; onRejectPermission?(permissionId: string): void }) {
  if (!tasks.length) return null;
  const frozen = Boolean(cancellingTaskId) || Boolean(steeringTaskId) || Boolean(injectingTaskId);
  // 当前一轮停在审批上时，排队的指令都要等它；这里给一个直接拒绝的入口，免得回到时间线里找那张审批卡。
  const blocked = Boolean(blockingPermissionId);
  return <div className="mx-4 overflow-hidden rounded-t-xl border border-b-0 border-queued-border bg-queued-soft shadow-card backdrop-blur">
    <div className="flex items-center gap-2 border-b border-queued-border px-3.5 py-2 text-caption font-semibold text-queued">
      <ListEnd size={13}/>
      <span>待执行指令</span>
      <Badge tone="queued" variant="outline">{tasks.length}</Badge>
      <span className="ml-auto text-caption font-normal text-queued">{blocked ? '被审批阻塞，当前审批处理后依次执行' : '当前任务完成后依次执行'}</span>
      {blocked && onRejectPermission && <Button size="md" variant="ghost" loading={rejectingPermission} onClick={() => onRejectPermission(blockingPermissionId!)}>拒绝这条审批</Button>}
    </div>
    <p className="px-3.5 pt-2 text-caption text-queued">打断会停止正在进行的操作，再执行所选指令；已有改动保留。</p>
    <div className="max-h-32 overflow-y-auto">{tasks.map((task, index) => <div key={task.id || `pending-${index}`} className="group flex flex-wrap items-center gap-2 px-3.5 py-1.5 text-caption text-secondary hover:bg-hover">
      <span className="min-w-0 basis-full truncate sm:flex-1 sm:basis-auto">{task.prompt}</span>
      <span className="shrink-0 text-caption text-subtle">{blocked ? '被审批阻塞' : '排队中'}</span>
      {onEdit && task.canEditQueued !== false && <Button size="md" variant="ghost" disabled={frozen || !task.id} onClick={() => onEdit(task.id)}>编辑</Button>}
      {/* 「立即插话」把这条送进正在执行的那一轮，不打断它；Agent 不支持时这条仍在排队。 */}
      {onInject && <Button size="md" variant="ghost" disabled={frozen} onClick={() => onInject(task.id)}>{injectingTaskId === task.id ? '正在插话' : '立即插话'}</Button>}
      {/* 「打断当前任务并执行」会掐掉正在跑的那一步，属于契约 §9 的主要交互：40px，不走 sm 豁免。 */}
      <Button size="md" variant="ghost" disabled={frozen} onClick={() => onSteer(task.id)}>{steeringTaskId === task.id ? '正在打断' : '打断当前任务并执行'}</Button>
      <IconButton label={`取消排队：${task.prompt}`} disabled={frozen} onClick={() => onCancel(task.id)}><X size={14}/></IconButton>
    </div>)}</div>
  </div>;
}

function CommandPanel({ commands, skills, onChoose, onPickSkill }: { commands: VisibleCommand[]; skills: SkillReference[]; onChoose(command: VisibleCommand): void; onPickSkill(skill: SkillReference): void }) {
  return <div className="max-h-80 overflow-y-auto">
    <div className="px-2.5 pb-1.5 pt-1 text-caption font-semibold text-subtle">命令</div>
    {/*
      DOM 形状受测试约束：命令名必须是「button > span > span:first-child」。
      Composer.dom.test.tsx 的 commandButton() 用这条选择器按命令名精确取按钮，
      避免撞到描述文本里的同名字样。重排这层嵌套会让那组用例静默抓错元素。
    */}
    {commands.map(command => <button
      key={command.name}
      type="button"
      disabled={!command.available}
      aria-disabled={command.available ? undefined : true}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onChoose(command)}
      className={`flex min-h-10 w-full items-center gap-3 rounded-md px-2.5 py-2 text-left ${command.available ? 'hover:bg-hover' : 'cursor-not-allowed opacity-60'}`}
    >
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-sm bg-muted font-mono text-body text-secondary">/</span>
      <span className="min-w-0">
        <span className="block text-body font-medium text-primary">/{command.name}</span>
        <span className={`block truncate text-caption ${command.available ? 'text-subtle' : 'text-warning'}`}>{command.available ? command.description : command.unavailableReason ?? command.description}</span>
      </span>
    </button>)}
    {skills.length > 0 && <div className="mx-2 mt-1 border-t border-subtle px-0.5 pb-1 pt-2 text-caption font-semibold text-subtle">Skills</div>}
    {skills.map(skill => <button
      key={skill.path}
      type="button"
      onMouseDown={event => event.preventDefault()}
      onClick={() => onPickSkill(skill)}
      className="flex min-h-10 w-full items-center gap-3 rounded-md px-2.5 py-2 text-left hover:bg-hover"
    >
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-sm bg-warning-soft text-warning"><Sparkles size={13}/></span>
      <span className="min-w-0">
        <span className="block text-body font-medium text-primary">{skill.name}</span>
        <span className="block truncate text-caption text-subtle">{skill.source === 'workspace' ? '项目' : skill.source === 'plugin' ? '插件' : '个人'} · {skill.path}</span>
      </span>
    </button>)}
    {/*
      下拉里的「一行都没匹配上」不是 EmptyState 那种空态：EmptyState 是 icon + 标题 +
      描述 + CTA 的整块引导（py-10），塞进一个下拉里会把面板撑成两倍高。这里保持一行文本。
    */}
    {!commands.length && !skills.length && <div className="px-3 py-5 text-center text-caption text-subtle">没有匹配项</div>}
  </div>;
}

function FilePanel({ filePath, filePicker, onFilePathChange, onPickFile, onConfirm }: { filePath: string; filePicker: boolean; onFilePathChange(value: string): void; onPickFile(): void; onConfirm(): void }) {
  return <div className="p-3">
    <div className="text-body font-semibold text-primary">引用本地文件</div>
    <p className="mt-1 text-caption text-subtle">输入绝对路径，Agent 将从本机工作区读取该文件。</p>
    <div className="mt-3 flex gap-2">
      <Input
        autoFocus
        {...imeCompositionHandlers}
        aria-label="本地文件路径"
        value={filePath}
        onChange={event => onFilePathChange(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !isImeKey(event)) { event.preventDefault(); onConfirm(); } }}
        placeholder="/Users/name/project/file.ts"
        className="min-w-0 flex-1 font-mono"
      />
      {filePicker && <IconButton label="选择本地文件" size="md" onClick={onPickFile}><FolderOpen size={15}/></IconButton>}
      <Button variant="secondary" tone="inverse" disabled={!filePath.trim()} onClick={onConfirm}>引用</Button>
    </div>
  </div>;
}

function ModelsPanel({ models, currentModel, switching, refreshing, modelReadiness, search, onSearch, onPick, onRefresh }: { models: AgentModel[]; currentModel?: string; switching: boolean; refreshing: boolean; modelReadiness: ModelReadiness; search: string; onSearch(value: string): void; onPick(id: string): void; onRefresh(): void }) {
  const searchable = models.length > 8;
  const query = searchable ? search.trim().toLowerCase() : '';
  const filtered = query ? models.filter(model => model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query)) : models;
  return <div>
    <div className="flex items-center gap-2 border-b border-subtle px-3 py-2">
      <Gauge size={13} className="text-subtle"/>
      <span className="text-body font-semibold text-primary">切换模型</span>
      {/* Spinner 带 label 时自带 role=status aria-live=polite：读屏用户看不到转圈，只有播报能告诉他「还在刷」。 */}
      <span className="ml-auto">{refreshing
        ? <Spinner size="sm" label="正在刷新…"/>
        : <IconButton label="刷新模型列表" onClick={onRefresh}><RefreshCw size={14}/></IconButton>}</span>
    </div>
    {searchable && <div className="px-2.5 pt-2">
      <Input autoFocus type="search" aria-label="搜索模型" placeholder="搜索模型名称或 ID" value={search}
        {...imeCompositionHandlers}
        onChange={event => onSearch(event.target.value)}
        onKeyDown={event => {
          if (isImeKey(event)) { if (event.key === 'Escape') event.stopPropagation(); return; }
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const first = filtered.find(model => model.id !== currentModel);
          if (!switching && first) onPick(first.id);
        }}/>
    </div>}
    <div className="max-h-72 overflow-y-auto p-1.5">
      {filtered.map(model => <button
        key={model.id}
        type="button"
        disabled={switching || model.id === currentModel}
        onClick={() => onPick(model.id)}
        className="flex min-h-10 w-full items-center rounded-md px-2.5 py-2 text-left text-body text-secondary hover:bg-hover disabled:opacity-55"
      >
        <span className="w-5">{model.id === currentModel && <Check size={13}/>}</span>
        <span className="min-w-0 flex-1 truncate">{model.name}</span>
        {model.name !== model.id && <span className="ml-3 max-w-[48%] truncate font-mono text-meta text-subtle">{model.id}</span>}
      </button>)}
      {models.length > 0 && !filtered.length && <p className="px-3 py-5 text-center text-caption text-subtle">没有匹配的模型</p>}
      {!models.length && <div className="p-1.5">{modelReadiness.kind === 'blocked'
        ? <Banner tone="danger">{modelReadiness.reason}</Banner>
        : <p className="px-3 py-5 text-center text-caption text-subtle">{modelReadiness.kind === 'ready' ? 'Agent 未提供可切换模型' : modelReadiness.reason}</p>}</div>}
    </div>
  </div>;
}

function ReasoningPanel({ efforts, current, switching, onPick }: { efforts: AgentModel[]; current?: string; switching: boolean; onPick(id: string): void }) {
  return <div>
    <div className="flex items-center gap-2 border-b border-subtle px-3 py-2.5">
      <BrainCircuit size={13} className="text-subtle"/>
      <span className="text-body font-semibold text-primary">思考深度</span>
    </div>
    <div className="max-h-72 overflow-y-auto p-1.5">
      {efforts.map(effort => <button
        key={effort.id}
        type="button"
        disabled={switching || effort.id === current}
        onClick={() => onPick(effort.id)}
        className="flex min-h-10 w-full items-center rounded-md px-2.5 py-2 text-left text-body text-secondary hover:bg-hover disabled:opacity-55"
      >
        <span className="w-5">{effort.id === current && <Check size={13}/>}</span>
        <span className="min-w-0 flex-1 truncate">{effort.name}</span>
      </button>)}
      {!efforts.length && <p className="px-3 py-6 text-center text-caption text-subtle">当前模型未提供思考深度选项</p>}
    </div>
  </div>;
}

function ReferenceChips({ references, onChange }: { references: ComposerReference[]; onChange(next: ComposerReference[]): void }) {
  if (!references.length) return null;
  return <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-1.5 pt-1">{references.map(reference => <span key={reference.id} className="flex max-w-full items-center gap-1 rounded-sm border border-default bg-muted py-0.5 pl-2 text-caption text-secondary">
    {reference.kind === 'file' ? <File size={12}/> : <Sparkles size={12}/>}
    <span className="truncate font-mono">/{reference.kind === 'skill' ? 'skills' : 'file'} {reference.label}</span>
    <IconButton label={`移除引用 ${reference.label}`} onClick={() => onChange(references.filter(item => item.id !== reference.id))}><X size={13}/></IconButton>
  </span>)}</div>;
}

export function Composer({ planFirst = false, onPlanFirstChange, state, session, value, references, sending, mode, queuedTasks, retryQueuedEdits = [], cancellingTaskId, steeringTaskId, injectingTaskId, steerable, blockingPermissionId, rejectingPermission, onRejectPermission, skills, skillCatalogStatus, models, reasoningEfforts, currentModel, currentReasoningEffort, advertisedCommands, filePicker, modelReadiness, switchingModel, switchingReasoningEffort, refreshingModels, onChange, onReferencesChange, onModeChange, onSubmit, onInterrupt, onCancelQueued, onEditQueued, onSteerQueued, onInjectQueued, onPickFile, onModelChange, onReasoningEffortChange, onRefreshModels, onShowStatus, onRestart, onCreateTask, onOpenHelp, inputRef }: {
  state: string; session?: Pick<Session, 'state' | 'archivedAt' | 'source'>; value: string; references: ComposerReference[]; sending: boolean; mode: SendMode; queuedTasks: Task[]; retryQueuedEdits?: Task[]; cancellingTaskId?: string; steeringTaskId?: string;
  /** 先出计划：打开时这条消息让 Agent 只调研出计划，批准后才执行。未传 onPlanFirstChange 时不显示开关。 */
  planFirst?: boolean; onPlanFirstChange?(value: boolean): void;
  /** 当前 Agent 可能支持插话（ACP）；为假时不提供「插话」。 */
  injectingTaskId?: string; steerable?: boolean; onInjectQueued?(taskId: string): void;
  /** 当前一轮停在这条审批上：排队指令标为被审批阻塞，并可直接拒绝它。 */
  blockingPermissionId?: string; rejectingPermission?: boolean; onRejectPermission?(permissionId: string): void;
  skillCatalogStatus?: { partial: boolean; diagnostics: Array<{ path: string; code: string; message: string }> };
  skills: SkillReference[]; models: AgentModel[]; reasoningEfforts: AgentModel[]; currentModel?: string; currentReasoningEffort?: string; advertisedCommands: Array<{ name: string; description: string }>; filePicker: boolean; modelReadiness: ModelReadiness; switchingModel: boolean; switchingReasoningEffort: boolean; refreshingModels: boolean;
  onChange(value: string): void; onReferencesChange(value: ComposerReference[]): void; onModeChange(mode: SendMode): void; onSubmit(): void; onInterrupt(): void; onCancelQueued(taskId: string): void; onSteerQueued(taskId: string): void; onPickFile(): Promise<string | undefined>; onModelChange(model: string): void; onReasoningEffortChange(reasoningEffort: string): void; onRefreshModels(): void;
  onEditQueued?(taskId: string): void; inputRef?: RefObject<HTMLTextAreaElement | null>;
  // 命令注册表驱动的动作。未传时对应命令不出现在面板里（见 commands 的 filter）。
  onShowStatus?(): void; onRestart?(): void; onCreateTask?(): void; onOpenHelp?(): void;
}) {
  const [panel, setPanel] = useState<ComposerPanel>();
  const [modelSearch, setModelSearch] = useState('');
  const [filePath, setFilePath] = useState('');
  const [modeOpen, setModeOpen] = useState(false);
  // 斜杠查询会自动弹出命令面板。用户显式收起（Escape / 点外部）后必须记住这一次已经收起过，
  // 否则关不掉：commandPanel 是从 query 推导出来的，onClose 无处落笔，下一帧照样为 true。
  const [slashDismissed, setSlashDismissed] = useState(false);
  const localTextarea = useRef<HTMLTextAreaElement>(null);
  const textarea = inputRef ?? localTextarea;
  useAutoResizeTextarea(value, textarea);
  // 四个上方面板共用 Composer 外壳作锚点：它们本来就渲染在同一处、同一宽度。
  // 锚点包住 textarea 是刻意的——否则「输入 / 弹出面板后点一下输入框」会被 Popover 的
  // 外部点击判成关闭。
  const shell = useRef<HTMLDivElement>(null);
  const modeAnchor = useRef<HTMLButtonElement>(null);

  const busy = busyStates.has(state);
  const blockedPlan = planFirst && session?.source === 'lark';
  const canSend = !blockedPlan && modelReadiness.kind === 'ready' && (value.trim().length > 0 || references.length > 0) && !sending && !['starting', 'interrupting', 'stopped', 'failed'].includes(state);
  const modelLabel = modelReadiness.kind === 'ready' ? currentModel || '默认模型' : modelReadiness.label;
  const sendLabel = modelReadiness.kind === 'ready' ? busy ? mode === 'interrupt' ? '停止当前执行并发送' : mode === 'steer' && steerable ? '立即插话' : '加入队列' : '发送消息' : modelReadiness.reason;
  const query = slashQuery(value, textarea.current?.selectionStart ?? value.length);
  // 命令表来自 composer-commands.ts 的单一注册表，与飞书那份共享同一套设计模式：
  // 真实能力支撑 + 诚实门控。没有对应回调的动作型命令直接不列出，避免点了没反应。
  const commands = useMemo<VisibleCommand[]>(() => {
    const capabilities = composerCapabilities({ session, queuedCount: queuedTasks.length, models: models.length, reasoningEfforts: reasoningEfforts.length });
    const handlers: Partial<Record<ComposerCommandAction, unknown>> = { status: onShowStatus, restart: onRestart, new: onCreateTask, help: onOpenHelp };
    return mergeComposerCommands(advertisedCommands, capabilities)
      .filter(command => !(command.action in handlers) || Boolean(handlers[command.action]))
      .map(command => ({ name: command.name, description: command.description, action: command.action, available: command.available, aliases: command.aliases ?? [], ...(command.unavailableReason ? { unavailableReason: command.unavailableReason } : {}) }));
  }, [advertisedCommands, models.length, onCreateTask, onOpenHelp, onRestart, onShowStatus, queuedTasks.length, reasoningEfforts.length, session]);
  // 别名也参与过滤：输入 /stop 必须能找到 cancel，否则别名等于不存在。
  const visibleCommands = commands.filter(command => query === undefined || command.name.toLowerCase().includes(query) || command.aliases.some(alias => alias.toLowerCase().includes(query)) || command.description.toLowerCase().includes(query));
  const visibleSkills = skills.filter(skill => query === undefined || skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query));
  const commandPanel = panel === 'commands' || (query !== undefined && panel === undefined && !slashDismissed);

  // 斜杠查询消失（清空输入、把 / 删掉）时解除「已收起」记忆，下次再打 / 还要能自动弹。
  useEffect(() => { if (query === undefined) setSlashDismissed(false); }, [query]);
  /*
    缺陷修复：发送模式菜单曾是幽灵浮层。触发按钮的渲染条件是 `busy && value.trim()`，
    输入一清空按钮就消失，菜单却留在屏幕上，既点不到触发器也没有外部点击 / Escape 监听。
    这里两道都上：open 直接与触发器可见性挂钩（菜单不可能比按钮活得久），
    同时把 modeOpen 状态收回来，免得下次按钮出现时菜单自己弹开。
  */
  const modeTriggerVisible = busy && Boolean(value.trim());
  useEffect(() => { if (!modeTriggerVisible) setModeOpen(false); }, [modeTriggerVisible]);

  useEffect(() => { if (mode === 'steer' && !steerable) onModeChange('queue'); }, [mode, onModeChange, steerable]);

  const slashTrigger = usePopoverTrigger(commandPanel, 'menu');
  const modelsTrigger = usePopoverTrigger(panel === 'models', 'listbox');
  const reasoningTrigger = usePopoverTrigger(panel === 'reasoning', 'listbox');
  const modeTrigger = usePopoverTrigger(modeOpen && modeTriggerVisible, 'menu');

  const closePanel = () => { setPanel(undefined); setSlashDismissed(true); };
  const openModels = () => { setModelSearch(''); setPanel('models'); };
  const removeSlash = () => onChange(replaceSlashQuery(value, '', textarea.current?.selectionStart ?? value.length));
  const chooseCommand = (command: VisibleCommand) => {
    // 不可用的命令仍然列在面板里（消失会让用户以为自己记错了），但点不动。
    if (!command.available) return;
    if (command.action === 'insert') {
      onChange(replaceSlashQuery(value, `/${command.name} `, textarea.current?.selectionStart ?? value.length));
      setPanel(undefined);
      requestAnimationFrame(() => textarea.current?.focus());
      return;
    }
    removeSlash();
    if (command.action === 'model') { openModels(); return; }
    if (command.action === 'file' || command.action === 'reasoning') { setPanel(command.action); return; }
    // 直接执行型命令：清掉斜杠、收起面板，动作交给上层回调。
    setPanel(undefined);
    if (command.action === 'cancel') { queuedTasks.length && !busy ? onCancelQueued(queuedTasks[queuedTasks.length - 1]!.id) : onInterrupt(); return; }
    if (command.action === 'status') { onShowStatus?.(); return; }
    if (command.action === 'restart') { onRestart?.(); return; }
    if (command.action === 'new') { onCreateTask?.(); return; }
    if (command.action === 'help') onOpenHelp?.();
  };
  const addReference = (kind: ComposerReference['kind'], label: string, referenceValue: string) => {
    const normalized = referenceValue.trim();
    if (!normalized || references.some(reference => reference.kind === kind && reference.value === normalized)) return;
    onReferencesChange([...references, { id: `${kind}-${normalized}`, kind, label, value: normalized }]);
    setPanel(undefined); setFilePath('');
    requestAnimationFrame(() => textarea.current?.focus());
  };
  const keyboard = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // IME 组字保护：中文输入法确认候选词时也会发 Enter。
    if (isImeKey(event)) return;
    if (event.key === 'Escape' && panel !== 'models' && (panel || query !== undefined)) { event.preventDefault(); closePanel(); return; }
    // Enter 落到第一个**可用**命令上：落到禁用项会让人以为按键失灵。
    if (event.key === 'Enter' && !event.shiftKey && commandPanel && (visibleCommands.some(command => command.available) || visibleSkills[0])) {
      event.preventDefault();
      const firstAvailable = visibleCommands.find(command => command.available);
      if (firstAvailable) chooseCommand(firstAvailable);
      else { removeSlash(); addReference('skill', visibleSkills[0]!.name, visibleSkills[0]!.path); }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (canSend) onSubmit(); }
  };
  const openPicker = async () => { const path = await onPickFile(); if (path) setFilePath(path); };
  const confirmFile = () => addReference('file', filePath.split('/').at(-1) || filePath, filePath);

  return <div className="bg-gradient-to-t from-canvas via-canvas to-transparent ui-composer-dock pt-7"><div className="ui-thread">
    {blockedPlan && <div role="alert" className="mb-2 text-caption text-secondary">这份草稿选择了先出计划。飞书会话请在飞书发送 /plan；如需直接执行，<button type="button" className="text-action underline" onClick={() => onPlanFirstChange?.(false)}>改为普通消息</button>。</div>}
    <NowStatusStrip state={state} blockingPermissionId={blockingPermissionId}/>
    {onEditQueued && retryQueuedEdits.map(task => <div key={task.id} className="mx-4 flex items-center gap-2 rounded-md border border-default bg-surface px-3.5 py-1.5 text-caption text-secondary">
      <span className="min-w-0 flex-1 truncate">{task.prompt}</span>
      <Button size="md" variant="ghost" disabled={Boolean(cancellingTaskId || steeringTaskId || injectingTaskId)} onClick={() => onEditQueued(task.id)}>编辑</Button>
    </div>)}
    <QueuedTasks tasks={queuedTasks} cancellingTaskId={cancellingTaskId} steeringTaskId={steeringTaskId} injectingTaskId={injectingTaskId} blockingPermissionId={blockingPermissionId} rejectingPermission={rejectingPermission} onCancel={onCancelQueued} onEdit={onEditQueued} onSteer={onSteerQueued} onInject={steerable && busy ? onInjectQueued : undefined} onRejectPermission={onRejectPermission}/>

    <div ref={shell} className={`relative rounded-xl border border-default bg-surface p-2 shadow-panel ring-1 ring-inset ring-subtle backdrop-blur-sm transition-[transform,border-color,box-shadow,background-color] duration-normal ease-out focus-within:-translate-y-0.5 focus-within:border-action focus-within:bg-raised ${queuedTasks.length ? 'rounded-t-md' : ''}`}>
      {/*
        5 个面板全部走 Popover 原语：portal 到 body（面板原先锚在 overflow-hidden 的
        输入框壳里，各自手写 z-index），并统一拿到外部点击关闭 + Escape 关闭 + 焦点归还。
      */}
      <Popover open={commandPanel} onClose={closePanel} anchor={shell} placement="top-start" width="anchor">
        {skillCatalogStatus && (skillCatalogStatus.partial || skillCatalogStatus.diagnostics.length > 0) && <div role="status" className="max-h-32 overflow-y-auto px-3 py-2 text-caption text-warning">
          {skillCatalogStatus.partial ? 'Skill 清单未完整，名称查找不可用；可指定完整路径。' : '部分 Skill 不可用，其他条目仍可选择。'}
          {skillCatalogStatus.diagnostics.map((item, index) => <div key={`${item.path}:${index}`}>{item.path}：{item.message}</div>)}
        </div>}
        <CommandPanel
          commands={visibleCommands}
          skills={visibleSkills}
          onChoose={chooseCommand}
          onPickSkill={skill => { removeSlash(); addReference('skill', skill.name, skill.path); }}
        />
      </Popover>

      <Popover open={panel === 'file'} onClose={closePanel} anchor={shell} placement="top-start" width="anchor">
        <FilePanel filePath={filePath} filePicker={filePicker} onFilePathChange={setFilePath} onPickFile={() => void openPicker()} onConfirm={confirmFile}/>
      </Popover>

      <Popover open={panel === 'models'} onClose={closePanel} onEscape={() => {
        if (models.length <= 8 || !modelSearch) return false;
        setModelSearch('');
        return true;
      }} anchor={shell} placement="top-start" width="anchor">
        <ModelsPanel
          models={models}
          currentModel={currentModel}
          switching={switchingModel}
          refreshing={refreshingModels}
          modelReadiness={modelReadiness}
          search={modelSearch}
          onSearch={setModelSearch}
          onPick={id => { onModelChange(id); setPanel(undefined); }}
          onRefresh={onRefreshModels}
        />
      </Popover>

      <Popover open={panel === 'reasoning'} onClose={closePanel} anchor={shell} placement="top-start" width="anchor">
        <ReasoningPanel
          efforts={reasoningEfforts}
          current={currentReasoningEffort}
          switching={switchingReasoningEffort}
          onPick={id => { onReasoningEffortChange(id); setPanel(undefined); }}
        />
      </Popover>

      <ReferenceChips references={references} onChange={onReferencesChange}/>

      {busy && <p className={`px-2.5 py-1 text-caption ${mode === 'interrupt' ? 'text-warning' : 'text-subtle'}`}>{mode === 'interrupt' ? '将停止当前执行并发送这条指令；正在进行的操作会被打断，已有改动保留。' : mode === 'steer' && steerable ? '补充给当前这一轮；不会停止当前执行。' : '本轮完成后，按队列顺序执行。'}</p>}
      <textarea
        ref={textarea}
        {...imeCompositionHandlers}
        aria-label="消息"
        value={value}
        onChange={event => { onChange(event.target.value); if (panel !== 'file' && panel !== 'models' && panel !== 'reasoning') setPanel(undefined); }}
        onKeyDown={keyboard}
        placeholder={planFirst ? '描述要完成的目标；Agent 先出计划，你批准后才执行' : busy ? '补充要求；默认在本轮完成后执行' : '描述要完成的目标、范围和验收要求（Enter 发送，Shift + Enter 换行）'}
        rows={1}
        className="max-h-48 min-h-16 w-full resize-none overflow-y-auto border-0 bg-transparent px-2.5 py-2 text-body text-primary outline-none placeholder:text-subtle focus-visible:outline-none"
      />

      <div className="flex min-w-0 flex-wrap items-center gap-1 px-1 pb-1">
        <button
          type="button"
          aria-label="打开斜杠菜单"
          aria-expanded={slashTrigger['aria-expanded']}
          aria-haspopup={slashTrigger['aria-haspopup']}
          onClick={() => (commandPanel ? closePanel() : setPanel('commands'))}
          className="grid h-10 w-10 shrink-0 place-items-center rounded-md text-subtle transition-colors duration-fast ease-out hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        ><Plus size={16}/></button>

        <button
          type="button"
          title={modelReadiness.kind === 'ready' ? '切换模型' : modelReadiness.reason}
          aria-expanded={modelsTrigger['aria-expanded']}
          aria-haspopup={modelsTrigger['aria-haspopup']}
          onClick={() => { if (panel === 'models') closePanel(); else openModels(); }}
          className={`${panelTriggerClass} max-w-40`}
        ><Gauge size={13}/><span className="truncate">{modelLabel}</span><ChevronDown size={12}/></button>

        <button
          type="button"
          title="调整思考深度"
          aria-expanded={reasoningTrigger['aria-expanded']}
          aria-haspopup={reasoningTrigger['aria-haspopup']}
          onClick={() => setPanel(panel === 'reasoning' ? undefined : 'reasoning')}
          className={panelTriggerClass}
        ><BrainCircuit size={13}/><span className="truncate">{currentReasoningEffort || '默认深度'}</span><ChevronDown size={12}/></button>

        {onPlanFirstChange && session?.source !== 'lark' && <button
          type="button"
          aria-pressed={planFirst}
          title="先只调研、出计划，不改文件；你批准后再按计划执行"
          onClick={() => onPlanFirstChange(!planFirst)}
          className={`${panelTriggerClass} ${planFirst ? 'bg-action-soft text-action hover:bg-action-soft hover:text-action' : ''}`}
        ><ClipboardList size={13}/><span className="truncate">先出计划</span></button>}

        <div className="ml-auto flex min-w-0 items-center gap-1.5">
          {modeTriggerVisible && <button
            ref={modeAnchor}
            type="button"
            aria-expanded={modeTrigger['aria-expanded']}
            aria-haspopup={modeTrigger['aria-haspopup']}
            onClick={() => setModeOpen(open => !open)}
            className={`flex h-10 items-center gap-1 rounded-md px-2 text-caption font-medium transition-colors duration-fast ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${mode === 'interrupt' ? 'bg-warning-soft text-warning' : 'text-secondary hover:bg-hover'}`}
          >{mode === 'interrupt' ? <Zap size={13}/> : mode === 'steer' ? <MessageSquarePlus size={13}/> : <ListEnd size={13}/>}<span>{mode === 'interrupt' ? '立即' : mode === 'steer' ? '插话' : '排队'}</span><ChevronDown size={12}/></button>}

          <Popover open={modeOpen && modeTriggerVisible} onClose={() => setModeOpen(false)} anchor={modeAnchor} placement="top-end" width={224}>
            {steerable && <button type="button" onClick={() => { onModeChange('steer'); setModeOpen(false); }} className="flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 py-2 text-body text-secondary hover:bg-hover"><MessageSquarePlus size={14}/>插话到当前这一轮</button>}
            <button type="button" onClick={() => { onModeChange('queue'); setModeOpen(false); }} className="flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 py-2 text-body text-secondary hover:bg-hover"><ListEnd size={14}/>排队发送</button>
            <button type="button" onClick={() => { onModeChange('interrupt'); setModeOpen(false); }} className="flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 py-2 text-body text-secondary hover:bg-warning-soft hover:text-warning"><Zap size={14}/>停止当前执行并发送</button>
          </Popover>

          {busy && !value.trim() && !references.length
            ? <button type="button" onClick={onInterrupt} aria-label="中断当前任务" className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-inverse text-on-inverse transition-colors duration-fast ease-out hover:bg-inverse-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"><Square size={12} fill="currentColor"/></button>
            : <span className="shrink-0" title={modelReadiness.kind === 'ready' ? undefined : modelReadiness.reason}>
              <button
                type="button"
                disabled={!canSend}
                onClick={onSubmit}
                aria-label={sendLabel}
                className={`flex h-11 items-center justify-center gap-2 rounded-md px-3 text-caption font-medium transition-colors duration-fast ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:cursor-not-allowed disabled:bg-muted disabled:text-subtle ${busy && mode === 'interrupt' ? 'bg-attention-solid text-on-action hover:bg-warning-solid' : 'bg-inverse text-on-inverse hover:bg-inverse-hover'}`}
              ><Send size={14}/>{busy && <span>{sendLabel}</span>}</button>
            </span>}
        </div>
      </div>
    </div>
  </div></div>;
}
