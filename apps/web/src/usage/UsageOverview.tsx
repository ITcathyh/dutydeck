import { formatZhDateTime24h } from '../lib/format-time';
import { managementGroupsQuery, queryKeys, usageSummaryQuery } from '../queries';
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UsageBackgroundBudget, UsageCapStatus, UsageCapTarget, UsageCategory } from '@dutydeck/shared';
import { api, type LarkBotConfig, type UsageSummaryWindow, type UsageGroupResponse as UsageGroup } from '../api';
import { Banner, Button, Card, EmptyState, Field, Input, Select, Spinner, Tabs } from '../ui/primitives';
import { SessionInsightOverview } from '../insight/SessionInsightOverview';
import { count, usageText, usd } from './usageFormat';
import { AccountQuotas } from './AccountQuotas';
import { UsageDetail } from './UsageDetail';
import { QueryErrorBanner } from '../ui/QueryErrorBanner';

type UsageRange = 'month' | 'week';
export type UsageView = 'cost' | 'detail' | 'insight';

const categoryLabels: Record<UsageCategory, string> = { explicit: '显式请求', proactive: '主动介入', scheduled: '定时', background: '后台' };
function UsageList({ title, rows, label }: { title: string; rows: UsageGroup[]; label(row: UsageGroup): string }) {
  return <section aria-label={title} className="space-y-2">
    <h3 className="text-body font-semibold">{title}</h3>
    {rows.length ? <ul className="divide-y divide-subtle rounded-md border border-subtle bg-surface">
      {rows.map(row => <li key={`${row.appId}:${row.chatId}:${row.actorId}:${row.category}`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 p-3">
        <span className="min-w-0 break-all text-body text-primary">{label(row)}</span>
        <span className="text-caption text-secondary">{usageText(row)}</span>
      </li>)}
    </ul> : <p className="text-caption text-secondary">暂无记录。</p>}
  </section>;
}

// 用量汇总与月度上限都跨所有 Bot，服务端只对安装管理员开放；只在「用量与成本」打开时挂载。
export function UsageOverview({ bots, initialView = 'cost', onViewChange, onOpenSession, onOpenTask, onCompare }: {
  bots: LarkBotConfig[];
  /** 深链 panel=usage&view=insight 恢复到会话分析 tab；缺省为费用 tab。 */
  initialView?: UsageView;
  onViewChange?(view: UsageView): void;
  onOpenSession?(sessionId: string): void;
  /** 从用量明细跳到任务详情（会话页）。 */
  onOpenTask?(sessionId: string): void;
  onCompare?(leftSessionId: string, rightSessionId: string): void;
}) {
  const [view, setView] = useState<UsageView>(initialView);
  const [range, setRange] = useState<UsageRange>('month');
  const summary = useQuery(usageSummaryQuery());
  const groups = useQuery({ ...managementGroupsQuery(), enabled: bots.length > 0 });
  const botName = (appId?: string) => appId ? bots.find(bot => bot.appId === appId)?.name ?? appId : '未归属 Bot（Web 任务等）';
  const chatName = (chatId?: string) => chatId ? groups.data?.groups.find(group => group.chatId === chatId)?.name ?? chatId : '';

  const changeView = (next: UsageView) => { setView(next); onViewChange?.(next); };
  const viewTabs = <Tabs<UsageView>
    value={view}
    onChange={changeView}
    label="用量与成本视图"
    items={[{ id: 'cost', label: '费用' }, { id: 'detail', label: '明细' }, { id: 'insight', label: '会话分析' }]}
  />;

  // 明细 tab 有自己的查询；费用汇总失败或 pending 都不应阻塞它。
  if (view === 'detail') return <div className="space-y-4">{viewTabs}<UsageDetail botName={botName} onOpenTask={sessionId => onOpenTask?.(sessionId)}/></div>;

  // 会话分析 tab 不依赖费用查询：费用接口失败或 pending 都不应阻塞分析汇总。
  if (view === 'insight') {
    return <div className="space-y-4">
      {viewTabs}
      <SessionInsightOverview
        onOpenSession={sessionId => onOpenSession?.(sessionId)}
        onCompare={(left, right) => onCompare?.(left, right)}
      />
    </div>;
  }

  if (summary.isPending) return <div className="space-y-4">{viewTabs}<Spinner label="正在读取用量…"/></div>;
  if (summary.isError) return <div className="space-y-4">{viewTabs}<QueryErrorBanner query={summary}>用量读取失败：{summary.error.message}</QueryErrorBanner></div>;
  const window: UsageSummaryWindow = summary.data[range];

  return <div className="space-y-5">
    {viewTabs}
    <Tabs<UsageRange> value={range} onChange={setRange} label="统计区间" items={[{ id: 'month', label: '本月' }, { id: 'week', label: '近 7 天' }]}/>
    <Card as="section" tone="muted" padding="md" className="space-y-1" aria-label="合计">
      <p className="text-caption text-secondary">{range === 'month' ? '本月' : '近 7 天'}合计（自 {formatZhDateTime24h(window.since)}）</p>
      <p className="text-title font-semibold text-primary">已知费用 {usd(window.totals.costUsd)}</p>
      <p className="text-caption text-secondary">{usageText(window.totals)}</p>
      <p className="text-caption text-subtle">优先采用 Agent 上报费用；只有 token 且费率完整时估算。未知型号、缺缓存写入费率和 PTY 无用量均不能视为免费。覆盖率按有完整费用的记录数计算，未计价部分不受美元上限完整约束。编排子步骤归到发起任务所在的群。</p>
    </Card>
    <AccountQuotas botName={botName}/>
    {!window.totals.entries ? <EmptyState title="暂无用量记录" description="任务执行完一轮后会在这里出现。"/> : <>
      <UsageList title="按机器人" rows={window.bots} label={row => botName(row.appId)}/>
      <UsageList title="按群" rows={window.chats} label={row => row.chatId ? `${chatName(row.chatId)} · ${botName(row.appId)}` : '不在群内（Web 任务、后台记忆等）'}/>
      <UsageList title="按触发人" rows={window.actors} label={row => row.actorId ?? '未记录触发人'}/>
      <UsageList title="按来源" rows={window.categories} label={row => row.category ? categoryLabels[row.category] : '未分类'}/>
    </>}
    <AutomaticBudget budget={summary.data.backgroundBudget} bots={bots} botName={botName}/>
    <UsageCaps bots={bots} caps={summary.data.caps} month={summary.data.month} botName={botName} chatName={chatName} groups={groups.data?.groups ?? []}/>
  </div>;
}

function AutomaticBudget({ budget, bots, botName }: { budget?: UsageBackgroundBudget; bots: LarkBotConfig[]; botName(appId?: string): string }) {
  if (!budget) return <Card as="section" padding="md" aria-label="自动任务次数兜底"><h3 className="text-body font-semibold">自动任务每月次数上限</h3><p className="text-caption text-secondary">当前服务未返回自动任务次数配置，状态未知；美元上限无法覆盖未知费用。</p></Card>;
  const appIds = [...new Set([...bots.map(bot => bot.appId), ...Object.keys(budget.bots ?? {}), ...budget.usage.map(row => row.appId)])];
  return <Card as="section" padding="md" className="space-y-2" aria-label="自动任务次数兜底">
    <h3 className="text-body font-semibold">自动任务每月次数上限</h3>
    <p className="text-caption text-secondary">费用事前未知，启用后覆盖后台、主动介入和定时根任务；显式请求与已接纳任务的子步骤不计次，也不打断在途任务。次数持久保存，下月重计；同一任务重放不重复计次。</p>
    <p className="text-caption text-secondary">{budget.defaultMonthlyTasks === undefined ? '默认未启用：美元上限无法覆盖未知费用，未配置次数上限的机器人仍有预算覆盖缺口。' : `默认每机器人每月 ${count(budget.defaultMonthlyTasks)} 次；机器人单独配置优先。`}</p>
    {appIds.length > 0 && <ul className="space-y-1 text-caption text-secondary">{appIds.map(appId => {
      const limit = budget.bots?.[appId] ?? budget.defaultMonthlyTasks;
      const used = budget.usage.find(row => row.appId === appId)?.tasks ?? 0;
      return <li key={appId}>{botName(appId)}：本月已准入 {count(used)} 次；{limit === undefined ? '未配置次数兜底' : `上限 ${count(limit)} 次`}</li>;
    })}</ul>}
    <p className="text-caption text-subtle">安装管理员可通过服务配置设置默认或单机器人月度次数；本页展示当前配置。</p>
  </Card>;
}

type CapScope = UsageCapTarget['scope'];
const limitFields = [
  { key: 'monthlyCostUsd', label: '每月上限（美元）', step: '0.01', used: 'costUsd', text: (used: string, limit: string) => `本月 ${used} / 上限 ${limit}`, format: usd },
  { key: 'monthlyTokens', label: '每月 token 上限', step: '1', used: 'tokens', text: (used: string, limit: string) => `token ${used} / 上限 ${limit}`, format: count },
  { key: 'monthlyTasks', label: '每月任务次数上限', step: '1', used: 'tasks', text: (used: string, limit: string) => `任务 ${used} 次 / 上限 ${limit} 次`, format: count }
] as const;
const noAmounts = { monthlyCostUsd: '', monthlyTokens: '', monthlyTasks: '' };
const capId = (cap: UsageCapTarget) => [cap.scope, cap.appId, cap.chatId ?? '', cap.actorId ?? ''].join(':');

function UsageCaps({ bots, caps, month, botName, chatName, groups }: { bots: LarkBotConfig[]; caps: UsageCapStatus[]; month: UsageSummaryWindow; botName(appId?: string): string; chatName(chatId?: string): string; groups: Array<{ chatId: string; name: string; bots: Array<{ appId: string }> }> }) {
  const qc = useQueryClient();
  const [scope, setScope] = useState<CapScope>('bot');
  const [pickedAppId, setAppId] = useState('');
  // 机器人列表可能在面板打开后才读到，未选择时跟随第一个。
  const appId = pickedAppId || bots[0]?.appId || '';
  const [chatId, setChatId] = useState('');
  const [actorId, setActorId] = useState('');
  const [amounts, setAmounts] = useState<Record<keyof typeof noAmounts, string>>(noAmounts);
  // 只有点「修改」载入的那个上限，留空才表示清除该项；直接新增时留空的项保持原值。
  const [editing, setEditing] = useState('');
  const formRef = useRef({ scope, appId, chatId, actorId, amounts });
  formRef.current = { scope, appId, chatId, actorId, amounts };
  const refresh = () => void qc.invalidateQueries({ queryKey: queryKeys.usageSummary() });
  const save = useMutation({
    mutationFn: (submitted: { input: Parameters<typeof api.setUsageCap>[0]; form: string }) => api.setUsageCap(submitted.input),
    onSuccess: (_result, submitted) => {
      if (JSON.stringify(formRef.current) === submitted.form) { setAmounts(noAmounts); setEditing(''); }
      refresh();
    }
  });
  const remove = useMutation({ mutationFn: api.deleteUsageCap, onSuccess: refresh });
  // 可选的群：该 Bot 所在的群，加上本月在账本里出现过的群。
  const chatOptions = [...new Set([...groups.filter(group => group.bots.some(bot => bot.appId === appId)).map(group => group.chatId),
    ...month.chats.filter(row => row.appId === appId && row.chatId?.startsWith('oc_')).map(row => row.chatId!), ...(chatId ? [chatId] : [])])];
  const actorOptions = month.actors.flatMap(row => row.actorId?.startsWith('ou_') ? [row.actorId] : []);
  const target: UsageCapTarget = { scope, appId, ...(scope === 'group' ? { chatId } : {}), ...(scope === 'user' ? { actorId: actorId.trim() } : {}) };
  const filled = limitFields.filter(field => amounts[field.key].trim());
  const ready = Boolean(appId) && (scope !== 'group' || Boolean(chatId)) && (scope !== 'user' || actorId.trim().startsWith('ou_'))
    && filled.length > 0 && filled.every(field => Number(amounts[field.key]) > 0 && (field.step !== '1' || Number.isInteger(Number(amounts[field.key]))));
  const edit = (cap: UsageCapStatus) => {
    setScope(cap.scope); setAppId(cap.appId); setChatId(cap.chatId ?? ''); setActorId(cap.actorId ?? ''); setEditing(capId(cap));
    setAmounts({ monthlyCostUsd: String(cap.monthlyCostUsd ?? ''), monthlyTokens: String(cap.monthlyTokens ?? ''), monthlyTasks: String(cap.monthlyTasks ?? '') });
  };
  const capName = (cap: UsageCapStatus) => cap.scope === 'bot' ? `机器人 ${botName(cap.appId)}` : cap.scope === 'group' ? `群 ${chatName(cap.chatId)} · ${botName(cap.appId)}` : `成员 ${cap.actorId} · ${botName(cap.appId)}`;

  return <Card as="section" padding="md" className="space-y-3" aria-label="月度用量上限">
    <h3 className="text-body font-semibold">月度用量上限</h3>
    <p className="text-caption text-secondary">默认不设上限。每个上限可设金额、token、任务次数中的一项或几项，任一项用满后新任务在派发前被拒绝并说明原因，正在执行的任务不受影响。美元上限仅累计已知费用，未知费用不代表免费。token 按输入（不含缓存命中）、缓存写入和输出合计，不含缓存读取。任务次数按派发的任务计，编排子步骤、自动重试和恢复不重复计，排队时取消、没有发给 Agent 的退还。</p>
    <p className="text-caption text-secondary">每项用到 75% 和 95% 时各提醒一次，用满后第一次拒绝新任务时再通知一次；群和机器人上限在群里提醒，个人上限只私信本人。下月 1 日起重新计算。</p>
    {(month.totals.unknownCostEntries ?? 0) > 0 && <Banner tone="warning">部分用量未知，上限可能不准：本月有 {count(month.totals.unknownCostEntries!)} 次任务的费用算不出来（缺单价或无用量数据），没有计入上限的已用金额。可在「明细」里按型号、来源查看是哪些任务。</Banner>}
    {caps.length ? <ul className="divide-y divide-subtle rounded-md border border-subtle bg-surface">
      {caps.map(cap => <li key={capId(cap)} className="flex flex-wrap items-center justify-between gap-2 p-3">
        <span className="min-w-0 break-all text-body text-primary">{capName(cap)}</span>
        <span className="flex flex-col text-caption text-secondary">{limitFields.map(field => {
          const limit = cap[field.key];
          return limit === undefined ? null : <span key={field.key}>{field.text(field.format(cap.used[field.used]), field.format(limit))}（{Math.floor(cap.used[field.used] / limit * 100 + 1e-6)}%）</span>;
        })}</span>
        <span className="flex gap-2"><Button size="sm" onClick={() => edit(cap)}>修改</Button><Button size="sm" variant="danger" loading={remove.isPending && remove.variables !== undefined && capId(remove.variables) === capId(cap)} onClick={() => remove.mutate(cap)}>删除</Button></span>
        {cap.warnings.map(warning => <p key={warning} className="basis-full text-caption text-warning">{warning}</p>)}
      </li>)}
    </ul> : <p className="text-caption text-secondary">当前没有设置上限。</p>}
    {bots.length ? <form className="grid gap-3 sm:grid-cols-2" onSubmit={event => {
      event.preventDefault();
      if (!ready) return;
      const limits = Object.fromEntries(limitFields.flatMap((field): Array<[string, number | null]> => amounts[field.key].trim() ? [[field.key, Number(amounts[field.key])]] : editing === capId(target) ? [[field.key, null]] : []));
      save.mutate({ input: { ...target, ...limits }, form: JSON.stringify(formRef.current) });
    }}>
      <Field label="范围"><Select value={scope} onChange={event => setScope(event.target.value as CapScope)}><option value="bot">整个机器人</option><option value="group">单个群</option><option value="user">单个成员</option></Select></Field>
      <Field label="机器人"><Select value={appId} onChange={event => { setAppId(event.target.value); setChatId(''); setActorId(''); }}>{bots.map(bot => <option key={bot.appId} value={bot.appId}>{bot.name}</option>)}</Select></Field>
      {scope === 'group' && <Field label="群" hint={chatOptions.length ? undefined : '暂未发现该机器人所在的群'}><Select value={chatId} onChange={event => setChatId(event.target.value)}><option value="">选择群</option>{chatOptions.map(id => <option key={id} value={id}>{chatName(id)}</option>)}</Select></Field>}
      {scope === 'user' && <Field label="成员 open_id" hint="以 ou_ 开头，是这个机器人看到的 ID"><Input list="usage-cap-actors" value={actorId} onChange={event => setActorId(event.target.value)}/></Field>}
      {scope === 'user' && <datalist id="usage-cap-actors">{actorOptions.map(id => <option key={id} value={id}/>)}</datalist>}
      {limitFields.map(field => <Field key={field.key} label={field.label}><Input type="number" inputMode="decimal" min={field.step} step={field.step} value={amounts[field.key]} onChange={event => { const value = event.target.value; setAmounts(current => ({ ...current, [field.key]: value })); }}/></Field>)}
      <div className="flex items-end sm:col-span-2"><Button type="submit" variant="primary" disabled={!ready} loading={save.isPending}>保存上限</Button></div>
    </form> : <p className="text-caption text-secondary">尚未接入飞书机器人，暂无可设置上限的对象。</p>}
    {(save.error || remove.error) && <Banner tone="danger">{(save.error ?? remove.error)!.message}</Banner>}
  </Card>;
}
