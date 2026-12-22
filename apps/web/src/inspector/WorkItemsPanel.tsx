import { QueryErrorBanner } from '../ui/QueryErrorBanner';
import { formatLocalDateTime } from '../lib/format-time';
import { queryKeys } from '../queries';
import { useRef, useState, type RefObject } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { canApproveOperation, permissionDetails } from '@dutydeck/shared';
import type { CreateComparisonInput, CreateWorkItemInput, WorkItem, WorkPlan, WorkRevisionImpact, WorkRevisionPreview, WorkTemplate } from '@dutydeck/shared';
import { ListChecks, X } from 'lucide-react';
import { api, type Agent, type Session, type WorkItemRequest } from '../api';
import { Banner, Button, Dialog, Field, IconButton, Input, Select, Spinner, Textarea } from '../ui/primitives';
import { isSessionActionDisabled } from '../sessions/status';
import { ToolbarButton } from '../ui/ToolbarButton';
import { sessionPath } from '../lib/app-route';
import { requestId } from '../lib/request-id';

import { useWorkItems, useWorkItemRequests, workItemStatusLabel, workStatusLabels as statusLabels } from './workItemQueries';
import { WorkComparisonSection } from './WorkComparison';
import { errorMessage } from '../lib/errors';

const deliveryLabels = { pending: '等待送达', delivered: '已送达', error: '送达失败', not_requested: '未请求通知' };
type Submission = { signature: string; key: string } | undefined;
type Props = { session: Session; agents: Agent[]; onSelectSession(id: string): void; control?: {
  open: boolean; selectedId: string; onOpenChange(open: boolean): void; onSelectItem(id: string): void;
} };
type Action =
  | { kind: 'respond'; item: WorkItem; request: WorkItemRequest; answer: string }
  | { kind: 'create'; input: CreateWorkItemInput }
  | { kind: 'run'; template: WorkTemplate; goal: string; idempotencyKey: string }
  | { kind: 'template'; item: WorkItem; name: string }
  | { kind: 'cancel'; item: WorkItem }
  | { kind: 'retry'; item: WorkItem; stepId: string }
  | { kind: 'answer'; item: WorkItem; stepId: string; answer: string }
  | { kind: 'revise'; item: WorkItem; plan: WorkPlan; reason?: string }
  | { kind: 'compare'; input: CreateComparisonInput }
  | { kind: 'choose'; item: WorkItem; stepId: string; mode: 'branch' | 'apply' }
  | { kind: 'cleanup'; item: WorkItem }
  | { kind: 'confirm'; item: WorkItem }
  | { kind: 'discard'; item: WorkItem };

// Session changes remount all local drafts and mutation observers, including direct prop updates.
export function WorkItemsPanel(props: Props) {
  return <SessionWorkItems key={props.session.id} {...props}/>;
}

