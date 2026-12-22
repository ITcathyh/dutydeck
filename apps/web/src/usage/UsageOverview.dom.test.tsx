import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { UsageGroup, UsageTotals } from '@dutydeck/shared';
import { api, ApiError, insightApi, type LarkBotConfig, type UsageSummary } from '../api';
import { UsageOverview } from './UsageOverview';

const totals = (patch: Partial<UsageTotals> = {}): UsageTotals => ({ entries: 0, costUsd: 0, estimatedCostUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unavailable: 0, unpriced: 0, pricedEntries: 0, unknownCostEntries: 0, costCoverage: null, ...patch });
const row = (patch: Partial<UsageGroup>): UsageGroup => ({ ...totals({ entries: 2, costUsd: 1.2, estimatedCostUsd: 0.2, inputTokens: 1000, outputTokens: 50 }), ...patch });
const window = (costUsd: number, since: string) => ({
  since, totals: totals({ entries: 2, costUsd, estimatedCostUsd: 0.2, inputTokens: 1000, outputTokens: 50 }),
  bots: [row({ appId: 'cli_a', costUsd })], chats: [row({ appId: 'cli_a', chatId: 'oc_1', costUsd })], actors: [row({ actorId: 'ou_1', costUsd })], categories: [row({ category: 'proactive', costUsd })]
});
const status = (patch: Partial<UsageSummary['caps'][number]['used']> = {}, warnings: string[] = []) => ({ used: { costUsd: 0, tokens: 0, tasks: 0, unknownCostEntries: 0, unpriced: 0, unavailable: 0, unknownTokenEntries: 0, partialTokenEntries: 0, ...patch }, warnings });
const summary: UsageSummary = { backgroundBudget: { month: '2026-09', usage: [] }, month: window(3, '2026-08-31T16:00:00.000Z'), week: window(1.2, '2026-09-18T00:00:00.000Z'), caps: [{ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 4, updatedAt: '2026-09-25T00:00:00Z', ...status({ costUsd: 3 }) }] };
const bots = [{ configured: true, appId: 'cli_a', name: '值班 Bot', tabLabel: '值班 Bot', setupComplete: true }] as LarkBotConfig[];

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function mount(props: Parameters<typeof UsageOverview>[0] = { bots }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const onViewChange = vi.fn();
  const onOpenSession = vi.fn();
  const onCompare = vi.fn();
  const utils = render(<QueryClientProvider client={client}>
    <UsageOverview bots={props.bots} initialView={props.initialView} onViewChange={onViewChange} onOpenSession={onOpenSession} onCompare={onCompare}/>
  </QueryClientProvider>);
  return { ...utils, onViewChange, onOpenSession, onCompare };
}

