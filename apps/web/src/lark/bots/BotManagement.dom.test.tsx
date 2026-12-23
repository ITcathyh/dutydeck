import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { roleProfilesApi, agentModelSettingsApi, api, ApiError, type Agent, type LarkBotConfig, type LarkConfig, type ManagedGroup } from '../../api';
import { resetDrafts, useDraftStore } from '../draft-store';
import { LarkConfigModal } from './LarkConfigModal';
import { BotManagement } from './BotManagement';

// user.type 每个字符都会触发一次整树重渲染；这里的输入不依赖逐键行为，点击聚焦后一次粘贴写入。
async function typeInto(user: Pick<typeof userEvent, 'click' | 'paste'>, element: Element, text: string) {
  await user.click(element);
  await user.paste(text);
}

// 草稿是模块级 store（切走视图也要留住），用例之间必须显式清空，否则互相串。
beforeEach(() => resetDrafts());
afterEach(() => { vi.restoreAllMocks(); resetDrafts(); vi.useRealTimers(); });

const mockBot: LarkBotConfig = {
  configured: true,
  appId: 'cli_test_1',
  name: '测试助手',
  tabLabel: '测试',
  setupComplete: true,
  workspace: '/data/projects/bot1',
  defaultAgentId: 'codex',
  defaultModel: 'gpt-4o',
  defaultReasoningEffort: 'medium',
  fullTrustConfirmed: true,
  preInjectPrompt: '提示词',
  listening: true,
  activeListening: true,
  groupToolsEnabled: false,
  groupToolsAllowSend: false,
  pushIntervalMs: 1000,
  hideTraceOnComplete: false,
  allowedUsers: [],
  allowedEmails: [],
  allowedBots: [],
  peerBotsAllowed: true,
  highRiskAllowedUsers: [],
  highRiskAllowedEmails: [],
  highRiskPattern: '',
  riskControlMode: 'off',
  revision: 3,
  p2pMode: 'chat',
  groupReplyMode: 'chat',
  mentionPolicy: 'always'
};

const mockAgents: Agent[] = [
  { id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'ask' }
];

const mockGroups: ManagedGroup[] = [
  {
    key: 'group_key_1',
    chatId: 'oc_chat_1',
    name: '研发项目群',
    bots: [
      {
        appId: 'cli_test_1',
        membership: 'member',
        validity: 'valid',
        applied: true,
        roles: []
      }
    ]
  }
];

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

// 多数用例共用的标准三查询 mock：单个 mockBot、空群列表、空模型列表。
// 需要自定义 bot/群的用例仍内联覆盖，或用本文件内的 stubTwoBots / mockQueries。
function stubStandardQueries(bot: LarkBotConfig = mockBot) {
  vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
  vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
}

describe('BotManagement component', () => {
  it('shows the patrol delivery warning only for the selected bot', async () => {
    const warning = '巡检无人接收，请核对当前应用的允许名单。';
    const otherBot = { ...mockBot, appId: 'cli_watch_missing', name: '待配置机器人', watchDeliveryWarning: warning };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [mockBot, otherBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const props = { onSelectBot: vi.fn(), onOpenLarkSetup: vi.fn(), onSelectGroup: vi.fn(), agents: mockAgents };
    const view = renderWithClient(<BotManagement {...props} selectedAppId={otherBot.appId}/>);
    expect(await screen.findByText(warning)).toBeTruthy();
    view.unmount();
    renderWithClient(<BotManagement {...props} selectedAppId={mockBot.appId}/>);
    expect(await screen.findByRole('heading', { name: mockBot.name })).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
  });

  it('渲染 Bot 列表并展示选中的 Bot 详情与参与群聊', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({
      configured: true,
      bots: [mockBot],
      listeningDisabled: false
    });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({
      groups: mockGroups
    });
    vi.spyOn(api, 'agentModels').mockResolvedValue({
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      reasoningEfforts: []
    });

    const onSelectGroup = vi.fn();
    renderWithClient(
      <BotManagement
        selectedAppId="cli_test_1"
        onSelectBot={() => {}}
        onOpenLarkSetup={() => {}}
        onSelectGroup={onSelectGroup}
        agents={mockAgents}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy();
    });

    expect(screen.getByText('研发项目群')).toBeTruthy();

    // 点击跳转群配置
    const configGroupBtn = screen.getByRole('button', { name: '配置本群' });
    await userEvent.click(configGroupBtn);
    expect(onSelectGroup).toHaveBeenCalledWith('oc_chat_1', 'cli_test_1');
  });

  it.each(['chat', 'shared', 'new-topic', 'chat-topic'] as const)('explicitly clears %s when selecting automatic replies', async groupReplyMode => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, groupReplyMode }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const cleared = { configured: true, bots: [{ ...mockBot, groupReplyMode: undefined, revision: 4 }], listeningDisabled: false };
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async () => { vi.mocked(api.larkConfig).mockResolvedValue(cleared); return cleared; });
    renderWithClient(<BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    await user.selectOptions(await screen.findByLabelText('群里回复到哪'), '');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(JSON.parse(JSON.stringify(save.mock.calls[0]![0]))).toMatchObject({ groupReplyMode: null, expectedRevision: 3 });
    await waitFor(() => expect((screen.getByLabelText('群里回复到哪') as HTMLSelectElement).value).toBe(''));
  });

  it('群名规则改过才提交，没改时保存其他设置不带上它', async () => {
    const user = userEvent.setup();
    const rule = { id: 'duty', name: '值班群', match: '值班-*', enabled: true };
    stubStandardQueries({ ...mockBot, groupRules: [rule] });
    vi.spyOn(api, 'groupRules').mockResolvedValue({ rules: [], scenarios: [] });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, groupRules: [rule], revision: 4 }], listeningDisabled: false });
    renderWithClient(<BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    await user.selectOptions(await screen.findByLabelText('外部群里是否响应'), 'allow');
    await user.selectOptions(screen.getByLabelText('任务执行中同事的话'), 'adopt');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ externalGroupAccess: 'allow', colleagueInput: 'adopt', expectedRevision: 3 });
    expect(save.mock.calls[0]![0]).not.toHaveProperty('groupRules');
    await user.click(await screen.findByRole('button', { name: '删除规则 1' }));
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ groupRules: [] });
    // 没填完的规则不能提交。
    await user.click(screen.getByRole('button', { name: '添加规则' }));
    expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('修改配置后保存，带上 expectedRevision', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({
      configured: true,
      bots: [mockBot],
      listeningDisabled: false
    });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });

    const saveSpy = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({
      configured: true,
      bots: [{ ...mockBot, revision: 4, workspace: '/new/path' }],
      listeningDisabled: false
    });

    renderWithClient(
      <BotManagement
        selectedAppId="cli_test_1"
        onSelectBot={() => {}}
        onOpenLarkSetup={() => {}}
        onSelectGroup={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    // 找到工作目录输入框并修改
    const workspaceInput = screen.getByDisplayValue('/data/projects/bot1');
    await user.clear(workspaceInput);
    await typeInto(user, workspaceInput, '/new/path');

    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();

    const saveBtn = screen.getByRole('button', { name: '保存配置' });
    await user.click(saveBtn);

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          appId: 'cli_test_1',
          workspace: '/new/path',
          expectedRevision: 3
        })
      );
    });
  });

  it('文字优化默认关闭，保存独立 Agent 和模型并保留主模型', async () => {
    const user = userEvent.setup();
    stubStandardQueries();
    const saved = { ...mockBot, revision: 4, replyPolishEnabled: true, replyPolishAgentId: 'editor', replyPolishModel: 'editor-model', replyPolishTimeoutMs: 120000 };
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [saved], listeningDisabled: false });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={[...mockAgents, { id: 'editor', name: 'Editor', protocol: 'acp', permissionMode: 'ask' }, { id: 'terminal', name: 'Terminal', protocol: 'pty-cli', permissionMode: 'full-trust' }]}/>);
    const toggle = await screen.findByRole('switch', { name: '文字优化' });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await user.click(toggle);
    expect(within(screen.getByLabelText('优化 Agent')).queryByRole('option', { name: 'Terminal' })).toBeNull();
    await user.selectOptions(screen.getByLabelText('优化 Agent'), 'editor');
    await typeInto(user, screen.getByLabelText('优化模型'), 'editor-model');
    expect((screen.getByLabelText('优化等待时间（秒）') as HTMLInputElement).value).toBe('60');
    await user.clear(screen.getByLabelText('优化等待时间（秒）'));
    await typeInto(user, screen.getByLabelText('优化等待时间（秒）'), '120');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultModel: mockBot.defaultModel, replyPolishEnabled: true, replyPolishAgentId: 'editor', replyPolishModel: 'editor-model', replyPolishTimeoutMs: 120000 })));
  });

  it('保存发生 409 冲突时展示冲突提示并保留草稿', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({
      configured: true,
      bots: [mockBot],
      listeningDisabled: false
    });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });

    vi.spyOn(api, 'saveLarkConfig').mockRejectedValue(
      new ApiError('Revision conflict on bots', 'REVISION_CONFLICT', 409, { revision: 4 })
    );

    renderWithClient(
      <BotManagement
        selectedAppId="cli_test_1"
        onSelectBot={() => {}}
        onOpenLarkSetup={() => {}}
        onSelectGroup={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    const workspaceInput = screen.getByDisplayValue('/data/projects/bot1');
    await typeInto(user, workspaceInput, '-conflict');

    const saveBtn = screen.getByRole('button', { name: '保存配置' });
    await user.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByText(/别人刚改过这个机器人的配置/)).toBeTruthy();
      expect(screen.getByText(/Revision conflict on bots/)).toBeTruthy();
    });

    // 用户草稿依然在
    expect(screen.getByDisplayValue('/data/projects/bot1-conflict')).toBeTruthy();
  });
});