function SessionWorkItems({ session, agents, onSelectSession, control }: Props) {
  const [localOpen, setLocalOpen] = useState(false);
  const [localSelectedId, setLocalSelectedId] = useState('');
  const open = control?.open ?? localOpen;
  const setOpen = control?.onOpenChange ?? setLocalOpen;
  const selectedId = control?.selectedId ?? localSelectedId;
  const setSelectedId = control?.onSelectItem ?? setLocalSelectedId;
  const [notice, setNotice] = useState('');
  const submission = useRef<Submission>(undefined);
  const qc = useQueryClient();
  const queryKey = queryKeys.workItems(session.id);
  const records = useWorkItems(session.id, open);
  const mutation = useMutation({
    mutationFn: async (action: Action): Promise<unknown> => {
      switch (action.kind) {
        case 'respond': return api.respondWorkItemRequest(session.id, action.item.id, { stepId: action.request.stepId, taskId: action.request.taskId, requestId: action.request.requestId, kind: action.request.kind, answer: action.answer });
        case 'create': return api.createWorkItem(session.id, action.input);
        case 'run': return api.runWorkTemplate(session.id, action.template.id, { version: action.template.version, goal: action.goal, idempotencyKey: action.idempotencyKey });
        case 'template': return api.saveWorkTemplate(session.id, action.item.id, action.name);
        case 'cancel': return api.cancelWorkItem(session.id, action.item.id, action.item.revision);
        case 'retry': return api.retryWorkStep(session.id, action.item.id, action.stepId, action.item.revision);
        case 'answer': return api.answerWorkStep(session.id, action.item.id, action.stepId, action.answer, action.item.revision);
        case 'revise': return api.reviseWorkItem(session.id, action.item.id, { expectedRevision: action.item.revision, plan: action.plan, ...(action.reason ? { reason: action.reason } : {}) });
        case 'confirm': return api.confirmWorkItem(session.id, action.item.id, action.item.revision, action.item.pendingRevision?.digest);
        case 'compare': return api.createWorkComparison(session.id, action.input);
        case 'choose': return api.chooseWorkComparison(session.id, action.item.id, { expectedRevision: action.item.revision, stepId: action.stepId, mode: action.mode });
        case 'cleanup': return api.cleanupWorkComparison(session.id, action.item.id, action.item.revision);
        case 'discard': return api.discardWorkRevision(session.id, action.item.id, action.item.revision, action.item.pendingRevision?.digest);
      }
    },
    onSuccess: (result, action) => {
      if (action.kind === 'respond') setNotice('响应已提交，正在读取执行状态。');
      else if (action.kind === 'template') setNotice(`已保存流程模板「${action.name}」。`);
      else {
        const item = result as WorkItem;
        qc.setQueryData<{ items: WorkItem[]; templates: WorkTemplate[] }>(queryKey, current => current ? { ...current, items: [item, ...current.items.filter(existing => existing.id !== item.id)] } : undefined);
        setSelectedId(item.id);
        setNotice(action.kind === 'cancel' ? '已提交取消请求；各步骤的停止状态见下方。' : action.kind === 'answer' ? '回答已保存。' : action.kind === 'retry' ? '已提交单步重试。'
          : action.kind === 'compare' ? '对比已创建，确认后开始。' : action.kind === 'choose' ? '已按你的选择处理。' : action.kind === 'cleanup' ? '清理完成，结果见下方。' : action.kind === 'confirm' && item.compare ? '已开始对比。'
          : action.kind === 'revise' || action.kind === 'confirm' ? `计划已更新为 v${item.planVersion ?? 1}。` : action.kind === 'discard' ? '已放弃修订，按原计划继续。' : '目标已接收。');
      }
    },
    onSettled: async () => { await Promise.all([qc.invalidateQueries({ queryKey }), qc.invalidateQueries({ queryKey: queryKeys.sessionWorkRequests(session.id) })]); }
  });
  const readOnly = isSessionActionDisabled(session);
  const disabled = readOnly || mutation.isPending || records.isFetching || records.isError || !records.data;
  const items = records.data?.items ?? [];
  const selected = selectedId ? items.find(item => item.id === selectedId) : items[0];
  const requests = useWorkItemRequests(session.id, selected, open);
  const act = (action: Action) => { if (!disabled) { setNotice(''); mutation.mutate(action); } };

  return <>
    <ToolbarButton label="目标、步骤与成果" text="目标" icon={<ListChecks size={14}/>} onClick={() => setOpen(true)}/>
    {open && <Dialog open onClose={() => setOpen(false)} label="目标、步骤与成果" size="lg">
      <Dialog.Header><h2 className="text-title font-semibold">目标、步骤与成果</h2><span className="ml-auto"><IconButton label="关闭目标详情" onClick={() => setOpen(false)}><X size={16}/></IconButton></span></Dialog.Header>
      <Dialog.Body><div className="space-y-5">
        <p className="text-caption text-secondary">在飞书使用 /work 进入同一目标入口。这里查看当前会话的步骤、等待事项和完整成果；子任务的执行记录可从各步骤打开。</p>
        <p className="break-all text-caption text-subtle">当前目录：{session.cwd}</p>
        {records.isLoading && <Spinner label="读取工作项目标"/>}
        {records.error && <QueryErrorBanner query={records} actionLabel="重新读取" busy={records.isFetching}>目标读取失败：{records.error.message}。重新读取成功后才能操作。</QueryErrorBanner>}
        {mutation.error && <Banner tone="danger">{mutation.error.message}。请核对最新步骤后再操作。</Banner>}
        {notice && <p role="status" className="text-caption text-secondary">{notice}</p>}
        {readOnly && <p className="text-caption text-subtle">此会话已结束或归档，目标仅供查看。</p>}
        {!readOnly && <CreateGoal submission={submission} agents={agents} templates={records.data?.templates ?? []} disabled={disabled} onSubmit={action => { setNotice(''); return mutation.mutateAsync(action); }}/>}
        {records.isSuccess && !items.length && <p className="text-body text-secondary">当前会话还没有工作项目标。可以创建研究目标，或从飞书 /work 发起。</p>}
        {!!items.length && <section className="space-y-3" aria-label="当前会话的目标">
          {selectedId && !selected && <p className="text-caption text-warning">此目标已不在当前列表中，请重新选择目标。</p>}
          <Field label="选择目标"><Select value={selected?.id ?? ''} onChange={event => { setSelectedId(event.target.value); setNotice(''); mutation.reset(); }} disabled={mutation.isPending}>
            {!selected && <option value="" disabled>请选择目标</option>}
            {items.map(item => <option key={item.id} value={item.id}>{item.title} · {workItemStatusLabel(item)}</option>)}
          </Select></Field>
          {selected?.steps.some(step => step.status === 'running') && <section aria-label="执行中的授权与提问" className="space-y-3">
            {requests.isLoading && <Spinner label="读取执行请求"/>}
            {requests.error && <QueryErrorBanner query={requests} actionLabel="重新读取执行请求" busy={requests.isFetching}>执行请求读取失败：{requests.error.message}</QueryErrorBanner>}
            {requests.data?.map(request => <ExecutionRequest key={`${selected.id}:${request.stepId}:${request.kind}:${request.requestId}`} request={request} title={selected.plan.steps.find(step => step.id === request.stepId)?.title ?? request.stepId} disabled={disabled || requests.isFetching || requests.isError} onAnswer={answer => act({ kind: 'respond', item: selected, request, answer })}/>)}
          </section>}
          {selected && <GoalDetails key={selected.id} item={selected} session={session} agents={agents} disabled={disabled} onAction={act} onSelectSession={id => { setOpen(false); onSelectSession(id); }}/>}
          {selected && !selected.compare && <PlanRevision key={`revise:${selected.id}`} item={selected} sessionId={session.id} disabled={disabled || readOnly} onAction={act}/>}
        </section>}
      </div></Dialog.Body>
    </Dialog>}
  </>;
}

