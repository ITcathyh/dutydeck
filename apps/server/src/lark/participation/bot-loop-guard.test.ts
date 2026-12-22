import { createTestLarkCoordinator } from '../coordinator/test-fixture.js';
// 多 bot 互相 @ 的回合门禁回归。
//
// 真实事故形态：两个机器人互相 @，几千条消息把群刷爆，把它们移出群再拉回来还会复发。
// 唤醒判据里的 mentionsBot 分支不受 `!botSender` 约束，访问控制在没配成员名单时又对
// 任何机器人一律放行，群参与判定默认 off——三道闸一道都不封口，所以开启这项能力时必须自成一层。
//
// 这里用真实 SQLite 协作仓 + 真实 coordinator 接线，service 与 runtime 为 mock：
// 门禁的两条硬约束（门禁记录按小时分桶、被挡下不发群消息）
// 只有在真的读写同一张 decisions 表时才能被锁住。
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installLarkHook } from '../security/hooks.js';
import Database from 'better-sqlite3';
import { createCollaborationSchema } from '../../../../../packages/storage/src/collaboration-migration.js';
import { createCollaborationRepository } from '../../../../../packages/storage/src/collaboration.js';
import {
  BOT_LOOP_DEPTH_LIMIT, BOT_LOOP_GATE, BOT_TURN_RECORD,
  countDecisionUsage, type CollaborationSnapshot, type ConfigRepository, type TaskRecord
} from '@dutydeck/shared';
import { LarkGroupParticipation } from './group-participation.js';
import { TRUSTED_BOT_REF } from './rules.js';
import { senderGroupMention } from '../../bots/card-mentions.js';
import { LarkWorkflowInteractions } from '../workflow/interactions.js';
import { queryDispositions } from '../inbox/disposition.js';
import { LarkServiceError } from '../api/client.js';
import type { LarkGroupManager } from '../groups/management.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { StoredLarkConfig } from '../../bots/config.js';

// These simulated Agents have a ready Hook; native Hook verification is covered in lark/security/hooks.test.ts.
vi.mock('../security/hooks.js', async importOriginal => ({
  ...await importOriginal<typeof import('../security/hooks.js')>(),
  larkHookStatus: async (agentId?: string) => ({ agentId, supported: true, installed: true, writable: true, trustRequired: false })
}));

const scope = { appId: 'cli_guard', chatId: 'oc_guard' };
const config: StoredLarkConfig = {
  appId: scope.appId, appSecret: 'test', listening: true, defaultAgentId: 'codex', workspace: '/tmp', fullTrustConfirmed: true,
  permissionMode: 'ask', preInjectPrompt: '', groupToolsEnabled: false, groupToolsAllowSend: false, structuredAskCards: false,
  botLoopGuard: true,
  groupCardMention: false, pushIntervalMs: 1000, hideTraceOnComplete: false,
  allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: true,
  highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'danger', riskControlMode: 'off'
};

