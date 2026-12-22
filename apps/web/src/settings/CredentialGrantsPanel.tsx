import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { credentialGrantsApi, type CredentialUseView } from '../api';
import { credentialGrantsQuery, queryKeys } from '../queries';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Banner, Button, Card } from '../ui/primitives';

const time = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });
const results: Record<CredentialUseView['result'], string> = { issued: '已取得凭据，命令还没结束', succeeded: '命令成功', failed: '命令失败', unreported: '已取得凭据，命令结果未回报', refused: '已拒绝，命令没有执行' };

const identityText = (use: CredentialUseView) => use.actingAs ? `${use.identity === 'owner' ? '机器主人' : '授权人'} ${use.actingAs.name ?? use.actingAs.openId}` : use.identity === 'requester' ? '请求人本人' : use.identity === 'bot' ? '机器人账号' : '未确定身份';
/** 各请求人对外部系统的授权与最近使用；没有相关插件、也没有留下授权时不显示。 */
export function CredentialGrantsPanel() {
  const queryClient = useQueryClient();
  const query = useQuery(credentialGrantsQuery());
  const [confirming, setConfirming] = useState<string>();
  const revoke = useMutation({ mutationFn: credentialGrantsApi.revoke, onSuccess: async () => { setConfirming(undefined); await queryClient.invalidateQueries({ queryKey: queryKeys.credentialGrants() }); } });
  if (query.error) return <Banner tone="danger">外部系统授权没能加载：{query.error.message}</Banner>;
  if (!query.data || !query.data.providers.length && !query.data.grants.length && !query.data.delegations.length && !query.data.uses.length) return null;
  const { grants, delegations, uses } = query.data;
  const grant = grants.find(item => item.id === confirming), delegation = delegations.find(item => item.id === confirming);
  const ask = (id: string) => { revoke.reset(); setConfirming(id); };
  return <section className="space-y-3" aria-label="外部系统授权">
    <h2 className="text-title font-semibold">外部系统授权</h2>
    <p className="text-caption text-secondary">机器人访问外部系统时，按插件配置使用机器人账号，或当轮请求人自己的授权。本人也可以在飞书里让机器人撤销。</p>
    <Banner tone="warning">这不是沙箱。Agent 和 Dutydeck 用同一个系统用户运行，恶意命令仍可能读到这台机器上你自己的登录文件，也可能冒充管理员放宽代写范围。请开启强制风控，不要在这台机器上保留代写用不到的个人登录，并用独立的系统用户运行 Dutydeck。</Banner>
    <h3 className="font-medium">个人授权</h3>
    {!grants.length && <p className="text-caption text-secondary">还没有人授权。</p>}
    {grants.map(item => <Card key={item.id} className="flex flex-wrap items-center gap-2 p-3">
      <div className="min-w-0 flex-1"><strong>{item.displayName}</strong><p className="break-all text-caption text-secondary">飞书用户 {item.openId} · 机器人 {item.appId}{item.account ? ` · 外部账号 ${item.account}` : ''} · {time(item.updatedAt)} 授权</p></div>
      <Button type="button" onClick={() => ask(item.id)}>撤销授权</Button>
    </Card>)}
    {delegations.length > 0 && <><h3 className="font-medium">允许别人代写</h3>
      <p className="text-caption text-secondary">由身份本人确认，管理员只能撤销。机器主人预设的范围在上面的插件绑定里修改。</p>
      {delegations.map(item => <Card key={item.id} className="flex flex-wrap items-center gap-2 p-3">
        <div className="min-w-0 flex-1"><strong>{item.displayName}</strong><p className="break-all text-caption text-secondary">以飞书用户 {item.openId} 的身份 · 机器人 {item.appId} · 资源 {item.resources.join('、')} · {item.operations.map(operation => `${operation.label}${operation.restricted ? '（高危）' : ''}`).join('、')} · {item.chats ? `只限群 ${item.chats.join('、')}` : '沿用机器人使用范围'}{item.allowAutomated ? ' · 允许自动触发' : ''} · {time(item.expiresAt)} 到期</p></div>
        <Button type="button" onClick={() => ask(item.id)}>撤销代写</Button>
      </Card>)}</>}
    {uses.length > 0 && <details><summary className="cursor-pointer font-medium">最近使用（{uses.length} 次）</summary>
      <ul className="mt-2 space-y-1 text-caption">{uses.map(use => <li key={use.id} className="break-all">{time(use.startedAt)} · {use.displayName} · 应 {use.requesterOpenId ? use.requesterName ?? use.requesterOpenId : use.automated ? '自动触发的任务' : '无法核实的请求人'}{use.contributors?.length ? `（${use.contributors.map(person => person.name ?? person.openId).join('、')} 中途补充）` : ''} 的要求 · 身份：{identityText(use)} · {use.operation?.label ?? (use.access === 'write' ? '写入' : '只读')}{use.resources ? ` ${use.resources.join('、')}` : ''} · {results[use.result]}</li>)}</ul>
    </details>}
    <ConfirmDialog open={Boolean(grant ?? delegation)} title={delegation ? '撤销这份代写？' : '撤销这份授权？'} description={delegation ? `撤销后，别人不能再让机器人以 ${delegation.openId} 的身份操作「${delegation.displayName}」，需要本人重新确认。已经完成的操作不受影响。` : `撤销后，机器人不能再以 ${grant?.openId ?? ''} 的身份访问「${grant?.displayName ?? ''}」，需要对方重新授权。已经完成的操作不受影响。`} confirmLabel={delegation ? '撤销代写' : '撤销授权'} tone="danger" busy={revoke.isPending} error={revoke.error?.message}
      onConfirm={() => { if (confirming) revoke.mutate(confirming); }} onCancel={() => { if (!revoke.isPending) setConfirming(undefined); }}/>
  </section>;
}
