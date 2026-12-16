import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { permissionOperation, permissionRejectReasonMaxLength } from '@dutydeck/shared';
import type { TimelineEvent } from './timeline';
import { PermissionCard } from './PermissionCard';

const permission = (status: string): TimelineEvent => ({ id: 'event-1', sequence: 1, type: 'permission_request', timestamp: '', data: { id: 'permission-1', title: '写入配置文件', operation: permissionOperation('acp_tool_call', 'edit', { path: 'config.json' }, []), status } });

describe('PermissionCard', () => {
  it.each([undefined, permissionOperation('acp_tool_call', 'execute', { command: 'x'.repeat(1500) }, [])])('只允许拒绝旧申请和未展示完整的操作', async operation => {
    const user = userEvent.setup({ delay: null }); const onResolve = vi.fn();
    const event = permission('pending'); event.data.operation = operation;
    render(<PermissionCard event={event} onResolve={onResolve}/>);
    expect(screen.queryByRole('button', { name: '允许本次' })).toBeNull();
    expect(screen.getByText(/不能批准/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '拒绝' }));
    expect(onResolve).toHaveBeenCalledExactlyOnceWith('permission-1', false);
  });

  it('pending 审批首个决定提交后阻止重复允许与拒绝', async () => {
    const user = userEvent.setup({ delay: null }); const onResolve = vi.fn();
    render(<PermissionCard event={permission('pending')} onResolve={onResolve}/>);
    await user.click(screen.getByRole('button', { name: '允许本次' }));
    await user.click(screen.getByRole('button', { name: '拒绝' }));
    expect(onResolve).toHaveBeenNthCalledWith(1, 'permission-1', true);
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it('shows source facts, redacts commands, and makes unknown details explicit', () => {
    const event = permission('pending');
    event.data.operation = { source: 'acp_tool_call', cwd: '/work/project', resource: '/work/project/file.ts', command: 'pnpm test --token=synthetic-secret' };
    const view = render(<PermissionCard event={event}/>);
    expect(screen.getByText('来源：执行端工具请求')).toBeTruthy();
    expect(screen.getByText('目录：/work/project')).toBeTruthy();
    expect(screen.getByText('资源：/work/project/file.ts')).toBeTruthy();
    expect(screen.getByText('命令（已脱敏）')).toBeTruthy();
    expect(screen.getByText('pnpm test --token=[REDACTED]')).toBeTruthy();
    expect(view.container.textContent).not.toContain('synthetic-secret');
    expect(screen.getByText('本次选择只处理这一条请求，不改变后续授权方式。')).toBeTruthy();
    const missing = permission('pending');
    delete missing.data.operation;
    view.rerender(<PermissionCard event={missing}/>);
    expect(screen.getByText('执行端未提供详细操作。')).toBeTruthy();
  });

  it('shows Claude hook source facts with the hook label and redacts the command', () => {
    const event = permission('pending');
    event.data.operation = { source: 'claude_permission_hook', cwd: '/hook/project', resource: '/hook/project/script.sh', command: 'bash script.sh --token=synthetic-secret' };
    const view = render(<PermissionCard event={event}/>);
    expect(screen.getByText('来源：Claude Code 权限钩子')).toBeTruthy();
    expect(screen.getByText('目录：/hook/project')).toBeTruthy();
    expect(screen.getByText('资源：/hook/project/script.sh')).toBeTruthy();
    expect(screen.getByText('命令（已脱敏）')).toBeTruthy();
    expect(screen.getByText('bash script.sh --token=[REDACTED]')).toBeTruthy();
    expect(view.container.textContent).toContain('[REDACTED]');
    expect(view.container.textContent).not.toContain('synthetic-secret');
  });

  it('未知 operation.source 走兜底详情：不渲染已知来源标签与详情字段，只能拒绝', async () => {
    const user = userEvent.setup({ delay: null }); const onResolve = vi.fn();
    const event = permission('pending');
    // 模拟未来版本新增的来源字符串，不在 DETAIL_SOURCES 联合内；夹具用双重断言绕过类型。
    event.data.operation = {
      source: 'future_permission_source_v9' as unknown as 'acp_tool_call',
      cwd: '/future/project',
      resource: '/future/project/tool.bin',
      command: 'future-tool --run'
    };
    const view = render(<PermissionCard event={event} onResolve={onResolve}/>);
    // 白名单外的来源不渲染任何 DETAIL 门控内容，只显示兜底说明。
    expect(screen.getByText('执行端未提供详细操作。')).toBeTruthy();
    expect(screen.queryByText('来源：Claude Code 权限钩子')).toBeNull();
    expect(screen.queryByText('来源：执行端工具请求')).toBeNull();
    expect(screen.queryByText('命令（已脱敏）')).toBeNull();
    expect(screen.queryByText(/^目录：/)).toBeNull();
    expect(screen.queryByText(/^资源：/)).toBeNull();
    expect(view.container.textContent).not.toContain('future-tool');
    expect(view.container.textContent).not.toContain('/future/project');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: '允许本次' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '拒绝' }));
    expect(onResolve).toHaveBeenCalledExactlyOnceWith('permission-1', false);
  });

  it('never offers a decision for an expired request', () => {
    const onResolve = vi.fn();
    const view = render(<PermissionCard event={permission('pending')} onResolve={onResolve}/>);
    expect((screen.getByRole('button', { name: '允许本次' }) as HTMLButtonElement).disabled).toBe(false);
    view.rerender(<PermissionCard event={permission('expired')} onResolve={onResolve}/>);
    expect(screen.getByText('已失效')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it('resolved 审批只读且不再展示操作', () => {
    render(<PermissionCard event={permission('approved')} onResolve={() => {}}/>);
    expect(screen.getByText('已允许')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('按工作区规则自动允许的记录写明命中的规则；Web 审批卡不提供「本工作区允许」', () => {
    const approved = permission('approved');
    approved.data.workspaceRule = 'pnpm test';
    const view = render(<PermissionCard event={approved}/>);
    expect(screen.getByText('按工作区规则自动允许：pnpm test')).toBeTruthy();
    const pending = permission('pending');
    pending.data.operation = { source: 'acp_tool_call', command: 'pnpm test', commandExact: true, disclosure: 'complete' };
    view.rerender(<PermissionCard event={pending} onResolve={vi.fn()}/>);
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['允许本次', '拒绝', '拒绝并说明']);
  });

  it('命令直接可见；常见破坏性片段被标出，勾选核对后才能允许，拒绝不受影响', async () => {
    const user = userEvent.setup({ delay: null }); const onResolve = vi.fn();
    const event = permission('pending');
    event.data.operation = { source: 'acp_tool_call', command: 'rm -rf node_modules && pnpm install --token=[REDACTED]', disclosure: 'credentials' };
    const view = render(<PermissionCard event={event} onResolve={onResolve}/>);
    expect([...view.container.querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['rm -rf']);
    expect(view.container.querySelector('code')!.textContent).toBe('rm -rf node_modules && pnpm install --token=[REDACTED]');
    expect(screen.getByText(/可能造成破坏的片段/)).toBeTruthy();
    const approve = screen.getByRole('button', { name: '允许本次' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByText('勾选上方核对项后才能允许')).toBeTruthy();
    expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole('checkbox', { name: '我已核对标出的片段' }));
    expect(screen.getByText('只授权这一次，后续高风险操作仍会询问')).toBeTruthy();
    await user.click(approve);
    expect(onResolve).toHaveBeenCalledExactlyOnceWith('permission-1', true);
  });

  it('Claude hook 危险命令同样高亮破坏片段，勾选核对后才能允许', async () => {
    const user = userEvent.setup({ delay: null }); const onResolve = vi.fn();
    const event = permission('pending');
    event.data.operation = { source: 'claude_permission_hook', cwd: '/hook/project', resource: '/hook/project/cleanup.sh', command: 'rm -rf /tmp/hook-tmp && bash cleanup.sh --token=[REDACTED]', disclosure: 'credentials' };
    const view = render(<PermissionCard event={event} onResolve={onResolve}/>);
    expect(screen.getByText('来源：Claude Code 权限钩子')).toBeTruthy();
    expect([...view.container.querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['rm -rf']);
    expect(view.container.querySelector('code')!.textContent).toBe('rm -rf /tmp/hook-tmp && bash cleanup.sh --token=[REDACTED]');
    expect(view.container.textContent).not.toContain('synthetic-secret');
    expect(screen.getByText(/可能造成破坏的片段/)).toBeTruthy();
    const approve = screen.getByRole('button', { name: '允许本次' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(screen.getByText('勾选上方核对项后才能允许')).toBeTruthy();
    await user.click(screen.getByRole('checkbox', { name: '我已核对标出的片段' }));
    expect(screen.getByText('只授权这一次，后续高风险操作仍会询问')).toBeTruthy();
    await user.click(approve);
    expect(onResolve).toHaveBeenCalledExactlyOnceWith('permission-1', true);
  });

  it('没有风险片段的命令不加核对步骤', () => {
    const event = permission('pending');
    event.data.operation = { source: 'acp_tool_call', command: 'pnpm test -- auth', commandExact: true, disclosure: 'complete' };
    const view = render(<PermissionCard event={event} onResolve={vi.fn()}/>);
    expect(view.container.querySelector('mark')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect((screen.getByRole('button', { name: '允许本次' }) as HTMLButtonElement).disabled).toBe(false);
  });

  // 全站风险最高的两个决策按钮曾是 h-8（32px），低于契约 §9 的 40px 触控目标。
  // 用 Button 默认 md 档后是 h-10；这条守的是别有人把它改回 size="sm"。
  it('允许 / 拒绝的触控目标是 40px，不是 32px', () => {
    render(<PermissionCard event={permission('pending')} onResolve={() => {}}/>);
    for (const name of ['允许本次', '拒绝']) expect(screen.getByRole('button', { name }).className).toContain('h-10');
  });

  // resolving 期间原先是手写转圈图标，现由 Button 的 loading 渲染 Spinner 并置 aria-busy。
  // 两个按钮都必须点不动，否则用户能重复提交同一条授权。
  it('resolving 期间两个按钮都禁用，「允许」标记 aria-busy', () => {
    render(<PermissionCard event={permission('pending')} resolving onResolve={() => {}}/>);
    const approve = screen.getByRole('button', { name: '允许本次' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(approve.getAttribute('aria-busy')).toBe('true');
    expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

it('失败回执结束提交后允许重试，不把请求显示为已允许', async () => {
  const onResolve = vi.fn();
  const view = render(<PermissionCard event={permission('pending')} onResolve={onResolve}/>);
  await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: '允许本次' }));
  view.rerender(<PermissionCard event={permission('pending')} resolving onResolve={onResolve}/>);
  view.rerender(<PermissionCard event={permission('pending')} resolving={false} onResolve={onResolve}/>);
  await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: '拒绝' }));
  expect(onResolve).toHaveBeenLastCalledWith('permission-1', false);
  expect(screen.queryByText('已允许')).toBeNull();
});

it('立即失败的异步请求释放本地锁，且不生成成功回执', async () => {
  const onResolve = vi.fn().mockRejectedValue(new Error('网络失败'));
  render(<PermissionCard event={permission('pending')} onResolve={onResolve}/>);
  await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: '允许本次' }));
  await waitFor(() => expect((screen.getByRole('button', { name: '允许本次' }) as HTMLButtonElement).disabled).toBe(false));
  await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: '拒绝' }));
  expect(onResolve).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('已允许')).toBeNull();
});

describe('拒绝并说明', () => {
  it('展开输入框，空白不能提交，提交时把原因交给 onResolve 且之后不能重复提交', async () => {
    const user = userEvent.setup(); const onResolve = vi.fn();
    render(<PermissionCard event={permission('pending')} onResolve={onResolve}/>);
    expect(screen.queryByLabelText('拒绝原因')).toBeNull();
    await user.click(screen.getByRole('button', { name: '拒绝并说明' }));
    // 与服务端字素上限、飞书输入框 max_length 一致。
    expect((screen.getByLabelText('拒绝原因') as HTMLTextAreaElement).maxLength).toBe(permissionRejectReasonMaxLength);
    expect(permissionRejectReasonMaxLength).toBe(1000);
    const submit = screen.getByRole('button', { name: '提交拒绝' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.type(screen.getByLabelText('拒绝原因'), '   ');
    expect(submit.disabled).toBe(true);
    await user.type(screen.getByLabelText('拒绝原因'), '改用测试库');
    await user.click(submit);
    await user.click(screen.getByRole('button', { name: '提交拒绝' }));
    expect(onResolve).toHaveBeenCalledExactlyOnceWith('permission-1', false, '改用测试库');
  });

  it('原「拒绝」仍一键提交且不带原因，展开输入框不影响它', async () => {
    const user = userEvent.setup(); const onResolve = vi.fn();
    render(<PermissionCard event={permission('pending')} onResolve={onResolve}/>);
    await user.click(screen.getByRole('button', { name: '拒绝并说明' }));
    await user.type(screen.getByLabelText('拒绝原因'), '不应带上');
    await user.click(screen.getByRole('button', { name: '拒绝' }));
    expect(onResolve).toHaveBeenCalledExactlyOnceWith('permission-1', false);
  });

  it('提交失败后保留输入，可再次提交', async () => {
    const user = userEvent.setup(); const onResolve = vi.fn().mockRejectedValueOnce(new Error('网络失败')).mockResolvedValue(undefined);
    render(<PermissionCard event={permission('pending')} onResolve={onResolve}/>);
    await user.click(screen.getByRole('button', { name: '拒绝并说明' }));
    await user.type(screen.getByLabelText('拒绝原因'), '先别动');
    await user.click(screen.getByRole('button', { name: '提交拒绝' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '提交拒绝' }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText('拒绝原因') as HTMLTextAreaElement).value).toBe('先别动');
    await user.click(screen.getByRole('button', { name: '提交拒绝' }));
    expect(onResolve).toHaveBeenCalledTimes(2);
  });

  it('已拒绝的审批显示脱敏、截断后的原因；没有原因时仍只显示「已拒绝」', () => {
    const rejected = permission('rejected');
    const view = render(<PermissionCard event={rejected}/>);
    expect(view.container.textContent).toContain('已拒绝');
    expect(view.container.textContent).not.toContain('已拒绝：');
    rejected.data.reason = `改用测试库 password=hunter2 ${'长'.repeat(400)}`;
    view.rerender(<PermissionCard event={rejected}/>);
    expect(view.container.textContent).toContain('已拒绝：改用测试库 password=[REDACTED]');
    expect(view.container.textContent).not.toContain('hunter2');
    expect(view.container.textContent!.length).toBeLessThan(600);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
