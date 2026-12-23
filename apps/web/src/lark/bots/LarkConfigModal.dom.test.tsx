// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentModelSettingsApi, api, ApiError, type Agent, type LarkBotConfig, type LarkConfig } from '../../api';
import { LarkConfigModal } from './LarkConfigModal';

// user.type 每个字符都会让整个向导重渲染一次；这里的输入不依赖逐键行为，点击聚焦后一次粘贴写入。
async function typeInto(user: ReturnType<typeof userEvent.setup>, element: Element, text: string) {
  await user.click(element);
  await user.paste(text);
}

const agents: Agent[] = [
  { id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'ask' },
  { id: 'claude', name: 'Claude', protocol: 'acp', permissionMode: 'ask' }
];

const bot: LarkBotConfig = {
  configured: true,
  appId: 'cli_test',
  name: '测试机器人',
  tabLabel: '测试机器人',
  setupComplete: false,
  fullTrustConfirmed: false,
  workspace: '/repo',
  preInjectPrompt: '',
  listening: false,
  activeListening: false,
  groupToolsEnabled: false,
  groupToolsAllowSend: false,
  pushIntervalMs: 1_000,
  traceLimit: 50,
  hideTraceOnComplete: true,
  allowedUsers: [],
  allowedEmails: [],
  allowedBots: [],
  peerBotsAllowed: true,
  highRiskAllowedUsers: [],
  highRiskAllowedEmails: [],
  highRiskPattern: 'rm\\b',
  riskControlMode: 'off'
};

const collection = (overrides: Partial<LarkBotConfig> = {}): LarkConfig => ({
  configured: true,
  bots: [{ ...bot, ...overrides }],
  listeningDisabled: false
});

function renderModal(config: LarkConfig = collection(), source: 'acp' | 'cli' | 'agent' | import('../../api').AgentModelsResult = 'acp', target?: import('../../lib/app-route').LarkSetupTarget, field?: string, onClose: () => void = () => {}) {
  vi.spyOn(api, 'larkConfig').mockResolvedValue(config);
  if (!vi.isMockFunction(api.larkAppCreationSetup)) vi.spyOn(api, 'larkAppCreationSetup').mockResolvedValue({ setup: null });
  vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
  vi.spyOn(api, 'agentModels').mockResolvedValue(typeof source === 'object' ? source : { models: [], reasoningEfforts: [], source });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} target={target} field={field} onClose={onClose}/></QueryClientProvider>);
  return client;
}

afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); });

describe('LarkConfigModal revision conflicts', () => {
  it.each(['lark', 'agent', 'hook'] as const)('keeps the %s draft tied to its original revision after a cache refresh', async stage => {
    const user = userEvent.setup();
    const initial = collection({ revision: 1, setupComplete: true, fullTrustConfirmed: true, defaultAgentId: 'codex' });
    const client = renderModal(initial);
    const save = vi.spyOn(api, 'saveLarkConfig').mockRejectedValue(new ApiError('此 Bot 已被修改', 'LARK_CONFIG_REVISION_CONFLICT', 409));
    const install = vi.spyOn(api, 'installLarkHook').mockRejectedValue(new ApiError('此 Bot 已被修改', 'LARK_CONFIG_REVISION_CONFLICT', 409));
    vi.spyOn(api, 'larkHookStatus').mockResolvedValue({ agentId: 'codex', supported: true, installed: false, writable: true, trustRequired: false });
    await screen.findByDisplayValue('/repo');
    if (stage !== 'lark') await user.click(screen.getByRole('button', { name: /选择 Agent 并启用/ }));
    const field = screen.getByRole('textbox', { name: stage === 'lark' ? '默认工作区' : /预注入 Prompt/ });
    await user.clear(field); await typeInto(user, field, '/my-draft');
    if (stage === 'hook') await user.selectOptions(screen.getByRole('combobox', { name: '风险控制' }), 'enforced');
    await act(async () => client.setQueryData(['lark-config'], collection({ ...initial.bots[0], revision: 2, workspace: '/new-server', preInjectPrompt: 'new server prompt' })));
    await user.click(await screen.findByRole('button', { name: stage === 'hook' ? '配置拦截 Hook' : stage === 'lark' ? '下一步' : '完成配置' }));
    if (stage === 'hook') {
      await waitFor(() => expect(install).toHaveBeenCalledWith('cli_test', 'rm\\b', 1, expect.objectContaining({ defaultAgentId: 'codex', workspace: '/repo' })));
      expect(save).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0]![0]).toMatchObject({ expectedRevision: 1 });
    }
    expect((field as HTMLInputElement).value).toBe('/my-draft');
    if (stage !== 'hook') expect(install).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: '加载最新配置并放弃草稿' })).toBeTruthy();
  });

  it('reloads explicitly after a conflict and saves against the reloaded revision', async () => {
    const user = userEvent.setup();
    renderModal(collection({ revision: 1, setupComplete: true }));
    const save = vi.spyOn(api, 'saveLarkConfig')
      .mockRejectedValueOnce(new ApiError('此 Bot 已被修改', 'LARK_CONFIG_REVISION_CONFLICT', 409))
      .mockResolvedValueOnce(collection({ revision: 3, workspace: '/latest', setupComplete: true }));
    const field = await screen.findByRole('textbox', { name: '默认工作区' });
    await user.clear(field); await typeInto(user, field, '/draft');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    const reload = await screen.findByRole('button', { name: '加载最新配置并放弃草稿' });
    vi.mocked(api.larkConfig).mockResolvedValue(collection({ revision: 2, workspace: '/latest', setupComplete: true }));
    await user.click(reload);
    await waitFor(() => expect((field as HTMLInputElement).value).toBe('/latest'));
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ expectedRevision: 2, workspace: '/latest' });
  });

  it('keeps the revision unchanged while preparing hooks between connection and final save', async () => {
    const user = userEvent.setup();
    let server = collection({ revision: 5, setupComplete: true, fullTrustConfirmed: true, defaultAgentId: 'codex' });
    renderModal(server);
    vi.mocked(api.larkConfig).mockImplementation(async () => server);
    const status = { agentId: 'codex', supported: true, installed: false, writable: true, trustRequired: false };
    vi.spyOn(api, 'larkHookStatus').mockImplementation(async () => ({ ...status }));
    const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async input => {
      expect(input.expectedRevision).toBe(server.bots[0]!.revision);
      server = collection({ ...server.bots[0], revision: server.bots[0]!.revision! + 1 });
      return server;
    });
    const install = vi.spyOn(api, 'installLarkHook').mockImplementation(async (_appId, _pattern, expectedRevision) => {
      expect(expectedRevision).toBe(6);
      status.installed = true;
      return { ...status };
    });
    await screen.findByDisplayValue('/repo');
    await user.click(await screen.findByRole('button', { name: '下一步' }));
    await user.selectOptions(await screen.findByRole('combobox', { name: '风险控制' }), 'enforced');
    await user.click(await screen.findByRole('button', { name: '配置拦截 Hook' }));
    await waitFor(() => expect(install).toHaveBeenCalledOnce());
    const complete = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(complete.disabled).toBe(false));
    await user.click(complete);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls.map(([input]) => input.expectedRevision)).toEqual([5, 6]);
  });
});

