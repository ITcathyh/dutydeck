import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, collaborationApi, type Agent, type LarkBotConfig, type ManagedGroup, type CollaborationOverview } from '../../api';
import { inheritPresentationOverride, resolveGroupEffectiveConfig, type GroupBinding, type RoleAssignment } from '@dutydeck/shared';
import { resetDrafts } from '../draft-store';
import { toastStore } from '../../ui/useToasts';
import { GroupManagement } from './GroupManagement';
import { ToastViewport } from '../../ui/ToastViewport';

// user.type 每个字符都会触发一次整树重渲染；这里的输入不依赖逐键行为，点击聚焦后一次粘贴写入。
async function typeInto(user: Pick<typeof userEvent, 'click' | 'paste'>, element: Element, text: string) {
  await user.click(element);
  await user.paste(text);
}

// 草稿是模块级 store（切走视图也要留住），用例之间必须显式清空，否则互相串。
beforeEach(() => { resetDrafts(); toastStore.clear(); });
afterEach(() => { vi.restoreAllMocks(); resetDrafts(); toastStore.clear(); });

const makeBot = (appId: string, name: string, workspace: string): LarkBotConfig => ({
  configured: true,
  appId,
  name,
  tabLabel: name,
  setupComplete: true,
  workspace,
  defaultAgentId: 'codex',
  defaultModel: 'gpt-4o',
  fullTrustConfirmed: true,
  preInjectPrompt: '',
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
  revision: 1,
  p2pMode: 'chat',
  groupReplyMode: 'chat',
  mentionPolicy: 'always'
});

const makeBinding = (overrides: Partial<GroupBinding> = {}): GroupBinding => ({
  schemaVersion: 1,
  id: 'binding_1',
  revision: 2,
  channelBotId: 'channel_bot_1',
  externalChatId: 'oc_chat_1',
  state: 'staged',
  oncall: false,
  agentOverride: { mode: 'inherit' },
  workspaceOverride: { mode: 'inherit' },
  modelOverride: { mode: 'inherit' },
  reasoningOverride: { mode: 'inherit' },
  rolePolicyOverride: { mode: 'inherit' },
  routingOverride: { groupReplyMode: { mode: 'inherit' }, mentionPolicy: { mode: 'inherit' } },
  accessOverride: { mode: 'inherit', principalIds: [] },
  groupToolsOverride: { read: 'inherit', discover: 'inherit', send: 'inherit' },
  presentationOverride: inheritPresentationOverride,
  reviewReasons: [],
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  ...overrides
});

const makeRole = (): RoleAssignment => ({
  schemaVersion: 1,
  id: 'role_1',
  revision: 1,
  channelBotId: 'channel_bot_1',
  groupBindingId: 'binding_1',
  principalId: 'principal_alice',
  role: 'can_talk',
  operateScope: 'none',
  actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false },
  state: 'active',
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z'
});

const mockGroups: ManagedGroup[] = [
  {
    key: 'key_project',
    chatId: 'oc_chat_1',
    name: '研发项目群',
    bots: [
      {
        appId: 'cli_dev',
        channelBotId: 'channel_bot_1',
        binding: makeBinding(),
        membership: 'member',
        validity: 'valid',
        applied: true,
        roles: [makeRole()]
      },
      {
        appId: 'cli_review',
        membership: 'unknown',
        validity: 'unknown',
        applied: false,
        roles: []
      }
    ]
  },
  {
    key: 'key_oncall',
    chatId: 'oc_chat_2',
    name: '值班群',
    bots: [
      {
        appId: 'cli_dev',
        channelBotId: 'channel_bot_1',
        membership: 'member',
        validity: 'valid',
        applied: true,
        roles: []
      }
    ]
  }
];

const mockAgents: Agent[] = [
  { id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'ask' },
  { id: 'claude', name: 'Claude Code', protocol: 'pty-cli', permissionMode: 'ask' }
];

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function stubBaseQueries() {
  vi.spyOn(api, 'larkConfig').mockResolvedValue({
    configured: true,
    bots: [makeBot('cli_dev', '开发助手', '/data/dev'), makeBot('cli_review', '评审助手', '/data/review')],
    listeningDisabled: false
  });
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [{ id: 'gpt-4o', name: 'GPT-4o' }], reasoningEfforts: [] });
  vi.spyOn(api, 'syncGroups').mockResolvedValue({ groups: [] });
}