describe('BotManagement 会话记忆', () => {
  const memoryBot: LarkBotConfig = { ...mockBot, memoryEnabled: true };
  it('普通 Bot 旧配置缺字段时默认关闭，开启后显示下属设置', async () => {
    const user = userEvent.setup();
    stubStandardQueries();

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    const enabled = screen.getByRole('checkbox', { name: '启用会话记忆' }) as HTMLInputElement;
    expect(enabled.checked).toBe(false);
    expect(screen.queryByRole('checkbox', { name: '自动提取与整理' })).toBeNull();
    expect(screen.queryByLabelText('整理 Agent')).toBeNull();
    expect(screen.getByText('各群共享同一份记忆，私聊各自独立；仅作为参考内容注入，不授予操作权限。')).toBeTruthy();
    // 只是默认值，没有改动过，不应该报「有未保存的修改」。
    expect(screen.queryByText(/有未保存的修改/)).toBeNull();

    await user.click(enabled);
    expect((screen.getByRole('checkbox', { name: '自动提取与整理' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByLabelText('整理 Agent')).toBeTruthy();
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
  });

  it('Tag Bot 旧配置缺字段时默认开启', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, defaultGroupParticipation: 'selective' }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());
    expect((screen.getByRole('checkbox', { name: '启用会话记忆' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText(/有未保存的修改/)).toBeNull();
  });

  it('保存时带上四个记忆字段', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const saveSpy = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...memoryBot, revision: 4 }], listeningDisabled: false });

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    await user.click(screen.getByRole('checkbox', { name: '自动提取与整理' }));
    await user.selectOptions(screen.getByLabelText('整理 Agent'), 'codex');
    await typeInto(user, screen.getByPlaceholderText('可选，例如 gpt-4o-mini'), 'gpt-4o-mini');
    const optional = screen.getByText('可选：分别设置群判定和回复模型').closest('details')!;
    expect(optional.open).toBe(false);
    await user.click(screen.getByText('可选：分别设置群判定和回复模型'));
    await user.selectOptions(screen.getByLabelText('群判定 Agent'), 'codex');
    await user.selectOptions(screen.getByLabelText('群回复 Agent'), 'codex');
    await typeInto(user, screen.getByLabelText('群判定模型'), 'fast');
    await typeInto(user, screen.getByLabelText('群回复模型'), 'quality');
    await user.click(screen.getByText('可选：分别设置群判定和回复模型'));
    expect(screen.getByText('可选：分别设置群判定和回复模型').closest('details')?.open).toBe(false);
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({
      memoryEnabled: true, memoryAutoExtract: false, memoryAgentId: 'codex', memoryModel: 'gpt-4o-mini', decisionAgentId: 'codex', decisionModel: 'fast', responseAgentId: 'codex', responseModel: 'quality'
    })));
  });

  it('群记忆范围：默认各群共用，仅开启记忆时显示；切到每个群各自一份会说明后果并随保存提交', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, memoryEnabled: false }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const saveSpy = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, memoryEnabled: true, groupMemoryScope: 'per-group', revision: 4 }], listeningDisabled: false });
    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());
    expect(screen.queryByLabelText('群记忆范围')).toBeNull();

    await user.click(screen.getByRole('checkbox', { name: '启用会话记忆' }));
    const scope = screen.getByLabelText('群记忆范围') as HTMLSelectElement;
    expect(scope.value).toBe('shared');
    expect(screen.getByText(/各群共用同一份记忆：A 群里记下的内容，B 群也能看到/)).toBeTruthy();
    await user.selectOptions(scope, 'per-group');
    expect(screen.getByText(/各群记忆互不可见：A 群里记下的内容不会出现在 B 群。切换不会迁移或删除已有记忆/)).toBeTruthy();
    expect(screen.getByText('各群记忆互不可见，私聊各自独立；仅作为参考内容注入，不授予操作权限。')).toBeTruthy();
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ memoryEnabled: true, groupMemoryScope: 'per-group' })));
  });

  it('Claude 自带记忆（群聊）：默认继承，仅开启记忆时显示；切到关闭会说明范围并随保存提交', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, memoryEnabled: false }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const saveSpy = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, memoryEnabled: true, claudeAutoMemory: 'off', revision: 4 }], listeningDisabled: false });
    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());
    expect(screen.queryByLabelText('Claude 自带记忆（群聊）')).toBeNull();

    await user.click(screen.getByRole('checkbox', { name: '启用会话记忆' }));
    const select = screen.getByLabelText('Claude 自带记忆（群聊）') as HTMLSelectElement;
    expect(select.value).toBe('inherit');
    expect(screen.getByText(/不受上面的群记忆范围约束/)).toBeTruthy();
    await user.selectOptions(select, 'off');
    expect(screen.getByText(/私聊、定时任务和子会话不受影响/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ memoryEnabled: true, claudeAutoMemory: 'off' })));
  });

  it('已保存为关闭时回显 Claude 自带记忆设置', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...memoryBot, claudeAutoMemory: 'off' }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkMemoryStatus').mockResolvedValue({
      appId: 'cli_test_1', enabled: true, groupMemoryScope: 'shared',
      groups: { appId: 'cli_test_1', pool: 'groups', shared: true, liveEntries: 0, topics: 0, pendingTurns: 0 }
    });
    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    expect((await screen.findByLabelText('Claude 自带记忆（群聊）') as HTMLSelectElement).value).toBe('off');
  });

  it('已保存为每个群各自一份时回显范围，并说明原共享记忆保留不动', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...memoryBot, groupMemoryScope: 'per-group' }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkMemoryStatus').mockResolvedValue({
      appId: 'cli_test_1', enabled: true, groupMemoryScope: 'per-group',
      groups: { appId: 'cli_test_1', pool: 'groups', shared: true, liveEntries: 7, topics: 2, pendingTurns: 0 }
    });
    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    expect((await screen.findByLabelText('群记忆范围') as HTMLSelectElement).value).toBe('per-group');
    expect(await screen.findByText('当前范围：每个群各自一份，各群记忆互不可见')).toBeTruthy();
    expect(screen.getByText('原各群共用的记忆（已停用，数据保留）：7 条 · 2 个主题 · 待提取 0 轮')).toBeTruthy();
    expect(screen.getByText('各群和私聊的记忆各自独立，在对应的群或私聊里发 /memory 查看。')).toBeTruthy();
  });

  it('会话记忆开启时展示群共享状态、上次提取/整理时间、成功运行及私聊小字', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkMemoryStatus').mockResolvedValue({
      appId: 'cli_test_1',
      enabled: true,
      groups: {
        appId: 'cli_test_1',
        pool: 'groups',
        shared: true,
        liveEntries: 12,
        topics: 3,
        pendingTurns: 2,
        lastExtractionAt: '2026-09-25T10:00:00.000Z',
        lastConsolidationAt: '2026-09-25T12:00:00.000Z',
        lastRun: {
          kind: 'extraction',
          at: '2026-09-25T10:00:00.000Z',
          ok: true,
          added: 2,
          superseded: 0,
          retired: 0,
          retopiced: 0,
          rejected: 0
        }
      }
    });

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );

    const expectedExtraction = new Date('2026-09-25T10:00:00.000Z').toLocaleString('zh-CN', { hour12: false });
    const expectedConsolidation = new Date('2026-09-25T12:00:00.000Z').toLocaleString('zh-CN', { hour12: false });

    expect(await screen.findByText('群共享记忆：12 条 · 3 个主题 · 待提取 2 轮')).toBeTruthy();
    expect(screen.getByText(`上次提取 ${expectedExtraction} · 上次整理 ${expectedConsolidation}`)).toBeTruthy();
    expect(screen.getByText(new RegExp(`上次运行：提取 · ${expectedExtraction.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))).toBeTruthy();
    expect(screen.getByText('成功')).toBeTruthy();
    expect(screen.getByText('私聊的记忆各自独立，在对应私聊里发 /memory 查看。')).toBeTruthy();
  });

  it('上次运行失败时展示失败信息与 lastRunLabel，并使用警示样式', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkMemoryStatus').mockResolvedValue({
      appId: 'cli_test_1',
      enabled: true,
      groups: {
        appId: 'cli_test_1',
        pool: 'groups',
        shared: true,
        liveEntries: 5,
        topics: 2,
        pendingTurns: 4,
        lastRun: {
          kind: 'extraction',
          at: '2026-09-25T11:00:00.000Z',
          ok: false,
          added: 0,
          superseded: 0,
          retired: 0,
          retopiced: 0,
          rejected: 0
        },
        lastRunLabel: 'MEMORY_RUN_TIMEOUT（记忆会话运行超时）'
      }
    });

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );

    const expectedRunAt = new Date('2026-09-25T11:00:00.000Z').toLocaleString('zh-CN', { hour12: false });
    const failSpan = await screen.findByText('失败 MEMORY_RUN_TIMEOUT（记忆会话运行超时）');
    expect(failSpan).toBeTruthy();
    expect(failSpan.className).toContain('text-warning');
    expect(screen.getByText(new RegExp(`上次运行：提取 · ${expectedRunAt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))).toBeTruthy();
  });

  it('正在运行时展示正在运行状态', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkMemoryStatus').mockResolvedValue({
      appId: 'cli_test_1',
      enabled: true,
      groups: {
        appId: 'cli_test_1',
        pool: 'groups',
        shared: true,
        liveEntries: 0,
        topics: 0,
        pendingTurns: 1,
        running: {
          kind: 'consolidation',
          startedAt: '2026-09-25T12:30:00.000Z'
        }
      }
    });

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );

    expect(await screen.findByText('正在运行：整理')).toBeTruthy();
    expect(screen.getByText('上次提取 尚未提取 · 上次整理 尚未整理')).toBeTruthy();
  });

  it('正在运行时每 10 秒自动重新读取，完成后显示完成结果', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });

    const runningStatus = {
      appId: 'cli_test_1',
      enabled: true,
      groups: {
        appId: 'cli_test_1',
        pool: 'groups',
        shared: true,
        liveEntries: 10,
        topics: 2,
        pendingTurns: 1,
        running: { kind: 'extraction' as const, startedAt: '2026-09-25T10:00:00.000Z' }
      }
    };

    const completedStatus = {
      appId: 'cli_test_1',
      enabled: true,
      groups: {
        appId: 'cli_test_1',
        pool: 'groups',
        shared: true,
        liveEntries: 12,
        topics: 2,
        pendingTurns: 0,
        lastExtractionAt: '2026-09-25T10:00:10.000Z',
        lastRun: {
          kind: 'extraction' as const,
          at: '2026-09-25T10:00:10.000Z',
          ok: true,
          added: 2,
          superseded: 0,
          retired: 0,
          retopiced: 0,
          rejected: 0
        }
      }
    };

    let callCount = 0;
    vi.spyOn(api, 'larkMemoryStatus').mockImplementation(async () => {
      callCount++;
      return callCount === 1 ? runningStatus : completedStatus;
    });

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );

    // 初始异步加载完成
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    // 第一次返回 running：显示「正在运行：提取」
    expect(screen.getByText('正在运行：提取')).toBeTruthy();

    // 推进定时器 10 秒后触发 refetch
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    // 第二次返回已完成：页面显示完成结果，不再显示正在运行
    expect(screen.getByText('群共享记忆：12 条 · 2 个主题 · 待提取 0 轮')).toBeTruthy();
    expect(screen.queryByText('正在运行：提取')).toBeNull();
    expect(screen.getByText('成功')).toBeTruthy();
  });

  it('接口失败时显示记忆状态读取失败，不影响页面其他部分', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkMemoryStatus').mockRejectedValue(new Error('Failed to fetch'));

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );

    expect(await screen.findByText('记忆状态读取失败')).toBeTruthy();
    // 页面其他部分正常存在
    expect(screen.getByRole('checkbox', { name: '启用会话记忆' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '自动提取与整理' })).toBeTruthy();
  });

  it('加载中显示读取中…', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkMemoryStatus').mockReturnValue(new Promise(() => {})); // 保持 pending

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );

    expect(await screen.findByText('读取中…')).toBeTruthy();
  });

  it('关闭会话记忆时不请求接口，也不显示记忆状态', async () => {
    const memoryDisabledBot: LarkBotConfig = { ...memoryBot, memoryEnabled: false };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryDisabledBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const memoryStatusSpy = vi.spyOn(api, 'larkMemoryStatus');

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );

    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());
    expect(memoryStatusSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/群共享记忆：/)).toBeNull();
    expect(screen.queryByText('读取中…')).toBeNull();
    expect(screen.queryByText('记忆状态读取失败')).toBeNull();
  });

  it('切换机器人时重新读取对应机器人的记忆状态', async () => {
    const user = userEvent.setup();
    const botB: LarkBotConfig = { ...memoryBot, appId: 'cli_test_2', name: '第二助手', workspace: '/data/projects/bot2', revision: 7 };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [memoryBot, botB], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const memoryStatusSpy = vi.spyOn(api, 'larkMemoryStatus').mockImplementation(async appId => ({
      appId,
      enabled: true,
      groups: {
        appId,
        pool: 'groups',
        shared: true,
        liveEntries: appId === 'cli_test_1' ? 10 : 25,
        topics: 2,
        pendingTurns: 0
      }
    }));

    function BotSwitcher() {
      const [appId, setAppId] = useState('cli_test_1');
      return <BotManagement selectedAppId={appId} onSelectBot={setAppId} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>;
    }

    renderWithClient(<BotSwitcher/>);
    expect(await screen.findByText('群共享记忆：10 条 · 2 个主题 · 待提取 0 轮')).toBeTruthy();
    expect(memoryStatusSpy).toHaveBeenCalledWith('cli_test_1');

    await user.click(screen.getByRole('button', { name: /第二助手/ }));
    expect(await screen.findByText('群共享记忆：25 条 · 2 个主题 · 待提取 0 轮')).toBeTruthy();
    expect(memoryStatusSpy).toHaveBeenCalledWith('cli_test_2');
  });
});

