import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { api, type Session } from '../api';
import { ApiError } from '../api/client';
import { queryKeys } from '../queries';
import { toastStore } from '../ui/useToasts';
import { useSessionActions } from './useSessionActions';

// 每个用例一个 QueryClient（与 useHistoryDetail.dom.test.tsx 的 setup 同惯例），
// 持有同一引用才能 spy 到 hook 内部 useQueryClient() 拿到的 client。
const clients: QueryClient[] = [];

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(client);
  const invalidateQueries = vi.spyOn(client, 'invalidateQueries');
  const pushToast = vi.spyOn(toastStore, 'push');
  const permission = vi.spyOn(api, 'permission');
  const setActionError = vi.fn();
  const setSendFailure = vi.fn();
  const selectSession = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  // active 带 archivedAt 让 agentModels 查询保持 disabled，避免用例触发无关的模型列表请求；
  // resolveActivePermission 用 active.id 作为 sessionId。
  const hook = renderHook(
    () => useSessionActions('s1', {
      active: { id: 's1', archivedAt: '2026-11-01T00:00:00.000Z' } as unknown as Session,
      tasks: { data: [] },
      selectSession,
      setActionError,
      setSendFailure
    }),
    { wrapper }
  );
  return { client, hook, invalidateQueries, pushToast, permission, setActionError, setSendFailure, selectSession };
}

afterEach(() => {
  // toastStore 是模块级 zustand 单例（上限 3 条、带定时器），必须清空防跨用例泄漏。
  toastStore.clear();
  vi.restoreAllMocks();
  clients.splice(0).forEach(client => client.clear());
});

describe('useSessionActions.resolvePermission 审批失败分流', () => {
  // 服务端原文（packages/agent-runtime human-waits）是英文；卡片只显示按错误码给出的中文说明。
  it.each([
    ['PERMISSION_NOT_FOUND', 'Permission request is no longer active', 404, '这条审批已经处理过，或已不再等待。'],
    ['PERMISSION_EXPIRED', 'The original approval driver is unavailable', 409, '这条审批已过期，或发起它的 Agent 已不在运行。']
  ])('stale 码 %s：清空红色 Banner、推中文中性 warning toast、保留查询失效', async (code, message, status, description) => {
    const { hook, setActionError, pushToast, invalidateQueries, permission } = setup();
    permission.mockRejectedValueOnce(new ApiError(message, code, status));

    await act(async () => {
      await expect(hook.result.current.resolveActivePermission('p1', true)).rejects.toBeInstanceOf(ApiError);
    });

    expect(setActionError).toHaveBeenCalledWith(undefined);
    expect(setActionError).not.toHaveBeenCalledWith(message);
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'warning',
      key: 'permission-stale-p1',
      title: '审批已失效',
      description
    }));
    expect(JSON.stringify(toastStore.getSnapshot())).not.toContain(message);
    // spy 默认 callThrough，真实 toast 通道里应能查到这条 warning。
    expect(toastStore.getSnapshot()).toEqual([expect.objectContaining({ kind: 'warning', key: 'permission-stale-p1' })]);
    expect(invalidateQueries).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.events('s1') }));
    expect(invalidateQueries).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.sessions() }));
  });

  it('PERMISSION_RESOLVING 是另一处正在提交：中性提示，不说审批已失效', async () => {
    const { hook, setActionError, pushToast, invalidateQueries, permission } = setup();
    permission.mockRejectedValueOnce(new ApiError('Permission decision is already being submitted', 'PERMISSION_RESOLVING', 409));

    await act(async () => {
      await expect(hook.result.current.resolveActivePermission('p1', true)).rejects.toBeInstanceOf(ApiError);
    });

    expect(setActionError).toHaveBeenCalledWith(undefined);
    expect(pushToast).toHaveBeenCalledWith({
      kind: 'info',
      key: 'permission-stale-p1',
      title: '审批正在提交',
      description: '这条审批的决定已经在别处提交，请稍候，结果会自动刷新。'
    });
    expect(JSON.stringify(toastStore.getSnapshot())).not.toContain('失效');
    expect(invalidateQueries).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.events('s1') }));
  });

  it('普通权限拒绝 PERMISSION_DENIED 保持红色 Banner 原文，不推 warning toast', async () => {
    const { hook, setActionError, pushToast, permission } = setup();
    permission.mockRejectedValueOnce(new ApiError('denied', 'PERMISSION_DENIED', 403));

    await act(async () => {
      await expect(hook.result.current.resolveActivePermission('p1', true)).rejects.toBeInstanceOf(ApiError);
    });

    expect(setActionError).toHaveBeenCalledWith('denied');
    expect(pushToast).not.toHaveBeenCalled();
    expect(toastStore.getSnapshot()).toEqual([]);
  });

  it('非 ApiError 的网络错误保持红色 Banner 原文，不推 warning toast', async () => {
    const { hook, setActionError, pushToast, permission } = setup();
    permission.mockRejectedValueOnce(new Error('network down'));

    await act(async () => {
      await expect(hook.result.current.resolveActivePermission('p1', true)).rejects.toThrow('network down');
    });

    expect(setActionError).toHaveBeenCalledWith('network down');
    expect(pushToast).not.toHaveBeenCalled();
    expect(toastStore.getSnapshot()).toEqual([]);
  });

  it('批准成功：以正确参数调用 permission，不报错也不推 toast', async () => {
    const { hook, setActionError, pushToast, permission } = setup();
    permission.mockResolvedValueOnce(undefined);

    await act(async () => {
      await expect(hook.result.current.resolveActivePermission('p1', true)).resolves.toBeUndefined();
    });

    expect(permission).toHaveBeenCalledWith('s1', 'p1', true);
    expect(setActionError).not.toHaveBeenCalled();
    expect(pushToast).not.toHaveBeenCalled();
  });
});