const mentionsDock = [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }];
const botMessage = (id: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: scope.chatId, chatType: 'group', messageType: 'text', content: JSON.stringify({ text: '继续处理' }),
  createTime: '1789707600000', senderOpenId: 'ou_peer_bot', senderType: 'app', mentions: mentionsDock, ...patch
});
const humanMessage = (id: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent =>
  botMessage(id, { senderOpenId: 'ou_alice', senderType: 'user', ...patch });

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function harness(clock: { now: Date } = { now: new Date('2026-09-18T10:00:00.000Z') }, options: { groupManager?: LarkGroupManager; workflow?: boolean; config?: StoredLarkConfig; service?: Record<string, unknown>; canOperate?: () => Promise<boolean>; getTasks?: (sessionId: string) => Promise<TaskRecord[]> } = {}) {
  const current = options.config ?? config;
  const db = new Database(':memory:'); createCollaborationSchema(db);
  const repository = createCollaborationRepository(db);
  const service = {
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    replyText: vi.fn(async () => ({ messageId: 'om_sent' })), sendText: vi.fn(async () => ({ messageId: 'om_sent' })),
    addReaction: vi.fn(async () => ({ reactionId: 'reaction' })), deleteReaction: vi.fn(async () => {}),
    send: vi.fn(async () => ({ messageId: 'om_card' })), reply: vi.fn(async () => ({ messageId: 'om_card' })),
    update: vi.fn(async () => ({ messageId: 'om_card' })),
    ...options.service
  };
  const decider = { decide: vi.fn(async (_c: StoredLarkConfig, _s: CollaborationSnapshot) => ({ action: 'silent' as const, reason: '无需回复', evidenceIds: [], updates: [] })), respond: vi.fn() };
  const records = new Map<string, string>([['lark.bots', JSON.stringify([current])]]);
  const store: ConfigRepository = {
    get: async key => records.get(key), set: async (key, value) => { records.set(key, value); },
    list: async prefix => [...records].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    compareAndSet: async (key, expected, value) => {
      if (records.get(key) !== expected) return false;
      records.set(key, value); return true;
    }
  };
  const participation = new LarkGroupParticipation({
    repository, inboxStore: store, canOperate: options.canOperate,
    decider,
    authorize: vi.fn(async () => true), readConfig: async () => current, serviceFor: () => service as any,
    readGroupDescription: async () => '门禁测试群', listScopes: async () => [scope], debounceMs: 10_000,
    now: () => clock.now
  });
  const session = { id: 's1', protocol: 'acp', state: 'idle', agentId: 'codex', cwd: '/tmp', permissionMode: 'ask', createdAt: '', updatedAt: '' };
  const runtime = {
    start: vi.fn(async () => session), getSession: vi.fn(async () => session), subscribe: vi.fn(() => vi.fn()),
    getTasks: options.getTasks,
    send: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), resolvePermission: vi.fn(async () => {})
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const peerBotAuthorized = vi.fn(async () => true);
  const coordinator = createTestLarkCoordinator(current, runtime as any, service as any, log, Math.random, 'ou_bot',
    peerBotAuthorized, undefined, async () => 'group', undefined, options.groupManager, { participation, store });
  cleanups.push(async () => { coordinator.stop(); await participation.close(); if (db.open) db.close(); });
  return { repository, participation, coordinator, runtime, service, log, clock, decider, peerBotAuthorized, store };
}

const decisions = (h: ReturnType<typeof harness>) => h.repository.listDecisions(scope, 500);
const gateRecords = async (h: ReturnType<typeof harness>) =>
  (await decisions(h)).filter(item => (item.inputSnapshot as { gate?: string }).gate === BOT_LOOP_GATE);
const turnRecords = async (h: ReturnType<typeof harness>) =>
  (await decisions(h)).filter(item => (item.inputSnapshot as { gate?: string }).gate === BOT_TURN_RECORD);
const disposition = async (h: ReturnType<typeof harness>, messageId: string) =>
  (await queryDispositions(h.store, { appId: scope.appId, messageId }))[0];

describe('协调器的机器人回合额度', () => {
  it('SDK 重投和并发入站只接一次，同一来源仍可接满三轮', async () => {
    const h = harness();
    const first = botMessage('om_duplicate', { threadId: 'omt_same' });
    await Promise.all(Array.from({ length: 5 }, () => h.coordinator.receive(first, config)));
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
    expect(await disposition(h, first.messageId)).toMatchObject({ duplicateCount: 4, duplicateReason: 'duplicate_delivery' });

    const second = botMessage('om_concurrent_duplicate', { threadId: first.threadId });
    await Promise.all(Array.from({ length: 5 }, () => h.coordinator.handle(second, config)));
    await h.coordinator.handle(botMessage('om_third', { threadId: first.threadId }), config);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(3));
    expect(await turnRecords(h)).toHaveLength(3);

    const fourth = botMessage('om_fourth', { threadId: first.threadId, senderOpenId: 'ou_another_bot' });
    await h.coordinator.receive(fourth, config);
    await vi.waitFor(async () => expect(await disposition(h, fourth.messageId)).toMatchObject({
      state: 'ignored', reason: 'bot_loop_guard', detail: expect.stringContaining('连续 3 轮')
    }));
    expect(h.runtime.send).toHaveBeenCalledTimes(3);
  });

  it.each(['managed', 'static'] as const)('%s：无权的机器人消耗零轮，别的机器人仍能接满三轮', async kind => {
    const current = { ...config, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }],
      allowedBots: [{ openId: 'ou_allowed_bot', name: 'Allowed' }] };
    const groupManager = kind === 'managed' ? {
      externalStatus: async () => ({ state: 'internal', denied: false }),
      resolved: async (snapshot: StoredLarkConfig) => ({ ...snapshot, managedGroup: { bindingId: 'binding', revision: 1 } }),
      authorize: async (_app: string, _chat: string, sender: string) => ({ allowed: sender === 'ou_allowed_bot', code: 'talk_required', reason: '测试群授权' }),
      recordRun: async () => {}
    } as unknown as LarkGroupManager : undefined;
    const h = harness(undefined, { config: current, groupManager });
    const threadId = 'omt_same';
    for (let index = 0; index < 3; index++) {
      const id = `om_denied_${index}`;
      await h.coordinator.receive(botMessage(id, { threadId }), current);
      await vi.waitFor(async () => expect(await disposition(h, id)).toMatchObject({ state: expect.stringMatching(/^(ignored|failed)$/), reason: 'access_denied' }));
    }
    expect(h.runtime.send).not.toHaveBeenCalled();
    expect((await turnRecords(h)).map(item => item.inputSnapshot.messageId)).toEqual([]);
    expect(h.service.reply).toHaveBeenCalledTimes(kind === 'managed' ? 0 : 1);
    expect(h.service.addReaction).not.toHaveBeenCalled();
    for (let index = 0; index < 3; index++) {
      await h.coordinator.handle(botMessage(`om_allowed_${index}`, { threadId, senderOpenId: 'ou_allowed_bot' }), current);
    }
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(3));
    expect(await turnRecords(h)).toHaveLength(3);
  });

  it.each([true, false])('botLoopGuard=%s：同话题末轮中断后，短控制语先核对机器人白名单', async botLoopGuard => {
    const current = { ...config, botLoopGuard, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }],
      allowedBots: [{ openId: 'ou_allowed_bot', name: 'Allowed' }] };
    const tasks: TaskRecord[] = [];
    const h = harness(undefined, { config: current, getTasks: async () => tasks });
    const threadId = 'omt_interrupted';
    await h.coordinator.handle(humanMessage('om_original_turn', { threadId }), current);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
    tasks.push({ id: 'task_interrupted', sessionId: 's1', prompt: '处理原请求', status: 'interrupted', createdAt: '', updatedAt: '' });

    const control = (id: string, word: string, senderOpenId = 'ou_peer_bot') =>
      botMessage(id, { threadId, senderOpenId, content: JSON.stringify({ text: `@_user_1 ${word}` }) });
    const denied = async (word: string, index: number) => {
      const event = control(`om_denied_control_${index}`, word);
      await h.coordinator.receive(event, current);
      await vi.waitFor(async () => expect(await disposition(h, event.messageId)).toMatchObject({ reason: 'access_denied' }));
    };
    for (const [index, word] of ['继续', '接着做', '接着来'].entries()) await denied(word, index);
    expect(await turnRecords(h)).toHaveLength(0);
    expect(h.service.replyText).not.toHaveBeenCalled();
    for (const [index, word] of ['停', '停一下', '先停', '别做了', '停止', '重来', '重新做', '再来一次'].entries()) await denied(word, index + 3);
    expect(h.runtime.send).toHaveBeenCalledOnce();
    expect(h.runtime.interrupt).not.toHaveBeenCalled();
    expect(h.service.replyText).not.toHaveBeenCalled();
    expect(await turnRecords(h)).toHaveLength(0);

    await h.coordinator.handle(control('om_allowed_continue', '接着做！', 'ou_allowed_bot'), current);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(2));
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_allowed_continue', text: '好，接着上一轮做。' }));
    await h.coordinator.handle(humanMessage('om_human_continue', { threadId, content: '{"text":"@_user_1 继续"}' }), current);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(3));
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_human_continue', text: '好，接着上一轮做。' }));
    expect(await turnRecords(h)).toHaveLength(botLoopGuard ? 1 : 0);
    expect(await gateRecords(h)).toHaveLength(0);
  });

  it('多台轮换共用三轮，其余话题和真人接话后各自可继续', async () => {
    const h = harness();
    const burst = Array.from({ length: 6 }, (_, index) => botMessage(`om_rotate_${index}`, {
      threadId: 'omt_main', senderOpenId: index < 2 ? 'ou_peer_0' : `ou_peer_${index % 2}`
    }));
    await Promise.all(burst.map(event => h.coordinator.handle(event, config)));
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(3));
    expect((await turnRecords(h)).map(item => item.inputSnapshot.messageId).sort()).toEqual(burst.slice(0, 3).map(event => event.messageId));
    for (const event of burst.slice(3)) {
      expect(h.service.addReaction).not.toHaveBeenCalledWith(event.messageId, expect.anything());
      expect(h.service.reply).not.toHaveBeenCalledWith(expect.objectContaining({ taskId: event.messageId }));
    }

    await h.coordinator.handle(botMessage('om_other_topic', { threadId: 'omt_other' }), config);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(4));
    await h.coordinator.handle(humanMessage('om_human_elsewhere', { threadId: 'omt_other', mentions: [] }), config);
    await h.coordinator.handle(botMessage('om_main_still_blocked', { threadId: 'omt_main' }), config);
    expect(await turnRecords(h)).toHaveLength(4);
    await h.coordinator.handle(humanMessage('om_human_replies', { threadId: 'omt_main', mentions: [] }), config);
    await h.coordinator.handle(botMessage('om_after_human', { threadId: 'omt_main' }), config);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(5));
    expect(await turnRecords(h)).toHaveLength(5);
  });

  it.each(['execution_denied', 'identity_failed', 'bot_loop_guard'] as const)('校验异常 %s 留去向、静默、保留三轮额度', async reason => {
    const current = { ...config, groupToolsEnabled: true };
    const h = harness(undefined, { config: current });
    if (reason === 'execution_denied') {
      vi.spyOn(h.coordinator.parts.core, 'requireExecution').mockRejectedValueOnce(new LarkServiceError('LARK_EXECUTION_POLICY_DENIED', '没有执行权限', 403));
    } else if (reason === 'identity_failed') {
      h.peerBotAuthorized.mockRejectedValueOnce(new Error('identity unavailable'));
    } else {
      vi.spyOn(h.repository, 'recordDecision').mockRejectedValueOnce(new Error('decision write unavailable'));
    }
    const event = botMessage('om_unavailable', { threadId: 'omt_same' });
    await h.coordinator.receive(event, current);
    await vi.waitFor(async () => expect(await disposition(h, event.messageId)).toMatchObject({ state: 'ignored', reason }));
    if (reason === 'bot_loop_guard') expect(await disposition(h, event.messageId)).toMatchObject({ detail: '机器人回合门禁判定失败' });
    expect(await turnRecords(h)).toHaveLength(0);
    expect(h.runtime.start).not.toHaveBeenCalled();
    expect(h.service.addReaction).not.toHaveBeenCalled();
    expect(h.service.reply).not.toHaveBeenCalled(); expect(h.service.send).not.toHaveBeenCalled();
    expect(h.service.replyText).not.toHaveBeenCalled(); expect(h.service.sendText).not.toHaveBeenCalled();
    for (let index = 0; index < 3; index++) {
      await h.coordinator.handle(botMessage(`om_available_${index}`, { threadId: event.threadId }), current);
    }
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(3));
    expect(await turnRecords(h)).toHaveLength(3);
  });

  it('拒绝回执发送失败后，另一台被拒的机器人也不触发补发', async () => {
    const current = { ...config, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] };
    const h = harness(undefined, { config: current });
    h.service.reply.mockRejectedValueOnce(new Error('delivery unknown'));
    await h.coordinator.handle(botMessage('om_refusal_failed'), current);
    await h.coordinator.handle(botMessage('om_refusal_again', { senderOpenId: 'ou_another_bot' }), current);
    expect(h.service.reply).toHaveBeenCalledOnce();
    expect(h.service.send).not.toHaveBeenCalled();
    expect(h.service.replyText).not.toHaveBeenCalled(); expect(h.service.sendText).not.toHaveBeenCalled();
    expect(h.service.addReaction).not.toHaveBeenCalled();
    expect(h.runtime.start).not.toHaveBeenCalled();
    expect(await turnRecords(h)).toHaveLength(0);
    expect(await disposition(h, 'om_refusal_again')).toMatchObject({ state: 'ignored', reason: 'access_denied', detail: expect.stringContaining('不再回复拒绝说明') });
  });

  it('首张进度卡未送达并重试时，同一收件只占首次受理的一轮', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = harness();
      const event = botMessage('om_retry_card');
      h.service.reply.mockRejectedValueOnce(new Error('first card unavailable'));
      await h.coordinator.handle(event, config);
      await vi.waitFor(() => expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ messageId: event.messageId }), '首张进度卡没送达，稍后重试这条请求'));
      expect(h.runtime.send).not.toHaveBeenCalled();
      for (let index = 0; index < 2; index++) {
        await h.coordinator.handle(botMessage(`om_after_card_failure_${index}`, { content: JSON.stringify({ text: `处理另一件事 ${index}` }) }), config);
      }
      await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(3));
      expect(await turnRecords(h)).toHaveLength(3);
      expect(await gateRecords(h)).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('真人接话与回合留痕并发时，旧回合不会覆盖清零结果', async () => {
    const h = harness();
    const record = h.repository.recordDecision.bind(h.repository);
    const release = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    vi.spyOn(h.repository, 'recordDecision').mockImplementationOnce(async decision => {
      writeStarted.resolve();
      await release.promise;
      return record(decision);
    });
    const threadId = 'omt_same';
    const old = h.coordinator.handle(botMessage('om_before_human', { threadId }), config);
    const noteHuman = vi.spyOn(h.participation, 'noteHumanMessage');
    let human: Promise<void> | undefined;
    try {
      await writeStarted.promise;
      human = h.coordinator.handle(humanMessage('om_concurrent_human', { threadId, mentions: [] }), config);
      await vi.waitFor(() => expect(noteHuman).toHaveBeenCalledOnce());
    } finally { release.resolve(); await Promise.all([old, human]); }
    for (let index = 0; index < 3; index++) await h.coordinator.handle(botMessage(`om_after_human_${index}`, { threadId }), config);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(4));
    expect(await turnRecords(h)).toHaveLength(4);
    expect(await gateRecords(h)).toHaveLength(0);
  });

  it('在原群引用消息问原因，区分已满、拒绝和重投；其他群看不到该去向', async () => {
    const current = { ...config, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], allowedBots: [{ openId: 'ou_peer_bot', name: 'Peer' }] };
    const h = harness(undefined, { config: current, canOperate: async () => true });
    const threadId = 'omt_same';
    await h.coordinator.receive(botMessage('om_no_access', { threadId, senderOpenId: 'ou_other_bot' }), current);
    await vi.waitFor(async () => expect(await disposition(h, 'om_no_access')).toMatchObject({ reason: 'access_denied' }));
    const first = botMessage('om_accepted_once', { threadId });
    await h.coordinator.receive(first, current);
    await h.coordinator.receive(first, current);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
    for (let index = 0; index < 2; index++) await h.coordinator.handle(botMessage(`om_fill_why_${index}`, { threadId }), current);
    await h.coordinator.receive(botMessage('om_over_limit', { threadId }), current);
    await vi.waitFor(async () => expect(await disposition(h, 'om_over_limit')).toMatchObject({ reason: 'bot_loop_guard' }));
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledTimes(3));

    const ask = (id: string, parentId: string, chatId = scope.chatId) => h.coordinator.handle(humanMessage(id, {
      parentId, chatId, threadId, content: JSON.stringify({ text: '@_user_1 刚才为什么没回' })
    }), current);
    await ask('om_why_over', 'om_over_limit');
    await ask('om_why_denied', 'om_no_access');
    await ask('om_why_duplicate', first.messageId);
    await ask('om_why_other_chat', 'om_over_limit', 'oc_other');
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_why_over', text: expect.stringContaining('连续 3 轮机器人消息') }));
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_why_denied', text: expect.stringContaining('发送人没有访问权限') }));
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_why_duplicate', text: expect.stringContaining('重复投递') }));
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_why_other_chat', text: expect.not.stringContaining('连续 3 轮机器人消息') }));
    expect(h.decider.decide).not.toHaveBeenCalled();
    expect(h.runtime.send).toHaveBeenCalledTimes(3);
  });
});

