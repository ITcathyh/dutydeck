import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { credentialGrantsApi } from '../api';
import { CredentialGrantsPanel } from './CredentialGrantsPanel';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const mount = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><CredentialGrantsPanel/></QueryClientProvider>);
const grant = { id: 'grant-1', provider: 'docs/api', displayName: '文档系统', appId: 'cli_app', openId: 'ou_alice', account: 'alice@docs.example', updatedAt: '2026-01-01T00:00:00.000Z' };

const delegation = { id: 'delegation-1', displayName: '文档系统', appId: 'cli_app', openId: 'ou_bob', resources: ['tbl_a'], operations: [{ id: 'create', label: '新增', restricted: false }, { id: 'delete', label: '删除', restricted: true }], chats: ['oc_a'], allowAutomated: false, expiresAt: '2026-02-01T00:00:00.000Z' };

it('lists each authorization with recent uses, states the boundary, and revokes only after confirmation', async () => {
  const overview = vi.spyOn(credentialGrantsApi, 'overview').mockResolvedValue({ providers: [{ id: 'docs/api', displayName: '文档系统', description: '示例' }], grants: [grant], delegations: [delegation],
    uses: [{ id: 'u1', displayName: '文档系统', identity: 'requester', access: 'write', requesterOpenId: 'ou_alice', sessionId: 's', result: 'refused', startedAt: '2026-01-01T00:00:00.000Z' }, { id: 'u2', displayName: '文档系统', identity: 'owner', access: 'write', requesterOpenId: 'ou_alice', requesterName: '甲', contributors: [{ openId: 'ou_bob', name: '丙' }], actingAs: { openId: 'ou_owner', name: '乙' }, operation: { label: '新增' }, resources: ['tbl_a'], sessionId: 's', result: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z' }] });
  const revoke = vi.spyOn(credentialGrantsApi, 'revoke').mockRejectedValueOnce(new Error('暂时不可用')).mockResolvedValue({ revoked: 1 });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '撤销授权' }));
  expect(screen.getByText(/这不是沙箱/)).toBeTruthy();
  expect(screen.getByText(/应 ou_alice 的要求 · 身份：请求人本人 · 写入 · 已拒绝/)).toBeTruthy();
  expect(screen.getByText(/应 甲（丙 中途补充） 的要求 · 身份：机器主人 乙 · 新增 tbl_a · 命令成功/)).toBeTruthy();
  expect(screen.getByText(/以飞书用户 ou_bob 的身份 .*资源 tbl_a · 新增、删除（高危） · 只限群 oc_a · .* 到期/)).toBeTruthy();
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain('ou_alice'); expect(revoke).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '撤销授权' }));
  expect(await within(dialog).findByText('暂时不可用')).toBeTruthy();
  overview.mockResolvedValue({ providers: [{ id: 'docs/api', displayName: '文档系统', description: '示例' }], grants: [], delegations: [], uses: [] });
  fireEvent.click(within(dialog).getByRole('button', { name: '撤销授权' }));
  expect(await screen.findByText('还没有人授权。')).toBeTruthy();
  expect(revoke.mock.calls.map(call => call[0])).toEqual(['grant-1', 'grant-1']);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
});

it('stays hidden when there is nothing to manage, and says so when loading fails', async () => {
  const overview = vi.spyOn(credentialGrantsApi, 'overview').mockResolvedValue({ providers: [], grants: [], delegations: [], uses: [] });
  const { container } = mount();
  await waitFor(() => expect(overview).toHaveBeenCalled());
  expect(container.textContent).toBe(''); cleanup();
  overview.mockRejectedValue(new Error('需要管理员权限')); mount();
  expect(await screen.findByText(/需要管理员权限/)).toBeTruthy();
});

it('revokes a delegation separately from the authorization', async () => {
  vi.spyOn(credentialGrantsApi, 'overview').mockResolvedValue({ providers: [], grants: [grant], delegations: [delegation], uses: [] });
  const revoke = vi.spyOn(credentialGrantsApi, 'revoke').mockResolvedValue({ revoked: 1 }); mount();
  fireEvent.click(await screen.findByRole('button', { name: '撤销代写' }));
  const dialog = screen.getByRole('alertdialog'); expect(dialog.textContent).toContain('ou_bob');
  fireEvent.click(within(dialog).getByRole('button', { name: '撤销代写' }));
  await waitFor(() => expect(revoke.mock.calls.map(call => call[0])).toEqual(['delegation-1']));
});
