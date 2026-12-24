// 从收消息到结果卡：真实 runtime、协调器、SQLite 和 --final 工具，只有飞书客户端是假的。
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import type { AgentConfig } from '@dutydeck/shared';
import { defaultDriverProviders } from '../../driver-providers.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from '../agent-tools/tools.js';
import { buildLarkCard } from '../cards/layout.js';
import type { PersistedLarkCardTask } from '../coordinator/coordinator.js';
import { installLarkHook } from '../security/hooks.js';
import { externalGroup, externalGroups, internalGroup } from '../coordinator/colleague-input.test-helpers.js';
import { TestLarkCoordinator } from '../coordinator/test-fixture.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readConfirmedExplicitFinal, resolveExplicitFinalContext } from './explicit-final.js';
import { pngImage as png } from './image.test-helpers.js';
import { LarkResultImageUploads } from './result-images.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const answer = '改好了\n\n![登录页](./login.png)';

async function harness(options: { mode?: 'full-trust' | 'ask' | 'approve-reads'; enabled?: boolean; parts?: any[]; groupManager?: any; config?: Partial<StoredLarkConfig>; text?: string; failFirst?: boolean } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-result-images-e2e-'));
  await writeFile(join(cwd, 'login.png'), png('login'));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const mode = options.mode ?? 'full-trust';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prompts: string[] = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(), probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => ({
      start: async () => {}, resume: async () => {}, stop: async () => {}, interrupt: async () => {}, setPermissionMode: () => {}, setRiskPolicy: async () => {},
      send: async prompt => {
        prompts.push(String(prompt));
        await gate;
        if (options.failFirst && prompts.length === 1) { emit({ type: 'error', data: { message: 'server exploded' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } }); return; }
        emit({ type: 'text', data: options.parts ? { text: '见图', parts: [{ type: 'text', text: '见图' }, ...options.parts] } : { text: answer } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    } satisfies AgentDriver)
  });
  // 按 Claude 识别：计划轮和强制高危拦截只对能在执行前拦下操作的 Agent 开放。驱动仍是上面的替身。
  const agent: AgentConfig = { id: 'claude', name: 'Claude Code', command: 'claude-agent-acp', args: [], protocol: 'acp', cwd, env: {},
    permissionMode: mode, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await installLarkHook(agent.id, cwd, agent);
  await runtime.initialize([agent]);
  const config = { appId: 'cli_images', appSecret: 'fake', workspace: cwd, defaultAgentId: 'claude', permissionMode: mode, listening: true, fullTrustConfirmed: true,
    preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: true, groupToolsAllowSend: true, pushIntervalMs: 1_000,
    hideTraceOnComplete: false, completionReactionOnly: false, silentProgress: false, urgentEnabled: false, pinLongTasks: false, resultCardImages: options.enabled ?? true,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off', ...options.config
  } as StoredLarkConfig;
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  let next = 0, image = 0;
  const card = async (_input: any) => ({ messageId: `om_card_${++next}` });
  const service = {
    send: vi.fn(card), reply: vi.fn(card), sendText: vi.fn(card), replyText: vi.fn(card), uploadFile: vi.fn(async () => 'file_1'), replyFile: vi.fn(card), sendFile: vi.fn(card),
    uploadImage: vi.fn(async (input: any) => { await input.beforeSend?.(); return `img_v3_${++image}`; }),
    update: vi.fn(async (input: any) => ({ messageId: input.messageId })), addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: 'r' })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => []), getBotInfo: vi.fn(async () => ({ appName: 'test', openId: 'ou_bot' })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', threadId: 'omt_topic', sender: { id: 'ou_alice', type: 'user' } })),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false })), listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })),
    getMessageItems: vi.fn(async () => []), callOpenApi: vi.fn(async () => ({ code: 0, data: { message_id: 'om_dm' } }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const resultImages = new LarkResultImageUploads({ runtime, groups: { riskPolicy: async () => undefined }, scheduleSource: async () => undefined, boundaryOf: async () => undefined, privatePaths: [], log });
  const createCoordinator = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, options.groupManager, { store: repos.config, resultImages });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => { coordinator.stop(); release(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  const channel = `lark-card:${config.appId}`;
  const event: LarkMessageEvent = { messageId: 'om_origin', chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root', senderOpenId: 'ou_alice', senderType: 'user',
    messageType: 'text', content: JSON.stringify({ text: options.text ?? '改完截个图' }), mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }] };
  await coordinator.handle(event, config);
  const persisted = async (): Promise<PersistedLarkCardTask> => JSON.parse((await repos.channelMappings.list(channel))[0]!.extra!);
  await vi.waitFor(async () => expect((await persisted()).runtime_task_id).toBeTruthy());
  await vi.waitFor(() => expect(prompts).toHaveLength(1));
  const delivered = () => vi.waitFor(async () => { const saved = await persisted(); expect(saved.final_message_id).toBeTruthy(); return saved; }, { timeout: 10_000 });
  const results = () => [...service.send.mock.calls, ...service.reply.mock.calls].map(([input]) => input).filter(input => input.cardKind === 'result');
  const sendFinal = async (content: string) => {
    const session = (await repos.sessions.get((await repos.channelMappings.list(channel))[0]!.sessionId))!;
    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://localhost', 'fixed-test-secret');
    const active = runtime.getActiveTaskContext(session.id)!;
    const tools = new LarkAgentToolsService(capabilities, repos.config, { resultImages, groupManager: options.groupManager, clientFactory: () => service as any, workbenchTask: id => runtime.getActiveTaskContext(id),
      authorizeTool: async () => {}, previewTool: async () => {},
      finalTaskContext: async (binding, task) => resolveExplicitFinalContext(await repos.channelMappings.list(channel), binding, task) });
    return tools.send(capabilities.environmentFor(session).dutydeck_group_tools_token!, { content, final: true, turn: capabilities.finalTurnToken(session.id, active.taskId, active.attemptId!) });
  };
  return { cwd, config, service, repos, coordinator, createCoordinator, prompts, release, persisted, delivered, results, sendFinal };
}
const shown = (input: any) => JSON.stringify(buildLarkCard(input).body.elements);

describe('截图从最终答复显示到结果卡', () => {
  it('完全信任：结果卡带图，落库仍是原文，之后重绘沿用同一个图片编号', async () => {
    const h = await harness();
    expect(h.prompts[0]).toContain('用 Markdown 图片语法引用工作目录里的文件');
    h.release();
    const saved = await h.delivered();
    expect(h.results()).toHaveLength(1);
    expect(shown(h.results()[0])).toContain('![登录页](img_v3_1)');
    expect(saved.final_elements?.find(item => item.element_id === 'final_output')?.content).toBe(answer);
    expect(saved.final_card_input).toMatchObject({ resultImages: { keys: { './login.png': 'img_v3_1' } } });
    h.service.update.mockClear();
    const task = h.coordinator.parts.cards.restoredCardTask(h.config, { sessionId: String(saved.final_card_input!.sessionId), externalId: 'om_origin' }, saved);
    await h.coordinator.parts.cards.refreshResultVerification(task, h.config);
    expect(shown(h.service.update.mock.calls.at(-1)![0])).toContain('![登录页](img_v3_1)');
    expect(h.service.uploadImage).toHaveBeenCalledOnce();
  });

  it('发送失败后重启补发：不重新上传，卡上仍有图', async () => {
    const h = await harness();
    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => { if (input.cardKind === 'result') throw new Error('网络中断'); return reply(input); });
    h.release();
    await vi.waitFor(async () => expect((await h.persisted()).final_delivery_first_failed_at).toBeGreaterThan(0));
    await vi.waitFor(() => expect(h.results()).toHaveLength(1));
    h.coordinator.stop();
    h.service.reply.mockImplementation(reply);
    const restarted = h.createCoordinator();
    try {
      await vi.waitFor(async () => { await restarted.reconcile(h.config); expect((await h.persisted()).final_message_id).toBeTruthy(); }, { timeout: 20_000, interval: 500 });
      const saved = await h.persisted();
      expect(h.service.uploadImage).toHaveBeenCalledOnce();
      expect(shown(h.results().at(-1))).toContain('![登录页](img_v3_1)');
      expect(saved.final_card_input).toMatchObject({ resultImages: { missing: 0 } });
    } finally { restarted.stop(); }
  }, 30_000);

  it.each([['关着、补发前打开', false], ['开着、补发前关掉', true]] as const)('首次投递时开关%s：Agent 返回的图片和正文里的说明都与首次一致', async (_name, enabled) => {
    const h = await harness({ enabled, parts: [{ type: 'image', mimeType: 'image/png', data: png('acp').toString('base64') }] });
    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => { if (input.cardKind === 'result') throw new Error('网络中断'); return reply(input); });
    h.release();
    await vi.waitFor(() => expect(h.results()).toHaveLength(1));
    await vi.waitFor(async () => expect((await h.persisted()).final_delivery_retry_at ?? (await h.persisted()).final_delivery_first_failed_at).toBeTruthy());
    h.coordinator.stop();
    h.service.reply.mockImplementation(reply);
    const config = { ...h.config, resultCardImages: !enabled };
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    const restarted = h.createCoordinator();
    try {
      await vi.waitFor(async () => { await restarted.reconcile(config); expect((await h.persisted()).final_message_id).toBeTruthy(); }, { timeout: 20_000, interval: 500 });
      const [first, again] = [h.results()[0], h.results().at(-1)];
      expect(again).not.toBe(first);
      expect(again.idempotencyKey).toBe(first.idempotencyKey);
      const answerOf = (input: any) => (buildLarkCard(input).body.elements as any[]).filter(item => /^(?:final_|result_images)/.test(String(item.element_id)));
      expect(answerOf(first).length).toBeGreaterThan(0);
      expect(answerOf(again)).toEqual(answerOf(first));
      expect(h.service.uploadImage).toHaveBeenCalledTimes(enabled ? 1 : 0);
    } finally { restarted.stop(); }
  }, 30_000);

  it('任务执行期间群变成不许响应的外部群：不上传图片，也不发结果', async () => {
    const { status, groupManager } = externalGroups();
    const h = await harness({ groupManager });
    status.mockResolvedValue(externalGroup);
    h.release();
    await vi.waitFor(async () => expect((await h.persisted()).final_delivery_state).toBe('failed'));
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    expect(h.results()).toEqual([]);
  });

  it('服务停着时任务做完、群变成外部群：重启补发时不上传，也不发结果', async () => {
    const { status, groupManager } = externalGroups();
    const h = await harness({ groupManager });
    h.coordinator.stop();
    h.release();
    status.mockResolvedValue(externalGroup);
    const restarted = h.createCoordinator();
    try {
      await vi.waitFor(async () => { await restarted.reconcile(h.config); expect((await h.persisted()).final_delivery_state).toBe('failed'); }, { timeout: 20_000, interval: 500 });
      expect(h.service.uploadImage).not.toHaveBeenCalled();
      expect(h.results()).toEqual([]);
      status.mockResolvedValue(internalGroup);
      await restarted.reconcile(h.config);
      expect(h.service.uploadImage).not.toHaveBeenCalled();
    } finally { restarted.stop(); }
  }, 30_000);

  it('图片上传完、结果发送前群变成外部群：不发送，之后对账也不补发', async () => {
    const { status, groupManager } = externalGroups();
    const h = await harness({ groupManager });
    h.service.uploadImage.mockImplementation(async (input: any) => { await input.beforeSend?.(); status.mockResolvedValue(externalGroup); return 'img_v3_1'; });
    h.release();
    await vi.waitFor(async () => expect((await h.persisted()).final_delivery_state).toBe('failed'));
    expect(h.service.uploadImage).toHaveBeenCalledOnce();
    expect(h.results()).toEqual([]);
    await h.coordinator.reconcile(h.config);
    expect(h.results()).toEqual([]);
  });

  it('图片编号已经存下、结果没发成：重启补发前重新核对，群不许响应就不发', async () => {
    const { status, groupManager } = externalGroups();
    const h = await harness({ groupManager });
    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => { if (input.cardKind === 'result') throw new Error('网络中断'); return reply(input); });
    h.release();
    await vi.waitFor(() => expect(h.results()).toHaveLength(1));
    await vi.waitFor(async () => expect((await h.persisted()).final_delivery_first_failed_at).toBeGreaterThan(0));
    h.coordinator.stop();
    h.service.reply.mockImplementation(reply);
    status.mockResolvedValue(externalGroup);
    const restarted = h.createCoordinator();
    try {
      await vi.waitFor(async () => { await restarted.reconcile(h.config); expect((await h.persisted()).final_delivery_state).toBe('failed'); }, { timeout: 20_000, interval: 500 });
      expect(h.service.uploadImage).toHaveBeenCalledOnce();
      expect(h.results()).toHaveLength(1);
    } finally { restarted.stop(); }
  }, 30_000);

  it('失败后在原卡点重试：新的一轮照样按权限判断，结果带图', async () => {
    const h = await harness({ failFirst: true });
    h.release();
    const failed = await h.delivered();
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    await expect(h.coordinator.handleAction({ action: 'retry', task_id: 'om_origin', turn: String(failed.turn) }, 'ou_alice', { messageId: failed.final_message_id, chatId: 'oc_group' })).resolves.toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(h.results().map(shown).join()).toContain('![登录页](img_v3_1)'), { timeout: 10_000 });
    expect(h.service.uploadImage).toHaveBeenCalledOnce();
  });

  const riskHit = { config: { riskControlMode: 'enforced', highRiskPattern: 'send-file', highRiskAllowedUsers: [{ openId: 'ou_carol', name: 'Carol' }] } };
  it.each([['计划轮', { text: '/plan 改登录页' }], ['高危规则拦下发文件', riskHit]] as const)('%s：实时投递和重启补发都不上传', async (_name, options) => {
    for (const restart of [false, true]) {
      const h = await harness(options);
      expect(h.prompts[0]).not.toContain('Markdown 图片语法');
      if (restart) h.coordinator.stop();
      h.release();
      const next = restart ? h.createCoordinator() : undefined;
      try {
        if (next) await vi.waitFor(async () => { await next.reconcile(h.config); expect((await h.persisted()).final_message_id).toBeTruthy(); }, { timeout: 20_000, interval: 500 });
        else await h.delivered();
        expect(shown(h.results()[0])).toContain('登录页');
        expect(h.service.uploadImage).not.toHaveBeenCalled();
      } finally { next?.stop(); }
    }
  }, 60_000);

  it.each([['--final', riskHit], ['重试', { ...riskHit, failFirst: true }]] as const)('高危规则拦下发文件：%s 也不上传', async (name, options) => {
    const h = await harness(options);
    if (name === '--final') await h.sendFinal(answer);
    h.release();
    const first = await h.delivered();
    if (name === '重试') {
      await h.coordinator.handleAction({ action: 'retry', task_id: 'om_origin', turn: String(first.turn) }, 'ou_alice', { messageId: first.final_message_id, chatId: 'oc_group' });
      await vi.waitFor(() => expect(h.results().map(shown).join()).toContain('改好了'), { timeout: 10_000 });
    }
    expect(h.results().map(shown).join()).toContain('登录页');
    expect(h.service.uploadImage).not.toHaveBeenCalled();
  });

  it('--final 提前交付也带图，任务收尾重绘不重新上传', async () => {
    const h = await harness();
    await h.sendFinal(answer);
    expect(shown(h.results()[0])).toContain('![登录页](img_v3_1)');
    h.release();
    const saved = await h.delivered();
    expect(h.service.uploadImage).toHaveBeenCalledOnce();
    const final = h.service.update.mock.calls.map(([input]) => input).filter(input => input.cardKind === 'result').at(-1);
    expect(shown(final)).toContain('![登录页](img_v3_1)');
    expect(saved.final_card_input).toMatchObject({ resultImages: { keys: { './login.png': 'img_v3_1' } } });
  });

  it('--final 已送达但没来得及记下：只读恢复后收尾重绘仍带图', async () => {
    const h = await harness();
    await h.sendFinal(answer);
    const [row] = await h.repos.config.list!('lark.explicit_final.');
    const { message_id: _message, elements: _elements, presentation: _presentation, ...pending } = JSON.parse(row!.value);
    await h.repos.config.set(row!.key, JSON.stringify({ ...pending, status: 'pending' }));
    expect(await readConfirmedExplicitFinal(h.repos.config, h.service as any, { scope: pending.scope, taskName: pending.task_name })).toMatchObject({ messageId: expect.any(String) });
    h.release();
    await h.delivered();
    expect(h.service.uploadImage).toHaveBeenCalledOnce();
    expect(h.results()).toHaveLength(1);
    const final = h.service.update.mock.calls.map(([input]) => input).filter(input => input.cardKind === 'result').at(-1);
    expect(shown(final)).toContain('![登录页](img_v3_1)');
  });

  it('需要审批的会话用 --final 提前交付：不上传，收尾时也不上传', async () => {
    const h = await harness({ mode: 'ask' });
    await h.sendFinal(answer);
    h.release();
    await h.delivered();
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    expect(shown(h.results()[0])).toContain('登录页');
  });

  it.each([['上传图片之前', 0], ['图片上传之后、发送之前', 1]] as const)('--final 在%s群变成不许响应的外部群：不发答复', async (_name, uploads) => {
    const { groupManager } = externalGroups();
    const h = await harness({ groupManager });
    let uploaded = false;
    if (uploads) h.service.uploadImage.mockImplementation(async (input: any) => { await input.beforeSend?.(); uploaded = true; return 'img_v3_1'; });
    // 接口入口处还允许，之后重新核对时已经不允许。
    let checks = 0;
    const decide = async () => ++checks === 1 || uploads && !uploaded ? { allowed: true } : { allowed: false, code: 'LARK_EXTERNAL_GROUP_DENIED', reason: '外部群' };
    groupManager.authorize = decide; groupManager.authorizeSession = decide;
    await expect(h.sendFinal(answer)).rejects.toMatchObject({ code: 'LARK_EXTERNAL_GROUP_DENIED' });
    expect(checks).toBeGreaterThan(1);
    expect(h.service.uploadImage).toHaveBeenCalledTimes(uploads);
    expect(h.results()).toEqual([]);
  });

  it('ACP 返回的图片显示在正文之后，不再提示去 Web 看', async () => {
    const h = await harness({ parts: [{ type: 'image', mimeType: 'image/png', data: png('acp').toString('base64') }] });
    h.release();
    await h.delivered();
    expect(shown(h.results()[0])).toContain('(img_v3_1)');
    expect(shown(h.results()[0])).toContain('见图');
    expect(shown(h.results()[0])).not.toContain('Web 工作台');
  });

  it.each([['ask', { mode: 'ask' }], ['approve-reads', { mode: 'approve-reads' }], ['开关关闭', { enabled: false }]] as const)('%s：不上传、不向 Agent 承诺，卡片保持文字', async (_name, options) => {
    const h = await harness(options);
    expect(h.prompts[0]).toContain('[飞书结果说明]');
    expect(h.prompts[0]).not.toContain('Markdown 图片语法');
    h.release();
    await h.delivered();
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    expect(shown(h.results()[0])).toContain('登录页');
    expect(shown(h.results()[0])).not.toContain('没有显示');
  });
});
