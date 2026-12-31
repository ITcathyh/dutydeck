import { formatLocalDateTime, formatZhDateTime24h } from '../lib/format-time';
import { automationQuery, ciProvidersQuery, queryKeys, workTemplatesQuery } from '../queries';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { previewSessionSchedule, renderScheduleMentions, resolveScheduleDeadline, SCHEDULE_PRECONDITION_DEFAULT_TIMEOUT_SECONDS, SCHEDULE_PRECONDITION_MAX_TIMEOUT_SECONDS, type AutomationDeliveryTarget, type PublicSchedulePrecondition, type CreateSessionScheduleInput, type UpdateSessionScheduleInput, type PublicSessionSchedule as SessionSchedule, type PublicSessionScheduleOccurrence } from '@dutydeck/shared';
import { api, ApiError, type Session } from '../api';
import { requestId } from '../lib/request-id';
import { PlanHistory, automationTime } from './AutomationHistory';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { sessionDisplayName } from '../sessions/run-summary';
import { Banner, Button, Field, Input, Select, Spinner, Textarea, Dialog } from '../ui/primitives';
import { isSessionActionDisabled } from '../sessions/status';

const ciLabels: Record<string, string> = { waiting: '等待构建', dispatching: '提交续作中', accepted: '已提交续作', completed: '续作已结束', cancelled: '已取消', expired: '已过期', stale_head: '提交已变化，等待停止', session_inactive: '会话已结束', revoked: '权限已撤销', error: '查询失败' };
import { disabledReasonText, occurrenceRunLabel, scheduleOwnershipLines, scheduleStateLabel, scheduleWaitLines, waitEnded } from './automation-display';
export { runLabels } from './automation-display';

/** UTC 时间换成指定时区的 datetime-local 输入值。 */
function localInputValue(value: string, timezone: string) {
  try { return new Date(value).toLocaleString('sv-SE', { timeZone: timezone, hour12: false }).replace(' ', 'T').slice(0, 16); }
  catch { return ''; }
}

type ScheduleFieldErrors = Partial<Record<'name' | 'prompt' | 'timezone' | 'at' | 'minutes' | 'cron' | 'latenessMinutes' | 'checkTimeout', string>>;

function scheduleFieldErrors(input: {
  name: string;
  prompt: string;
  timezone: string;
  kind: 'interval' | 'cron' | 'at' | 'daily' | 'weekly';
  at: string;
  minutes: number;
  cron: string;
  misfirePolicy: 'skip' | 'coalesce';
  latenessMinutes: string;
  checkCommand: string;
  checkTimeout: string;
}): ScheduleFieldErrors {
  const errors: ScheduleFieldErrors = {};
  if (!input.name.trim()) errors.name = '请填写计划名称。';
  if (!input.prompt.trim()) errors.prompt = '请填写执行指令。';
  if (!input.timezone.trim()) errors.timezone = '请填写时区。';
  if (input.kind === 'at' && !input.at) errors.at = '请选择一次执行的本地时间。';
  if (input.kind === 'interval' && (!Number.isFinite(input.minutes) || input.minutes < 1)) errors.minutes = '间隔分钟数至少为 1。';
  if (input.kind === 'cron' && !input.cron.trim()) errors.cron = '请填写 Cron 表达式。';
  if (input.misfirePolicy === 'coalesce' && input.latenessMinutes.trim() && (!/^\d+$/.test(input.latenessMinutes.trim()) || Number(input.latenessMinutes) < 1)) errors.latenessMinutes = '请输入至少 1 分钟的整数。';
  if (input.checkCommand.trim() && (!/^\d+$/.test(input.checkTimeout.trim()) || Number(input.checkTimeout) < 1 || Number(input.checkTimeout) > SCHEDULE_PRECONDITION_MAX_TIMEOUT_SECONDS)) errors.checkTimeout = `请输入 1–${SCHEDULE_PRECONDITION_MAX_TIMEOUT_SECONDS} 秒的整数。`;
  return errors;
}

export function scheduleFollowUp(item: SessionSchedule): string[] {
  return [
    ...scheduleWaitLines(item).slice(1), ...scheduleOwnershipLines(item),
    ...(item.workTemplate ? [`每次启动工作项模板 ${item.workTemplate.id}（版本 ${item.workTemplate.version}），以执行指令为目标`] : []),
    ...(item.completionCondition ? [`直到：${item.completionCondition}（达成后由 Agent 停用）`] : []),
    ...(item.deadlineAt ? [`截止：${automationTime(item.deadlineAt, item.timezone)}（到点仍未确认完成就自动停用并告知）`] : [])
  ];
}

/** 前置命令的最近一次结果，一行说明。 */
export function preconditionSummary(precondition: PublicSchedulePrecondition, timezone: string): string {
  const last = precondition.last;
  const result = !last ? '尚未运行'
    : last.outcome === 'passed' ? `通过（退出码 0），已唤醒 Agent · ${automationTime(last.at, timezone)}`
    : last.outcome === 'skipped' ? `退出码 ${last.exitCode}，已跳过 · ${automationTime(last.at, timezone)}`
    : `${last.timedOut ? `超过 ${precondition.timeoutSeconds} 秒未结束` : `无法执行：${last.error ?? '未知错误'}`}，计入没做成 · ${automationTime(last.at, timezone)}`;
  return `最近一次前置命令：${result} · 连续跳过 ${precondition.skippedInARow} 次`;
}