describe('LarkConfigModal risk control', () => {
  it('configures the required Lark capabilities without making it another save gate', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: false, bots: [], listeningDisabled: false });
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
    vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ appId: 'cli_auto', setupComplete: false }));
    const startedAt = '2026-08-30T00:00:00.000Z';
    const start = vi.spyOn(api, 'startLarkOpenPlatformSetup').mockResolvedValue({
      id: 'job-ui', appId: 'cli_auto', status: 'waiting_for_scan', createdAt: startedAt, updatedAt: startedAt,
      qrDataUrl: 'data:image/png;base64,qr'
    });
    vi.spyOn(api, 'larkOpenPlatformSetupJob').mockResolvedValue({
      id: 'job-ui', appId: 'cli_auto', status: 'completed', createdAt: startedAt, updatedAt: startedAt,
      accountName: '测试账号', tenantName: '测试企业',
      result: { status: 'ready', scopeCount: 16, eventCount: 1, callbackCount: 1, versionId: 'version-ui' },
      slashCommands: 'skipped_credentials'
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} onClose={() => {}}/></QueryClientProvider>);

    await typeInto(user, await screen.findByPlaceholderText('cli_xxx'), 'cli_auto');
    await typeInto(user, screen.getByPlaceholderText('输入 App Secret'), 'secret');
    await user.click(screen.getByRole('button', { name: '自动配置' }));

    expect(start).toHaveBeenCalledWith('cli_auto', false);
    expect(await screen.findByText(/已为 测试账号 · 测试企业 完成配置并发布/)).toBeTruthy();
    expect(screen.getByText('16 项权限')).toBeTruthy();
    expect(screen.getByText('1 个事件')).toBeTruthy();
    expect(screen.getByText('1 个回调')).toBeTruthy();
    expect(screen.getByText('版本 version-ui')).toBeTruthy();
    expect(screen.getByText(/原生斜杠命令菜单未同步：上次同步时未找到该应用凭据/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await screen.findByText('默认 Agent');
    expect(screen.getAllByText(/原生斜杠命令菜单未同步：上次同步时未找到该应用凭据/)).toHaveLength(1);
  });

  it('retries a failed setup with the cached account unless account switching is explicit', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: false, bots: [], listeningDisabled: false });
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
    const startedAt = '2026-08-30T00:00:00.000Z';
    const start = vi.spyOn(api, 'startLarkOpenPlatformSetup').mockResolvedValue({
      id: 'job-retry', appId: 'cli_auto', status: 'failed', createdAt: startedAt, updatedAt: startedAt, error: '发布失败'
    });
    vi.spyOn(api, 'larkOpenPlatformSetupJob').mockResolvedValue({
      id: 'job-retry', appId: 'cli_auto', status: 'failed', createdAt: startedAt, updatedAt: startedAt, error: '发布失败'
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} onClose={() => {}}/></QueryClientProvider>);

    await typeInto(user, await screen.findByPlaceholderText('cli_xxx'), 'cli_auto');
    await user.click(screen.getByRole('button', { name: '自动配置' }));
    expect(await screen.findByText('发布失败')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '重试' }));
    await user.click(screen.getByRole('button', { name: '更换账号' }));
    expect(start.mock.calls).toEqual([
      ['cli_auto', false],
      ['cli_auto', false],
      ['cli_auto', true]
    ]);
  });

  it('enables listening by default for a new bot and saves it with the single full-trust confirmation', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: false, bots: [], listeningDisabled: false });
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
    const save = vi.spyOn(api, 'saveLarkConfig')
      .mockResolvedValueOnce(collection())
      .mockResolvedValueOnce(collection({ defaultAgentId: 'codex', fullTrustConfirmed: true, listening: true, activeListening: true, setupComplete: true }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} onClose={onClose}/></QueryClientProvider>);

    await typeInto(user, await screen.findByPlaceholderText('cli_xxx'), 'cli_test');
    await typeInto(user, screen.getByPlaceholderText('输入 App Secret'), 'secret');
    await user.click(screen.getByRole('button', { name: '下一步' }));

    const listeningSwitch = await screen.findByRole('switch', { name: '监听飞书消息' });
    expect(listeningSwitch.getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('checkbox', { name: /确认飞书任务以 full-trust 运行/ }));
    await user.click(screen.getByRole('button', { name: '完成配置' }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[0]?.[0]).not.toHaveProperty('listening');
    expect(save.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      stage: 'agent',
      originalAppId: 'cli_test',
      defaultAgentId: 'codex',
      fullTrustConfirmed: true,
      listening: true
    }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows one three-state selector and configures the hook before enforced mode can be saved', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkHookStatus').mockResolvedValue({ agentId: 'codex', supported: true, installed: false, writable: true, trustRequired: false, reason: '尚未安装' });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', fullTrustConfirmed: true, setupComplete: true, riskControlMode: 'guidance' }));
    const install = vi.spyOn(api, 'installLarkHook').mockImplementation(async () => {
      const ready = { agentId: 'codex', supported: true, installed: true, writable: true, trustRequired: false };
      vi.mocked(api.larkHookStatus).mockResolvedValue(ready);
      return ready;
    });
    renderModal();

    const selector = await screen.findByRole('combobox', { name: '风险控制' });
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['关闭', '约束提示', '强制拦截']);
    expect(screen.queryByText('软门禁')).toBeNull();
    expect(screen.queryByText('硬门禁')).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    await user.click(screen.getByRole('checkbox', { name: /确认飞书任务以 full-trust 运行/ }));
    await user.click(screen.getByRole('switch', { name: '监听飞书消息' }));

    await user.selectOptions(selector, 'guidance');
    expect(screen.getByText(/此模式不安装或启用工具调用拦截/)).toBeTruthy();
    await user.selectOptions(selector, 'enforced');
    expect(await screen.findByText('尚未安装')).toBeTruthy();
    const submit = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    await user.click(screen.getByRole('button', { name: '配置拦截 Hook' }));
    await waitFor(() => expect(install).toHaveBeenCalledWith('cli_test', 'rm\\b', 1, { workspace: '/repo', defaultAgentId: 'codex', fallbackAgentId: '', defaultAgentWeights: [] }));
    expect(save).not.toHaveBeenCalled();
    expect((selector as HTMLSelectElement).value).toBe('enforced');
    await waitFor(() => expect(submit.disabled).toBe(false));
  });

  it('prepares an unsaved workspace from the connection step without saving or downgrading the bot', async () => {
    const user = userEvent.setup();
    renderModal(collection({ revision: 4, setupComplete: true, fullTrustConfirmed: true, defaultAgentId: 'codex', riskControlMode: 'enforced' }));
    vi.spyOn(api, 'larkHookStatus').mockResolvedValue({ agentId: 'codex', supported: true, installed: false, writable: true, trustRequired: false });
    const save = vi.spyOn(api, 'saveLarkConfig');
    const install = vi.spyOn(api, 'installLarkHook').mockRejectedValue(new ApiError('工作区不可写', 'HOOK_NOT_WRITABLE', 403));
    const workspace = await screen.findByDisplayValue('/repo');
    await user.clear(workspace); await typeInto(user, workspace, '/unsaved-workspace');
    await user.click(await screen.findByRole('button', { name: '配置拦截 Hook' }));
    await waitFor(() => expect(install).toHaveBeenCalledWith('cli_test', 'rm\\b', 4, { workspace: '/unsaved-workspace', defaultAgentId: 'codex', fallbackAgentId: '', defaultAgentWeights: [] }));
    expect(save).not.toHaveBeenCalled();
    expect(await screen.findByText('工作区不可写')).toBeTruthy();
    expect((workspace as HTMLInputElement).value).toBe('/unsaved-workspace');
    expect(screen.queryByRole('button', { name: '加载最新配置并放弃草稿' })).toBeNull();
  });

  it('keeps enforced completion disabled until an installed Codex hook is natively trusted', async () => {
    let trusted = false;
    vi.spyOn(api, 'larkHookStatus').mockImplementation(async () => ({ agentId: 'codex', supported: true, installed: true, writable: true, nativeReady: trusted, trustRequired: !trusted, reason: trusted ? undefined : '请在 /hooks 审核 Dutydeck Hook' }));
    const install = vi.spyOn(api, 'installLarkHook');
    renderModal(collection({ defaultAgentId: 'codex', fullTrustConfirmed: true, riskControlMode: 'enforced' }));
    expect(await screen.findByText('请在 /hooks 审核 Dutydeck Hook')).toBeTruthy();
    expect((screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement).disabled).toBe(true);
    trusted = true;
    await userEvent.click(screen.getByRole('button', { name: '重新检查 Hook' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement).disabled).toBe(false));
    expect(install).not.toHaveBeenCalled();
  });

  it('does not lock Agent selection and checks the newly selected Agent hook', async () => {
    const user = userEvent.setup();
    const hookStatus = vi.spyOn(api, 'larkHookStatus').mockImplementation(async (_appId, agentId) => ({
      agentId,
      supported: true,
      installed: agentId === 'codex',
      writable: true,
      trustRequired: false,
      ...(agentId === 'claude' ? { reason: 'Claude Hook 尚未安装' } : {})
    }));
    renderModal(collection({ defaultAgentId: 'codex', fullTrustConfirmed: true, setupComplete: true, riskControlMode: 'enforced' }));

    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    expect(await screen.findByText(/已为 codex 配置/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Codex' }));
    await user.click(screen.getByRole('option', { name: 'Claude' }));

    await waitFor(() => expect(hookStatus).toHaveBeenCalledWith('cli_test', 'claude', '/repo'));
    expect(await screen.findByText('Claude Hook 尚未安装')).toBeTruthy();
    expect(screen.getByRole('button', { name: '配置拦截 Hook' })).toBeTruthy();
  });
});

/*
  🔒 凭据只写不读的回归守卫。

  这不是覆盖率练习：App Secret 一旦回填明文，任何能看到这块屏幕的人（肩窥、
  截图、录屏、共享会议）就拿到了机器人的完整凭据。而「留空 = 保持不变」一旦
  失守，编辑一次工作区就会把 appSecret: '' 覆盖进后端，机器人当场失联。
  两条都必须在 DOM 与请求体两端各钉一颗钉子。
*/
describe('LarkConfigModal 凭据边界', () => {
  it('opens the credential step for a bot with an unavailable secret and requires a replacement', async () => {
    const user = userEvent.setup();
    renderModal(collection({ credentialUnavailable: true, revision: 5 }));
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ revision: 6 }));
    const field = await screen.findByPlaceholderText('输入 App Secret');
    const next = screen.getByRole('button', { name: '下一步' });
    expect((next as HTMLButtonElement).disabled).toBe(true);
    await typeInto(user, field, 'replacement');
    await user.click(next);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ originalAppId: 'cli_test', appSecret: 'replacement', expectedRevision: 5 })));
  });

  it('never rehydrates a stored App Secret into the input', async () => {
    // setupComplete 决定落在哪一步；App Secret 只在第 1 步渲染。
    renderModal(collection({ appId: 'cli_test', setupComplete: true }));
    const secret = await screen.findByPlaceholderText('已保存') as HTMLInputElement;
    // 已有 bot：占位符表明后端存着一份，输入框本身必须是空的、且不可见读。
    expect(secret.value).toBe('');
    expect(secret.type).toBe('password');
    expect(screen.queryByDisplayValue(/secret/i)).toBeNull();
  });

  it('omits the appSecret key entirely when the field is left blank', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ appId: 'cli_test', setupComplete: true }));

    await screen.findByPlaceholderText('已保存');
    await user.click(screen.getByRole('button', { name: '下一步' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const payload = save.mock.calls[0]![0];
    // 留空 = 保持不变：键根本不进请求体，而不是送一个空串把后端的凭据抹掉。
    expect(payload).not.toHaveProperty('appSecret');
    expect(JSON.stringify(payload)).not.toContain('appSecret');
  });
});

