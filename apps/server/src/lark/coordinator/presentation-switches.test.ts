// 群级呈现开关 completionReactionOnly / silentProgress 的协调器级回归。
//
// 这两个开关改变的是「发不发消息」，所以断言一律打在 service 的 send/reply/addReaction 上，
// 而不是内部状态：真实 DutydeckRuntime + SQLite 持久化 + 真实 LarkWorkflowInteractions，
// 只有飞书 service 是内存 mock。默认（两个都关）的既有行为必须逐条保持不变。
import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import { RelayAskBroker } from '@dutydeck/relay';
import type { AgentConfig, NormalizedDriverEvent } from '@dutydeck/shared';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { LarkMessageCoordinator, type PersistedLarkCardTask } from './coordinator.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { COMPLETION_REACTION_EMOJI, FAILURE_REACTION_EMOJI } from '../../bots/reaction-records.js';
import { buildLarkCard } from '../cards/layout.js';
import type { LarkMessageEvent } from '../listener/listener.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }], ...patch
});

/**
 * normal = 正常完成；unresolved = 工具没回结果，终态按失败处理；permission = 发一张待决审批卡后挂住；
 * failThenPass = 第一轮按 unresolved 失败，之后的轮次正常完成；hang = 一直执行到被中断；delayed = 放行后正常完成。
 */
type HarnessMode = 'normal' | 'unresolved' | 'permission' | 'failThenPass' | 'hang' | 'delayed';

async function harness(mode: HarnessMode = 'normal', configPatch: Partial<StoredLarkConfig> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-presentation-'));
  // 每个 harness 只有一个 RepositoryBundle，coordinator/runtime/broker 共用；无重开文件库的用例，内存库即可。
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  let release: (() => void) | undefined;
  const gate = new Promise<void>(done => { release = done; });
  let sends = 0;
  let emitDuringSend!: (event: NormalizedDriverEvent) => void;
  let markSendEntered!: () => void;
  const sendEntered = new Promise<void>(resolve => { markSendEntered = resolve; });
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => {
      const driver: AgentDriver = {
        start: async () => {},
        resume: async () => {},
        stop: async () => {},
        interrupt: async () => { if (mode === 'hang') release?.(); },
        send: async () => {
          sends++;
          emitDuringSend = emit;
          markSendEntered();
          if (mode === 'delayed') await gate;
          if (mode === 'hang') {
            await gate;
            emit({ type: 'completed', data: { stopReason: 'cancelled' } });
            return;
          }
          if (mode === 'permission') {
            emit({ type: 'permission_request', data: { id: 'native_permission', title: '修改文件', status: 'pending', options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
            await gate;
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
            return;
          }
          if (mode === 'unresolved' || (mode === 'failThenPass' && sends === 1)) {
            emit({ type: 'tool_call', data: { id: 'call_1', title: '写文件', status: 'in_progress' } });
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
            return;
          }
          emit({ type: 'text', data: { text: '工作已完成' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        resolvePermission: async () => true
      };
      return driver;
    }
  });
  const broker = new RelayAskBroker({ publish: async (sessionId: string, input: any) => {
    await runtime.publishSessionEvent(sessionId, 'text', { text: input.text, relay: input.kind, askId: input.askId });
  } }, createRelayAskStore(repos.config));
  await broker.initialize();
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd, env: {},
    permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const config: StoredLarkConfig = { appId: 'cli_present', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock',
    permissionMode: 'ask', listening: true, fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false,
    groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1_000, hideTraceOnComplete: false,
    completionReactionOnly: false, silentProgress: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [],
    highRiskPattern: 'dangerous', riskControlMode: 'off', ...configPatch };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  let nextCard = 0;
  const createCard = async (_input: any) => ({ messageId: `om_card_${++nextCard}` });
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard),
    uploadFile: vi.fn(async () => 'file_1'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
    addReaction: vi.fn(async (messageId: string, emojiType = 'OK') => ({ messageId, reactionId: `reaction_${messageId}_${emojiType}` })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '{}', sender: { type: 'user' }, mentions: [] })),
    getMessageItems: vi.fn(async () => [] as any[]),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array(), contentType: 'text/plain' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const createCoordinator = () => new LarkMessageCoordinator(runtime, service as any, log, Math.random, 'ou_bot',
    undefined, repos.channelMappings, async () => 'group', undefined, undefined, { store: repos.config, broker });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => {
    coordinator.stop(); release?.(); broker.close(); await broker.flush();
    await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true });
  });

  const channel = `lark-card:${config.appId}`;
  /** 所有新消息（群里过程卡与结果卡都走 reply，回退时才走 send）。 */
  const sentCards = () => [...service.reply.mock.calls, ...service.send.mock.calls].map(([input]) => input as any);
  const cardsOfKind = (kind: 'process' | 'result') => sentCards().filter(input => input?.cardKind === kind);
  const completionReactions = () => service.addReaction.mock.calls.filter(([, emoji]) => emoji === COMPLETION_REACTION_EMOJI);
  /** 结束时贴在原消息上的状态表情（不含收到时那一枚 OK）。 */
  const statusReactions = () => service.addReaction.mock.calls.filter(([, emoji]) => emoji === COMPLETION_REACTION_EMOJI || emoji === FAILURE_REACTION_EMOJI);
  const mappings = async () => (await repos.channelMappings.list(channel))
    .map(mapping => JSON.parse(mapping.extra ?? '{}') as PersistedLarkCardTask);
  const settled = async (messageId: string) => vi.waitFor(async () => {
    const saved = (await mappings()).find(item => item.final_delivery_state);
    expect(saved).toBeTruthy();
    expect(saved!.state).not.toBe('running');
    return saved!;
  }, { timeout: 5_000 }).then(saved => { void messageId; return saved; });

  return { repos, runtime, config, coordinator, createCoordinator, service, log, channel,
    sentCards, cardsOfKind, completionReactions, statusReactions, mappings, settled, sendEntered,
    emit: (event: NormalizedDriverEvent) => emitDuringSend(event), releaseGate: () => release?.() };
}

