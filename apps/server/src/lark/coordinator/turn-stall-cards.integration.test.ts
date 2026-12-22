// 「可能卡住」提示在飞书卡上的呈现：真实 DutydeckRuntime + SQLite，驱动是一轮永远不结束的假驱动，
// 它的进程号指向一个空闲的真实子进程，CPU 判定走真实的 /proc 读取。
import { defaultDriverProviders } from '../../driver-providers.js';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { initGitWorkspace } from '../../../../../tests/support/git-workspace.js';
import { RelayAskBroker } from '@dutydeck/relay';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import type { AgentConfig, NormalizedDriverEvent } from '@dutydeck/shared';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { LarkMessageCoordinator, type PersistedLarkCardTask } from './coordinator.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { buildLarkCard } from '../cards/layout.js';
import type { LarkMessageEvent } from '../listener/listener.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

// 产品把心跳下限钳到 500ms；这里每个用例要等多拍心跳，读配置时把间隔压到 20ms，其余配置照常解析。
vi.mock('../../bots/config.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../bots/config.js')>();
  return { ...original, readLarkConfig: async (...args: Parameters<typeof original.readLarkConfig>) => {
    const config = await original.readLarkConfig(...args);
    return config && { ...config, pushIntervalMs: 20 };
  } };
});

const event = (id: string, text: string): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }]
});

async function harness({ gitWorkspace = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-lark-turn-stall-'));
  cleanups.push(async () => { await rm(directory, { recursive: true, force: true }); });
  const cwd = gitWorkspace ? join(directory, 'repo') : directory;
  if (gitWorkspace) initGitWorkspace(cwd);
  const repos = createRepositories(join(directory, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const idle = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const prompts: string[] = [];
  const interrupt = vi.fn();
  let emit!: (event: NormalizedDriverEvent) => void;
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    workspaceRoot: join(directory, 'worktrees'),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    awaitingAnswer: id => broker.listPending(id).length > 0,
    driverFactory: (_config, _protocol, onEvent) => {
      emit = onEvent;
      let finish: (() => void) | undefined;
      let stopped = false;
      const end = () => { finish?.(); finish = undefined; };
      const driver: AgentDriver = {
        start: async () => {}, resume: async () => {},
        stop: async () => { stopped = true; end(); }, isStopped: async () => stopped,
        interrupt: async () => { interrupt(); end(); },
        send: async prompt => {
          prompts.push(prompt);
          await new Promise<void>(done => { finish = done; });
          onEvent({ type: 'completed', data: { stopReason: 'cancelled' } });
        },
        isIdle: () => !finish, hasBackgroundWork: () => false,
        processIds: () => [idle.pid!]
      };
      return driver;
    }
  });
  const agent: AgentConfig = { id: 'mock', name: 'Mock Agent', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const broker = new RelayAskBroker({ publish: async (sessionId, input) => { await runtime.publishSessionEvent(sessionId, 'text', { text: input.text, relay: input.kind, askId: input.askId }); } }, createRelayAskStore(repos.config));
  await broker.initialize();
  const config: StoredLarkConfig = { appId: 'cli_stall', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false,
    pushIntervalMs: 20, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off' };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  let nextCard = 0;
  const cards: any[] = [];
  const createCard = async (input: any) => { cards.push(input); return { messageId: `om_card_${++nextCard}` }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard),
    update: vi.fn(async (input: any) => { cards.push(input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: `reaction_${messageId}` })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '{"text":""}', sender: { type: 'user' }, mentions: [] })),
    getMessageItems: vi.fn(async () => [] as any[])
  };
  const coordinator = new LarkMessageCoordinator(runtime, service as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, Math.random, 'ou_bot', undefined, repos.channelMappings,
    async () => 'group', undefined, undefined, { store: repos.config, broker });
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => { coordinator.stop(); broker.close(); await broker.flush(); await runtime.shutdown(); repos.close(); idle.kill('SIGKILL'); });
  // 墙钟整体前移，其余照常流逝：静默时长与 CPU 采样窗口都按它算。
  const realNow = Date.now.bind(Date);
  let offset = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);

  const markdownOf = (card: any) => String(card?.markdown ?? '') + JSON.stringify(card?.elements ?? []);
  const latestCard = (taskId: string) => cards.filter(card => card.taskId === taskId).at(-1);
  const buttonsOf = (card: any) => {
    const labels: string[] = [];
    const walk = (node: any) => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === 'object') {
        if (node.tag === 'button' && node.behaviors?.some((behavior: any) => behavior.type === 'callback' && behavior.value?.action)) labels.push(node.text?.content);
        Object.values(node).forEach(walk);
      }
    };
    walk(buildLarkCard(card));
    return labels;
  };
  const waitLatest = (taskId: string, check: (card: any) => void) => vi.waitFor(() => { const card = latestCard(taskId); check(card); return card; }, { timeout: 6_000 });
  const dispatch = async (id: string, text: string) => {
    await coordinator.handle(event(id, text), config);
    await vi.waitFor(async () => {
      const [session] = await runtime.listSessions();
      expect((await runtime.getTasks(session!.id)).some(task => task.prompt.includes(text))).toBe(true);
    });
  };
  const runtimeTask = async (text: string) => {
    for (const session of await runtime.listSessions()) {
      const found = (await runtime.getTasks(session.id)).find(task => task.prompt.includes(text));
      if (found) return found;
    }
  };
  /** 静默超过阈值：第一帧心跳只取 CPU 对照样本，再前移一个采样窗口后才下结论。 */
  const goSilent = async () => {
    await heartbeatAfter(4 * 60_000);
    offset += 15_000;
  };
  /** 墙钟前移 ms（超过 10 秒的空闲重绘间隔）后等心跳真的重绘一帧；否定断言要看这之后的卡。 */
  const heartbeatAfter = async (ms: number) => {
    const before = cards.length;
    offset += ms;
    await vi.waitFor(() => expect(cards.length).toBeGreaterThan(before), { timeout: 6_000 });
  };
  const cardMessageId = async (id: string) => (JSON.parse((await repos.channelMappings.get(`lark-card:${config.appId}`, id))!.extra!) as PersistedLarkCardTask).card_message_id!;
  return { runtime, broker, advance: (ms: number) => { offset += ms; }, coordinator, cards, prompts, interrupt, emit: (value: NormalizedDriverEvent) => emit(value), markdownOf, latestCard, buttonsOf, waitLatest, dispatch, runtimeTask, goSilent, heartbeatAfter, cardMessageId };
}

