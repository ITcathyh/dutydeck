import { defaultDriverProviders } from '../../driver-providers.js';
import { TestLarkCoordinator } from './test-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { RelayAskBroker } from '@dutydeck/relay';
import type { AgentConfig, AgentDriver } from '@dutydeck/shared';
import { larkTaskTitle } from './coordinator.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { buildLarkCard } from '../cards/layout.js';
import { LarkServiceError } from '../api/client.js';
import type { LarkInteraction } from '../workflow/types.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { LarkLongConnectionListener, LarkLongConnectionListenerPool } from '../listener/listener.js';
import { LarkTaskInbox } from '../inbox/task-inbox.js';
import { buildApp } from '../../app.js';
import { larkRedispatchMaxAgeMs } from './turn-redispatch.js';
import { runNativeAskHook } from '../../relay/native-ask-hook.js';
import { RelayCapabilityRegistry } from '@dutydeck/relay';

const cleanups: Array<() => Promise<void>> = [];
const displayedText = (value: unknown): string => value && typeof value === 'object'
  ? Object.entries(value).map(([key, item]) => key === 'content' && typeof item === 'string' ? item : displayedText(item)).join('\n') : '';
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); for (const close of cleanups.splice(0).reverse()) await close(); });

const event = (messageId: string, text = '把发布会事项记到待办 A', actor = 'ou_alice'): LarkMessageEvent => ({
  messageId, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root', senderOpenId: actor,
  senderType: 'user', messageType: 'text', content: JSON.stringify({ text: `@_user_1 ${text}` }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot', mentionedType: 'bot' }]
});
async function harness(options: { deliveryFailures?: number; threaded?: boolean; chatType?: string; continuation?: 'ask' | 'permission'; native?: boolean; legacy?: boolean; beforeMarkerCrash?: boolean; question?: string; questions?: Array<{ question: string; choices: Array<{ label: string; value?: string }>; multiple?: boolean }> } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-durable-confirmation-'));
  let repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const sends: string[] = [];
  let finish: (() => void) | undefined;
  const createRuntime = () => new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_agent, _protocol, emit) => {
      const cancel = () => { emit({ type: 'completed', data: { stopReason: 'cancelled' } }); finish?.(); finish = undefined; };
      const driver: AgentDriver = { start: async () => {}, resume: async () => {}, interrupt: async () => cancel(), stop: async () => cancel(), isStopped: async () => true,
        resolvePermission: async () => true,
        send: async prompt => {
          sends.push(prompt);
          if (sends.length === 1) await new Promise<void>(resolve => { finish = resolve; });
          else if (options.continuation) {
            if (options.continuation === 'permission') emit({ type: 'permission_request', data: { id: 'next_permission', title: '修改文件', status: 'pending', options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
            await new Promise<void>(resolve => { finish = resolve; });
          }
          else { emit({ type: 'text', data: { text: '已按固定对象处理' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } }); }
        }
      };
      return driver;
    }
  });
  let runtime = createRuntime();
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd,
    env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const createBroker = () => new RelayAskBroker({ publish: async (id, input) => { await runtime.publishSessionEvent(id, 'text', { relay: input.kind, text: input.text, askId: input.askId }); } });
  let broker = createBroker();
  await broker.initialize();
  let config: StoredLarkConfig = { appId: 'cli_durable', appSecret: 'fixture', workspace: cwd, defaultAgentId: 'mock', listening: true,
    fullTrustConfirmed: true, permissionMode: 'ask', preInjectPrompt: '', structuredAskCards: false, groupCardMention: false,
    groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1000, hideTraceOnComplete: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [],
    highRiskPattern: 'dangerous', riskControlMode: 'off', adhdMode: true };
  const save = async (patch: Partial<StoredLarkConfig>) => { config = { ...config, ...patch }; await repos.config.set(larkBotsConfigKey, JSON.stringify([config])); };
  await save({});
  let card = 0;
  let deliveryFailures = options.deliveryFailures ?? 0;
  const createCard = vi.fn(async (input: any) => {
    if (/^[a-f0-9]{24}$/.test(input.taskId ?? '') && deliveryFailures-- > 0) throw new Error('fixture delivery unavailable');
    return { messageId: `om_card_${++card}` };
  });
  const rejectedIds: string[] = [];
  const validMessageId = (id: string) => { if (!id.startsWith('om_')) { rejectedIds.push(id); throw new LarkServiceError('LARK_OPENAPI_ERROR', `invalid message_id: ${id}`, 400); } };
  const service = { send: createCard, reply: vi.fn(async (input: any) => { validMessageId(input.messageId); return createCard(input); }), update: vi.fn(async (input: any) => { validMessageId(input.messageId); return {}; }),
    addReaction: vi.fn(async (id: string) => { validMessageId(id); return { reactionId: 'r' }; }), deleteReaction: vi.fn(async (id: string) => { validMessageId(id); }),
    getUserEmails: vi.fn(async () => [] as string[]), listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }, { memberId: 'ou_eve' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })), getMessageItems: vi.fn(async (id: string) => { validMessageId(id); return []; }),
    getMessage: vi.fn(async (id: string) => { validMessageId(id); return { messageId: 'om_original', chatId: 'oc_group', messageType: 'text', rawContent: '{"text":"原任务 A"}', mentions: [] }; }) };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const create = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings,
    async () => 'group', undefined, undefined, { store: repos.config, broker });
  let coordinator = create();
  await coordinator.initializeWorkflows(config);
  const interactions = async () => (await repos.config.list!(`lark.interaction.${config.appId}.`)).map(row => JSON.parse(row.value) as LarkInteraction);
  const original = event('om_original');
  if (options.chatType) original.chatType = options.chatType;
  if (options.threaded === false) { delete original.threadId; delete original.rootId; }
  await coordinator.handle(original, config);
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  const sessionId = (await repos.sessions.list())[0]!.id;
  const owner = runtime.getActiveTaskContext(sessionId)!;
  const defer = () => broker.register({ sessionId, question: '确认写入 A？', choices: [{ label: '确认写入', value: 'write' }, { label: '取消', value: 'cancel' }] }, owner);
  const capabilities = new RelayCapabilityRegistry({ get: id => runtime.getSession(id) }, 'http://localhost', 'fixture');
  // Delivery-backoff tests own the fake clock; HTTP handshake coverage uses real timers.
  const app = options.deliveryFailures === undefined && !options.legacy ? await buildApp(runtime, { lark: { config: repos.config }, relay: { runtime, broker, capabilities } }) : undefined;
  const headers = { authorization: `Bearer ${capabilities.tokenFor(sessionId)}` };
  if (options.beforeMarkerCrash) vi.spyOn(runtime, 'deferTurn').mockRejectedValueOnce(new Error('crash before host marker commit'));
  let result: { status: string; askId: string };
  if (options.native) {
    const output = JSON.parse(await runNativeAskHook({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{
      question: '确认写入 A？\n\n实际目标表：[待办表](https://example.com/table)', options: [{ label: '确认写入', description: '不应在卡正文里显示的说明' }]
    }] } }, { env: { dutydeck_relay_url: 'http://localhost/api/relay', dutydeck_relay_token: capabilities.tokenFor(sessionId) },
      fetcher: async (_url, init) => {
        const response = await app!.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers, payload: JSON.parse(String(init?.body)) });
        return new Response(response.body, { status: response.statusCode });
      } }));
    expect(output.continue).toBe(false);
    result = { status: 'deferred', askId: /^deferred:([^ ]+)/.exec(output.stopReason)![1]! };
  } else {
    const response = await app?.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers,
      payload: options.questions ? { question: '两个问题', questions: options.questions } : { question: options.question ?? '确认写入 A？', choices: [{ label: '确认写入', value: 'write' }, { label: '取消', value: 'cancel' }] } });
    if (options.beforeMarkerCrash) {
      expect(response!.statusCode).toBe(500);
      const registered = (await interactions()).find(item => item.durable)!;
      result = { status: 'deferred', askId: registered.id };
    } else result = response ? response.json() : await defer();
  }
  expect(result.status).toBe('deferred');
  const record = (await interactions()).find(item => item.durable)!;
  if (options.beforeMarkerCrash) await runtime.shutdown();
  else if (app) await app.inject({ method: 'POST', url: '/api/relay/sessions/self/deferred-ack', headers, payload: { askId: result.askId } });
  else if (options.legacy) await runtime.interrupt(sessionId, owner.taskId, 'ou_alice');
  else { await runtime.deferTurn(sessionId, owner.taskId, result.askId, false, owner.attemptId); await runtime.deferTurn(sessionId, owner.taskId, result.askId, true, owner.attemptId); }
  await vi.waitFor(() => expect(runtime.getActiveTaskContext(sessionId)).toBeUndefined());
  // 卡片回调答复后产品固定延迟 1s 才收卡（deferClose）。点击前换成随真实时间推进的假 setTimeout，
  // 等收卡时快进这 1s；没被快进的定时器仍按真实时间触发，语义不变。
  const click = (actor = 'ou_alice', answer = 'write') => {
    if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 5 });
    return coordinator.handleAction({ dutydeck_workflow: 'answer', request_id: record.id,
      generation: record.boot, answer }, actor, { messageId: record.cardId!, chatId: original.chatId });
  };
  const elapseCloseDelay = () => vi.advanceTimersByTimeAsync(1_000);
  cleanups.push(async () => { await app?.close(); coordinator.stop(); broker.close(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  const webTask = async () => {
    const response = await app!.inject({ method: 'GET', url: `/api/sessions/${sessionId}/tasks` });
    expect(response.statusCode).toBe(200);
    return response.json().find((task: { id: string }) => task.id === owner.taskId);
  };
  const dashboardTask = async () => (await coordinator.parts.intake.taskDashboardEntries(event('om_tasks', '/tasks'), config))
    .find(task => task.taskId === owner.taskId);
  const continuationInbox = () => new LarkTaskInbox(repos.config).lookup(config.appId, `confirmation_${record.id}`);
  return { webTask, dashboardTask, continuationInbox, get repos() { return repos; }, get runtime() { return runtime; }, get broker() { return broker; }, service, log, rejectedIds, record, sessionId, owner, sends, save, click, defer, interactions, get config() { return config; }, get coordinator() { return coordinator; },
    restart: async () => { coordinator.stop(); coordinator = create(); await coordinator.initializeWorkflows(config); },
    restartService: async () => {
      coordinator.stop(); broker.close(); await runtime.shutdown(); repos.close();
      repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
      runtime = createRuntime(); await runtime.initialize([agent]); broker = createBroker(); await broker.initialize();
      coordinator = create(); await coordinator.initializeWorkflows(config);
    },
    elapseCloseDelay,
    waitConfirmed: async () => { await elapseCloseDelay(); await vi.waitFor(async () => expect((await interactions()).find(item => item.id === record.id))
      .toMatchObject({ state: 'answered', cardClosedAt: expect.any(String) }), { timeout: 2_000 }); } };
}

describe('ADHD durable confirmation — actual Runtime and SQLite', () => {
  it.each(['original', 'empty', 'internal'])('names replay cards from the original snapshot without changing Agent input (%s)', async kind => {
    const h = await harness();
    const original = '@Dock 发布事项\n\n' + '原请求内容'.repeat(25);
    const raw = (await h.repos.config.get(`lark.interaction.${h.config.appId}.${h.record.id}`))!;
    const record = JSON.parse(raw) as LarkInteraction;
    record.durable!.snapshot.prompt = kind === 'original' ? original : kind === 'internal' ? `持久确认记录 ID：${h.record.id}` : '';
    await h.repos.config.set(`lark.interaction.${h.config.appId}.${h.record.id}`, JSON.stringify(record));
    await h.click(); await h.waitConfirmed();
    await vi.waitFor(() => expect(h.service.reply.mock.calls.some(([input]) => input.cardKind === 'result' && input.taskId === `confirmation_${h.record.id}`)).toBe(true));
    await vi.waitFor(async () => expect(JSON.parse((await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, `confirmation_${h.record.id}`))!.extra!).final_delivery_state).toBe('delivered'));
    const expected = kind === 'original' ? larkTaskTitle(original, h.config.name) : '已确认';
    const inputs = [...h.service.reply.mock.calls, ...h.service.update.mock.calls].map(([input]) => input)
      .filter(input => input.taskId === `confirmation_${h.record.id}`);
    expect(inputs.length).toBeGreaterThan(1);
    for (const input of inputs) {
      expect(input.taskName).toBe(expected);
      const card = buildLarkCard(input);
      if ('header' in card) expect(card.header!.title.content).toBe(buildLarkCard({ ...input, taskId: 'om_title_control', adhdMode: false, taskName: expected }).header!.title.content);
      expect(card.config.summary.content).toContain(expected);
      expect(card.config.summary.content).not.toContain('持久确认记录 ID');
      expect(card.config.summary.content).not.toContain(h.record.id);
    }
    const mapping = (await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, `confirmation_${h.record.id}`))!;
    expect(JSON.parse(mapping.extra!).task_name).toBe(expected);
    const inbox = (await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, `confirmation_${h.record.id}`))!;
    expect(JSON.parse(mapping.extra!).anchor_message_id).toBe(inbox.event.replyMessageId);
    const internal = JSON.parse(inbox.event.content).text.slice('@_user_1 '.length);
    expect(internal).toContain(`持久确认记录 ID：${h.record.id}`);
    expect((await h.runtime.getTasks(h.sessionId))[1]!.prompt).toBe(internal);
    expect(h.sends[1]).toContain(internal);
    await h.restart();
    await h.coordinator.handle(event('om_title_tasks', '/tasks'), h.config);
    const dashboard = h.service.reply.mock.calls.at(-1)![0];
    expect(displayedText(dashboard.elements)).toContain(expected);
    expect(displayedText(dashboard.elements)).not.toContain('持久确认记录 ID');
    expect(displayedText(dashboard.elements)).not.toContain(h.record.id);
    const saved = JSON.parse(mapping.extra!);
    delete saved.final_delivery_state;
    delete saved.final_message_id;
    delete saved.final_card_input;
    await h.repos.channelMappings.save({ ...mapping, extra: JSON.stringify(saved) });
    await h.coordinator.reconcile(h.config);
    const recovered = JSON.parse((await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, `confirmation_${h.record.id}`))!.extra!).final_card_input;
    expect(recovered.taskName).toBe(expected);
    expect(buildLarkCard(recovered).config.summary.content).toContain(expected);
  });

  it('uses the original replay name in queued status and the dashboard across listener restart', async () => {
    const h = await harness({ continuation: 'ask' });
    await h.coordinator.handle(event('om_title_blocker', '先处理另一项'), h.config);
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    await h.click(); await h.waitConfirmed();
    const key = `confirmation_${h.record.id}`;
    await vi.waitFor(async () => expect(JSON.parse((await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, key))!.extra!).runtime_task_id).toBeTruthy());
    const queued = (await h.runtime.getTasks(h.sessionId)).find(task => task.status === 'queued')!;
    expect(queued.prompt).toContain(`持久确认记录 ID：${h.record.id}`);
    expect(queued.prompt).toContain('原操作对象快照：');
    const combined = { ...queued, prompt: `先前的排队请求\n\n${queued.prompt}` };
    expect(await h.coordinator.parts.core.taskDisplayPrompt(h.config, 'oc_group', h.sessionId, combined)).toBe('把发布会事项记到待办 A');
    expect(combined.prompt).toBe(`先前的排队请求\n\n${queued.prompt}`);
    const rawPath = '/synthetic/private/working-copy';
    await h.coordinator.handle(event('om_other_queued', `检查 ${rawPath}`, 'ou_bob'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(h.sessionId)).filter(task => task.status === 'queued')).toHaveLength(2));
    for (const restarted of [false, true]) {
      if (restarted) await h.restart();
      for (const command of ['/status', '/tasks', '/queue']) {
        await h.coordinator.handle(event(`om_title_${command.slice(1)}_${restarted}`, command), h.config);
        const input = h.service.reply.mock.calls.at(-1)![0];
        const text = displayedText(buildLarkCard(input));
        expect(text).toContain('把发布会事项记到待办 A');
        expect(text).not.toContain('持久确认记录 ID');
        expect(text).not.toContain('原操作对象快照');
        expect(text).not.toContain(h.record.id);
        if (command === '/status') {
          expect(text).toContain('**待执行指令**：2 条');
          expect(text).not.toContain(rawPath);
          expect(text).not.toContain(h.config.workspace);
          expect(text).not.toContain(h.sessionId);
        }
      }
      await vi.waitFor(() => expect(h.coordinator.parts.state.tasks.get('om_title_blocker')!.requestUpdate).toBeTypeOf('function'));
      await h.coordinator.parts.state.tasks.get('om_title_blocker')!.requestUpdate!('running');
      const queue = h.service.update.mock.calls.at(-1)![0].elements.find((item: any) => item.element_id === 'queue_summary');
      expect(queue.content).toContain('把发布会事项记到待办 A');
      expect(queue.content).not.toContain('持久确认记录 ID');
      expect(queue.content).not.toContain(h.record.id);
    }
  });

  it.each(['cancel', 'top', 'steer'])('uses the original replay name in /queue %s receipts without changing the queued input', async action => {
    const h = await harness({ continuation: 'ask' });
    await h.coordinator.handle(event('om_title_blocker', '先处理另一项'), h.config);
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    await h.click(); await h.waitConfirmed();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(h.sessionId)).filter(task => task.status === 'queued')).toHaveLength(1));
    const queued = (await h.runtime.getTasks(h.sessionId)).find(task => task.status === 'queued')!;
    await h.coordinator.handle(event(`om_title_action_${action}`, `/queue ${action} 1`), h.config);
    const input = h.service.reply.mock.calls.at(-1)![0];
    expect(input.markdown).toContain('把发布会事项记到待办 A');
    expect(input.markdown).not.toContain('持久确认记录 ID');
    expect(input.markdown).not.toContain(h.record.id);
    expect((await h.runtime.getTasks(h.sessionId)).find(task => task.id === queued.id)!.prompt).toBe(queued.prompt);
    expect(queued.prompt).toContain(`持久确认记录 ID：${h.record.id}`);
  });

  it('never redispatches a confirmation if the service exits after card registration but before its host marker', async () => {
    const h = await harness({ beforeMarkerCrash: true });
    expect((await h.runtime.getEvents(h.sessionId)).some(event => event.id.startsWith('deferred:'))).toBe(false);
    expect(h.repos.execution.getTaskExecution(h.owner.taskId)?.task.status).toBe('reconcile_required');
    await h.restartService();
    for (let count = 0; count < 3; count++) await h.coordinator.reconcile(h.config);
    expect(h.sends).toHaveLength(1);
    expect(await h.repos.config.list!(`lark.redispatch.${h.config.appId}.`)).toEqual([]);
    expect(h.repos.execution.getTaskExecution(h.owner.taskId)?.currentAttempt?.settlement).toBeUndefined();
    expect((await h.interactions()).find(item => item.id === h.record.id)?.state).toBe('pending');
    await h.click(); await h.waitConfirmed();
    const replay = await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, `confirmation_${h.record.id}`);
    expect(replay?.workflowRequestId).toBe(h.record.id);
    expect(replay?.sessionId).toBe(h.sessionId);
    expect(h.repos.execution.getTaskExecution(h.owner.taskId)?.task.status).toBe('reconcile_required');
    expect(h.repos.execution.getTaskExecution(h.owner.taskId)?.currentAttempt?.settlement).toBeUndefined();
    expect(h.sends).toHaveLength(1);
  });

  it('rejects an old held replay action for an already registered confirmation', async () => {
    const h = await harness({ legacy: true });
    const mapping = (await h.repos.channelMappings.list(`lark-card:${h.config.appId}`)).find(item => item.externalId === 'om_original')!;
    const saved = JSON.parse(mapping.extra!);
    const key = `lark.redispatch.${h.config.appId}.om_original.1`;
    const held = { id: 'held_old', boot: 'old', phase: 'held', action: 'rerun_in_new_session', appId: h.config.appId, taskId: 'om_original', turn: 1,
      chatId: 'oc_group', cardMessageId: saved.card_message_id, taskName: '原请求', sessionId: h.sessionId, runtimeTaskId: h.owner.taskId, operatorOpenId: 'ou_alice',
      redispatch: { count: 0, resumed: false, auto: true, code: 'DAEMON_SHUTDOWN' } };
    await h.repos.config.set(key, JSON.stringify(held));
    const retry = await h.coordinator.handleAction({ action: 'replay_turn', task_id: 'om_original', turn: 1 }, 'ou_alice', { messageId: saved.card_message_id, chatId: 'oc_group' });
    expect(retry).toMatchObject({ type: 'warning', content: '确认已登记，请使用原确认卡。' });
    expect(JSON.parse((await h.repos.config.get(key))!).phase).toBe('held');
    expect(h.sends).toHaveLength(1);
  });

  it('rejects an old retry callback after durable registration rather than dispatching the same message as turn two', async () => {
    const h = await harness();
    await vi.waitFor(async () => {
      const mapping = await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_original');
      expect(['cancelled', 'interrupted']).toContain(JSON.parse(mapping!.extra!).state);
    });
    const retry = await h.coordinator.handleAction({ action: 'retry', task_id: 'om_original', turn: 1 }, 'ou_alice', { messageId: 'om_original', chatId: 'oc_group' });
    // A successful retry response schedules dispatch asynchronously; observe its actual admission before asserting no replay.
    if (retry.type === 'success') await vi.waitFor(async () => expect(await h.runtime.getTasks(h.sessionId)).toHaveLength(2));
    expect(await h.runtime.getTasks(h.sessionId)).toHaveLength(1);
    expect(h.sends).toHaveLength(1);
    expect(retry).toMatchObject({ type: 'warning', content: '确认已登记，请使用原确认卡。' });
  });

  it('recognizes confirmations registered before host markers existed when rejecting a restored retry card', async () => {
    const h = await harness({ legacy: true });
    expect((await h.runtime.getEvents(h.sessionId)).some(event => event.id.startsWith('deferred:'))).toBe(false);
    const retry = await h.coordinator.handleAction({ action: 'retry', task_id: 'om_original', turn: 1 }, 'ou_alice', { messageId: 'om_original', chatId: 'oc_group' });
    expect(retry).toMatchObject({ type: 'warning', content: '确认已登记，请使用原确认卡。' });
    await h.restart();
    await h.coordinator.handle(event('om_retry_legacy', '/retry'), h.config);
    expect(h.sends).toHaveLength(1);
  });

  it('does not treat a later queued cancellation as the earlier task confirmation', async () => {
    const h = await harness({ continuation: 'ask' });
    await h.coordinator.handle(event('om_hold', '先处理另一项'), h.config);
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    await h.coordinator.handle(event('om_queued', '排队的独立请求'), h.config);
    await vi.waitFor(async () => expect(await h.runtime.getTasks(h.sessionId)).toHaveLength(3));
    const queued = (await h.runtime.getTasks(h.sessionId))[2]!;
    await h.runtime.cancelQueued(h.sessionId, queued.id, 'ou_alice');
    await vi.waitFor(() => expect([...h.service.send.mock.calls, ...h.service.reply.mock.calls].some(([input]: any) => input.cardKind === 'result' && input.taskId === 'om_queued' && input.state === 'cancelled')).toBe(true));
    await h.coordinator.reconcile(h.config);
    const retry = await h.coordinator.handleAction({ action: 'retry', task_id: 'om_queued', turn: 1 }, 'ou_alice', { messageId: 'om_queued', chatId: 'oc_group' });
    expect(retry).toMatchObject({ type: 'success', content: '已开始重试' });
  });
  it('keeps native question markdown intact without repeating descriptions and renders them in the ADHD option position', async () => {
    const h = await harness({ native: true });
    const question = '确认写入 A？\n\n实际目标表：[待办表](https://example.com/table)';
    const description = '不应在卡正文里显示的说明';
    expect(h.record.question).toBe(question);
    const cardInput = h.service.reply.mock.calls.find(([input]) => input.taskId === h.record.id)![0];
    expect(cardInput.elements[0]).toEqual({ tag: 'markdown', content: question });
    const card = buildLarkCard(cardInput);
    expect(card).not.toHaveProperty('header');
    expect(JSON.stringify(card).split(description)).toHaveLength(2);
    expect(cardInput.elements[1]).toMatchObject({ tag: 'markdown', content: expect.stringContaining('请选择一项') });
    expect(cardInput.elements[2]).toMatchObject({ tag: 'button', type: 'primary' });
    expect(cardInput.elements[3]).toEqual({ tag: 'div', element_id: 'workflow_answer_choice_description_0',
      text: { tag: 'plain_text', content: description } });
    expect(cardInput.elements).toHaveLength(4);
  });

  it('settles a deferred ask quietly without attributing a user interrupt, retrying or replaying the original request', async () => {
    const h = await harness();
    const tasks = await h.runtime.getTasks(h.sessionId);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ status: 'cancelled' });
    expect(tasks[0]!.interruptedByActor).toBeUndefined();
    const attempt = h.repos.execution.getTaskExecution(h.owner.taskId)!.currentAttempt!;
    expect(attempt.settlement).toMatchObject({ kind: 'driver_result', outcome: 'cancelled', stopReason: `deferred:${h.record.id}` });
    await h.coordinator.reconcile(h.config);
    await h.restart();
    await h.coordinator.reconcile(h.config);
    expect(h.sends).toHaveLength(1);
    const retry = await h.coordinator.handleAction({ action: 'retry', task_id: 'om_original', turn: 1 }, 'ou_alice', { messageId: 'om_original', chatId: 'oc_group' });
    expect(retry.type).toBe('warning');
    await h.coordinator.handle(event('om_retry', '/retry'), h.config);
    expect(h.sends).toHaveLength(1);
    const results = [...h.service.send.mock.calls, ...h.service.reply.mock.calls].filter(([input]: any) => input.cardKind === 'result');
    expect(results).toEqual([]);
    expect(h.service.addReaction).not.toHaveBeenCalledWith(expect.anything(), 'THUMBSDOWN');
    expect((await h.interactions()).find(item => item.id === h.record.id)?.state).toBe('pending');
    await h.click(); await h.waitConfirmed();
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    expect(h.sends[1]).toContain(h.record.id);
  });
  it('sends a standalone result after a durable confirmation in a private chat', async () => {
    const h = await harness({ threaded: false, chatType: 'p2p' });
    await h.click(); await h.waitConfirmed();
    const result = expect.objectContaining({ taskId: `confirmation_${h.record.id}`, state: 'completed', cardKind: 'result' });
    await vi.waitFor(() => expect(h.service.send).toHaveBeenCalledWith(result));
    expect(h.service.reply).not.toHaveBeenCalledWith(result);
  });

  it.each([true, false])('uses real reply anchors after confirmation for nested ask, permission and results (threaded=%s)', async threaded => {
    for (const continuation of ['ask', 'permission', undefined] as const) {
      const h = await harness({ threaded, continuation });
      await h.click(); await h.waitConfirmed();
      await vi.waitFor(() => expect(h.sends).toHaveLength(2));
      const syntheticId = `confirmation_${h.record.id}`;
      const anchor = threaded ? 'om_root' : h.record.cardId!;
      const inbox = await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, syntheticId);
      expect(inbox?.event).toMatchObject({ messageId: syntheticId, replyMessageId: anchor });
      if (continuation === 'ask') {
        const next = await h.broker.register({ sessionId: h.sessionId, question: '再次确认 B？', choices: [{ label: '确认 B', value: 'write_b' }] }, h.runtime.getActiveTaskContext(h.sessionId)!);
        expect(next.status).toBe('deferred');
        const nested = (await h.interactions()).find(record => record.durable && record.id !== h.record.id)!;
        expect(nested.cardId).toMatch(/^om_/); expect(nested.state).toBe('pending');
        expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: nested.id, messageId: anchor, ...(threaded ? { replyInThread: true } : {}) }));
      } else if (continuation === 'permission') {
        await vi.waitFor(async () => expect((await h.interactions()).find(record => record.kind === 'permission')?.cardId).toMatch(/^om_/));
        const permission = (await h.interactions()).find(record => record.kind === 'permission')!;
        expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: permission.id, messageId: anchor }));
      } else {
        await vi.waitFor(() => expect(h.service.reply.mock.calls.some(([input]) => input.taskId === syntheticId && input.state === 'completed')).toBe(true));
        expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: syntheticId, messageId: anchor, state: 'completed' }));
      }
      expect(h.rejectedIds).toEqual([]);
      expect(h.service.reply.mock.calls.every(([input]) => input.messageId.startsWith('om_'))).toBe(true);
      for (const method of [h.service.addReaction, h.service.deleteReaction, h.service.getMessage, h.service.getMessageItems]) expect(method.mock.calls.every(([id]) => id.startsWith('om_'))).toBe(true);
      const mapping = await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, syntheticId);
      expect(JSON.parse(mapping!.extra!).reply_message_id).toBe(anchor);
      await h.click(); expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toHaveLength(1);

    }
  });

  it.each([true, false, 'p2p'] as const)('retains real anchors across a seed crash and full service restart, then delivers another confirmation (threaded=%s)', async threaded => {
    const h = await harness({ threaded: threaded === true, chatType: threaded === 'p2p' ? 'p2p' : 'group', continuation: 'ask' });
    const seed = LarkTaskInbox.prototype.seed;
    const spy = vi.spyOn(LarkTaskInbox.prototype, 'seed').mockImplementationOnce(async function (...args) {
      await seed.apply(this, args); throw new Error('crash after seed');
    });
    await h.click(); spy.mockRestore();
    const syntheticId = `confirmation_${h.record.id}`;
    const anchor = threaded === true ? 'om_root' : h.record.cardId!;
    expect((await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, syntheticId))?.event.replyMessageId).toBe(anchor);
    await h.restartService();
    await h.waitConfirmed(); await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    await h.broker.register({ sessionId: h.sessionId, question: '重启后再次确认？', choices: [{ label: '确认', value: 'yes' }] }, h.runtime.getActiveTaskContext(h.sessionId)!);
    const nested = (await h.interactions()).find(record => record.durable && record.id !== h.record.id)!;
    expect(nested).toMatchObject({ state: 'pending', event: { messageId: syntheticId, replyMessageId: anchor } });
    expect(nested.cardId).toMatch(/^om_/);
    const saved = JSON.parse((await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, syntheticId))!.extra!);
    expect(saved.reply_message_id).toBe(anchor);
    const restored = h.coordinator.parts.cards.restoredCardTask(h.config, { externalId: syntheticId, sessionId: h.sessionId }, saved);
    expect(restored.event).toMatchObject({ messageId: syntheticId, replyMessageId: anchor });
    expect(h.rejectedIds).toEqual([]);
    expect(h.service.reply.mock.calls.every(([input]) => input.messageId.startsWith('om_'))).toBe(true);
    await h.click(); expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toHaveLength(1);
  });
  it('escapes card tags from the Agent question on a durable confirmation card', async () => {
    const h = await harness({ question: '确认 <at id=all></at> <text_tag>写入</text_tag>？' });
    const cardInput = h.service.reply.mock.calls.find(([input]) => input.taskId === h.record.id)![0];
    expect(cardInput.elements[0].content).toBe('确认 &lt;at id=all&gt;&lt;/at&gt; &lt;text\\_tag&gt;写入&lt;/text\\_tag&gt;？');
  });

  it('shows how to answer and keeps the original operation after later messages', async () => {
    const h = await harness();
    expect(Date.parse(h.record.expiresAt!) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(h.broker.listPending()).toEqual([]);
    const card = h.service.reply.mock.calls.find(([input]) => input.taskId === h.record.id)![0];
    const json = JSON.stringify(buildLarkCard(card));
    expect(json).toContain('确认写入 A');
    expect(json).not.toContain('task_status');
    expect(json).toContain('截止时间为');
    expect(json).not.toContain('可选项：');
    expect(json).not.toContain('引用本卡片');
    await h.coordinator.handle(event('om_later', '现在处理 B'), h.config);
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    await h.coordinator.reconcile(h.config);
    expect((await h.interactions())[0]!.state).toBe('pending');
    expect(await h.click()).toMatchObject({ type: 'success' });
    await h.waitConfirmed();
    await vi.waitFor(() => expect(h.sends).toHaveLength(3));
    expect(h.sends[2]).toContain(h.record.id);
    expect(h.sends[2]).toContain('确认写入 A');
    expect(h.sends[2]).toContain('发布会事项记到待办 A');
    expect(h.sends[2]).toContain('写入前按原流程检索去重');
    expect(h.sends[2]).toContain('write');
    expect((await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, `confirmation_${h.record.id}`))?.sessionId).toBe(h.sessionId);
    expect((await h.repos.sessions.list())).toHaveLength(1);
    expect(h.service.update.mock.calls.some(([input]) => JSON.stringify(input).includes('已确认写入'))).toBe(true);
  });
  it('keeps the expired question and explains how to continue without replaying it', async () => {
    const h = await harness();
    const deadline = Date.parse(h.record.expiresAt!);
    expect(deadline - Date.now()).toBeGreaterThan(24 * 3_600_000 - 60_000);
    expect(deadline - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    vi.spyOn(Date, 'now').mockReturnValue(deadline + 1);
    await h.coordinator.reconcile(h.config);
    expect((await h.interactions())[0]).toMatchObject({ state: 'expired', timedOutAt: expect.any(String), cardClosedAt: expect.any(String) });
    const closes = () => h.service.update.mock.calls.map(([input]) => input).filter(input => input.taskId === h.record.id);
    expect(closes()).toHaveLength(1);
    expect(closes()[0]).toMatchObject({ statusLabel: '已过期', readOnly: true, elements: [
      { tag: 'markdown', content: '确认写入 A？' },
      { tag: 'markdown', content: expect.stringContaining('在原对话 @机器人发一条新消息') },
      { tag: 'button', text: { content: '重新发起' } }
    ] });
    await h.coordinator.reconcile(h.config);
    expect(closes()).toHaveLength(1);
    expect(await h.coordinator.parts.core.workflows.reconcile(h.config.appId)).toBe(0);
    expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toEqual([]);
    expect(h.sends).toHaveLength(1);
  });
  it('projects waiting, continuation and expiry without changing the execution settlement', async () => {
    const h = await harness({ question: '已核对目标表，尚无同名事项。\n\n是否写入 A？' });
    const key = `lark.interaction.${h.config.appId}.${h.record.id}`;
    const question = h.service.reply.mock.calls.find(([input]) => input.taskId === h.record.id)![0];
    expect(displayedText(question.elements)).toContain('已核对目标表，尚无同名事项。');
    const readReport = vi.spyOn(h.runtime, 'getSessionTaskReport');
    vi.spyOn(h.coordinator.parts.core.workflows, 'list').mockResolvedValueOnce([
      h.record,
      { ...h.record, id: 'later_question', state: 'expired', timedOutAt: h.record.updatedAt },
      { ...h.record, id: 'reissued_question', reissuedAs: 'another_question' }
    ]);
    expect(await h.dashboardTask()).toMatchObject({ status: 'expired' });
    expect(readReport).not.toHaveBeenCalled();
    const rows = [
      [{}, 'awaiting_answer'],
      [{ expiresAt: new Date(Date.now() - 60_000).toISOString() }, 'expired']
    ] as const;
    for (const [patch, expected] of rows) {
      await h.repos.config.set(key, JSON.stringify({ ...h.record, ...patch }));
      expect(await h.dashboardTask()).toMatchObject({ status: expected });
      expect(readReport).not.toHaveBeenCalled();
      expect(await h.webTask()).toMatchObject({ status: 'cancelled', deferredQuestionStatus: expected });
      expect(await h.webTask()).not.toHaveProperty('question');
    }
    await h.repos.config.set(key, JSON.stringify(h.record));
    await h.click(); await h.waitConfirmed();
    await h.click();
    await vi.waitFor(async () => {
      const receipt = await h.continuationInbox();
      expect(receipt).toMatchObject({ state: 'accepted', taskId: expect.any(String) });
      expect(await h.runtime.getTask(h.sessionId, receipt!.taskId!)).toBeDefined();
    });
    expect(await h.dashboardTask()).toMatchObject({ status: 'continued' });
    expect(await h.webTask()).toMatchObject({ status: 'cancelled', deferredQuestionStatus: 'continued' });
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toHaveLength(1);
  });

  it('shows a seeded answer as received and closes it if restart recovery never submitted a continuation', async () => {
    const h = await harness();
    vi.spyOn(h.coordinator.parts.intake, 'handle').mockResolvedValueOnce(undefined);
    const toast = await h.click();
    expect(toast).toMatchObject({ type: 'success', content: expect.stringContaining('已收到答复') });
    await h.waitConfirmed();
    const receipt = await h.continuationInbox();
    expect(receipt).toMatchObject({ state: 'received' });
    expect(receipt?.taskId).toBeUndefined();
    expect(await h.dashboardTask()).toMatchObject({ status: 'answer_received' });
    expect(await h.webTask()).toMatchObject({ status: 'cancelled', deferredQuestionStatus: 'answer_received' });
    const close = h.service.update.mock.calls.find(([input]) => input.taskId === h.record.id)![0];
    expect(close).toMatchObject({ statusLabel: '已收到答复' });
    const body = displayedText(buildLarkCard(close).body);
    expect(body).toContain('已收到答复');
    expect(body).not.toContain('已继续');

    vi.spyOn(Date, 'now').mockReturnValue(Number(receipt!.event.createTime) + larkRedispatchMaxAgeMs + 1);
    await h.restart();
    expect(await h.continuationInbox()).toMatchObject({ state: 'failed', reason: 'backlog_expired' });
    expect(await h.dashboardTask()).toMatchObject({ status: 'closed' });
    expect(await h.webTask()).toMatchObject({ status: 'cancelled', deferredQuestionStatus: 'closed' });
    expect(await h.runtime.getTasks(h.sessionId)).toHaveLength(1);
    expect(h.sends).toHaveLength(1);
  });

  it('rejects a click that arrives after the deadline but before reconcile', async () => {
    const h = await harness();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(h.record.expiresAt!) + 1);
    const guidance = expect.objectContaining({ type: 'error', content: expect.stringContaining('已过期，没有执行。') });
    expect(await h.click()).toEqual(guidance);
    expect((await h.interactions())[0]).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
    expect(await h.click()).toEqual(guidance);
    expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toEqual([]);
    expect(h.sends).toHaveLength(1);
  });
  it('一次确认几件事：一张卡列出全部题目，选完一起提交后另起一轮，每题的选择都交给 Agent', async () => {
    const h = await harness({ questions: [{ question: '写入 A？', choices: [{ label: '写入（推荐）', value: 'write' }, { label: '取消' }] }, { question: '写完通知谁？', choices: [{ label: '开发' }, { label: '测试' }], multiple: true }] });
    const card = h.service.reply.mock.calls.map(([input]) => input).find(input => input.taskId === h.record.id)!;
    const form = card.elements.find((element: any) => element.tag === 'form');
    expect(JSON.stringify(form)).toContain('写入 · 推荐');
    expect(form.elements.some((element: any) => element.tag === 'input')).toBe(false);
    const value = form.elements.find((element: any) => element.tag === 'button').behaviors[0].value;
    const submit = (form_value: Record<string, unknown>) => h.coordinator.handleAction({ ...value, form_value }, 'ou_alice', { messageId: h.record.cardId!, chatId: 'oc_group' });
    expect(await submit({ a_1: ['开发'] })).toMatchObject({ type: 'error', content: '第 1 题还没有回答，请填完再提交。' });
    expect((await h.interactions())[0]!.state).toBe('pending');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 5 });
    expect(await submit({ a_0: 'write', a_1: ['开发', '测试'] })).toMatchObject({ type: 'success' });
    await h.waitConfirmed();
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    expect(h.sends[1]).toContain('1. 写入 A？\n回答：write');
    expect(h.sends[1]).toContain('2. 写完通知谁？\n回答：开发、测试');
    const closed = h.service.update.mock.calls.map(([input]) => input).filter(input => input.taskId === h.record.id).at(-1);
    expect(displayedText(buildLarkCard(closed).body)).toContain('回答：开发、测试');
    expect(displayedText(buildLarkCard(closed).body)).toMatch(/回答：写入\n/);
  });

  describe('过期的确认卡重新发起', () => {
    const expired = async () => {
      const h = await harness();
      const at = Date.parse(h.record.expiresAt!) + 1;
      vi.spyOn(Date, 'now').mockImplementation(() => at);
      await h.coordinator.reconcile(h.config);
      const reissue = (actor = 'ou_alice', record = h.record) => {
        if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 5 });
        return h.coordinator.handleAction({ dutydeck_workflow: 'reissue', request_id: record.id, generation: record.boot }, actor, { messageId: record.cardId!, chatId: 'oc_group' });
      };
      const fresh = async () => (await h.interactions()).find(item => item.id !== h.record.id);
      const lastCard = () => h.service.update.mock.calls.map(([input]) => input).filter(input => input.taskId === h.record.id).at(-1);
      return { h, reissue, fresh, lastCard };
    };

    it('保留原问题和一个按钮；点击只出一张同样内容的新卡，不执行；在新卡上选了才执行', async () => {
      const { h, reissue, fresh, lastCard } = await expired();
      const old = displayedText(buildLarkCard(lastCard()).body);
      expect(old).toContain('确认写入 A？');
      expect(old).toContain('重新发起');
      const toasts = await Promise.all([reissue(), reissue()]);
      expect(toasts.every(toast => (toast as { type: string }).type === 'success')).toBe(true);
      await vi.waitFor(async () => expect((await fresh())?.cardId).toBeTruthy());
      const next = (await fresh())!;
      expect(await h.interactions()).toHaveLength(2);
      expect(next).toMatchObject({ state: 'pending', question: h.record.question, durable: { choices: h.record.durable!.choices, snapshot: h.record.durable!.snapshot } });
      expect(next.durable).not.toHaveProperty('answer');
      expect(Date.parse(next.expiresAt!) - Date.now()).toBe(24 * 60 * 60_000);
      expect(h.sends).toHaveLength(1);
      expect(await h.dashboardTask()).toMatchObject({ status: 'awaiting_answer' });
      expect(await h.webTask()).toMatchObject({ deferredQuestionStatus: 'awaiting_answer' });
      await h.elapseCloseDelay();
      await vi.waitFor(() => expect(displayedText(buildLarkCard(lastCard()).body)).toContain('已经重新发起'));
      expect(JSON.stringify(lastCard())).not.toContain('workflow_reissue');
      expect(await reissue()).toMatchObject({ content: expect.stringContaining('已经重新发起过') });
      await h.restart();
      expect(await reissue()).toMatchObject({ content: expect.stringContaining('已经重新发起过') });
      expect(await h.interactions()).toHaveLength(2);

      expect(await h.coordinator.handleAction({ dutydeck_workflow: 'answer', request_id: next.id, generation: next.boot, answer: 'write' }, 'ou_alice',
        { messageId: next.cardId!, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(h.sends).toHaveLength(2));
      expect(h.sends[1]).toContain('确认写入（write）');
    });

    it('没有权限的人点不了，按钮留着；发起人已经退群时也不能重新发起', async () => {
      const { h, reissue, fresh } = await expired();
      expect(await reissue('ou_bob')).toMatchObject({ type: 'error', content: expect.stringContaining('无权') });
      expect(await fresh()).toBeUndefined();
      h.service.listChatMembers.mockResolvedValue({ items: [{ memberId: 'ou_bob' }, { memberId: 'ou_eve' }], hasMore: false });
      expect(await reissue()).toMatchObject({ type: 'error' });
      expect(await fresh()).toBeUndefined();
      expect((await h.interactions())[0]!.reissuedAs).toBeUndefined();
    });

    it('升级前已经过期的旧卡没有按钮，也不接受重新发起', async () => {
      const { h, reissue, fresh } = await expired();
      const key = `lark.interaction.${h.config.appId}.${h.record.id}`;
      const legacy = JSON.parse((await h.repos.config.get(key))!) as LarkInteraction;
      delete legacy.reissuable;
      await h.repos.config.set(key, JSON.stringify(legacy));
      expect(await reissue()).toMatchObject({ type: 'error' });
      expect(await fresh()).toBeUndefined();
    });
  });
  it.each(['pending', 'ended'] as const)('settles a %s legacy confirmation without expiresAt on the first pass after restart, from local state', async state => {
    const h = await harness();
    if (state === 'ended') await h.coordinator.endDurableConfirmations(h.config.appId);
    const key = `lark.interaction.${h.config.appId}.${h.record.id}`;
    const legacy = JSON.parse((await h.repos.config.get(key))!) as LarkInteraction;
    delete legacy.expiresAt;
    legacy.cardCreatedAt = '2026-10-22T03:38:36.687Z';
    if (state === 'pending') legacy.updatedAt = legacy.cardCreatedAt;
    await h.repos.config.set(key, JSON.stringify(legacy));
    h.service.update.mockClear();
    h.service.listChatMembers.mockClear();
    await h.restart();
    const record = (await h.interactions()).find(item => item.id === h.record.id)!;
    const closes = h.service.update.mock.calls.map(([input]) => input).filter(input => input.taskId === h.record.id);
    if (state === 'pending') {
      expect(record).toMatchObject({ state: 'expired', timedOutAt: expect.any(String), cardClosedAt: expect.any(String) });
      expect(closes.map(input => input.elements.at(-2).content)).toEqual([expect.stringContaining('已过期，没有执行。')]);
      expect(closes[0].elements.at(-1)).toMatchObject({ tag: 'button', text: { content: '重新发起' } });
    } else {
      expect(record).toMatchObject({ state: 'expired', closeMessage: '已结束，未执行' });
      expect(record.timedOutAt).toBeUndefined();
      expect(closes).toEqual([]);
    }
    await h.coordinator.reconcile(h.config);
    expect(h.service.update.mock.calls.filter(([input]) => input.taskId === h.record.id)).toHaveLength(closes.length);
    expect(h.service.listChatMembers).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(1);
  });
  it('reconciles pending confirmations from local state and checks chat membership only when clicked', async () => {
    const h = await harness();
    h.service.listChatMembers.mockClear();
    for (let round = 0; round < 3; round++) await h.coordinator.reconcile(h.config);
    await h.restart();
    expect(h.service.listChatMembers).not.toHaveBeenCalled();
    expect(await h.coordinator.parts.core.workflows.reconcile(h.config.appId)).toBe(0);
    await h.save({ highRiskAllowedUsers: [{ openId: 'ou_mallory', name: 'Mallory' }] });
    expect(await h.click('ou_mallory')).toMatchObject({ type: 'error', content: '当前账号无权确认。' });
    expect(h.service.listChatMembers).toHaveBeenCalled();
    expect((await h.interactions())[0]!.state).toBe('pending');
    h.service.listChatMembers.mockResolvedValue({ items: [{ memberId: 'ou_bob' }, { memberId: 'ou_eve' }], hasMore: false });
    await h.coordinator.reconcile(h.config);
    expect((await h.interactions())[0]!.state).toBe('pending');
    expect(await h.click()).toMatchObject({ type: 'error', content: '已结束，未执行' });
    expect((await h.interactions())[0]!.state).toBe('expired');
    expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toEqual([]);
    expect(h.sends).toHaveLength(1);
  });
  it('restores pending cards after SQLite reopen and fresh Runtime/broker/coordinator restart without re-creating a waiter', async () => {
    const h = await harness();
    const cardsBefore = h.service.reply.mock.calls.length;
    await h.restartService();
    expect(h.service.reply.mock.calls.length).toBe(cardsBefore);
    expect((await h.interactions())[0]!.state).toBe('pending');
    expect(await h.click()).toMatchObject({ type: 'success' });
    await h.waitConfirmed();
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    expect(h.broker.listPending()).toEqual([]);
  });
  it.each([1, 20])('automatically retries failed durable card delivery with a five-attempt cap (%i failures)', async deliveryFailures => {
    vi.useFakeTimers();
    const h = await harness({ deliveryFailures });
    expect(h.record.cardId).toBeUndefined();
    await vi.advanceTimersByTimeAsync(deliveryFailures === 1 ? 7_000 : 85_000);
    const record = (await h.interactions())[0]!;
    if (deliveryFailures === 1) { expect(record.cardId).toBeDefined(); expect(record.state).toBe('pending'); expect(record.deliveryAttempts).toBe(2); }
    else { expect(record.cardId).toBeUndefined(); expect(record.state).toBe('expired'); expect(record.deliveryAttempts).toBe(5); }
    expect(h.sends).toHaveLength(1);
  });
  it('rejects an idle ADHD Lark ask instead of falling back to the legacy waiter', async () => {
    const h = await harness();
    await expect(h.broker.register({ sessionId: h.sessionId, question: 'stale', choices: [{ label: 'yes' }] }))
      .rejects.toMatchObject({ code: 'LARK_CONFIRMATION_ENDED' });
    expect(h.broker.listPending()).toEqual([]);
    expect(await h.interactions()).toHaveLength(1);
  });
  it('does not register a confirmation when cancellation wins the task interaction lookup before create', async () => {
    const h = await harness();
    const workflow = h.coordinator.parts.core.workflows;
    const list = h.repos.config.listByJsonField!.bind(h.repos.config);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(h.repos.config, 'listByJsonField').mockImplementation(async (prefix, filter) => {
      if (filter.field === 'taskId' && filter.values.includes('task_registration_lost')) { entered(); await gate; }
      return list(prefix, filter);
    });
    const controller = new AbortController();
    const deferred = workflow.defer({ appId: h.record.appId, sessionId: h.sessionId, taskId: 'task_registration_lost', turn: 1, event: h.record.event },
      { sessionId: h.sessionId, question: 'should never register', choices: [{ label: 'Y' }] }, h.record.durable!.snapshot, controller.signal);
    await started; controller.abort(); release();
    await expect(deferred).rejects.toMatchObject({ code: 'LARK_CONFIRMATION_ENDED' });
    spy.mockRestore();
    expect((await h.interactions()).filter(record => record.durable)).toHaveLength(1);
    expect(JSON.stringify(h.service.reply.mock.calls)).not.toContain('should never register');
  });
  it('CAS and durable inbox deduplicate concurrent and repeated callbacks', async () => {
    const h = await harness();
    await Promise.all([h.click(), h.click(), h.click()]);
    await h.waitConfirmed();
    await h.click();
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    const rows = await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`);
    expect(rows).toHaveLength(1);
  });
  it('rejects outsiders and forged choices; current explicit high-risk list can confirm for the requester', async () => {
    const h = await harness();
    expect(await h.click('ou_eve')).toMatchObject({ type: 'error', content: '当前账号无权确认。' });
    expect(await h.click('ou_alice', 'forged')).toMatchObject({ type: 'error' });
    expect((await h.interactions())[0]!.state).toBe('pending');
    await h.save({ highRiskAllowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    expect(await h.click('ou_bob')).toMatchObject({ type: 'success' });
    await h.waitConfirmed();
  });
  it('immediately honors high-risk list revocation without burning the requester card', async () => {
    const h = await harness();
    await h.save({ highRiskAllowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    await h.save({ highRiskAllowedUsers: [] });
    expect(await h.click('ou_bob')).toMatchObject({ type: 'error' });
    expect((await h.interactions())[0]!.state).toBe('pending');
    expect(await h.click()).toMatchObject({ type: 'success' });
  });
  it.each(['archive', 'listening', 'requester'] as const)('terminates without input when original %s is withdrawn', async reason => {
    const h = await harness();
    if (reason === 'archive') await h.runtime.archive(h.sessionId);
    if (reason === 'listening') await h.save({ listening: false });
    if (reason === 'requester') await h.save({ allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    expect(await h.click()).toMatchObject({ type: 'error', content: '已结束，未执行' });
    expect((await h.interactions())[0]!.state).toBe('expired');
    expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toEqual([]);
    await h.elapseCloseDelay();
    await vi.waitFor(() => expect(JSON.stringify(h.service.update.mock.calls)).toContain('已结束，未执行'), { timeout: 2_000 });
    expect(h.sends).toHaveLength(1);
  });
  it.each(['before', 'after'] as const)('recovers a resolving crash %s inbox seed, retaining one original-session input', async where => {
    const h = await harness();
    const seed = LarkTaskInbox.prototype.seed;
    const spy = vi.spyOn(LarkTaskInbox.prototype, 'seed').mockImplementationOnce(async function (...args) {
      if (where === 'after') await seed.apply(this, args);
      throw new Error('simulated process crash');
    });
    expect(await h.click()).toMatchObject({ type: 'error' });
    expect((await h.interactions())[0]!.state).toBe('resolving');
    spy.mockRestore();
    await h.restart();
    await h.waitConfirmed();
    await vi.waitFor(() => expect(h.sends).toHaveLength(2));
    expect(await h.repos.config.list!(`lark.inbox.${h.config.appId}.confirmation_`)).toHaveLength(1);
    expect((await h.repos.sessions.list())).toHaveLength(1);
  });
  it('pool disable persists and closes durable cards before removing HTTP/callback listening', async () => {
    const h = await harness();
    const httpClose = vi.fn(() => { expect(JSON.stringify(h.service.update.mock.calls)).toContain('已结束，未执行'); });
    const start = vi.spyOn(LarkLongConnectionListener.prototype, 'start').mockImplementation(async function (this: LarkLongConnectionListener) {
      Object.assign(this, { config: h.config, coordinator: h.coordinator, http: { close: httpClose } });
    });
    const pool = new LarkLongConnectionListenerPool(h.log);
    await pool.sync([h.config]);
    await h.save({ listening: false });
    await pool.sync([h.config]);
    expect(httpClose).toHaveBeenCalledOnce();
    expect(pool.activeAppIds).toEqual([]);
    expect((await h.interactions())[0]!.state).toBe('expired');
    expect(h.sends).toHaveLength(1);
    pool.stop(); start.mockRestore();
  });
  it.each(['recover', 'exhaust', 'shutdown'] as const)('disabled bot terminal PATCH retry can %s without retaining task/WS entry points', async mode => {
    const h = await harness();
    vi.useFakeTimers();
    let closes = 0;
    h.service.update.mockImplementation(async input => {
      if (input.taskId === h.record.id && (++closes === 1 || mode !== 'recover')) throw new LarkServiceError('LARK_OPENAPI_ERROR', 'fixture PATCH failure', 502, { upstreamCode: 230099 });
      return {};
    });
    const httpClose = vi.fn();
    const wsClose = vi.fn();
    const start = vi.spyOn(LarkLongConnectionListener.prototype, 'start').mockImplementation(async function (this: LarkLongConnectionListener) {
      Object.assign(this, { config: h.config, coordinator: h.coordinator, http: { close: httpClose }, client: { close: wsClose } });
    });
    const pool = new LarkLongConnectionListenerPool(h.log);
    await pool.sync([h.config]); await h.save({ listening: false }); await pool.sync([h.config]);
    expect(pool.activeAppIds).toEqual([]);
    expect(wsClose).toHaveBeenCalledOnce();
    expect(httpClose).not.toHaveBeenCalled();
    expect(closes).toBe(1);
    if (mode === 'shutdown') pool.stop();
    else await vi.advanceTimersByTimeAsync(mode === 'recover' ? 5_050 : 80_000);
    expect(httpClose).toHaveBeenCalled();
    expect(closes).toBe(mode === 'recover' ? 2 : mode === 'exhaust' ? 5 : 1);
    expect(h.sends).toHaveLength(1);
    expect((await h.interactions())[0]!.state).toBe('expired');
    expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ cardId: h.record.cardId }), expect.any(String));
    pool.stop(); start.mockRestore();
  });
  it('rechecks authorization when an inbox seed is recovered after a crash', async () => {
    const h = await harness();
    const seed = LarkTaskInbox.prototype.seed;
    const spy = vi.spyOn(LarkTaskInbox.prototype, 'seed').mockImplementationOnce(async function (...args) {
      await seed.apply(this, args); throw new Error('crash after seed');
    });
    await h.click(); spy.mockRestore();
    await h.save({ allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    await h.restart();
    expect(h.sends).toHaveLength(1);
    expect((await h.interactions())[0]!.state).toBe('expired');
  });
});
