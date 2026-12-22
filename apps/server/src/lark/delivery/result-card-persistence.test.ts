import { TestLarkCoordinator } from '../coordinator/test-fixture.js';
// 结果卡持久化与验收刷新的两条回归。
//
// 1) saveCardTask 此前是整体覆写。重启后重建出来的任务只带回字段子集，于是「重启 → 点
//    运行验证」这一步会把附件绑定、验收状态与冻结标记一起抹掉：✅ 再也打不到那条文件
//    消息上，对账开始反复重绘已终态的卡。
// 2) 验收刷新时 service.update 不传 capabilities，回落默认能力表后只读卡上 0 个按钮，
//    但 elements 里「可点『运行验证』执行。」这句是渲染时写死进 markdown 的，于是按钮
//    没了、文字还在指路。文案与按钮必须同源。
import { defaultDriverProviders } from '../../driver-providers.js';
import { persistedReplyTarget } from '../coordinator/persisted-card-task.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import type { AgentConfig, VerificationResponse } from '@dutydeck/shared';
import { type PersistedLarkCardTask } from '../coordinator/coordinator.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkInteraction } from '../workflow/types.js';
import { buildLarkCard } from '../cards/layout.js';
import { LARK_VERIFICATION_ELEMENT_ID } from '../cards/verification-element.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const event = (id: string, text = '改一下登录逻辑'): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }]
});

const verificationRecord = (patch: Partial<VerificationResponse> = {}): VerificationResponse => ({
  schemaVersion: 1, revision: 1, id: 'v1', sessionId: 's1', command: 'pnpm test', cwd: '/tmp',
  status: 'passed', startedAt: '2026-09-18T10:00:00.000Z', completedAt: '2026-09-18T10:03:00.000Z',
  exitCode: 0, output: 'ok', outputTruncated: false,
  beforeFingerprint: 'abcdef1234567890', afterFingerprint: 'abcdef1234567890', stale: false, ...patch
});