describe.runIf(existsSync('/proc/self/stat'))('飞书卡上的「可能卡住」提示', () => {
  it('执行卡与排队卡都标出可能卡住并给出中断与新会话入口，不自动中断；有了新输出就撤掉', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.waitLatest('om_2', card => expect(h.markdownOf(card)).toContain('不会传给它'));
    await h.goSilent();

    const running = await h.waitLatest('om_1', card => expect(card.statusLabel).toBe('可能卡住'));
    expect(h.markdownOf(running)).toContain('后面还有 1 条请求在排队');
    expect(h.buttonsOf(running)).toContain('中断');
    const queued = await h.waitLatest('om_2', card => expect(card.statusLabel).toBe('可能卡住'));
    expect(h.markdownOf(queued)).toContain('可能卡住了');
    expect(h.buttonsOf(queued)).toEqual(['取消', '中断当前这一轮，先做这条', '刷新', '在新会话中执行']);
    expect(h.interrupt).not.toHaveBeenCalled();
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');

    // 终端屏幕又动了：两张卡在下一帧撤掉提示，排队卡回到普通说明。
    h.emit({ type: 'raw_terminal', data: { text: 'still working' } });
    await h.waitLatest('om_1', card => { expect(card.statusLabel).toBeUndefined(); expect(h.markdownOf(card)).not.toContain('可能卡住'); });
    const restored = await h.waitLatest('om_2', card => expect(card.statusLabel).toBe('排队中'));
    expect(h.markdownOf(restored)).toContain('不会传给它');
    expect(h.buttonsOf(restored)).not.toContain('在新会话中执行');
    expect(h.interrupt).not.toHaveBeenCalled();
  }, 30_000);

  it('卡住时点排队卡的「在新会话中执行」被受理，原来那一轮不被中断', async () => {
    const h = await harness({ gitWorkspace: true });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.waitLatest('om_2', card => expect(h.markdownOf(card)).toContain('不会传给它'));
    await h.goSilent();
    await h.waitLatest('om_2', card => expect(h.buttonsOf(card)).toContain('在新会话中执行'));
    expect(await h.coordinator.handleAction({ action: 'run_in_new_session', task_id: 'om_2', turn: '1' }, 'ou_alice', { messageId: await h.cardMessageId('om_2'), chatId: 'oc_group' }))
      .toMatchObject({ type: 'success' });
    await h.waitLatest('om_2', card => expect(card.statusLabel).toBe('排队受阻'));
    expect(h.prompts).toHaveLength(1);
    expect(h.interrupt).not.toHaveBeenCalled();
    const original = (await h.runtimeTask('第一件事'))!;
    expect(original.status).toBe('running');
    // Explicitly stop and reconcile the original attempt, then the already accepted replacement can run.
    await h.runtime.stop(original.sessionId, { kind: 'installation_owner', id: 'installation_owner' });
    const inspection = await h.runtime.inspectExecutionRecovery(original.sessionId, { kind: 'installation_owner', id: 'installation_owner' });
    const attempt = inspection.tasks.find(task => task.taskId === original.id)!.attempt!;
    await h.runtime.confirmExecutionRecovery(original.sessionId, { runId: inspection.runId, taskId: original.id,
      attemptId: attempt.attemptId, expectedRevision: attempt.revision, decisionId: 'confirmed-stall-stop',
      action: 'confirm_result', outcome: 'unknown', evidenceRefs: ['fixture:stopped-original'], resourceChecks: inspection.resourceChecks },
      { kind: 'installation_owner', id: 'installation_owner' });
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain('第二件事');
    expect((await h.runtime.getTasks(original.sessionId)).find(task => task.id === original.id)?.status).toBe('reconcile_required');
  }, 30_000);

  it('这一轮在等人回答时两张卡都不标可能卡住，回答后仍然静默才提示', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.waitLatest('om_2', card => expect(h.markdownOf(card)).toContain('不会传给它'));
    const [session] = await h.runtime.listSessions();
    const asked = h.broker.register({ sessionId: session!.id, question: '用哪种方案？', timeoutMs: 3_600_000 });
    await vi.waitFor(() => expect(h.cards.some(card => h.markdownOf(card).includes('用哪种方案'))).toBe(true));
    const since = h.cards.length;
    await h.goSilent();
    // 排队卡不跟心跳重绘：点两次「刷新」，相隔一个 CPU 采样窗口，按此刻重算。
    const act = async (action: string) => h.coordinator.handleAction({ action, task_id: 'om_2', turn: '1' }, 'ou_alice', { messageId: await h.cardMessageId('om_2'), chatId: 'oc_group' });
    expect(await act('refresh')).toMatchObject({ type: 'success' });
    h.advance(15_000);
    expect(await act('refresh')).toMatchObject({ type: 'success' });
    await h.heartbeatAfter(11_000);
    expect(h.cards.slice(since).filter(card => card.taskId === 'om_1' || card.taskId === 'om_2')
      .some(card => card.statusLabel === '可能卡住' || h.markdownOf(card).includes('可能卡住'))).toBe(false);
    expect(h.buttonsOf(h.latestCard('om_2'))).not.toContain('在新会话中执行');
    expect(await act('run_in_new_session')).toMatchObject({ type: 'warning', content: expect.stringContaining('不需要转到新会话') });

    // 回答之后这一轮仍然没有动静：按原来的口径提示。
    await h.broker.answer(h.broker.listPending(session!.id)[0]!.id, '方案 A');
    await expect(asked).resolves.toMatchObject({ status: 'answered' });
    await h.goSilent();
    await h.waitLatest('om_1', card => expect(card.statusLabel).toBe('可能卡住'));
    await h.waitLatest('om_2', card => expect(h.buttonsOf(card)).toContain('在新会话中执行'));
    expect(h.interrupt).not.toHaveBeenCalled();
  }, 30_000);

  it('后面没有排队时不提示', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.goSilent();
    await h.heartbeatAfter(11_000);
    await h.heartbeatAfter(11_000);
    expect(h.cards.filter(card => card.taskId === 'om_1').some(card => card.statusLabel === '可能卡住' || h.markdownOf(card).includes('可能卡住'))).toBe(false);
  }, 30_000);
});
