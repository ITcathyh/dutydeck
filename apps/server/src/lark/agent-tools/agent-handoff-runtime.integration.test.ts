import { readAgentHandoffs } from '../delivery/agent-handoff.js';
import { buildLarkCard } from '../cards/layout.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import type { AgentConfig } from '@dutydeck/shared';
import { LarkMessageCoordinator } from '../coordinator/coordinator.js';
import { LarkGroupParticipation } from '../participation/group-participation.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from './tools.js';
import { resolveExplicitFinalContext } from '../delivery/explicit-final.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkChatMessage } from '../api/client.js';
import '../../../../../tests/support/wait-for-defaults.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const topic = { chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root' };
const mention = (openId: string) => [{ key: '@_user_1', name: openId, openId }];
const human = (id: string, target: string, text: string): LarkMessageEvent => ({
  ...topic, messageId: id, senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text',
  content: JSON.stringify({ text }), mentions: mention(target)
});

async function harness(options: { multiple?: boolean; beforeSubmit?: (agentId: string) => Promise<void> } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-agent-handoff-'));
  const ids = options.multiple ? ['a', 'b', 'c', 'd'] : ['a', 'b'];
  await Promise.all(ids.map(id => mkdir(join(directory, id))));
  const repos = createRepositories(join(directory, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const sends: Array<{ agentId: string; prompt: string; release: () => void }> = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    authorizeTask: async (session, _task, phase) => {
      if (phase === 'submit') await options.beforeSubmit?.(session.agentId);
    },
    driverFactory: (agent, _protocol, emit) => ({
      start: async () => {}, resume: async () => {}, stop: async () => {}, interrupt: async () => {},
      send: async prompt => {
        await new Promise<void>(release => sends.push({ agentId: agent.id, prompt, release }));
        emit({ type: 'text', data: { text: '脚本化轮次已完成' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    } satisfies AgentDriver)
  });
  const agents: AgentConfig[] = ids.map(id => ({ id, name: `Agent ${id.toUpperCase()}`, command: process.execPath,
    args: [], protocol: 'acp', cwd: join(directory, id), env: {}, permissionMode: 'ask', timeout: 10,
    capabilities: { pause: false, resume: true }, builtin: false }));
  await runtime.initialize(agents);
  const configs: StoredLarkConfig[] = ids.map(id => ({
    appId: `cli_${id}`, name: `Bot ${id.toUpperCase()}`, appSecret: 'fake', workspace: join(directory, id), defaultAgentId: id,
    permissionMode: 'ask', listening: true, fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false,
    groupCardMention: false, groupToolsEnabled: true, groupToolsAllowSend: true, pushIntervalMs: 1000,
    hideTraceOnComplete: false, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], allowedEmails: [],
    allowedBots: [], peerBotsAllowed: true, highRiskAllowedUsers: [], highRiskAllowedEmails: [],
    highRiskPattern: 'dangerous', riskControlMode: 'off'
  }));
  await repos.config.set(larkBotsConfigKey, JSON.stringify(configs));
  const messages = new Map<string, LarkChatMessage>();
  const addMessage = (id: string, text: string, sender: LarkChatMessage['sender'], parentId?: string) => {
    const row: LarkChatMessage = { messageId: id, chatId: topic.chatId, messageType: 'text',
      createTime: String(Date.now()), sender, rawContent: JSON.stringify({ text }), mentions: [],
      deleted: false, updated: false, threadId: topic.threadId, rootId: topic.rootId,
      ...(parentId ? { parentId } : {}) };
    messages.set(id, row);
    return row;
  };
  addMessage(topic.rootId, '原话题', { id: 'ou_alice', type: 'user' });
  addMessage('om_alice_a', '请检查需求', { id: 'ou_alice', type: 'user' }, topic.rootId);
  addMessage('om_alice_b', '先处理我这项工作', { id: 'ou_alice', type: 'user' }, topic.rootId);
  const receipts = new Map<string, string>();
  let sequence = 0;
  const emitted: Array<{ sender: string; id: string; text: string; parentId: string; inThread: boolean; key?: string }> = [];
  const clients = configs.map(config => {
    const sender = config.appId;
    const receipt = async (input: any) => ({ messageId: `om_card_${++sequence}`, chatId: topic.chatId });
    const replyText = vi.fn(async (input: { messageId: string; text: string; replyInThread?: boolean; idempotencyKey?: string }) => {
      const key = input.idempotencyKey ? `${sender}:${input.idempotencyKey}` : undefined;
      const existing = key && receipts.get(key);
      if (existing) return { messageId: existing, chatId: topic.chatId };
      const id = `om_tool_${++sequence}`;
      addMessage(id, input.text, { type: 'app', id: sender, idType: 'app_id', name: config.name }, input.messageId);
      emitted.push({ sender, id, text: input.text, parentId: input.messageId, inThread: input.replyInThread === true, key: input.idempotencyKey });
      if (key) receipts.set(key, id);
      return { messageId: id, chatId: topic.chatId };
    });
    return {
      send: vi.fn(receipt), reply: vi.fn(receipt), sendText: vi.fn(receipt), replyText, uploadFile: vi.fn(), replyFile: vi.fn(receipt),
      update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
      getBotInfo: vi.fn(async () => ({ appName: config.name, openId: `ou_${sender.slice(4)}` })),
      getMessage: vi.fn(async (id: string) => { const row = messages.get(id); if (!row) throw new Error(`Unknown ${id}`); return row; }),
      getMessageItems: vi.fn(async () => []),
      listChatMembers: vi.fn(async (input: any) => ({ items: input.memberTypes?.includes('bot')
        ? configs.map(item => ({ memberId: `ou_${item.appId.slice(4)}`, openId: `ou_${item.appId.slice(4)}`,
            appId: item.appId, name: item.name, memberType: 'bot' }))
        : [{ memberId: 'ou_alice', openId: 'ou_alice', name: 'Alice', memberType: 'user' }], hasMore: false, securityLimited: false })),
      listChatMessages: vi.fn(async () => ({ items: [...messages.values()], hasMore: false })),
      getUserEmails: vi.fn(async () => []), addReaction: vi.fn(async () => ({ reactionId: 'reaction' })),
      deleteReaction: vi.fn(async () => {})
    };
  });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const participation = configs.map((config, index) => new LarkGroupParticipation({
    repository: repos.collaboration, decider: { decide: async () => ({ action: 'silent' as const, reason: '无主动回复', evidenceIds: [], updates: [] }), respond: vi.fn() },
    authorize: async () => true, readConfig: async () => config, serviceFor: () => clients[index] as any,
    debounceMs: 10_000
  }));
  const coordinators = configs.map((config, index) => new LarkMessageCoordinator(runtime, clients[index] as any, log,
    Math.random, `ou_${config.appId.slice(4)}`, async (_chatId, peerId) => peerId === `ou_${index ? 'a' : 'b'}`,
    repos.channelMappings, async () => 'group', config.appId === 'cli_c' ? {
      integrationMode: 'legacy_unmanaged', authorize: async () => ({ allowed: false, reason: 'denied', code: 'denied' } as any)
    } : undefined, undefined, { store: repos.config, participation: participation[index] }));
  await Promise.all(coordinators.map((coordinator, index) => coordinator.initializeWorkflows(configs[index]!)));
  const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://localhost', 'roundtrip-secret');
  const tools = new LarkAgentToolsService(capabilities, repos.config, {
    authorizeTool: async () => {}, clientFactory: config => clients[configs.findIndex(item => item.appId === config.appId)]! as any,
    workbenchTask: id => runtime.getActiveTaskContext(id),
    finalTaskContext: async (binding, task) => resolveExplicitFinalContext(await repos.channelMappings.list(`lark-card:${binding.appId}`), binding, task)
  });
  const ready = async (appId: string, messageId: string) => vi.waitFor(async () => {
    const row = (await repos.channelMappings.list(`lark-card:${appId}`)).find(item => item.externalId === messageId);
    expect(row).toBeTruthy();
    const saved = JSON.parse(row!.extra!);
    expect(saved.runtime_task_id).toBeTruthy();
    const session = (await repos.sessions.get(row!.sessionId))!;
    const active = runtime.getActiveTaskContext(session.id);
    expect(active?.attemptId).toBeTruthy();
    expect(active?.taskId).toBe(saved.runtime_task_id);
    return { row: row!, session, active: active!, token: capabilities.environmentFor(session).dutydeck_group_tools_token!,
      turn: capabilities.finalTurnToken(session.id, active!.taskId, active!.attemptId!) };
  }, { timeout: 10_000 });
  const deliveredEvent = (id: string, target: string): LarkMessageEvent => {
    const row = messages.get(id)!;
    return { ...topic, messageId: id, parentId: row.parentId, senderOpenId: `ou_${row.sender.id!.slice(4)}`,
      senderType: 'app', messageType: 'text', content: row.rawContent, mentions: mention(target) };
  };
  cleanups.push(async () => {
    sends.forEach(send => send.release());
    coordinators.forEach(item => item.stop());
    await Promise.all(participation.map(item => item.close()));
    capabilities.close(); await runtime.shutdown(); repos.close(); await rm(directory, { recursive: true, force: true });
  });
  const source = async () => {
    const mapping = (await repos.channelMappings.get('lark-card:cli_a', 'om_alice_a'))!;
    const saved = JSON.parse(mapping.extra!);
    return { saved, rows: await readAgentHandoffs(repos.config, runtime as any, saved, mapping.sessionId, mapping.externalId) };
  };
  return { repos, runtime, configs, clients, coordinators, tools, sends, emitted, messages, ready, deliveredEvent, source, directory };
}

describe('Agent handoff A → B → A through Runtime, SQLite and both Lark coordinators', () => {
  it('queues a duplicate-safe handoff, returns the result in-thread and stops the acknowledgement loop', async () => {
    let enteredB!: () => void, releaseB!: () => void;
    const preparingB = new Promise<void>(resolve => { enteredB = resolve; });
    const submitB = new Promise<void>(resolve => { releaseB = resolve; });
    let gatedB = false;
    const h = await harness({ beforeSubmit: async agentId => {
      if (agentId === 'b' && !gatedB) { gatedB = true; enteredB(); await submitB; }
    } });
    cleanups.push(async () => { releaseB(); });
    const [a, b] = h.configs;
    await h.coordinators[0]!.handle(human('om_alice_a', 'ou_a', '请检查需求'), a!);
    const firstA = await h.ready(a!.appId, 'om_alice_a');
    await vi.waitFor(() => expect(h.sends.filter(send => send.agentId === 'a')).toHaveLength(1));
    await h.coordinators[1]!.handle(human('om_alice_b', 'ou_b', '先处理我这项工作'), b!);
    await preparingB;
    const firstB = await h.ready(b!.appId, 'om_alice_b');
    // A running task owns a claim; submission authorization may still be pending.
    expect(h.repos.execution.getTaskExecution(firstB.active.taskId)).toMatchObject({
      task: { status: 'running' }, currentAttempt: { attemptId: firstB.active.attemptId, state: 'preparing', submissionState: 'not_submitted' }
    });
    expect(h.sends.filter(send => send.agentId === 'b')).toHaveLength(0);
    const handoff = await h.tools.handoff(firstA.token, { to: b!.appId, content: '核对登录需求中的权限边界', turn: firstA.turn });
    const sentAB = h.emitted.at(-1)!;
    expect(handoff.messageId).toBe(sentAB.id);
    expect(sentAB).toMatchObject({ sender: a!.appId, parentId: 'om_alice_a', inThread: true });
    expect(sentAB.text).toContain('<at user_id="ou_b">');
    expect(sentAB.text).toContain('核对登录需求中的权限边界');
    expect(h.messages.get(sentAB.id)?.sender).toMatchObject({ type: 'app', id: 'cli_a', idType: 'app_id' });
    expect((await h.source()).rows).toEqual(['Bot B · 已发送，待确认']);
    expect(JSON.stringify(await h.repos.config.list!('lark.delivery.handoff.'))).not.toContain('核对登录需求中的权限边界');
    expect(await h.tools.handoff(firstA.token, { to: 'ou_b', content: '核对登录需求中的权限边界', turn: firstA.turn })).toEqual(handoff);
    expect(h.clients[0]!.replyText).toHaveBeenCalledOnce();
    const bEvent = h.deliveredEvent(sentAB.id, 'ou_b');
    expect(bEvent.content).toBe(JSON.stringify({ text: sentAB.text }));
    await h.coordinators[1]!.handle(bEvent, b!);
    await h.coordinators[1]!.handle(bEvent, b!);
    await vi.waitFor(async () => expect((await h.repos.config.get(`lark.inbox.${b!.appId}.${sentAB.id}`))).toContain('accepted'));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(firstB.session.id)).filter(task => task.status === 'queued')).toHaveLength(1));
    expect((await h.source()).rows).toEqual(['Bot B · 已接单，排队中']);
    await vi.waitFor(() => expect(h.clients[0]!.update.mock.calls.some(([frame]) =>
      frame.state === 'running' && JSON.stringify(buildLarkCard(frame)).includes('Bot B · 已接单，排队中'))).toBe(true), { timeout: 10_000 });
    releaseB();
    await vi.waitFor(() => expect(h.sends.filter(send => send.agentId === 'b')).toHaveLength(1));
    expect(h.sends.filter(send => send.agentId === 'b')).toHaveLength(1);
    h.sends.find(send => send.agentId === 'b')!.release();
    const secondB = await h.ready(b!.appId, sentAB.id);
    await vi.waitFor(() => expect(h.sends.filter(send => send.agentId === 'b')).toHaveLength(2));
    expect(h.sends.filter(send => send.agentId === 'b')[1]!.prompt).toContain('核对登录需求中的权限边界');
    expect(h.messages.get(sentAB.id)).toMatchObject({ rootId: topic.rootId, threadId: topic.threadId });
    await expect(h.tools.replyAgent(secondB.token, { content: '实质检查结果：权限边界符合需求', turn: firstB.turn }))
      .rejects.toMatchObject({ code: 'FINAL_TURN_EXPIRED' });
    const reply = await h.tools.replyAgent(secondB.token, { content: '实质检查结果：权限边界符合需求', turn: secondB.turn });
    const sentBA = h.emitted.at(-1)!;
    expect(reply.messageId).toBe(sentBA.id);
    expect(sentBA).toMatchObject({ sender: b!.appId, parentId: sentAB.id, inThread: true });
    expect(sentBA.text).toContain('<at user_id="ou_a">');
    expect(sentBA.text).toContain('实质检查结果：权限边界符合需求');
    expect(h.messages.get(sentBA.id)).toMatchObject({ rootId: topic.rootId, threadId: topic.threadId });
    expect((await h.source()).rows).toEqual(['Bot B · 已接单，结果待核对']);
    expect(await h.tools.replyAgent(secondB.token, { content: '实质检查结果：权限边界符合需求', turn: secondB.turn })).toEqual(reply);
    expect(h.clients[1]!.replyText).toHaveBeenCalledOnce();
    await h.coordinators[0]!.handle(h.deliveredEvent(sentBA.id, 'ou_a'), a!);
    await h.coordinators[0]!.handle(h.deliveredEvent(sentBA.id, 'ou_a'), a!);
    await vi.waitFor(async () => expect((await h.repos.config.get(`lark.inbox.${a!.appId}.${sentBA.id}`))).toContain('accepted'));
    expect(h.sends.filter(send => send.agentId === 'a')).toHaveLength(1);
    expect((await h.source()).rows).toEqual(['Bot B · 已回报']);
    h.sends.find(send => send.agentId === 'a')!.release();
    const secondA = await h.ready(a!.appId, sentBA.id);
    await vi.waitFor(() => expect(h.sends.filter(send => send.agentId === 'a')).toHaveLength(2));
    const sourceCard = (await h.source()).saved.card_message_id;
    await vi.waitFor(() => {
      const frame = h.clients[0]!.update.mock.calls.map(([input]) => input).find(input => input.messageId === sourceCard && input.state === 'completed');
      expect(frame).toBeDefined();
      const card = buildLarkCard(frame);
      const panel = card.body.elements.find(element => element.element_id === 'agent_handoffs');
      expect(panel).toMatchObject({ tag: 'collapsible_panel', expanded: false });
      expect(JSON.stringify(panel)).toContain('Bot B · 已回报');
      expect(JSON.stringify(panel)).toContain('截至');
    });
    const before = h.emitted.length;
    await expect(h.tools.replyAgent(secondA.token, { content: '收到', turn: secondA.turn }))
      .rejects.toMatchObject({ code: 'AGENT_REPLY_ALREADY_COMPLETED' });
    expect(h.emitted).toHaveLength(before);
    expect(h.clients.every(client => client.sendText.mock.calls.length === 0)).toBe(true);
    expect(h.emitted).toHaveLength(2);
    expect((await h.runtime.getTasks(firstA.session.id))).toHaveLength(2);
    expect((await h.runtime.getTasks(firstB.session.id))).toHaveLength(2);
    expect(h.emitted.every(item => item.inThread && item.key)).toBe(true);
  });
});