function CreateGoal({ agents, templates, disabled, onSubmit, submission }: { submission: RefObject<Submission>; agents: Agent[]; templates: WorkTemplate[]; disabled: boolean; onSubmit(action: Action): Promise<unknown> }) {
  const [mode, setMode] = useState('research');
  const [goal, setGoal] = useState('');
  const [agentIds, setAgentIds] = useState(['', '', '']);
  const [error, setError] = useState('');
  const [times, setTimes] = useState(2);
  const [command, setCommand] = useState('');
  const comparing = mode === 'compare';
  const template = templates.find(item => `${item.id}:${item.version}` === mode);
  const selectedAgents = agentIds.map((id, index) => id || agents[Math.min(index, agents.length - 1)]?.id || '');
  // 对比默认让同一个 Agent 各做一遍，和飞书 /work compare 一致。
  const compareAgents = agentIds.slice(0, times).map(id => id || agents[0]?.id || '');
  const known = (ids: string[]) => ids.every(id => agents.some(agent => agent.id === id));
  const valid = goal.trim() && (mode === 'research' ? known(selectedAgents) : comparing ? known(compareAgents) : template);
  const submit = async () => {
    if (disabled || !valid) return;
    const plan: WorkPlan = { title: '研究与汇总', steps: [
      { id: 'analysis_1', title: '方案与证据分析', kind: 'agent', agentId: selectedAgents[0], instruction: '围绕用户目标独立研究可行方案，核实来源，保存事实、引用和结论。', dependsOn: [], workspaceMode: 'shared' },
      { id: 'analysis_2', title: '风险与替代方案分析', kind: 'agent', agentId: selectedAgents[1], instruction: '围绕用户目标独立研究风险、限制与替代方案，核实来源并保存引用。', dependsOn: [], workspaceMode: 'shared' },
      { id: 'summary', title: '汇总完整报告', kind: 'agent', agentId: selectedAgents[2], instruction: '读取两份分析产物，核对冲突与证据，形成回应用户目标的完整报告，保留引用与未核实事项。', dependsOn: ['analysis_1', 'analysis_2'], workspaceMode: 'shared' }
    ], outputStepId: 'summary' };
    const comparison = comparing ? { agentIds: compareAgents, ...(command.trim() ? { verificationCommand: command.trim() } : {}) } : undefined;
    const signature = JSON.stringify({ mode, goal: goal.trim(), ...(template ? { version: template.version } : comparison ?? { plan }) });
    if (submission.current?.signature !== signature) submission.current = { signature, key: requestId() };
    const key = submission.current.key;
    try {
      await onSubmit(template ? { kind: 'run', template, goal: goal.trim(), idempotencyKey: key }
        : comparison ? { kind: 'compare', input: { goal: goal.trim(), idempotencyKey: key, ...comparison } }
        : { kind: 'create', input: { goal: goal.trim(), plan, idempotencyKey: key } });
      submission.current = undefined;
      setGoal('');
    } catch { /* Keep the same key when retrying an unchanged request after an uncertain response. */ }
  };
  return <details className="rounded-lg border border-default p-3">
    <summary className="cursor-pointer text-caption font-semibold">新建目标或复用模板</summary>
    {/* Request failures show in the panel banner; this covers failures before any request is sent. */}
    <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); setError(''); submit().catch(failure => setError(errorMessage(failure))); }}>
      {error && <Banner tone="danger">目标未提交：{error}</Banner>}
      <fieldset className="space-y-3" disabled={disabled}>
        <Field label="执行流程"><Select value={mode} onChange={event => setMode(event.target.value)}><option value="research">研究：两份独立分析 → 汇总</option><option value="compare">改代码：做几份独立尝试，比较后挑一个</option>{templates.map(item => <option key={`${item.id}:${item.version}`} value={`${item.id}:${item.version}`}>{item.name} · 版本 {item.version}</option>)}</Select></Field>
        <Field label="本次目标"><Textarea required rows={3} maxLength={32000} value={goal} onChange={event => setGoal(event.target.value)} placeholder="描述问题、材料链接和期望成果"/></Field>
        {mode === 'research' && <>
          {['方案分析 Agent', '风险分析 Agent', '汇总 Agent'].map((label, index) => <Field key={label} label={label}><Select value={selectedAgents[index]} onChange={event => setAgentIds(current => current.map((id, i) => i === index ? event.target.value : id))}>{!agents.length && <option value="">尚无已配置 Agent</option>}{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</Select></Field>)}
          <p className="text-caption text-subtle">可以由同一 Agent 的独立会话分析。研究步骤使用当前目录；已配置不代表已登录或工具已获授权，执行时会检查。</p>
        </>}
        {comparing && <>
          <Field label="尝试份数"><Select value={times} onChange={event => setTimes(Number(event.target.value))}><option value={2}>2 份</option><option value={3}>3 份</option></Select></Field>
          {compareAgents.map((id, index) => <Field key={index} label={`尝试 ${index + 1} 的 Agent`}><Select value={id} onChange={event => setAgentIds(current => current.map((value, i) => i === index ? event.target.value : value))}>{!agents.length && <option value="">尚无已配置 Agent</option>}{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</Select></Field>)}
          <Field label="验证命令（可选）"><Input maxLength={4000} value={command} onChange={event => setCommand(event.target.value)} placeholder="例如 npm ci && npm test；留空则用机器人配置的验证命令"/></Field>
          <p className="text-caption text-subtle">每份在独立工作目录里从同一个提交开始，用量大约按份数成倍增加。提交后先确认再执行。</p>
        </>}
        {template && <p className="text-caption text-subtle">使用已保存的版本 {template.version}，共 {template.plan.steps.length} 个步骤；仅替换本次目标。</p>}
        <Button type="submit" variant="primary" disabled={disabled || !valid}>{comparing ? '创建对比' : '开始目标'}</Button>
      </fieldset>
    </form>
  </details>;
}

function GoalDetails({ item, session, agents, disabled, onAction, onSelectSession }: { item: WorkItem; session: Session; agents: Agent[]; disabled: boolean; onAction(action: Action): void; onSelectSession(id: string): void }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [templateName, setTemplateName] = useState(item.title);
  const cancellable = ['running', 'waiting', 'failed', 'blocked'].includes(item.status);
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-body font-semibold">{item.title} · {workItemStatusLabel(item)}</h3>{cancellable && <Button disabled={disabled} onClick={() => onAction({ kind: 'cancel', item })}>取消目标</Button>}</div>
    <p className="whitespace-pre-wrap text-body">{item.goal}</p>
    {item.pendingRevision && <section aria-label="待确认的计划修订" className="space-y-2 rounded-lg border border-default p-3">
      <h4 className="text-body font-semibold">Agent 提出计划修订（v{item.pendingRevision.version} · 摘要 {item.pendingRevision.digest.slice(0, 12)}），确认后才生效；在此之前按当前计划继续执行</h4>
      {item.pendingRevision.reason && <p className="whitespace-pre-wrap text-caption">原因：{item.pendingRevision.reason}</p>}
      <p className="text-caption text-secondary">需要确认：{item.pendingRevision.confirmationReasons.join('；')}</p>
      <ImpactSummary impact={item.pendingRevision.impact} titles={stepTitles(item)}/>
      {item.status === 'blocked' && <p className="text-caption text-secondary">目标需要先处理阻塞，处理前不能确认这次修订；可以先放弃。</p>}
      <div className="flex gap-2"><Button disabled={disabled} onClick={() => onAction({ kind: 'discard', item })}>放弃修订</Button>{item.status !== 'blocked' && <Button variant="primary" disabled={disabled} onClick={() => onAction({ kind: 'confirm', item })}>确认修订</Button>}</div>
    </section>}
    <p className="text-caption text-subtle">计划 v{item.planVersion ?? 1} · 修订 {item.revision} · 更新于 {formatLocalDateTime(item.updatedAt)} · {deliveryLabels[item.delivery.status]}</p>
    {item.error && <Banner tone="danger">{item.error}</Banner>}
    {item.delivery.error && <Banner tone="warning">成果通知：{item.delivery.error}</Banner>}
    {item.compare && <WorkComparisonSection item={item} agents={agents} disabled={disabled}
      onConfirm={() => onAction({ kind: 'confirm', item })} onCancel={() => onAction({ kind: 'cancel', item })}
      onChoose={(stepId, mode) => onAction({ kind: 'choose', item, stepId, mode })} onCleanup={() => onAction({ kind: 'cleanup', item })}/>}
    {item.output && <section aria-label="最终成果" className="space-y-2 rounded-lg bg-muted p-3"><h4 className="text-body font-semibold">最终成果</h4><pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-body">{item.output.text}</pre><p className="break-all text-caption text-subtle">来源步骤 {item.output.stepId} · {item.output.digest}</p></section>}
    <ol className="space-y-3" aria-label="目标步骤">
      {item.plan.steps.map(definition => {
        const step = item.steps.find(record => record.id === definition.id);
        const status = step?.status ?? 'pending';
        return <li key={definition.id} className="rounded-lg border border-default p-3">
          <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-caption font-semibold">{definition.title} · {statusLabels[status]}</h4>{step?.status === 'failed' && item.status === 'failed' && !item.pendingRevision && !item.compare && <Button disabled={disabled} onClick={() => onAction({ kind: 'retry', item, stepId: step.id })}>重试此步骤</Button>}</div>
          <p className="mt-1 text-caption text-secondary">{definition.kind === 'wait' ? '等待用户回答' : `执行 Agent：${agents.find(agent => agent.id === definition.agentId)?.name ?? definition.agentId}`}</p>
          <p className="text-caption text-subtle">依赖：{definition.dependsOn.length ? definition.dependsOn.map(id => item.plan.steps.find(value => value.id === id)?.title ?? id).join('、') : '无'}</p>
          {definition.kind === 'agent' && <p className="break-all text-caption text-subtle">工作目录：{definition.workspaceMode === 'worktree' ? `独立工作目录（基于 ${session.cwd}；实际路径见执行记录）` : session.cwd}</p>}
          {definition.when && <p className="text-caption text-subtle">执行条件：{definition.when.stepId} 回答为「{definition.when.equals}」</p>}
          <p className="mt-2 whitespace-pre-wrap text-caption">{definition.instruction}</p>
          {!!definition.skills?.length && <p className="text-caption text-subtle">所需 Skill：{definition.skills.join('、')}</p>}
          {step?.answer !== undefined && <p className="mt-2 whitespace-pre-wrap text-caption">已保存回答：{step.answer}</p>}
          {status === 'waiting' && ['running', 'waiting'].includes(item.status) && <form className="mt-3 space-y-2" onSubmit={event => { event.preventDefault(); if (!disabled && answers[definition.id]?.trim()) onAction({ kind: 'answer', item, stepId: definition.id, answer: answers[definition.id].trim() }); }}>
            <Field label={`回答：${definition.title}`}><Textarea required maxLength={4000} disabled={disabled} value={answers[definition.id] ?? ''} onChange={event => setAnswers(current => ({ ...current, [definition.id]: event.target.value }))}/></Field>
            <Button type="submit" variant="primary" disabled={disabled || !answers[definition.id]?.trim()}>提交回答</Button>
          </form>}
          {step?.attempts.map(attempt => <details key={attempt.id} className="mt-3">
            <summary className="cursor-pointer text-caption">第 {attempt.number} 次尝试 · {statusLabels[attempt.status]}</summary>
            <p className="mt-2 text-caption text-subtle">{formatLocalDateTime(attempt.updatedAt)}{attempt.taskId ? ` · 指令 ${attempt.taskId}` : ''}</p>
            {attempt.error && <p className="mt-1 whitespace-pre-wrap text-caption text-danger">{attempt.error}</p>}
            {attempt.output && <><pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-caption">{attempt.output.text}</pre><p className="break-all text-caption text-subtle">产物指纹 {attempt.output.digest}</p></>}
            {attempt.sessionId && <a className="mt-2 inline-block text-caption text-link hover:underline" href={sessionPath(attempt.sessionId)} onClick={event => { if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) { event.preventDefault(); onSelectSession(attempt.sessionId!); } }}>查看此尝试的执行记录</a>}
          </details>)}
        </li>;
      })}
    </ol>
    {!item.compare && <details className="rounded-lg border border-default p-3"><summary className="cursor-pointer text-caption font-semibold">保存为流程模板</summary><form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); if (!disabled && templateName.trim()) onAction({ kind: 'template', item, name: templateName.trim() }); }}><div className="min-w-0 flex-1"><Field label="模板名称"><Input required maxLength={200} disabled={disabled} value={templateName} onChange={event => setTemplateName(event.target.value)}/></Field></div><Button type="submit" disabled={disabled || !templateName.trim()}>保存模板</Button></form><p className="mt-2 text-caption text-subtle">保存步骤定义与执行角色；再次运行时填写新的目标。</p></details>}
  </div>;
}