describe('GroupManagement', () => {
  it('列出群聊，并在群详情展示所有已知 Bot 及其继承或覆盖状态', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByRole('heading', { name: '研发项目群' })).toBeTruthy());

    // 两个 Bot 都要展示
    expect(screen.getByText('开发助手')).toBeTruthy();
    expect(screen.getByText('评审助手')).toBeTruthy();

    // 覆盖 / 继承状态
    expect(screen.getByText('已生效')).toBeTruthy();
    expect(screen.getAllByText('继承 Bot 默认').length).toBeGreaterThan(0);
  });

  it('群列表读取失败时展示错误与重试，而不是空列表', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockRejectedValue(new Error('群聊接口暂时不可用'));

    renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
    );

    await waitFor(() => {
      expect(screen.getByText(/加载群列表失败：群聊接口暂时不可用/)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('首次进入自动同步全部 Bot，同步完成前不显示空列表', async () => {
    stubBaseQueries();
    const listSpy = vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    let finishSync!: () => void;
    const pending = new Promise<void>(resolve => { finishSync = resolve; });
    const syncSpy = vi.spyOn(api, 'syncGroups').mockImplementation(async () => {
      await pending;
      return { groups: mockGroups };
    });
    renderWithClient(
      <StrictMode>
        <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
      </StrictMode>
    );

    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith('cli_dev'));
    expect(screen.getByText('正在同步飞书群聊…')).toBeTruthy();
    expect(screen.queryByText('暂未发现任何飞书群聊')).toBeNull();
    listSpy.mockResolvedValue({ groups: mockGroups });
    finishSync();

    await waitFor(() => expect(screen.getByText('研发项目群')).toBeTruthy());
    expect(syncSpy.mock.calls).toEqual([['cli_dev'], ['cli_review']]);
  });

  it('自动同步后仍为空时保留手动重试，不循环同步', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const syncSpy = vi.spyOn(api, 'syncGroups').mockResolvedValue({ groups: [] });

    renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
    );

    await waitFor(() => expect(screen.getByText('暂未发现任何飞书群聊')).toBeTruthy());
    expect(syncSpy.mock.calls).toEqual([['cli_dev'], ['cli_review']]);
    await user.click(screen.getByRole('button', { name: /立即同步群聊/ }));
    /*
      必须同步**全部**已配置 Bot。只同步当前那个有死结：第二个 Bot 还没出现在
      群列表里，用户就选不到它，也就永远同步不了它。
    */
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith('cli_dev'));
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith('cli_review'));
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(4));
  });

  it('已有群列表在后台自动同步期间保持可见', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const syncSpy = vi.spyOn(api, 'syncGroups').mockReturnValue(new Promise(() => {}));
    renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
    );
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith('cli_dev'));
    expect(screen.getByText('研发项目群')).toBeTruthy();
    expect((screen.getByRole('button', { name: '同步群聊' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('未配置 Bot 时不自动同步', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: false, bots: [], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
    );
    await waitFor(() => expect(screen.getByText('暂未发现任何飞书群聊')).toBeTruthy());
    expect(api.syncGroups).not.toHaveBeenCalled();
  });

  it('已有缓存配置时 StrictMode 重复挂载也只同步各 Bot 一次', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['lark-config'], {
      configured: true,
      bots: [makeBot('cli_dev', '开发助手', '/data/dev'), makeBot('cli_review', '评审助手', '/data/review')],
      listeningDisabled: false
    });
    render(
      <QueryClientProvider client={client}>
        <StrictMode>
          <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
        </StrictMode>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByText('暂未发现任何飞书群聊')).toBeTruthy());
    expect(vi.mocked(api.syncGroups).mock.calls).toEqual([['cli_dev'], ['cli_review']]);
  });

  it('同步期间新增 Bot 时只补同步新增项', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const config = { configured: true, bots: [makeBot('cli_dev', '开发助手', '/data/dev')], listeningDisabled: false };
    vi.spyOn(api, 'larkConfig').mockResolvedValue(config);
    let finishSync!: () => void;
    const pending = new Promise<void>(resolve => { finishSync = resolve; });
    const syncSpy = vi.spyOn(api, 'syncGroups').mockImplementation(async () => { await pending; return { groups: [] }; });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['lark-config'], config);
    render(
      <QueryClientProvider client={client}>
        <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith('cli_dev'));
    await act(async () => {
      client.setQueryData(['lark-config'], { ...config, bots: [...config.bots, makeBot('cli_review', '评审助手', '/data/review')] });
    });
    finishSync();
    await waitFor(() => expect(screen.getByText('暂未发现任何飞书群聊')).toBeTruthy());
    expect(syncSpy.mock.calls).toEqual([['cli_dev'], ['cli_review']]);
  });

  it('同步完成后重新读取群列表，不被较早的空列表响应覆盖', async () => {
    stubBaseQueries();
    let finishOldRead!: (value: { groups: ManagedGroup[] }) => void;
    const oldRead = new Promise<{ groups: ManagedGroup[] }>(resolve => { finishOldRead = resolve; });
    vi.spyOn(api, 'managementGroups').mockReturnValueOnce(oldRead).mockResolvedValue({ groups: mockGroups });
    renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />
    );
    await waitFor(() => expect(screen.getByText('研发项目群')).toBeTruthy());
    await act(async () => { finishOldRead({ groups: [] }); });
    expect(screen.getByText('研发项目群')).toBeTruthy();
    expect(screen.queryByText('暂未发现任何飞书群聊')).toBeNull();
  });

  it('切换目录为本群单独设置后保存，patch 带 workspaceOverride 与 expectedRevision', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        selectedAppId="cli_dev"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    // 工作目录切成本群单独设置
    const workspaceRadios = screen.getAllByRole('radio', { name: '本群单独设置' });
    // [0] Agent, [1] workspace
    await user.click(workspaceRadios[1]);

    const dirInput = screen.getByPlaceholderText('例如 /data/projects/oncall');
    await typeInto(user, dirInput, '/data/projects/oncall');

    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        'cli_dev',
        'oc_chat_1',
        expect.objectContaining({
          expectedRevision: 2,
          patch: expect.objectContaining({
            workspaceOverride: { mode: 'set', value: '/data/projects/oncall' }
          })
        })
      );
    });
  });

  it('清空模型与继承是不同状态，清空提交 mode:clear', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        selectedAppId="cli_dev"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    await user.click(screen.getByRole('radio', { name: /使用 Agent 默认/ }));
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        'cli_dev',
        'oc_chat_1',
        expect.objectContaining({
          patch: expect.objectContaining({ modelOverride: { mode: 'clear' } })
        })
      );
    });
  });

  it('群级呈现覆盖可在高级区改，并按逐字段结构提交', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        selectedAppId="cli_dev"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());
    await user.click(screen.getByRole('button', { name: /群工具与值班设置/ }));

    await user.selectOptions(screen.getByLabelText('完成时只贴表情、不发结果卡'), 'on');
    await user.selectOptions(screen.getByLabelText('中间进展静默'), 'on');
    await user.selectOptions(screen.getByLabelText('群卡片 @ 发起人'), 'off');
    await user.selectOptions(screen.getByLabelText('Trace 阶段上限'), 'set');
    await user.clear(screen.getByLabelText('本群 Trace 阶段上限值'));
    await typeInto(user, screen.getByLabelText('本群 Trace 阶段上限值'), '4');

    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        'cli_dev',
        'oc_chat_1',
        expect.objectContaining({
          patch: expect.objectContaining({
            presentationOverride: {
              structuredAskCards: { mode: 'inherit' },
              groupCardMention: { mode: 'set', value: false },
              pushIntervalMs: { mode: 'inherit' },
              traceLimit: { mode: 'set', value: 4 },
              hideTraceOnComplete: { mode: 'inherit' },
              completionReactionOnly: { mode: 'set', value: true },
              silentProgress: { mode: 'set', value: true }
            }
          })
        })
      );
    });
  });

  it('呈现数字项填不合法时挡住保存并说明原因，而不是悄悄退回继承', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        selectedAppId="cli_dev"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());
    await user.click(screen.getByRole('button', { name: /群工具与值班设置/ }));
    await user.selectOptions(screen.getByLabelText('推送间隔'), 'set');
    await user.clear(screen.getByLabelText('本群推送间隔毫秒'));
    await typeInto(user, screen.getByLabelText('本群推送间隔毫秒'), '100');

    expect(screen.getByText('本群推送间隔要填 500-20000 之间的整数。')).toBeTruthy();
    expect((screen.getByRole('button', { name: /保存配置/ }) as HTMLButtonElement).disabled).toBe(true);

    await user.clear(screen.getByLabelText('本群推送间隔毫秒'));
    await typeInto(user, screen.getByLabelText('本群推送间隔毫秒'), '800');
    await user.click(screen.getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith('cli_dev', 'oc_chat_1', expect.objectContaining({
        patch: expect.objectContaining({
          presentationOverride: expect.objectContaining({ pushIntervalMs: { mode: 'set', value: 800 } })
        })
      }));
    });
  });

  it('撤销成员授权与行为字段在同一次事务提交', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    vi.spyOn(api, 'groupMembers').mockResolvedValue({ members: [] });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        selectedAppId="cli_dev"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    // 展开角色授权区
    await user.click(screen.getByRole('button', { name: /成员使用与操作授权/ }));
    expect(screen.getByText('principal_alice')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '撤销授权' }));
    expect(screen.getByText(/更新授权：role_1 -> revoked/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        'cli_dev',
        'oc_chat_1',
        expect.objectContaining({
          roleChanges: [
            { kind: 'update', id: 'role_1', expectedRevision: 1, patch: { state: 'revoked' } }
          ]
        })
      );
    });
  });

  it('保存冲突返回 409 时展示冲突并保留草稿', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    vi.spyOn(api, 'updateGroupBotBinding').mockRejectedValue(
      new ApiError('群绑定版本已过期', 'REVISION_CONFLICT', 409, { revision: 3 })
    );

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        selectedAppId="cli_dev"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    await user.click(screen.getByRole('radio', { name: /使用 Agent 默认/ }));
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(screen.getByText(/别人刚改过这个群的设置/)).toBeTruthy();
      expect(screen.getByText(/群绑定版本已过期/)).toBeTruthy();
    });

    // 草稿仍在（清空选项仍被选中，保存按钮仍可用）
    expect((screen.getByRole('radio', { name: /使用 Agent 默认/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('button', { name: '保存配置' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('切换正在编辑的 Bot 时保留另一个 Bot 的草稿', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });

    renderWithClient(
      <GroupManagement
        selectedChatId="oc_chat_1"
        selectedAppId="cli_dev"
        onSelectGroup={() => {}}
        onNavigateToBot={() => {}}
        agents={mockAgents}
      />
    );

    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    await user.click(screen.getByRole('radio', { name: /使用 Agent 默认/ }));
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();

    // 切到另一个 Bot
    const configButtons = screen.getAllByRole('button', { name: '配置' });
    await user.click(configButtons[0]);
    await waitFor(() => expect(screen.getByText(/研发项目群 \/ 评审助手/)).toBeTruthy());
    expect(screen.getByText(/已保存/)).toBeTruthy();

    // 切回原 Bot，草稿仍在
    await user.click(screen.getAllByRole('button', { name: '配置' })[0]);
    await waitFor(() => expect(screen.getByText(/研发项目群 \/ 开发助手/)).toBeTruthy());
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
  });
});

/*
  控制器复核提出的五点，逐条守一次。每条对应一个真实会出错的场景，
  不是把已有断言换个说法再写一遍。
*/
describe('GroupManagement 访问范围、角色边界与跨租户隔离', () => {
  it('访问范围可选继承/全员/指定成员/停用，指定成员从 members API 取 principal 并进 patch', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    vi.spyOn(api, 'groupMembers').mockResolvedValue({
      members: [
        { principalId: 'principal_alice', openId: 'ou_alice', name: '爱丽丝' },
        { principalId: 'principal_bob', openId: 'ou_bob', name: '鲍勃' }
      ]
    });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    const accessSelect = screen.getByLabelText('访问范围') as HTMLSelectElement;
    // 四档都必须在，且 oncall / 角色不能替代它。
    const optionValues = [...accessSelect.options].map(o => o.value);
    expect(optionValues).toEqual(expect.arrayContaining(['inherit', 'all_chat_members', 'allowlist', 'owner_only', 'disabled']));

    await user.selectOptions(accessSelect, 'allowlist');
    // 空名单要明说保存会被拒，而不是让用户提交后才知道。
    expect(screen.getByText(/名单为空时保存会被拒绝/)).toBeTruthy();

    // principal 来自 members API，用户看到的是人名不是不透明 ID。
    await waitFor(() => expect(screen.getByLabelText('添加群成员')).toBeTruthy());
    await user.selectOptions(screen.getByLabelText('添加群成员'), 'principal_bob');
    expect(screen.getByText('鲍勃')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith('cli_dev', 'oc_chat_1', expect.objectContaining({
        patch: expect.objectContaining({ accessOverride: { mode: 'allowlist', principalIds: ['principal_bob'] } })
      }));
    });
  });

  it('切回非 allowlist 时不再发送 principalIds', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    vi.spyOn(api, 'groupMembers').mockResolvedValue({ members: [{ principalId: 'principal_alice', openId: 'ou_alice', name: '爱丽丝' }] });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    const accessSelect = screen.getByLabelText('访问范围');
    await user.selectOptions(accessSelect, 'allowlist');
    await waitFor(() => expect(screen.getByLabelText('添加群成员')).toBeTruthy());
    await user.selectOptions(screen.getByLabelText('添加群成员'), 'principal_alice');
    // 又改主意，改成全员可用：名单不能跟着一起提交上去。
    await user.selectOptions(accessSelect, 'all_chat_members');

    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith('cli_dev', 'oc_chat_1', expect.objectContaining({
        patch: expect.objectContaining({ accessOverride: { mode: 'all_chat_members', principalIds: [] } })
      }));
    });
  });

  it('群角色编辑器不提供 admin 与 bot_runs，只到本群范围', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    vi.spyOn(api, 'groupMembers').mockResolvedValue({ members: [{ principalId: 'principal_alice', openId: 'ou_alice', name: '爱丽丝' }] });

    renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());
    await user.click(screen.getByRole('button', { name: /成员使用与操作授权/ }));

    const kindSelect = screen.getByLabelText('权限') as HTMLSelectElement;
    // admin 是跨群授权，从「配置这一个群」里授出去会溢出到别的群。
    expect([...kindSelect.options].map(o => o.value)).toEqual(['can_talk', 'can_operate']);

    await user.selectOptions(kindSelect, 'can_operate');
    const scopeSelect = screen.getByLabelText('范围') as HTMLSelectElement;
    // bot_runs 会让这个人能操作该 Bot 在所有群里的任务，同样溢出。
    expect([...scopeSelect.options].map(o => o.value)).toEqual(['own_runs', 'group_runs']);
  });

  it('新增角色提交 can_operate 时带本群范围，不带 bot_runs', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    vi.spyOn(api, 'groupMembers').mockResolvedValue({ members: [{ principalId: 'principal_bob', openId: 'ou_bob', name: '鲍勃' }] });
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0].bots[0]);

    renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());
    await user.click(screen.getByRole('button', { name: /成员使用与操作授权/ }));

    await waitFor(() => expect(screen.getByLabelText('成员')).toBeTruthy());
    await user.selectOptions(screen.getByLabelText('成员'), 'principal_bob');
    await user.selectOptions(screen.getByLabelText('权限'), 'can_operate');
    await user.selectOptions(screen.getByLabelText('范围'), 'group_runs');
    await user.click(screen.getByRole('button', { name: /添加/ }));

    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith('cli_dev', 'oc_chat_1', expect.objectContaining({
        roleChanges: [{
          kind: 'create',
          principalId: 'principal_bob',
          role: 'can_operate',
          operateScope: 'group_runs',
          actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false }
        }]
      }));
    });
  });

  it('跨租户同 chatId 的两个群按 appId 收窄，不落到首项', async () => {
    stubBaseQueries();
    // 同一个 chatId 在两个租户下各有一份，服务端用不同的 key 区分。
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [
      { key: 'tenant_a:oc_dup', chatId: 'oc_dup', name: '租户 A 的群', bots: [{ appId: 'cli_dev', membership: 'member', validity: 'valid', applied: true, roles: [] }] },
      { key: 'tenant_b:oc_dup', chatId: 'oc_dup', name: '租户 B 的群', bots: [{ appId: 'cli_review', membership: 'member', validity: 'valid', applied: true, roles: [] }] }
    ] });

    renderWithClient(
      <GroupManagement selectedChatId="oc_dup" selectedAppId="cli_review" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );

    // 选中的必须是含 cli_review 的那一个（租户 B），不是列表首项。
    await waitFor(() => expect(screen.getByRole('heading', { name: '租户 B 的群' })).toBeTruthy());
    expect(screen.queryByRole('heading', { name: '租户 A 的群' })).toBeNull();
  });

  it('effective 未解析时说「按现有默认行为」，不谎称某个具体模式已生效', async () => {
    stubBaseQueries();
    // 服务端没解析出群级取值：value 缺失、source 为 unconfigured。
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [{
      key: 'k_legacy',
      chatId: 'oc_legacy',
      name: '遗留行为群',
      bots: [{
        appId: 'cli_dev',
        membership: 'member',
        validity: 'valid',
        applied: true,
        roles: [],
        effective: {
          agent: { value: undefined, source: 'unconfigured' },
          workspace: { value: undefined, source: 'unconfigured' },
          model: { value: undefined, source: 'unconfigured' },
          reasoningEffort: { value: undefined, source: 'unconfigured' },
          rolePolicyRef: { value: undefined, source: 'unconfigured' },
          routing: {
            groupReplyMode: { value: undefined, source: 'unconfigured' },
            mentionPolicy: { value: undefined, source: 'unconfigured' }
          },
          access: { mode: 'owner_only', principalIds: [], source: 'bot_default' },
          groupTools: {
            read: { allowed: false, source: 'bot_default', requested: false },
            discover: { allowed: false, source: 'bot_default', requested: false },
            send: { allowed: false, source: 'bot_default', requested: false }
          },
          talkGrant: 'owner_only',
          explanations: []
        } as never
      }]
    }] });

    renderWithClient(
      <GroupManagement selectedChatId="oc_legacy" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    // 「当前生效」两行都必须说现有默认行为，不能显示 chat / chat-topic / always。
    const effectiveNotes = screen.getAllByText('当前生效：按现有默认行为');
    expect(effectiveNotes.length).toBe(2);
    expect(screen.queryByText('当前生效：chat-topic')).toBeNull();
    expect(screen.queryByText('当前生效：always')).toBeNull();
  });
});