describe('BotManagement 布局与状态诚实', () => {
  it('桌面 list/detail，窄屏进详情后有返回列表的路', async () => {
    stubStandardQueries();

    const { container } = renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    const aside = container.querySelector('aside')!;
    expect(aside.className).toContain('hidden');
    expect(aside.className).toContain('md:flex');
    expect(screen.getByRole('button', { name: /返回机器人列表/ })).toBeTruthy();
    // 详情是页面内区域，不是叠在列表上的弹窗（删除确认框未打开时不应有 dialog）。
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('监听状态走 lark-status 统一投影，不自造「已接入」说法', async () => {
    // 配置完成但监听未启动：必须说「监听尚未启动」，不能因为有 Bot 就说在线。
    vi.spyOn(api, 'larkConfig').mockResolvedValue({
      configured: true,
      bots: [{ ...mockBot, listening: true, activeListening: false }],
      listeningDisabled: false
    });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getAllByText('监听尚未启动').length).toBeGreaterThan(0));
    expect(screen.queryByText('监听已启动')).toBeNull();
  });

  it('本次启动整体禁用监听时如实标注，不显示为已启动', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({
      configured: true,
      bots: [mockBot],
      listeningDisabled: true
    });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });

    renderWithClient(
      <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents} larkListeningDisabled/>
    );
    await waitFor(() => expect(screen.getAllByText('本次启动禁用监听').length).toBeGreaterThan(0));
    expect(screen.queryByText('监听已启动')).toBeNull();
  });
});

