import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GroupRulesOverview, LarkGroupRule } from '@dutydeck/shared';
import { api, type LarkBotConfig } from '../../../api';
import { toastStore } from '../../../ui/useToasts';
import type { BotDraft } from '../../draft-store';
import { groupRulesProblem, hasDraftChanges, initialDraft } from '../bot-draft';
import { GroupRulesSection } from './GroupRulesSection';

afterEach(() => { cleanup(); vi.restoreAllMocks(); toastStore.clear(); });

const duty: LarkGroupRule = { id: 'duty', name: '值班群', match: '值班-*', enabled: true };
const alarm = { id: 'alarm', title: '告警初筛', description: '自动排查告警', params: { sources: { type: 'bot_list' as const, label: '来源机器人', role: 'source' as const, maxItems: 10 }, topics: { type: 'string_list' as const, label: '关键字', maxItems: 10, maxLength: 32, default: [] } } };
const bot = (patch: Partial<LarkBotConfig> = {}) => ({ appId: 'cli_a', name: '示例', allowedUsers: [], ...patch }) as unknown as LarkBotConfig;

function mount(activeBot: LarkBotConfig, overview: Partial<GroupRulesOverview> = {}) {
  vi.spyOn(api, 'groupRules').mockResolvedValue({ rules: [], scenarios: [alarm], ...overview } as GroupRulesOverview);
  const preview = vi.spyOn(api, 'previewGroupRule').mockResolvedValue({ count: 2, names: ['值班-支付', '值班-物流'], total: 5, external: 1, unknown: 0 });
  let latest!: BotDraft;
  function Host() {
    const [draft, setDraft] = useState(() => initialDraft(activeBot));
    latest = draft;
    return <GroupRulesSection activeBot={activeBot} currentDraft={draft} updateCurrentDraft={patch => setDraft(current => ({ ...current, ...patch }))} />;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><Host /></QueryClientProvider>);
  return { draft: () => latest, preview };
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('机器人页的外部群与群名规则', () => {
  it('外部群默认不响应，可以改成允许', () => {
    const view = mount(bot());
    const select = screen.getByLabelText('外部群里是否响应') as HTMLSelectElement;
    expect(select.value).toBe('deny');
    fireEvent.change(select, { target: { value: 'allow' } });
    expect(view.draft().externalGroupAccess).toBe('allow');
    expect(hasDraftChanges(bot(), view.draft())).toBe(true);
  });

  it('同事的话默认照常处理，机器人和单条规则都能改成先由发起人采纳', () => {
    const view = mount(bot({ groupRules: [duty] }));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const [forBot, forRule] = screen.getAllByLabelText('任务执行中同事的话') as HTMLSelectElement[];
    expect([forBot!.value, forRule!.value]).toEqual(['direct', '']);
    fireEvent.change(forBot!, { target: { value: 'adopt' } });
    expect(view.draft().colleagueInput).toBe('adopt');
    expect(hasDraftChanges(bot({ groupRules: [duty] }), view.draft())).toBe(true);
    fireEvent.change(forRule!, { target: { value: 'direct' } });
    expect(view.draft().groupRules[0]!.colleagueInput).toBe('direct');
    fireEvent.change(forRule!, { target: { value: '' } });
    expect(view.draft().groupRules[0]!.colleagueInput).toBeUndefined();
  });

  it('新增规则：填写名称和匹配，预览命中数量与名字，没填完时不能保存', async () => {
    const view = mount(bot());
    fireEvent.click(screen.getByRole('button', { name: '添加规则' }));
    expect(groupRulesProblem(view.draft().groupRules)).toContain('第 1 条群名规则：请填写规则名称');
    type(/规则名称/, '值班群'); type(/群名匹配/, '值班-*');
    expect(await screen.findByText(/现在会命中 2 个群：值班-支付、值班-物流（已知 5 个群）/)).toBeTruthy();
    expect(screen.getByText(/另有 1 个外部群名字相符，不套规则/)).toBeTruthy();
    expect(view.preview).toHaveBeenLastCalledWith('cli_a', '值班-*');
    fireEvent.change(screen.getByLabelText('接话方式'), { target: { value: 'selective' } });
    type(/每小时主动发言上限/, '3');
    expect(view.draft().groupRules).toEqual([{ id: expect.stringMatching(/^rule-/), name: '值班群', match: '值班-*', enabled: true, participation: 'selective', maxProactivePerHour: 3 }]);
    expect(groupRulesProblem(view.draft().groupRules)).toBeUndefined();
    type(/每小时主动发言上限/, '');
    expect(view.draft().groupRules[0]!.maxProactivePerHour).toBeUndefined();
  });

  it('规则可以把团队记忆设成开或关，也能改回不设置', () => {
    const view = mount(bot({ groupRules: [duty] }));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const select = screen.getByLabelText<HTMLSelectElement>('团队记忆');
    expect([...select.options].map(option => option.textContent)).toEqual(['不设置', '开', '关']);
    fireEvent.change(select, { target: { value: 'off' } });
    expect(view.draft().groupRules[0]!.teamMemory).toBe('off');
    expect(hasDraftChanges(bot({ groupRules: [duty] }), view.draft())).toBe(true);
    fireEvent.change(select, { target: { value: '' } });
    expect(view.draft().groupRules[0]!.teamMemory).toBeUndefined();
  });

  it('规则可以给出共享哪些内容，三档都能选，也能改回不设置', async () => {
    const view = mount(bot({ groupRules: [duty] }));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const select = await screen.findByLabelText<HTMLSelectElement>('向其他群共享这些群的内容');
    expect([...select.options].map(option => option.textContent)).toEqual(['不设置', '不共享', '只共享结论', '共享结论和近期消息']);
    fireEvent.change(select, { target: { value: 'messages' } });
    expect(view.draft().groupRules[0]!.shareConclusions).toBe('messages');
    fireEvent.change(select, { target: { value: '' } });
    expect(view.draft().groupRules[0]!.shareConclusions).toBeUndefined();
  });

  it('开场景包要先指定负责人；按姓名查找后写入，参数里输入逗号不丢', async () => {
    const find = vi.spyOn(api, 'findGroupRuleOwner').mockResolvedValue({ owner: { openId: 'ou_owner', name: '示例成员' } });
    const view = mount(bot({ groupRules: [duty] }));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /告警初筛/ }));
    expect(groupRulesProblem(view.draft().groupRules)).toContain('要指定负责人');
    type('来源机器人', 'cli_monitor');
    type('关键字', '部署,');
    expect((screen.getByLabelText('关键字') as HTMLInputElement).value).toBe('部署,');
    type(/负责人/, '示例成员');
    fireEvent.click(screen.getByRole('button', { name: '查找并设为负责人' }));
    await waitFor(() => expect(view.draft().groupRules[0]!.owner).toEqual({ openId: 'ou_owner', name: '示例成员' }));
    expect(find).toHaveBeenCalledWith('cli_a', '示例成员');
    expect(view.draft().groupRules[0]!.scenarios).toEqual({ alarm: { enabled: true, params: { sources: [{ appId: 'cli_monitor' }], topics: ['部署'] } } });
    expect(groupRulesProblem(view.draft().groupRules)).toBeUndefined();
  });

  it('调整顺序、停用和删除', () => {
    const view = mount(bot({ groupRules: [duty, { ...duty, id: 'project', name: '项目群', match: '项目-*' }] }));
    fireEvent.click(screen.getByRole('button', { name: '下移规则 1' }));
    expect(view.draft().groupRules.map(rule => rule.id)).toEqual(['project', 'duty']);
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!);
    fireEvent.click(screen.getByRole('checkbox', { name: '启用这条规则' }));
    expect(view.draft().groupRules[0]).toMatchObject({ id: 'project', enabled: false });
    fireEvent.click(screen.getByRole('button', { name: '删除规则 2' }));
    expect(view.draft().groupRules.map(rule => rule.id)).toEqual(['project']);
  });

  it('显示已保存规则管着哪些群和确认进度，可以重发确认卡；改动后不再显示旧状态', async () => {
    const resend = vi.spyOn(api, 'resendGroupRuleConfirmation').mockResolvedValue({ confirmation: { state: 'waiting', message: '等确认' } });
    mount(bot({ groupRules: [duty] }), { rules: [{ id: 'duty', confirmation: { state: 'waiting', message: '等负责人「示例成员」在飞书私聊里点确认。' }, matched: { count: 1, names: ['值班-支付'] } }] });
    expect(await screen.findByText('正在管 1 个群：值班-支付')).toBeTruthy();
    expect(screen.getByText('等负责人确认')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重发确认卡' }));
    await waitFor(() => expect(resend).toHaveBeenCalledWith('cli_a', 'duty'));
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    type(/群名匹配/, '*');
    expect(screen.queryByText('等负责人确认')).toBeNull();
    expect(within(screen.getByRole('listitem')).getByText('未保存')).toBeTruthy();
  });

  it('规则损坏时说明，不当成没有规则', () => {
    mount(bot({ groupRulesError: '存储的 groupRules 无效。' }));
    expect(screen.getByText('存储的 groupRules 无效。')).toBeTruthy();
    expect(screen.queryByText(/还没有规则/)).toBeNull();
  });
});