function ExecutionRequest({ request, title, disabled, onAnswer }: { request: WorkItemRequest; title: string; disabled: boolean; onAnswer(answer: string): void }) {
  const [answer, setAnswer] = useState('');
  return <section className="space-y-3 rounded-lg border border-default p-3">
    <h4 className="text-body font-semibold">{title} · {request.kind === 'permission' ? '需要操作授权' : '执行中提问'}</h4>
    <p className="whitespace-pre-wrap text-body">{request.text}</p>
    {request.kind === 'permission' && <pre className="whitespace-pre-wrap break-all text-body">{permissionDetails(request.operation)}</pre>}
    {request.kind === 'permission' ? <div className="flex gap-2"><Button disabled={disabled} onClick={() => onAnswer('reject')}>拒绝此操作</Button>{canApproveOperation(request.operation) && <Button variant="primary" disabled={disabled} onClick={() => onAnswer('approve')}>批准此操作</Button>}</div> : <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (!disabled && answer.trim()) onAnswer(answer.trim()); }}><Field label={`执行回答：${title}`}><Textarea required maxLength={4000} disabled={disabled} value={answer} onChange={event => setAnswer(event.target.value)}/></Field><Button type="submit" variant="primary" disabled={disabled || !answer.trim()}>发送执行回答</Button></form>}
  </section>;
}