describe('LarkConfigModal 邮箱名单继承', () => {
  it('keeps a mixed ordinary name/email allowlist when saving another connection setting', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({
      setupComplete: true,
      allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }],
      allowedEmails: ['legacy@example.com']
    }));

    const workspace = await screen.findByDisplayValue('/repo');
    await user.clear(workspace);
    await typeInto(user, workspace, '/updated-repo');
    await user.click(screen.getByRole('button', { name: '下一步' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const payload = save.mock.calls[0]![0];
    expect(payload).not.toHaveProperty('allowedUserNames');
    expect(payload).not.toHaveProperty('allowedEmails');
  });

  it('keeps high-risk emails when risk control is off and agent settings are saved', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true, defaultAgentId: 'codex', fullTrustConfirmed: true }));
    renderModal(collection({
      setupComplete: true,
      defaultAgentId: 'codex',
      fullTrustConfirmed: true,
      highRiskAllowedEmails: ['high-risk@example.com'],
      riskControlMode: 'off'
    }));

    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await user.click(await screen.findByRole('button', { name: '完成配置' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const payload = save.mock.calls[0]![0];
    expect(payload).not.toHaveProperty('highRiskAllowedUserNames');
    expect(payload).not.toHaveProperty('highRiskAllowedEmails');
  });
});

describe('LarkConfigModal 模态外壳契约', () => {
  it('portals the wizard to document.body instead of rendering it in place', async () => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue(collection());
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const { container } = render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} onClose={() => {}}/></QueryClientProvider>);

    expect(await screen.findByRole('dialog', { name: '绑定飞书 Bot' })).toBeTruthy();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeTruthy();
  });

  it('keeps the wizard open on Escape while a save is in flight', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: false, bots: [], listeningDisabled: false });
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
    // 永不 resolve：把向导钉在「验证中」这一帧。
    vi.spyOn(api, 'saveLarkConfig').mockImplementation(() => new Promise(() => {}));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} onClose={onClose}/></QueryClientProvider>);

    await typeInto(user, await screen.findByPlaceholderText('cli_xxx'), 'cli_test');
    await typeInto(user, screen.getByPlaceholderText('输入 App Secret'), 'secret');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await screen.findByRole('button', { name: '验证中' });

    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '绑定飞书 Bot' })).toBeTruthy();
  });

  it('lets Escape dismiss only the confirmation while the wizard stays open', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    vi.spyOn(api, 'larkConfig').mockResolvedValue(collection({ appId: 'cli_test', setupComplete: false }));
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} onClose={onClose}/></QueryClientProvider>);

    // 草稿未完成 → 关闭请求先弹确认框，而不是直接丢弃。
    await user.click(await screen.findByRole('button', { name: '关闭' }));
    expect(await screen.findByText('稍后再完成配置？')).toBeTruthy();

    // 一次 Escape 只关最上面一层：确认框收起，向导与填了一半的表单必须还在。
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('稍后再完成配置？')).toBeNull());
    expect(screen.getByRole('dialog', { name: '更新飞书 Bot：测试机器人' })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('正则语法错误通过 aria-describedby 关联到输入框，读屏能听到「为什么」无效', async () => {
    /*
      守的是「只有 aria-invalid、没有 aria-describedby」这种半吊子错误提示。

      迁移中一度把错误行手写在 Field 外面（为了塞一个 AlertTriangle 图标），
      结果 Field 不知道有错，textarea 的 aria-describedby 恒为 null：读屏用户
      听得到「无效」，却永远听不到原因。而这里的原因偏偏不可推测——
      「正则语法错误」和「灾难性回溯」（见 high-risk-pattern.test.ts）是两种
      完全不同的修法，猜不出来。图标是眼睛的锚点，不该以牺牲读屏为代价。
    */
    const user = userEvent.setup();
    renderModal(collection({ defaultAgentId: 'codex', fullTrustConfirmed: true, setupComplete: true, riskControlMode: 'guidance' }));

    // 风险控制在第 2 步；setupComplete 的 bot 默认停在第 1 步。
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    const pattern = await screen.findByRole('textbox', { name: /高危操作正则表达式/ });
    await user.clear(pattern);
    await typeInto(user, pattern, '(unclosed');

    await waitFor(() => expect(pattern.getAttribute('aria-invalid')).toBe('true'));
    const describedBy = pattern.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const description = document.getElementById(describedBy!);
    expect(description?.textContent).toContain('语法错误');
    // 错误文本必须即时播报，否则用户改到一半不知道已经修好了没有。
    expect(description?.getAttribute('role')).toBe('alert');
  });

  /*
    activeListening 只是「listener.start() 没抛异常」这一个标记：它不等待 WebSocket
    握手，断连后也不会被置回。所以文案上限是「监听已启动」，不能说「长连接已连接」，
    也不能在本实例未开启监听或本次启动禁用监听时还显示成功态。
  */
  describe('监听状态文案不宣称连接健康', () => {
    const ready = { defaultAgentId: 'codex', fullTrustConfirmed: true, setupComplete: true } as Partial<LarkBotConfig>;

    // 监听开关在第 2 步；setupComplete 的 bot 默认停在第 1 步（同上一条用例的走法）。
    const openStepTwo = async () => {
      await userEvent.setup().click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
      return screen.findByRole('switch', { name: '监听飞书消息' });
    };

    it('监听已启动时说「监听已启动，可到飞书发送消息」，不说长连接已连接', async () => {
      renderModal(collection({ ...ready, listening: true, activeListening: true }));
      await openStepTwo();
      expect(screen.getByText('监听已启动，可到飞书发送消息')).toBeTruthy();
      for (const lie of ['长连接已连接', '长连接', '已验证']) {
        expect(document.body.textContent).not.toContain(lie);
      }
    });

    it('本实例未开启监听时不出现成功态文案，Bot 标签也不点亮监听圆点', async () => {
      renderModal(collection({ ...ready, listening: false, activeListening: false }));
      await openStepTwo();
      expect(screen.getByText('保持关闭，仅保存机器人配置')).toBeTruthy();
      expect(document.body.textContent).not.toContain('监听已启动');
      expect(document.body.querySelector('[title="监听已启动"]')).toBeNull();
    });

    /*
      这一条是回归的核心：本次启动禁用监听时，服务端不会 sync，任何 Bot 都收不到消息，
      但 activeListening 仍可能是上一次 sync 留下的 true。此前 Bot 标签只判
      `bot.activeListening` 就点亮成功圆点，等于在整体禁用监听时谎报可用。
    */
    it('本次启动禁用监听时，即使 activeListening 为真也不点亮成功圆点', async () => {
      renderModal({ ...collection({ ...ready, listening: true, activeListening: true }), listeningDisabled: true });
      await openStepTwo();
      expect(screen.getByText(/本次启动已通过 --no-lark-listen 禁用/)).toBeTruthy();
      expect(document.body.querySelector('[title="监听已启动"]')).toBeNull();
      expect(document.body.textContent).not.toContain('监听已启动，可到飞书发送消息');
    });
  });
});


describe('LarkConfigModal metadata-free ACP proof', () => {
  it('creates a new bot with default ask after ACP proof without model enumeration', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: false, bots: [], listeningDisabled: false });
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], protocol: 'acp' });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', permissionMode: 'ask' }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><LarkConfigModal agents={[{ ...agents[0]!, protocol: 'auto', remoteApproval: true }]} onClose={() => {}}/></QueryClientProvider>);
    await typeInto(user, await screen.findByPlaceholderText('cli_xxx'), 'cli_test');
    await typeInto(user, screen.getByPlaceholderText('输入 App Secret'), 'fixture-secret');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    const submit = await screen.findByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(screen.queryByRole('checkbox', { name: /确认飞书任务以 full-trust 运行/ })).toBeNull();
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ stage: 'agent', permissionMode: 'ask', fullTrustConfirmed: false });
  });

  it.each(['ask', 'approve-reads'] as const)('saves %s with verified protocol and no model metadata', async permissionMode => {
    const user = userEvent.setup();
    renderModal(collection({ defaultAgentId: 'codex', permissionMode, setupComplete: true }), { models: [], reasoningEfforts: [], protocol: 'acp' });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ permissionMode, setupComplete: true }));
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    const submit = await screen.findByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ permissionMode, fullTrustConfirmed: false })));
  });
});

describe('LarkConfigModal ask permission posture', () => {
  it.each([
    ['ask', '飞书逐项确认'],
    ['approve-reads', '只读自动放行']
  ] as const)('saves %s without a full-trust confirmation for an ACP Agent', async (permissionMode, optionLabel) => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', permissionMode, setupComplete: true }));
    renderModal();
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');
    await user.click(screen.getByRole('button', { name: /完全信任：自动执行操作/ }));
    await user.click(await screen.findByRole('option', { name: new RegExp(optionLabel) }));
    expect(screen.queryByRole('checkbox', { name: /确认飞书任务以 full-trust 运行/ })).toBeNull();
    const submit = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ permissionMode, fullTrustConfirmed: false })));
  });

  it('does not allow ask to save when the selected Agent is not ACP', async () => {
    const user = userEvent.setup();
    renderModal(collection(), 'cli');
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');
    await user.click(screen.getByRole('button', { name: /完全信任：自动执行操作/ }));
    await user.click(await screen.findByRole('option', { name: /飞书逐项确认/ }));
    expect(await screen.findByText(/当前 Agent 尚未确认支持 ACP/)).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement).disabled).toBe(true));
  });
});


