import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { BotAdminList } from '@dutydeck/shared';
import { api, ApiError, type LarkBotConfig, type ManagedGroup } from '../../../api';
import { BotAdminsSection } from './BotAdminsSection';

afterEach(() => { vi.restoreAllMocks(); });

const bot = { appId: 'cli_a', allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], highRiskAllowedUsers: [] } as unknown as LarkBotConfig;
const groups = [{ key: 'g', chatId: 'oc_a', name: '项目群', bots: [] }] as ManagedGroup[];
const bob = { principalId: 'principal_bob', openId: 'ou_bob', name: 'Bob', revision: 3, highRisk: false };
function show(list: BotAdminList) {
  const read = vi.spyOn(api, 'botAdmins').mockResolvedValue(list);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><BotAdminsSection activeBot={bot} botGroups={groups} /></QueryClientProvider>);
  return read;
}

it('没有管理员时说明哪些功能用不了，可以从白名单或群成员里选人添加', async () => {
  const user = userEvent.setup();
  const read = show({ managed: true, admins: [] });
  vi.spyOn(api, 'groupMembers').mockResolvedValue({ members: [{ openId: 'ou_bob', name: 'Bob' }], hasMore: false } as any);
  const add = vi.spyOn(api, 'addBotAdmin').mockResolvedValue({ added: true, admin: bob, managed: true, admins: [bob] });
  expect(((await screen.findByText('还没有管理员')).closest('[role="status"]'))!.textContent).toContain('打断和停止别人的任务');
  const people = screen.getByRole('combobox', { name: '选择已知的人' });
  expect(within(people).getByRole('option', { name: 'Alice' })).toBeTruthy();
  expect(within(people).queryByRole('option', { name: 'Bob' })).toBeNull();
  await user.selectOptions(screen.getByRole('combobox', { name: '从哪个群里选' }), 'oc_a');
  await within(people).findByRole('option', { name: 'Bob' });
  await user.selectOptions(people, 'ou_bob');
  read.mockResolvedValue({ managed: true, admins: [bob] });
  await user.click(screen.getByRole('button', { name: '添加管理员' }));
  expect(add).toHaveBeenCalledWith('cli_a', { user: 'ou_bob', highRisk: false });
  expect(await screen.findByRole('button', { name: '移除管理员 Bob' })).toBeTruthy();
  expect(screen.queryByText('还没有管理员')).toBeNull();
  expect(within(people).queryByRole('option', { name: 'Bob' })).toBeNull();
});

it('解析不到人时显示原因并保留输入', async () => {
  const user = userEvent.setup();
  show({ managed: true, admins: [bob] });
  vi.spyOn(api, 'addBotAdmin').mockRejectedValue(new ApiError('用这个邮箱找不到人。', 'LARK_USER_NOT_FOUND', 400));
  const input = await screen.findByRole('textbox', { name: 'open_id 或邮箱' });
  await user.click(input); await user.paste('nobody@example.test');
  await user.click(screen.getByRole('button', { name: '添加管理员' }));
  expect(await screen.findByText(/用这个邮箱找不到人/)).toBeTruthy();
  expect((input as HTMLInputElement).value).toBe('nobody@example.test');
});

it('移除前确认，并提醒这是最后一名；冲突时刷新名单', async () => {
  const user = userEvent.setup();
  const read = show({ managed: true, admins: [bob] });
  const remove = vi.spyOn(api, 'removeBotAdmin').mockRejectedValueOnce(new ApiError('管理员名单刚被别人改过，请刷新后重试。', 'LARK_BOT_ADMIN_CONFLICT', 409)).mockResolvedValue({ managed: true, admins: [] });
  await user.click(await screen.findByRole('button', { name: '移除管理员 Bob' }));
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain('这是最后一名管理员');
  await user.click(within(dialog).getByRole('button', { name: '确认移除' }));
  expect(await within(dialog).findByText(/刚被别人改过/)).toBeTruthy();
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await user.click(within(dialog).getByRole('button', { name: '确认移除' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(remove).toHaveBeenLastCalledWith('cli_a', 'principal_bob', 3);
});

it('批准高风险操作要另外允许：添加时勾选，或对已有管理员单独允许', async () => {
  const user = userEvent.setup();
  const carol = { principalId: 'principal_carol', openId: 'ou_carol', name: 'Carol', revision: 1, highRisk: true };
  show({ managed: true, admins: [bob, carol] });
  const add = vi.spyOn(api, 'addBotAdmin').mockResolvedValue({ added: false, admin: { ...bob, highRisk: true }, managed: true, admins: [] });
  await user.click(await screen.findByRole('button', { name: '允许 Bob 批准高风险操作' }));
  expect(add).toHaveBeenLastCalledWith('cli_a', { user: 'ou_bob', highRisk: true, expectedRevision: 3 });
  expect(screen.queryByRole('button', { name: '允许 Carol 批准高风险操作' })).toBeNull();
  await user.selectOptions(screen.getByRole('combobox', { name: '选择已知的人' }), 'ou_alice');
  await user.click(screen.getByRole('checkbox', { name: /同时允许批准高风险操作/ }));
  await user.click(screen.getByRole('button', { name: '添加管理员' }));
  await waitFor(() => expect(add).toHaveBeenLastCalledWith('cli_a', { user: 'ou_alice', highRisk: true }));
});

it('没接入群管理时说明当前口径，不提供添加', async () => {
  show({ managed: false, admins: [] });
  expect(await screen.findByText(/还没有接入群管理/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '添加管理员' })).toBeNull();
});