describe('完成时只贴表情（completionReactionOnly）', () => {
  it('默认关闭时过程卡 + 结果卡，结果送达后在原消息上贴一枚完成对勾', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_default', '做一件事'), h.config);
    await h.settled('om_default');

    expect(h.cardsOfKind('process')).toHaveLength(1);
    expect(h.cardsOfKind('result')).toHaveLength(1);
    expect(h.statusReactions()).toEqual([['om_default', COMPLETION_REACTION_EMOJI]]);
    // 会另发结果卡：回执收成一行「完成 · 用时 · 步骤计数」，不再单独写「结果见下条」。
    const completedUpdate = h.service.update.mock.calls.map(([input]) => input as any).find(input => input.state === 'completed');
    expect(completedUpdate).toMatchObject({ cardKind: 'process', resultFollows: true });
    expect(JSON.stringify(buildLarkCard(completedUpdate))).toContain("<font color='green'>已完成</font>");
  });

  it('开启后成功终态只贴一个表情、不发结果卡，过程卡仍冻结成完成态', async () => {
    const h = await harness('normal', { completionReactionOnly: true });
    await h.coordinator.handle(event('om_react', '做一件事'), h.config);
    const saved = await h.settled('om_react');

    expect(h.cardsOfKind('process')).toHaveLength(1);
    expect(h.cardsOfKind('result')).toHaveLength(0);
    expect(h.completionReactions()).toEqual([['om_react', COMPLETION_REACTION_EMOJI]]);
    expect(saved.state).toBe('completed');
    expect(saved.final_delivery_state).toBe('reaction');
    expect(saved.final_message_id).toBeUndefined();
    // 终态帧仍然写进过程卡，卡片不会停在「执行中」；没有下一条结果消息，回执不能写「结果见下条」。
    const completedUpdate = h.service.update.mock.calls.map(([input]) => input as any).find(input => input.state === 'completed');
    expect(completedUpdate).toBeDefined();
    expect(completedUpdate.resultFollows).toBeUndefined();
    expect(JSON.stringify(buildLarkCard(completedUpdate))).not.toContain('结果见下条');
  });

  it('失败终态照发结果卡，不允许用一个表情把失败藏起来', async () => {
    const h = await harness('unresolved', { completionReactionOnly: true });
    await h.coordinator.handle(event('om_fail', '做一件事'), h.config);
    const saved = await h.settled('om_fail');

    expect(saved.state).toBe('failed');
    expect(h.cardsOfKind('result')).toHaveLength(1);
    expect(h.cardsOfKind('result')[0]).toMatchObject({ state: 'failed' });
    expect(h.completionReactions()).toHaveLength(0);
  });
});

