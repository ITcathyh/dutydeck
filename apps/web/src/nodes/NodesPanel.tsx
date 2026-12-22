import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { nodeCapabilityLabels, type NodeDispatch, type NodeSummary } from '@dutydeck/shared';
import { nodesApi } from '../api';
import { instanceHomePath } from '../lib/instance';
import { formatRecordedTime } from '../lib/format-time';
import { nodesQuery, queryKeys } from '../queries';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Badge, Banner, Button, Card, Field, Input, Spinner } from '../ui/primitives';
import { QueryErrorBanner } from '../ui/QueryErrorBanner';
import { dispatchStatusText, nodeSeenText, nodeSessionPath } from './node-display';
import { NodeTaskDialog } from './NodeTaskDialog';

/** 设置与接入 · 机器：接入、查看、改名、移除其他机器，以及派给它们的任务。 */
export function NodesPanel() {
  const client = useQueryClient();
  const query = useQuery(nodesQuery());
  const refresh = () => { void client.invalidateQueries({ queryKey: queryKeys.nodes() }); void client.invalidateQueries({ queryKey: queryKeys.instances() }); };
  const [removing, setRemoving] = useState<NodeSummary>();
  const [target, setTarget] = useState<NodeSummary>();
  const [goal, setGoal] = useState('');
  const remove = useMutation({ mutationFn: nodesApi.remove, onSuccess: () => setRemoving(undefined), onSettled: refresh });
  const cancel = useMutation({ mutationFn: nodesApi.cancelDispatch, onSettled: refresh });
  const { nodes = [], dispatches = [], link } = query.data ?? {};
  return <section aria-labelledby="control-nodes">
    <h3 id="control-nodes" className="text-title font-semibold text-primary">机器</h3>
    <p className="mt-1 text-caption text-subtle">把其他机器上的 Dutydeck 接到这里，统一查看并选机器派活。由那台机器主动连过来，它不用开放端口；能看哪些目录、能不能派活，都在那台机器上决定。</p>
    {link?.joined && <div className="mt-3"><Banner tone="info">这台机器自己也接入了主服务 {link.url}，{link.state === 'connected' ? '当前已连接' : `当前未连接${link.error ? `：${link.error}` : ''}`}。开放范围用 <code>dutydeck node permissions</code> 在本机调整。</Banner></div>}
    <JoinCard/>
    {query.isLoading ? <div className="mt-4"><Spinner label="正在读取机器…"/></div> : query.isError ? <div className="mt-4"><QueryErrorBanner query={query}>读取机器列表失败</QueryErrorBanner></div>
      : nodes.length === 0 ? <p className="mt-4 text-caption text-subtle">还没有接入其他机器。</p>
      : <ul aria-label="已接入的机器" className="mt-4 space-y-3">{nodes.map(node => <li key={node.id}><NodeCard node={node} onChanged={refresh} onRemove={() => { remove.reset(); setRemoving(node); }} onCreateTask={() => setTarget(node)}/></li>)}</ul>}
    {dispatches.length > 0 && <Card padding="md" className="mt-4">
      <h4 className="text-body font-semibold text-primary">派给其他机器的任务</h4>
      <ul aria-label="派给其他机器的任务" className="mt-2 divide-y divide-subtle">{dispatches.map(dispatch => <DispatchRow key={dispatch.id} dispatch={dispatch} online={nodes.some(node => node.id === dispatch.nodeId && node.online)} cancelling={cancel.isPending} onCancel={() => cancel.mutate(dispatch.id)}/>)}</ul>
      {cancel.error && <div className="mt-2"><Banner tone="danger">{cancel.error.message}</Banner></div>}
    </Card>}
    <ConfirmDialog open={Boolean(removing)} tone="danger" title={`移除「${removing?.name}」？`} description="立即断开这台机器，它的接入凭据随之失效。那台机器上的任务和记录不受影响；还没发出的排队任务会取消，已发出、没有结果的会标为结果未知。" confirmLabel="移除" busy={remove.isPending} error={remove.error?.message} onCancel={() => setRemoving(undefined)} onConfirm={() => { if (removing) remove.mutate(removing.id); }}/>
    {target && <NodeTaskDialog node={nodes.find(node => node.id === target.id) ?? target} goal={goal} onGoalChange={setGoal} onClose={() => setTarget(undefined)} onDispatched={dispatch => { setTarget(undefined); if (dispatch.sessionId) window.location.assign(nodeSessionPath(dispatch.nodeId, dispatch.sessionId)); }}/>}
  </section>;
}