it('keeps three handoffs independent across rejection, lost acknowledgement and a late explicit relay', async () => {
  const h = await harness({ multiple: true });
  const [a, b, c] = h.configs;
  await h.coordinators[0]!.handle(human('om_alice_a', 'ou_a', '独立核对'), a!);
  const first = await h.ready(a!.appId, 'om_alice_a');
  const handoff = (to: string) => h.tools.handoff(first.token, { to, content: '同一项检查', turn: first.turn });
  const sent = await handoff('cli_b');
  const denied = await handoff('cli_c');
  h.clients[0]!.replyText.mockRejectedValueOnce(new DOMException('lost', 'TimeoutError'));
  await expect(handoff('cli_d')).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  await expect(handoff('cli_d')).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  expect(h.clients[0]!.replyText).toHaveBeenCalledTimes(3);
  expect(h.clients[0]!.replyText.mock.calls.every(([value]) => (value as any).retry === false)).toBe(true);
  await h.coordinators[2]!.receive(h.deliveredEvent(denied.messageId, 'ou_c'), c!);
  await h.coordinators[1]!.receive(h.deliveredEvent(sent.messageId, 'ou_b'), b!);
  const target = await h.ready(b!.appId, sent.messageId);
  await vi.waitFor(async () => expect((await h.source()).rows.sort()).toEqual([
    'Bot B · 已接单', 'Bot C · 已拒绝', 'Bot D · 发送结果待核对'
  ]));
  await vi.waitFor(() => expect(h.sends.map(item => item.agentId).sort()).toEqual(['a', 'b']), { timeout: 10_000 });
  h.sends.find(item => item.agentId === 'a')!.release();
  await vi.waitFor(async () => expect((await h.source()).saved.final_delivery_state).toBe('delivered'));
  const { saved } = await h.source();
  const relay = await h.tools.send(target.token, { turn: target.turn, final: true, delivery: 'reply-agent', content: '检查完毕' });
  await expect(h.tools.replyAgent(target.token, { turn: target.turn, content: '检查完毕' })).resolves.toMatchObject({ messageId: relay.messageId });
  await expect(h.tools.replyAgent(target.token, { turn: target.turn, content: '再发一次' })).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  expect(h.clients[1]!.replyText).toHaveBeenCalledOnce();
  h.sends.find(item => item.agentId === 'b')!.release();
  await vi.waitFor(async () => expect((await h.source()).rows).toContain('Bot B · 已完成，回报待核对'));
  const reply = h.deliveredEvent(relay.messageId, 'ou_a');
  await h.coordinators[0]!.receive(reply, a!);
  await h.coordinators[0]!.receive(reply, a!);
  const next = await h.ready(a!.appId, reply.messageId);
  expect((await h.source()).rows).toContain('Bot B · 已回报');
  await vi.waitFor(async () => expect(JSON.stringify((await h.source()).saved.last_successful_elements))
    .toContain('Bot B · 已回报'), { timeout: 15_000 });
  const updated = (await h.source()).saved;
  expect(updated.final_message_id).toBe(saved.final_message_id);
  expect(updated.final_elements).toEqual(saved.final_elements);
  const frame = h.clients[0]!.update.mock.calls.map(([value]) => value).filter(value => value.messageId === saved.card_message_id).at(-1);
  expect(frame.elapsedSeconds).toBe(saved.final_card_input.elapsedSeconds);
  const card = JSON.stringify(buildLarkCard(frame));
  for (const line of ['Bot B · 已回报', 'Bot C · 已拒绝', 'Bot D · 发送结果待核对']) expect(card).toContain(line);
  expect(await readAgentHandoffs(h.repos.config, h.runtime as any, JSON.parse(next.row.extra!), next.session.id, reply.messageId)).toEqual([]);
  expect((await h.runtime.getTasks(first.session.id))).toHaveLength(2);
  expect(h.sends.some(item => ['c', 'd'].includes(item.agentId))).toBe(false);
  const reopened = createRepositories(join(h.directory, 'state.db'));
  try {
    expect(await readAgentHandoffs(reopened.config, h.runtime as any, updated, first.session.id, 'om_alice_a')).toEqual((await h.source()).rows);
    const record = (await reopened.config.list!('lark.delivery.handoff.')).map(entry => JSON.parse(entry.value)).find(row => row.targetApp === 'cli_b');
    expect(record).toMatchObject({ scope: { attempt_id: first.active.attemptId }, messageId: sent.messageId,
      target: { taskId: target.active.taskId, attemptId: target.active.attemptId }, reply: { messageId: relay.messageId } });
  } finally { reopened.close(); }
});