describe('原消息上的状态表情', () => {
  it('失败终态先发结果卡，再在原消息上贴失败叉号', async () => {
    const h = await harness('unresolved');
    await h.coordinator.handle(event('om_failed', '做一件事'), h.config);
    const saved = await h.settled('om_failed');

    expect(saved.state).toBe('failed');
    expect(h.statusReactions()).toEqual([['om_failed', FAILURE_REACTION_EMOJI]]);
    const resultCall = h.service.reply.mock.calls.findIndex(([input]) => (input as any)?.cardKind === 'result');
    const reactionCall = h.service.addReaction.mock.calls.findIndex(([, emoji]) => emoji === FAILURE_REACTION_EMOJI);
    expect(h.service.reply.mock.invocationCallOrder[resultCall]).toBeLessThan(h.service.addReaction.mock.invocationCallOrder[reactionCall]!);
  });

  it('在原卡上重试后完成：先撤掉叉号再贴对勾，原消息上只留一枚', async () => {
    const h = await harness('failThenPass');
    await h.coordinator.handle(event('om_retry', '做一件事'), h.config);
    const first = await h.settled('om_retry');
    expect(first.state).toBe('failed');

    expect(await h.coordinator.handleAction({ action: 'retry', task_id: 'om_retry', turn: String(first.turn) }, 'ou_alice',
      { messageId: first.card_message_id, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await vi.waitFor(async () => {
      const [saved] = await h.mappings();
      expect(saved).toMatchObject({ turn: first.turn! + 1, state: 'completed', final_delivery_state: 'delivered' });
    }, { timeout: 5_000 });

    expect(h.statusReactions()).toEqual([['om_retry', FAILURE_REACTION_EMOJI], ['om_retry', COMPLETION_REACTION_EMOJI]]);
    expect(h.service.deleteReaction).toHaveBeenCalledWith('om_retry', `reaction_om_retry_${FAILURE_REACTION_EMOJI}`);
  });

  it.each([false, true])('用户自己停下的一轮不贴表情，并撤掉确认表情（silentProgress=%s）', async silentProgress => {
    const h = await harness('hang', { silentProgress });
    await h.coordinator.handle(event('om_stop', '做一件事'), h.config);
    // 还在排队时点中断走的是取消排队（不发结果卡），要等这一轮真正开跑再点。
    await vi.waitFor(async () => {
      const [session] = await h.runtime.listSessions();
      expect(session).toBeTruthy();
      expect((await h.runtime.getTasks(session!.id)).some(task => task.status === 'running')).toBe(true);
    }, { timeout: 5_000 });
    // The runtime marks a task running before the driver receives its prompt.
    // Interrupt the actual hanging send, after preparation has completed.
    await h.sendEntered;
    expect(h.service.deleteReaction).toHaveBeenCalledTimes(silentProgress ? 0 : 1);
    await vi.waitFor(async () => expect(await h.coordinator.handleAction({ action: 'interrupt', task_id: 'om_stop', turn: '1' }, 'ou_alice'))
      .toMatchObject({ type: 'success' }), { timeout: 5_000 });
    const saved = await h.settled('om_stop');

    expect(['interrupted', 'cancelled']).toContain(saved.state);
    expect(h.cardsOfKind('result')).toHaveLength(1);
    expect(h.statusReactions()).toHaveLength(0);
    await vi.waitFor(() => expect(h.service.deleteReaction).toHaveBeenCalledExactlyOnceWith('om_stop', 'reaction_om_stop_OK'));
  });

  it('贴表情失败不挡结果卡：结果照常记为已送达', async () => {
    const h = await harness();
    h.service.addReaction.mockImplementation(async (messageId: string, emojiType = 'OK') => {
      if (emojiType !== 'OK') throw new Error('reaction API unavailable');
      return { messageId, reactionId: `reaction_${messageId}_${emojiType}` };
    });
    await h.coordinator.handle(event('om_react_fail', '做一件事'), h.config);
    const saved = await h.settled('om_react_fail');

    expect(saved.final_delivery_state).toBe('delivered');
    expect(saved.final_message_id).toBeTruthy();
    expect(h.cardsOfKind('result')).toHaveLength(1);
    expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ key: expect.stringContaining(COMPLETION_REACTION_EMOJI) }), '状态表情写入失败');
  });
});

