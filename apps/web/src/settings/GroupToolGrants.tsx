import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PluginToolGrant } from '@dutydeck/shared';
import { pluginBindingsApi } from '../api';
import { requestId } from '../lib/request-id';
import { pluginToolGrantsQuery, queryKeys } from '../queries';
import { Banner, Button, Card, Field, Input, Select, Spinner } from '../ui/primitives';

const effectLabel = { read: '只读', write: '写入' };
const operationLabel = { invoke: '调用', reconcile: '核对执行结果' };

export function GroupToolGrants({ bindings, packages }: Awaited<ReturnType<typeof pluginBindingsApi.list>>) {
  const client = useQueryClient();
  const grants = useQuery(pluginToolGrantsQuery());
  const [bindingId, setBindingId] = useState('');
  const [toolId, setToolId] = useState('');
  const [resource, setResource] = useState('');
  const [operation, setOperation] = useState<'invoke' | 'reconcile'>('invoke');
  const available = bindings.filter(b => b.enabled && b.botAppId && packages.some(p => p.name === b.plugin && p.tools?.length));
  const binding = available.find(b => b.id === bindingId);
  const tools = packages.find(p => p.name === binding?.plugin)?.tools;
  const tool = tools?.find(item => item.id === toolId);
  const change = useMutation({
    mutationFn: (grant: PluginToolGrant | string) => typeof grant === 'string' ? pluginBindingsApi.revokeTool(grant) : pluginBindingsApi.grantTool(grant),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: queryKeys.pluginToolGrants() }); }
  });
  return <Card className="space-y-3 p-3">
    <h3 className="font-semibold">群成员工具授权</h3>
    <p className="text-caption text-secondary">授权给在内部群明确发起本轮请求的真人和白名单机器人。机器人须列入本应用的 allowedBots 并在群里明确 @ 本机器人，仅有同伴关系不够。自动任务、私聊、外部群和 Web 请求不适用。服务重启后重投原消息时，仍按原发起人判断。高危命令和审批规则照常生效。</p>
    {grants.isPending && <Spinner/>}
    {grants.error && <Banner tone="danger">{grants.error.message}</Banner>}
    {grants.data?.some(grant => grant.enabled && grant.actor.kind === 'lark_group_members') &&
      <p className="text-caption text-secondary">撤销会阻止后续调用，已提交的写入仍可能完成。</p>}
    {grants.data?.map(grant => {
      if (grant.actor.kind !== 'lark_group_members') return null;
      const { appId } = grant.actor;
      const saved = bindings.find(b => b.id === grant.bindingId && b.botAppId === appId && grant.toolId.startsWith(b.plugin + '/'));
      return <div key={grant.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-default pt-2">
        <div className="min-w-0 break-all text-caption">
          <div>{appId} · {saved ? saved.chatId ?? '使用默认绑定的所有内部群' : '未匹配绑定 ' + grant.bindingId} · 真人和白名单机器人{saved && !saved.enabled && '（绑定已停用）'}</div>
          <div>{grant.toolId} · {grant.effects.map(e => effectLabel[e]).join('、')} · {grant.operations.map(op => operationLabel[op]).join('、')} · {grant.resources.includes('*') ? '所有资源' : grant.resources.join('、')}</div>
          <div className="text-secondary">授权 ID {grant.id}</div>
        </div>
        {grant.enabled ? <Button size="sm" disabled={change.isPending} onClick={() => change.mutate(grant.id)}>撤销授权</Button> : <span>已撤销</span>}
      </div>;
    })}
    {available.length > 0 && <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      if (!binding?.botAppId || !tool || !resource.trim()) return;
      change.mutate({ id: requestId(), actor: { kind: 'lark_group_members', appId: binding.botAppId }, bindingId, toolId,
        resources: [resource.trim()], effects: [tool.effect], operations: [operation], enabled: true }, { onSuccess: () => setResource('') });
    }}>
      <Field label="授权绑定" hint={binding && !binding.chatId ? '所有使用默认绑定的内部群都会获得此权限。群有单独的插件绑定时，即使停用该群的插件绑定，也不会回退到默认绑定。' : undefined}>
        <Select value={bindingId} onChange={event => { setBindingId(event.target.value); setToolId(''); setOperation('invoke'); setResource(''); }}>
          <option value="">选择已启用的绑定</option>
          {available.map(b => <option key={b.id} value={b.id}>{b.plugin} · {b.botAppId} · {b.chatId ?? '机器人默认'}</option>)}
        </Select>
      </Field>
      <Field label="授权工具"><Select disabled={!binding} value={toolId} onChange={event => { setToolId(event.target.value); setOperation('invoke'); setResource(''); }}>
        <option value="">选择工具</option>
        {tools?.map(t => <option key={t.id} value={t.id}>{t.id}（{effectLabel[t.effect]}）</option>)}
      </Select></Field>
      {tool?.effect === 'write' && <Field label="授权操作"><Select value={operation} onChange={event => setOperation(event.target.value as typeof operation)}>
        <option value="invoke">调用</option><option value="reconcile">核对执行结果</option>
      </Select></Field>}
      <Field label="授权资源" hint="填写工具定义的一个资源标识。* 会放开该工具的所有资源。"><Input value={resource} maxLength={1000} onChange={event => setResource(event.target.value)}/></Field>
      <Button type="submit" disabled={!tool || !resource.trim() || !grants.data || change.isPending}>授权给群成员</Button>
    </form>}
    {change.error && <Banner tone="danger">{change.error.message}</Banner>}
  </Card>;
}