async function harness(options: { verificationCommand?: string; verifications?: VerificationResponse[]; fail?: boolean } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-resultcard-'));
  const repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => ({
      start: async () => {}, resume: async () => {}, stop: async () => {}, interrupt: async () => {},
      send: async () => {
        // 收尾活动不是文本时 Runtime 判为失败，失败态才给「重试」按钮。
        if (options.fail) emit({ type: 'tool_call', data: { id: 'tool_1', name: 'Bash', input: {}, status: 'running' } });
        else emit({ type: 'text', data: { text: '登录逻辑已改好' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    } satisfies AgentDriver)
  });
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd, env: {},
    permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  let stored = options.verifications ?? [];
  const runVerification = vi.fn(async (_id: string, input: { command: string }) => {
    const result = verificationRecord({ command: input.command, id: `v_${stored.length + 1}` });
    stored = [result, ...stored];
    return result;
  });
  (runtime as any).getVerifications = vi.fn(async () => stored);
  (runtime as any).runVerification = runVerification;

  const config: StoredLarkConfig = { appId: 'cli_resultcard', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock',
    permissionMode: 'ask', listening: true, fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false,
    groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1_000, hideTraceOnComplete: false,
    completionReactionOnly: false, silentProgress: false, urgentEnabled: false, pinLongTasks: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off',
    ...(options.verificationCommand ? { verificationCommand: options.verificationCommand } : {}) };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));

  let nextCard = 0;
  const cards = new Map<string, any>();
  const createCard = async (input: any) => { const id = `om_card_${++nextCard}`; cards.set(id, input); return { messageId: id }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard),
    uploadFile: vi.fn(async () => 'file_1'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => { cards.set(input.messageId, input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string, emojiType = 'OK') => ({ messageId, reactionId: `r_${messageId}_${emojiType}` })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessageItems: vi.fn(async () => [] as any[]),
    pin: vi.fn(async (messageId: string) => ({ messageId })), unpin: vi.fn(async () => {}),
    urgentApp: vi.fn(async () => ({ invalidUserIdList: [] as string[] })),
    callOpenApi: vi.fn(async () => ({ code: 0, data: {} }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const createCoordinator = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot',
    undefined, repos.channelMappings, async () => 'group', undefined, undefined, { store: repos.config, deferredCloseMs: 10 });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => { coordinator.stop(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });

  const channel = `lark-card:${config.appId}`;
  const persisted = async (): Promise<PersistedLarkCardTask> => {
    const [mapping] = await repos.channelMappings.list(channel);
    return JSON.parse(mapping!.extra!);
  };
  const patchPersisted = async (patch: Partial<PersistedLarkCardTask>) => {
    const [mapping] = await repos.channelMappings.list(channel);
    await repos.channelMappings.save({ ...mapping!, extra: JSON.stringify({ ...JSON.parse(mapping!.extra!), ...patch }) });
  };
  const resultCard = () => vi.waitFor(async () => {
    const saved = await persisted();
    expect(saved.final_message_id).toBeTruthy();
    return saved;
  }, { timeout: 10_000 });
  return { repos, runtime, config, coordinator, createCoordinator, service, cards, log, channel, persisted, patchPersisted, resultCard, runVerification };
}

const callbackValues = (node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] => {
  if (Array.isArray(node)) node.forEach(item => callbackValues(item, out));
  else if (node && typeof node === 'object') {
    const item = node as Record<string, any>;
    for (const behavior of item.behaviors ?? []) if (behavior?.type === 'callback' && behavior.value) out.push(behavior.value);
    Object.values(item).forEach(value => { if (value && typeof value === 'object') callbackValues(value, out); });
  }
  return out;
};

/** 线上遗留的验收记录：现版本不再新建，但已经发出去的卡片必须继续可验收。 */
async function seedResultInteraction(h: Awaited<ReturnType<typeof harness>>) {
  const [mapping] = await h.repos.channelMappings.list(h.channel);
  const saved = JSON.parse(mapping!.extra!) as PersistedLarkCardTask;
  const id = createHash('sha256')
    .update([h.config.appId, mapping!.sessionId, saved.runtime_task_id, saved.turn, 'result', saved.runtime_task_id, ''].join('\0'))
    .digest('hex').slice(0, 24);
  const record: LarkInteraction = {
    appId: h.config.appId, sessionId: mapping!.sessionId, taskId: saved.runtime_task_id!, turn: saved.turn!,
    event: { ...event(mapping!.externalId, saved.prompt), chatId: saved.chat_id, chatType: saved.chat_type ?? 'group', mentions: [] },
    id, boot: 'legacy_boot', kind: 'result', nativeId: saved.runtime_task_id!, question: '结果验收',
    state: 'pending', cardId: saved.final_message_id, updatedAt: new Date().toISOString()
  };
  await h.repos.config.set(`lark.interaction.${h.config.appId}.${id}`, JSON.stringify(record));
  return record;
}

describe('saveCardTask 的合并语义', () => {
  it('重启后点运行验证，附件绑定、验收状态与冻结标记都不丢', async () => {
    const h = await harness({ verificationCommand: 'pnpm test' });
    await h.coordinator.handle(event('om_1'), h.config);
    const saved = await h.resultCard();
    expect(saved.progress_frozen).toBe(true);
    expect(saved.last_successful_elements?.length).toBeGreaterThan(0);

    // 超长结果转附件交付、以及上一轮验收留下的状态：两者都只存在于持久化记录里，
    // 重启后重建出来的 LarkTask 一个都带不回来。
    await h.patchPersisted({ final_attachment_message_id: 'om_file', result_feedback_state: 'accepted' });
    const before = await h.persisted();
    const verify = callbackValues(buildLarkCard(h.cards.get(before.final_message_id!)))
      .find(value => value.action === 'verify')!;
    expect(verify).toBeTruthy();

    h.coordinator.stop();
    const restarted = h.createCoordinator();
    try {
      await restarted.initializeWorkflows(h.config);
      expect(await restarted.handleAction(verify, 'ou_alice', { messageId: before.final_message_id, chatId: 'oc_group' }))
        .toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(h.runVerification).toHaveBeenCalled(), { timeout: 10_000 });
      await vi.waitFor(async () => {
        const after = await h.persisted();
        expect(JSON.stringify(after.final_elements)).toContain('验证通过');
      }, { timeout: 10_000 });
    } finally { restarted.stop(); }

    const after = await h.persisted();
    // 验证跑完只该换掉验证状态行，不该顺手抹掉这四个字段。
    expect(after.final_attachment_message_id).toBe('om_file');
    expect(after.result_feedback_state).toBe('accepted');
    expect(after.progress_frozen).toBe(true);
    expect(after.last_successful_elements).toEqual(before.last_successful_elements);
  });

  it('从卡片记录接回换过 Agent 的轮次，后续保存保留首次锚点', async () => {
    const h = await harness();
    await h.coordinator.handle({ ...event('om_request'), replyMessageId: 'om_anchor' }, h.config);
    const first = await h.resultCard();
    expect(first.anchor_message_id).toBe('om_anchor');
    const note = '已切换到兜底 Agent spare。';
    await h.patchPersisted({ reply_message_id: 'om_old_reply', fallback_note: note });
    const [mapping] = await h.repos.channelMappings.list(h.channel);
    const restored = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, await h.persisted());
    expect(restored.event.replyMessageId).toBe('om_anchor');
    expect(restored.fallbackNote).toBe(note);
    restored.event.replyMessageId = 'om_later';
    await h.coordinator.parts.cards.persistCardTask(restored, 'completed');
    expect(await h.persisted()).toMatchObject({ anchor_message_id: 'om_anchor', fallback_note: note });
  });

  it('旧记录恢复并写回后仍回复保存的根消息', async () => {
    const h = await harness();
    await h.coordinator.handle({ ...event('om_child'), chatType: 'p2p' }, h.config);
    await h.resultCard();
    await h.patchPersisted({ anchor_message_id: undefined, reply_message_id: undefined, root_message_id: 'om_root' });
    const [mapping] = await h.repos.channelMappings.list(h.channel);
    const restored = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, await h.persisted());
    expect(restored.event).not.toHaveProperty('replyMessageId');
    await h.coordinator.parts.cards.persistCardTask(restored, 'completed');
    expect(persistedReplyTarget(await h.persisted())).toMatchObject({ replyMessageId: 'om_root' });
  });

  it('推进到新一轮时不合并：上一轮的卡片归属与终态一律清掉', async () => {
    const h = await harness({ fail: true });
    await h.coordinator.handle(event('om_1'), h.config);
    const first = await h.resultCard();
    expect(first.state).toBe('failed');
    expect(first.progress_frozen).toBe(true);

    expect(await h.coordinator.handleAction({ action: 'retry', task_id: 'om_1', turn: String(first.turn) }, 'ou_alice',
      { messageId: first.card_message_id, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await vi.waitFor(async () => expect((await h.persisted()).turn).toBe(first.turn! + 1), { timeout: 10_000 });
    const second = await h.persisted();
    expect(second.card_message_id).not.toBe(first.card_message_id);
    expect(second.final_message_id).not.toBe(first.final_message_id);
  });
});

describe('验收刷新后文案与按钮同源', () => {
  it('验收通过后按钮与「可点运行验证」文案同生同灭，不会按钮没了文字还在指路', async () => {
    const h = await harness({ verificationCommand: 'pnpm test' });
    await h.coordinator.handle(event('om_1'), h.config);
    const saved = await h.resultCard();
    const finalId = saved.final_message_id!;
    // 交付时两者一致：有按钮，文案也写着可以点。
    const delivered = buildLarkCard(h.cards.get(finalId));
    expect(JSON.stringify(delivered)).toContain('运行验证');

    const record = await seedResultInteraction(h);
    expect(await h.coordinator.handleAction({ dutydeck_workflow: 'accept', request_id: record.id, generation: record.boot },
      'ou_alice', { messageId: finalId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });

    await vi.waitFor(() => {
      const patched = h.service.update.mock.calls.map(([input]: any[]) => input)
        .filter(input => input.messageId === finalId && JSON.stringify(input.elements).includes('验收：已通过'));
      expect(patched.length).toBeGreaterThan(0);
      return patched.at(-1)!;
    }, { timeout: 10_000 });

    const refreshed = h.cards.get(finalId);
    const card = buildLarkCard(refreshed);
    const hasButton = callbackValues(card).some(value => value.action === 'verify');
    const verificationLine = (refreshed.elements as any[]).find(item => item.element_id === LARK_VERIFICATION_ELEMENT_ID);
    const promisesButton = String(verificationLine?.content ?? '').includes('运行验证');
    expect(promisesButton).toBe(hasButton);
    // 这张卡确实还能验证（记录未验证），所以两者应当同时为真——同源之外还要不掉能力。
    expect(hasButton).toBe(true);
  });

  it('已有记录能证明当前代码时，验收刷新后按钮与文案同时消失', async () => {
    const h = await harness({ verificationCommand: 'pnpm test', verifications: [verificationRecord()] });
    await h.coordinator.handle(event('om_1'), h.config);
    const saved = await h.resultCard();
    const finalId = saved.final_message_id!;

    const record = await seedResultInteraction(h);
    expect(await h.coordinator.handleAction({ dutydeck_workflow: 'accept', request_id: record.id, generation: record.boot },
      'ou_alice', { messageId: finalId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(JSON.stringify(h.cards.get(finalId).elements)).toContain('验收：已通过'), { timeout: 10_000 });

    const refreshed = h.cards.get(finalId);
    expect(callbackValues(buildLarkCard(refreshed)).some(value => value.action === 'verify')).toBe(false);
    const verificationLine = (refreshed.elements as any[]).find(item => item.element_id === LARK_VERIFICATION_ELEMENT_ID);
    expect(String(verificationLine?.content ?? '')).toContain('验证通过');
    expect(String(verificationLine?.content ?? '')).not.toContain('运行验证');
  });
});

describe('卡片映射的并发写', () => {
  it('对账在读改写之间插了一次 compareAndSetExtra，它写的字段不会被覆盖掉', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_1'), h.config);
    await h.resultCard();

    const [mapping] = await h.repos.channelMappings.list(h.channel);
    // 模拟对账：在协调器读到旧值之后、写回之前，抢先写进一个只有它知道的字段。
    let injected = false;
    const realGet = h.repos.channelMappings.get.bind(h.repos.channelMappings);
    h.repos.channelMappings.get = async (channel: string, externalId: string) => {
      const row = await realGet(channel, externalId);
      if (!injected && row?.extra) {
        injected = true;
        await h.repos.channelMappings.compareAndSetExtra(row.id, row.extra,
          JSON.stringify({ ...JSON.parse(row.extra), recovery_status_key: 'from_reconciler' }));
      }
      return row;
    };
    try {
      await h.coordinator.parts.cards.persistCardTask(
        h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, JSON.parse(mapping!.extra!)), 'completed');
    } finally { h.repos.channelMappings.get = realGet; }

    expect(injected).toBe(true);
    const after = await h.persisted();
    expect(after.recovery_status_key).toBe('from_reconciler');
    expect(after.final_message_id).toBe((JSON.parse(mapping!.extra!) as PersistedLarkCardTask).final_message_id);
  });

  it('同一轮但 runtime task 已换时不按字段合并覆盖新执行', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_1'), h.config);
    await h.resultCard();
    const [mapping] = await h.repos.channelMappings.list(h.channel);
    const saved = JSON.parse(mapping!.extra!) as PersistedLarkCardTask;
    const stale = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, saved);
    await h.repos.channelMappings.save({ ...mapping!, extra: JSON.stringify({ ...saved,
      runtime_task_id: 'task_newer_same_turn', recovery_status_key: 'from_newer_task' }) });

    await h.coordinator.parts.cards.persistCardTask(stale, 'cancelled');

    expect(await h.persisted()).toMatchObject({ turn: saved.turn, state: saved.state,
      runtime_task_id: 'task_newer_same_turn', recovery_status_key: 'from_newer_task' });
  });

  it('读取失败时保留已经推进的记录，不整行覆写旧快照', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_1'), h.config);
    await h.resultCard();
    const [mapping] = await h.repos.channelMappings.list(h.channel);
    const saved = JSON.parse(mapping!.extra!) as PersistedLarkCardTask;
    const stale = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, saved);
    await h.patchPersisted({ turn: saved.turn! + 1, runtime_task_id: 'task_after_read_failure', recovery_status_key: 'newer' });
    const before = await h.persisted();
    const get = vi.spyOn(h.repos.channelMappings, 'get').mockRejectedValue(new Error('synthetic read failure'));
    const save = vi.spyOn(h.repos.channelMappings, 'save');

    await h.coordinator.parts.cards.persistCardTask(stale, 'cancelled');

    expect(save).not.toHaveBeenCalled();
    expect(await h.persisted()).toEqual(before);
    get.mockRestore();
  });

  it('CAS 冲突到上限时不退回整行覆写，当前同轮字段保持不变', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_1'), h.config);
    await h.resultCard();
    const [mapping] = await h.repos.channelMappings.list(h.channel);
    const saved = JSON.parse(mapping!.extra!) as PersistedLarkCardTask;
    const stale = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, saved);
    const compare = vi.spyOn(h.repos.channelMappings, 'compareAndSetExtra').mockResolvedValue(false);
    const save = vi.spyOn(h.repos.channelMappings, 'save');

    await h.coordinator.parts.cards.persistCardTask(stale, 'cancelled');

    expect(compare).toHaveBeenCalledTimes(5);
    expect(save).not.toHaveBeenCalled();
    expect(await h.persisted()).toEqual(saved);
  });

  it('整行 fallback 拒绝旧会话覆盖新会话，同时允许当前作用域在同轮合法换会话并保存终态', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_1'), h.config);
    await h.resultCard();
    const [mapping] = await h.repos.channelMappings.list(h.channel);
    const saved = JSON.parse(mapping!.extra!) as PersistedLarkCardTask;
    const stale = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, saved);
    const get = h.repos.channelMappings.get.bind(h.repos.channelMappings);
    const compare = h.repos.channelMappings.compareAndSetExtra;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let blocked = false;
    const read = vi.spyOn(h.repos.channelMappings, 'get').mockImplementation(async (...args) => {
      const row = await get(...args);
      if (!blocked) { blocked = true; await barrier; }
      return row;
    });
    const pending = h.coordinator.parts.cards.persistCardTask(stale, 'cancelled');
    await vi.waitFor(() => expect(blocked).toBe(true));
    await h.repos.channelMappings.save({ ...mapping!, sessionId: 'ses_newer', extra: JSON.stringify({ ...saved,
      turn: saved.turn! + 1, runtime_task_id: 'task_newer_session' }) });
    h.repos.channelMappings.compareAndSetExtra = undefined as any;
    release();
    await pending;
    read.mockRestore();
    h.repos.channelMappings.compareAndSetExtra = compare;

    expect(await h.persisted()).toMatchObject({ turn: saved.turn! + 1, runtime_task_id: 'task_newer_session' });
    expect((await h.repos.channelMappings.list(h.channel))[0]?.sessionId).toBe('ses_newer');

    // /new 可以在同一个任务、同一轮里结束旧会话并进入新会话；作用域明确退休了当前记录里的旧会话。
    const legitimate = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, saved);
    legitimate.sessionId = 'ses_legitimate';
    legitimate.turn = saved.turn! + 1;
    legitimate.runtimeTaskId = 'task_legitimate';
    legitimate.group.sessionId = 'ses_legitimate';
    legitimate.group.retiredSessionIds = new Set(['ses_newer']);
    legitimate.finalMessageId = 'om_legitimate_final';
    legitimate.finalDeliveryState = 'delivered';
    await h.coordinator.parts.cards.persistCardTask(legitimate, 'completed');
    expect(await h.persisted()).toMatchObject({ turn: saved.turn! + 1, state: 'completed', runtime_task_id: 'task_legitimate', final_delivery_state: 'delivered' });
    expect((await h.repos.channelMappings.list(h.channel))[0]?.sessionId).toBe('ses_legitimate');
    expect((await h.persisted()).earlier_message_ids ?? []).not.toContain(saved.final_message_id);

    // 即使旧快照带着作用域退休证据，也不能用较旧 turn 覆盖刚保存的新会话终态。
    stale.group.sessionId = stale.sessionId;
    stale.group.retiredSessionIds = new Set(['ses_legitimate']);
    await h.coordinator.parts.cards.persistCardTask(stale, 'cancelled');
    expect(await h.persisted()).toMatchObject({ turn: saved.turn! + 1, state: 'completed', runtime_task_id: 'task_legitimate', final_delivery_state: 'delivered' });
    expect((await h.repos.channelMappings.list(h.channel))[0]?.sessionId).toBe('ses_legitimate');
  });
});

