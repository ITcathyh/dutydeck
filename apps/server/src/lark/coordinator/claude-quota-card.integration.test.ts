import { defaultDriverProviders } from '../../driver-providers.js';
import { TestLarkCoordinator } from './test-fixture.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { claudeApiError } from '@dutydeck/pty-driver';
import type { AgentConfig, DriverContext, DriverFactory } from '@dutydeck/shared';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { buildLarkCard } from '../cards/layout.js';

/**
 * Claude 额度失败的结果卡，用真实 Runtime + SQLite 和受控 ACP driver 跑完整的飞书一轮：
 * 订阅额度（报错带重置时间）可能由 Claude 自己在重置后续跑，卡上不给「重试」；
 * 停旧会话没成时的说明只出现在本轮结果卡，重试后的新一轮不再带它，也不写进入站记录。
 */

const components = (value: any): any[] => {
  if (Array.isArray(value)) return value.flatMap(components);
  if (!value || typeof value !== 'object') return [];
  return [...(typeof value.tag === 'string' ? [value] : []), ...Object.values(value).flatMap(components)];
};
const hasRetryButton = (input: any) => components(buildLarkCard(input)).some(el => el.tag === 'button' && el.element_id === 'retry');
const limitError = (text: string) => claudeApiError({ type: 'assistant', uuid: randomUUID(), isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } })!.data;
const subscriptionLimit = "You've hit your session limit · resets 9:40pm (Asia/Shanghai)";
const gatewayLimit = 'API Error: 429 Too Many Requests';

function quotaFactory(replies: string[], sent: Array<{ sessionId: string; prompt: string }>): DriverFactory {
  const factory: DriverFactory = (configured, _protocol, emit, _onExit, sessionId, context) => {
    const ctx = context as DriverContext;
    return {
      start: async () => {
        if (ctx.protocol === 'controlled-v1' && ctx.native && !ctx.native.expected) {
          const expected = { nativeCreationId: randomUUID(), sessionKey: ctx.native.sessionKey, agent: configured.id, command: [process.execPath], cwd: configured.cwd ?? '/tmp', executionDomain: ctx.executionDomain };
          ctx.native.reserve(expected);
          ctx.native.confirmed({ ...expected, acpxRecordId: 'acp-record-1', backendSessionId: 'backend-1', defaults: {} });
        }
      },
      prepareSubmission: input => ctx.prepareSubmission(input),
      send: async input => {
        const prompt = typeof input === 'string' ? input : input.prompt;
        sent.push({ sessionId, prompt });
        if (typeof input !== 'string') input.onAccepted({ submissionId: input.submissionId, kind: 'provider_accepted', provider: 'acp', receiptRef: `prompt-result:${input.submissionId}`, digest: input.inputDigest });
        const reply = replies.shift();
        if (reply) emit({ type: 'error', data: limitError(reply) });
        else emit({ type: 'text', data: { text: '请求已完成' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      },
      interrupt: async () => {}, resume: async () => {}, stop: async () => {}, isStopped: async () => true,
      configureNative: async request => {
        const prepared = ctx.prepareSubmission({ taskId: 'configuration', attemptId: 'configuration', submissionId: request.operationId, prompt: '', executionOptions: { permissionMode: 'full-trust' as const } });
        return { context: prepared.nativeContextRef!, driverInstanceId: ctx.driverInstanceId, operationId: request.operationId, target: request.target, evidence: {} };
      }
    };
  };
  factory.controlledResources = () => true;
  return factory;
}

const message = (id: string): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', rootId: 'om_root', threadId: 'omt_topic',
  messageType: 'text', content: JSON.stringify({ text: '@_user_1 修一下构建' }), senderOpenId: 'ou_alice', senderType: 'user',
  mentions: [{ key: '@_user_1', name: 'Dutydeck', openId: 'ou_bot' }]
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(replies: string[], fallback = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'dd-claude-quota-card-'));
  const config: StoredLarkConfig = {
    appId: 'app', appSecret: 'fixture', name: 'Dutydeck', workspace: cwd, defaultAgentId: 'primary', ...(fallback ? { fallbackAgentId: 'spare' } : {}),
    fullTrustConfirmed: true, listening: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false,
    groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 60_000, hideTraceOnComplete: false,
    allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'danger', riskControlMode: 'off'
  };
  const agent: AgentConfig = { id: 'primary', name: 'Primary', command: 'unused', args: [], protocol: 'acp', cwd, env: {},
    permissionMode: 'full-trust', timeout: 0, capabilities: { pause: false, resume: true }, builtin: false };
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  const issued: any[] = [];
  const service = {
    addReaction: vi.fn(async () => ({ reactionId: 'r1' })), deleteReaction: vi.fn(async () => {}),
    reply: vi.fn(async (input: any) => { issued.push(input); return { messageId: `om_reply_${issued.length}` }; }),
    send: vi.fn(async (input: any) => { issued.push(input); return { messageId: `om_send_${issued.length}` }; }),
    replyText: vi.fn(async () => ({ messageId: 'om_text' })), update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
    getUserEmails: vi.fn(async () => ['alice@example.com']),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false }))
  };
  const sent: Array<{ sessionId: string; prompt: string }> = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(), driverIdleTimeoutMs: 0, workspaceRoot: join(cwd, 'worktrees'),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), driverFactory: quotaFactory(replies, sent)
  });
  await runtime.initialize([agent, ...(fallback ? [{ ...agent, id: 'spare', name: 'Spare' }] : [])]);
  const coordinator = new TestLarkCoordinator(runtime, service as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    Math.random, 'ou_bot', undefined, repos.channelMappings, undefined, undefined, undefined, { store: repos.config });
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => { coordinator.stop(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 600; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 10)); }
    throw new Error('condition not reached');
  };
  const result = async (id: string, turn: number) => {
    await until(() => issued.some(input => input.cardKind === 'result' && input.taskId === id && input.turn === turn));
    return issued.find(input => input.cardKind === 'result' && input.taskId === id && input.turn === turn);
  };
  return { config, repos, runtime, coordinator, issued, service, sent, until, result };
}