/*
  响应式与布局纪律。

  验收要求「桌面 list/detail、窄屏单列、无横向溢出、无嵌套弹窗」。这几条在 jsdom
  里量不到真实像素，所以断言的是产生这些行为的类名契约与 DOM 结构——它们是
  Playwright 视觉验收之前的第一道防线，不是替代品。
*/
describe('GroupManagement 布局与响应式', () => {
  it('桌面 list/detail 两栏，窄屏各自单列：选中群后列表让位给详情', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const { container } = renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByRole('heading', { name: '研发项目群' })).toBeTruthy());

    const aside = container.querySelector('aside')!;
    const main = container.querySelector('main')!;
    // 选中了群：窄屏只显示详情（列表 hidden），md 以上两栏并存。
    expect(aside.className).toContain('hidden');
    expect(aside.className).toContain('md:flex');
    expect(main.className).toContain('flex');
    // 窄屏必须有回列表的路，否则用户进了详情就出不来。
    expect(screen.getByRole('button', { name: /返回群聊列表/ })).toBeTruthy();
  });

  it('未选中群时窄屏显示列表，详情区不抢占', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const { container } = renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText('暂未发现任何飞书群聊')).toBeTruthy());

    const aside = container.querySelector('aside')!;
    const main = container.querySelector('main')!;
    expect(aside.className).not.toContain('hidden');
    expect(main.className).toContain('hidden md:flex');
  });

  it('编辑器在页面内展开，不是叠在群列表上的第二层弹窗', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());
    // 群内 Bot 编辑器不得是 dialog：验收明写「不做嵌套弹窗」。
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('可滚动区不产生横向溢出：主区只允许纵向滚动', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const { container } = renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/正在配置/)).toBeTruthy());

    const main = container.querySelector('main')!;
    expect(main.className).toContain('overflow-y-auto');
    expect(main.className).not.toContain('overflow-x-auto');
    // 群列表与详情的容器都不得出现 overflow-x-scroll / w-max 这类横向逃逸写法。
    for (const node of container.querySelectorAll('div,aside,main,section')) {
      expect(node.className).not.toMatch(/overflow-x-(auto|scroll)|\bw-max\b/);
    }
  });
});