describe('usage overview', () => {
  it('summarises this month and the last 7 days by bot, group, actor and source, marking estimates', async () => {
    vi.spyOn(api, 'usageSummary').mockResolvedValue(summary);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [{ key: 'g1', chatId: 'oc_1', name: '研发群', bots: [{ appId: 'cli_a' }] as any }] });
    const user = userEvent.setup({ delay: null });
    mount();
    const byBot = await screen.findByRole('region', { name: '按机器人' });
    expect(within(byBot).getByText('值班 Bot')).toBeTruthy();
    expect(within(byBot).getByText(/\$3\.00（含估算 \$0\.20）/)).toBeTruthy();
    expect(await within(screen.getByRole('region', { name: '按群' })).findByText('研发群 · 值班 Bot')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '按触发人' })).getByText('ou_1')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '按来源' })).getByText('主动介入')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '月度用量上限' })).getByText('本月 $3.00 / 上限 $4.00（75%）')).toBeTruthy();

    await user.click(screen.getByRole('tab', { name: '近 7 天' }));
    expect(within(screen.getByRole('region', { name: '按机器人' })).getByText(/\$1\.20（含估算 \$0\.20）/)).toBeTruthy();
  });

  it('shows Codex terminal estimates as not counted against the cap, and leaves them out of the cap progress', async () => {
    const month = window(3, '2026-08-31T16:00:00.000Z');
    month.bots = [row({ appId: 'cli_a', costUsd: 3, capExcludedCostUsd: 1 })];
    month.chats = [row({ appId: 'cli_a', chatId: 'oc_1', costUsd: 3, capExcludedCostUsd: 1 })];
    vi.spyOn(api, 'usageSummary').mockResolvedValue({ ...summary, month, caps: [{ ...summary.caps[0]!, ...status({ costUsd: 2 }) }] });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    mount();
    const byBot = await screen.findByRole('region', { name: '按机器人' });
    expect(within(byBot).getByText(/其中 \$1\.00 为终端模式 Codex 估算，不计入上限/)).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '月度用量上限' })).getByText('本月 $2.00 / 上限 $4.00（50%）')).toBeTruthy();
  });

  it('saves and deletes caps, then refreshes the summary', async () => {
    const read = vi.spyOn(api, 'usageSummary').mockResolvedValue(summary);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const save = vi.spyOn(api, 'setUsageCap').mockResolvedValue({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 20, updatedAt: '2026-09-25T00:00:00Z', ...status() });
    const remove = vi.spyOn(api, 'deleteUsageCap').mockResolvedValue({ deleted: true });
    const user = userEvent.setup({ delay: null });
    mount();
    const caps = await screen.findByRole('region', { name: '月度用量上限' });
    const submit = within(caps).getByRole('button', { name: '保存上限' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.type(within(caps).getByLabelText('每月上限（美元）'), '20');
    await user.click(submit);
    expect(save).toHaveBeenCalledWith({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 20 });
    await user.click(within(caps).getByRole('button', { name: '删除' }));
    expect(remove.mock.calls[0]![0]).toMatchObject({ scope: 'group', appId: 'cli_a', chatId: 'oc_1' });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3), { interval: 5 });
  });

  it('shows unknown costs separately from known zero and explains missing automatic limits', async () => {
    const unknown = totals({ entries: 3, costUsd: 0, unpriced: 1, unavailable: 1, pricedEntries: 1, unknownCostEntries: 2, costCoverage: 1 / 3 });
    vi.spyOn(api, 'usageSummary').mockResolvedValue({ ...summary, month: { ...summary.month, totals: unknown } });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    mount();
    const total = await screen.findByRole('region', { name: '合计' });
    expect(within(total).getByText('已知费用 $0.00')).toBeTruthy();
    expect(within(total).getByText(/计价覆盖率 33%.*1 次有 token、费用未知.*1 次无用量数据/)).toBeTruthy();
    expect(screen.getByText(/默认未启用：美元上限无法覆盖未知费用/)).toBeTruthy();
    expect(screen.getByText(/值班 Bot：本月已准入 0 次；未配置次数兜底/)).toBeTruthy();
  });

  it('shows the configured automatic task allowance and its explicit-task exemption', async () => {
    vi.spyOn(api, 'usageSummary').mockResolvedValue({ ...summary, backgroundBudget: { month: '2026-09', defaultMonthlyTasks: 1000, bots: { cli_a: 200 }, usage: [{ appId: 'cli_a', tasks: 120 }] } });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    mount();
    const budget = await screen.findByRole('region', { name: '自动任务次数兜底' });
    expect(within(budget).getByText('值班 Bot：本月已准入 120 次；上限 200 次')).toBeTruthy();
    expect(within(budget).getByText(/启用后覆盖后台、主动介入和定时根任务；显式请求/)).toBeTruthy();
  });

  it('renders an older instance response without inventing coverage or crashing on absent budget fields', async () => {
    const legacy = JSON.parse(JSON.stringify(summary));
    delete legacy.backgroundBudget;
    delete legacy.month.totals.costCoverage;
    delete legacy.month.totals.unpriced;
    for (const group of legacy.month.bots) delete group.costCoverage;
    vi.spyOn(api, 'usageSummary').mockResolvedValue(legacy);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    mount();
    const total = await screen.findByRole('region', { name: '合计' });
    expect(within(total).getByText(/计价覆盖率 未知/)).toBeTruthy();
    expect(screen.getByText(/当前服务未返回自动任务次数配置，状态未知/)).toBeTruthy();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('explains when only the installation owner may read usage', async () => {
    vi.spyOn(api, 'usageSummary').mockRejectedValue(new ApiError('安装管理员授权后才能查看用量汇总和设置上限', 'USAGE_OWNER_REQUIRED', 403));
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    mount();
    expect(await screen.findByText(/安装管理员授权后才能查看用量汇总和设置上限/)).toBeTruthy();
  });

  it('keeps a cap amount edited while saving and clears only an unchanged successful form', async () => {
    let current: UsageSummary = { ...summary, caps: [] };
    vi.spyOn(api, 'usageSummary').mockImplementation(async () => current);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    let finish!: () => void;
    let calls = 0;
    const save = vi.spyOn(api, 'setUsageCap').mockImplementation(async input => {
      calls += 1;
      if (calls === 1) await new Promise<void>(done => { finish = done; });
      const cap = { ...input, monthlyCostUsd: input.monthlyCostUsd!, monthlyTokens: undefined, monthlyTasks: undefined, updatedAt: '2026-09-25T00:00:00Z', ...status() };
      current = { ...current, caps: [cap] };
      return cap;
    });
    const user = userEvent.setup({ delay: null });
    mount();
    const caps = await screen.findByRole('region', { name: '月度用量上限' });
    const input = within(caps).getByLabelText('每月上限（美元）');
    await user.type(input, '20');
    await user.click(within(caps).getByRole('button', { name: '保存上限' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    await user.clear(input); await user.type(input, '30');
    finish();
    await waitFor(() => expect((within(caps).getByRole('button', { name: '保存上限' }) as HTMLButtonElement).disabled).toBe(false));
    expect((input as HTMLInputElement).value).toBe('30');
    expect(save.mock.calls[0]?.[0].monthlyCostUsd).toBe(20);
    await user.click(within(caps).getByRole('button', { name: '保存上限' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]?.[0].monthlyCostUsd).toBe(30);
    await waitFor(() => expect((input as HTMLInputElement).value).toBe(''));
  });

  it('does not clear a different cap target opened while another save is pending', async () => {
    vi.spyOn(api, 'usageSummary').mockResolvedValue(summary);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [{ key: 'g1', chatId: 'oc_1', name: '研发群', bots: [{ appId: 'cli_a' }] as any }] });
    let finish!: (value: any) => void;
    const save = vi.spyOn(api, 'setUsageCap').mockImplementation(() => new Promise(done => { finish = done; }));
    const user = userEvent.setup({ delay: null });
    mount();
    const caps = await screen.findByRole('region', { name: '月度用量上限' });
    const input = within(caps).getByLabelText('每月上限（美元）');
    await user.type(input, '20');
    await user.click(within(caps).getByRole('button', { name: '保存上限' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    await user.click(within(caps).getByRole('button', { name: '修改' }));
    expect((input as HTMLInputElement).value).toBe('4');
    finish({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 20, updatedAt: '2026-09-25T00:00:00Z', ...status() });
    await screen.findByRole('button', { name: '保存上限' });
    expect((input as HTMLInputElement).value).toBe('4');
    expect((within(caps).getByLabelText('范围') as HTMLSelectElement).value).toBe('group');
  });
});

describe('usage caps with tokens, tasks and people', () => {
  const person = { scope: 'user' as const, appId: 'cli_a', actorId: 'ou_1', monthlyCostUsd: 4, monthlyTokens: 10_000, monthlyTasks: 5, updatedAt: '2026-09-25T00:00:00Z',
    ...status({ costUsd: 1, tokens: 1200, tasks: 3 }, ['金额上限目前拦不住这些型号，建议改设次数或 token。']) };
  const open = async (caps: UsageSummary['caps']) => {
    vi.spyOn(api, 'usageSummary').mockResolvedValue({ ...summary, caps });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const save = vi.spyOn(api, 'setUsageCap').mockResolvedValue(person);
    const user = userEvent.setup({ delay: null });
    mount();
    return { save, user, region: await screen.findByRole('region', { name: '月度用量上限' }) };
  };

  it('shows each configured metric of a person and the warning next to it', async () => {
    const { region } = await open([person]);
    expect(within(region).getByText('成员 ou_1 · 值班 Bot')).toBeTruthy();
    expect(within(region).getByText('本月 $1.00 / 上限 $4.00（25%）')).toBeTruthy();
    expect(within(region).getByText('token 1,200 / 上限 10,000（12%）')).toBeTruthy();
    expect(within(region).getByText('任务 3 次 / 上限 5 次（60%）')).toBeTruthy();
    expect(within(region).getByText('金额上限目前拦不住这些型号，建议改设次数或 token。')).toBeTruthy();
  });

  it('adds a task cap for one person, sending only the filled metric', async () => {
    const { save, user, region } = await open([]);
    await user.selectOptions(within(region).getByLabelText('范围'), 'user');
    await user.type(within(region).getByLabelText('每月任务次数上限'), '8');
    const submit = within(region).getByRole('button', { name: '保存上限' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.type(within(region).getByLabelText(/成员 open_id/), 'ou_9');
    await user.click(submit);
    expect(save).toHaveBeenCalledWith({ scope: 'user', appId: 'cli_a', actorId: 'ou_9', monthlyTasks: 8 });
  });

  it('clears a metric emptied while editing that cap', async () => {
    const { save, user, region } = await open([person]);
    await user.click(within(region).getByRole('button', { name: '修改' }));
    await user.clear(within(region).getByLabelText('每月上限（美元）'));
    await user.click(within(region).getByRole('button', { name: '保存上限' }));
    expect(save).toHaveBeenCalledWith({ scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyCostUsd: null, monthlyTokens: 10_000, monthlyTasks: 5 });
  });
});

describe('usage overview 会话分析 tab', () => {
  const insightSummary = {
    candidateSessions: 1, withSnapshot: 0, withoutSnapshot: 1, partialSnapshots: 0,
    failedRefreshes: 0, staleSnapshots: 0, freshnessUnknown: 1, groups: [], sessions: [], nextCursor: null
  };

  it('默认停在费用 tab，不请求会话分析汇总', async () => {
    vi.spyOn(api, 'usageSummary').mockResolvedValue(summary);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const insightSpy = vi.spyOn(insightApi, 'summary');
    mount();
    await screen.findByRole('region', { name: '合计' });
    expect(insightSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: '候选会话覆盖' })).toBeNull();
  });

  it('切到会话分析 tab 时请求分析汇总并回调 view 变化；切回费用不改变费用查询口径', async () => {
    vi.spyOn(api, 'usageSummary').mockResolvedValue(summary);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const insightSpy = vi.spyOn(insightApi, 'summary').mockResolvedValue(insightSummary as never);
    const user = userEvent.setup({ delay: null });
    const { onViewChange } = mount();
    await user.click(screen.getByRole('tab', { name: '会话分析' }));
    expect(onViewChange).toHaveBeenCalledWith('insight');
    expect(await screen.findByRole('region', { name: '候选会话覆盖' })).toBeTruthy();
    expect(insightSpy).toHaveBeenCalledWith(expect.objectContaining({ groupBy: 'workspace', limit: 100 }), expect.any(AbortSignal));
    await user.click(screen.getByRole('tab', { name: '费用' }));
    expect(onViewChange).toHaveBeenLastCalledWith('cost');
    expect(await screen.findByRole('region', { name: '合计' })).toBeTruthy();
  });

  it('initialView=insight（panel=usage&view=insight 深链）直接恢复会话分析 tab，费用接口失败也不阻塞', async () => {
    vi.spyOn(api, 'usageSummary').mockRejectedValue(new ApiError('费用暂不可用', 'X', 500));
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(insightApi, 'summary').mockResolvedValue(insightSummary as never);
    mount({ bots, initialView: 'insight' });
    expect(await screen.findByRole('region', { name: '候选会话覆盖' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '合计' })).toBeNull();
  });

  it('会话行打开与双选对比回调透传给上层路由', async () => {
    vi.spyOn(api, 'usageSummary').mockResolvedValue(summary);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const sessionRow = {
      sessionId: 's9', workspace: 'repo', agentId: 'codex', usage: 'explicit', createdAt: '2026-10-01T00:00:00.000Z',
      refreshState: 'idle', errorCode: null, lastCheckedAt: null, hasSnapshot: false, snapshotId: null,
      availability: 'none' as const, freshness: 'unknown' as const, models: [], metrics: null, metricAttributions: {}, isSharedSource: false
    };
    vi.spyOn(insightApi, 'summary').mockResolvedValue({ ...insightSummary, sessions: [sessionRow] } as never);
    const user = userEvent.setup({ delay: null });
    const { onOpenSession } = mount({ bots, initialView: 'insight' });
    await screen.findByRole('region', { name: '会话列表' });
    await user.click(screen.getByRole('button', { name: 's9' }));
    expect(onOpenSession).toHaveBeenCalledWith('s9');
  });
});