it('hides retry on a subscription usage-limit card that Claude may continue by itself', async () => {
  const h = await setup([subscriptionLimit]);
  await h.coordinator.handle(message('om_subscription'), h.config);
  const card = await h.result('om_subscription', 1);
  expect(card.state).toBe('failed');
  expect(JSON.stringify(buildLarkCard(card))).toContain('重置后回复「继续」');
  expect(hasRetryButton(card)).toBe(false);
});

it('keeps retry on a gateway 429 card without a reset time', async () => {
  const h = await setup([gatewayLimit]);
  await h.coordinator.handle(message('om_gateway'), h.config);
  const card = await h.result('om_gateway', 1);
  expect(card.state).toBe('failed');
  expect(JSON.stringify(buildLarkCard(card))).toContain('请等额度恢复后再重发');
  expect(hasRetryButton(card)).toBe(true);
});

it('shows a failed-stop note only on that result card, not after retry', async () => {
  const h = await setup([gatewayLimit], true);
  const stop = vi.spyOn(h.runtime, 'stop').mockRejectedValueOnce(new Error('stop unavailable'));
  await h.coordinator.handle(message('om_stop_failed'), h.config);
  const first = await h.result('om_stop_failed', 1);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(first.state).toBe('failed');
  expect(JSON.stringify(buildLarkCard(first))).toContain('旧会话未能确认停止，没有自动切换到兜底 Agent spare。');
  expect(hasRetryButton(first)).toBe(true);
  const inbox = async () => JSON.parse((await h.repos.config.get('lark.inbox.app.om_stop_failed'))!);
  expect(await inbox()).not.toHaveProperty('fallbackNote');

  const saved = async () => JSON.parse((await h.repos.channelMappings.get('lark-card:app', 'om_stop_failed'))!.extra!);
  await h.until(async () => Boolean((await saved()).final_message_id));
  const response = await h.coordinator.handleAction({ action: 'retry', task_id: 'om_stop_failed', turn: String(first.turn) },
    'ou_alice', { messageId: (await saved()).final_message_id, chatId: 'oc_group' });
  expect(response).toMatchObject({ type: 'success' });
  const second = await h.result('om_stop_failed', 2);
  expect(second.state).toBe('completed');
  expect(h.sent).toHaveLength(2);
  expect(h.sent[1]!.sessionId).toBe(h.sent[0]!.sessionId);
  const frames = [...h.issued, ...h.service.update.mock.calls.map(([input]) => input)].filter(input => input.turn === 2);
  expect(frames.length).toBeGreaterThan(1);
  for (const frame of frames) expect(JSON.stringify(buildLarkCard(frame))).not.toContain('未能确认停止');
  expect(await saved()).not.toHaveProperty('fallback_note');
  expect(await inbox()).not.toHaveProperty('fallbackNote');
});

// Once the quota fallback path has stopped the original session, Claude cannot continue by itself and a retry
// would go to that stopped session: the card drops both the 「继续」 advice and retry, without rewriting the stored event.
it.each([
  ['scope changed while stopping', subscriptionLimit],
  ['fallback failed to start', subscriptionLimit],
  ['scope changed while stopping', gatewayLimit],
] as const)('asks to resend, without retry or the continue advice, when the original session was stopped (%s, %s)', async (path, limit) => {
  const h = await setup([limit], true);
  const id = `om_${path === 'fallback failed to start' ? 'spare_failed' : 'scope_changed'}`;
  const stop = h.runtime.stop.bind(h.runtime);
  vi.spyOn(h.runtime, 'stop').mockImplementationOnce(async (...args) => {
    await stop(...args);
    if (path === 'scope changed while stopping') h.coordinator.parts.state.tasks.get(id)!.interruptRequested = true;
  });
  if (path === 'fallback failed to start') {
    const start = h.runtime.start.bind(h.runtime);
    vi.spyOn(h.runtime, 'start').mockImplementation(async input => {
      if (input.agentId === 'spare') throw new Error('spare unavailable');
      return start(input);
    });
  }
  await h.coordinator.handle(message(id), h.config);
  const card = await h.result(id, 1);
  const text = JSON.stringify(buildLarkCard(card));
  expect(card.state).toBe('failed');
  expect((await h.runtime.getSession(h.sent[0]!.sessionId))?.state).toBe('stopped');
  expect(h.sent).toHaveLength(1);
  expect(text).not.toContain('回复「继续」');
  expect(text).toContain('请等额度恢复后再重发');
  expect(text).toContain(`原文：${limit}`);
  expect(text).toContain(path === 'fallback failed to start' ? '兜底 Agent spare 启动失败' : '原会话已停止，没有切换到兜底 Agent spare。需要时请在额度恢复后重新发送原消息。');
  expect(text).not.toContain('点「重试」');
  expect(hasRetryButton(card)).toBe(false);
  const stored = (await h.runtime.getEvents(h.sent[0]!.sessionId)).find(event => event.type === 'error');
  expect(String((stored?.data as { message?: unknown }).message).includes('重置后回复「继续」')).toBe(limit === subscriptionLimit);
});