describe('GroupManagement 同步与选中的真实行为', () => {
  it('某个 Bot 同步失败时点名它，成功的部分仍然刷新可见', async () => {
    stubBaseQueries();
    const listSpy = vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    const syncSpy = vi.spyOn(api, 'syncGroups').mockImplementation(async (appId: string) => {
      if (appId === 'cli_review') throw new Error('凭据已失效');
      listSpy.mockResolvedValue({ groups: mockGroups });
      return { groups: mockGroups };
    });

    renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    // 一个失败不该让另一个也不跑。
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(2));
    // 结果要点名是哪个 Bot 失败，不能笼统说「同步失败」。
    await waitFor(() => expect(screen.getByText(/评审助手：凭据已失效/)).toBeTruthy());
    expect(screen.getByText(/1 个机器人同步成功，1 个失败/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('研发项目群')).toBeTruthy());
  });

  it('群内切换 Bot 会更新 URL，刷新后仍停在这个 Bot', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    const onSelectGroup = vi.fn();

    renderWithClient(
      <GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={onSelectGroup} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    await waitFor(() => expect(screen.getByText(/研发项目群 \/ 开发助手/)).toBeTruthy());

    // 切到群里的另一个 Bot：必须带 appId 写进 URL，否则刷新后落回第一个。
    await user.click(screen.getByRole('button', { name: '配置' }));
    expect(onSelectGroup).toHaveBeenCalledWith('oc_chat_1', 'cli_review');
  });

  it('没有选中群时不自动选首项，窄屏才退得回列表', async () => {
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });

    renderWithClient(
      <GroupManagement onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/>
    );
    // 列表里有群，但详情区是空态，不是自动选中的第一个群。
    await waitFor(() => expect(screen.getByText('未选择群聊')).toBeTruthy());
    expect(screen.queryByRole('heading', { name: '研发项目群' })).toBeNull();
  });
});