describe('LarkConfigModal new-bot default permission', () => {
  const approvalAgents: Agent[] = [
    { id: 'claude-code', name: 'Claude 终端', protocol: 'pty-cli', permissionMode: 'ask', remoteApproval: true },
    { id: 'codex', name: 'Codex 终端', protocol: 'pty-cli', permissionMode: 'ask', remoteApproval: false }
  ];
  const renderWith = (config: LarkConfig) => {
    vi.spyOn(api, 'larkConfig').mockResolvedValue(config);
    vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'cli' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(<QueryClientProvider client={client}><LarkConfigModal agents={approvalAgents} onClose={() => {}}/></QueryClientProvider>);
  };

  it('defaults a new bot to ask for a Claude terminal Agent and requires explicit full trust after switching to Codex', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'claude-code', permissionMode: 'ask', setupComplete: true }));
    renderWith(collection());
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    expect(await screen.findByRole('button', { name: /飞书逐项确认：等待批准后执行/ })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /确认飞书任务以 full-trust 运行/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Claude 终端' }));
    await user.click(screen.getByRole('option', { name: 'Codex 终端' }));
    expect(await screen.findByRole('button', { name: /完全信任：自动执行操作/ })).toBeTruthy();
    const submit = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: /完全信任：自动执行操作/ }));
    await user.click(await screen.findByRole('option', { name: /飞书逐项确认/ }));
    expect(await screen.findByText(/工具确认只能在终端里处理/)).toBeTruthy();
    expect(submit.disabled).toBe(true);

    // 手动改过确认方式后，换回 Claude 不再被覆盖。
    await user.click(screen.getByRole('button', { name: 'Codex 终端' }));
    await user.click(screen.getByRole('option', { name: 'Claude 终端' }));
    expect(screen.getByRole('button', { name: /飞书逐项确认：等待批准后执行/ })).toBeTruthy();
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultAgentId: 'claude-code', permissionMode: 'ask', fullTrustConfirmed: false })));
  });

  it('keeps the saved mode of a bot that already has an Agent', async () => {
    const user = userEvent.setup();
    renderWith(collection({ defaultAgentId: 'claude-code', permissionMode: 'full-trust', fullTrustConfirmed: true, setupComplete: true }));
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    expect(await screen.findByRole('button', { name: /完全信任：自动执行操作/ })).toBeTruthy();
  });
});

describe('LarkConfigModal 会话记忆', () => {
  it('普通 Bot 默认关闭记忆，开启后显示下属设置', async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');

    expect((screen.getByRole('switch', { name: '启用会话记忆' }) as HTMLElement).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('switch', { name: '自动提取与整理' })).toBeNull();
    expect(screen.getByText('各群共享同一份记忆，私聊各自独立；仅作为参考内容注入，不授予操作权限。')).toBeTruthy();

    await user.click(screen.getByRole('switch', { name: '启用会话记忆' }));
    expect((screen.getByRole('switch', { name: '自动提取与整理' }) as HTMLElement).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('整理 Agent')).toBeTruthy();
  });

  it('Tag Bot 旧配置缺字段时默认开启记忆', async () => {
    const user = userEvent.setup();
    renderModal(collection({ defaultGroupParticipation: 'selective' }));
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');
    expect((screen.getByRole('switch', { name: '启用会话记忆' }) as HTMLElement).getAttribute('aria-checked')).toBe('true');
  });

  it('群记忆范围：开启记忆后可选，默认各群共用，选每个群各自一份会随保存提交', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
    renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex' }));
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');
    expect(screen.queryByText('群记忆范围')).toBeNull();
    await user.click(screen.getByRole('switch', { name: '启用会话记忆' }));
    expect(screen.getByText('群记忆范围')).toBeTruthy();
    expect(screen.getByText(/各群共用同一份记忆：A 群里记下的内容，B 群也能看到/)).toBeTruthy();
    expect(screen.getByText('同一机器人的各群共享一份、每个私聊各自一份跨会话的长期记忆，并在每轮任务前注入索引')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /各群共用一份（默认）/ }));
    await user.click(await screen.findByRole('option', { name: /每个群各自一份/ }));
    expect(screen.getByText(/各群记忆互不可见：A 群里记下的内容不会出现在 B 群。切换不会迁移或删除已有记忆/)).toBeTruthy();
    // 「启用会话记忆」下的描述随所选范围变化。
    expect(screen.getByText('每个群、每个私聊各自一份跨会话的长期记忆（各群互不可见），并在每轮任务前注入索引')).toBeTruthy();
    expect(screen.queryByText('同一机器人的各群共享一份、每个私聊各自一份跨会话的长期记忆，并在每轮任务前注入索引')).toBeNull();
    const submit = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ memoryEnabled: true, groupMemoryScope: 'per-group' })));
  });

  it('Claude 自带记忆（群聊）：开启记忆后可选，默认继承，选关闭会随保存提交', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
    renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex' }));
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');
    expect(screen.queryByText('Claude 自带记忆（群聊）')).toBeNull();
    await user.click(screen.getByRole('switch', { name: '启用会话记忆' }));
    expect(screen.getByText('Claude 自带记忆（群聊）')).toBeTruthy();
    expect(screen.getByText(/不受上面的群记忆范围约束/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /继承 Claude 自己的设置（默认）/ }));
    await user.click(await screen.findByRole('option', { name: '在群聊里关闭' }));
    expect(screen.getByText(/私聊、定时任务和子会话不受影响/)).toBeTruthy();
    const submit = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ memoryEnabled: true, claudeAutoMemory: 'off' })));
  });

  it('Claude 自带记忆：未改动时按已保存的值提交', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
    renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex', memoryEnabled: true, claudeAutoMemory: 'off' }));
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');
    expect(screen.getByRole('button', { name: /在群聊里关闭/ })).toBeTruthy();
    const submit = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ claudeAutoMemory: 'off' })));
  });

  it('保存时带上四个记忆字段', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
    renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex' }));
    await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
    await screen.findByText('操作确认方式');

    await user.click(screen.getByRole('switch', { name: '启用会话记忆' }));
    await user.click(screen.getByRole('switch', { name: '自动提取与整理' }));
    await user.click(screen.getByRole('button', { name: /沿用机器人默认 Agent/ }));
    await user.click(await screen.findByRole('option', { name: 'Claude' }));
    await typeInto(user, screen.getByPlaceholderText('可选，例如 gpt-4o-mini'), 'gpt-4o-mini');

    await user.click(screen.getByText('可选：分别设置群判定和回复模型'));
    await typeInto(user, screen.getByLabelText('群判定模型'), 'fast');
    await typeInto(user, screen.getByLabelText('群回复模型'), 'quality');
    await user.click(screen.getByText('可选：分别设置群判定和回复模型'));
    expect(screen.getByText('可选：分别设置群判定和回复模型').closest('details')?.open).toBe(false);
    const submit = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      memoryEnabled: true, memoryAutoExtract: false, memoryAgentId: 'claude', memoryModel: 'gpt-4o-mini', decisionModel: 'fast', responseModel: 'quality'
    })));
  });
});

