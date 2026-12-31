import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import type { NodeDispatch, NodeSummary, PermissionMode } from '@dutydeck/shared';
import { nodesApi } from '../api';
import { requestId } from '../lib/request-id';
import { queryKeys } from '../queries';
import { nodeDispatchDrafts } from '../sessions/new-session-drafts';
import { permissionLabels } from '../sessions/status';
import { supportedPermissionModes } from '../sessions/useNewSession';
import { Banner, Button, Dialog, Field, IconButton, Input, Select, Textarea } from '../ui/primitives';
import { toastStore } from '../ui/useToasts';
import { nodeSeenText } from './node-display';

type Props = {
  node: NodeSummary;
  goal: string;
  onGoalChange(goal: string): void;
  /** 新建任务里的机器选择；从机器列表打开时不需要。 */
  machineSelect?(disabled: boolean): ReactNode;
  onClose(): void;
  onDispatched(dispatch: NodeDispatch): void;
};

/** 把任务派给另一台机器。机器离线时用最近一次上报的 Agent 和目录，由用户决定是否等它上线。 */
export function NodeTaskDialog({ node, goal, onGoalChange, machineSelect, onClose, onDispatched }: Props) {
  const client = useQueryClient();
  const info = node.info;
  const agents = (info?.agents ?? []).filter(agent => agent.protocol !== 'pty');
  const canCreate = Boolean(info?.allow.includes('tasks')) && agents.length > 0;
  const canTrust = Boolean(info?.allow.includes('approvals'));
  // 上次提交没收到确认：目标没变时恢复当时的选择，再次提交仍是同一项任务。
  const [unconfirmed] = useState(() => { const draft = nodeDispatchDrafts.get(node.id); return draft?.prompt === goal.trim() ? draft : undefined; });
  const [agentId, setAgentId] = useState(unconfirmed?.agentId ?? '');
  const [cwd, setCwd] = useState(unconfirmed?.cwd ?? '');
  const [chosenMode, setChosenMode] = useState<PermissionMode | ''>(unconfirmed?.permissionMode ?? '');
  const [confirmedAgentId, setConfirmedAgentId] = useState<string>();
  const [waitForNode, setWaitForNode] = useState(false);
  const agent = agents.find(item => item.id === agentId) ?? agents[0];
  const modes = supportedPermissionModes(agent).filter(mode => mode !== 'full-trust' || canTrust);
  const permissionMode = chosenMode && modes.includes(chosenMode) ? chosenMode : agent && modes.includes(agent.permissionMode) ? agent.permissionMode : 'ask';

  const submit = useMutation({
    retry: false,
    mutationFn: async (redispatch: boolean) => {
      const input = { agentId: agent!.id, prompt: goal.trim(), ...(cwd.trim() ? { cwd: cwd.trim() } : {}), permissionMode };
      // 原样重试沿用编号，用户确认没有执行后才重新派发。
      const { id: previousId, ...previous } = nodeDispatchDrafts.get(node.id) ?? {};
      const id = !redispatch && previousId && JSON.stringify(previous) === JSON.stringify(input) ? previousId : requestId();
      nodeDispatchDrafts.set(node.id, { id, ...input });
      const dispatch = await nodesApi.dispatch(node.id, { id, ...input }, waitForNode);
      if (dispatch.state === 'unknown') return dispatch;
      nodeDispatchDrafts.delete(node.id);
      if (dispatch.state === 'failed') throw new Error(dispatch.error);
      if (dispatch.state === 'cancelled') throw new Error('上次提交的这项任务已经取消，没有执行。再次提交会重新派活。');
      return dispatch;
    },
    onSuccess: dispatch => {
      if (dispatch.state === 'unknown') return;
      onGoalChange('');
      if (dispatch.state === 'queued') toastStore.push({ kind: 'info', title: `任务已排队，「${node.name}」上线后自动开始` });
      else if (dispatch.state === 'delivering') toastStore.push({ kind: 'info', title: `任务已发给「${node.name}」，正在等它确认` });
      onDispatched(dispatch);
    },
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.nodes() })
  });
  const pending = submit.isPending;
  const disabled = !canCreate || !goal.trim() || (!node.online && !waitForNode) || (permissionMode === 'full-trust' && confirmedAgentId !== agent?.id);

  return <Dialog open onClose={onClose} label="创建新任务" size="sm" closeOnEscape={!pending} closeOnScrim={!pending}>
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); if (!disabled && !pending) submit.mutate(false); }}>
      <Dialog.Header>
        <div><h2 className="text-title font-semibold text-primary">创建新任务</h2><p className="mt-1 text-caption text-subtle">任务在「{node.name}」上执行。</p></div>
        <span className="ml-auto"><IconButton label="关闭" onClick={onClose} disabled={pending}><X size={16}/></IconButton></span>
      </Dialog.Header>
      <Dialog.Body><div className="space-y-4">
        {machineSelect?.(pending)}
        {!info ? <Banner tone="warning">「{node.name}」还没有连上过，暂时不知道它有哪些 Agent 和目录。请先在那台机器上启动 Dutydeck。</Banner>
          : !info.allow.includes('tasks') ? <Banner tone="warning">「{node.name}」只允许查看，不允许主服务新建任务。需要时在那台机器上运行 <code>dutydeck node permissions --allow tasks</code>。</Banner>
          : agents.length === 0 ? <Banner tone="warning">「{node.name}」上没有可用的 Agent。请先在那台机器上安装并登录。</Banner>
          : <>
            {!node.online && <Banner tone="warning">
              <strong className="block">「{node.name}」现在{nodeSeenText(node)}</strong>
              <label className="mt-2 flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={waitForNode} disabled={pending} onChange={event => setWaitForNode(event.target.checked)}/><span>等它上线后自动开始。任务只会在这台机器上执行，不会改派；开始前可以在「设置与接入 · 机器」里取消。</span></label>
            </Banner>}
            <Field label="任务目标"><Textarea autoFocus required aria-label="任务目标" value={goal} disabled={pending} rows={3} className="resize-y" onChange={event => onGoalChange(event.target.value)} placeholder="例如：修复登录超时问题，补齐回归测试并通过构建"/></Field>
            <Field label="工作目录" hint={`这台机器允许的目录：${info.directories.join('、')}。留空使用第一个。`}>
              <Input list="node-task-directories" value={cwd} disabled={pending} placeholder={info.directories[0]} onChange={event => { setCwd(event.target.value); setConfirmedAgentId(undefined); }}/>
            </Field>
            <datalist id="node-task-directories">{info.directories.map(directory => <option key={directory} value={directory}/>)}</datalist>
            <Field label="执行任务的 Agent"><Select value={agent!.id} disabled={pending} onChange={event => { setAgentId(event.target.value); setChosenMode(''); }}>{agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Field>
            <Field label="操作权限" hint={permissionMode === 'full-trust' ? '完全信任会跳过操作确认，只用于你信任的任务和目录。' : undefined}><Select value={permissionMode} disabled={pending} onChange={event => setChosenMode(event.target.value as PermissionMode)}>{modes.map(mode => <option key={mode} value={mode}>{permissionLabels[mode]}</option>)}</Select></Field>
            {permissionMode === 'full-trust' && <label className="flex items-start gap-2 text-caption text-danger">
              <input type="checkbox" checked={confirmedAgentId === agent!.id} disabled={pending} onChange={event => setConfirmedAgentId(event.target.checked ? agent!.id : undefined)}/>
              确认允许 Agent 直接操作此工作目录
            </label>}
          </>}
        {submit.data?.state === 'unknown' && <Banner tone="warning">
          派发结果未知。{submit.data.error} 请在<a className="underline" href="/?panel=settings&section=nodes" target="_blank" rel="noreferrer">设置与接入 → 机器</a>按任务内容和时间核对，避免重复派发。
          <Button size="sm" className="mt-2 block" disabled={disabled || pending} onClick={() => submit.mutate(true)}>确认没有执行，重新派发</Button>
        </Banner>}
        {submit.error && <Banner tone="danger">{submit.error.message}</Banner>}
      </div></Dialog.Body>
      <Dialog.Footer>
        <Button variant="secondary" onClick={onClose} disabled={pending}>取消</Button>
        <Button type="submit" variant="primary" loading={pending} disabled={disabled} className="min-w-24">{node.online ? '创建并执行' : '排队等待'}</Button>
      </Dialog.Footer>
    </form>
  </Dialog>;
}
