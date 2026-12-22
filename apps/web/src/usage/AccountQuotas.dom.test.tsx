import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AccountQuota } from '@dutydeck/shared';
import { api } from '../api';
import { AccountQuotas } from './AccountQuotas';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const mount = (accounts: AccountQuota[]) => {
  vi.spyOn(api, 'usageAccounts').mockResolvedValue({ accounts });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AccountQuotas botName={id => `机器人 ${id}`}/></QueryClientProvider>);
};

it('列出每个账号的用量、重置和数据时间；已重置或没有上报的写未知', async () => {
  const seconds = (offset: number) => Math.floor(Date.now() / 1000) + offset;
  mount([
    { client: 'codex', agents: [{ id: 'codex', name: 'Codex' }, { id: 'codex-pty', name: 'Codex 终端' }], windows: { fiveHour: { usedPercent: 62, resetsAt: seconds(3600), observedAt: new Date().toISOString() }, sevenDay: { usedPercent: 97, resetsAt: seconds(-3600), observedAt: new Date(Date.now() - 7200_000).toISOString() } } },
    { client: 'claude', appId: 'cli_a', agents: [{ id: 'claude-code', name: 'Claude' }], windows: {} },
    { agents: [{ id: 'gemini', name: 'Gemini' }], windows: {} }
  ]);
  const text = async (name: RegExp) => (await screen.findByText(name)).closest('li')!.textContent!;
  const codex = await text(/Codex、Codex 终端 · Codex 账号/);
  expect(codex).toContain('已用 62%');
  expect(codex).toContain('数据截至');
  expect(codex).toMatch(/7 天：未知（已在/);
  expect(codex).not.toContain('97%');
  expect(await text(/机器人 cli_a 单独配置的凭据/)).toContain('5 小时：未知');
  expect(await text(/^Gemini$/)).toContain('不上报账号额度');
});

it('没有会话时说明暂无数据', async () => {
  mount([]);
  expect(await screen.findByText('还没有 Agent 会话，暂无数据。')).toBeTruthy();
});