/*
  保存请求在飞的时候切换对象 / 继续编辑。

  回调若读闭包里的 activeBot，A 的成功会去清 B 的草稿、A 的 409 会贴到 B 的详情上——
  都是在改一个用户没提交过的对象。这里用真实的 deferred promise 把请求停在半空，
  确保断言落在「回调执行时当前对象已经不是提交对象」这一刻。
*/
describe('BotManagement 保存期间切换对象与继续编辑', () => {
  const botB: LarkBotConfig = { ...mockBot, appId: 'cli_test_2', name: '第二助手', workspace: '/data/projects/bot2', revision: 7 };

  const stubTwoBots = () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [mockBot, botB], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
  };

  /** 受控的 Bot 选择：真实 App 靠 URL 驱动，这里用一层 state 复现同样的切换。 */
  function Harness() {
    const [appId, setAppId] = useState('cli_test_1');
    return <BotManagement selectedAppId={appId} onSelectBot={setAppId} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>;
  }

  it('保存 A 期间切到 B：A 成功不清 B 的草稿', async () => {
    const user = userEvent.setup();
    stubTwoBots();
    let resolveSave!: (value: LarkConfig) => void;
    vi.spyOn(api, 'saveLarkConfig').mockImplementation(() => new Promise<LarkConfig>(resolve => { resolveSave = resolve; }));

    renderWithClient(<Harness/>);
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    // 改 A 并提交，请求停在半空。
    await typeInto(user, screen.getByDisplayValue('/data/projects/bot1'), '-a');
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    // 切到 B 并给它也留一份草稿。
    await user.click(screen.getByRole('button', { name: /第二助手/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: '第二助手' })).toBeTruthy());
    await typeInto(user, screen.getByDisplayValue('/data/projects/bot2'), '-b');
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();

    // A 的请求这时才回来。
    resolveSave({ configured: true, bots: [{ ...mockBot, revision: 4 }, botB], listeningDisabled: false });

    // B 的草稿必须原样还在——它从来没有被提交过。
    await waitFor(() => expect(screen.getByDisplayValue('/data/projects/bot2-b')).toBeTruthy());
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
  });

  it('保存 A 期间切到 B：A 的 409 不贴到 B 的详情上', async () => {
    const user = userEvent.setup();
    stubTwoBots();
    let rejectSave!: (reason: unknown) => void;
    vi.spyOn(api, 'saveLarkConfig').mockImplementation(() => new Promise<LarkConfig>((_resolve, reject) => { rejectSave = reject; }));

    renderWithClient(<Harness/>);
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());
    await typeInto(user, screen.getByDisplayValue('/data/projects/bot1'), '-a');
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await user.click(screen.getByRole('button', { name: /第二助手/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: '第二助手' })).toBeTruthy());

    rejectSave(new ApiError('版本已过期', 'REVISION_CONFLICT', 409, { revision: 4 }));

    // B 上不该出现任何冲突提示；冲突属于 A。
    await waitFor(() => expect(screen.getByRole('heading', { name: '第二助手' })).toBeTruthy());
    expect(screen.queryByText(/别人刚改过这个机器人的配置/)).toBeNull();

    // 切回 A 才看得到那条冲突，草稿也还在。
    await user.click(screen.getByRole('button', { name: /测试助手/ }));
    await waitFor(() => expect(screen.getByText(/别人刚改过这个机器人的配置/)).toBeTruthy());
    expect(screen.getByDisplayValue('/data/projects/bot1-a')).toBeTruthy();
  });

  it('保存期间继续编辑同一个 Bot：新改动保留，基准换成刚保存的版本', async () => {
    const user = userEvent.setup();
    stubTwoBots();
    const saveSpy = vi.spyOn(api, 'saveLarkConfig').mockImplementationOnce(
      () => new Promise<LarkConfig>(resolve => { resolveFirst = resolve; })
    );
    let resolveFirst!: (value: LarkConfig) => void;

    renderWithClient(<Harness/>);
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    await typeInto(user, screen.getByDisplayValue('/data/projects/bot1'), '-first');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ workspace: '/data/projects/bot1-first', expectedRevision: 3 })));

    // 请求还没回来，用户继续敲。
    await typeInto(user, screen.getByDisplayValue('/data/projects/bot1-first'), '-more');

    // 服务端把 revision 推到 4。
    resolveFirst({ configured: true, bots: [{ ...mockBot, revision: 4, workspace: '/data/projects/bot1-first' }, botB], listeningDisabled: false });

    // 等待期间敲的字不能被抹掉。
    await waitFor(() => expect(screen.getByDisplayValue('/data/projects/bot1-first-more')).toBeTruthy());
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();

    // 再存一次：expectedRevision 必须是 4，不是 3——否则会撞出一个本不该有的 409。
    saveSpy.mockResolvedValueOnce({ configured: true, bots: [{ ...mockBot, revision: 5 }, botB], listeningDisabled: false });
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveSpy).toHaveBeenLastCalledWith(expect.objectContaining({ workspace: '/data/projects/bot1-first-more', expectedRevision: 4 })));
  });
});


describe('Bot 默认群参与模式', () => {
  it.each(['off', 'observe', 'selective'] as const)('加载 %s 并保存新的默认模式', async mode => {
    const user = userEvent.setup();
    let bot = { ...mockBot, defaultGroupParticipation: mode };
    vi.spyOn(api, 'larkConfig').mockImplementation(async () => ({ configured: true, bots: [bot], listeningDisabled: false }));
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const nextMode = mode === 'selective' ? 'off' : 'selective';
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async () => {
      bot = { ...bot, revision: 4, defaultGroupParticipation: nextMode };
      return { configured: true, bots: [bot], listeningDisabled: false };
    });
    renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    const select = await screen.findByRole('combobox', { name: '默认群参与模式' });
    expect((select as HTMLSelectElement).value).toBe(mode);
    expect(screen.getByText(/所有群默认先判断普通消息是否需要回复/)).toBeTruthy();
    await user.selectOptions(select, nextMode);
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      originalAppId: bot.appId, defaultGroupParticipation: nextMode, mentionPolicy: 'always', expectedRevision: 3
    })));
    await waitFor(() => expect(screen.queryByText(/有未保存的修改/)).toBeNull());
    expect((screen.getByRole('combobox', { name: '默认群参与模式' }) as HTMLSelectElement).value).toBe(nextMode);
  });

  it('旧配置默认关闭，放弃修改会还原', async () => {
    const user = userEvent.setup();
    stubStandardQueries();
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    const select = await screen.findByRole('combobox', { name: '默认群参与模式' });
    expect((select as HTMLSelectElement).value).toBe('off');
    await user.selectOptions(select, 'observe');
    await user.click(screen.getByRole('button', { name: '放弃修改' }));
    expect((select as HTMLSelectElement).value).toBe('off');
    expect(screen.queryByText(/有未保存的修改/)).toBeNull();
  });
});

describe('Bot 群里接话方式', () => {
  it('四档选择同时改写唤醒方式和默认群参与模式', async () => {
    const user = userEvent.setup();
    let bot: LarkBotConfig = { ...mockBot };
    vi.spyOn(api, 'larkConfig').mockImplementation(async () => ({ configured: true, bots: [bot], listeningDisabled: false }));
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async () => {
      bot = { ...bot, revision: 4, mentionPolicy: 'topic', defaultGroupParticipation: 'eager' };
      return { configured: true, bots: [bot], listeningDisabled: false };
    });
    renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    const level = await screen.findByRole('combobox', { name: '群里接话方式' }) as HTMLSelectElement;
    expect(level.value).toBe('mention');
    expect(screen.getByText(/只处理 @ 我的消息/)).toBeTruthy();
    await user.selectOptions(level, 'eager');
    expect((screen.getByRole('combobox', { name: '群里怎样才唤醒' }) as HTMLSelectElement).value).toBe('topic');
    expect((screen.getByRole('combobox', { name: '默认群参与模式' }) as HTMLSelectElement).value).toBe('eager');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ originalAppId: bot.appId, mentionPolicy: 'topic', defaultGroupParticipation: 'eager' })));
    await waitFor(() => expect((screen.getByRole('combobox', { name: '群里接话方式' }) as HTMLSelectElement).value).toBe('eager'));
  });

  it('旧组合不是四档之一时如实说明，选一档才改写', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, defaultGroupParticipation: 'observe' }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    const level = await screen.findByRole('combobox', { name: '群里接话方式' }) as HTMLSelectElement;
    expect(level.value).toBe('mention');
    expect(screen.getByText(/当前是自定义组合，选一档会同时改写下方两项/)).toBeTruthy();
    expect(screen.queryByText(/有未保存的修改/)).toBeNull();
  });
});