describe('中间进展静默（silentProgress）', () => {
  it.each([
    { silentProgress: false, completionReactionOnly: false },
    { silentProgress: true, completionReactionOnly: false },
    { silentProgress: true, completionReactionOnly: true }
  ])('确认表情保留到可见反馈送达：%j', async configPatch => {
    const h = await harness('delayed', configPatch);
    let deliver!: () => void;
    const delivery = new Promise<void>(resolve => { deliver = resolve; });
    cleanups.push(() => deliver());
    h.service.reply.mockImplementation(async input => {
      if (input.cardKind === 'result') await delivery;
      return { messageId: `om_${input.cardKind}` };
    });
    h.service.addReaction.mockImplementation(async (messageId, emojiType = 'OK') => {
      if (emojiType === COMPLETION_REACTION_EMOJI) await delivery;
      return { messageId, reactionId: `reaction_${messageId}_${emojiType}` };
    });

    await h.coordinator.handle(event('om_ack', '做一件事'), h.config);
    await vi.waitFor(async () => {
      const [session] = await h.runtime.listSessions();
      expect(session).toBeTruthy();
      expect((await h.runtime.getTasks(session!.id)).some(task => task.status === 'running')).toBe(true);
    });
    expect(h.service.addReaction).toHaveBeenCalledWith('om_ack', 'OK');
    expect(h.service.deleteReaction).toHaveBeenCalledTimes(configPatch.silentProgress ? 0 : 1);

    h.releaseGate();
    await vi.waitFor(() => expect(configPatch.completionReactionOnly ? h.completionReactions() : h.cardsOfKind('result')).toHaveLength(1));
    // 任务已结束，但结果还没送达：静默模式下仍保留收到确认。
    expect(h.service.deleteReaction).toHaveBeenCalledTimes(configPatch.silentProgress ? 0 : 1);
    deliver();
    await h.settled('om_ack');
    await vi.waitFor(() => expect(h.service.deleteReaction).toHaveBeenCalledExactlyOnceWith('om_ack', 'reaction_om_ack_OK'));
  });

  it('开启后不发过程卡，最终结果卡照发', async () => {
    const h = await harness('normal', { silentProgress: true });
    await h.coordinator.handle(event('om_silent', '做一件事'), h.config);
    const saved = await h.settled('om_silent');

    expect(h.cardsOfKind('process')).toHaveLength(0);
    expect(h.cardsOfKind('result')).toHaveLength(1);
    expect(saved.card_message_id).toBeUndefined();
    expect(saved.final_message_id).toBeTruthy();
    expect(saved.final_delivery_state).toBe('delivered');
  });

  it('开启后权限审批卡照发：静默的是进展，不是「正在等人」', async () => {
    const h = await harness('permission', { silentProgress: true });
    await h.coordinator.handle(event('om_ask', '需要审批'), h.config);

    await vi.waitFor(async () => {
      const pending = (await h.repos.config.list!(`lark.interaction.${h.config.appId}.`))
        .map(row => JSON.parse(row.value))
        .filter(item => item.kind === 'permission' && item.state === 'pending');
      expect(pending).toHaveLength(1);
    }, { timeout: 5_000 });
    // 审批卡是独立新消息，不是过程卡。
    expect(h.sentCards().some(input => input?.cardKind === 'process')).toBe(false);
    expect(h.sentCards().length).toBeGreaterThan(0);
    expect(h.service.deleteReaction).not.toHaveBeenCalled();
  });

  it('两个开关同时开启时只剩一个表情：既无过程卡也无结果卡', async () => {
    const h = await harness('normal', { silentProgress: true, completionReactionOnly: true });
    await h.coordinator.handle(event('om_both', '做一件事'), h.config);
    const saved = await h.settled('om_both');

    expect(h.cardsOfKind('process')).toHaveLength(0);
    expect(h.cardsOfKind('result')).toHaveLength(0);
    expect(h.completionReactions()).toEqual([['om_both', COMPLETION_REACTION_EMOJI]]);
    expect(saved.final_delivery_state).toBe('reaction');
    // 没有过程卡也必须留下映射，否则重启后这条任务彻底失联。
    expect(saved.state).toBe('completed');
  });

  it('两个都开时失败终态仍然发结果卡', async () => {
    const h = await harness('unresolved', { silentProgress: true, completionReactionOnly: true });
    await h.coordinator.handle(event('om_both_fail', '做一件事'), h.config);
    const saved = await h.settled('om_both_fail');

    expect(saved.state).toBe('failed');
    expect(h.cardsOfKind('process')).toHaveLength(0);
    expect(h.cardsOfKind('result')).toHaveLength(1);
    expect(h.completionReactions()).toHaveLength(0);
    await vi.waitFor(() => expect(h.service.deleteReaction).toHaveBeenCalledExactlyOnceWith('om_both_fail', 'reaction_om_both_fail_OK'));
  });
});