/*
  保存请求在飞的时候切换对象 / 继续编辑。

  回调若读闭包里的 draftKey，A 的成功会去清 B 的草稿、A 的 409 会贴到 B 的编辑器上。
  用真实 deferred promise 把请求停在半空，断言落在「回调执行时当前对象已经不是提交
  对象」这一刻。
*/
describe('GroupManagement 保存期间切换对象与继续编辑', () => {
  /** 受控选择：真实 App 靠 URL 驱动，这里用一层 state 复现同样的切换。 */
  function Harness() {
    const [sel, setSel] = useState<{ chatId: string; appId?: string }>({ chatId: 'oc_chat_1', appId: 'cli_dev' });
    return <GroupManagement
      selectedChatId={sel.chatId}
      selectedAppId={sel.appId}
      onSelectGroup={(chatId, appId) => setSel({ chatId, appId })}
      onNavigateToBot={() => {}}
      agents={mockAgents}
    />;
  }

  it('保存 A 群期间切到 B 群：A 成功不清 B 的草稿', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    let resolveSave!: (value: ManagedGroup['bots'][number]) => void;
    vi.spyOn(api, 'updateGroupBotBinding').mockImplementation(
      () => new Promise<ManagedGroup['bots'][number]>(resolve => { resolveSave = resolve; })
    );

    renderWithClient(<Harness/>);
    await waitFor(() => expect(screen.getByText(/研发项目群 \/ 开发助手/)).toBeTruthy());

    // 改 A 群并提交，请求停在半空。
    await user.click(screen.getByRole('radio', { name: '使用 Agent 默认' }));
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    // 切到值班群，给它也留一份草稿。
    await user.click(screen.getByRole('button', { name: /值班群/ }));
    await waitFor(() => expect(screen.getByText(/值班群 \/ 开发助手/)).toBeTruthy());
    await user.click(screen.getByRole('radio', { name: '使用 Agent 默认' }));
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();

    // A 群的请求这时才回来。
    resolveSave({ ...mockGroups[0].bots[0], binding: makeBinding({ revision: 3, modelOverride: { mode: 'clear' } }) });

    // 值班群的草稿必须原样还在——它从来没有被提交过。
    await waitFor(() => expect(screen.getByText(/值班群 \/ 开发助手/)).toBeTruthy());
    expect((screen.getByRole('radio', { name: '使用 Agent 默认' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/有未保存的修改/)).toBeTruthy();
  });

  it('保存 A 群期间切到 B 群：A 的 409 不贴到 B 的编辑器上', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    let rejectSave!: (reason: unknown) => void;
    vi.spyOn(api, 'updateGroupBotBinding').mockImplementation(
      () => new Promise<ManagedGroup['bots'][number]>((_resolve, reject) => { rejectSave = reject; })
    );

    renderWithClient(<Harness/>);
    await waitFor(() => expect(screen.getByText(/研发项目群 \/ 开发助手/)).toBeTruthy());
    await user.click(screen.getByRole('radio', { name: '使用 Agent 默认' }));
    await user.click(screen.getByRole('button', { name: '保存配置' }));

    await user.click(screen.getByRole('button', { name: /值班群/ }));
    await waitFor(() => expect(screen.getByText(/值班群 \/ 开发助手/)).toBeTruthy());

    rejectSave(new ApiError('群绑定版本已过期', 'REVISION_CONFLICT', 409, { revision: 3 }));

    // 值班群上不该出现冲突提示；冲突属于研发项目群。
    await waitFor(() => expect(screen.getByText(/值班群 \/ 开发助手/)).toBeTruthy());
    expect(screen.queryByText(/别人刚改过这个群的设置/)).toBeNull();

    // 切回去才看得到，草稿也还在。
    await user.click(screen.getByRole('button', { name: /研发项目群/ }));
    await waitFor(() => expect(screen.getByText(/别人刚改过这个群的设置/)).toBeTruthy());
    expect((screen.getByRole('radio', { name: '使用 Agent 默认' }) as HTMLInputElement).checked).toBe(true);
  });

  it('保存期间继续编辑同一个群：新改动保留，基准换成刚保存的版本', async () => {
    const user = userEvent.setup();
    stubBaseQueries();
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
    vi.spyOn(api, 'groupMembers').mockResolvedValue({ members: [{ principalId: 'principal_alice', openId: 'ou_alice', name: 'Alice' }], hasMore: false });
    let resolveFirst!: (value: ManagedGroup['bots'][number]) => void;
    const saveSpy = vi.spyOn(api, 'updateGroupBotBinding').mockImplementationOnce(
      () => new Promise<ManagedGroup['bots'][number]>(resolve => { resolveFirst = resolve; })
    );

    renderWithClient(<Harness/>);
    await waitFor(() => expect(screen.getByText(/研发项目群 \/ 开发助手/)).toBeTruthy());

    await user.click(screen.getByRole('radio', { name: '使用 Agent 默认' }));
    await user.click(screen.getByRole('button', { name: /成员使用与操作授权/ }));
    await user.selectOptions(await screen.findByRole('combobox', { name: '成员' }), 'principal_alice');
    await user.click(screen.getByRole('button', { name: '添加' }));
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith('cli_dev', 'oc_chat_1', expect.objectContaining({ expectedRevision: 2 })));

    // 请求还没回来，用户继续改（本群单独开 oncall）。
    await user.click(screen.getByRole('button', { name: /群工具与值班设置/ }));
    await user.click(screen.getByRole('checkbox', { name: /启用本群 Oncall 模式/ }));

    // 服务端把 revision 推到 3。
    resolveFirst({ ...mockGroups[0].bots[0], binding: makeBinding({ revision: 3, modelOverride: { mode: 'clear' } }) });

    // 等待期间改的东西不能被抹掉。
    await waitFor(() => expect(screen.getByText(/有未保存的修改/)).toBeTruthy());
    expect((screen.getByRole('checkbox', { name: /启用本群 Oncall 模式/ }) as HTMLInputElement).checked).toBe(true);

    // 再存一次：expectedRevision 必须是 3，不是 2。
    saveSpy.mockResolvedValueOnce({ ...mockGroups[0].bots[0], binding: makeBinding({ revision: 4 }) });
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveSpy).toHaveBeenLastCalledWith('cli_dev', 'oc_chat_1', expect.objectContaining({
      expectedRevision: 3,
      roleChanges: undefined,
      patch: expect.objectContaining({ oncall: true })
    })));
  });

  describe('接话方式（参与强度）', () => {
    const overview = (participation: CollaborationOverview['snapshot']['settings']['participation'], inheritParticipation: boolean): CollaborationOverview => ({
      snapshot: { scope: { appId: 'cli_dev', chatId: 'oc_chat_1' }, contextRevision: 1,
        settings: { scope: { appId: 'cli_dev', chatId: 'oc_chat_1' }, revision: 5, participation, inheritParticipation, instructions: '', notificationsPaused: false,
          maxProactivePerHour: 6, retentionDays: 30, policyVersion: 'v1', updatedAt: '2026-09-18T00:00:00.000Z' },
        observations: [], followups: [], mandates: [] },
      followups: [], mandates: [], decisions: [], actions: [], activities: [], feedback: []
    });

    it('一个选项同时改写本群唤醒方式覆盖和参与模式，选后立即生效', async () => {
      const user = userEvent.setup();
      stubBaseQueries();
      vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
      vi.spyOn(collaborationApi, 'getOverview').mockResolvedValue(overview('off', true));
      const saveBinding = vi.spyOn(api, 'updateGroupBotBinding').mockResolvedValue(mockGroups[0]!.bots[0]!);
      const updateSettings = vi.spyOn(collaborationApi, 'updateSettings').mockResolvedValue({ settings: overview('selective', false).snapshot.settings });
      renderWithClient(<GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />);
      const level = await screen.findByRole('combobox', { name: '接话方式' }) as HTMLSelectElement;
      await waitFor(() => expect(level.disabled).toBe(false));
      expect(level.value).toBe('inherit');
      expect(screen.getByRole('option', { name: '跟随 Bot 默认（只在 @ 时）' })).toBeTruthy();
      await user.selectOptions(level, 'selective');
      await waitFor(() => expect(updateSettings).toHaveBeenCalledWith('cli_dev', 'oc_chat_1', { expectedRevision: 5, participation: 'selective' }));
      expect(saveBinding).toHaveBeenCalledWith('cli_dev', 'oc_chat_1', { expectedRevision: 2,
        patch: { routingOverride: { groupReplyMode: { mode: 'inherit' }, mentionPolicy: { mode: 'set', value: 'topic' } } } });
      expect(saveBinding.mock.invocationCallOrder[0]).toBeLessThan(updateSettings.mock.invocationCallOrder[0]!);
    });

    it('命中的群名规则给了接话方式时，「跟随」写明跟的是规则；选了不用规则就跟随机器人', async () => {
      vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
      stubBaseQueries();
      const { bots } = await api.larkConfig();
      vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, listeningDisabled: false, bots: bots.map(bot => ({ ...bot, groupRules: [{ id: 'duty', name: '值班群', match: '*', enabled: true, participation: 'selective' as const }] })) });
      const status = (choice?: 'own') => ({ external: { state: 'internal' as const, denied: false }, rule: { rule: { id: 'duty', name: '值班群' },
        fields: [{ field: 'participation' as const, source: choice ? 'bot' as const : 'rule' as const, inRule: true as const, ...(choice ? { choice } : {}) }] } });
      const read = vi.spyOn(collaborationApi, 'getOverview').mockResolvedValue({ ...overview('selective', true), groupStatus: status() });
      const ui = () => renderWithClient(<GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />);
      const view = ui();
      expect(await screen.findByRole('option', { name: '跟随群名规则「值班群」（按需）' })).toBeTruthy();
      expect((screen.getByRole('combobox', { name: '接话方式' }) as HTMLSelectElement).value).toBe('inherit');
      view.unmount();
      read.mockResolvedValue({ ...overview('off', true), groupStatus: status('own') });
      ui();
      await waitFor(() => expect((screen.getByRole('combobox', { name: '接话方式' }) as HTMLSelectElement).value).toBe('inherit'));
      expect(screen.getByRole('option', { name: '跟随 Bot 默认（只在 @ 时）' })).toBeTruthy();
    });

    it('本群还有没保存的修改时先不让切换', async () => {
      const user = userEvent.setup();
      stubBaseQueries();
      vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
      vi.spyOn(collaborationApi, 'getOverview').mockResolvedValue(overview('off', true));
      renderWithClient(<GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents} />);
      const level = await screen.findByRole('combobox', { name: '接话方式' }) as HTMLSelectElement;
      await waitFor(() => expect(level.disabled).toBe(false));
      await user.click(screen.getByRole('button', { name: /群工具与值班设置/ }));
      await user.click(screen.getByRole('checkbox', { name: /启用本群 Oncall 模式/ }));
      expect(level.disabled).toBe(true);
      expect(screen.getByText(/先保存或放弃本群的其他修改，再切换接话方式/)).toBeTruthy();
    });

    it('第二写已提交但响应丢失时，回读达到目标就报告成功且不提供多余重试', async () => {
      const user = userEvent.setup();
      stubBaseQueries();
      const groups = structuredClone(mockGroups);
      let current = overview('off', false);
      vi.spyOn(api, 'managementGroups').mockImplementation(async () => ({ groups }));
      vi.spyOn(collaborationApi, 'getOverview').mockImplementation(async () => current);
      vi.spyOn(api, 'updateGroupBotBinding').mockImplementation(async (_app, _chat, request) => {
        const bot = groups[0]!.bots[0]!;
        bot.binding = { ...bot.binding!, routingOverride: request.patch.routingOverride!, revision: bot.binding!.revision + 1 };
        bot.effective = resolveGroupEffectiveConfig(undefined, bot.binding);
        return bot;
      });
      const updateSettings = vi.spyOn(collaborationApi, 'updateSettings').mockImplementation(async (_app, _chat, body) => {
        const { expectedRevision, ...patch } = body;
        expect(expectedRevision).toBe(current.snapshot.settings.revision);
        current = { ...current, snapshot: { ...current.snapshot, settings: { ...current.snapshot.settings, ...patch, revision: expectedRevision + 1 } } };
        throw new TypeError('Failed to fetch');
      });
      renderWithClient(<><GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/><ToastViewport/></>);
      const level = await screen.findByRole('combobox', { name: '接话方式' }) as HTMLSelectElement;
      await waitFor(() => expect(level.disabled).toBe(false));
      await user.selectOptions(level, 'eager');
      await waitFor(() => expect(level.value).toBe('eager'));
      await waitFor(() => expect(toastStore.getSnapshot().find(item => item.key === 'level-cli_dev-oc_chat_1')).toBeTruthy());

      const toast = toastStore.getSnapshot().find(item => item.key === 'level-cli_dev-oc_chat_1')!;
      expect(toast.kind).toBe('success');
      expect(toast.title).toBe('接话方式已更新');
      expect(toast.description).toContain('积极');
      expect(toast.description).not.toContain('参与模式未保存');
      expect(toast.description).not.toContain('目标档位尚未完整生效');
      expect(toast.action).toBeUndefined();
      expect(updateSettings).toHaveBeenCalledOnce();
      expect(await screen.findByText('接话方式已更新')).toBeTruthy();
    });

    it('第二写结果未知且回读失败时不谎称已经确认部分未保存', async () => {
      const user = userEvent.setup();
      stubBaseQueries();
      const groups = structuredClone(mockGroups);
      let current = overview('off', false);
      let failReads = false;
      vi.spyOn(api, 'managementGroups').mockImplementation(async () => {
        if (failReads) throw new Error('readback failed');
        return { groups };
      });
      vi.spyOn(collaborationApi, 'getOverview').mockImplementation(async () => {
        if (failReads) throw new Error('readback failed');
        return current;
      });
      vi.spyOn(api, 'updateGroupBotBinding').mockImplementation(async (_app, _chat, request) => {
        const bot = groups[0]!.bots[0]!;
        bot.binding = { ...bot.binding!, routingOverride: request.patch.routingOverride!, revision: bot.binding!.revision + 1 };
        bot.effective = resolveGroupEffectiveConfig(undefined, bot.binding);
        return bot;
      });
      const updateSettings = vi.spyOn(collaborationApi, 'updateSettings').mockImplementation(async () => {
        failReads = true;
        throw new TypeError('Failed to fetch');
      });
      renderWithClient(<><GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/><ToastViewport/></>);
      const level = await screen.findByRole('combobox', { name: '接话方式' }) as HTMLSelectElement;
      await waitFor(() => expect(level.disabled).toBe(false));
      await user.selectOptions(level, 'eager');

      expect(await screen.findByText('接话方式保存结果待核对')).toBeTruthy();
      expect(screen.getByText(/参与模式的保存结果未知/)).toBeTruthy();
      expect(screen.queryByText(/参与模式未保存/)).toBeNull();
      expect(updateSettings).toHaveBeenCalledOnce();
      expect(current.snapshot.settings.participation).toBe('off');
    });

    it('首写成功而第二写冲突时说明部分保存、回读实际档位，并由用户基于新 revision 重试', async () => {
      const user = userEvent.setup();
      stubBaseQueries();
      const groups = structuredClone(mockGroups);
      let current = overview('off', false);
      vi.spyOn(api, 'managementGroups').mockImplementation(async () => ({ groups }));
      vi.spyOn(collaborationApi, 'getOverview').mockImplementation(async () => current);
      const saveBinding = vi.spyOn(api, 'updateGroupBotBinding').mockImplementation(async (_app, _chat, request) => {
        const bot = groups[0]!.bots[0]!;
        const previous = bot.binding!;
        bot.binding = { ...previous, routingOverride: request.patch.routingOverride!, revision: previous.revision + 1 };
        bot.effective = resolveGroupEffectiveConfig(undefined, bot.binding);
        return bot;
      });
      let settingsCalls = 0;
      const updateSettings = vi.spyOn(collaborationApi, 'updateSettings').mockImplementation(async (_app, _chat, body) => {
        settingsCalls += 1;
        if (settingsCalls === 1) {
          current = { ...current, snapshot: { ...current.snapshot, settings: { ...current.snapshot.settings, revision: 6, instructions: 'another editor' } } };
          throw new ApiError('stale collaboration revision', 'COLLABORATION_REVISION_CONFLICT', 409);
        }
        const { expectedRevision: _expected, ...patch } = body;
        const settings = { ...current.snapshot.settings, ...patch, revision: 7 };
        current = { ...current, snapshot: { ...current.snapshot, settings } };
        return { settings };
      });
      renderWithClient(<><GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/><ToastViewport/></>);
      const level = await screen.findByRole('combobox', { name: '接话方式' }) as HTMLSelectElement;
      await waitFor(() => expect(level.disabled).toBe(false));
      await user.selectOptions(level, 'eager');
      expect(await screen.findByText('接话方式只保存了一部分')).toBeTruthy();
      expect(screen.getByText(/群级唤醒方式已保存，参与模式未保存/)).toBeTruthy();
      expect(screen.getByText(/回读后的实际接话方式：话题内免 @/)).toBeTruthy();
      await waitFor(() => expect(level.value).toBe('topic'));
      expect(groups[0]!.bots[0]!.binding!.routingOverride.mentionPolicy).toEqual({ mode: 'set', value: 'topic' });
      await user.click(screen.getByRole('button', { name: '基于最新版本重试' }));
      await waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));
      expect(updateSettings.mock.calls[1]?.[2]).toEqual({ expectedRevision: 6, participation: 'eager' });
      expect(saveBinding).toHaveBeenCalledOnce();
      expect(current.snapshot.settings.instructions).toBe('another editor');
      expect(await screen.findByText('接话方式已更新')).toBeTruthy();
    });

    it.each(['routing', 'participation'] as const)('%s 失败且没有已确认首写时不误报部分成功', async failedStage => {
      const user = userEvent.setup();
      stubBaseQueries();
      const groups = structuredClone(mockGroups);
      if (failedStage === 'participation') groups[0]!.bots[0]!.binding = makeBinding({ routingOverride: { groupReplyMode: { mode: 'inherit' }, mentionPolicy: { mode: 'set', value: 'topic' } } });
      vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups });
      vi.spyOn(collaborationApi, 'getOverview').mockResolvedValue(overview('off', false));
      const saveBinding = vi.spyOn(api, 'updateGroupBotBinding').mockRejectedValue(new Error('routing failed'));
      const updateSettings = vi.spyOn(collaborationApi, 'updateSettings').mockRejectedValue(new Error('participation failed'));
      renderWithClient(<><GroupManagement selectedChatId="oc_chat_1" selectedAppId="cli_dev" onSelectGroup={() => {}} onNavigateToBot={() => {}} agents={mockAgents}/><ToastViewport/></>);
      const level = await screen.findByRole('combobox', { name: '接话方式' }) as HTMLSelectElement;
      await waitFor(() => expect(level.disabled).toBe(false));
      await user.selectOptions(level, 'eager');
      expect(await screen.findByText('接话方式没有改成')).toBeTruthy();
      expect(screen.queryByText('接话方式只保存了一部分')).toBeNull();
      if (failedStage === 'routing') expect(updateSettings).not.toHaveBeenCalled();
      else expect(saveBinding).not.toHaveBeenCalled();
    });
  });

  describe('通用协作面板集成', () => {
    const collabOverview = (appId: string, chatId: string): CollaborationOverview => ({
      snapshot: {
        scope: { appId, chatId },
        contextRevision: 1,
        settings: {
          scope: { appId, chatId },
          revision: 1,
          participation: 'off',
          inheritParticipation: false,
          instructions: '',
          notificationsPaused: false,
          maxProactivePerHour: 6,
          retentionDays: 30,
          policyVersion: 'v1',
          updatedAt: '2026-09-18T00:00:00.000Z'
        },
        observations: [],
        followups: [],
        mandates: []
      },
      followups: [],
      mandates: [],
      decisions: [],
      actions: [],
      activities: [],
      feedback: []
    });

    it('选中群后按群 + Bot scope 请求协作数据，403 显示错误而不是空白', async () => {
      stubBaseQueries();
      vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
      const getOverview = vi
        .spyOn(collaborationApi, 'getOverview')
        .mockRejectedValue(new ApiError('forbidden', 'FORBIDDEN', 403));

      renderWithClient(
        <GroupManagement
          selectedChatId="oc_chat_1"
          selectedAppId="cli_dev"
          onSelectGroup={() => {}}
          onNavigateToBot={() => {}}
          agents={mockAgents}
        />
      );

      await waitFor(() => expect(getOverview).toHaveBeenCalledWith('cli_dev', 'oc_chat_1'));
      expect(await screen.findByText(/权限不足/)).toBeTruthy();
      expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    });

    it('切换群后协作面板按新 scope 重新请求，不串旧群草稿', async () => {
      stubBaseQueries();
      vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: mockGroups });
      const getOverview = vi
        .spyOn(collaborationApi, 'getOverview')
        .mockImplementation(async (appId, chatId) => collabOverview(appId, chatId));

      const props = {
        selectedChatId: 'oc_chat_1',
        selectedAppId: 'cli_dev',
        onSelectGroup: () => {},
        onNavigateToBot: () => {},
        agents: mockAgents
      };
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
      });
      const { rerender } = render(
        <QueryClientProvider client={client}><GroupManagement {...props} /></QueryClientProvider>
      );

      await waitFor(() => expect(getOverview).toHaveBeenCalledWith('cli_dev', 'oc_chat_1'));

      // 父层切换群（URL 状态变化）后重渲染，面板必须按新 scope 请求。
      rerender(
        <QueryClientProvider client={client}>
          <GroupManagement {...props} selectedChatId="oc_chat_2" selectedAppId="cli_dev" />
        </QueryClientProvider>
      );
      await waitFor(() => expect(getOverview).toHaveBeenCalledWith('cli_dev', 'oc_chat_2'));
    });
  });
});