describe('Bot 执行方式', () => {
  const agents: Agent[] = [
    { id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'ask' },
    { id: 'claude', name: 'Claude', protocol: 'acp', permissionMode: 'ask' },
    { id: 'claude-cli', name: 'Claude CLI', protocol: 'pty-cli', permissionMode: 'ask' },
    { id: 'claude-trusted', name: 'Claude 完全信任', protocol: 'pty-cli', permissionMode: 'full-trust' }
  ];

  it('首次打开 Leader 模式时补齐默认队伍和群工具，仍可改选后按原字段保存', async () => {
    const user = userEvent.setup();
    let bot: LarkBotConfig = { ...mockBot };
    vi.spyOn(api, 'larkConfig').mockImplementation(async () => ({ configured: true, bots: [bot], listeningDisabled: false }));
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async () => {
      bot = { ...bot, revision: 4, groupToolsEnabled: true, executionMode: 'layered', leaderAgentId: 'claude', workerAgentIds: ['codex'] };
      return { configured: true, bots: [bot], listeningDisabled: false };
    });
    renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={agents}/>);
    const mode = await screen.findByRole('switch', { name: 'Leader 模式' }) as HTMLInputElement;
    expect(mode.checked).toBe(false);
    expect(screen.queryByRole('combobox', { name: 'Leader Agent' })).toBeNull();
    await user.click(mode);
    expect(mode.checked).toBe(true);
    expect(screen.getByText(/保存后也会开启群工具/)).toBeTruthy();
    const advanced = screen.getByText('高级设置');
    expect(advanced.closest('details')?.open).toBe(false);
    expect(screen.getByText('Leader：Codex。Worker：Claude、Claude CLI、Claude 完全信任、Codex。')).toBeTruthy();
    await user.click(advanced);
    // 终端模式 Agent 只有设为完全信任（且机器人是完全信任）才能当 Leader；其余仍可当 Worker。
    const leader = screen.getByRole('combobox', { name: 'Leader Agent' }) as HTMLSelectElement;
    expect([...leader.options].map(option => option.textContent)).toEqual(['选择 Leader Agent', 'Codex', 'Claude', 'Claude 完全信任']);
    expect(leader.value).toBe('codex');
    await user.selectOptions(leader, 'claude');
    for (const name of ['Claude', 'Claude CLI', 'Claude 完全信任', 'Codex']) {
      const worker = screen.getByRole('checkbox', { name }) as HTMLInputElement;
      expect(worker.checked).toBe(true);
      if (name !== 'Codex') await user.click(worker);
    }
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      executionMode: 'layered', leaderAgentId: 'claude', workerAgentIds: ['codex'], leaderSkill: '',
      groupToolsEnabled: true, groupToolsAllowSend: false, expectedRevision: 3
    })));
    expect(save.mock.calls[0]![0]).not.toHaveProperty('permissionMode');
    await waitFor(() => expect(screen.queryByText(/有未保存的修改/)).toBeNull());
  });

  it('未开启群工具时提示 Leader 模式的前提', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, executionMode: 'layered', leaderAgentId: 'claude', workerAgentIds: ['codex'] }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={agents}/>);
    const mode = await screen.findByRole('switch', { name: 'Leader 模式' }) as HTMLInputElement;
    expect(mode.checked).toBe(true);
    expect(screen.getByText(/Leader 模式需要开启群工具/)).toBeTruthy();
    await user.click(screen.getByText('高级设置'));
    expect((screen.getByRole('checkbox', { name: 'Codex' }) as HTMLInputElement).checked).toBe(true);
    await user.click(mode);
    expect(screen.queryByRole('combobox', { name: 'Leader Agent' })).toBeNull();
  });

  it('已删除的 Leader 与 Worker 仍然列出，可以改选和取消', async () => {
    const user = userEvent.setup();
    const bot: LarkBotConfig = { ...mockBot, groupToolsEnabled: true, executionMode: 'layered', leaderAgentId: 'gone-leader', workerAgentIds: ['codex', 'gone-worker'] };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={agents}/>);
    await user.click(await screen.findByText('高级设置'));
    const leader = screen.getByRole('combobox', { name: 'Leader Agent' }) as HTMLSelectElement;
    expect(leader.selectedOptions[0]?.textContent).toBe('gone-leader（不可用，请重选）');
    await user.selectOptions(leader, 'claude');
    expect([...leader.options].map(option => option.value)).toEqual(['', 'codex', 'claude', 'claude-trusted']);
    await user.click(screen.getByRole('checkbox', { name: 'gone-worker（已不存在）' }));
    expect(screen.queryByRole('checkbox', { name: 'gone-worker（已不存在）' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ leaderAgentId: 'claude', workerAgentIds: ['codex'] })));
  });

  it('机器人不是完全信任时，终端模式 Agent 不能当 Leader', async () => {
    const user = userEvent.setup();
    const bot: LarkBotConfig = { ...mockBot, permissionMode: 'ask', groupToolsEnabled: true, executionMode: 'layered', leaderAgentId: 'claude-trusted', workerAgentIds: ['codex'] };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={agents}/>);
    await user.click(await screen.findByText('高级设置'));
    const leader = screen.getByRole('combobox', { name: 'Leader Agent' }) as HTMLSelectElement;
    expect([...leader.options].map(option => option.textContent)).toEqual(['选择 Leader Agent', 'Codex', 'Claude', 'claude-trusted（不可用，请重选）']);
  });

  it('跳过旧版 PTY，按 ID 稳定选取前 8 个 Worker，关闭模式再开启会沿用已保存的小队与指引', async () => {
    const user = userEvent.setup();
    const extraAgents: Agent[] = Array.from({ length: 9 }, (_, index) => ({ id: `worker-${9 - index}`, name: `Worker ${9 - index}`, protocol: 'acp', permissionMode: 'ask' }));
    const legacy: Agent = { id: 'a-legacy', name: 'Legacy PTY', protocol: 'pty', permissionMode: 'ask' };
    let bot: LarkBotConfig = { ...mockBot, groupToolsEnabled: true };
    const config = () => ({ configured: true, bots: [bot], listeningDisabled: false });
    vi.spyOn(api, 'larkConfig').mockImplementation(async () => config());
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async input => {
      bot = { ...bot, revision: bot.revision! + 1, executionMode: input.executionMode, leaderAgentId: input.leaderAgentId, workerAgentIds: input.workerAgentIds, leaderSkill: input.leaderSkill };
      return config();
    });
    renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={[...extraAgents, legacy, ...mockAgents]}/>);
    const mode = await screen.findByRole('switch', { name: 'Leader 模式' });
    await user.click(mode);
    expect(screen.getByText('Leader：Codex。Worker：Codex、Worker 1、Worker 2、Worker 3、Worker 4、Worker 5、Worker 6、Worker 7。')).toBeTruthy();
    await user.click(screen.getByText('高级设置'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Leader Agent' }), 'worker-9');
    await user.click(screen.getByRole('checkbox', { name: 'Worker 1' }));
    await typeInto(user, screen.getByRole('combobox', { name: 'Leader 指引' }), 'review');
    const roster = { leaderAgentId: 'worker-9', workerAgentIds: ['codex', 'worker-2', 'worker-3', 'worker-4', 'worker-5', 'worker-6', 'worker-7'], leaderSkill: 'review' };
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenNthCalledWith(1, expect.objectContaining({ executionMode: 'layered', ...roster })));
    await waitFor(() => expect(screen.queryByText(/有未保存的修改/)).toBeNull());
    await user.click(mode);
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenNthCalledWith(2, expect.objectContaining({ executionMode: 'single', ...roster })));
    await waitFor(() => expect(screen.queryByText(/有未保存的修改/)).toBeNull());
    await user.click(mode);
    expect(screen.getByText('Leader：Worker 9。Worker：Codex、Worker 2、Worker 3、Worker 4、Worker 5、Worker 6、Worker 7。')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenNthCalledWith(3, expect.objectContaining({ executionMode: 'layered', ...roster })));
  });

  it.each([
    ['claude-trusted', 'ask', /将机器人的「操作确认方式」设为完全信任/],
    ['claude-cli', 'full-trust', /将该 Agent 设为完全信任/]
  ] as const)('阻止不符合权限条件的默认 Leader %s 保存为开启，可在高级设置换人', async (defaultAgentId, permissionMode, reason) => {
    const user = userEvent.setup();
    const bot: LarkBotConfig = { ...mockBot, defaultAgentId, permissionMode };
    const config = { configured: true, bots: [bot], listeningDisabled: false };
    vi.spyOn(api, 'larkConfig').mockResolvedValue(config);
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(config);
    renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={agents}/>);
    await user.click(await screen.findByRole('switch', { name: 'Leader 模式' }));
    expect(screen.getByText(reason)).toBeTruthy();
    const submit = screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(submit);
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByText('高级设置'));
    const leader = screen.getByRole('combobox', { name: 'Leader Agent' }) as HTMLSelectElement;
    expect(leader.value).toBe(defaultAgentId);
    await user.selectOptions(leader, 'codex');
    expect(submit.disabled).toBe(false);
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ executionMode: 'layered', leaderAgentId: 'codex', defaultAgentId })));
    expect(save.mock.calls[0]![0]).not.toHaveProperty('permissionMode');
  });

  it('终端 Leader 已符合权限模式时，仍需用户确认机器人的完全信任设置', async () => {
    const user = userEvent.setup();
    const bot: LarkBotConfig = { ...mockBot, defaultAgentId: 'claude-trusted', permissionMode: 'full-trust', fullTrustConfirmed: false };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    const save = vi.spyOn(api, 'saveLarkConfig');
    renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={agents}/>);
    await user.click(await screen.findByRole('switch', { name: 'Leader 模式' }));
    expect(screen.getByText('请先在机器人的「操作确认方式」确认以完全信任运行。')).toBeTruthy();
    const submit = screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(submit);
    expect(save).not.toHaveBeenCalled();
  });

  it('从设置搜索进入已打开模式的 Leader 指引时展开并聚焦', async () => {
    const bot: LarkBotConfig = { ...mockBot, executionMode: 'layered', groupToolsEnabled: true, leaderAgentId: 'claude', workerAgentIds: ['codex'] };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    renderWithClient(<BotManagement selectedAppId={bot.appId} field="leaderSkill" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={agents}/>);
    const guide = await screen.findByRole('combobox', { name: 'Leader 指引' });
    expect(guide.closest('details')?.open).toBe(true);
    expect(document.activeElement).toBe(guide);
  });
});