describe.each(['off', 'observe', 'selective'] as const)('机器人定向交接（participation=%s）', mode => {
  async function configuredHarness() {
    const h = harness();
    await h.repository.updateSettings(scope, { expectedRevision: 0, participation: mode }, 'owner');
    return h;
  }
  const restrictedConfig: StoredLarkConfig = { ...config, groupToolsEnabled: true,
    allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], riskControlMode: 'enforced' };

  it.each(['peer', 'allowlist'] as const)('允许通过%s授权的机器人@，保留机器人身份与工具风险限制', async authorization => {
    const h = await configuredHarness();
    const workspace = await mkdtemp(join(tmpdir(), 'dutydeck-bot-loop-hook-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    await installLarkHook('codex', workspace);
    const current = { ...restrictedConfig, workspace, ...(authorization === 'allowlist' ? { peerBotsAllowed: false,
      allowedBots: [{ openId: 'ou_peer_bot', name: 'Peer' }] } : {}) };
    if (authorization === 'allowlist') h.peerBotAuthorized.mockResolvedValue(false);
    await h.coordinator.handleWithBotConfig(botMessage('om_peer_request'), current);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
    await h.participation.flush(scope);
    expect(h.peerBotAuthorized).toHaveBeenCalledWith(scope.chatId, 'ou_peer_bot');
    expect(h.runtime.send.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ enabled: true, authorized: false })]));
    expect(h.decider.decide).not.toHaveBeenCalled();
    expect(await turnRecords(h)).toHaveLength(1);
    if (mode !== 'off') {
      const observation = (await h.repository.listObservations(scope)).find(item => item.eventId === 'om_peer_request');
      expect(observation?.senderKind).toBe('bot');
      expect(observation?.refs).not.toContain('dutydeck:explicit');
    }
  });

  it('未@的不受信机器人消息不启动执行或只读判定', async () => {
    const h = await configuredHarness();
    h.peerBotAuthorized.mockResolvedValue(false);
    await h.coordinator.handleWithBotConfig(botMessage('om_bot_chat', { mentions: [] }), { ...restrictedConfig, mentionPolicy: 'never' });
    await h.participation.flush(scope);
    expect(h.runtime.start).not.toHaveBeenCalled();
    expect(h.decider.decide).not.toHaveBeenCalled();
    expect(h.service.addReaction).not.toHaveBeenCalled();
    expect(await turnRecords(h)).toHaveLength(0);
    expect(await decisions(h)).toHaveLength(0);
    // 核对同伴要读群成员：只在按需、积极档没 @ 的机器人消息上查。
    if (mode !== 'selective') expect(h.peerBotAuthorized).not.toHaveBeenCalled();
  });

  it.each(['untrusted', 'disabled'] as const)('拒绝%s的peer机器人，不绕过现有访问授权', async reason => {
    const h = await configuredHarness();
    h.peerBotAuthorized.mockResolvedValue(reason !== 'untrusted');
    await h.coordinator.handleWithBotConfig(botMessage('om_denied_peer'), { ...restrictedConfig, peerBotsAllowed: reason !== 'disabled' });
    await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskName: '访问被拒绝' })));
    expect(h.runtime.start).not.toHaveBeenCalled();
    expect(h.decider.decide).not.toHaveBeenCalled();
  });

  it('定向交接仍受循环门禁限制，拦截时不发回执', async () => {
    const h = await configuredHarness();
    for (let index = 0; index < BOT_LOOP_DEPTH_LIMIT; index++) {
      await h.participation.guardBotTurn(botMessage(`om_fill_${index}`, { threadId: 'omt_same' }), restrictedConfig, { botOpenId: 'ou_bot' });
    }
    await h.coordinator.handle(botMessage('om_blocked', { threadId: 'omt_same' }), restrictedConfig);
    expect(h.runtime.start).not.toHaveBeenCalled();
    expect(h.service.addReaction).not.toHaveBeenCalled();
    expect(h.service.send).not.toHaveBeenCalled(); expect(h.service.reply).not.toHaveBeenCalled();
    expect(h.service.sendText).not.toHaveBeenCalled(); expect(h.service.replyText).not.toHaveBeenCalled();
    expect(await gateRecords(h)).toHaveLength(1);
    expect(await turnRecords(h)).toHaveLength(BOT_LOOP_DEPTH_LIMIT);
  });
});