describe('LarkConfigModal explicit selection', () => {
  it('reads the saved creation result after a reload without starting another setup', async () => {
    const read = vi.spyOn(api, 'larkAppCreationSetup').mockResolvedValue({
      setup: { publication: 'published', messageReception: 'unverified', features: { pin: 'unavailable', urgent: 'configured', taskChannel: 'configured' }, slashCommands: 'configured' },
    });
    const start = vi.spyOn(api, 'createLarkApp');
    const configure = vi.spyOn(api, 'startLarkOpenPlatformSetup');
    renderModal(collection(), 'acp', { appId: bot.appId });
    expect(await screen.findByText('应用已发布')).toBeTruthy();
    expect(screen.getByText('接收消息待验证')).toBeTruthy();
    expect(screen.getByText(/卡片置顶 不可用/)).toBeTruthy();
    expect(screen.getByText('卡片加急 权限已配置')).toBeTruthy();
    expect(screen.getByText('飞书任务智能体通道 权限已配置')).toBeTruthy();
    expect(read).toHaveBeenCalledExactlyOnceWith(bot.appId);
    expect(start).not.toHaveBeenCalled();
    expect(configure).not.toHaveBeenCalled();
  });

  it('continues a submitted review directly to Agent settings and preserves the review notice', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    sessionStorage.setItem('dutydeck:lark-app-creation', JSON.stringify({ requestId: id, name: '测试机器人' }));
    const setup = vi.spyOn(api, 'startLarkOpenPlatformSetup');
    const save = vi.spyOn(api, 'saveLarkConfig');
    vi.spyOn(api, 'larkAppCreationJob').mockResolvedValue({ id, name: '测试机器人', appId: bot.appId, botSaved: true, status: 'pending_review', skippedScopes: ['im:message:urgent_app'], retryable: false, createdAt: '2026-09-13T00:00:00Z', updatedAt: '2026-09-13T00:00:00Z' });
    renderModal(collection(), 'acp', 'new');
    await userEvent.click(await screen.findByRole('button', { name: '继续配置已创建的机器人' }));
    await screen.findByText('默认 Agent');
    await screen.findByText('应用已提交发布，正在等待飞书管理员审核。可以先保存 Agent 设置，审核通过后生效。');
    expect(screen.getByText('卡片置顶 待审核')).toBeTruthy();
    expect(screen.getByText(/卡片加急 不可用/)).toBeTruthy();
    expect(screen.queryByText('应用已发布')).toBeNull();
    expect(screen.queryByText(/自动配置尚未完成/)).toBeNull();
    expect(screen.queryByRole('button', { name: '自动配置' })).toBeNull();
    expect(setup).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('returns a partially configured created Bot to connection setup with an explicit warning', async () => {
    const id = '10000000-0000-4000-8000-000000000001';
    sessionStorage.setItem('dutydeck:lark-app-creation', JSON.stringify({ requestId: id, name: '测试机器人' }));
    const save = vi.spyOn(api, 'saveLarkConfig');
    vi.spyOn(api, 'larkAppCreationJob').mockResolvedValue({ id, name: '测试机器人', appId: bot.appId, botSaved: true, status: 'failed', retryable: false, error: '发布未完成', createdAt: '2026-09-13T00:00:00Z', updatedAt: '2026-09-13T00:00:00Z' });
    renderModal(collection(), 'acp', 'new');
    await userEvent.click(await screen.findByRole('button', { name: '继续配置已创建的机器人' }));
    await screen.findByText('应用已创建，自动配置尚未完成。请先点击“自动配置”，或到飞书后台核对权限和发布状态。');
    await waitFor(() => expect((screen.getByLabelText('App ID') as HTMLInputElement).value).toBe(bot.appId));
    expect(screen.queryByRole('switch', { name: '监听飞书消息' })).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('opens the automatically created Bot for Agent setup without copying or submitting its credentials', async () => {
    const user = userEvent.setup();
    const existing = collection({ setupComplete: true });
    const created = { ...bot, appId: 'cli_created', name: '新助手', tabLabel: '新助手' };
    const saved = { ...existing, bots: [...existing.bots, created] };
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(saved);
    const start = vi.spyOn(api, 'createLarkApp').mockImplementation(async input => {
      vi.mocked(api.larkConfig).mockResolvedValue(saved);
      return { id: input.requestId, name: input.name, appId: created.appId, botSaved: true, status: 'completed', retryable: false, slashCommands: 'failed', createdAt: '2026-09-13T00:00:00Z', updatedAt: '2026-09-13T00:00:00Z' };
    });
    vi.spyOn(api, 'larkAppCreationJob').mockImplementation(async id => ({ id, name: '新助手', appId: created.appId, botSaved: true, status: 'completed', retryable: false, slashCommands: 'failed', createdAt: '2026-09-13T00:00:00Z', updatedAt: '2026-09-13T00:00:00Z' }));
    renderModal(existing, 'acp', { appId: bot.appId });
    await screen.findByRole('heading', { name: '更新飞书 Bot：测试机器人' });
    await user.click(screen.getByRole('button', { name: '新增机器人' }));
    await user.clear(screen.getByLabelText('新机器人名称'));
    await typeInto(user, screen.getByLabelText('新机器人名称'), '新助手');
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { name: '更新飞书 Bot：新助手' });
    await screen.findByText('默认 Agent');
    expect(screen.getByText(/原生斜杠命令菜单同步失败/)).toBeTruthy();
    expect(screen.getByText('卡片置顶 未核实')).toBeTruthy();
    expect(screen.getByText('卡片加急 未核实')).toBeTruthy();
    expect(screen.getByText('飞书任务智能体通道 未核实')).toBeTruthy();
    expect(start).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('switch', { name: '监听飞书消息' }).getAttribute('aria-checked')).toBe('true');
    const resultOnly = screen.getByRole('switch', { name: '群里只留结果卡' });
    expect(resultOnly.getAttribute('aria-checked')).toBe('false');
    await user.click(resultOnly);
    expect(resultOnly.getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('checkbox', { name: /确认飞书任务以 full-trust 运行/ }));
    await user.click(screen.getByRole('button', { name: '完成配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ stage: 'agent', originalAppId: 'cli_created', fullTrustConfirmed: true, listening: true, silentProgress: true });
    expect(save.mock.calls[0]![0]).not.toHaveProperty('appSecret');
    expect(save.mock.calls[0]![0]).not.toHaveProperty('completionReactionOnly');
  });

  it.each([false, true])('手动绑定已有应用时，最后一步保存在群里静默过程卡的选择（%s）', async silentProgress => {
    const user = userEvent.setup();
    renderModal({ configured: false, bots: [], listeningDisabled: false }, 'acp', 'new');
    const saved = collection({ revision: 1, defaultAgentId: 'codex', permissionMode: 'ask' });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(saved);
    await typeInto(user, await screen.findByLabelText('App ID'), bot.appId);
    await typeInto(user, screen.getByLabelText('App Secret'), 'fixture-secret');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    const resultOnly = await screen.findByRole('switch', { name: '群里只留结果卡' });
    expect(resultOnly.getAttribute('aria-checked')).toBe('false');
    if (silentProgress) await user.click(resultOnly);
    const finish = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
    await waitFor(() => expect(finish.disabled).toBe(false));
    await user.click(finish);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[0]![0]).not.toHaveProperty('silentProgress');
    expect(save.mock.calls[1]![0]).toMatchObject({ stage: 'agent', originalAppId: bot.appId, expectedRevision: 1, silentProgress });
    expect(save.mock.calls[1]![0]).not.toHaveProperty('completionReactionOnly');
  });

  it('从设置搜索定位已有机器人已开启的结果卡选项', async () => {
    renderModal(collection({ setupComplete: true, silentProgress: true }), 'acp', { appId: bot.appId }, 'silentProgress');
    const resultOnly = await screen.findByRole('switch', { name: '群里只留结果卡' });
    await waitFor(() => expect(resultOnly.getAttribute('aria-checked')).toBe('true'));
    expect(document.activeElement).toBe(resultOnly);
  });

  it('opens and focuses a separate new Bot form when the add button is clicked', async () => {
    const user = userEvent.setup();
    const config = collection({ setupComplete: true });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ ...config, bots: [...config.bots, { ...bot, appId: 'cli_new' }] });
    renderModal(config, 'acp', { appId: bot.appId });
    await waitFor(() => expect((screen.getByLabelText('App ID') as HTMLInputElement).value).toBe(bot.appId));
    await user.click(screen.getByRole('button', { name: /选择 Agent 并启用/ }));
    await user.click(screen.getByRole('button', { name: '新增机器人' }));

    const appId = await screen.findByLabelText('App ID') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('新机器人名称')));
    expect(appId.value).toBe('');
    // 高级设置内还有一条 Web 出口警告 role=status，取回全部状态节点后按文案断言。
    expect(screen.getAllByRole('status').some(el => el.textContent?.includes('正在新增机器人'))).toBe(true);
    expect(screen.getByRole('button', { name: '新增机器人' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: '删除配置' })).toBeNull();
    expect((screen.getByRole('button', { name: /选择 Agent 并启用/ }) as HTMLButtonElement).disabled).toBe(true);
    await typeInto(user, appId, 'cli_new');
    await typeInto(user, screen.getByPlaceholderText('输入 App Secret'), 'new-secret');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0]).toMatchObject({ stage: 'lark', appId: 'cli_new', appSecret: 'new-secret' });
    expect(save.mock.calls[0]?.[0]).not.toHaveProperty('originalAppId');
  });

  it('新增机器人时 Web 地址沿用已有机器人的地址', async () => {
    const user = userEvent.setup();
    const config = collection({ setupComplete: true, webBaseUrl: 'https://dutydeck.example.com' });
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ ...config, bots: [...config.bots, { ...bot, appId: 'cli_new' }] });
    renderModal(config, 'acp', 'new');
    await typeInto(user, await screen.findByLabelText('App ID'), 'cli_new');
    await typeInto(user, screen.getByPlaceholderText('输入 App Secret'), 'new-secret');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0]).toMatchObject({ appId: 'cli_new', webBaseUrl: 'https://dutydeck.example.com' });
  });

  it('答手机打不开 Web 地址时随配置保存这个答案，并收起内网地址提示', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true, webMobileReachable: false }));
    renderModal(collection({ appId: 'cli_test', setupComplete: true, webBaseUrl: 'http://10.0.0.8:4310' }));
    await screen.findByDisplayValue('http://10.0.0.8:4310');
    const reachable = screen.getByRole('switch', { name: '手机能打开这个地址' });
    expect(reachable.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Web 地址只在本机或内网可达/)).toBeTruthy();
    await user.click(reachable);
    expect(reachable.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/Web 地址只在本机或内网可达/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0]).toMatchObject({ webMobileReachable: false });
  });

  it('已答过手机打不开的机器人重新打开时开关保持关闭', async () => {
    renderModal(collection({ appId: 'cli_test', setupComplete: true, webMobileReachable: false }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '手机能打开这个地址' }).getAttribute('aria-checked')).toBe('false'));
  });

  it('focuses the App ID when add is clicked again without discarding the new draft', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true }), 'acp', 'new');
    const appId = await screen.findByLabelText('App ID') as HTMLInputElement;
    await typeInto(user, appId, 'cli_draft');
    await typeInto(user, screen.getByPlaceholderText('输入 App Secret'), 'draft-secret');
    await user.click(screen.getByRole('button', { name: '新增机器人' }));
    await waitFor(() => expect(document.activeElement).toBe(appId));
    expect(appId.value).toBe('cli_draft');
    expect((screen.getByPlaceholderText('输入 App Secret') as HTMLInputElement).value).toBe('draft-secret');
  });

  it('updates the requested third Bot and leaves the first Bot untouched', async () => {
    const user = userEvent.setup();
    const bots = Array.from({ length: 4 }, (_, i) => ({ ...bot, appId: `cli_${i}`, name: `机器人${i}`, tabLabel: `机器人${i}`, setupComplete: true }));
    const config = { configured: true, bots, listeningDisabled: false };
    const before = structuredClone(bots[0]);
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(config);
    renderModal(config, 'acp', { appId: 'cli_2' });
    await screen.findByRole('heading', { name: '更新飞书 Bot：机器人2' });
    await waitFor(() => expect((screen.getByLabelText('App ID') as HTMLInputElement).value).toBe('cli_2'));
    // 与文件顶部 typeInto 的约定一致：密钥输入不依赖逐键行为，粘贴一次写入，避免 16 次整向导重渲染。
    await typeInto(user, screen.getByPlaceholderText('已保存'), 'replacement-secret');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ originalAppId: 'cli_2', appId: 'cli_2', appSecret: 'replacement-secret', stage: 'lark' })));
    expect(save).toHaveBeenCalledOnce();
    expect(bots[0]).toEqual(before);
  });

  it('explicit new opens an empty form even when Bots already exist', async () => {
    renderModal(collection({ setupComplete: true }), 'acp', 'new');
    const appId = await screen.findByLabelText('App ID');
    expect((appId as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('button', { name: '删除配置' })).toBeNull();
    expect(screen.getByRole('heading', { name: '绑定飞书 Bot' })).toBeTruthy();
  });

  it('a removed explicit target never silently edits the first Bot', async () => {
    renderModal(collection({ setupComplete: true }), 'acp', { appId: 'cli_removed' });
    expect(await screen.findByText(/找不到指定机器人/)).toBeTruthy();
    expect(screen.queryByLabelText('App ID')).toBeNull();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('switch labels toggle their controls and targets are at least 44px on both axes', async () => {
    renderModal();
    const control = await screen.findByRole('switch', { name: '监听飞书消息' });
    expect(control.className).toContain('min-h-11');
    expect(control.className).toContain('min-w-11');
    expect(control.getAttribute('aria-checked')).toBe('false');
    await userEvent.click(screen.getByText('监听飞书消息', { selector: 'label' }));
    expect(control.getAttribute('aria-checked')).toBe('true');
  });
});

/*
  S7：webBaseUrl 留空或只绑本机/内网时，卡片「查看详情」在手机外网注定打不开，
  设置 UI 必须就地给出警告；公网地址不打扰。分类规则与服务端 config.ts 各钉一份矩阵。
*/
describe('LarkConfigModal S7 Web 出口健康提示', () => {
  const openAdvanced = async () => {
    await userEvent.setup().click(await screen.findByText('访问范围与高级设置（可选）'));
  };

  it.each([
    { name: '公网 Web 地址不显示警告', webBaseUrl: 'https://dutydeck.example.com', warning: null as RegExp | null },
    { name: '内网地址显示“手机外网打不开”警告', webBaseUrl: 'http://127.0.0.1:8080', warning: /Web 地址只在本机或内网可达/ },
    { name: '历史存储的非 http(s) 补协议产物（第二个 ://）仍给出畸形提示', webBaseUrl: 'https://ftp://dutydeck.example.com', warning: /不是合法的 http\(s\) 链接/ },
    { name: '参数里自带 URL 的公网地址（第二个 :// 在 query 中）不误报', webBaseUrl: 'https://dutydeck.example.com/?redirect=https://other.example.com', warning: null as RegExp | null }
  ])('$name', async ({ webBaseUrl, warning }) => {
    renderModal(collection({ setupComplete: true, webBaseUrl }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced();
    if (warning) {
      expect(screen.getByText(warning)).toBeTruthy();
    } else {
      expect(screen.queryByText(/没有网页出口|内网可达|合法的 http\(s\) 链接/)).toBeNull();
    }
  });

  it('清空地址变为未配置警告，输入公网地址后警告消失', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true, webBaseUrl: 'http://127.0.0.1:8080' }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced();
    const input = screen.getByLabelText('Web 访问地址（可选）') as HTMLInputElement;
    await user.clear(input);
    expect(screen.getByText(/未配置公网 Web 地址/)).toBeTruthy();
    await typeInto(user, input, 'https://dutydeck.example.com');
    expect(screen.queryByText(/没有网页出口|内网可达/)).toBeNull();
  });
});

describe('LarkConfigModal 实验卡片开关', () => {
  it('问答、群提及与精简过程卡默认开启', async () => {
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await userEvent.setup().click(await screen.findByText('访问范围与高级设置（可选）'));
    const ask = screen.getByRole('switch', { name: '结构化问答卡片（默认开启）' });
    const mention = screen.getByRole('switch', { name: '群卡片 @ 发起人（默认开启）' });
    const compact = screen.getByRole('switch', { name: '精简过程卡（默认开启）' });
    expect(ask.getAttribute('aria-checked')).toBe('true');
    expect(mention.getAttribute('aria-checked')).toBe('true');
    expect(compact.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/低版本飞书客户端可能不支持/)).toBeTruthy();
    expect(screen.getByText(/群内结果卡末尾 @ 任务发起人/)).toBeTruthy();
  });

  it('回填服务端已关闭的群提及', async () => {
    renderModal(collection({ setupComplete: true, structuredAskCards: true, groupCardMention: false }));
    await screen.findByPlaceholderText('已保存');
    await userEvent.setup().click(await screen.findByText('访问范围与高级设置（可选）'));
    expect(screen.getByRole('switch', { name: '结构化问答卡片（默认开启）' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: '群卡片 @ 发起人（默认开启）' }).getAttribute('aria-checked')).toBe('false');
  });

  it('切换后随第一步保存写入配置，精简过程卡默认带上且可关闭', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await user.click(await screen.findByText('访问范围与高级设置（可选）'));
    await user.click(screen.getByRole('switch', { name: '结构化问答卡片（默认开启）' }));
    await user.click(screen.getByRole('switch', { name: '群卡片 @ 发起人（默认开启）' }));
    await user.click(screen.getByRole('switch', { name: '精简过程卡（默认开启）' }));
    await user.click(screen.getByRole('switch', { name: '结果卡显示图片（默认开启）' }));
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ stage: 'lark', structuredAskCards: false, groupCardMention: false, compactTrace: false, resultCardImages: false });
  });
});


