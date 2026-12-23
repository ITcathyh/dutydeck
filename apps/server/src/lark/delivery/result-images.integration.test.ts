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
import { TestLarkCoordinator } from '../coordinator/test-fixture.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { resolveExplicitFinalContext } from './explicit-final.js';
import { LarkResultImageUploads } from './result-images.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const png = (label: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(label)]);
const answer = '改好了\n\n![登录页](./login.png)';

async function harness(options: { mode?: 'full-trust' | 'ask' | 'approve-reads'; enabled?: boolean; parts?: any[]; external?: boolean } = {}) {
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
      start: async () => {}, resume: async () => {}, stop: async () => {}, interrupt: async () => {},
      send: async prompt => {
        prompts.push(String(prompt));
        await gate;
        emit({ type: 'text', data: options.parts ? { text: '见图', parts: [{ type: 'text', text: '见图' }, ...options.parts] } : { text: answer } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    } satisfies AgentDriver)
  });
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd, env: {},
    permissionMode: mode, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const config = { appId: 'cli_images', appSecret: 'fake', workspace: cwd, defaultAgentId: 'mock', permissionMode: mode, listening: true, fullTrustConfirmed: true,
    preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: true, groupToolsAllowSend: true, pushIntervalMs: 1_000,
    hideTraceOnComplete: false, completionReactionOnly: false, silentProgress: false, urgentEnabled: false, pinLongTasks: false, resultCardImages: options.enabled ?? true,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off'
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
    getMessageItems: vi.fn(async () => []), callOpenApi: vi.fn(async () => ({ code: 0, data: {} }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const resultImages = new LarkResultImageUploads({ runtime, boundaryOf: async () => undefined, privatePaths: [], log });
  const createCoordinator = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, undefined, { store: repos.config, resultImages });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => { coordinator.stop(); release(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  const channel = `lark-card:${config.appId}`;
  const event: LarkMessageEvent = { messageId: 'om_origin', chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root', senderOpenId: 'ou_alice', senderType: 'user',
    messageType: 'text', content: JSON.stringify({ text: '改完截个图' }), mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }] };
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
    const tools = new LarkAgentToolsService(capabilities, repos.config, { resultImages, clientFactory: () => service as any, workbenchTask: id => runtime.getActiveTaskContext(id),
      authorizeTool: async () => {}, previewTool: async () => {},
      finalTaskContext: async (binding, task) => resolveExplicitFinalContext(await repos.channelMappings.list(channel), binding, task) });
    return tools.send(capabilities.environmentFor(session).dutydeck_group_tools_token!, { content, final: true, turn: capabilities.finalTurnToken(session.id, active.taskId, active.attemptId!) });
  };
  return { cwd, config, service, coordinator, createCoordinator, prompts, release, persisted, delivered, results, sendFinal };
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