describe('Tag托管群与引用工作流的机器人边界', () => {
  it.each([true, false])('托管群授权allowed=%s决定能否接入机器人任务', async allowed => {
    const groupManager = {
      externalStatus: async () => ({ state: 'internal', denied: false }),
      resolved: vi.fn(async (current: StoredLarkConfig) => ({ ...current, managedGroup: { bindingId: 'binding', revision: 1 } })),
      authorize: vi.fn(async () => ({ allowed, code: allowed ? 'allowed' : 'talk_required', reason: '测试群授权' })),
      recordRun: vi.fn(async () => {})
    };
    const h = harness(undefined, { groupManager: groupManager as any });
    await h.repository.updateSettings(scope, { expectedRevision: 0, participation: 'selective' }, 'owner');
    await h.coordinator.handle(botMessage('om_managed_peer'), config);
    expect(groupManager.authorize).toHaveBeenCalledWith(scope.appId, scope.chatId, 'ou_peer_bot', 'task.create', undefined, { memberObserved: true });
    if (allowed) {
      await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
      expect(groupManager.recordRun).toHaveBeenCalled();
      // 只数收到时那一枚 OK：这一轮结束时还会另贴一枚状态表情。
      expect(h.service.addReaction.mock.calls.filter(call => (call as unknown[])[1] === 'OK')).toHaveLength(1);
    } else {
      expect(h.runtime.start).not.toHaveBeenCalled(); expect(h.runtime.send).not.toHaveBeenCalled();
      expect(h.service.addReaction).not.toHaveBeenCalled();
      expect(h.service.reply).not.toHaveBeenCalled(); expect(h.service.send).not.toHaveBeenCalled();
      expect(h.service.replyText).not.toHaveBeenCalled(); expect(h.service.sendText).not.toHaveBeenCalled();
    }
    expect(h.decider.decide).not.toHaveBeenCalled();
  });

  it.each([false, true])('无@引用审批仍拒绝机器人操作，depth门禁=%s时不发拒绝回执', async blocked => {
    const h = harness(undefined, { workflow: true });
    await h.repository.updateSettings(scope, { expectedRevision: 0, participation: 'selective' }, 'owner');
    await h.store.set(`lark.interaction.${scope.appId}.permission`, JSON.stringify({
      id: 'permission', appId: scope.appId, sessionId: 's1', taskId: 'task', turn: 1, boot: 'boot',
      kind: 'permission', nativeId: 'native_permission', question: '批准操作？', state: 'pending',
      cardId: 'om_permission', event: humanMessage('om_original'), updatedAt: h.clock.now.toISOString()
    }));
    const respond = vi.spyOn(LarkWorkflowInteractions.prototype, 'respond');
    cleanups.push(() => { respond.mockRestore(); });
    if (blocked) for (let index = 0; index < BOT_LOOP_DEPTH_LIMIT; index++) {
      await h.participation.guardBotTurn(botMessage(`om_fill_${index}`), config, { botOpenId: 'ou_bot' });
    }
    await h.coordinator.handle(botMessage('om_quote', { mentions: [], parentId: 'om_permission', content: '{"text":"/approve"}' }), config);
    expect(respond).not.toHaveBeenCalled(); expect(h.runtime.resolvePermission).not.toHaveBeenCalled();
    expect(h.runtime.start).not.toHaveBeenCalled(); expect(h.runtime.send).not.toHaveBeenCalled();
    expect(h.decider.decide).not.toHaveBeenCalled();
    if (blocked) {
      expect(h.service.addReaction).not.toHaveBeenCalled();
      expect(h.service.reply).not.toHaveBeenCalled(); expect(h.service.send).not.toHaveBeenCalled();
      expect(h.service.replyText).not.toHaveBeenCalled(); expect(h.service.sendText).not.toHaveBeenCalled();
      expect(await gateRecords(h)).toHaveLength(1);
    } else {
      expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ markdown: '任务操作需由人类成员发起。' }));
      expect(await turnRecords(h)).toHaveLength(0);
    }
  });
});