it('preserves independent model drafts across unmount and submits explicit clears', async () => {
  const user = userEvent.setup();
  vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, decisionModel: 'old-fast', responseModel: 'old-quality' }], listeningDisabled: false });
  vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [mockBot], listeningDisabled: false });
  const component = <BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>;
  const first = renderWithClient(component);
  await screen.findByLabelText('群判定模型');
  expect(screen.getByText('可选：分别设置群判定和回复模型').closest('details')?.open).toBe(true);
  await user.clear(screen.getByLabelText('群判定模型'));
  await user.clear(screen.getByLabelText('群回复模型'));
  await typeInto(user, screen.getByLabelText('群回复模型'), 'draft-quality');
  first.unmount();
  renderWithClient(component);
  expect((await screen.findByLabelText('群判定模型') as HTMLInputElement).value).toBe('');
  expect((screen.getByLabelText('群回复模型') as HTMLInputElement).value).toBe('draft-quality');
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ decisionModel: '', responseModel: 'draft-quality' })));
});


it('keeps optional model overrides collapsed and empty when saving unrelated changes', async () => {
  const user = userEvent.setup();
  stubStandardQueries();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [mockBot], listeningDisabled: false });
  renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
  const optional = (await screen.findByText('可选：分别设置群判定和回复模型')).closest('details')!;
  expect(optional.open).toBe(false);
  expect((screen.getByLabelText('群判定模型') as HTMLInputElement).value).toBe('');
  expect((screen.getByLabelText('群回复模型') as HTMLInputElement).value).toBe('');
  await typeInto(user, screen.getByDisplayValue(mockBot.workspace!), '-draft');
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ decisionAgentId: '', decisionModel: '', responseAgentId: '', responseModel: '' })));
});

describe('idle context compaction configuration', () => {
  function renderBot() {
    return renderWithClient(<BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents} />);
  }

  function mockQueries(bot: LarkBotConfig = mockBot) {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
  }

  it('defaults on, saves disabled/custom hours, and restores saved settings after reopening', async () => {
    const user = userEvent.setup();
    let savedBot = { ...mockBot };
    mockQueries();
    vi.mocked(api.larkConfig).mockImplementation(async () => ({ configured: true, bots: [savedBot], listeningDisabled: false }));
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async input => {
      savedBot = { ...savedBot, revision: savedBot.revision! + 1, idleCompactEnabled: input.idleCompactEnabled, idleCompactHours: input.idleCompactHours };
      return { configured: true, bots: [savedBot], listeningDisabled: false };
    });
    let view = renderBot();
    const toggle = await screen.findByRole('checkbox', { name: '空闲后自动压缩上下文' });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('spinbutton', { name: '空闲时长（小时）' }) as HTMLInputElement).value).toBe('24');
    expect(screen.getByText(/下次收到消息时先压缩历史上下文/)).toBeTruthy();
    await user.click(toggle);
    await user.clear(screen.getByRole('spinbutton', { name: '空闲时长（小时）' }));
    await typeInto(user, screen.getByRole('spinbutton', { name: '空闲时长（小时）' }), '48');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ idleCompactEnabled: false, idleCompactHours: 48, expectedRevision: 3 })));
    await waitFor(() => expect(screen.queryByText(/有未保存的修改/)).toBeNull());
    view.unmount();
    view = renderBot();
    expect((await screen.findByRole('checkbox', { name: '空闲后自动压缩上下文' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('spinbutton', { name: '空闲时长（小时）' }) as HTMLInputElement).value).toBe('48');
    await user.click(screen.getByRole('checkbox', { name: '空闲后自动压缩上下文' }));
    await user.clear(screen.getByRole('spinbutton', { name: '空闲时长（小时）' }));
    await typeInto(user, screen.getByRole('spinbutton', { name: '空闲时长（小时）' }), '1');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ idleCompactEnabled: true, idleCompactHours: 1, expectedRevision: 4 })));
    await waitFor(() => expect(screen.queryByText(/有未保存的修改/)).toBeNull());
    view.unmount();
    renderBot();
    expect((await screen.findByRole('checkbox', { name: '空闲后自动压缩上下文' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('spinbutton', { name: '空闲时长（小时）' }) as HTMLInputElement).value).toBe('1');
  });

  it('keeps invalid hours in the draft across reopening and blocks save until corrected', async () => {
    const user = userEvent.setup();
    mockQueries();
    const save = vi.spyOn(api, 'saveLarkConfig');
    const view = renderBot();
    const hours = await screen.findByRole('spinbutton', { name: '空闲时长（小时）' });
    for (const value of ['', '0', '1.5', '-1']) {
      await user.clear(hours);
      if (value) await typeInto(user, hours, value);
      expect(hours.getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByText('请输入至少 1 小时的整数。').getAttribute('role')).toBe('alert');
      expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(true);
    }
    view.unmount();
    renderBot();
    expect((await screen.findByRole('spinbutton', { name: '空闲时长（小时）' }) as HTMLInputElement).value).toBe('-1');
    expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
    await user.clear(screen.getByRole('spinbutton', { name: '空闲时长（小时）' }));
    await typeInto(user, screen.getByRole('spinbutton', { name: '空闲时长（小时）' }), '12');
    expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('retains compaction edits after a revision conflict', async () => {
    const user = userEvent.setup();
    mockQueries();
    vi.spyOn(api, 'saveLarkConfig').mockRejectedValue(new ApiError('版本冲突', 'LARK_CONFIG_REVISION_CONFLICT', 409));
    renderBot();
    await user.click(await screen.findByRole('checkbox', { name: '空闲后自动压缩上下文' }));
    await user.clear(screen.getByRole('spinbutton', { name: '空闲时长（小时）' }));
    await typeInto(user, screen.getByRole('spinbutton', { name: '空闲时长（小时）' }), '72');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(screen.getByText(/版本冲突/)).toBeTruthy());
    expect((screen.getByRole('checkbox', { name: '空闲后自动压缩上下文' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('spinbutton', { name: '空闲时长（小时）' }) as HTMLInputElement).value).toBe('72');
  });
});

describe('ADHD 友好输出', () => {
  it('旧配置默认不勾选，勾选后保存带上 adhdMode', async () => {
    const user = userEvent.setup();
    stubStandardQueries();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, revision: 4, adhdMode: true }], listeningDisabled: false });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    const toggle = await screen.findByRole('checkbox', { name: 'ADHD 友好输出' }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await user.click(toggle);
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ originalAppId: mockBot.appId, adhdMode: true, expectedRevision: 3 })));
  });
});