describe('LarkConfigModal 工作区别名与验证命令', () => {
  const openAdvanced = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByText('访问范围与高级设置（可选）'));
  };

  it('回填服务端已保存的别名表与验证命令', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true, workspaceAliases: { web: '/srv/web', api: '/srv/api' }, verificationCommand: 'pnpm test' }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    expect((screen.getByLabelText('别名 1') as HTMLInputElement).value).toBe('web');
    expect((screen.getByLabelText('别名 1 的绝对路径') as HTMLInputElement).value).toBe('/srv/web');
    expect((screen.getByLabelText('别名 2') as HTMLInputElement).value).toBe('api');
    expect((screen.getByLabelText('别名 2 的绝对路径') as HTMLInputElement).value).toBe('/srv/api');
    expect((screen.getByLabelText('验证命令（可选）') as HTMLInputElement).value).toBe('pnpm test');
  });

  it('新增一条别名并随第一步保存写入，既有别名不丢', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true, workspaceAliases: { web: '/srv/web' }, verificationCommand: 'pnpm test' }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('button', { name: '添加别名' }));
    await typeInto(user, screen.getByLabelText('别名 2'), 'api');
    await typeInto(user, screen.getByLabelText('别名 2 的绝对路径'), '/srv/api');
    await user.click(screen.getByRole('button', { name: '下一步' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({
      stage: 'lark',
      workspaceAliases: { web: '/srv/web', api: '/srv/api' },
      verificationCommand: 'pnpm test'
    });
  });

  it('删除别名后保存写入剩下的表', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true, workspaceAliases: { web: '/srv/web', api: '/srv/api' } }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('button', { name: '删除第 1 个别名' }));
    await user.click(screen.getByRole('button', { name: '下一步' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ workspaceAliases: { api: '/srv/api' } });
  });

  it('相对路径别名挡住保存并就地说明，改成绝对路径后恢复', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('button', { name: '添加别名' }));
    await typeInto(user, screen.getByLabelText('别名 1'), 'web');
    await typeInto(user, screen.getByLabelText('别名 1 的绝对路径'), 'srv/web');
    expect(screen.getByText(/别名路径必须以 \/ 开头的绝对路径/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(true);

    await user.clear(screen.getByLabelText('别名 1 的绝对路径'));
    await typeInto(user, screen.getByLabelText('别名 1 的绝对路径'), '/srv/web');
    expect(screen.queryByText(/别名路径必须以 \/ 开头的绝对路径/)).toBeNull();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('清空验证命令后保存送空串，让服务端清掉旧配置', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true, verificationCommand: 'pnpm test' }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.clear(screen.getByLabelText('验证命令（可选）'));
    await user.click(screen.getByRole('button', { name: '下一步' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ verificationCommand: '' });
  });
});