describe('多 bot 互相 @ 的可选门禁', () => {
  it('默认关闭时不记录或拦截连续机器人回合', async () => {
    const h = harness();
    const disabled = { ...config, botLoopGuard: false };
    for (let index = 0; index < BOT_LOOP_DEPTH_LIMIT + 2; index++) {
      expect(await h.participation.guardBotTurn(botMessage(`om_disabled_${index}`, { threadId: 'omt_disabled' }), disabled, { botOpenId: 'ou_bot' })).toBeUndefined();
    }
    expect(await gateRecords(h)).toHaveLength(0);
    expect(await turnRecords(h)).toHaveLength(0);
  });

  it('同一话题内连续机器人往返达到上限后停止响应', async () => {
    const h = harness();
    for (let index = 0; index < BOT_LOOP_DEPTH_LIMIT; index++) {
      expect(await h.participation.guardBotTurn(botMessage(`om_bot_${index}`, { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
    }
    const blocked = await h.participation.guardBotTurn(botMessage('om_bot_over', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' });
    expect(blocked).toContain(String(BOT_LOOP_DEPTH_LIMIT));
    // 挡下之后不再累加，后续每条依旧被挡，且不写新的回合记录。
    for (let index = 0; index < 20; index++) {
      expect(await h.participation.guardBotTurn(botMessage(`om_bot_over_${index}`, { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBe(blocked);
    }
    expect(await turnRecords(h)).toHaveLength(BOT_LOOP_DEPTH_LIMIT);
    // 门禁留痕按小时分桶：21 条被挡下的消息只留一条记录，
    // 否则几百条门禁记录会把 500 条统计窗口占满，用量从此再也读不准。
    expect(await gateRecords(h)).toHaveLength(1);
  });

  it('同一 tick 并发涌入的机器人消息不会一起读到同一份用量后集体放行', async () => {
    // coordinator.handle 由长连接 fire-and-forget 调起，刷屏事故的形态正是「一批同时到」。
    // 门禁是跨 await 的读-改-写，不按群串行就会在最该生效的场景失效。
    const h = harness();
    const burst = await Promise.all(Array.from({ length: BOT_LOOP_DEPTH_LIMIT + 5 }, (_, index) =>
      h.participation.guardBotTurn(botMessage(`om_burst_${index}`, { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })));
    expect(burst.filter(reason => reason === undefined)).toHaveLength(BOT_LOOP_DEPTH_LIMIT);
    expect(await turnRecords(h)).toHaveLength(BOT_LOOP_DEPTH_LIMIT);
    expect((h.participation as any).botTurnChain.size).toBe(0);
  });

  it('前项记录失败会拒绝，已排队的后项仍从未提交的深度继续，完成后释放群键', async () => {
    const h = harness();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const failure = new Error('record unavailable');
    const record = vi.spyOn(h.repository, 'recordDecision').mockImplementationOnce(async () => {
      started(); await gate; throw failure;
    });
    const first = h.participation.guardBotTurn(botMessage('om_failed'), config, { botOpenId: 'ou_bot' });
    const second = h.participation.guardBotTurn(botMessage('om_after_failure'), config, { botOpenId: 'ou_bot' });
    const settled = Promise.allSettled([first, second]);
    try {
      await entered;
      expect(record).toHaveBeenCalledOnce();
      expect((h.participation as any).botTurnDepth.size).toBe(0);
      expect((h.participation as any).botTurnChain.size).toBe(1);
      release();
      expect(await settled).toEqual([{ status: 'rejected', reason: failure }, { status: 'fulfilled', value: undefined }]);
      expect(await turnRecords(h)).toEqual([expect.objectContaining({ reason: '机器人触发的回合，同话题连续第 1 轮' })]);
      expect((h.participation as any).botTurnChain.size).toBe(0);
    } finally { release(); await settled; }
  });

  it('人类触发的回合把连续深度清零，机器人可以重新接话', async () => {
    const h = harness();
    for (let index = 0; index < BOT_LOOP_DEPTH_LIMIT; index++) {
      await h.participation.guardBotTurn(botMessage(`om_bot_${index}`, { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' });
    }
    expect(await h.participation.guardBotTurn(botMessage('om_bot_over', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBeTruthy();
    expect(await h.participation.guardBotTurn(humanMessage('om_human', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
    expect(await h.participation.guardBotTurn(botMessage('om_bot_after', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
  });

  it('换话题的机器人回合不限次数，且不占人类判定用量', async () => {
    const h = harness();
    for (let index = 0; index < 20; index++) {
      expect(await h.participation.guardBotTurn(botMessage(`om_bot_${index}`, { threadId: `omt_${index}` }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
    }
    expect(await turnRecords(h)).toHaveLength(20);
    // 机器人回合记录不是模型判定，人类的每小时判定预算不能被它们吃掉。
    expect(countDecisionUsage(await decisions(h), Date.parse('2026-09-18T10:00:00.000Z') - 3_600_000)).toBe(0);
  });

  it('coordinator 在唤醒前咨询门禁：挡下的机器人消息不派活、不发任何群消息', async () => {
    const h = harness();
    await h.coordinator.handle(botMessage('om_bot_first'), config);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
    const sent = h.service.send.mock.calls.length + h.service.reply.mock.calls.length
      + h.service.sendText.mock.calls.length + h.service.replyText.mock.calls.length;

    // 把同一话题的连续深度用满，下一条机器人消息必然被门禁挡下。
    for (let index = 1; index < BOT_LOOP_DEPTH_LIMIT; index++) {
      await h.participation.guardBotTurn(botMessage(`om_fill_${index}`), config, { botOpenId: 'ou_bot' });
    }
    await h.coordinator.handle(botMessage('om_bot_blocked'), config);
    expect(h.runtime.send).toHaveBeenCalledOnce();
    expect(h.service.send.mock.calls.length + h.service.reply.mock.calls.length
      + h.service.sendText.mock.calls.length + h.service.replyText.mock.calls.length).toBe(sent);
    expect(await gateRecords(h)).toHaveLength(1);
  });

  it('coordinator 不拦人类消息', async () => {
    const h = harness();
    for (let index = 0; index < BOT_LOOP_DEPTH_LIMIT + 1; index++) {
      await h.participation.guardBotTurn(botMessage(`om_fill_${index}`), config, { botOpenId: 'ou_bot' });
    }
    await h.coordinator.handle(humanMessage('om_human'), config);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
  });
});

describe('受信机器人没 @ 的消息走群参与判定', () => {
  // 发起人名单受限，没配名单时「任何机器人都能访问」的放行不算受信，单独验证。
  const trusted: StoredLarkConfig = { ...config, name: 'Dock', groupToolsEnabled: true, botLoopGuard: false, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] };
  const unmentioned = (id: string, patch: Partial<LarkMessageEvent> = {}) => botMessage(id, { mentions: [], content: JSON.stringify({ text: 'Dock 帮我看下发布单' }), threadId: 'omt_peer', ...patch });
  async function trustedHarness(current: StoredLarkConfig = trusted, service?: Record<string, unknown>) {
    const h = harness(undefined, { config: current, ...(service ? { service } : {}) });
    await h.repository.updateSettings(scope, { expectedRevision: 0, participation: 'selective' }, 'owner');
    const dispatch = vi.fn((incoming: LarkMessageEvent, latest: StoredLarkConfig) => h.coordinator.adopt(incoming, latest));
    h.participation.setDispatcher(scope.appId, dispatch, undefined, (latest, chatId, openId) => h.coordinator.trustsBotSender(latest, chatId, openId));
    return { ...h, dispatch, current };
  }
  const observation = async (h: ReturnType<typeof harness>, id: string) => (await h.repository.listObservations(scope)).find(item => item.eventId === id);
  const ruleDecisions = async (h: ReturnType<typeof harness>) => (await decisions(h)).filter(item => (item.inputSnapshot as { gate?: string }).gate === undefined);

  it.each(['peer', 'allowlist'] as const)('通过%s受信的机器人叫名字：判为在叫我，按机器人身份起任务', async via => {
    const workspace = await mkdtemp(join(tmpdir(), 'dutydeck-trusted-bot-hook-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    await installLarkHook('codex', workspace);
    const enforced = { ...trusted, workspace, riskControlMode: 'enforced' as const };
    const current = via === 'peer' ? enforced : { ...enforced, peerBotsAllowed: false, allowedBots: [{ openId: 'ou_peer_bot', name: 'Peer' }] };
    const h = await trustedHarness(current);
    if (via === 'allowlist') h.peerBotAuthorized.mockResolvedValue(false);
    await h.coordinator.handle(unmentioned('om_peer_named'), current);
    expect(h.runtime.send).not.toHaveBeenCalled();
    expect(await observation(h, 'om_peer_named')).toMatchObject({ senderKind: 'bot', refs: expect.arrayContaining([TRUSTED_BOT_REF]) });
    await h.participation.flush(scope);
    await vi.waitFor(() => expect(h.runtime.send).toHaveBeenCalledOnce());
    expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_peer_named', senderType: 'app', senderOpenId: 'ou_peer_bot',
      authorization: expect.objectContaining({ via: 'addressed' }) }), expect.anything());
    expect(await ruleDecisions(h)).toEqual([expect.objectContaining({ action: 'act', inputSnapshot: expect.objectContaining({ decider: expect.objectContaining({ rule: 'calls_name' }) }) })]);
    // 机器人发起的任务仍不能执行高危操作。
    expect(h.runtime.send.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({ enabled: true, authorized: false })]));
    expect(h.decider.decide).not.toHaveBeenCalled();
    // 判定唤醒的机器人回合计入连续上限，即使 botLoopGuard 关着。
    expect(await turnRecords(h)).toHaveLength(1);
  });

  it.each([
    ['不在名单、也不是同伴', trusted, false],
    ['同伴但本机器人没开群工具', { ...trusted, groupToolsEnabled: false }, true],
    ['同伴但关了同伴放行', { ...trusted, peerBotsAllowed: false }, true],
    ['没配成员名单时任何机器人都能访问，但不算受信', { ...trusted, allowedUsers: [] }, false]
  ] satisfies Array<[string, StoredLarkConfig, boolean]>)('%s：没 @ 的消息仍按机器人消息静默', async (_name, current, peer) => {
    const h = await trustedHarness(current);
    h.peerBotAuthorized.mockResolvedValue(peer);
    await h.coordinator.handle(unmentioned('om_untrusted'), current);
    await h.participation.flush(scope);
    expect(await observation(h, 'om_untrusted')).toMatchObject({ senderKind: 'bot' });
    expect((await observation(h, 'om_untrusted'))?.refs ?? []).not.toContain(TRUSTED_BOT_REF);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.runtime.send).not.toHaveBeenCalled();
    expect(h.decider.decide).not.toHaveBeenCalled();
    expect(await decisions(h)).toHaveLength(0);
  });

  it.each([true, false])('coordinator 按受信=%s 决定机器人能否执行改会话的命令', async peer => {
    const current = { ...trusted, allowedUsers: [] };
    const h = await trustedHarness(current);
    h.peerBotAuthorized.mockResolvedValue(peer);
    await h.coordinator.handle(botMessage('om_peer_cancel', { content: JSON.stringify({ text: '@_user_1 /cancel' }) }), current);
    await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalled());
    const receipts = JSON.stringify(h.service.reply.mock.calls);
    // 受信时命令真的执行了：没有在跑的一轮，回执说明没东西可取消。
    if (peer) expect(receipts).toContain('当前没有正在执行的一轮');
    else expect(receipts).toContain('不受信的协作机器人不能执行 /cancel');
    expect(h.runtime.start).not.toHaveBeenCalled();
  });

  it('入队后机器人被移出名单：判为在叫我也不派发，判定按静默收尾', async () => {
    const current = { ...trusted, peerBotsAllowed: false, allowedBots: [{ openId: 'ou_peer_bot', name: 'Peer' }] };
    const h = await trustedHarness(current);
    h.peerBotAuthorized.mockResolvedValue(false);
    await h.coordinator.handle(unmentioned('om_revoked'), current);
    expect(await observation(h, 'om_revoked')).toMatchObject({ refs: expect.arrayContaining([TRUSTED_BOT_REF]) });
    current.allowedBots = [];
    await h.participation.flush(scope);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.runtime.send).not.toHaveBeenCalled();
    expect(await ruleDecisions(h)).toEqual([expect.objectContaining({ action: 'act', status: 'suppressed', inputSnapshot: expect.objectContaining({ decider: expect.objectContaining({ rule: 'calls_name' }) }) })]);
  });

  it.each([false, true])('判定模型要直接回复受信机器人的消息：入队后被移出名单=%s', async revoked => {
    const members = vi.fn(async () => ({ items: [{ memberId: 'ou_alice', memberType: 'user' }, { memberId: 'ou_bob', memberType: 'user' }, { memberId: 'ou_carol', memberType: 'user' },
      { memberId: scope.appId, memberType: 'bot', appId: scope.appId, name: 'Dock' }], hasMore: false }));
    const current = { ...trusted, peerBotsAllowed: false, allowedBots: [{ openId: 'ou_peer_bot', name: 'Peer' }] };
    const h = await trustedHarness(current, { listChatMembers: members, listOwnReactions: vi.fn(async () => []) });
    h.peerBotAuthorized.mockResolvedValue(false);
    h.decider.decide.mockImplementation(async (_config, snapshot) => ({ action: 'reply' as any, reason: '同事在问发布进度', evidenceIds: [snapshot.observations.find(item => item.eventId === 'om_model')!.id], updates: [] }));
    (h.decider.respond as any).mockResolvedValue('发布单在发布平台的今日列表里。');
    await h.coordinator.handle(unmentioned('om_model', { content: JSON.stringify({ text: '今天的发布单进展怎么样了' }) }), current);
    if (revoked) current.allowedBots = [];
    await h.participation.flush(scope);
    expect(h.decider.decide).toHaveBeenCalledOnce();
    const replied = h.service.replyText.mock.calls.some(call => (call as any[])[0]?.messageId === 'om_model');
    expect(replied).toBe(!revoked);
    expect(h.dispatch).not.toHaveBeenCalled();
    if (revoked) expect(await ruleDecisions(h)).toEqual([expect.objectContaining({ action: 'reply', status: 'suppressed' })]);
  });

  it('真人在话题里发一条不 @ 的消息（判为不接）也会把连续回合清零', async () => {
    const h = await trustedHarness();
    for (let index = 1; index <= BOT_LOOP_DEPTH_LIMIT; index++) {
      await h.coordinator.handle(unmentioned(`om_round_${index}`, { content: JSON.stringify({ text: `Dock 帮我看下第 ${index} 个发布单` }) }), trusted);
      await h.participation.flush(scope);
    }
    await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(BOT_LOOP_DEPTH_LIMIT));
    await vi.waitFor(async () => expect(await turnRecords(h)).toHaveLength(BOT_LOOP_DEPTH_LIMIT));
    await h.coordinator.handle(humanMessage('om_alice_thanks', { mentions: [], threadId: 'omt_peer', content: JSON.stringify({ text: '谢谢' }) }), trusted);
    await h.participation.flush(scope);
    await h.coordinator.handle(unmentioned('om_round_after', { content: JSON.stringify({ text: 'Dock 再帮我看下最后一个发布单' }) }), trusted);
    await h.participation.flush(scope);
    await vi.waitFor(async () => expect(await turnRecords(h)).toHaveLength(BOT_LOOP_DEPTH_LIMIT + 1));
    expect(await gateRecords(h)).toHaveLength(0);
    expect(h.log.info).not.toHaveBeenCalledWith(expect.anything(), '机器人触发的回合已被门禁挡下');
  });

  it('本机器人自己的消息永不判定，即使在机器人名单里', async () => {
    const current = { ...trusted, allowedBots: [{ openId: 'ou_bot', name: 'Dock' }] };
    const h = await trustedHarness(current);
    await h.coordinator.handle(unmentioned('om_self', { senderOpenId: 'ou_bot' }), current);
    await h.participation.flush(scope);
    expect((await observation(h, 'om_self'))?.refs ?? []).not.toContain(TRUSTED_BOT_REF);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.runtime.send).not.toHaveBeenCalled();
    expect(await decisions(h)).toHaveLength(0);
  });

  it('botLoopGuard 关着时，判定唤醒的机器人回合第 4 轮被挡；真人触发一轮后清零', async () => {
    const h = await trustedHarness();
    for (let index = 1; index <= BOT_LOOP_DEPTH_LIMIT + 1; index++) {
      await h.coordinator.handle(unmentioned(`om_peer_${index}`, { content: JSON.stringify({ text: `Dock 帮我看下第 ${index} 个发布单` }) }), trusted);
      await h.participation.flush(scope);
    }
    await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(BOT_LOOP_DEPTH_LIMIT + 1));
    await vi.waitFor(() => expect(h.log.info).toHaveBeenCalledWith(expect.objectContaining({ messageId: `om_peer_${BOT_LOOP_DEPTH_LIMIT + 1}` }), '机器人触发的回合已被门禁挡下'));
    expect(await turnRecords(h)).toHaveLength(BOT_LOOP_DEPTH_LIMIT);
    expect(await gateRecords(h)).toHaveLength(1);
    // @ 唤醒的机器人回合仍按开关：关着时不计数，也不被挡。
    expect(await h.participation.guardBotTurn(botMessage('om_peer_mention', { threadId: 'omt_peer' }), trusted, { botOpenId: 'ou_bot' })).toBeUndefined();
    expect(await h.participation.guardBotTurn(humanMessage('om_alice', { threadId: 'omt_peer' }), trusted, { botOpenId: 'ou_bot' })).toBeUndefined();
    expect(await h.participation.guardBotTurn(unmentioned('om_peer_after'), trusted, { botOpenId: 'ou_bot', participationWake: true })).toBeUndefined();
    expect(await turnRecords(h)).toHaveLength(BOT_LOOP_DEPTH_LIMIT + 1);
  });
});

describe('结果卡不 @ 回机器人发起人', () => {
  it('机器人发起时不产出 at 串，人类发起时照常', () => {
    expect(senderGroupMention(true, { chatType: 'group', senderOpenId: 'ou_peer_bot', senderType: 'app' })).toBeUndefined();
    expect(senderGroupMention(true, { chatType: 'group', senderOpenId: 'ou_peer_bot', senderType: 'bot' })).toBeUndefined();
    expect(senderGroupMention(true, { chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user' })).toBe('<at id=ou_alice></at>');
    expect(senderGroupMention(false, { chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user' })).toBeUndefined();
    expect(senderGroupMention(true, { chatType: 'p2p', senderOpenId: 'ou_alice', senderType: 'user' })).toBeUndefined();
  });
});

describe('话题深度计数的容量淘汰', () => {
  it('淘汰最久未用而不是最早插入：正在刷屏的话题不会被挤掉、深度归零', async () => {
    const h = harness();
    const depths: Map<string, number> = (h.participation as any).botTurnDepth;

    // 话题 A 先接一轮，拿到它的计数键。
    expect(await h.participation.guardBotTurn(botMessage('om_a_1', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
    const hotKey = [...depths.keys()].at(-1)!;
    expect(depths.get(hotKey)).toBe(1);

    // 再灌满到容量上限：这些键都比 A 晚插入。
    for (let index = 0; index < 4_999; index++) depths.set(`filler::${index}`, 1);
    expect(depths.size).toBe(5_000);

    // 话题 A 又来一轮：它此刻是最近使用的，但插入位置仍然最早。
    expect(await h.participation.guardBotTurn(botMessage('om_a_2', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
    expect(depths.get(hotKey)).toBe(2);

    // 新话题把容量顶破，触发一次惰性淘汰：被淘汰的必须是最久未用的 filler::0，
    // 而不是正在刷屏的 A——淘汰 A 会让它的连续深度归零，绕开回路上限。
    expect(await h.participation.guardBotTurn(botMessage('om_b_1', { threadId: 'omt_b' }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
    expect(depths.size).toBe(5_000);
    expect(depths.has('filler::0')).toBe(false);
    expect(depths.get(hotKey)).toBe(2);

    // A 的下一轮因此是第 3 轮，正好用满深度上限；再来一条必须被挡下。
    expect(await h.participation.guardBotTurn(botMessage('om_a_3', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' })).toBeUndefined();
    expect(await h.participation.guardBotTurn(botMessage('om_a_4', { threadId: 'omt_a' }), config, { botOpenId: 'ou_bot' }))
      .toContain(String(BOT_LOOP_DEPTH_LIMIT));
  });
});
