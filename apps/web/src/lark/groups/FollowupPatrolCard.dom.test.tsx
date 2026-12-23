import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { followupPatrolSettingsSchema, type FollowupPatrolView } from '@dutydeck/shared';
import { api, ApiError } from '../../api';
import { toastStore } from '../../ui/useToasts';
import { FollowupPatrolCard } from './FollowupPatrolCard';

afterEach(() => { cleanup(); vi.restoreAllMocks(); toastStore.clear(); });
const sources = [{ id: 'local', name: '本群的跟进事项', writable: true, signals: false }, { id: 'team-todos/todos', name: '团队待办', writable: false, note: '管理员还没有写明写入用谁的身份。', signals: true }];
const settings = followupPatrolSettingsSchema.parse({ source: 'team-todos/todos', responsible: { openId: 'ou_admin', name: '示例管理员' }, owners: { alice: 'ou_alice' } });
const view = (patch: Partial<FollowupPatrolView> = {}): FollowupPatrolView => ({ revision: 3, state: 'live', message: '已开始：每周汇总到本群。', settings, sources, lastRun: { at: '2026-06-15T02:00:00.000Z', outcome: 'sent', message: '已私信 2 位负责人；汇总已发到群里。' }, ...patch });
function mount(patrol: FollowupPatrolView | Error) {
  const read = vi.spyOn(api, 'followupPatrol'); if (patrol instanceof Error) read.mockRejectedValue(patrol); else read.mockResolvedValue({ patrol });
  vi.spyOn(api, 'groupMembers').mockResolvedValue({ members: [{ principalId: 'p1', openId: 'ou_admin', name: '示例管理员' }, { principalId: 'p2', openId: 'ou_alice', name: '示例成员' }] });
  const save = vi.spyOn(api, 'saveFollowupPatrol').mockResolvedValue({ patrol: view({ state: 'preview', message: '正在预览。' }) }), preview = vi.spyOn(api, 'previewFollowupPatrol').mockResolvedValue({ patrol: view({ state: 'preview' }) });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><FollowupPatrolCard appId="cli_a" chatId="oc_a" /></QueryClientProvider>);
  return { save, preview };
}

describe('待办巡检设置', () => {
  it('没有开启时要先选负责人才能保存，默认值与服务端一致', async () => {
    const { save } = mount({ revision: 0, state: 'none', message: '', sources }); fireEvent.click(await screen.findByRole('button', { name: '开启' }));
    fireEvent.click(screen.getByRole('button', { name: '保存巡检' })); expect(screen.getByRole('alert').textContent).toContain('请选择负责人'); expect(save).not.toHaveBeenCalled();
    await screen.findAllByRole('option', { name: '示例管理员' }); fireEvent.change(screen.getByLabelText(/^负责人/), { target: { value: 'ou_admin' } }); fireEvent.click(screen.getByRole('button', { name: '保存巡检' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('cli_a', 'oc_a', { expectedRevision: 0, settings: followupPatrolSettingsSchema.parse({ responsible: { openId: 'ou_admin', name: '示例管理员' } }) }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存巡检' })).toBeNull()); expect(screen.getByText('预览中')).toBeTruthy();
  });
  it('显示状态和最近一次结果；修改时间、检查项、阈值和人员对应一起保存', async () => {
    const { save } = mount(view()); expect(await screen.findByText(/已私信 2 位负责人/)).toBeTruthy(); expect(screen.queryByRole('button', { name: '重新预览' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '修改' })); expect(screen.getByText('管理员还没有写明写入用谁的身份。')).toBeTruthy(); await screen.findByText('alice → 示例成员'); expect(screen.getByText(/要填来源里的编号/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('每周几汇总'), { target: { value: '5' } }); fireEvent.change(screen.getByLabelText('几点'), { target: { value: '09:30' } }); fireEvent.change(screen.getByLabelText('多少天没更新算停滞'), { target: { value: '21' } }); fireEvent.click(screen.getByLabelText('反复出现却没有待办'));
    fireEvent.change(screen.getByLabelText('来源里的编号'), { target: { value: 'admin' } }); fireEvent.change(screen.getByLabelText('对应的群成员'), { target: { value: 'ou_admin' } }); fireEvent.click(screen.getByRole('button', { name: '添加' })); fireEvent.click(screen.getByRole('button', { name: '删除 alice 的对应' }));
    fireEvent.click(screen.getByRole('button', { name: '保存巡检' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('cli_a', 'oc_a', { expectedRevision: 3, settings: { ...settings, weekday: 5, time: '09:30', staleDays: 21, checks: ['stale', 'incomplete', 'reopened', 'closing'], owners: { admin: 'ou_admin' } } }));
  });
  it('清空的数字不会存成 0；保存冲突时说明原因并保留填写的内容', async () => {
    const { save } = mount(view()); fireEvent.click(await screen.findByRole('button', { name: '修改' })); const field = screen.getByLabelText('多少天没更新算停滞') as HTMLInputElement;
    fireEvent.change(field, { target: { value: '' } }); fireEvent.click(screen.getByRole('button', { name: '保存巡检' })); expect(screen.getByRole('alert').textContent).toContain('多少天没更新算停滞'); expect(save).not.toHaveBeenCalled();
    save.mockRejectedValue(new ApiError('巡检设置刚刚被改过，请刷新后重试。', 'FOLLOWUP_REVISION_CONFLICT', 409)); fireEvent.change(field, { target: { value: '9' } }); fireEvent.click(screen.getByRole('button', { name: '保存巡检' }));
    expect(await screen.findByText(/刚刚被改过/)).toBeTruthy(); expect(field.value).toBe('9');
  });
  it('预览和暂停时可以重新预览；读取失败写明原因', async () => {
    const { preview } = mount(view({ state: 'paused', message: '巡检已暂停：负责人已不在本群。' })); expect(await screen.findByText(/负责人已不在本群/)).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: '重新预览' })); await waitFor(() => expect(preview).toHaveBeenCalledWith('cli_a', 'oc_a'));
    cleanup(); mount(new ApiError('需要安装管理员权限。', 'FOLLOWUP_FORBIDDEN', 403)); expect(await screen.findByText(/需要安装管理员权限/)).toBeTruthy(); expect(screen.queryByRole('button', { name: '开启' })).toBeNull();
  });
});