describe('BotManagement 角色设置', () => {
  const stubQueries = () => {
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
  };

  it('旧配置没有角色字段时输入框为空且不提示未保存', async () => {
    stubStandardQueries();
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());
    expect((screen.getByLabelText('角色名称') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('负责范围') as HTMLTextAreaElement).value).toBe('');
    expect((screen.getByLabelText('做法') as HTMLTextAreaElement).value).toBe('提示词');
    expect(screen.queryByText(/有未保存的修改/)).toBeNull();
  });

  it('编辑角色名称、负责范围、做法后保存启用，保存带上三个字段，保存后内容仍可见', async () => {
    const user = userEvent.setup();
    stubQueries();
    let savedBot: LarkBotConfig = { ...mockBot };
    vi.spyOn(api, 'larkConfig').mockImplementation(async () => ({ configured: true, bots: [savedBot], listeningDisabled: false }));
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async input => {
      savedBot = {
        ...savedBot,
        revision: savedBot.revision! + 1,
        roleTitle: input.roleTitle,
        roleScope: input.roleScope,
        preInjectPrompt: input.preInjectPrompt ?? savedBot.preInjectPrompt
      };
      return { configured: true, bots: [savedBot], listeningDisabled: false };
    });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    await typeInto(user, screen.getByLabelText('角色名称'), '告警值班');
    await typeInto(user, screen.getByLabelText('负责范围'), '报警和告警排查');
    const practice = screen.getByLabelText('做法');
    await user.clear(practice);
    await typeInto(user, practice, '给出确定的根因和影响');

    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      roleTitle: '告警值班',
      roleScope: '报警和告警排查',
      preInjectPrompt: '给出确定的根因和影响',
      expectedRevision: 3
    })));

    await waitFor(() => expect((screen.getByLabelText('角色名称') as HTMLInputElement).value).toBe('告警值班'));
    expect((screen.getByLabelText('负责范围') as HTMLTextAreaElement).value).toBe('报警和告警排查');
    expect((screen.getByLabelText('做法') as HTMLTextAreaElement).value).toBe('给出确定的根因和影响');
  });

  it('清空角色名称和负责范围后保存，发送空串', async () => {
    const user = userEvent.setup();
    const roleBot: LarkBotConfig = {
      ...mockBot,
      roleTitle: '告警值班',
      roleScope: '报警和告警排查',
      preInjectPrompt: '给出确定的根因和影响'
    };
    stubQueries();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [roleBot], listeningDisabled: false });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...roleBot, revision: 4, roleTitle: '', roleScope: '' }], listeningDisabled: false });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    await waitFor(() => expect(screen.getByRole('heading', { name: '测试助手' })).toBeTruthy());

    await user.clear(screen.getByLabelText('角色名称'));
    await user.clear(screen.getByLabelText('负责范围'));

    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      roleTitle: '',
      roleScope: '',
      preInjectPrompt: '给出确定的根因和影响'
    })));
  });
});
describe('BotManagement 职责边界与确认人', () => {
  const profile = { id: 'readonly', name: '只读', tools: { read: true, edit: false, execute: false, network: false, subagent: false }, commands: [], writableDirs: [], namedTools: [], revision: 1, updatedAt: '2026-12-22T00:00:00.000Z', usage: { bots: [], groups: [] } };

  it('绑定档案、添加确认规则后随机器人配置保存，并提示拦不全的 Agent', async () => {
    const user = userEvent.setup({ delay: null });
    stubStandardQueries();
    vi.spyOn(roleProfilesApi, 'list').mockResolvedValue({ profiles: [profile], groups: [] });
    vi.spyOn(roleProfilesApi, 'agents').mockResolvedValue({ agents: [{ agentId: mockBot.defaultAgentId!, name: '默认 Agent', enforceable: ['edit', 'execute', 'named'], note: '其余拦不到。' }, { agentId: 'unrelated', name: '无关 Agent', enforceable: [], note: '' }] });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, revision: 4 }], listeningDisabled: false });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    const select = await screen.findByLabelText('权限档案');
    await screen.findByRole('option', { name: '只读' });
    await user.selectOptions(select, 'readonly');
    expect(await screen.findByText(/默认 Agent：拦不住读文件和搜索、联网、子 Agent。其余拦不到。/)).toBeTruthy();
    expect(screen.queryByText(/无关 Agent/)).toBeNull();
    await user.selectOptions(screen.getByLabelText('Agent 做不到拦截时'), 'prompt');

    await user.click(screen.getByRole('button', { name: '添加确认规则' }));
    await user.type(screen.getByLabelText('类别名称'), '删除记录');
    await user.type(screen.getByLabelText('类别编号'), 'delete-records');
    await user.type(screen.getByLabelText('属于这一类的命令'), 'kubectl delete\n');
    await user.type(screen.getByLabelText('确认人'), 'ou_owner 负责人\nou_backup');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      roleProfileId: 'readonly',
      roleProfileEnforcement: 'prompt',
      approvalRules: [{ id: 'delete-records', category: { id: 'delete-records', name: '删除记录' }, commands: ['kubectl delete'], tools: [],
        approvers: { users: [{ openId: 'ou_owner', name: '负责人' }, { openId: 'ou_backup', name: '' }], roles: ['bot_admin'] },
        allowSelfApproval: false, timeoutMinutes: 60, onTimeout: 'reject' }]
    })));
  });

  it('打开已有规则不算修改，删除后可以保存成空列表', async () => {
    const user = userEvent.setup({ delay: null });
    stubStandardQueries();
    vi.spyOn(roleProfilesApi, 'list').mockResolvedValue({ profiles: [], groups: [] });
    vi.spyOn(roleProfilesApi, 'agents').mockResolvedValue({ agents: [] });
    const bot: LarkBotConfig = { ...mockBot, approvalRules: [{ id: 'r1', category: { id: 'publish', name: '发布' }, commands: ['npm publish'], tools: [], approvers: { users: [], roles: ['bot_admin'] }, allowSelfApproval: true, timeoutMinutes: 5, onTimeout: 'approve' }] };
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...bot, revision: 4, approvalRules: [] }], listeningDisabled: false });
    renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
    await screen.findByRole('group', { name: '发布' });
    expect(screen.queryByText(/有未保存的修改/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '删除 发布' }));
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ approvalRules: [] })));
  });
});
it('edits a custom Claude agent gateway for an existing bot and saves its model as the bot default', async () => {
  const user = userEvent.setup();
  const bot = { ...mockBot, defaultAgentId: 'ccflash', defaultModel: '', permissionMode: 'ask' as const };
  vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
  vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
  vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
  const models = vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'agent' });
  const state = { agentId: 'ccflash', appId: bot.appId, model: '', baseUrl: '', authMode: 'bearer' as const, hasApiKey: false, apiKeyAvailable: false, appliesTo: 'next_process' as const };
  vi.spyOn(agentModelSettingsApi, 'get').mockResolvedValue(state);
  const gateway = vi.spyOn(agentModelSettingsApi, 'set').mockResolvedValue({ ...state, hasApiKey: true, apiKeyAvailable: true });
  const saveBot = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...bot, revision: 4, defaultModel: 'custom-model' }], listeningDisabled: false });
  renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={[{ id: 'ccflash', name: 'ccflash', protocol: 'pty-cli', permissionMode: 'ask', remoteApproval: true, modelServiceSettings: true }]}/>);
  await user.click(await screen.findByText('模型服务配置'));
  await typeInto(user, await screen.findByLabelText('API Key'), 'EDIT_GATEWAY_KEY');
  await user.click(screen.getByRole('button', { name: '保存模型配置' }));
  await waitFor(() => expect(gateway).toHaveBeenCalledWith('ccflash', { apiKey: 'EDIT_GATEWAY_KEY', clearApiKey: false }, bot.appId));
  await typeInto(user, screen.getByLabelText('默认模型'), 'custom-model');
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(saveBot).toHaveBeenCalledWith(expect.objectContaining({ originalAppId: bot.appId, defaultAgentId: 'ccflash', defaultModel: 'custom-model' })));
  expect(models).toHaveBeenCalledWith('ccflash', undefined, false, bot.appId);
  expect(saveBot.mock.calls[0]![0]).not.toHaveProperty('apiKey');
});


it('displays a saved reaction emoji and lets the operator clear it', async () => {
  const user = userEvent.setup();
  const bot = { ...mockBot, reactionTriggerEmoji: 'THUMBSUP' };
  vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [bot], listeningDisabled: false });
  vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [mockBot], listeningDisabled: false });
  renderWithClient(<BotManagement selectedAppId={bot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
  const input = await screen.findByLabelText('触发表情') as HTMLInputElement;
  expect(input.value).toBe('THUMBSUP');
  await user.clear(input);
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ reactionTriggerEmoji: '' })));
});

it('defaults busy triage off and saves the enabled bot setting', async () => {
  const user = userEvent.setup();
  stubStandardQueries();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, busyTriage: true }], listeningDisabled: false });
  renderWithClient(<BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
  const toggle = await screen.findByRole('checkbox', { name: '忙时先判断' }) as HTMLInputElement;
  expect(toggle.checked).toBe(false);
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ busyTriage: true })));
});

it('defaults steering own messages off and saves the enabled bot setting', async () => {
  const user = userEvent.setup();
  stubStandardQueries();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...mockBot, steerOwnMessages: true }], listeningDisabled: false });
  renderWithClient(<BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={mockAgents}/>);
  const toggle = await screen.findByRole('checkbox', { name: '执行中自己再发的话直接送进当前任务' }) as HTMLInputElement;
  expect(toggle.checked).toBe(false);
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ steerOwnMessages: true })));
});