describe('长任务过程卡提示', () => {
  it.each([false, true])('第 80 个唯一工具调用触发进展提示（silentProgress=%s）', async silentProgress => {
    const h = await harness('delayed', { silentProgress, traceLimit: 1, compactTrace: true, pushIntervalMs: 500 });
    await h.coordinator.handle(event('om_long', '做一件事'), h.config);
    await h.sendEntered;

    const call = (index: number) => ({ id: `tool_${index}`, name: 'Read', input: { path: 'test-fixture.txt' }, status: 'running' });
    const result = (index: number) => h.emit({ type: 'tool_result', data: { ...call(index), status: 'completed', output: 'fixture' } });
    const emitTools = (first: number, last: number) => {
      for (let index = first; index <= last; index++) {
        h.emit({ type: 'tool_call', data: { ...call(index), status: 'pending' } });
        h.emit({ type: 'tool_call', data: call(index) });
        result(index);
      }
    };
    const updates = () => h.service.update.mock.calls.map(([input]) => input);
    const hints = (input: Parameters<typeof buildLarkCard>[0]) => buildLarkCard(input).body.elements
      .filter(element => element.element_id === 'long_turn_note');
    const stage = async (text: string) => {
      h.emit({ type: 'text', data: { text } });
      return vi.waitFor(() => {
        const update = updates().findLast(item => item.state === 'running' && JSON.stringify(item.elements).includes(text));
        expect(update).toBeTruthy();
        return update;
      });
    };

    emitTools(1, 79);
    if (!silentProgress) {
      await stage('第一阶段已核查');
      expect(updates().flatMap(hints)).toEqual([]);
    }

    h.emit({ type: 'tool_call', data: call(80) });
    if (!silentProgress) await vi.waitFor(() => expect(hints(updates().at(-1))).toEqual([
      expect.objectContaining({ content: '本轮已达到 80 次工具调用。可先问 Agent 已有哪些结论、还有哪些子任务在运行，再决定是否继续查找。' })
    ]));
    result(80);
    emitTools(81, 128);

    if (!silentProgress) {
      const later = await stage('第二阶段已核查');
      expect(hints(later)).toHaveLength(1);
      expect(hints({ ...later, state: 'completed', resultFollows: true })).toEqual([]);
    }
    h.releaseGate();
    const saved = await h.settled('om_long');

    expect(saved).toMatchObject({ state: 'completed', final_delivery_state: 'delivered' });
    expect(h.cardsOfKind('process')).toHaveLength(silentProgress ? 0 : 1);
    expect(h.cardsOfKind('result')).toHaveLength(1);
    expect(h.cardsOfKind('result')[0].elements.find((item: any) => item.element_id === 'final_output').content).toContain('工作已完成');
    expect(h.sentCards().flatMap(hints)).toEqual([]);
    expect(updates().filter(item => item.state === 'completed').flatMap(hints)).toEqual([]);
    if (silentProgress) expect(updates()).toEqual([]);
  });
});


describe('Agent badge delivery context', () => {
  it('shows the actual selected Agent on weighted progress and result cards', async () => {
    const h = await harness('normal', { showAgentName: true, defaultAgentWeights: [{ agentId: 'ccflash', weight: 100 }] });
    const agent = (await h.runtime.listAgents()).find(agent => agent.id === 'mock')!;
    await h.repos.agents.save({ ...agent, id: 'ccflash', name: 'CCFlash' } as AgentConfig);
    await h.coordinator.handle(event('om_weighted_badge', '做一件事'), h.config);
    await h.settled('om_weighted_badge');
    for (const kind of ['process', 'result'] as const) expect(h.cardsOfKind(kind)[0]).toMatchObject({ agentName: 'CCFlash', showAgentName: true });
  });

  it.each([undefined, false, true])('passes bot preference %s to progress and result cards', async showAgentName => {
    const h = await harness('normal', { showAgentName });
    await h.coordinator.handle(event('om_badge', '做一件事'), h.config);
    await h.settled('om_badge');
    for (const kind of ['process', 'result'] as const) {
      const cards = h.cardsOfKind(kind);
      expect(cards).toHaveLength(1);
      expect(cards[0].showAgentName).toBe(showAgentName === true);
      const card: any = buildLarkCard(cards[0]);
      expect(card.header.text_tag_list.some((tag: any) => tag.text.content === 'Mock')).toBe(showAgentName === true);
      if (kind === 'process') expect(card.header.subtitle).toMatchObject({ content: '排队中' });
      else expect(card.header.subtitle).toBeUndefined();
    }
  });
});