describe('LarkConfigModal 加急与置顶开关', () => {
  const openAdvanced = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByText('访问范围与高级设置（可选）'));
  };

  it('默认关闭，且关着时不显示阈值输入框', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    expect((screen.getByRole('switch', { name: '长时间没人处理时发加急（默认关闭）' }) as HTMLElement).getAttribute('aria-checked')).toBe('false');
    expect((screen.getByRole('switch', { name: '长任务进度卡置顶（默认关闭）' }) as HTMLElement).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText('加急前等待（秒）')).toBeNull();
    expect(screen.queryByLabelText('跑多久算长任务（秒）')).toBeNull();
  });

  it('回填服务端已保存的开关与阈值，毫秒按秒显示', async () => {
    const user = userEvent.setup();
    renderModal(collection({
      setupComplete: true,
      urgentEnabled: true, urgentThresholdMs: 180_000, urgentMaxPerHourPerChat: 2,
      pinLongTasks: true, pinAfterMs: 300_000
    } as Partial<LarkBotConfig>));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    expect((screen.getByRole('switch', { name: '长时间没人处理时发加急（默认关闭）' }) as HTMLElement).getAttribute('aria-checked')).toBe('true');
    expect((screen.getByLabelText('加急前等待（秒）') as HTMLInputElement).value).toBe('180');
    expect((screen.getByLabelText('每群每小时最多加急') as HTMLInputElement).value).toBe('2');
    expect((screen.getByLabelText('跑多久算长任务（秒）') as HTMLInputElement).value).toBe('300');
  });

  it('打开开关并填阈值后随第一步保存写入，秒折回毫秒', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('switch', { name: '长时间没人处理时发加急（默认关闭）' }));
    await typeInto(user, screen.getByLabelText('加急前等待（秒）'), '120');
    await typeInto(user, screen.getByLabelText('每群每小时最多加急'), '2');
    await user.click(screen.getByRole('switch', { name: '长任务进度卡置顶（默认关闭）' }));
    await typeInto(user, screen.getByLabelText('跑多久算长任务（秒）'), '90');
    await user.click(screen.getByRole('button', { name: '下一步' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({
      stage: 'lark', urgentEnabled: true, urgentThresholdMs: 120_000, urgentMaxPerHourPerChat: 2,
      pinLongTasks: true, pinAfterMs: 90_000
    });
  });

  it('清空阈值后送 null，让服务端清回模块默认', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true, urgentEnabled: true, urgentThresholdMs: 180_000 } as Partial<LarkBotConfig>));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.clear(screen.getByLabelText('加急前等待（秒）'));
    await user.click(screen.getByRole('button', { name: '下一步' }));

    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ urgentEnabled: true, urgentThresholdMs: null });
  });

  it('低于下限的阈值就地挡住保存，改回合法值后恢复', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('switch', { name: '长时间没人处理时发加急（默认关闭）' }));
    await typeInto(user, screen.getByLabelText('加急前等待（秒）'), '30');
    expect(screen.getByText(/加急等待时间至少 60 秒/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(true);

    await user.clear(screen.getByLabelText('加急前等待（秒）'));
    await typeInto(user, screen.getByLabelText('加急前等待（秒）'), '60');
    expect(screen.queryByText(/加急等待时间至少 60 秒/)).toBeNull();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('提醒分档：默认两档 @ 都开启、免打扰时段为空；回填服务端已存的值', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);
    expect(screen.getByRole('switch', { name: '需要你操作的消息 @ 发起人（默认开启）' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: '完成通知 @ 发起人（默认开启）' }).getAttribute('aria-checked')).toBe('true');
    expect((screen.getByLabelText('免打扰时段（可选）') as HTMLInputElement).value).toBe('');
    cleanup();

    renderModal(collection({ setupComplete: true, notifyMentionAction: false, notifyMentionDone: false, notifyQuietHours: '22:00-08:00' } as Partial<LarkBotConfig>));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);
    expect(screen.getByRole('switch', { name: '需要你操作的消息 @ 发起人（默认开启）' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('switch', { name: '完成通知 @ 发起人（默认开启）' }).getAttribute('aria-checked')).toBe('false');
    expect((screen.getByLabelText('免打扰时段（可选）') as HTMLInputElement).value).toBe('22:00-08:00');
  });

  it('提醒分档：改动随第一步保存写入', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('switch', { name: '完成通知 @ 发起人（默认开启）' }));
    await typeInto(user, screen.getByLabelText('免打扰时段（可选）'), '22:00-08:00');
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ stage: 'lark', notifyMentionAction: true, notifyMentionDone: false, notifyQuietHours: '22:00-08:00' });
  });

  it('提醒分档：群卡片 @ 总开关关闭时两档开关不显示，重新打开后保留原选择', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true, notifyMentionDone: false } as Partial<LarkBotConfig>));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('switch', { name: '群卡片 @ 发起人（默认开启）' }));
    expect(screen.queryByRole('switch', { name: '完成通知 @ 发起人（默认开启）' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '需要你操作的消息 @ 发起人（默认开启）' })).toBeNull();
    await user.click(screen.getByRole('switch', { name: '群卡片 @ 发起人（默认开启）' }));
    expect(screen.getByRole('switch', { name: '完成通知 @ 发起人（默认开启）' }).getAttribute('aria-checked')).toBe('false');
  });

  it('提醒分档：清空免打扰时段送空串；格式不对或起止相同就地挡住保存', async () => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true, notifyQuietHours: '22:00-08:00' } as Partial<LarkBotConfig>));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    const field = screen.getByLabelText('免打扰时段（可选）');
    for (const bad of ['22-08', '25:00-08:00', '22:00-22:00', '22:00']) {
      await user.clear(field);
      await typeInto(user, field, bad);
      expect(screen.getByText(/免打扰时段格式应为/)).toBeTruthy();
      expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(true);
    }
    await user.clear(field);
    expect(screen.queryByText(/免打扰时段格式应为/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ notifyQuietHours: '' });
  });

  it('置顶等待时间同样有下限，且与加急的下限不同', async () => {
    const user = userEvent.setup();
    renderModal(collection({ setupComplete: true }));
    await screen.findByPlaceholderText('已保存');
    await openAdvanced(user);

    await user.click(screen.getByRole('switch', { name: '长任务进度卡置顶（默认关闭）' }));
    await typeInto(user, screen.getByLabelText('跑多久算长任务（秒）'), '0');
    expect(screen.getByText(/置顶等待时间至少 1 秒/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(true);

    // 1 秒对置顶是合法的——它可撤销、终态自动撤，不需要和强提醒一样的下限。
    await user.clear(screen.getByLabelText('跑多久算长任务（秒）'));
    await typeInto(user, screen.getByLabelText('跑多久算长任务（秒）'), '1');
    expect(screen.queryByText(/置顶等待时间至少 1 秒/)).toBeNull();
    expect((screen.getByRole('button', { name: '下一步' }) as HTMLButtonElement).disabled).toBe(false);
  });
});


it('keeps optional models empty by default and does not select values when opened', async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
  renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex' }));
  await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
  const optional = screen.getByText('可选：分别设置群判定和回复模型').closest('details')!;
  expect(optional.open).toBe(false);
  await user.click(screen.getByText('可选：分别设置群判定和回复模型'));
  expect((screen.getByLabelText('群判定模型') as HTMLInputElement).value).toBe('');
  expect((screen.getByLabelText('群回复模型') as HTMLInputElement).value).toBe('');
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ decisionAgentId: '', decisionModel: '', responseAgentId: '', responseModel: '' })));
});

it('expands stored model overrides and saves explicit clears without changing other models', async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
  renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex', defaultModel: 'original', decisionModel: 'fast', responseModel: 'quality' }));
  await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
  expect(screen.getByText('可选：分别设置群判定和回复模型').closest('details')?.open).toBe(true);
  await user.clear(screen.getByLabelText('群判定模型'));
  await user.clear(screen.getByLabelText('群回复模型'));
  expect(screen.getByText('可选：分别设置群判定和回复模型').closest('details')?.open).toBe(true);
  await user.click(screen.getByText('可选：分别设置群判定和回复模型'));
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ decisionModel: '', responseModel: '', defaultModel: 'original' })));
});

it('registers a Claude bot with a gateway and custom model, requiring the gateway draft to be saved before completion', async () => {
  const user = userEvent.setup();
  const state = { agentId: 'claude', appId: 'cli_test', model: '', baseUrl: '', authMode: 'bearer' as const, hasApiKey: false, apiKeyAvailable: false, appliesTo: 'next_process' as const };
  vi.spyOn(agentModelSettingsApi, 'get').mockResolvedValue(state);
  const saveGateway = vi.spyOn(agentModelSettingsApi, 'set').mockResolvedValue({ ...state, hasApiKey: true, apiKeyAvailable: true });
  const saveBot = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'claude', permissionMode: 'ask', setupComplete: true }));
  renderModal(collection({ defaultAgentId: 'claude', permissionMode: 'ask', setupComplete: false }));
  await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
  await user.click(screen.getByText('模型服务配置'));
  await typeInto(user, await screen.findByLabelText('服务地址'), 'https://registration.example');
  await typeInto(user, screen.getByLabelText('API Key'), 'REGISTRATION_KEY');
  const finish = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
  await waitFor(() => expect(finish.disabled).toBe(true));
  expect(document.querySelectorAll('form')).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: '保存模型配置' }));
  await waitFor(() => expect(saveGateway).toHaveBeenCalledWith('claude', { baseUrl: 'https://registration.example', apiKey: 'REGISTRATION_KEY', clearApiKey: false }, 'cli_test'));
  await typeInto(user, screen.getByLabelText('默认模型'), 'gateway-custom-model');
  await waitFor(() => expect(finish.disabled).toBe(false));
  await user.click(finish);
  await waitFor(() => expect(saveBot).toHaveBeenCalledWith(expect.objectContaining({ stage: 'agent', originalAppId: 'cli_test', defaultAgentId: 'claude', defaultModel: 'gateway-custom-model' })));
  expect(saveBot.mock.calls[0]![0]).not.toHaveProperty('apiKey');
  expect(document.body.textContent).not.toContain('REGISTRATION_KEY');
});


describe('LarkConfigModal Agent badge preference', () => {
  it.each([undefined, true, false])('loads %s and saves an explicit opposite value', async initial => {
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ setupComplete: true }));
    renderModal(collection({ setupComplete: true, showAgentName: initial }));
    await screen.findByPlaceholderText('已保存');
    await user.click(screen.getByText('访问范围与高级设置（可选）'));
    const toggle = screen.getByRole('switch', { name: '卡片显示 Agent 名称（默认关闭）' });
    expect(toggle.getAttribute('aria-checked')).toBe(String(initial === true));
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: '下一步' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ stage: 'lark', showAgentName: initial !== true });
  });
});


it('saves busy triage from the bot setup panel', async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
  renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex' }));
  await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
  const toggle = screen.getByRole('switch', { name: '忙时先判断' }) as HTMLButtonElement;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ busyTriage: true })));
});

it('saves steering own messages from the bot setup panel', async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
  renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex' }));
  await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
  const toggle = screen.getByRole('switch', { name: '执行中自己再发的话直接送进当前任务' }) as HTMLButtonElement;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ steerOwnMessages: true })));
});