const revisable = ['awaiting_confirmation', 'running', 'waiting', 'failed'];
const sourceLabels = { create: '创建', human: '人工修改', agent: 'Agent 修改' } as const;
const actorLabels = { creator: '目标创建人', installation_owner: '安装管理员' } as const;
function stepTitles(item: WorkItem) {
  return new Map([...(item.planHistory ?? []).flatMap(version => version.plan.steps), ...(item.pendingRevision?.plan.steps ?? []), ...item.plan.steps].map(step => [step.id, step.title]));
}

function ImpactSummary({ impact, titles }: { impact: WorkRevisionImpact; titles: Map<string, string> }) {
  const rows: Array<[string, string[]]> = [['保留结果', impact.keep], ['作废并重跑', impact.rerun], ['先停止', impact.stop], ['作废已完成结果', impact.discard ?? []], ['删除', impact.remove], ['新增', impact.add]];
  return <ul className="space-y-1 text-caption" aria-label="修订影响">
    {rows.map(([label, ids]) => <li key={label}><span className="font-semibold">{label}：</span>{ids.length ? ids.map(id => titles.get(id) ?? id).join('、') : '无'}</li>)}
  </ul>;
}

/** 编辑完整计划 JSON → 预览影响 → 提交；预览与提交绑定同一修订号和同一份计划。 */
function PlanRevision({ item, sessionId, disabled, onAction }: { item: WorkItem; sessionId: string; disabled: boolean; onAction(action: Action): void }) {
  const [draft, setDraft] = useState(() => JSON.stringify(item.plan, null, 2));
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<{ text: string; revision: number; result: WorkRevisionPreview } | undefined>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const parse = (): WorkPlan => {
    try { return JSON.parse(draft) as WorkPlan; } catch { throw new Error('计划不是合法的 JSON'); }
  };
  const previewed = preview?.text === draft && preview.revision === item.revision ? preview.result : undefined;
  const runPreview = async () => {
    setError(''); setPreview(undefined); setBusy(true);
    try { setPreview({ text: draft, revision: item.revision, result: await api.previewWorkRevision(sessionId, item.id, { expectedRevision: item.revision, plan: parse() }) }); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  const history = item.planHistory ?? [];
  return <div className="space-y-3">
    {revisable.includes(item.status) && <details className="rounded-lg border border-default p-3">
      <summary className="cursor-pointer text-caption font-semibold">修改计划</summary>
      <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); if (!disabled && previewed) onAction({ kind: 'revise', item, plan: parse(), ...(reason.trim() ? { reason: reason.trim() } : {}) }); }}>
        <p className="text-caption text-subtle">编辑完整计划（格式同创建时的 plan），先预览影响再提交。未受影响的已完成步骤保留结果；受影响的步骤作废结果并重跑；运行中的受影响步骤会先停止，无法证明停止时修订失败、计划不变；停下的那次执行结果未知，在它的执行记录里核对（标为失败或已完成）之前，这一步保持待执行，同一工作区里的其他新步骤也会等待，核对后才重跑。</p>
        {error && <Banner tone="danger">修订未提交：{error}</Banner>}
        <Field label="计划 JSON"><Textarea rows={12} value={draft} disabled={disabled || busy} onChange={event => setDraft(event.target.value)} className="font-mono"/></Field>
        <Field label="修改原因"><Input maxLength={2000} value={reason} disabled={disabled || busy} onChange={event => setReason(event.target.value)} placeholder="可选，记录在版本历史中"/></Field>
        {previewed && <section aria-label="修订影响预览" className="space-y-2 rounded bg-muted p-2">
          <p className="text-caption font-semibold">提交后成为 v{previewed.nextVersion}</p>
          <ImpactSummary impact={previewed.impact} titles={new Map([...stepTitles(item), ...parse().steps.map(step => [step.id, step.title] as const)])}/>
        </section>}
        <div className="flex gap-2">
          <Button type="button" disabled={disabled || busy} onClick={() => void runPreview()}>预览影响</Button>
          <Button type="submit" variant="primary" disabled={disabled || busy || !previewed}>提交修订</Button>
        </div>
      </form>
    </details>}
    <details className="rounded-lg border border-default p-3">
      <summary className="cursor-pointer text-caption font-semibold">计划版本历史（{history.length}）</summary>
      <ol className="mt-3 space-y-2" aria-label="计划版本历史">
        {history.slice().reverse().map(version => <li key={version.version} className="space-y-1">
          <p className="text-caption font-semibold">v{version.version} · {sourceLabels[version.source]}{version.actor ? ` · ${actorLabels[version.actor]}` : ''} · {formatLocalDateTime(version.createdAt)}</p>
          {version.reason && <p className="whitespace-pre-wrap text-caption">原因：{version.reason}</p>}
          {version.impact && <ImpactSummary impact={version.impact} titles={stepTitles(item)}/>}
          <details><summary className="cursor-pointer text-caption">查看此版本计划</summary><pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-caption">{JSON.stringify(version.plan, null, 2)}</pre></details>
        </li>)}
      </ol>
    </details>
  </div>;
}