function JoinCard() {
  const [name, setName] = useState('');
  const create = useMutation({ mutationFn: () => nodesApi.createJoinCode(name.trim() || undefined) });
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  const address = local ? 'https://主服务地址' : window.location.origin;
  return <Card padding="md" className="mt-4">
    <h4 className="text-body font-semibold text-primary">接入一台机器</h4>
    <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); create.mutate(); }}>
      <div className="min-w-48 flex-1"><Field label="机器名称（可选）" hint="留空使用那台机器的主机名"><Input value={name} maxLength={80} onChange={event => setName(event.target.value)} placeholder="例如：笔记本"/></Field></div>
      <Button type="submit" variant="primary" loading={create.isPending}>生成加入口令</Button>
    </form>
    {create.error && <div className="mt-3"><Banner tone="danger">{create.error.message}</Banner></div>}
    {create.data && <div className="mt-3 space-y-2 text-caption text-secondary">
      <p>1. 在那台机器上运行下面的命令，把目录换成允许主服务使用的目录：</p>
      <code className="block break-all rounded-md bg-muted p-2 text-primary">dutydeck node join {address} --allow-dir ~/code --allow tasks</code>
      <p>2. 按提示粘贴口令。{formatRecordedTime(create.data.expiresAt)} 前有效，只能用一次，关闭后不再显示：</p>
      <code aria-label="加入口令" className="block break-all rounded-md bg-muted p-2 text-primary">{create.data.code}</code>
      <p>去掉 <code>--allow tasks</code> 就只能查看。加上后，主服务能让那台机器上的 Agent 以你的身份执行命令；目录只限制任务从哪里开始，不是沙箱。</p>
      {!local && window.location.protocol === 'http:' && <p className="text-warning">当前地址是明文 http。请换成 https 地址；确认网络可信时才在命令后加 <code>--insecure-http</code>。</p>}
    </div>}
  </Card>;
}

function NodeCard({ node, onChanged, onRemove, onCreateTask }: { node: NodeSummary; onChanged(): void; onRemove(): void; onCreateTask(): void }) {
  const [name, setName] = useState<string>();
  const rename = useMutation({ mutationFn: (value: string) => nodesApi.rename(node.id, value), onSuccess: () => setName(undefined), onSettled: onChanged });
  const info = node.info;
  return <Card as="article" padding="md">
    <div className="flex flex-wrap items-center gap-2"><h4 className="text-body font-semibold text-primary">{node.name}</h4><Badge tone={node.online ? 'success' : 'neutral'}>{node.online ? '在线' : '离线'}</Badge></div>
    <p className="mt-1 text-caption text-subtle">{[...(node.online ? [] : [nodeSeenText(node)]), ...(info ? [info.hostname, `Dutydeck ${info.version}`] : [])].join(' · ')}</p>
    {info && <dl className="mt-3 space-y-1 text-caption text-secondary">
      <div><dt className="inline font-semibold">允许的目录：</dt><dd className="inline break-all">{info.directories.join('、')}</dd></div>
      <div><dt className="inline font-semibold">允许主服务：</dt><dd className="inline">{['查看这些目录里的任务', ...info.allow.map(item => nodeCapabilityLabels[item])].join('、')}</dd></div>
      <div><dt className="inline font-semibold">可用 Agent：</dt><dd className="inline">{info.agents.map(agent => agent.name).join('、') || '无'}</dd></div>
    </dl>}
    {name === undefined ? <div className="mt-3 flex flex-wrap gap-2">
      <Button variant="primary" disabled={!info?.allow.includes('tasks')} onClick={onCreateTask}>派任务</Button>
      <Button variant="secondary" onClick={() => window.location.assign(instanceHomePath(node.id))}>查看任务</Button>
      <Button variant="secondary" onClick={() => { rename.reset(); setName(node.name); }}>改名</Button>
      <Button variant="secondary" onClick={onRemove}>移除</Button>
    </div> : <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); if (name.trim()) rename.mutate(name.trim()); }}>
      <div className="min-w-48 flex-1"><Field label="新名称"><Input autoFocus value={name} maxLength={80} onChange={event => setName(event.target.value)}/></Field></div>
      <Button type="submit" variant="primary" loading={rename.isPending} disabled={!name.trim()}>保存</Button><Button variant="secondary" disabled={rename.isPending} onClick={() => setName(undefined)}>取消</Button>
    </form>}
    {rename.error && <div className="mt-2"><Banner tone="danger">{rename.error.message}</Banner></div>}
  </Card>;
}

function DispatchRow({ dispatch, online, cancelling, onCancel }: { dispatch: NodeDispatch; online: boolean; cancelling: boolean; onCancel(): void }) {
  return <li className="flex flex-wrap items-center gap-3 py-2">
    <div className="min-w-0 flex-1">
      <p className="truncate text-body text-primary" title={dispatch.prompt}>{dispatch.prompt}</p>
      <p className="text-caption text-subtle">{dispatch.nodeName} · {dispatchStatusText(dispatch, online)} · {formatRecordedTime(dispatch.createdAt)}</p>
      {dispatch.error && <p className="text-caption text-danger">{dispatch.error}</p>}
    </div>
    {dispatch.state === 'queued' && <Button variant="secondary" disabled={cancelling} onClick={onCancel}>取消</Button>}
    {dispatch.sessionId && dispatch.state !== 'unknown' && <Button variant="secondary" onClick={() => window.location.assign(nodeSessionPath(dispatch.nodeId, dispatch.sessionId!))}>打开</Button>}
  </li>;
}
