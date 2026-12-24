import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GroupScopeStatus } from '@dutydeck/shared';
import { api, ApiError, collaborationApi, type CollaborationOverview, type ManagedGroupBot } from '../../api';
import { toastStore } from '../../ui/useToasts';
import { GroupScopeCard } from './GroupScopeCard';

afterEach(() => { cleanup(); vi.restoreAllMocks(); toastStore.clear(); });
const internal = { state: 'internal' as const, denied: false };
function mount(entry: Partial<ManagedGroupBot>, status?: GroupScopeStatus) {
  const read = vi.spyOn(collaborationApi, 'getOverview');
  if (status) read.mockResolvedValue({ groupStatus: status, scenarios: [{ id: 'alarm', title: '告警初筛' }] } as unknown as CollaborationOverview);
  else read.mockRejectedValue(new ApiError('no binding', 'COLLABORATION_FORBIDDEN', 403));
  const update = vi.spyOn(api, 'updateGroupOptions').mockResolvedValue({ options: {} });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><GroupScopeCard entry={{ appId: 'cli_a', roles: [], membership: 'member', validity: 'valid', applied: true, ...entry }} chatId="oc_a" botConfig={undefined} /></QueryClientProvider>);
  return { update, view };
}

describe('群聊页的外部群与规则来源', () => {
  it('内部群又没有规则、或旧服务端没返回时不显示', () => {
    expect(mount({ external: internal }).view.container.textContent).toBe('');
    cleanup();
    expect(mount({}).view.container.textContent).toBe('');
  });

  it('还没建过绑定的外部群也能看到状态并单独放开', async () => {
    const { update } = mount({ external: { state: 'external', denied: true } });
    expect(screen.getByText('机器人在本群不响应')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('作为外部群时'), { target: { value: 'allow' } });
    await waitFor(() => expect(update).toHaveBeenCalledWith('cli_a', 'oc_a', { externalAccess: 'allow' }));
  });

  it('可以单独设置本群同事的话怎么处理；没设过时写明现在生效的是哪种，内部群也显示', async () => {
    const { update } = mount({ external: internal, colleagueInput: { effective: 'adopt' } });
    const select = screen.getByLabelText('任务执行中同事的话') as HTMLSelectElement;
    expect(select.value).toBe('inherit');
    expect(select.selectedOptions[0]!.textContent).toContain('现在是：发起人采纳后才进入任务');
    fireEvent.change(select, { target: { value: 'direct' } });
    await waitFor(() => expect(update).toHaveBeenCalledWith('cli_a', 'oc_a', { colleagueInput: 'direct' }));
  });

  it('内部群默认不共享，可以只共享结论或加上近期消息，或改回跟随规则', async () => {
    const { update } = mount({ external: internal, conclusions: { shared: false, messages: false, source: 'bot' } });
    const select = screen.getByLabelText<HTMLSelectElement>('向其他群共享本群内容');
    expect(select.selectedOptions[0]!.textContent).toBe('跟随群名规则，没有规则时不共享（现在不共享）');
    fireEvent.change(select, { target: { value: 'allow' } });
    await waitFor(() => expect(update).toHaveBeenCalledWith('cli_a', 'oc_a', { shareConclusions: 'allow' }));
    fireEvent.change(select, { target: { value: 'messages' } });
    await waitFor(() => expect(update).toHaveBeenCalledWith('cli_a', 'oc_a', { shareConclusions: 'messages' }));
    cleanup();
    const shared = mount({ external: internal, conclusions: { shared: true, messages: false, source: 'group', override: 'allow' } });
    fireEvent.change(screen.getByLabelText('向其他群共享本群内容'), { target: { value: 'inherit' } });
    await waitFor(() => expect(shared.update).toHaveBeenCalledWith('cli_a', 'oc_a', { shareConclusions: 'inherit' }));
  });

  it('规则打开共享时写明，外部群说明不会共享', () => {
    mount({ external: internal, conclusions: { shared: true, messages: false, source: 'rule' } });
    expect(screen.getByText('跟随群名规则（现在只共享结论）')).toBeTruthy();
    cleanup();
    mount({ external: internal, conclusions: { shared: true, messages: true, source: 'rule' } });
    expect(screen.getByText('跟随群名规则（现在共享结论和近期消息）')).toBeTruthy();
    cleanup();
    mount({ external: { state: 'external', denied: true }, conclusions: { shared: false, messages: false, source: 'group', override: 'allow' } });
    expect(screen.getByText(/外部群和还没确认的群不会共享任何内容/)).toBeTruthy();
  });

  it('状态未知时说明影响和处理办法', () => {
    mount({ external: { state: 'unknown', denied: false } });
    expect(screen.getByText(/暂按内部群处理/)).toBeTruthy();
  });

  it('列出命中的规则、每一项来自哪里，可以对单项不用规则；没确认的场景包写明原因', async () => {
    const { update } = mount({ external: internal }, { external: internal, rule: { chatName: '值班-支付', rule: { id: 'duty', name: '值班群' }, fields: [
      { field: 'participation', source: 'rule', inRule: true }, { field: 'instructions', source: 'group', inRule: true }, { field: 'maxDecisionsPerHour', source: 'bot' },
      { field: 'scenario:alarm', source: 'rule', inRule: true, note: '等负责人确认' }
    ] } });
    expect(await screen.findByText('值班群')).toBeTruthy();
    expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual([
      expect.stringContaining('接话方式来自规则'), expect.stringContaining('群指令本群自己设的'), expect.stringContaining('告警初筛规则已给出，还没生效等负责人确认')]);
    fireEvent.change(screen.getByLabelText('接话方式用不用规则'), { target: { value: 'own' } });
    await waitFor(() => expect(update).toHaveBeenCalledWith('cli_a', 'oc_a', { ruleChoices: { participation: 'own' } }));
  });

  it('没命中时给出原因', async () => {
    mount({ external: internal }, { external: internal, rule: { reason: '群名没有命中任何规则。', fields: [] } });
    expect(await screen.findByText(/没有套用群名规则。群名没有命中任何规则。/)).toBeTruthy();
  });

  it('团队记忆可以单独开、关或改回跟随，并写明现在的值取自哪里', async () => {
    const { update } = mount({ external: internal, teamMemory: { on: true, source: 'rule' } });
    const select = screen.getByLabelText<HTMLSelectElement>('团队记忆');
    expect(select.value).toBe('inherit');
    expect(screen.getByText(/能在同一机器人其他生效的群里被引用.*现在开启，取值来自群名规则/)).toBeTruthy();
    fireEvent.change(select, { target: { value: 'off' } });
    await waitFor(() => expect(update).toHaveBeenCalledWith('cli_a', 'oc_a', { teamMemory: 'off' }));
    cleanup();
    const own = mount({ external: internal, teamMemory: { on: false, override: 'off', source: 'group' } });
    expect(screen.getByText(/现在关闭，取值来自本群自己设的/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('团队记忆'), { target: { value: 'inherit' } });
    await waitFor(() => expect(own.update).toHaveBeenCalledWith('cli_a', 'oc_a', { teamMemory: 'inherit' }));
    cleanup();
    mount({ external: { state: 'external', denied: true }, teamMemory: { on: false, source: 'bot' } });
    expect(screen.getByText(/本群是外部群，不会收集，也读不到/)).toBeTruthy();
    cleanup();
    mount({ external: { state: 'unknown', denied: false }, teamMemory: { on: false, source: 'bot' } });
    expect(screen.getByText(/消息先存下来等核实，确认是内部群后才整理，一直确认不了的会丢弃/)).toBeTruthy();
    expect(screen.queryByText(/不会收集/)).toBeNull();
  });

  it('旧的“用不用规则”选择盖过本群的值时如实显示，改选任意一项就清掉', async () => {
    const forced = mount({ external: internal, teamMemory: { on: true, override: 'off', source: 'rule' } });
    const select = screen.getByLabelText<HTMLSelectElement>('团队记忆');
    expect(select.selectedOptions[0]!.textContent).toBe('按群名规则（本群选过）');
    fireEvent.change(select, { target: { value: 'off' } });
    await waitFor(() => expect(forced.update).toHaveBeenCalledWith('cli_a', 'oc_a', { teamMemory: 'off' }));
    cleanup();
    const own = mount({ external: internal, teamMemory: { on: false, source: 'bot' } }, { external: internal, rule: { rule: { id: 'duty', name: '值班群' }, fields: [
      { field: 'teamMemory', source: 'bot', inRule: true, choice: 'own' }
    ] } });
    await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('团队记忆').selectedOptions[0]!.textContent).toBe('不用群名规则（本群选过）'));
    fireEvent.change(screen.getByLabelText('团队记忆'), { target: { value: 'inherit' } });
    await waitFor(() => expect(own.update).toHaveBeenCalledWith('cli_a', 'oc_a', { teamMemory: 'inherit' }));
  });
});