function PreconditionDetails({ precondition, timezone }: { precondition: PublicSchedulePrecondition; timezone: string }) {
  return <details className="mt-1 text-secondary"><summary className="cursor-pointer break-all">前置命令：<code>{precondition.command}</code>（{precondition.timeoutSeconds} 秒）</summary>
    <p>{preconditionSummary(precondition, timezone)}</p>
    {precondition.last?.output && <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all text-subtle">{precondition.last.output}{precondition.last.outputTruncated ? '\n…（已截断）' : ''}</pre>}
  </details>;
}

export function scheduleNextExecution(item: SessionSchedule): string {
  if (item.wait) return scheduleWaitLines(item)[0]!;
  if (!item.enabled) return '未启用，暂无下一次执行';
  if (!item.nextDueAt) return '无下一次执行';
  return `${new Date(item.nextDueAt).getTime() < Date.now() ? '原定执行（已逾期，等待处理）' : '下一次执行'}：${formatZhDateTime24h(item.nextDueAt, item.timezone)} · ${item.timezone}`;
}

export function scheduleRule(item: SessionSchedule): string {
  if (item.wait) return `等：${renderScheduleMentions(item.wait.description)}`;
  const trigger = item.trigger;
  if (trigger.kind === 'at') return `仅一次 · ${trigger.localDateTime.replace('T', ' ')} · ${item.timezone}`;
  if (trigger.kind === 'interval') return `每 ${trigger.everySeconds / 60} 分钟 · ${item.timezone}`;
  const [minute, hour, day, month, weekday] = trigger.expression.trim().split(/\s+/);
  if (/^\d+$/.test(minute ?? '') && /^\d+$/.test(hour ?? '') && day === '*' && month === '*') {
    const time = `${hour!.padStart(2, '0')}:${minute!.padStart(2, '0')}`;
    if (weekday === '*') return `每天 ${time} · ${item.timezone}`;
    if (weekday === '1-5') return `每个工作日 ${time} · ${item.timezone}`;
    if (/^[0-6]$/.test(weekday ?? '')) return `每周${'日一二三四五六'[Number(weekday)]} ${time} · ${item.timezone}`;
  }
  return `Cron ${trigger.expression} · ${item.timezone}`;
}

export function automationSource(session: Session): string {
  const context = session.sourceContext;
  if (context) return `飞书${context.chat.type === 'group' ? '群' : '私聊'}：${context.chat.name || context.chat.id}${context.topic ? ` · 话题：${context.topic.title || context.topic.id}` : ''}`;
  return session.source === 'lark' ? '飞书来源（当前未提供群与话题详情）' : session.source ? `来源：${session.source}` : 'Web 任务';
}

export function scheduleDelivery(target: AutomationDeliveryTarget | undefined, session: Session): string {
  if (!target || target.kind === 'unavailable') return '未能核实保存的投递位置，请重新读取后再启用';
  if (target.kind === 'task') return `当前任务 · ${target.sessionId}（结果保留在任务内）`;
  const context = session.sourceContext;
  const chatName = context && context.chat.id === target.chatId ? context.chat.name : '';
  return `飞书 · ${chatName ? `${chatName} · ` : ''}${target.chatId} · ${target.replyInThread ? '话题内回复' : '回复消息'} ${target.replyMessageId} · 机器人 ${target.appId}`;
}

export function SessionAutomationPanel({ session, initialScheduleId, openCreateForm = false, taskTitle }: { session: Session; initialScheduleId?: string; openCreateForm?: boolean; taskTitle?: string }) {
  const qc = useQueryClient();
  const queryKey = queryKeys.automation(session.id);
  const records = useQuery(automationQuery(session.id));
  const providers = useQuery(ciProvidersQuery(session.id));
  const [workflow, setWorkflow] = useState('');
  const [ciPrompt, setCiPrompt] = useState('');
  const [ttlHours, setTtlHours] = useState(24);
  const [editing, setEditing] = useState<SessionSchedule>();
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [kind, setKind] = useState<'interval' | 'cron' | 'at' | 'daily' | 'weekly'>('at');
  const [time, setTime] = useState('09:00');
  const [weekday, setWeekday] = useState('1');
  const openedSchedule = useRef<string | undefined>(undefined);
  const [minutes, setMinutes] = useState(60);
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [at, setAt] = useState('');
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [condition, setCondition] = useState<'always' | 'ci_new_failure'>('always');
  const [conditionWorkflow, setConditionWorkflow] = useState('');
  const [mode, setMode] = useState<'session' | 'independent' | 'fresh'>('session');
  const [misfirePolicy, setMisfirePolicy] = useState<'skip' | 'coalesce'>('coalesce');
  const [latenessMinutes, setLatenessMinutes] = useState('');
  const [until, setUntil] = useState('');
  const [deadline, setDeadline] = useState('');
  const [template, setTemplate] = useState('');
  const [checkCommand, setCheckCommand] = useState('');
  const [checkTimeout, setCheckTimeout] = useState(String(SCHEDULE_PRECONDITION_DEFAULT_TIMEOUT_SECONDS));
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const templates = useQuery({ ...workTemplatesQuery(session.id), enabled: !isSessionActionDisabled(session) });

  const [notice, setNotice] = useState('');
  const [enabling, setEnabling] = useState<SessionSchedule>();
  const [deleting, setDeleting] = useState<SessionSchedule>();
  const runRequests = useRef(new Map<string, { expectedRevision: number; idempotencyKey: string }>());
  const data = records.isError ? undefined : records.data;
  const { schedulesWithLatest, deletedScheduleSessions } = useMemo(() => {
    const latestBySchedule = new Map<string, PublicSessionScheduleOccurrence>();
    const deletedScheduleSessions = new Map<string, string>();
    const scheduleIds = new Set(data?.schedules.map(item => item.id));
    for (const occurrence of data?.occurrences ?? []) {
      const { scheduleId } = occurrence;
      if (!scheduleIds.has(scheduleId)) {
        if (!deletedScheduleSessions.has(scheduleId)) deletedScheduleSessions.set(scheduleId, occurrence.sessionId);
        continue;
      }
      const latest = latestBySchedule.get(scheduleId);
      if (!latest || occurrence.scheduledForUtc.localeCompare(latest.scheduledForUtc) > 0) latestBySchedule.set(scheduleId, occurrence);
    }
    return {
      schedulesWithLatest: data?.schedules.map(item => ({ item, latest: latestBySchedule.get(item.id) })) ?? [],
      deletedScheduleSessions: [...deletedScheduleSessions]
    };
  }, [data]);
  const latestDeletion = deleting && data?.schedules.find(item => item.id === deleting.id);
  const enablingTarget = enabling ? data?.deliveryTargets?.[enabling.id] : undefined;
  const readOnly = !data || isSessionActionDisabled(session);
  const canManageSchedule = (item: SessionSchedule) => !readOnly || item.mode === 'independent' || Boolean(item.executionContext);
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey }), qc.invalidateQueries({ queryKey: queryKeys.allAutomationSchedules() }), qc.invalidateQueries({ queryKey: queryKeys.allAutomationHistory() })]);
  const fieldErrors = submitAttempted ? scheduleFieldErrors({ name, prompt, timezone, kind, at, minutes, cron, misfirePolicy, latenessMinutes, checkCommand, checkTimeout }) : {};
  // 只有能主动查询构建状态的 CI 插件支持在 Web 上等待构建；webhook 型的从飞书 /ci 发起。
  const pollingProviders = providers.data?.providers.filter(item => item.polling) ?? [];
  const providerName = (id?: string) => providers.data?.providers.find(item => item.id === id)?.displayName ?? id ?? 'CI';
  const subscribe = useMutation({ mutationFn: () => api.subscribeCi(session.id, { ...(workflow.trim() ? { workflow: workflow.trim() } : {}), ...(ciPrompt.trim() ? { prompt: ciPrompt.trim() } : {}), ttlSeconds: ttlHours * 3600 }), onSuccess: result => { setNotice(`已开始等待当前提交的 ${providerName(result.subscription.provider)}；续作开始前可取消等待。`); refresh(); } });
  const cancel = useMutation({ mutationFn: (input: { id: string; revision: number }) => api.cancelCi(session.id, input.id, input.revision), onSettled: refresh });
  const toggle = useMutation({ mutationFn: (item: SessionSchedule) => api.updateSchedule(item.sessionId, item.id, { expectedRevision: item.revision, enabled: !item.enabled }), onSuccess: async (_result, item) => { await refresh(); setEnabling(undefined); setNotice(item.enabled ? item.wait ? '已取消等待，不会再触发。' : '计划已停用，已保留内容与触发记录，可随时重新启用。' : '计划已启用。'); }, onError: refresh });
  const run = useMutation({ mutationFn: (item: SessionSchedule) => {
    let request = runRequests.current.get(item.id);
    if (!request) { request = { expectedRevision: item.revision, idempotencyKey: requestId() }; runRequests.current.set(item.id, request); }
    return api.runSchedule(item.sessionId, item.id, request);
  }, onSuccess: async (_result, item) => { runRequests.current.delete(item.id); await refresh(); setNotice('已提交立即执行，可在最近触发记录中查看结果；原计划时间保持不变。'); }, onError: (error, item) => {
    if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) { runRequests.current.delete(item.id); void refresh(); }
  } });
  const remove = useMutation({ mutationFn: (item: SessionSchedule) => api.deleteSchedule(item.sessionId, item.id, item.revision), onSuccess: async (_result, item) => { if (editing?.id === item.id) setEditing(undefined); setDeleting(undefined); await refresh(); setNotice('计划已删除，触发记录已保留；正在运行的任务会继续。'); }, onError: refresh });
  const buildInput = (): CreateSessionScheduleInput => {
    const [hour, minute] = time.split(':').map(Number);
    const trigger: CreateSessionScheduleInput['trigger'] = kind === 'daily' || kind === 'weekly'
      ? { kind: 'cron', expression: `${minute} ${hour} * * ${kind === 'daily' ? '*' : weekday}` }
      : kind === 'interval'
        ? editing?.trigger.kind === 'interval' && editing.trigger.everySeconds === minutes * 60 ? editing.trigger : { kind, everySeconds: minutes * 60, anchorAt: new Date().toISOString() }
        : kind === 'cron' ? { kind, expression: cron } : { kind, localDateTime: at };
    const input: CreateSessionScheduleInput = {
      name: name.trim(), prompt: prompt.trim(), timezone, mode, misfirePolicy, ...(latenessMinutes ? { maxLatenessSeconds: Number(latenessMinutes) * 60 } : {}),
      trigger,
      dstPolicy: editing?.dstPolicy ?? { gap: 'skip', overlap: 'first' },
      condition: condition === 'always' ? { kind: 'always' } : { kind: 'ci_new_failure', ...(conditionWorkflow.trim() ? { workflow: conditionWorkflow.trim() } : {}) },
      ...(until.trim() ? { completionCondition: until.trim() } : {}),
      ...(deadline ? { deadlineAt: editing?.deadlineAt && editing.timezone === timezone && deadline === localInputValue(editing.deadlineAt, timezone)
        ? editing.deadlineAt : resolveScheduleDeadline(deadline, timezone) } : {}),
      ...(template ? { workTemplate: { id: template.slice(0, template.lastIndexOf('@')), version: Number(template.slice(template.lastIndexOf('@') + 1)) } } : {}),
      ...(condition === 'always' && checkCommand.trim() ? { precondition: { command: checkCommand.trim(), timeoutSeconds: Number(checkTimeout) || SCHEDULE_PRECONDITION_DEFAULT_TIMEOUT_SECONDS } } : {})
    };
    return input;
  };
  const save = useMutation({ mutationFn: () => {
    const input = buildInput();
    if (!editing) return api.createSchedule(session.id, input);
    const patch: UpdateSessionScheduleInput = { expectedRevision: editing.revision };
    if (input.name !== editing.name) patch.name = input.name;
    if (input.prompt !== editing.prompt) patch.prompt = input.prompt;
    if (input.timezone !== editing.timezone) patch.timezone = input.timezone;
    if (JSON.stringify(input.trigger) !== JSON.stringify(editing.trigger)) patch.trigger = input.trigger;
    if (condition !== editing.condition.kind || condition === 'ci_new_failure' && conditionWorkflow.trim() !== (editing.condition.kind === 'ci_new_failure' ? editing.condition.workflow ?? '' : '')) patch.condition = input.condition as UpdateSessionScheduleInput['condition'];
    if (misfirePolicy !== (editing.misfirePolicy ?? 'coalesce')) patch.misfirePolicy = misfirePolicy;
    if (input.maxLatenessSeconds !== editing.maxLatenessSeconds) patch.maxLatenessSeconds = input.maxLatenessSeconds ?? null;
    if (mode !== (editing.mode ?? 'session') && mode !== 'independent') patch.mode = mode;
    if (input.completionCondition !== editing.completionCondition) patch.completionCondition = input.completionCondition ?? null;
    if (input.deadlineAt !== editing.deadlineAt) patch.deadlineAt = input.deadlineAt ?? null;
    if (JSON.stringify(input.workTemplate ?? null) !== JSON.stringify(editing.workTemplate ?? null)) patch.workTemplate = input.workTemplate ?? null;
    const savedCheck = data?.preconditions?.[editing.id];
    if (input.precondition?.command !== savedCheck?.command || input.precondition && input.precondition.timeoutSeconds !== savedCheck?.timeoutSeconds) patch.precondition = input.precondition ?? null;
    return Object.keys(patch).length === 1 ? Promise.resolve({ schedule: editing }) : api.updateSchedule(editing.sessionId, editing.id, patch);
  }, onSuccess: async () => { await refresh(); setNotice(editing ? editing.ownership?.scope === 'group' ? '计划已更新。改了执行内容时会先停下，由本群成员在飞书里确认后继续。' : '计划已更新。' : '计划已保存，点击「启用」后才会运行。'); setSubmitAttempted(false); setEditing(undefined); setName(''); setPrompt(''); setUntil(''); setDeadline(''); setTemplate(''); setCheckCommand(''); setCheckTimeout(String(SCHEDULE_PRECONDITION_DEFAULT_TIMEOUT_SECONDS)); }, onError: refresh });
  const edit = (item: SessionSchedule) => {
    setSubmitAttempted(false);
    setMode(item.mode ?? 'session'); setMisfirePolicy(item.misfirePolicy ?? 'coalesce'); setLatenessMinutes(item.maxLatenessSeconds ? String(item.maxLatenessSeconds / 60) : '');
    setEditing(item); setName(item.name); setPrompt(item.prompt); setTimezone(item.timezone); setKind(item.trigger.kind); setCondition(item.condition.kind);
    if (item.trigger.kind === 'interval') setMinutes(item.trigger.everySeconds / 60);
    if (item.trigger.kind === 'cron') setCron(item.trigger.expression);
    if (item.trigger.kind === 'at') setAt(item.trigger.localDateTime);
    setConditionWorkflow(item.condition.kind === 'ci_new_failure' ? item.condition.workflow ?? '' : '');
    setUntil(item.completionCondition ?? ''); setDeadline(item.deadlineAt ? localInputValue(item.deadlineAt, item.timezone) : '');
    setTemplate(item.workTemplate ? `${item.workTemplate.id}@${item.workTemplate.version}` : '');
    const check = data?.preconditions?.[item.id];
    setCheckCommand(check?.command ?? ''); setCheckTimeout(String(check?.timeoutSeconds ?? SCHEDULE_PRECONDITION_DEFAULT_TIMEOUT_SECONDS));
  };
  useEffect(() => {
    if (!initialScheduleId || openedSchedule.current === initialScheduleId) return;
    const item = data?.schedules.find(item => item.id === initialScheduleId);
    // 等待没有可在这里改的触发规则，只展示。
    if (item) { if (!item.wait) edit(item); openedSchedule.current = initialScheduleId; }
  }, [initialScheduleId, data]);
  let preview = '';
  try { const input = buildInput(); const next = previewSessionSchedule({ ...input, id: editing?.id ?? 'preview' }, new Date()); preview = next ? automationTime(next.scheduledForUtc, timezone) : '没有后续时点'; } catch { preview = '填写完整有效的时间规则后显示预览'; }
  const error = records.error ?? subscribe.error ?? cancel.error ?? toggle.error ?? save.error ?? run.error;

  return <section className="space-y-3">
    <h3 className="text-body font-semibold">任务自动化</h3>
    <p className="text-caption text-secondary">会话模式沿用当前任务，独立模式使用专用执行任务。CI 的仓库与提交从当前目录读取；每分钟检查一次。</p>
    <p className="break-all text-caption text-secondary">所属任务：{sessionDisplayName(session, taskTitle, `${session.agentId} · ${session.cwd}`)} · 目录：{session.cwd}</p>
    <p className="text-caption text-secondary">{automationSource(session)}</p>
    {records.isLoading && <Spinner label="读取自动任务"/>}
    {error && <Banner tone="danger">{error.message}{records.isError && <Button onClick={() => void records.refetch()}>重新读取</Button>}</Banner>}
    {notice && <p role="status" className="text-caption text-secondary">{notice}</p>}
    {!readOnly && <details className="rounded-lg border border-default p-3">
      <summary className="cursor-pointer text-caption font-semibold">等待 CI 完成</summary>
      {providers.isSuccess && !pollingProviders.length ? <p className="mt-3 text-caption text-secondary">未安装 CI 插件。用 dutydeck plugin install 安装 CI 插件并重启服务后，才能在这里等待构建结果。</p>
      : <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); subscribe.mutate(); }}>
        {!!pollingProviders.length && <p className="text-caption text-subtle">由 {pollingProviders.map(item => item.displayName).join('、')} 查询构建结果。</p>}
        <Field label="工作流（可选）"><Input value={workflow} onChange={event => setWorkflow(event.target.value)} placeholder="工作流文件名或 ID；留空等待本提交的构建"/></Field>
        <Field label="构建结束后执行的指令（可选）"><Textarea rows={2} value={ciPrompt} onChange={event => setCiPrompt(event.target.value)} placeholder="留空则检查 CI 结果并报告下一步"/></Field>
        <Field label="最长等待小时数"><Input type="number" min={1} max={168} value={ttlHours} onChange={event => setTtlHours(Number(event.target.value))}/></Field>
        <Button type="submit" variant="primary" loading={subscribe.isPending}>开始等待</Button>
      </form>}
    </details>}
    {data?.subscriptions.map(item => <div key={item.id} className="rounded-lg border border-default p-3 text-caption">
      <div className="flex flex-wrap items-center justify-between gap-2"><strong>{ciLabels[item.status] ?? item.status}</strong>{['waiting', 'dispatching', 'accepted', 'error'].includes(item.status) && !readOnly && <Button onClick={() => cancel.mutate({ id: item.id, revision: item.revision })} disabled={cancel.isPending}>取消等待</Button>}</div>
      <p className="mt-1 text-secondary">{providerName(item.provider)} · {item.repository.slug} · {item.headSha.slice(0, 12)}{item.workflow ? ` · ${item.workflow}` : ''}</p>
      <p className="text-subtle">截止 {formatLocalDateTime(item.expiresAt)}</p>
      {item.error && <p className="text-danger">{item.error}</p>}
      {item.delivery.status === 'error' && <p className="text-warning">结果通知失败，正在重试通知：{item.delivery.error}</p>}
    </div>)}
    {data && (!readOnly || editing && canManageSchedule(editing)) && <details open={editing || openCreateForm ? true : undefined} className="rounded-lg border border-default p-3">
      <summary className="cursor-pointer text-caption font-semibold">{editing ? '编辑计划' : '为此任务创建计划'}</summary>
      <form className="mt-3 space-y-3" noValidate onSubmit={event => { event.preventDefault(); setSubmitAttempted(true); const errors = scheduleFieldErrors({ name, prompt, timezone, kind, at, minutes, cron, misfirePolicy, latenessMinutes, checkCommand, checkTimeout }); if (Object.keys(errors).length) { setNotice('请修正标红字段后再保存。'); return; } save.mutate(); }}>
        <Field label="运行模式"><Select value={mode} disabled={editing?.mode === 'independent'} onChange={event => setMode(event.target.value as typeof mode)}><option value="session">沿用当前任务：共享聊天上下文和生命周期</option><option value="fresh">每次新会话：不带聊天历史，结果仍发回这里</option>{(!editing || editing.mode === 'independent') && <option value="independent">独立计划：专用稳定任务与受管工作区</option>}</Select></Field>
        <p className="text-caption text-secondary">{mode === 'independent' ? '只使用下方显式指令，不读取来源聊天的新消息。创建时冻结执行身份、模型、权限和交付位置；Git 仓库创建专用受管 worktree，失败则拒绝创建。资源协调仅覆盖当前实例数据库，其他实例和外部工具不受此约束。' : mode === 'fresh' ? '每次触发在一个新会话里只执行下方指令，不带聊天历史，适合固定的更新、部署、巡检。保存时冻结当前任务的 Agent、目录、模型和权限；上一次的执行会话在下一次触发时归档。来源任务停止或归档后，下一次触发改用新会话。' : '沿用当前任务目录和聊天上下文；来源任务停止或归档后，下一次触发改用新会话。'}{editing?.mode === 'independent' && '独立计划保存后不能切换模式；需要其他模式时创建新计划。'}</p>
        <p className="break-all text-caption text-subtle">执行身份：{editing?.executionContext?.agentId ?? session.agentId} · 模型 {editing?.executionContext?.model ?? session.model ?? 'Agent 默认模型'} · 权限 {editing?.executionContext?.permissionMode ?? session.permissionMode ?? '当前任务权限'} · 目录 {editing?.executionContext?.cwd ?? session.cwd}</p>
        <Field label="计划名称" error={fieldErrors.name}><Input required value={name} maxLength={200} onChange={event => setName(event.target.value)}/></Field>
        <Field label={template ? '工作项目标' : '执行指令'} error={fieldErrors.prompt}><Textarea required rows={2} value={prompt} maxLength={20000} onChange={event => setPrompt(event.target.value)}/></Field>
        {(!!templates.data?.templates?.length || template) && <Field label="每次执行" hint="选择模板后，每次触发以上面的内容为目标启动这个已保存的工作项模板；需要确认的计划仍要人工确认。模板计划只支持沿用当前任务、每次到期执行，不支持完成条件"><Select value={template} onChange={event => setTemplate(event.target.value)}><option value="">执行上面的指令</option>{templates.data?.templates?.map(item => <option key={`${item.id}@${item.version}`} value={`${item.id}@${item.version}`}>启动工作项模板：{item.name}（版本 {item.version}）</option>)}{template && !templates.data?.templates?.some(item => `${item.id}@${item.version}` === template) && <option value={template}>已保存的模板 {template}（当前不可见）</option>}</Select></Field>}
        {!template && <Field label="一直跟进，直到（可选）" hint="每次运行把这个条件告诉 Agent；它确认达成后会停用本计划（需要本轮提供 stop-self，飞书来源的任务支持）。只用于循环计划"><Textarea rows={2} value={until} maxLength={2000} onChange={event => setUntil(event.target.value)} placeholder="例如：PR 已合并且 CI 通过"/></Field>}
        <Field label="截止时间（可选）" hint="按下方时区的当地时间；到点仍未确认完成就自动停用并告知。只用于循环计划"><Input type="datetime-local" value={deadline} onChange={event => setDeadline(event.target.value)}/></Field>
        <Field label="触发方式"><Select value={kind} onChange={event => setKind(event.target.value as typeof kind)}><option value="at">一次</option><option value="daily">每天</option><option value="weekly">每周</option><option value="interval">固定间隔</option><option value="cron">高级 Cron</option></Select></Field>
        {(kind === 'daily' || kind === 'weekly') && <Field label="执行时间" hint="按下方时区的当地时间执行"><Input type="time" required value={time} onChange={event => setTime(event.target.value)}/></Field>}
        {kind === 'weekly' && <Field label="星期"><Select value={weekday} onChange={event => setWeekday(event.target.value)}>{['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'].map((label, index) => <option key={index} value={index}>{label}</option>)}</Select></Field>}
        {kind === 'daily' || kind === 'weekly' ? null : kind === 'interval' ? <Field label="间隔分钟数" error={fieldErrors.minutes}><Input type="number" min={1} required value={minutes} onChange={event => setMinutes(Number(event.target.value))}/></Field> : kind === 'cron' ? <Field label="Cron 表达式" error={fieldErrors.cron}><Input required value={cron} onChange={event => setCron(event.target.value)}/></Field> : <Field label="指定时区的本地时间" error={fieldErrors.at}><Input type="datetime-local" required value={at} onChange={event => setAt(event.target.value)}/></Field>}
        <Field label="时区" error={fieldErrors.timezone}><Input required value={timezone} onChange={event => setTimezone(event.target.value)} placeholder="Asia/Shanghai"/></Field>
        <p className="text-caption text-subtle">夏令时不存在的时间{editing?.dstPolicy.gap === 'shift_forward' ? '顺延' : '跳过'}；重复时间执行{editing?.dstPolicy.overlap === 'second' ? '第二次' : '第一次'}。同一计划不重叠执行，结果未知时优先等待核对。</p>
        <Field label="错过执行时间后"><Select value={misfirePolicy} onChange={event => setMisfirePolicy(event.target.value as typeof misfirePolicy)}><option value="coalesce">恢复后合并补一次，之后回到正常时间</option><option value="skip">跳过错过的时点，等待下个正常时间</option></Select></Field>
        {misfirePolicy === 'coalesce' && <Field label="补跑有效期（分钟，可选）" hint="留空则不限制；超过有效期的工作跳过" error={fieldErrors.latenessMinutes}><Input type="number" min={1} step={1} value={latenessMinutes} onChange={event => setLatenessMinutes(event.target.value)}/></Field>}
        <p role="status" aria-live="polite" className="text-caption text-secondary">保存后下一次执行：{preview} · {misfirePolicy === 'skip' ? '错过就跳过' : latenessMinutes ? `只在 ${latenessMinutes} 分钟内合并补一次` : '恢复后最多补一次'}</p>
        <Field label="执行条件"><Select value={condition} onChange={event => setCondition(event.target.value as typeof condition)}><option value="always">每次到期执行</option><option value="ci_new_failure" disabled={providers.isSuccess && !pollingProviders.length && condition !== 'ci_new_failure'}>CI 出现新的失败构建时执行{providers.isSuccess && !pollingProviders.length ? '（未安装 CI 插件）' : ''}</option></Select></Field>
        {condition === 'ci_new_failure' && <Field label="检查的工作流（可选）"><Input value={conditionWorkflow} onChange={event => setConditionWorkflow(event.target.value)}/></Field>}
        {condition === 'always' ? <>
          <Field label="前置命令（可选）" hint="到点后先在计划执行目录里运行这条命令：命令成功（退出码为 0）才唤醒 Agent，非 0 跳过这次；超时或无法执行算一次没做成。只带最小环境变量（不含 Agent 配置与密钥），输出保留 4 KB。命令应为快速只读检查，不要在其中启动后台或脱离进程组的进程。留空则每次到期都执行"><Input value={checkCommand} maxLength={2000} onChange={event => setCheckCommand(event.target.value)} placeholder="例如：test -f ready.flag"/></Field>
          {checkCommand.trim() && <Field label="前置命令超时（秒）" error={fieldErrors.checkTimeout}><Input type="number" min={1} max={SCHEDULE_PRECONDITION_MAX_TIMEOUT_SECONDS} step={1} required value={checkTimeout} onChange={event => setCheckTimeout(event.target.value)}/></Field>}
        </> : data?.preconditions?.[editing?.id ?? ''] && <p className="text-caption text-warning">前置命令不能和 CI 条件同时使用；按 CI 条件保存会清除已设的前置命令。</p>}
        <div className="flex gap-2"><Button type="submit" variant="primary" loading={save.isPending}>保存计划</Button>{editing && <Button onClick={() => { setSubmitAttempted(false); setEditing(undefined); }}>取消编辑</Button>}</div>
      </form>
    </details>}
    {data && schedulesWithLatest.map(({ item, latest }) => <div key={item.id} className="rounded-lg border border-default p-3 text-caption">
      <div className="flex flex-wrap items-center justify-between gap-2"><strong>{item.name} · {scheduleStateLabel(item, data.runStates?.[item.id])}</strong>{data && <div className="flex flex-wrap gap-2">{canManageSchedule(item) && <><Button disabled={run.isPending || item.ownership?.confirmed === false} onClick={() => run.mutate(item)}>立即执行</Button>{!item.wait && <Button onClick={() => edit(item)}>编辑</Button>}</>}{!waitEnded(item) && <Button disabled={toggle.isPending || (!item.enabled && (!canManageSchedule(item) || item.ownership?.scope === 'group'))} onClick={() => { toggle.reset(); if (item.enabled) toggle.mutate(item); else setEnabling(item); }}>{item.enabled ? item.wait ? '取消等待' : '停用' : '启用'}</Button>}<Button variant="danger" onClick={() => { remove.reset(); setDeleting(item); }}>删除</Button></div>}</div>
      <details className="mt-2"><summary className="cursor-pointer">执行指令与上下文</summary><p className="whitespace-pre-wrap break-words text-body text-secondary">{item.prompt}</p><p className="break-all text-subtle">{item.mode === 'independent' ? `独立计划 · 仅显式指令 · ${item.executionContext?.agentId ?? session.agentId} · ${item.executionContext?.cwd ?? '目录待核实'} · 协调范围：当前实例数据库` : item.mode === 'fresh' ? `每次新会话 · 不带聊天历史 · ${item.executionContext?.agentId ?? session.agentId} · ${item.executionContext?.cwd ?? session.cwd}` : `沿用任务上下文 · ${session.cwd}`}</p></details>
      <p className="mt-2 break-words text-secondary">{scheduleRule(item)}</p>
      {item.ownership?.scope === 'group' && !item.enabled && !waitEnded(item) && <p className="text-warning">{item.ownership.confirmed === false ? '当前内容还没有本群成员确认，不能执行。' : ''}归本群的计划要由本群成员在飞书里确认启用：发送 /schedule enable {item.id}</p>}
      {scheduleFollowUp(item).map(line => <p key={line} className="break-words text-secondary">{line}</p>)}
      {!item.wait && <details className="mt-1 text-subtle"><summary className="cursor-pointer">精确规则与执行条件</summary><p className="mt-1 break-all">{item.trigger.kind === 'cron' ? item.trigger.expression : item.trigger.kind === 'interval' ? `每 ${item.trigger.everySeconds} 秒，自 ${item.trigger.anchorAt} 起` : item.trigger.localDateTime}</p><p>{item.condition.kind === 'always' ? '每次到期执行' : `CI 新失败 · ${item.condition.provider}${item.condition.workflow ? ` · ${item.condition.workflow}` : ''}`}</p></details>}
      {data.preconditions?.[item.id] && <PreconditionDetails precondition={data.preconditions[item.id]!} timezone={item.timezone}/>}
      <p className="text-secondary">{scheduleNextExecution(item)}</p>
      {!item.wait && <p className="text-subtle">{item.timezone} · {item.misfirePolicy === 'skip' ? '错过就跳过' : item.maxLatenessSeconds ? `错过后 ${item.maxLatenessSeconds / 60} 分钟内合并补一次` : '错过后最多补一次'}</p>}
      {item.disabledReason && <p className="text-warning">停用原因：{disabledReasonText(item.disabledReason)} · {automationTime(item.disabledAt, item.timezone)}</p>}
      {item.disableNotification && <p className="text-caption text-secondary">停用告知：{({ not_requested: '无需对外告知', pending: '等待发送', sending: '发送中', delivered: '已确认发送', error: '未发送成功，等待重试', unknown: '发送结果未知，等待核对' })[item.disableNotification.status]}{item.disableNotification.error ? ` · ${item.disableNotification.error}` : ''}</p>}
      <p className="break-all text-secondary">投递位置：{scheduleDelivery(data.deliveryTargets?.[item.id], session)}</p>
      <p className="mt-1 text-secondary">最近结果：{latest ? `${occurrenceRunLabel(latest)} · ${formatZhDateTime24h(latest.scheduledForUtc, item.timezone)} · ${item.timezone}` : '尚无触发记录'}</p>
      <PlanHistory sessionId={item.sessionId} scheduleId={item.id} timezone={item.timezone}/>
      {item.trigger.kind === 'at' && !item.wait && <p className="text-subtle">一次计划仅自动触发一次；是否执行成功请查看触发记录。</p>}
    </div>)}
    {deletedScheduleSessions.map(([id, sessionId]) => <PlanHistory key={id} sessionId={sessionId ?? session.id} scheduleId={id} timezone="UTC" label={`历史计划 ${id} 的运行记录（UTC）`}/>)}
    <Dialog open={Boolean(data) && Boolean(enabling) && (!readOnly || Boolean(enabling && canManageSchedule(enabling)))} onClose={() => setEnabling(undefined)} label="确认启用计划" size="md" role="alertdialog" closeOnEscape={!toggle.isPending} closeOnScrim={!toggle.isPending}>
      <Dialog.Header><h3 className="text-title font-semibold">确认启用计划</h3></Dialog.Header>
      {enabling && <Dialog.Body className="space-y-3">
        <h4 className="text-body font-semibold">{enabling.name}</h4>
        <p className="whitespace-pre-wrap break-words text-body">{enabling.prompt}</p>
        <dl className="space-y-2 text-caption text-secondary">
          <div><dt className="font-semibold">运行模式与补跑</dt><dd>{enabling.mode === 'independent' ? '独立计划，仅显式指令，协调范围为当前实例数据库' : enabling.mode === 'fresh' ? '每次新会话，不带聊天历史' : '沿用任务上下文'} · {enabling.misfirePolicy === 'skip' ? '错过就跳过' : '恢复后最多补一次'}{enabling.maxLatenessSeconds ? `，有效期 ${enabling.maxLatenessSeconds / 60} 分钟` : ''}</dd></div><div><dt className="font-semibold">何时运行</dt><dd>{scheduleRule(enabling)}</dd></div>
          <div><dt className="font-semibold">执行条件</dt><dd>{enabling.condition.kind === 'always' ? '每次到期执行' : `CI 出现新的失败构建时执行 · ${enabling.condition.workflow ?? '所有工作流'}`}</dd></div>
          {data?.preconditions?.[enabling.id] && <div><dt className="font-semibold">前置命令</dt><dd className="break-all"><code>{data.preconditions[enabling.id]!.command}</code> · 命令成功（退出码为 0）才唤醒 Agent，最长 {data.preconditions[enabling.id]!.timeoutSeconds} 秒</dd></div>}
          {scheduleFollowUp(enabling).length > 0 && <div><dt className="font-semibold">跟进与截止</dt>{scheduleFollowUp(enabling).map(line => <dd key={line} className="break-words">{line}</dd>)}</div>}
          <div><dt className="font-semibold">所属任务与目录</dt><dd className="break-all">{sessionDisplayName(session, taskTitle, session.id)} · {enabling.executionContext?.cwd ?? session.cwd}</dd></div>
          <div><dt className="font-semibold">冻结的执行身份</dt><dd>{enabling.executionContext?.agentId ?? session.agentId} · 模型 {enabling.executionContext?.model ?? session.model ?? 'Agent 默认模型'} · 权限 {enabling.executionContext?.permissionMode ?? session.permissionMode ?? '当前任务权限'}</dd></div>
          <div><dt className="font-semibold">保存的投递位置</dt><dd className="break-all">{scheduleDelivery(enablingTarget, session)}</dd></div>
        </dl>
        <p className="text-caption text-secondary">{enabling.mode === 'independent' ? '启用后按规则排入专用执行任务，仅使用保存的指令与工作区。' : enabling.mode === 'fresh' ? '启用后每次触发新开一个会话执行保存的指令，结果发回这里。' : '启用后按规则排入本任务执行。'}停用会保留计划和历史，正在运行的任务会继续。</p>
        {data?.schedules.find(item => item.id === enabling.id)?.revision !== enabling.revision && <Banner tone="warning">计划已更新，请取消并重新检查最新计划后启用。</Banner>}
        {toggle.error && <Banner tone="danger">{toggle.error.message}</Banner>}
      </Dialog.Body>}
      <Dialog.Footer><Button data-dialog-initial-focus disabled={toggle.isPending} onClick={() => setEnabling(undefined)}>暂不启用</Button><Button variant="primary" loading={toggle.isPending} disabled={!enabling || !enablingTarget || enablingTarget.kind === 'unavailable' || data?.schedules.find(item => item.id === enabling.id)?.revision !== enabling.revision} onClick={() => { if (enabling) toggle.mutate(enabling); }}>确认启用</Button></Dialog.Footer>
    </Dialog>
    <ConfirmDialog open={Boolean(deleting)} title="删除定时计划" description={`${latestDeletion && latestDeletion.revision !== deleting?.revision ? '计划已更新，确认将删除最新版本。' : ''}删除「${latestDeletion?.name ?? deleting?.name ?? ''}」后将停止未来和排队中的计划执行，保留触发记录。正在运行的任务会继续。`} confirmLabel="删除计划" tone="danger" busy={remove.isPending} error={remove.error?.message} onConfirm={() => { if (deleting) remove.mutate(latestDeletion ?? deleting); }} onCancel={() => { if (!remove.isPending) setDeleting(undefined); }}/>
  </section>;
}