describe('Lark Agent routing weights', () => {
  it('can clear weights for an Agent that is no longer installed', async () => {
    const user = userEvent.setup();
    const initial = collection({ setupComplete: true, fullTrustConfirmed: true, permissionMode: 'full-trust', defaultAgentId: 'codex', defaultAgentWeights: [{ agentId: 'missing-agent', weight: 100 }] });
    renderModal(initial);
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(initial);
    await screen.findByDisplayValue('/repo');
    await user.click(screen.getByRole('button', { name: /选择 Agent 并启用/ }));
    expect(await screen.findByText(/部分参与分流的 Agent 已不可用：missing-agent/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '清空全部权重' }));
    await user.click(screen.getByRole('button', { name: '完成配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ defaultAgentWeights: [] });
  });

  it('edits weights, saves them and allows disabling routing', async () => {
    const user = userEvent.setup();
    const initial = collection({ revision: 1, setupComplete: true, fullTrustConfirmed: true, permissionMode: 'full-trust', defaultAgentId: 'codex', defaultAgentWeights: [{ agentId: 'codex', weight: 30 }, { agentId: 'claude', weight: 70 }] });
    renderModal(initial);
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(initial);
    await screen.findByDisplayValue('/repo');
    await user.click(screen.getByRole('button', { name: /选择 Agent 并启用/ }));
    const codex = await screen.findByRole('spinbutton', { name: 'Codex 分流权重' });
    const claude = screen.getByRole('spinbutton', { name: 'Claude 分流权重' });
    expect((codex as HTMLInputElement).value).toBe('30');
    await user.clear(codex); await typeInto(user, codex, '20');
    await user.clear(claude); await typeInto(user, claude, '80');
    await user.click(screen.getByRole('button', { name: '完成配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0]).toMatchObject({ defaultAgentWeights: [{ agentId: 'codex', weight: 20 }, { agentId: 'claude', weight: 80 }] });
    await user.clear(codex); await typeInto(user, codex, '0');
    expect((screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement).disabled).toBe(true);
    await user.clear(codex); await user.clear(claude);
    await user.click(screen.getByRole('button', { name: '完成配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ defaultAgentWeights: [] });
  });
});


it('saves and clears the fallback model from the setup wizard', async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ defaultAgentId: 'codex', setupComplete: true }));
  renderModal(collection({ fullTrustConfirmed: true, defaultAgentId: 'codex', fallbackAgentId: 'claude' }));
  await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
  await typeInto(user, await screen.findByLabelText('兜底模型'), 'gpt-6.1-sol');
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ fallbackAgentId: 'claude', fallbackModel: 'gpt-6.1-sol' })));
  await user.click(await screen.findByRole('button', { name: '兜底：Claude' }));
  await user.click(await screen.findByRole('option', { name: '不启用兜底' }));
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ fallbackAgentId: '', fallbackModel: '' })));
});


it('opens the exact second bot field after delayed configuration, expands disclosure, and preserves disabled prerequisites', async () => {
  const data = collection({ setupComplete: true });
  data.bots.push({ ...data.bots[0]!, appId: 'cli_second', name: '同名机器人', tabLabel: '同名机器人', workspace: '/second' });
  data.bots[0]!.name = '同名机器人';
  renderModal(data, 'acp', { appId: 'cli_second' }, 'notifyQuietHours');
  const target = await screen.findByRole('textbox', { name: '免打扰时段（可选）' });
  await waitFor(() => expect(document.activeElement).toBe(target));
  expect(target.closest('details')?.open).toBe(true);
  expect((screen.getByRole('textbox', { name: '默认工作区' }) as HTMLInputElement).value).toBe('/second');
});
it('focuses the prerequisite switch without changing its value for a hidden field', async () => {
  renderModal(collection({ setupComplete: true, memoryEnabled: false }), 'acp', { appId: 'cli_test' }, 'memoryModel');
  const toggle = await screen.findByRole('switch', { name: '启用会话记忆' });
  await waitFor(() => expect(document.activeElement).toBe(toggle));
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByRole('textbox', { name: '整理模型' })).toBeNull();
});
it('protects an edited bot when navigation requests another destination and retains it on cancel', async () => {
  vi.spyOn(api, 'larkConfig').mockResolvedValue(collection({ setupComplete: true }));
  vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let guard: import('../../settings/ControlCenterModal').SettingsLeaveGuard | undefined;
  const register = (value: typeof guard) => { guard = value; };
  render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} target={{ appId: 'cli_test' }} onLeaveGuardChange={register} onClose={() => {}}/></QueryClientProvider>);
  const user = userEvent.setup();
  const input = await screen.findByRole('textbox', { name: '默认工作区' });
  await typeInto(user, input, '/draft');
  const leave = vi.fn();
  act(() => { expect(guard?.(leave)).toBe(false); });
  expect(leave).not.toHaveBeenCalled();
  await user.click(screen.getAllByRole('button', { name: '取消' }).at(-1)!);
  expect((input as HTMLInputElement).value).toBe('/repo/draft');
  act(() => { guard?.(leave); });
  await user.click(screen.getByRole('button', { name: '放弃更改并离开' }));
  expect(leave).toHaveBeenCalledOnce();
});

it.each(['none', 'workspace', 'secret', 'saved-secret'] as const)('closes through the App navigation guard after saving, retaining the %s first-step draft', async draft => {
  const data = collection({ revision: 1, setupComplete: true, defaultAgentId: 'codex', permissionMode: 'ask' });
  vi.spyOn(api, 'larkConfig').mockResolvedValue(data);
  vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [], source: 'acp' });
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(collection({ ...data.bots[0], revision: 2, preInjectPrompt: 'saved' }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  let guard: import('../../settings/ControlCenterModal').SettingsLeaveGuard | undefined;
  const leave = vi.fn();
  // App's direct-link closeOverlay routes through the latest registered navigation guard.
  const onClose = vi.fn(() => guard ? guard(leave) : leave());
  render(<QueryClientProvider client={client}><LarkConfigModal agents={agents} target={{ appId: 'cli_test' }} field="preInjectPrompt" onLeaveGuardChange={value => { guard = value; }} onClose={onClose}/></QueryClientProvider>);
  const user = userEvent.setup();
  const prompt = await screen.findByRole('textbox', { name: /预注入 Prompt/ });
  // 打开时定位到字段是最后一步，它会把步骤切回字段所在的一步；等它做完再切步骤，否则这次点击会被切回去。
  await waitFor(() => expect(document.activeElement).toBe(prompt));
  if (draft !== 'none') {
    await user.click(screen.getByRole('button', { name: /连接飞书应用/ }));
    await typeInto(user, screen.getByLabelText(draft === 'workspace' ? '默认工作区' : 'App Secret'), draft === 'workspace' ? '/unsaved' : 'new-secret');
    if (draft === 'saved-secret') {
      await user.click(screen.getByRole('button', { name: '下一步' }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      await screen.findByRole('textbox', { name: /预注入 Prompt/ });
    } else await user.click(screen.getByRole('button', { name: /选择 Agent 并启用/ }));
  }
  await typeInto(user, screen.getByRole('textbox', { name: /预注入 Prompt/ }), 'saved');
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(draft === 'saved-secret' ? 2 : 1));
  if (draft === 'none' || draft === 'saved-secret') {
    await waitFor(() => expect(leave).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText('放弃未保存的机器人配置？')).toBeNull();
  } else {
    await screen.findByText('放弃未保存的机器人配置？');
    expect(leave).not.toHaveBeenCalled();
    await user.click(screen.getAllByRole('button', { name: '取消' }).at(-1)!);
    await user.click(screen.getByRole('button', { name: /连接飞书应用/ }));
    expect((screen.getByLabelText(draft === 'workspace' ? '默认工作区' : 'App Secret') as HTMLInputElement).value).toBe(draft === 'workspace' ? '/repo/unsaved' : 'new-secret');
  }
});


it('saves and resets the user-selected wording deadline from the Agent setup step', async () => {
  const user = userEvent.setup();
  const saved = collection({ fullTrustConfirmed: true, defaultAgentId: 'codex', replyPolishEnabled: true, replyPolishAgentId: 'claude', replyPolishTimeoutMs: 90000 });
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(saved);
  renderModal(saved);
  await user.click(await screen.findByRole('button', { name: /选择 Agent 并启用/ }));
  const input = await screen.findByLabelText('优化等待时间（秒）');
  expect((input as HTMLInputElement).value).toBe('90');
  await user.clear(input);
  await typeInto(user, input, '120');
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ replyPolishTimeoutMs: 120000 })));
  await user.clear(input);
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ replyPolishTimeoutMs: null })));
});

it('opens the reaction emoji field from settings search and saves a custom code', async () => {
  const user = userEvent.setup();
  const saved = collection({ setupComplete: true, defaultAgentId: 'codex', permissionMode: 'ask' });
  const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue(saved);
  renderModal(saved, 'acp', { appId: 'cli_test' }, 'reactionTriggerEmoji');
  const input = await screen.findByLabelText('触发表情') as HTMLInputElement;
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(input.value).toBe('');
  expect(Array.from(input.list?.options ?? [], option => option.value)).toContain('THUMBSUP');
  await typeInto(user, input, 'FISTBUMP');
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ stage: 'agent', reactionTriggerEmoji: 'FISTBUMP' })));
});

it('keeps Agent prompt edits made during save open and closes only after the new draft is saved', async () => {
  const user = userEvent.setup();
  let server = collection({ revision: 1, setupComplete: true, defaultAgentId: 'codex', permissionMode: 'ask' });
  const onClose = vi.fn();
  renderModal(server, 'acp', { appId: 'cli_test' }, 'preInjectPrompt', onClose);
  vi.mocked(api.larkConfig).mockImplementation(async () => server);
  let finish!: () => void;
  let calls = 0;
  const save = vi.spyOn(api, 'saveLarkConfig').mockImplementation(async input => {
    calls += 1;
    if (calls === 1) await new Promise<void>(done => { finish = done; });
    server = collection({ ...server.bots[0]!, revision: server.bots[0]!.revision! + 1, preInjectPrompt: input.preInjectPrompt ?? '' });
    return server;
  });
  const prompt = await screen.findByRole('textbox', { name: /预注入 Prompt/ });
  await typeInto(user, prompt, 'submitted');
  const complete = screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement;
  await waitFor(() => expect(complete.disabled).toBe(false));
  await user.click(complete);
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  await user.clear(prompt); await typeInto(user, prompt, 'new unsaved prompt');
  finish();
  await waitFor(() => expect((screen.getByRole('button', { name: '完成配置' }) as HTMLButtonElement).disabled).toBe(false));
  expect(onClose).not.toHaveBeenCalled();
  expect((prompt as HTMLTextAreaElement).value).toBe('new unsaved prompt');
  expect(server.bots[0]!.preInjectPrompt).toBe('submitted');
  await user.click(screen.getByRole('button', { name: '完成配置' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[0]).toMatchObject({ expectedRevision: 2, preInjectPrompt: 'new unsaved prompt' });
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});