it.each(['read', 'invalid', 'cas', 'write'] as const)('reports an unsaved mapping after %s failure', async failure => {
  const h = await harness();
  await h.coordinator.handle(event('om_1'), h.config);
  await h.resultCard();
  const repo = h.repos.channelMappings;
  const [mapping] = await repo.list(h.channel);
  const task = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, JSON.parse(mapping!.extra!));
  if (failure === 'read') vi.spyOn(repo, 'get').mockRejectedValue(new Error('read failed'));
  if (failure === 'invalid') vi.spyOn(repo, 'get').mockResolvedValue({ ...mapping!, extra: '{' });
  if (failure === 'cas') vi.spyOn(repo, 'compareAndSetExtra').mockResolvedValue(false);
  if (failure === 'write') vi.spyOn(repo, 'compareAndSetExtra').mockRejectedValue(new Error('write failed'));
  expect(await h.coordinator.parts.cards.saveCardTask(task, 'running')).toMatchObject({ saved: false, reason: expect.any(String) });
  expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id, reason: expect.any(String) }), expect.any(String));
  expect((await repo.list(h.channel))[0]).toEqual(mapping);
});

it('clears verification after consecutive saves of one restored card', async () => {
  const h = await harness();
  await h.coordinator.handle(event('om_1'), h.config);
  await h.resultCard();
  const [mapping] = await h.repos.channelMappings.list(h.channel);
  const restored = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, await h.persisted());
  const save = () => h.coordinator.parts.cards.persistCardTask(restored, 'completed');
  restored.autoVerification = { phase: 'running', turn: restored.turn };
  expect(await save()).toEqual({ saved: true });
  expect((await h.persisted()).verification_auto).toEqual(restored.autoVerification);
  await h.patchPersisted({ result_feedback_state: 'accepted' });
  restored.autoVerification = undefined;
  const conflict = vi.spyOn(h.repos.channelMappings, 'compareAndSetExtra').mockResolvedValue(false);
  expect(await save()).toMatchObject({ saved: false });
  conflict.mockRestore();
  expect(await save()).toEqual({ saved: true });
  const final = await h.persisted();
  expect(final).not.toHaveProperty('verification_auto');
  expect(final.result_feedback_state).toBe('accepted');
});