it('saves and clears the fallback Agent and model with the bot draft revision', async () => {
  const user = userEvent.setup();
  const config = { configured: true, bots: [mockBot], listeningDisabled: false };
  vi.spyOn(api, 'larkConfig').mockResolvedValue(config);
  vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
  const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async input => {
    const next = { ...config, bots: [{ ...mockBot, fallbackAgentId: input.fallbackAgentId || undefined, fallbackModel: input.fallbackModel || undefined, revision: 4 }] };
    vi.mocked(api.larkConfig).mockResolvedValue(next);
    return next;
  });
  renderWithClient(<BotManagement selectedAppId="cli_test_1" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={[...mockAgents, { id: 'ccflash', name: 'CCFlash', protocol: 'acp', permissionMode: 'ask' }]}/>);
  await user.selectOptions(await screen.findByLabelText('兜底 Agent'), 'ccflash');
  await typeInto(user, screen.getByLabelText('兜底模型'), 'gpt-6.1-sol');
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ fallbackAgentId: 'ccflash', fallbackModel: 'gpt-6.1-sol', expectedRevision: 3 })));
  await user.selectOptions(screen.getByLabelText('兜底 Agent'), '');
  await user.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackAgentId: '', fallbackModel: '', expectedRevision: 4 })));
});


describe('draft hook preparation', () => {
  const guardedBot = { ...mockBot, defaultAgentId: 'ccflash', defaultModel: '', riskControlMode: 'enforced' as const };
  const guardedAgents: Agent[] = [...mockAgents, { id: 'ccflash', name: 'ccflash', protocol: 'pty-cli', permissionMode: 'full-trust' }];
  function setup() {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [guardedBot], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    return renderWithClient(<BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={guardedAgents}/>);
  }

  it('can open the setup wizard with the same query cache after checking routing hooks', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [{ ...guardedBot, fallbackAgentId: 'codex', setupComplete: false }], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    vi.spyOn(api, 'larkHookStatus').mockImplementation(async (_appId, id) => ({ agentId: id, supported: true, installed: true, writable: true, trustRequired: false }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const management = <BotManagement selectedAppId={mockBot.appId} onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={guardedAgents}/>;
    const view = render(<QueryClientProvider client={client}>{management}</QueryClientProvider>);
    await screen.findByText('已为 ccflash、codex 配置拦截 Hook。');
    view.rerender(<QueryClientProvider client={client}>{management}<LarkConfigModal agents={guardedAgents} onClose={() => {}}/></QueryClientProvider>);
    expect(await screen.findByText('已为 ccflash、codex 配置，可启用强制拦截')).toBeTruthy();
    expect(screen.getByText('已为 ccflash、codex 配置拦截 Hook。')).toBeTruthy();
  });

  it('requires native Codex readiness and rechecks trust without rewriting installed hook files', async () => {
    let trusted = false;
    const status = vi.spyOn(api, 'larkHookStatus').mockImplementation(async (_appId, id) => ({ agentId: id, supported: true, installed: true, writable: true, nativeReady: id !== 'codex' || trusted, trustRequired: !trusted, reason: id === 'codex' && !trusted ? '请在 /hooks 审核 Dutydeck Hook' : undefined }));
    const install = vi.spyOn(api, 'installLarkHook');
    setup();
    await userEvent.selectOptions(await screen.findByLabelText('兜底 Agent'), 'codex');
    expect(await screen.findByText('codex: 请在 /hooks 审核 Dutydeck Hook')).toBeTruthy();
    expect(screen.queryByText('已为 ccflash、codex 配置拦截 Hook。')).toBeNull();
    trusted = true;
    await userEvent.click(screen.getByRole('button', { name: '重新检查 Hook' }));
    expect(await screen.findByText('已为 ccflash、codex 配置拦截 Hook。')).toBeTruthy();
    expect(status).toHaveBeenCalledWith(mockBot.appId, 'codex', mockBot.workspace);
    expect(install).not.toHaveBeenCalled();
  });

  it('keeps a missing-hook save failure out of concurrency handling and prepares the unsaved fallback/workspace', async () => {
    const user = userEvent.setup();
    let installed = false;
    const status = vi.spyOn(api, 'larkHookStatus').mockImplementation(async (_appId, id) => ({ agentId: id, supported: true, installed: id !== 'codex' || installed, writable: true, trustRequired: false }));
    const install = vi.spyOn(api, 'installLarkHook').mockImplementation(async () => { installed = true; return { agentId: 'codex', supported: true, installed: true, writable: true, trustRequired: false }; });
    const save = vi.spyOn(api, 'saveLarkConfig').mockRejectedValueOnce(new ApiError('codex: 请先配置拦截 Hook', 'RISK_CONTROL_HOOK_NOT_READY', 409));
    setup();
    await user.selectOptions(await screen.findByLabelText('兜底 Agent'), 'codex');
    const workspace = screen.getByDisplayValue(mockBot.workspace!);
    await user.clear(workspace); await typeInto(user, workspace, '/draft-workspace');
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(useDraftStore.getState().botConflicts[mockBot.appId]).toBeUndefined();
    expect(useDraftStore.getState().botDrafts[mockBot.appId]).toMatchObject({ fallbackAgentId: 'codex', workspace: '/draft-workspace', baseRevision: 3, riskControlMode: 'enforced' });
    await user.click(screen.getByRole('button', { name: '配置拦截 Hook' }));
    await waitFor(() => expect(install).toHaveBeenCalledWith(mockBot.appId, '', 3, { defaultAgentId: 'ccflash', fallbackAgentId: 'codex', defaultAgentWeights: [], workspace: '/draft-workspace' }));
    expect(save).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getByText('已为 ccflash、codex 配置拦截 Hook。')).toBeTruthy());
    expect(status).toHaveBeenCalledWith(mockBot.appId, 'codex', '/draft-workspace');
    save.mockResolvedValueOnce({ configured: true, bots: [{ ...guardedBot, fallbackAgentId: 'codex', workspace: '/draft-workspace', revision: 4 }], listeningDisabled: false });
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ expectedRevision: 3, fallbackAgentId: 'codex', riskControlMode: 'enforced', workspace: '/draft-workspace' });
  });

  it('keeps edits made while preparation is running and checks their new workspace independently', async () => {
    const user = userEvent.setup();
    let release!: (value: any) => void;
    const status = vi.spyOn(api, 'larkHookStatus').mockImplementation(async (_appId, id) => ({ agentId: id, supported: true, installed: false, writable: true, trustRequired: false }));
    const install = vi.spyOn(api, 'installLarkHook').mockImplementation(() => new Promise(resolve => { release = resolve; }));
    setup();
    await user.selectOptions(await screen.findByLabelText('兜底 Agent'), 'codex');
    await user.click(screen.getByRole('button', { name: '配置拦截 Hook' }));
    await waitFor(() => expect(install).toHaveBeenCalledOnce());
    const workspace = screen.getByDisplayValue(mockBot.workspace!);
    await user.clear(workspace); await typeInto(user, workspace, '/later-workspace');
    await act(async () => release({ agentId: 'codex', supported: true, installed: true, writable: true, trustRequired: false }));
    expect(useDraftStore.getState().botDrafts[mockBot.appId]).toMatchObject({ workspace: '/later-workspace', fallbackAgentId: 'codex', baseRevision: 3 });
    await waitFor(() => expect(status).toHaveBeenCalledWith(mockBot.appId, 'codex', '/later-workspace'));
    expect(screen.queryByText('已为 ccflash、codex 配置拦截 Hook。')).toBeNull();
  });
});

it('refreshes recent settings, groups and model options when returning to bot management', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const config = { configured: true, bots: [mockBot], listeningDisabled: false };
  const capabilities = { platform: 'linux', directoryPicker: false, filePicker: false };
  const models = { models: [], reasoningEfforts: [] };
  client.setQueryData(['lark-config'], config);
  client.setQueryData(['system-capabilities'], capabilities);
  client.setQueryData(['lark-management-groups'], { groups: [] }, { updatedAt: Date.now() - 20_000 });
  client.setQueryData(['bot-agent-models', mockBot.appId, mockBot.defaultAgentId, mockBot.defaultModel], models);
  const readConfig = vi.spyOn(api, 'larkConfig').mockResolvedValue(config);
  const readCapabilities = vi.spyOn(api, 'systemCapabilities').mockResolvedValue(capabilities);
  const readGroups = vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
  const readModels = vi.spyOn(api, 'agentModels').mockResolvedValue(models);
  const view = render(<QueryClientProvider client={client}><BotManagement selectedAppId={mockBot.appId} agents={mockAgents}
    onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}}/></QueryClientProvider>);
  await waitFor(() => {
    expect(readConfig).toHaveBeenCalled();
    expect(readCapabilities).toHaveBeenCalled();
    expect(readGroups).toHaveBeenCalled();
    expect(readModels).toHaveBeenCalled();
  });
  view.unmount();
});