it.each(['ordinary', 'explicit'])('shares an early %s reply with the other entry point before the handoff ACK', async first => {
  const h = await harness();
  const [a, b] = h.configs;
  await h.coordinators[0]!.handle(human('om_alice_a', 'ou_a', '交接检查'), a!);
  const origin = await h.ready(a!.appId, 'om_alice_a');
  const provider = h.clients[0]!.replyText.getMockImplementation()!;
  let acknowledge!: () => void;
  const gate = new Promise<void>(resolve => { acknowledge = resolve; });
  h.clients[0]!.replyText.mockImplementationOnce(async input => {
    const receipt = await provider(input);
    await gate;
    return receipt;
  });
  const dispatch = h.tools.handoff(origin.token, { to: b!.appId, content: '检查变更', turn: origin.turn });
  try {
    await vi.waitFor(() => expect(h.emitted).toHaveLength(1));
    const messageId = h.emitted[0]!.id;
    await h.coordinators[1]!.receive(h.deliveredEvent(messageId, 'ou_b'), b!);
    const task = await h.ready(b!.appId, messageId);
    const ordinary = (content: string) => h.tools.replyAgent(task.token, { turn: task.turn, content });
    const explicit = (content: string) => h.tools.send(task.token, { turn: task.turn, final: true, delivery: 'reply-agent', content });
    const [send, replay] = first === 'ordinary' ? [ordinary, explicit] : [explicit, ordinary];
    const sent = await send('已检查');
    await expect(replay('已检查')).resolves.toMatchObject({ messageId: sent.messageId });
    await expect(ordinary('重复回报')).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
    expect((await h.source()).rows).toEqual(['Bot B · 发送结果待核对']);
    await h.coordinators[0]!.receive(h.deliveredEvent(sent.messageId, 'ou_a'), a!);
    acknowledge();
    await expect(dispatch).resolves.toMatchObject({ messageId });
    await vi.waitFor(async () => expect((await h.source()).rows).toEqual(['Bot B · 已回报']));
    await expect(ordinary('再次回报')).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
    expect(h.clients[1]!.replyText).toHaveBeenCalledOnce();
    expect(h.emitted).toHaveLength(2);
  } finally { acknowledge(); await dispatch; }
});