it('persists overlapping restored-card saves in order using each captured projection', async () => {
  const h = await harness();
  await h.coordinator.handle(event('om_1'), h.config);
  await h.resultCard();
  const [mapping] = await h.repos.channelMappings.list(h.channel);
  const restored = h.coordinator.parts.cards.restoredCardTask(h.config, mapping!, await h.persisted());
  const repo = h.repos.channelMappings;
  const cas = repo.compareAndSetExtra.bind(repo);
  const writes: Array<string | undefined> = [];
  vi.spyOn(repo, 'compareAndSetExtra').mockImplementation(async (id, expected, extra) => {
    writes.push(JSON.parse(extra!).verification_auto?.phase);
    return cas(id, expected, extra);
  });
  restored.autoVerification = { phase: 'running', turn: restored.turn };
  const started = h.coordinator.parts.cards.persistCardTask(restored, 'completed');
  restored.autoVerification = undefined;
  const cleared = h.coordinator.parts.cards.persistCardTask(restored, 'completed');
  restored.autoVerification = { phase: 'interrupted', turn: restored.turn };
  expect(await Promise.all([started, cleared])).toEqual([{ saved: true }, { saved: true }]);
  expect(writes).toEqual(['running', undefined]);
  expect(await h.persisted()).not.toHaveProperty('verification_auto');
});
