import { leakedRaw, rawFailure } from '../../platform/group-reason.test-helpers.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { installLarkHook } from '../security/hooks.js';
import { executionTaskId } from '@dutydeck/storage/helpers';
import { LarkGroupParticipation } from '../participation/group-participation.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import { RelayAskBroker, relayAskGroupText, type RelayAskChoice, type RelayAskOutcome, type RelayAskQuestion } from '@dutydeck/relay';
import { permissionOperation, type AgentConfig, type AgentEvent, type PermissionRequestData } from '@dutydeck/shared';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { LarkMessageCoordinator } from '../coordinator/coordinator.js';
import { LarkGroupManager } from '../groups/management.js';
import { saveLarkConfig, larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkInteraction } from './types.js';
import { LarkServiceError, createLarkCardService } from '../api/client.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }], ...patch
});
async function harness(kind: 'normal' | 'ask' | 'permission' = 'normal', options: { participation?: LarkGroupParticipation; participationMode?: 'observe' | 'selective' | 'off'; mentionPolicy?: StoredLarkConfig['mentionPolicy']; managedGroup?: boolean; answerChunks?: string[]; traceEvents?: Array<Pick<AgentEvent, 'type' | 'data'>>; askTimeoutMs?: number; askRequestIds?: boolean; askDiff?: string; afterAsk?: Promise<void>; askChoices?: RelayAskChoice[]; askMultiple?: boolean; askQuestions?: RelayAskQuestion[]; permissionOperation?: PermissionRequestData['operation']; compactGate?: Promise<void> } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-workflows-'));
  // 每用例独立内存库（独立连接即独立库），省掉文件库迁移复制与删目录开销；重启用例只重建 coordinator、复用同一 repos。
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  let broker!: RelayAskBroker;
  let askRequests = 0;
  const outcomes: RelayAskOutcome[] = [];
  let release: (() => void) | undefined;
  const send = vi.fn(); const resolvePermission = vi.fn(); const resolveReasons: string[] = []; const compact = vi.fn();
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit, _exit, sessionId) => {
      let currentRelease: (() => void) | undefined;
      let currentCancelled = false;
      let busy = false; let stopped = false;
      const cancelCurrent = () => {
        if (kind === 'permission') emit({ type: 'permission_request', data: { id: 'native_permission', title: '修改文件', status: 'rejected', options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
        currentCancelled = true;
        emit({ type: 'completed', data: { stopReason: 'cancelled' } });
        currentRelease?.();
        currentRelease = undefined;
      };
      const driver: AgentDriver = {
        start: async () => {}, resume: async () => {}, stop: async () => { stopped = true; cancelCurrent(); }, interrupt: async () => cancelCurrent(),
        ...(options.compactGate ? { compact: async () => {
          compact(); emit({ type: 'status', data: { state: 'compaction', phase: 'start', proactive: true } });
          await options.compactGate; emit({ type: 'status', data: { state: 'compaction', phase: 'completed', proactive: true } });
          return 'completed' as const;
        } } : {}),
        isIdle: () => !busy, hasBackgroundWork: () => false, isStopped: async () => stopped,
        send: async prompt => {
          busy = true;
          try {
            try { send(prompt); } catch (error) { emit({ type: 'error', data: { message: String(error) } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } }); return; }
            currentCancelled = false;
            if (kind === 'ask') {
              const result = await broker.register({ sessionId: sessionId!, ...(options.askRequestIds ? { requestId: `req_${++askRequests}` } : {}), question: options.askQuestions ? relayAskGroupText(options.askQuestions) : '选择哪一种实现？', ...(options.askQuestions ? { questions: options.askQuestions } : {}), ...(options.askDiff ? { diff: options.askDiff } : {}), timeoutMs: options.askTimeoutMs, ...(options.askChoices ? { choices: options.askChoices, ...(options.askMultiple ? { multiple: true } : {}) } : {}) });
              outcomes.push(result);
              if (result.status === 'answered') {
                emit({ type: 'text', data: { text: `已收到：${result.answer}` } });
              }
              // 提问结束后 Agent 还在这一轮里接着做：只挡第一轮，后面的轮次不再等。
              if (options.afterAsk && askRequests <= 1) await options.afterAsk;
              emit({ type: 'completed', data: { stopReason: 'end_turn' } });
            } else if (kind === 'permission') {
              emit({ type: 'permission_request', data: { id: 'native_permission', title: '修改文件', status: 'pending', operation: options.permissionOperation ?? permissionOperation('acp_tool_call', 'edit', {}, [], [{ path: 'config.json' }]), options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
              await new Promise<void>(done => { currentRelease = done; });
              if (currentCancelled) return;
              currentRelease = undefined;
              emit({ type: 'text', data: { text: '审批处理完成' } });
              emit({ type: 'completed', data: { stopReason: 'end_turn' } });
            } else if (options.answerChunks) {
              emit({ type: 'text', data: { text: '正在检查执行结果' } });
              emit({ type: 'tool_call', data: { id: 'tool_check', name: 'Bash', input: { command: 'pnpm test' }, status: 'running' } });
              emit({ type: 'tool_result', data: { id: 'tool_check', output: '125 passed', status: 'completed' } });
              for (const item of options.traceEvents ?? []) emit(item);
              for (const text of options.answerChunks) emit({ type: 'text', data: { text } });
              emit({ type: 'completed', data: { stopReason: 'end_turn' } });
            } else {
              emit({ type: 'text', data: { text: '工作已完成' } });
              emit({ type: 'completed', data: { stopReason: 'end_turn' } });
            }
          } finally { busy = false; }
        },
        resolvePermission: async (id, approved, reason) => { resolvePermission(id, approved); if (reason !== undefined) resolveReasons.push(reason); emit({ type: 'permission_request', data: { id, title: '修改文件', status: approved ? 'approved' : 'rejected', options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } }); currentRelease?.(); currentRelease = undefined; return true; }
      };
      return driver;
    }
  });
  broker = new RelayAskBroker({ publish: async (sessionId, input) => { await runtime.publishSessionEvent(sessionId, 'text', { text: input.text, relay: input.kind, askId: input.askId }); } }, createRelayAskStore(repos.config));
  await broker.initialize();
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const config: StoredLarkConfig = { appId: 'cli_workflows', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    mentionPolicy: options.mentionPolicy, fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1000, hideTraceOnComplete: false,
    // 集成夹具按完整过程卡语义断言工具记录；精简模式由 lark/cards/renderer.compact.test.ts 单独覆盖。
    compactTrace: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off' };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  let groupManager: LarkGroupManager | undefined;
  if (options.managedGroup) {
    groupManager = new LarkGroupManager(repos, { client: () => ({
      getBotInfo: async () => ({ appName: config.appId, openId: 'ou_bot' }),
      checkApplicationIdentity: async () => ({ verified: true, reportedAppId: config.appId, tenantKey: 'synthetic-tenant' }),
      listChats: async () => ({ items: [{ chatId: 'oc_group', name: '工作流群', chatMode: 'topic' }], hasMore: false }),
      listChatMembers: async () => ({ items: [
        { memberId: 'ou_alice', openId: 'ou_alice', name: 'Alice', memberType: 'user' },
        { memberId: 'ou_bob', openId: 'ou_bob', name: 'Bob', memberType: 'user' }
      ], hasMore: false, securityLimited: false }),
      getUserEmails: async () => []
    }) as any });
    await groupManager.sync(config.appId);
    await groupManager.save(config.appId, 'oc_group', { expectedRevision: 0, patch: {} });
  }
  let nextCard = 0;
  const cards = new Map<string, any>();
  const files = new Map<string, Uint8Array>();
  const createCard = async ({ beforeSend, ...input }: any) => { await beforeSend?.(); const id = `om_card_${++nextCard}`; cards.set(id, structuredClone(input)); return { messageId: id, ...(options.askDiff ? { chatId: 'oc_group' } : {}) }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard),
    uploadFile: vi.fn(async (input: any) => { await input.beforeSend?.(); const key = `file_${files.size + 1}`; files.set(key, input.data); return key; }),
    replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async ({ beforeSend, ...input }: any) => { await beforeSend?.(); cards.set(input.messageId, structuredClone(input)); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string) => {
      const record = await repos.config.get(`lark.inbox.${config.appId}.${messageId}`);
      expect(record, 'receipt must follow durable inbox acceptance').toBeTruthy();
      return { reactionId: `reaction_${messageId}` };
    }),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async (_openId: string): Promise<string[]> => []),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', threadId: 'omt_topic', messageType: 'text', rawContent: JSON.stringify({ text: '已核实的引用材料' }), sender: { type: 'user' }, mentions: [] })),
    getMessageItems: vi.fn(async () => []),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array([65, 66, 67]), contentType: 'text/plain' })),
    downloadMessageResourceToFile: vi.fn(async (_messageId: string, _key: string, destination: string, signal?: AbortSignal) => {
      signal?.throwIfAborted(); await writeFile(destination, new Uint8Array([65, 66, 67])); signal?.throwIfAborted(); return { contentType: 'text/plain' };
    }),
    readDocument: vi.fn(async (url: string) => ({ url, title: '需求', text: '文档中的明确验收条件' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let participation = options.participation;
  if (options.participationMode) {
    await repos.collaboration.updateSettings({ appId: config.appId, chatId: 'oc_group' }, { expectedRevision: 0, participation: options.participationMode }, 'manager');
    participation = new LarkGroupParticipation({ repository: repos.collaboration, decider: { decide: async () => ({ action: 'silent', reason: '普通材料', evidenceIds: [], updates: [] }), respond: vi.fn() },
      authorize: async () => true, readConfig: async () => config, serviceFor: () => service as any, debounceMs: 10000 });
  }
  const createCoordinator = () => new LarkMessageCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, groupManager, { store: repos.config, broker, participation, deferredCloseMs: 10, resourceRoot: join(cwd, 'attachments') });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  await coordinator.startReconciliation(config);
  cleanups.push(async () => { coordinator.stop(); participation?.closeApp?.(config.appId); broker.close(); release?.(); await broker.flush(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  const interactions = async () => (await repos.config.list!(`lark.interaction.${config.appId}.`)).map(row => JSON.parse(row.value) as LarkInteraction);
  const completed = async () => {
    await vi.waitFor(async () => {
      const sessions = await runtime.listSessions();
      const tasks = (await Promise.all(sessions.map(s => runtime.getTasks(s.id)))).flat();
      expect(tasks.some(t => t.status === 'completed')).toBe(true);
    });
    await vi.waitFor(async () => expect((await repos.channelMappings.list(`lark-card:${config.appId}`)).some(mapping => {
      const saved = JSON.parse(mapping.extra ?? '{}');
      return mapping.externalId === 'om_task' && saved.state === 'completed' && saved.final_delivery_state === 'delivered';
    })).toBe(true));
  };
  return { repos, runtime, broker, config, coordinator, createCoordinator, participation, groupManager, service, cards, files, log, send, compact, resolvePermission, resolveReasons, interactions, completed, outcomes };
}

async function seedLegacyResult(h: Awaited<ReturnType<typeof harness>>) {
  const [mapping] = await h.repos.channelMappings.list(`lark-card:${h.config.appId}`);
  const saved = JSON.parse(mapping!.extra!);
  const id = createHash('sha256').update([h.config.appId, mapping!.sessionId, saved.runtime_task_id, saved.turn, 'result', saved.runtime_task_id, ''].join('\0')).digest('hex').slice(0, 24);
  const record: LarkInteraction = {
    appId: h.config.appId, sessionId: mapping!.sessionId, taskId: saved.runtime_task_id, turn: saved.turn,
    event: event(mapping!.externalId, saved.prompt, { chatId: saved.chat_id, chatType: saved.chat_type, threadId: saved.thread_id, senderOpenId: saved.sender_open_id, mentions: [] }),
    id, boot: 'legacy_boot', kind: 'result', nativeId: saved.runtime_task_id, question: '结果验收', state: 'pending', cardId: saved.final_message_id, relatedCardIds: saved.final_attachment_message_id ? [saved.final_attachment_message_id] : undefined,
    updatedAt: new Date().toISOString()
  };
  await h.repos.config.set(`lark.interaction.${h.config.appId}.${id}`, JSON.stringify(record));
  return record;
}

describe('Feishu workflows through coordinator, Runtime and persistent storage', () => {
  it.each(['missing history', 'unreadable history'] as const)('still dispatches and records an unknown version with %s', async failure => {
    const h = await harness();
    h.config.preInjectPrompt = '没有版本记录的提示词';
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    const get = h.repos.config.get.bind(h.repos.config);
    if (failure === 'unreadable history') h.repos.config.get = async key => {
      if (key.startsWith('bot_prompt_version/' + h.config.appId + '/')) throw new Error('history unavailable');
      return get(key);
    };
    try {
      await h.coordinator.handle(event('om_task', '继续执行'), h.config);
      await h.completed();
      const [session] = await h.runtime.listSessions();
      const [task] = await h.runtime.getTasks(session!.id);
      const usage = JSON.parse((await get('bot_prompt_version/usage/' + task!.id))!);
      expect(usage).toMatchObject({ schemaVersion: 1, appId: h.config.appId, taskId: task!.id });
      expect(usage).not.toHaveProperty('botPromptVersion');
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.send.mock.calls[0]?.[0]).toContain('没有版本记录的提示词');
      expect(h.log.warn.mock.calls.some(call => String(call[1]).includes('未记录版本'))).toBe(true);
      expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
    } finally { h.repos.config.get = get; }
  });
  it.each(['read', 'write'] as const)('still dispatches when the pending snapshot %s fails', async failure => {
    const h = await harness();
    const saved = await saveLarkConfig(h.repos.config, undefined, { originalAppId: h.config.appId, preInjectPrompt: '已记录的提示词' });
    Object.assign(h.config, saved[0]);
    const get = h.repos.config.get.bind(h.repos.config);
    const cas = h.repos.config.compareAndSet!.bind(h.repos.config);
    h.repos.config.get = async key => {
      if (failure === 'read' && key.startsWith('bot_prompt_version/pending/')) throw new Error('pending read unavailable');
      return get(key);
    };
    h.repos.config.compareAndSet = async (key, expected, value) => {
      if (failure === 'write' && key.startsWith('bot_prompt_version/pending/')) throw new Error('pending write unavailable');
      return cas(key, expected, value);
    };
    try {
      await h.coordinator.handle(event('om_task', '继续执行'), h.config);
      await h.completed();
      const [session] = await h.runtime.listSessions();
      const [task] = await h.runtime.getTasks(session!.id);
      expect(JSON.parse((await get('bot_prompt_version/usage/' + task!.id))!)).toMatchObject({ botPromptVersion: 1 });
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.log.warn.mock.calls.some(call => String(call[1]).includes('冻结提示词版本失败'))).toBe(true);
    } finally { h.repos.config.get = get; h.repos.config.compareAndSet = cas; }
  });
  it('only warns when pending cleanup fails after usage has been recorded', async () => {
    const h = await harness();
    const remove = h.repos.config.remove;
    h.repos.config.remove = async () => { throw new Error('pending cleanup unavailable'); };
    try {
      await h.coordinator.handle(event('om_task', '继续执行'), h.config);
      await h.completed();
      expect(h.send).toHaveBeenCalledOnce();
      expect(await h.repos.config.list!('bot_prompt_version/usage/')).toHaveLength(1);
      expect(await h.repos.config.list!('bot_prompt_version/pending/')).toHaveLength(1);
      expect(h.log.warn.mock.calls.some(call => String(call[1]).includes('清理提示词准备快照失败'))).toBe(true);
    } finally { h.repos.config.remove = remove; }
  });
  it('preserves the original usage during recovery after its pending snapshot was deleted', async () => {
    const h = await harness();
    const saved = await saveLarkConfig(h.repos.config, undefined, { originalAppId: h.config.appId, preInjectPrompt: '原版本' });
    Object.assign(h.config, saved[0]);
    const cas = h.repos.config.compareAndSet!.bind(h.repos.config);
    h.repos.config.compareAndSet = async (key, expected, value) => {
      if (key.startsWith('lark.inbox.') && JSON.parse(value).state === 'accepted') throw new Error('crash after usage cleanup');
      return cas(key, expected, value);
    };
    await h.coordinator.handle(event('om_task', '只执行一次'), h.config);
    await h.completed();
    const original = await h.repos.config.list!('bot_prompt_version/usage/');
    expect(original).toHaveLength(1);
    expect(JSON.parse(original[0]!.value)).toMatchObject({ botPromptVersion: 1 });
    expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
    h.coordinator.stop(); h.repos.config.compareAndSet = cas;
    // 新建相同文本的版本，只改变版本号；已接受任务的输入摘要保持原样。
    const updated = await saveLarkConfig(h.repos.config, undefined, { originalAppId: h.config.appId, preInjectPrompt: '原版本' }, { source: 'rollback', rollbackFrom: 1 });
    Object.assign(h.config, updated[0]);
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await vi.waitFor(async () => expect(JSON.parse((await h.repos.config.get('lark.inbox.cli_workflows.om_task'))!).state).toBe('accepted'));
      expect(h.send).toHaveBeenCalledOnce();
      expect(await h.repos.config.list!('bot_prompt_version/usage/')).toEqual(original);
      expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
    } finally { restored.stop(); }
  });

  it('does not dispatch a prepared request superseded by /new while the prompt snapshot is being persisted', async () => {
    const h = await harness();
    const get = h.repos.config.get.bind(h.repos.config);
    let release!: () => void, reached = false;
    const gate = new Promise<void>(done => { release = done; });
    h.repos.config.get = async key => {
      if (key.startsWith('bot_prompt_version/pending/')) { reached = true; await gate; }
      return get(key);
    };
    try {
      await h.coordinator.handle(event('om_task', '旧轮请求'), h.config);
      await vi.waitFor(() => expect(reached).toBe(true));
      await h.coordinator.handle(event('om_new', '/new'), h.config);
      release();
      await vi.waitFor(async () => expect((await h.repos.channelMappings.list('lark-card:' + h.config.appId)).some(mapping =>
        mapping.externalId === 'om_task' && JSON.parse(mapping.extra ?? '{}').state === 'interrupted')).toBe(true));
      expect(h.send).not.toHaveBeenCalled();
      expect((await Promise.all((await h.runtime.listSessions()).map(session => h.runtime.getTasks(session.id)))).flat()).toHaveLength(0);
    } finally { release(); h.repos.config.get = get; }
  });

  it('records the actual bot prompt version and group instruction revision outside the dispatched task', async () => {
    const h = await harness('normal', { participationMode: 'off' });
    const scope = { appId: h.config.appId, chatId: 'oc_group' };
    await h.repos.collaboration.updateSettings(scope, { expectedRevision: 1, instructions: '群指令示例' }, 'manager');
    const configs = await saveLarkConfig(h.repos.config, undefined, { originalAppId: h.config.appId, preInjectPrompt: '机器人提示词示例' }, { source: 'web' });
    Object.assign(h.config, configs.find(bot => bot.appId === h.config.appId));
    await h.coordinator.handle(event('om_task', '执行示例'), h.config);
    await h.completed();
    const [session] = await h.runtime.listSessions();
    const [task] = await h.runtime.getTasks(session!.id);
    const raw = await h.repos.config.get('bot_prompt_version/usage/' + task!.id);
    expect(JSON.parse(raw!)).toEqual({ schemaVersion: 1, taskId: task!.id, appId: h.config.appId, botPromptVersion: 1, groupInstructionsRevision: 2 });
    expect(h.send.mock.calls[0]?.[0]).toContain('机器人提示词示例');
    expect(h.send.mock.calls[0]?.[0]).toContain('群指令示例');
    expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
    expect(task).not.toHaveProperty('botPromptVersion');
    expect(task).not.toHaveProperty('groupInstructionsRevision');
  });

  it('updates the running card while compact is still held and clears the label before the real result', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    const h = await harness('normal', { compactGate: gate });
    try {
      await h.coordinator.handle(event('om_task', 'first request'), h.config);
      await h.completed();
      vi.setSystemTime(new Date('2026-10-02T01:00:00Z'));
      await h.coordinator.handle(event('om_after_idle', 'second request'), { ...h.config, compactTrace: true });
      await vi.waitFor(() => expect(h.compact).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(h.service.update.mock.calls.some(([input]) => input.state === 'running' && input.statusLabel === '正在压缩历史上下文')).toBe(true));
      expect(h.send).toHaveBeenCalledTimes(1);
      release();
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect([...h.cards.values()].some(card => card.taskName === 'second request' && card.state === 'completed' && card.statusLabel !== '正在压缩历史上下文')).toBe(true));
      expect(await h.runtime.listSessions()).toHaveLength(1);
    } finally { release(); vi.useRealTimers(); }
  });
  it('delivers a complete oversized file and summary without imposing feedback, then continues in the same session', async () => {
    const answer = `开头\n${'完整结果🙂'.repeat(5000)}\n末尾`;
    const h = await harness('normal', { answerChunks: [answer] });
    await h.coordinator.handle(event('om_task', '生成长结果'), h.config);
    await h.completed();
    expect(h.service.reply).toHaveBeenCalledTimes(2);
    expect(h.service.replyFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'om_task', replyInThread: true }));
    expect(h.cards.size).toBe(3);
    const fileText = Buffer.from([...h.files.values()][0]!).toString('utf8');
    expect(fileText).toBe(answer);
    expect(fileText).not.toContain('验收通过');
    const process = structuredClone(h.cards.get('om_card_1'));
    const file = structuredClone(h.cards.get('om_card_2'));
    const summary = structuredClone(h.cards.get('om_card_3'));
    // 过程与结果卡保留同一任务标题，结论仍在正文节选与通知预览中。
    expect(summary.taskName).toBe('生成长结果');
    expect(summary.taskName).toBe(process.taskName);
    expect(JSON.stringify(summary)).toContain('开头');
    expect(JSON.stringify(summary)).toContain('正文开头节选');
    expect(JSON.stringify(summary)).not.toContain('workflow_accept');
    expect(JSON.stringify(file)).not.toContain('workflow_accept');
    expect(await h.interactions()).toEqual([]);
    await h.coordinator.handle(event('om_revision', '补充一个例子', { parentId: 'om_card_2' }), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(await h.runtime.listSessions()).toHaveLength(1);
    expect(h.cards.get('om_card_1')).toEqual(process);
    expect(h.cards.get('om_card_2')).toEqual(file);
    expect(h.cards.get('om_card_3')).toEqual(summary);
  });

  it('retains named long-result summary and file across coordinator restart without another mention or message', async () => {
    const h = await harness('normal', { answerChunks: ['需要用户继续扫码。\n' + '正文'.repeat(15000)] });
    h.config.groupCardMention = true;
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await h.coordinator.handle(event('om_task', '创建应用'), h.config);
    await h.completed();
    const [mapping] = await h.repos.channelMappings.list(`lark-card:${h.config.appId}`);
    const saved = JSON.parse(mapping!.extra!);
    expect(saved).toMatchObject({ final_message_id: 'om_card_3', final_attachment_message_id: 'om_card_2', progress_frozen: true });
    expect(h.cards.get(saved.final_message_id).elements.filter((item: any) => item.element_id === 'group_mention')).toHaveLength(1);
    const before = structuredClone([...h.cards]);
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect([...h.cards]).toEqual(before);
      expect(h.service.replyFile).toHaveBeenCalledOnce();
      expect(h.service.reply).toHaveBeenCalledTimes(2);
    } finally { restored.stop(); }
  });

  it.each(['om_card_2', 'om_card_3'])('authorizes either quoted result attachment or summary against one existing acceptance record: %s', async quotedId => {
    const h = await harness('normal', { answerChunks: ['全文'.repeat(16000)] });
    await h.coordinator.handle(event('om_task', '长结果验收'), h.config);
    await h.completed();
    const record = await seedLegacyResult(h);
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await restored.reconcile(h.config);
      await restored.handle(event('om_unauthorized_accept', '验收通过', { senderOpenId: 'ou_bob', parentId: quotedId }), h.config);
      expect((await h.interactions()).find(item => item.id === record.id)?.state).toBe('pending');
      await restored.handle(event('om_authorized_accept', '验收通过', { parentId: quotedId }), h.config);
      expect((await h.interactions()).find(item => item.id === record.id)?.state).toBe('accepted');
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.cards.get('om_card_3').elements.find((item: any) => item.element_id === 'workflow_result_status')?.content).toBe('验收：已通过');
      expect(h.service.addReaction).toHaveBeenCalledWith('om_card_2', 'CheckMark');
    } finally { restored.stop(); }
  });

  it('exports only this task’s untruncated public events after restart, with permissions, redaction and deduplication', async () => {
    const privateThought = 'PRIVATE_REASONING_MARKER';
    const screen = 'OPAQUE_TERMINAL_REASONING';
    const longOutput = `START\n${'public detail\n'.repeat(1500)}END`;
    const chunks = ['最终结果'];
    const h = await harness('normal', { answerChunks: chunks, traceEvents: [
      { type: 'thinking', data: { text: privateThought } },
      { type: 'raw_terminal', data: { text: screen } },
      { type: 'tool_result', data: { id: 'detailed', name: 'Bash', status: 'completed',
        input: { token: 'INPUT_CREDENTIAL', command: 'curl --password CLI_CREDENTIAL' },
        output: { detail: longOutput, access_token: 'OUTPUT_CREDENTIAL', text: 'Authorization: Bearer HEADER_CREDENTIAL' } } }
    ] });
    await h.coordinator.handle(event('om_task', 'USER_ORIGINAL_SECRET_REQUEST'), h.config);
    await h.completed();
    const summary = h.cards.get('om_card_2');
    // 新卡片不再渲染导出按钮；这里用已发出的老卡片按钮携带的回调值，确认它们仍可用。
    const value = { dutydeck_export_trace: 'download', task_id: summary.taskId, turn: String(summary.turn) };
    chunks.splice(0, 1, 'LATER_TASK_PRIVATE_OUTPUT');
    await h.coordinator.handle(event('om_later_task', '另一个目标'), h.config);
    await vi.waitFor(async () => expect((await h.repos.channelMappings.list('lark-card:cli_workflows')).some(item => item.externalId === 'om_later_task' && JSON.parse(item.extra ?? '{}').final_delivery_state === 'delivered')).toBe(true));
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await restored.startReconciliation(h.config);
      const callback = { messageId: 'om_card_2', chatId: 'oc_group' };
      expect(await restored.handleAction(value, 'ou_mallory', callback)).toMatchObject({ type: 'warning' });
      expect(await restored.handleAction(value, 'ou_alice', { ...callback, chatId: 'oc_other' })).toMatchObject({ type: 'warning' });
      expect(await restored.handleAction(value, 'ou_alice', { ...callback, messageId: 'om_forged' })).toMatchObject({ type: 'warning' });
      expect(await restored.handleAction({ ...value, turn: '999' }, 'ou_alice', callback)).toMatchObject({ type: 'warning' });
      expect(h.service.uploadFile).not.toHaveBeenCalled();
      expect(await restored.handleAction(value, 'ou_alice', callback)).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(h.service.replyFile).toHaveBeenCalledOnce());
      const text = Buffer.from([...h.files.values()][0]!).toString('utf8');
      expect(text).toContain(longOutput.replaceAll('\n', '\\n'));
      expect(text).toContain('最终结果');
      for (const secret of [privateThought, screen, 'INPUT_CREDENTIAL', 'CLI_CREDENTIAL', 'OUTPUT_CREDENTIAL', 'HEADER_CREDENTIAL', 'USER_ORIGINAL_SECRET_REQUEST', 'LATER_TASK_PRIVATE_OUTPUT']) expect(text).not.toContain(secret);
      expect(text).toContain('[REDACTED]');
      expect(text).toContain('不含内部分析');
      expect(h.service.replyFile).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_task', replyInThread: true }));
      expect(await restored.handleAction(value, 'ou_alice', callback)).toMatchObject({ type: 'success' });
      await vi.waitFor(async () => expect((await h.repos.config.list!('lark.delivery.trace_')).length).toBe(2));
      expect(h.service.uploadFile).toHaveBeenCalledOnce();
      expect(h.service.replyFile).toHaveBeenCalledOnce();
      h.config.allowedUsers = [{ openId: 'ou_someone_else', name: 'Other' }];
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
      expect(await restored.handleAction(value, 'ou_alice', callback)).toMatchObject({ type: 'warning' });
    } finally { restored.stop(); }
  });

  it('returns warning on export callback for queued or cancelled tasks without exporting files or altering tasks', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_running_task', '前置长任务'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    const permission = (await h.interactions()).find(item => item.kind === 'permission' && item.state === 'pending')!;

    await h.coordinator.handle(event('om_queued_task', '排队中的任务'), h.config);
    // The card mapping is written before its task id is filled in, so wait for the whole chain, not just the row.
    const { mapping, saved } = await vi.waitFor(async () => {
      const mapping = (await h.repos.channelMappings.list(`lark-card:${h.config.appId}`)).find(item => item.externalId === 'om_queued_task');
      expect(mapping).toBeDefined();
      const saved = JSON.parse(mapping!.extra!);
      expect((await h.runtime.getTasks(mapping!.sessionId)).find(item => item.id === saved.runtime_task_id)?.status).toBe('queued');
      return { mapping, saved };
    });

    const exportValue = { dutydeck_export_trace: 'download', task_id: 'om_queued_task', turn: String(saved.turn ?? 0) };
    const queuedCallback = { messageId: saved.card_message_id, chatId: 'oc_group' };

    const queuedOutcome = await h.coordinator.handleAction(exportValue, 'ou_alice', queuedCallback);
    expect(queuedOutcome).toEqual({ type: 'warning', content: '任务尚未执行，暂无执行记录可导出。' });
    expect(h.service.uploadFile).not.toHaveBeenCalled();
    expect(h.service.replyFile).not.toHaveBeenCalled();
    expect(h.service.sendFile).not.toHaveBeenCalled();
    const taskAfterQueuedAttempt = (await h.runtime.getTasks(mapping!.sessionId)).find(item => item.id === saved.runtime_task_id);
    expect(taskAfterQueuedAttempt?.status).toBe('queued');

    await h.runtime.cancelQueued(mapping!.sessionId, saved.runtime_task_id, 'ou_alice');
    await vi.waitFor(async () => {
      const current = (await h.runtime.getTasks(mapping!.sessionId)).find(item => item.id === saved.runtime_task_id);
      expect(current?.status).toBe('cancelled');
    });

    const cancelledOutcome = await h.coordinator.handleAction(exportValue, 'ou_alice', queuedCallback);
    expect(cancelledOutcome).toEqual({ type: 'warning', content: '任务尚未执行，暂无执行记录可导出。' });
    expect(h.service.uploadFile).not.toHaveBeenCalled();
    expect(h.service.replyFile).not.toHaveBeenCalled();
    expect(h.service.sendFile).not.toHaveBeenCalled();
    const taskAfterCancelledAttempt = (await h.runtime.getTasks(mapping!.sessionId)).find(item => item.id === saved.runtime_task_id);
    expect(taskAfterCancelledAttempt?.status).toBe('cancelled');

    await h.runtime.resolvePermission!(permission.sessionId, permission.nativeId, true);
    await vi.waitFor(async () => {
      const current = (await h.runtime.getTasks(mapping!.sessionId)).find(item => item.id === permission.taskId);
      expect(current?.status).toBe('completed');
    });
  });

  it('delivers exactly a retained process card and a complete streamed result, then leaves both unchanged on recovery', async () => {
    // traceLimit=10 时实时缓冲 200 条、恢复读取 500 条；600 段正文同时超过两者，与默认 50（1000/1500 条）下用 1700 段覆盖的路径相同。
    const answerChunks = Array.from({ length: 600 }, (_, index) => `line${index}\n`);
    const answer = answerChunks.join('').trim();
    const h = await harness('normal', { answerChunks });
    h.config.traceLimit = 10;
    await h.coordinator.handle(event('om_task', '生成完整结果'), { ...h.config, hideTraceOnComplete: true });
    await h.completed();
    expect(h.service.reply).toHaveBeenCalledTimes(2);
    expect(h.service.send).not.toHaveBeenCalled();
    for (const [sent] of h.service.reply.mock.calls) expect(sent).toMatchObject({ messageId: 'om_task', replyInThread: true });
    const process = h.cards.get('om_card_1');
    const result = h.cards.get('om_card_2');
    expect(process.state).toBe('completed');
    expect(JSON.stringify(process)).toContain('125 passed');
    expect(process.elements.some((element: any) => element.tag === 'collapsible_panel')).toBe(true);
    expect(process.elements.some((element: any) => element.element_id === 'final_output')).toBe(false);
    expect(result.elements.find((element: any) => element.element_id === 'final_output')?.content).toBe(answer);
    expect(JSON.stringify(result)).not.toContain('125 passed');
    const [mapping] = await h.repos.channelMappings.list(`lark-card:${h.config.appId}`);
    expect(JSON.parse(mapping!.extra!)).toMatchObject({ card_message_id: 'om_card_1', final_message_id: 'om_card_2', progress_frozen: true });
    expect(await h.interactions()).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('workflow_accept');
    const before = structuredClone([...h.cards]);
    const updates = h.service.update.mock.calls.length;
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(h.service.reply).toHaveBeenCalledTimes(2);
      expect(h.service.update).toHaveBeenCalledTimes(updates);
      expect([...h.cards]).toEqual(before);
    } finally { restored.stop(); }
  });

  it('preserves the user goal, injects sourced quote/document material once, and navigates to the original topic', async () => {
    const h = await harness();
    h.service.getMessageItems.mockResolvedValueOnce([{ messageId: 'om_reference', chatId: 'oc_group', threadId: 'omt_topic', messageType: 'text', createTime: '1000',
      rawContent: JSON.stringify({ text: '已核实的引用材料' }), sender: { type: 'user' }, mentions: [] }]);
    await h.coordinator.handle(event('om_task', '完成目标 https://team.feishu.cn/docx/doc1', { parentId: 'om_reference' }), h.config);
    await h.completed();
    expect(h.send.mock.calls[0]?.[0]).toContain('完成目标 https://team.feishu.cn/docx/doc1');
    expect(h.send.mock.calls[0]?.[0]).toContain('已核实的引用材料');
    expect(h.send.mock.calls[0]?.[0]).toContain('文档中的明确验收条件');
    const [session] = await h.runtime.listSessions();
    expect((await h.runtime.getTasks(session!.id))[0]?.prompt).toBe('完成目标 https://team.feishu.cn/docx/doc1');
    await h.coordinator.handle(event('om_followup', '继续', { parentId: 'om_reference' }), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(h.send.mock.calls[1]?.[0]).not.toContain('已核实的引用材料');
    await h.coordinator.handle(event('om_tasks', '/tasks'), h.config);
    expect(h.send).toHaveBeenCalledTimes(2);
    const navigation = [...h.cards.values()].find(card => card.taskId === 'om_tasks');
    expect(JSON.stringify(navigation)).toContain('client/thread/open');
    expect(JSON.stringify(navigation)).toContain('omt_topic');
  });

  it('recovers a failed result send without rerunning the task or repainting its frozen process', async () => {
    const h = await harness();
    const reply = h.service.reply.getMockImplementation()!;
    const send = h.service.send.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => {
      if (input.state === 'completed') throw new Error('result unavailable');
      return reply(input);
    });
    h.service.send.mockRejectedValue(new Error('result unavailable'));
    await h.coordinator.handle(event('om_task', '交付结果'), h.config);
    await vi.waitFor(() => expect(h.log.error).toHaveBeenCalledWith(expect.anything(), '交付飞书执行结果失败，等待对账补偿'));
    const [mapping] = await h.repos.channelMappings.list(`lark-card:${h.config.appId}`);
    expect(JSON.parse(mapping!.extra!)).toMatchObject({ state: 'completed', progress_frozen: true });
    expect(JSON.parse(mapping!.extra!).final_message_id).toBeUndefined();
    expect(h.cards.size).toBe(1);
    const process = structuredClone(h.cards.get('om_card_1'));
    const updates = h.service.update.mock.calls.length;
    const failedResultKey = h.service.reply.mock.calls[1]?.[0].idempotencyKey;
    h.coordinator.stop();
    h.service.reply.mockImplementation(reply);
    h.service.send.mockImplementation(send);
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.cards.size).toBe(2);
      expect(h.cards.get('om_card_1')).toEqual(process);
      expect(h.service.update).toHaveBeenCalledTimes(updates);
      expect(h.service.reply.mock.calls[2]?.[0].idempotencyKey).toBe(failedResultKey);
      expect(h.cards.get('om_card_2').elements.find((element: any) => element.element_id === 'final_output')?.content).toBe('工作已完成');
      expect(await h.interactions()).toEqual([]);
    } finally { restored.stop(); }
  });

  it('paginates the same task card after restart and checks callback identity and live access', async () => {
    const h = await harness();
    for (let index = 0; index < 11; index++) {
      await h.coordinator.handle(event(index === 0 ? 'om_task' : `om_task_${index}`, `目标 ${index}`, { threadId: `omt_${index}`, rootId: `om_root_${index}` }), h.config);
      await vi.waitFor(async () => expect((await h.repos.channelMappings.list(`lark-card:${h.config.appId}`))
        .filter(mapping => JSON.parse(mapping.extra ?? '{}').final_delivery_state === 'delivered')).toHaveLength(index + 1));
    }
    // 同目录任务逐个完成后验证全部 11 条结果；分页与重启仍使用同一批真实记录。
    await vi.waitFor(async () => expect((await h.repos.channelMappings.list(`lark-card:${h.config.appId}`))
      .filter(mapping => JSON.parse(mapping.extra ?? '{}').final_delivery_state === 'delivered')).toHaveLength(11), { timeout: 5_000 });
    await h.coordinator.handle(event('om_dashboard', '/tasks', { chatType: 'p2p', chatId: 'oc_dm' }), h.config);
    const [cardId, first] = [...h.cards].find(([, card]) => card.taskId === 'om_dashboard')!;
    const next = first.elements.find((element: any) => element.element_id === 'task_dashboard_navigation').columns.at(-1).elements[0].behaviors[0].value;
    expect(next).toEqual({ dutydeck_task_dashboard: 'page', page: 2 });
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      const context = { messageId: cardId, chatId: 'oc_dm' };
      const updates = h.service.update.mock.calls.length;
      expect(await restored.handleAction(next, 'ou_bob', context)).toMatchObject({ type: 'warning' });
      expect(await restored.handleAction(next, 'ou_alice', { ...context, chatId: 'oc_other' })).toMatchObject({ type: 'warning' });
      expect(await restored.handleAction(next, 'ou_alice', { ...context, messageId: 'om_forged' })).toMatchObject({ type: 'warning' });
      expect(await restored.handleAction({ ...next, page: 1.5 }, 'ou_alice', context)).toMatchObject({ type: 'error' });
      expect(h.service.update).toHaveBeenCalledTimes(updates);
      expect(await restored.handleAction(next, 'ou_alice', context)).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(JSON.stringify(h.cards.get(cardId))).toContain('第 2/2 页'));
      const second = h.cards.get(cardId);
      expect(JSON.stringify(second)).toContain('第 2/2 页');
      expect(second.elements.filter((element: any) => element.element_id?.startsWith('task_row_'))).toHaveLength(1);
      expect(h.send).toHaveBeenCalledTimes(11);
      h.service.listChatMembers.mockResolvedValue({ items: [{ memberId: 'ou_bob' }], hasMore: false });
      expect(await restored.handleAction(next, 'ou_alice', context)).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(JSON.stringify(h.cards.get(cardId))).toContain('暂无可查看的任务'));
      expect(JSON.stringify(h.cards.get(cardId))).not.toContain('目标 ');
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, listening: false }]));
      const beforeDisabled = h.service.update.mock.calls.length;
      expect(await restored.handleAction(next, 'ou_alice', context)).toMatchObject({ type: 'warning' });
      expect(h.service.update).toHaveBeenCalledTimes(beforeDisabled);
    } finally { restored.stop(); }
  });

  it('answers the original Relay waiter by quoting its card without creating another task or result feedback', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_answer', '方案 A', { parentId: ask.cardId, mentions: [] }), h.config);
    await h.completed();
    expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: '方案 A' });
    expect(h.send).toHaveBeenCalledOnce();
    await h.coordinator.handle(event('om_duplicate', `/answer ${ask.id} 方案 B`), h.config);
    expect(h.send).toHaveBeenCalledOnce();
    expect((await h.interactions()).some(item => item.kind === 'result')).toBe(false);
  });

  it('answers the original Relay waiter from an ordinary owner reply in the same topic without queueing a task', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '帮我选择 CLI'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_answer', '@_user_1 bdev-codex', { parentId: 'om_root' }), h.config);
    expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: 'bdev-codex' });
    await h.completed();
    expect(h.send).toHaveBeenCalledOnce();
    expect(await h.runtime.getTasks(ask.sessionId)).toEqual([expect.objectContaining({ id: ask.taskId, status: 'completed' })]);
    const inbox = JSON.parse((await h.repos.config.get(`lark.inbox.${h.config.appId}.om_answer`))!);
    expect(inbox).toMatchObject({ state: 'accepted', workflowRequestId: ask.id });
  });

  it.each([
    ['another requester', { senderOpenId: 'ou_bob' }],
    ['another topic', { rootId: 'om_other_root', threadId: 'omt_other' }],
    ['another chat', { chatId: 'oc_other' }],
    ['an explicit quote', { parentId: 'om_other_message' }],
    ['an attachment', { messageType: 'file', content: JSON.stringify({ file_key: 'file_answer', file_name: 'answer.txt' }) }]
  ] as Array<[string, Partial<LarkMessageEvent>]>)('keeps %s on the task route instead of answering a pending ask', async (_name, patch) => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_unrelated', '另外一个目标', patch), h.config);
    await vi.waitFor(async () => {
      const tasks = (await Promise.all((await h.runtime.listSessions()).map(session => h.runtime.getTasks(session.id)))).flat();
      expect(tasks).toHaveLength(2);
    });
    expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
    expect(JSON.parse((await h.repos.config.get(`lark.inbox.${h.config.appId}.om_unrelated`))!).workflowRequestId).toBeUndefined();
  });

  it('routes a same-actor pending answer without @ before selective participation, but does not consume other actors', async () => {
    const handle = vi.fn(async () => ({ enabled: true, instructions: '' }));
    // guardBotTurn 是机器人回合门禁的入口，coordinator 在唤醒前必调；缺了它整条链路会按
    // 「门禁判定失败」保守拦下，所以这个替身必须给出放行结论（本用例的发送方都是人类）。
    const h = await harness('ask', { participation: { handle, instructions: async () => '', taskContext: async () => '', guardBotTurn: async () => undefined, noteHumanMessage: () => undefined } as unknown as LarkGroupParticipation });
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_other_actor', '不能代表别人回答', { senderOpenId: 'ou_bob', mentions: [] }), h.config);
    expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
    await h.coordinator.handle(event('om_plain_answer', '先执行测试', { mentions: [] }), h.config);
    expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: '先执行测试' });
    expect(handle).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: 'om_plain_answer' }), expect.anything(), expect.objectContaining({ explicit: true }));
    await h.completed();
    expect(await h.runtime.getTasks(ask.sessionId)).toHaveLength(1);
  });

  it.each(['observe', 'selective'] as const)('%s retains unmentioned stop/help under ambient, never, and owned-topic rules without granting other actors control', async mode => {
    for (const mentionPolicy of ['ambient', 'never', 'topic'] as const) {
      const h = await harness('permission', { managedGroup: true, participationMode: mode, mentionPolicy });
      await h.coordinator.handle(event('om_task', '开始工作'), h.config);
      await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
      const request = (await h.interactions()).find(item => item.kind === 'permission')!;
      const interrupt = vi.spyOn(h.runtime, 'interrupt');
      await h.coordinator.handle(event('om_unknown', '/tmp', { mentions: [] }), h.config);
      expect(await h.repos.config.get(`lark.inbox.${h.config.appId}.om_unknown`)).toBeUndefined();
      await h.coordinator.handle(event('om_denied_stop', '/stop', { senderOpenId: 'ou_bob', mentions: [] }), h.config);
      expect(interrupt).not.toHaveBeenCalled();
      expect([...h.cards.values()].some(card => card.taskId === 'om_denied_stop' && card.state === 'failed')).toBe(true);
      expect((await h.runtime.getTasks(request.sessionId))[0]!.status).not.toBe('interrupted');
      await h.coordinator.handle(event('om_help', '/help', { mentions: [] }), h.config);
      expect([...h.cards.values()].some(card => card.taskId === 'om_help')).toBe(true);
      await h.coordinator.handle(event('om_stop', '/stop', { mentions: [] }), h.config);
      await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
      await vi.waitFor(async () => expect((await h.runtime.getTasks(request.sessionId))[0]!.status).toBe('interrupted'));
      expect(await h.runtime.getTasks(request.sessionId)).toHaveLength(1);
      expect(h.send).toHaveBeenCalledOnce();
      const observed = await h.repos.collaboration.listObservations({ appId: h.config.appId, chatId: 'oc_group' });
      expect(observed.find(item => item.messageId === 'om_stop')!.refs).toContain('dutydeck:explicit');
    }
  });

  it.each(['observe', 'selective'] as const)('%s does not expand mention-only command wake rules', async mode => {
    const h = await harness('permission', { managedGroup: true, participationMode: mode, mentionPolicy: 'always' });
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const interrupt = vi.spyOn(h.runtime, 'interrupt');
    await h.coordinator.handle(event('om_silent_stop', '/stop', { mentions: [] }), h.config);
    expect(interrupt).not.toHaveBeenCalled();
    expect(await h.repos.config.get(`lark.inbox.${h.config.appId}.om_silent_stop`)).toBeUndefined();
  });

  it('accepts a plain multiline post as the answer to the current question', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_post_answer', '', { parentId: 'om_root', messageType: 'post', content: JSON.stringify({ zh_cn: {
      title: '', content: [[{ tag: 'text', text: 'bdev-codex' }], [{ tag: 'text', text: '先执行测试' }]]
    } }) }), h.config);
    expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: 'bdev-codex\n\n先执行测试' });
    await h.completed();
    expect(await h.runtime.getTasks(ask.sessionId)).toHaveLength(1);
  });

  it('does not cross native topics even when the configured session scope is shared', async () => {
    const h = await harness('ask');
    h.config.groupReplyMode = 'chat';
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await h.coordinator.handle(event('om_task', '开始工作', { rootId: undefined }), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_other_topic', '新话题目标', { rootId: undefined, threadId: 'omt_other' }), h.config);
    await vi.waitFor(async () => expect(await h.runtime.getTasks(ask.sessionId)).toHaveLength(2));
    expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
  });

  it('does not answer another bot application’s pending question', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    const other = { ...h.config, appId: 'cli_other' };
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config, other]));
    await h.coordinator.handle(event('om_other_bot', '其他机器人的任务'), other);
    await vi.waitFor(async () => expect((await h.runtime.listSessions()).length).toBe(2));
    expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
  });

  it('keeps slash commands out of the pending answer and execution queue', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_tasks', '/tasks', { parentId: 'om_root' }), h.config);
    expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
    expect(await h.runtime.getTasks(ask.sessionId)).toHaveLength(1);
    expect(h.send).toHaveBeenCalledOnce();
  });

  it.each([true, false])('answers a diff only from the original question and never sends a permission decision (structured=%s)', async structuredAskCards => {
    const h = await harness('ask', { askRequestIds: true, askDiff: '--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n', askChoices: [{ label: '采用', value: 'apply' }] });
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, structuredAskCards }]));
    await h.coordinator.handle(event('om_task', '调整实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'ask')!;
    const original = h.cards.get(request.cardId!);
    expect(JSON.stringify(original.elements)).toContain('workflow_diff_details');
    if (structuredAskCards) {
      const value = original.elements.find((element: any) => element.element_id === 'workflow_answer_choice_0').behaviors[0].value;
      expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: 'om_forward', chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    } else expect(JSON.stringify(original.elements)).toContain('采用');
    expect(h.broker.get(request.nativeId)?.status).toBe('pending');
    await h.coordinator.handle(event('om_quoted_choice', '采用', { parentId: request.cardId, mentions: [] }), h.config);
    await h.completed();
    expect(h.broker.get(request.nativeId)).toMatchObject({ status: 'answered', answer: 'apply' });
    expect(h.resolvePermission).not.toHaveBeenCalled();
  });

  it('requires a quoted question when multiple live asks share the requester and topic, without queueing the answer', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    const other = h.broker.register({ sessionId: ask.sessionId, question: '另外一个问题？', timeoutMs: 60_000 });
    await vi.waitFor(async () => expect((await h.interactions()).filter(item => item.kind === 'ask' && item.cardId)).toHaveLength(2));
    await h.coordinator.handle(event('om_ambiguous', 'bdev-codex', { parentId: 'om_root' }), h.config);
    expect(h.broker.listPending(ask.sessionId)).toHaveLength(2);
    expect(await h.runtime.getTasks(ask.sessionId)).toHaveLength(1);
    expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ markdown: expect.stringContaining('多个问题等待回答') }));
    await h.broker.cancelSession(ask.sessionId, 'test cleanup');
    await other;
  });

  it('never applies a duplicate or an interrupted acknowledgement to a later ask', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const first = (await h.interactions()).find(item => item.kind === 'ask')!;
    const answerEvent = event('om_answer', 'bdev-codex', { parentId: 'om_root' });
    await h.coordinator.handle(answerEvent, h.config);
    await h.completed();
    await h.coordinator.handle(event('om_next', '下一个任务'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'ask' && item.nativeId !== first.nativeId && item.cardId)).toBe(true));
    const next = (await h.interactions()).find(item => item.kind === 'ask' && item.nativeId !== first.nativeId)!;
    await h.coordinator.handle(answerEvent, h.config);
    expect(h.broker.get(next.nativeId)?.status).toBe('pending');

    // Simulate a crash after answering the pinned waiter but before inbox ACK.
    const key = `lark.inbox.${h.config.appId}.om_answer`;
    const stored = JSON.parse((await h.repos.config.get(key))!);
    await h.repos.config.set(key, JSON.stringify({ ...stored, state: 'received', boot: 'previous_listener' }));
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await restored.startReconciliation(h.config);
      await vi.waitFor(async () => expect(JSON.parse((await h.repos.config.get(key))!).state).toBe('accepted'));
      expect(h.broker.get(next.nativeId)?.status).toBe('pending');
      expect(await h.runtime.getTasks(first.sessionId)).toHaveLength(2);
      expect(h.send).toHaveBeenCalledTimes(2);
    } finally { restored.stop(); }
  });

  it('hands a requester reply to an expired quoted ask to the Agent as a new message carrying the question, without answering a newer ask', async () => {
    const h = await harness('ask', { askTimeoutMs: 1_000 });
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const first = (await h.interactions()).find(item => item.kind === 'ask')!;
    await vi.waitFor(() => expect(h.broker.get(first.nativeId)?.status).toBe('expired'), { timeout: 2_000 });
    await vi.waitFor(async () => expect((await h.runtime.getTasks(first.sessionId))[0]?.status).toBe('failed'));
    await h.coordinator.handle(event('om_next', '下一个任务'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'ask' && item.nativeId !== first.nativeId && item.cardId)).toBe(true));
    const next = (await h.interactions()).find(item => item.kind === 'ask' && item.nativeId !== first.nativeId)!;
    // 别人引用这张过期卡仍按原规则拒绝，不转成新消息。
    await h.coordinator.handle(event('om_bob_stale', '替他回答', { parentId: first.cardId, senderOpenId: 'ou_bob' }), h.config);
    expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_bob_stale', state: 'failed' }));
    await h.coordinator.handle(event('om_stale_answer', '过时的答案', { parentId: first.cardId }), h.config);
    expect(h.broker.get(next.nativeId)?.status).toBe('pending');
    const handover = '[你之前的提问] 选择哪一种实现？\n[用户的回复] 过时的答案';
    await vi.waitFor(async () => expect(JSON.parse((await h.repos.config.get(`lark.inbox.${h.config.appId}.om_stale_answer`))!).request?.prompt).toBe(handover));
    // 排在正在等回答的那一轮后面，同一会话，不另开会话。
    await vi.waitFor(async () => expect(await h.runtime.getTasks(first.sessionId)).toHaveLength(3));
    expect(await h.runtime.listSessions()).toHaveLength(1);
    expect(h.send).toHaveBeenCalledTimes(2);
    await h.coordinator.handle(event('om_next_answer', '方案 B', { parentId: next.cardId, mentions: [] }), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(3));
    expect(String(h.send.mock.calls[2]![0])).toContain(handover);
    expect(await h.repos.config.get(`lark.inbox.${h.config.appId}.om_bob_stale`)).toBeTruthy();
    expect((await h.runtime.getTasks(first.sessionId)).some(task => task.prompt.includes('替他回答'))).toBe(false);
  });

  it('现行带 requestId 的提问超时后、这一轮还在执行：卡上说 @机器人 补充答案；引用旧卡回复被拦并指向发新消息，话题里 @机器人 的新消息排在后面交给 Agent', async () => {
    let finishRound!: () => void;
    const h = await harness('ask', { askTimeoutMs: 1_000, askRequestIds: true, afterAsk: new Promise<void>(done => { finishRound = done; }) });
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const first = (await h.interactions()).find(item => item.kind === 'ask')!;
    // 提问只有 1 秒超时，负载高时发卡就可能超过它，所以这里不断言仍是 pending。
    expect(h.broker.get(first.nativeId)).toMatchObject({ mode: 'return-answer' });
    await vi.waitFor(() => expect(h.broker.get(first.nativeId)?.status).toBe('expired'), { timeout: 3_000 });
    const expired = '超时没等到回答，这个提问已失效，Agent 没有收到答案。要补充答案，请在本话题 @机器人 发新消息，Agent 会收到你的补充。发送 /status 查看任务状态。';
    await vi.waitFor(() => expect(JSON.stringify(h.cards.get(first.cardId!))).toContain(expired));
    expect(JSON.stringify(h.cards.get(first.cardId!))).not.toContain('不要回复这张旧卡');
    // 引用旧卡回复仍被拦：回复的说明指向发新消息，消息不进入 Agent。
    await h.coordinator.handle(event('om_quoted', '方案 A', { parentId: first.cardId }), h.config);
    const blocked = h.service.reply.mock.calls.map(([input]) => input).find(input => input.taskId === 'om_quoted');
    expect(blocked).toMatchObject({ state: 'failed' });
    expect(JSON.stringify(blocked)).toContain('@机器人 发新消息');
    expect(JSON.stringify(blocked)).not.toContain('不要回复这张旧卡');
    expect(h.send).toHaveBeenCalledOnce();
    // 话题里 @机器人 发的新消息照常进入同一会话，交给 Agent。
    await h.coordinator.handle(event('om_followup', '方案 A'), h.config);
    await vi.waitFor(async () => expect(await h.runtime.getTasks(first.sessionId)).toHaveLength(2));
    finishRound();
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(String(h.send.mock.calls[1]![0])).toContain('方案 A');
    expect(await h.runtime.listSessions()).toHaveLength(1);
    expect((await h.runtime.getTasks(first.sessionId)).some(task => task.prompt.includes('方案 A') && task.id !== first.taskId)).toBe(true);
  });

  it('现行带 requestId 的提问超时、这一轮已结束后：发起人引用旧卡回复收到过期说明而不是「无权操作」，别人引用仍按原规则拒绝，都不进入 Agent', async () => {
    const h = await harness('ask', { askTimeoutMs: 1_000, askRequestIds: true });
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const first = (await h.interactions()).find(item => item.kind === 'ask')!;
    await vi.waitFor(() => expect(h.broker.get(first.nativeId)?.status).toBe('expired'), { timeout: 3_000 });
    await vi.waitFor(async () => expect((await h.runtime.getTasks(first.sessionId))[0]?.status).not.toBe('running'));
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.id === first.id)?.state).toBe('expired'));
    const replyTo = (taskId: string) => JSON.stringify(h.service.reply.mock.calls.map(([input]) => input).find(input => input.taskId === taskId));
    await h.coordinator.handle(event('om_quoted', '方案 A', { parentId: first.cardId }), h.config);
    expect(replyTo('om_quoted')).toContain('超时没等到回答，这个提问已失效，Agent 没有收到答案。要补充答案，请在本话题 @机器人 发新消息，Agent 会收到你的补充。发送 /status 查看任务状态。');
    expect(replyTo('om_quoted')).not.toContain('无权');
    await h.coordinator.handle(event('om_bob_quoted', '替他回答', { parentId: first.cardId, senderOpenId: 'ou_bob' }), h.config);
    expect(replyTo('om_bob_quoted')).toContain('当前账号无权操作此任务。');
    expect(h.send).toHaveBeenCalledOnce();
    expect(await h.runtime.getTasks(first.sessionId)).toHaveLength(1);
  });

  it.each([['without a participation service', undefined], ['with group participation off', 'off']] as const)('answers a pending ask from a plain same-topic owner reply without @ %s, and ignores the same text from others', async (_name, participationMode) => {
    const h = await harness('ask', participationMode ? { participationMode } : {});
    await h.coordinator.handle(event('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(event('om_other_actor', '方案 B', { senderOpenId: 'ou_bob', mentions: [] }), h.config);
    expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
    expect(await h.repos.config.get(`lark.inbox.${h.config.appId}.om_other_actor`)).toBeUndefined();
    await h.coordinator.handle(event('om_plain_answer', '方案 A', { mentions: [] }), h.config);
    expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: '方案 A' });
    expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_plain_answer', markdown: '回答已送达原任务：方案 A' }));
    await h.completed();
    expect(await h.runtime.getTasks(ask.sessionId)).toHaveLength(1);
    expect(h.send).toHaveBeenCalledOnce();
    // 提问答完后，话题里不 @ 的消息照旧不唤醒。
    await h.coordinator.handle(event('om_after', '谢谢', { mentions: [] }), h.config);
    expect(await h.repos.config.get(`lark.inbox.${h.config.appId}.om_after`)).toBeUndefined();
  });

  it('in a private chat only a reply matching an option answers a choice question; other text stays an ordinary message', async () => {
    const h = await harness('ask', { askChoices: [{ label: '方案 A', value: 'plan_a' }, { label: '方案 B', value: 'plan_b' }] });
    const dm = (id: string, text: string) => event(id, text, { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined, rootId: undefined, mentions: [] });
    await h.coordinator.handle(dm('om_task', '帮我选方案'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(dm('om_pause', '先停一下'), h.config);
    expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
    await vi.waitFor(async () => expect((await h.runtime.getTasks(ask.sessionId)).map(task => task.prompt)).toEqual(expect.arrayContaining([expect.stringContaining('先停一下')])));
    await h.coordinator.handle(dm('om_pick', ' 2 '), h.config);
    expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: 'plan_b' });
    expect([...h.cards.values()].find(card => card.taskId === 'om_pick')?.markdown).toBe('回答已送达原任务。');
  });

  it('structured ask card callbacks: the 「其他」 form answers with its text, the old option buttons and old multi forms keep working', async () => {
    const choices = [{ label: '方案 A', value: 'plan_a' }, { label: '方案 B', value: 'plan_b' }];
    const click = async (h: Awaited<ReturnType<typeof harness>>, ask: LarkInteraction, value: Record<string, unknown>) =>
      h.coordinator.handleAction(value, 'ou_alice', { messageId: ask.cardId, chatId: 'oc_group' });
    const open = async (h: Awaited<ReturnType<typeof harness>>) => {
      const bots = JSON.parse((await h.repos.config.get(larkBotsConfigKey))!) as StoredLarkConfig[];
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify(bots.map(bot => ({ ...bot, structuredAskCards: true }))));
      await h.coordinator.handle(event('om_task', '帮我选方案'), h.config);
      await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
      return (await h.interactions()).find(item => item.kind === 'ask')!;
    };

    // 单选：「其他」表单的回调带 other:true，文字在 form_value.other。
    const single = await harness('ask', { askChoices: choices });
    const singleAsk = await open(single);
    const otherForm = single.cards.get(singleAsk.cardId!).elements.find((element: any) => element.element_id === 'workflow_other_form');
    const otherValue = otherForm.elements.find((element: any) => element.tag === 'button').behaviors[0].value;
    expect(otherValue).toMatchObject({ dutydeck_workflow: 'answer', request_id: singleAsk.id, generation: singleAsk.boot, other: true });
    // 与点选项同一道鉴权：无权的人填了文字也不会决议。
    expect(await single.coordinator.handleAction({ ...otherValue, form_value: { other: '我替他答' } }, 'ou_bob', { messageId: singleAsk.cardId, chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    expect(single.broker.get(singleAsk.nativeId)?.status).toBe('pending');
    expect(await click(single, singleAsk, { ...otherValue, form_value: { other: '   ' } })).toMatchObject({ type: 'error', content: '请先填写其他答案，或点选上方选项。' });
    expect(single.broker.get(singleAsk.nativeId)?.status).toBe('pending');
    expect(await click(single, singleAsk, { ...otherValue, form_value: { other: '都不是，换成方案 C' } })).toMatchObject({ type: 'success' });
    expect(single.broker.get(singleAsk.nativeId)).toMatchObject({ status: 'answered', answer: '都不是，换成方案 C' });
    await single.completed();

    // 单选：点选项的按钮值（含已发出的旧卡）不带 other，仍按选项校验并直接提交。
    const button = await harness('ask', { askChoices: choices });
    const buttonAsk = await open(button);
    const optionValue = button.cards.get(buttonAsk.cardId!).elements.find((element: any) => element.tag === 'button').behaviors[0].value;
    expect(optionValue).not.toHaveProperty('other');
    expect(await click(button, buttonAsk, { dutydeck_workflow: 'answer', request_id: buttonAsk.id, generation: buttonAsk.boot, answer: '不存在的选项' })).toMatchObject({ type: 'error' });
    expect(await click(button, buttonAsk, optionValue)).toMatchObject({ type: 'success' });
    expect(button.broker.get(buttonAsk.nativeId)).toMatchObject({ status: 'answered', answer: 'plan_a' });
    await button.completed();

    // 多选：form_value 里 other 与 answer 合并；旧卡的表单没有 other 字段，只带 answer。
    const multi = await harness('ask', { askChoices: choices, askMultiple: true });
    const multiAsk = await open(multi);
    const multiForm = multi.cards.get(multiAsk.cardId!).elements.find((element: any) => element.tag === 'form');
    const multiValue = multiForm.elements.find((element: any) => element.tag === 'button').behaviors[0].value;
    expect(multiValue).toMatchObject({ multiple: true });
    expect(await click(multi, multiAsk, { ...multiValue, form_value: { answer: [], other: '' } })).toMatchObject({ type: 'error' });
    expect(await click(multi, multiAsk, { ...multiValue, form_value: { answer: ['plan_b'], other: '以及方案 C' } })).toMatchObject({ type: 'success' });
    expect(multi.broker.get(multiAsk.nativeId)).toMatchObject({ status: 'answered', answer: '所选项：plan_b\n补充文字：以及方案 C' });
    await multi.completed();

    const legacy = await harness('ask', { askChoices: choices, askMultiple: true });
    const legacyAsk = await open(legacy);
    const legacyValue = legacy.cards.get(legacyAsk.cardId!).elements.find((element: any) => element.tag === 'form').elements.find((element: any) => element.tag === 'button').behaviors[0].value;
    expect(await click(legacy, legacyAsk, { ...legacyValue, form_value: { answer: ['plan_a', 'plan_b'] } })).toMatchObject({ type: 'success' });
    expect(legacy.broker.get(legacyAsk.nativeId)).toMatchObject({ status: 'answered', answer: 'plan_a、plan_b' });
    await legacy.completed();
  });

  describe('一次问多题', () => {
    const questions: RelayAskQuestion[] = [
      { question: '发布到哪里？', choices: [{ label: '测试环境（推荐）', description: '先观察一天' }, { label: '生产环境' }] },
      { question: '通知哪些人？', choices: [{ label: '开发' }, { label: '测试' }], multiple: true }
    ];
    const open = async (options: NonNullable<Parameters<typeof harness>[1]> = {}, patch: Partial<LarkMessageEvent> = {}) => {
      const h = await harness('ask', { askQuestions: questions, askRequestIds: true, ...options });
      const bots = JSON.parse((await h.repos.config.get(larkBotsConfigKey))!) as StoredLarkConfig[];
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify(bots.map(bot => ({ ...bot, structuredAskCards: true }))));
      await h.coordinator.handle(event('om_task', '准备发布', patch), h.config);
      await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
      const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
      const form = h.cards.get(ask.cardId!).elements.find((element: any) => element.tag === 'form');
      const value = form.elements.find((element: any) => element.tag === 'button').behaviors[0].value;
      const submit = (form_value: Record<string, unknown>, actor = 'ou_alice', coordinator = h.coordinator) =>
        coordinator.handleAction({ ...value, form_value }, actor, { messageId: ask.cardId, chatId: ask.event.chatId });
      return { h, ask, form, submit };
    };

    it('只发一张卡，列出全部题目并标出推荐；漏答时指出是第几题，填完一次提交，Agent 拿到每题的原文答案', async () => {
      const { h, ask, form, submit } = await open();
      expect((await h.interactions()).filter(item => item.kind === 'ask')).toHaveLength(1);
      const text = JSON.stringify(form);
      for (const phrase of ['发布到哪里？', '通知哪些人？', '测试环境 · 推荐：先观察一天', '提交全部回答']) expect(text).toContain(phrase);
      expect(form.elements.filter((element: any) => /select/.test(element.tag)).map((element: any) => element.tag)).toEqual(['select_static', 'multi_select_static']);
      expect(form.elements.find((element: any) => element.name === 'a_0').options[0]).toMatchObject({ text: { content: '测试环境 · 推荐' }, value: '测试环境（推荐）' });

      expect(await submit({ a_0: '测试环境（推荐）' })).toMatchObject({ type: 'error', content: '第 2 题还没有回答，请填完再提交。' });
      expect(await submit({ a_0: '不存在', a_1: ['开发'] })).toMatchObject({ type: 'error' });
      expect(await submit({ a_0: '测试环境（推荐）', a_1: ['开发'] }, 'ou_bob')).toMatchObject({ type: 'error' });
      expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
      expect(await submit({ a_0: '测试环境（推荐）', a_1: ['开发', '测试'], o_1: '还有运维' })).toMatchObject({ type: 'success' });
      await h.completed();
      expect(h.outcomes).toEqual([expect.objectContaining({ status: 'answered', answers: ['测试环境（推荐）', '所选项：开发、测试\n补充文字：还有运维'] })]);
      expect(h.send).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(JSON.stringify(h.cards.get(ask.cardId!).elements)).toContain('已回答'));
      expect(h.cards.get(ask.cardId!).elements.some((element: any) => element.tag === 'form')).toBe(false);
      expect(JSON.stringify(h.cards.get(ask.cardId!).elements)).toContain('通知哪些人？');
    });

    it('引用卡片或 @ 机器人说的一段话整体作为这组问题的回复；群里没 @ 的话不算', async () => {
      const quoted = await open();
      await quoted.h.coordinator.handle(event('om_chat', '我觉得先别动生产', { mentions: [] }), quoted.h.config);
      expect(quoted.h.broker.get(quoted.ask.nativeId)?.status).toBe('pending');
      expect(quoted.h.send).toHaveBeenCalledOnce();
      await quoted.h.coordinator.handle(event('om_quote', '测试环境，只通知开发', { parentId: quoted.ask.cardId, mentions: [] }), quoted.h.config);
      await quoted.h.completed();
      expect(quoted.h.outcomes).toEqual([{ status: 'answered', askId: quoted.ask.nativeId, answer: '测试环境，只通知开发' }]);

      const mentioned = await open();
      await mentioned.h.coordinator.handle(event('om_mention', '@_user_1 都听你的'), mentioned.h.config);
      await mentioned.h.completed();
      expect(mentioned.h.outcomes).toEqual([expect.objectContaining({ answer: '都听你的' })]);
      expect(mentioned.h.send).toHaveBeenCalledOnce();
    });

    it('私聊里直接打字也算这组问题的回复', async () => {
      const dm = { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined, rootId: undefined, mentions: [] } as Partial<LarkMessageEvent>;
      const { h, ask } = await open({}, dm);
      await h.coordinator.handle(event('om_reply', '测试环境，通知测试', dm), h.config);
      expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: '测试环境，通知测试' });
    });

    it('等待回答时说「停一下」按停止处理，不会被当成整组答案；引用提问卡说也一样', async () => {
      const dm = { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined, rootId: undefined, mentions: [] } as Partial<LarkMessageEvent>;
      for (const quote of [false, true]) {
        const { h, ask } = await open({}, dm);
        await h.coordinator.handle(event('om_stop', '停一下', { ...dm, ...(quote ? { parentId: ask.cardId } : {}) }), h.config);
        expect([...h.cards.values()].find(card => card.taskId === 'om_stop')?.taskName).toBe('/cancel 已受理');
        expect(h.broker.get(ask.nativeId)?.answer).toBeUndefined();
        expect(await h.runtime.getTasks(ask.sessionId)).toEqual([expect.objectContaining({ interruptedByActor: 'ou_alice' })]);
        // 线上任务停下时 Agent 进程和它的提问请求一起结束；夹具里手动结束这条提问。
        h.broker.cancelSession(ask.sessionId, '任务已结束');
        await vi.waitFor(() => expect(h.outcomes).toEqual([expect.objectContaining({ status: 'cancelled' })]));
        expect(h.send).toHaveBeenCalledOnce();
      }
    });

    it.each(['取消', '批准', '拒绝', '先停一下！别改数据库了', '/status', '/queue'])('等待回答时说「%s」不算整组答案，提问继续等', async text => {
      const dm = { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined, rootId: undefined, mentions: [] } as Partial<LarkMessageEvent>;
      const { h, ask, submit } = await open({}, dm);
      await h.coordinator.handle(event('om_word', text, dm), h.config);
      expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
      expect(await submit({ a_0: '生产环境', a_1: ['开发'] })).toMatchObject({ type: 'success' });
      expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answers: ['生产环境', '开发'] });
    });

    it('回答没有送到时，群里的回执不带原始报错，私聊给原文', async () => {
      const dm = { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined, rootId: undefined, mentions: [] } as Partial<LarkMessageEvent>;
      for (const place of [{}, dm]) for (const quote of [true, false]) {
        const { h, ask } = await open({}, place);
        vi.spyOn((h.coordinator as any).components.core.workflows, 'respond').mockRejectedValue(new Error(rawFailure));
        const before = h.cards.size;
        await h.coordinator.handle(event('om_raw', '测试环境，只通知开发', { ...place, ...(quote ? { parentId: ask.cardId } : {}) }), h.config);
        expect(h.cards.size).toBeGreaterThan(before);
        expect(leakedRaw([...h.cards.values()])).toEqual(place === dm ? expect.arrayContaining(['/srv/private']) : []);
      }
    });

    it('免 @ 的群里，发起人没 @ 也没引用提问卡的话不算回答；@ 了或引用了才算', async () => {
      const { h, ask } = await open({ mentionPolicy: 'never' });
      await h.coordinator.handle(event('om_lunch', '同事们午饭在哪吃', { mentions: [] }), h.config);
      expect(h.broker.get(ask.nativeId)?.status).toBe('pending');
      await h.coordinator.handle(event('om_mention', '@_user_1 测试环境，只通知开发'), h.config);
      expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: '测试环境，只通知开发' });

      const quoted = await open({ mentionPolicy: 'never' });
      await quoted.h.coordinator.handle(event('om_quote', '都用推荐的', { parentId: quoted.ask.cardId, mentions: [] }), quoted.h.config);
      expect(quoted.h.broker.get(quoted.ask.nativeId)).toMatchObject({ status: 'answered', answer: '都用推荐的' });
    });

    it('机器人服务重启后原卡仍可填写提交，不重复发卡', async () => {
      const { h, ask, submit } = await open();
      h.coordinator.stop();
      const restored = h.createCoordinator();
      cleanups.push(async () => { restored.stop(); });
      await restored.initializeWorkflows(h.config);
      await restored.startReconciliation(h.config);
      expect(await submit({ a_0: '生产环境', a_1: ['开发'] }, 'ou_alice', restored)).toMatchObject({ type: 'success' });
      expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answers: ['生产环境', '开发'] });
      expect((await h.interactions()).filter(item => item.kind === 'ask')).toHaveLength(1);
    });

    it('过期或任务取消后表单收起，迟到的提交不生效', async () => {
      const expired = await open({ askTimeoutMs: 1_000 });
      await vi.waitFor(() => expect(expired.h.outcomes).toEqual([expect.objectContaining({ status: 'expired' })]), { timeout: 5_000 });
      expect(await expired.submit({ a_0: '生产环境', a_1: ['开发'] })).toMatchObject({ type: 'error' });
      const cancelled = await open();
      cancelled.h.broker.cancelSession(cancelled.ask.sessionId, '任务已结束');
      await cancelled.h.broker.flush();
      await cancelled.h.coordinator.reconcile(cancelled.h.config);
      await vi.waitFor(() => expect(cancelled.h.cards.get(cancelled.ask.cardId!).elements.some((element: any) => element.tag === 'form')).toBe(false));
      expect(await cancelled.submit({ a_0: '生产环境', a_1: ['开发'] })).toMatchObject({ type: 'error' });
      expect(cancelled.h.broker.get(cancelled.ask.nativeId)?.answer).toBeUndefined();
    });

    it('放不进一张卡时附上全文，请用户引用卡片用文字回答', async () => {
      const h = await harness('ask', { askRequestIds: true, askQuestions: [{ question: '很长的背景'.repeat(2_500), choices: [{ label: '可以' }] }, questions[1]!] });
      const bots = JSON.parse((await h.repos.config.get(larkBotsConfigKey))!) as StoredLarkConfig[];
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify(bots.map(bot => ({ ...bot, structuredAskCards: true }))));
      await h.coordinator.handle(event('om_task', '准备发布'), h.config);
      await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
      const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
      const card = h.cards.get(ask.cardId!);
      expect(card.elements.some((element: any) => element.tag === 'form')).toBe(false);
      expect(JSON.stringify(card.elements)).toContain('请引用本卡片回复你的答案。');
      expect(Buffer.from([...h.files.values()][0]!).toString()).toContain('通知哪些人？');
      await h.coordinator.handle(event('om_quote', '可以，通知开发', { parentId: ask.cardId, mentions: [] }), h.config);
      expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: '可以，通知开发' });
    });
  });

  it('echoes a redacted free-text answer in the private-chat receipt', async () => {
    const h = await harness('ask');
    const dm = (id: string, text: string) => event(id, text, { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined, rootId: undefined, mentions: [] });
    await h.coordinator.handle(dm('om_task', '开始工作'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const ask = (await h.interactions()).find(item => item.kind === 'ask')!;
    await h.coordinator.handle(dm('om_free', '先停一下 token=abc123'), h.config);
    expect(h.broker.get(ask.nativeId)).toMatchObject({ status: 'answered', answer: '先停一下 token=abc123' });
    expect([...h.cards.values()].find(card => card.taskId === 'om_free')?.markdown).toBe('回答已送达原任务：先停一下 token=[REDACTED]');
  });

  it('mentions only members who can approve: Web when nobody in Feishu can, then the granted member', async () => {
    const h = await harness('permission', { managedGroup: true });
    const bots = JSON.parse((await h.repos.config.get(larkBotsConfigKey))!) as StoredLarkConfig[];
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify(bots.map(bot => ({ ...bot, groupCardMention: true }))));
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const first = (await h.interactions()).find(item => item.kind === 'permission')!;
    const webCard = JSON.stringify(h.cards.get(first.cardId!));
    expect(webCard).toContain('飞书里没有人能批准这条请求，需要在 Web 上处理。');
    expect(webCard).not.toContain('<at ');
    expect(await h.coordinator.handleAction({ dutydeck_workflow: 'approve', request_id: first.id, generation: first.boot }, 'ou_alice', { messageId: first.cardId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'error' });

    const bob = await h.groupManager!.resolveGroupPrincipal(h.config.appId, 'oc_group', 'ou_bob');
    await h.groupManager!.save(h.config.appId, 'oc_group', { expectedRevision: (await h.groupManager!.groupAccess(h.config.appId, 'oc_group'))!.revision, patch: {},
      roleChanges: [{ kind: 'create', principalId: bob!, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } }] });
    await h.coordinator.handle(event('om_task_2', '再修改一次', { rootId: 'om_root_2', threadId: 'omt_topic_2' }), h.config);
    expect((await h.interactions()).filter(item => item.kind === 'permission')).toHaveLength(1);
    expect(h.resolvePermission).not.toHaveBeenCalled();
    // 同一目录的第二个请求等待第一条 Web 审批结束；拒绝后才释放执行资源。
    await h.runtime.resolvePermission(first.sessionId, first.nativeId, false, 'Rejected through Web');
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission' && item.id !== first.id)?.cardId).toBeTruthy());
    const second = (await h.interactions()).find(item => item.kind === 'permission' && item.id !== first.id)!;
    const bobCard = h.cards.get(second.cardId!);
    expect(bobCard.elements.find((element: any) => element.element_id === 'group_mention')?.content).toBe('<at id=ou_bob></at>');
    expect(JSON.stringify(bobCard)).not.toContain('ou_alice');
    expect(JSON.stringify(bobCard)).not.toContain('需要在 Web 上处理');
    expect(await h.coordinator.handleAction({ dutydeck_workflow: 'approve', request_id: second.id, generation: second.boot }, 'ou_bob', { messageId: second.cardId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'success', content: '执行端已接受本次批准。' });
    expect(h.resolvePermission.mock.calls).toEqual([['native_permission', false], ['native_permission', true]]);
    await vi.waitFor(() => expect(JSON.stringify(h.cards.get(second.cardId!))).toMatch(/已允许 · <at id=ou_bob><\/at> · \d{2}:\d{2}/), { timeout: 2_000 });
  });

  it('lets only the requester allow an exact command for the session, then auto-approves it without another card', async () => {
    const h = await harness('permission', { permissionOperation: { source: 'acp_tool_call', cwd: '/work/project', command: 'pnpm test', commandExact: true, disclosure: 'complete' } });
    await h.coordinator.handle(event('om_task', '运行测试'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    const button = h.cards.get(request.cardId!).elements.find((element: any) => element.element_id === 'workflow_allow_session');
    expect(button.text.content).toBe('本会话允许此命令');
    const value = button.behaviors[0].value;
    expect(await h.coordinator.handleAction(value, 'ou_bob', { messageId: request.cardId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'error', content: '只有发起人可以设置本会话允许此命令。' });
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: request.cardId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'success', content: '已允许，本会话内完全相同的命令之后会自动允许。' });
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', true);
    await vi.waitFor(() => expect(h.cards.get(request.cardId!).statusLabel).toBe('已允许'), { timeout: 2_000 });
    await h.completed();
    const cardCount = h.cards.size;

    await h.coordinator.handle(event('om_task_again', '再运行一次测试'), h.config);
    await vi.waitFor(() => expect(h.resolvePermission).toHaveBeenCalledTimes(2));
    expect(h.resolvePermission).toHaveBeenLastCalledWith('native_permission', true);
    expect((await h.interactions()).filter(item => item.kind === 'permission')).toHaveLength(1);
    await vi.waitFor(async () => expect((await h.repos.channelMappings.list(`lark-card:${h.config.appId}`)).some(mapping => {
      const saved = JSON.parse(mapping.extra ?? '{}');
      return mapping.externalId === 'om_task_again' && saved.state === 'completed' && saved.final_delivery_state === 'delivered';
    })).toBe(true), { timeout: 5_000 });
    // 自动批准不发审批卡，只在这一轮的进度卡上原位留一行。
    const again = [...h.cards.values()].filter(card => card.taskId === 'om_task_again');
    expect(again.find(card => card.cardKind === 'process')?.elements[0].content).toBe("<text_tag color='green'>本会话已允许</text_tag>　修改文件");
    const approvals = h.service.reply.mock.calls.filter(([input]: any[]) => input.elements?.some((element: any) => element.element_id === 'workflow_approve'));
    expect(approvals).toHaveLength(1);
    expect((approvals[0]![0] as any).taskName).toBe('运行测试');
    // 这一轮只多了进度卡和结果卡。
    expect(again).toHaveLength(2);
    expect(h.cards.size - cardCount).toBe(2);
  });

  it.each(['listed email', 'directory unavailable'] as const)('approval card email lookup: %s', async scenario => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    const email = 'member@example.com';
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, highRiskAllowedEmails: [email],
      highRiskAllowedUsers: scenario === 'listed email' ? [{ openId: 'ou_other', name: 'Other' }] : [] }]));
    const error = new Error('directory unavailable');
    if (scenario === 'listed email') h.service.getUserEmails.mockResolvedValue([email]);
    else h.service.getUserEmails.mockRejectedValue(error);

    const result = await h.coordinator.handleAction({ dutydeck_workflow: 'approve', request_id: request.id, generation: request.boot },
      'ou_alice', { messageId: request.cardId, chatId: 'oc_group' });
    if (scenario === 'listed email') {
      expect(result.type).toBe('success');
      expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', true);
    } else {
      expect(result).toMatchObject({ type: 'error', content: '当前账号无权操作此任务。' });
      expect(h.resolvePermission).not.toHaveBeenCalled();
      expect(h.log.warn).toHaveBeenCalledWith({ error }, 'High-risk actor email lookup failed');
    }
    expect(h.service.getUserEmails).toHaveBeenCalledWith('ou_alice');
  });

  it('binds an ACP approval to the real card and current authority; simultaneous approvals resolve only once', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    const value = { dutydeck_workflow: 'approve', request_id: request.id, generation: request.boot };
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: 'om_forged', chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    expect(await h.coordinator.handleAction(value, 'ou_bob', { messageId: request.cardId, chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    expect(h.resolvePermission).not.toHaveBeenCalled();
    const outcomes = await Promise.all([1, 2].map(() => h.coordinator.handleAction(value, 'ou_alice', { messageId: request.cardId, chatId: 'oc_group' })));
    expect(outcomes.filter(outcome => outcome.type === 'success')).toHaveLength(1);
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', true);
    await h.completed();
  });

  it('「拒绝并说明」表单回调：原因交给驱动并写入审批记录，终态卡显示摘要，授权与重复点击和「拒绝」一致', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    const card = h.cards.get(request.cardId!)!;
    const form = card.elements.find((element: any) => element.element_id === 'workflow_reject_form');
    const value = { ...form.elements[1].behaviors[0].value, form_value: { reason: '先在测试目录验证，token=abc123 不要外传' } };
    expect(value).toMatchObject({ dutydeck_workflow: 'reject', request_id: request.id, generation: request.boot });
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: 'om_forged', chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    expect(await h.coordinator.handleAction(value, 'ou_bob', { messageId: request.cardId, chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    expect(h.resolvePermission).not.toHaveBeenCalled();
    const outcomes = await Promise.all([1, 2].map(() => h.coordinator.handleAction(value, 'ou_alice', { messageId: request.cardId, chatId: 'oc_group' })));
    expect(outcomes.filter(outcome => outcome.type === 'success')).toHaveLength(1);
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', false);
    expect(h.resolveReasons).toEqual(['先在测试目录验证，token=abc123 不要外传']);
    const events = await h.runtime.getEvents(request.sessionId);
    expect(events.filter(item => item.type === 'permission_request' && (item.data as any).status === 'rejected').map(item => (item.data as any).reason))
      .toEqual(['先在测试目录验证，token=[REDACTED] 不要外传']);
    await vi.waitFor(() => expect(JSON.stringify(h.cards.get(request.cardId!))).toContain('原因：先在测试目录验证，token=[REDACTED] 不要外传'), { timeout: 5_000 });
    expect(JSON.stringify(h.cards.get(request.cardId!))).not.toContain('abc123');
    await h.completed();
  });

  it.each(['echo important-tail', 'echo another-tail', ['pnpm', 'test']])('keeps rejection reachable and blocks all approvals for incomplete input %j', async tail => {
    const command = typeof tail === 'string' ? 'echo x;'.repeat(200) + tail : tail;
    const h = await harness('permission', { permissionOperation: permissionOperation('acp_tool_call', 'execute', { command }, []) });
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    const card = h.cards.get(request.cardId!);
    expect(JSON.stringify(card)).toContain('不能批准');
    expect(JSON.stringify(card)).not.toMatch(/workflow_(approve|allow_session|allow_workspace)/);
    const value = card.elements.find((element: any) => element.element_id === 'workflow_reject').behaviors[0].value;
    expect(await h.coordinator.handleAction({ ...value, dutydeck_workflow: 'approve' }, 'ou_alice',
      { messageId: request.cardId, chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    await h.coordinator.handle(event('om_quoted_approve', '/approve', { parentId: request.cardId, mentions: [] }), h.config);
    await expect(h.runtime.resolvePermission(request.sessionId, request.nativeId, true)).rejects.toMatchObject({ code: 'PERMISSION_INCOMPLETE' });
    expect(h.resolvePermission).not.toHaveBeenCalled();
    await h.coordinator.handleAction(value, 'ou_alice', { messageId: request.cardId, chatId: 'oc_group' });
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', false);
    await h.completed();
  });

  it('approves by quoting the permission card, whose request id is no longer printed anywhere', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    // 审批卡正文不再带 `/approve <编号>`，编号在卡上任何位置都不显示，所以「引用那张卡 +
    // 无参 /approve」是按钮失灵时唯一还走得通的路径：requestId 必须从引用关系回落取到。
    await h.coordinator.handle(event('om_quoted_approve', '/approve', { parentId: request.cardId, mentions: [] }), h.config);
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', true);
    await h.completed();
  });

  it.each(['approve', 'reject'] as const)('requires the matching original approval card for /%s with an explicit ID', async action => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_other', '修改另一份配置', { threadId: 'omt_other', rootId: 'om_other_root' }), h.config);
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    const [other, request] = await vi.waitFor(async () => {
      const records = (await h.interactions()).filter(item => item.kind === 'permission' && item.cardId);
      expect(records).toHaveLength(2);
      return [records.find(item => item.event.messageId === 'om_other')!, records.find(item => item.event.messageId === 'om_task')!];
    });
    const command = `/${action} ${request.id}`;
    await h.coordinator.handle(event('om_no_quote', command), h.config);
    expect([...h.cards.values()].at(-1)?.markdown).toContain('请引用原审批卡');
    await h.coordinator.handle(event('om_wrong_quote', command, { threadId: 'omt_other', rootId: 'om_other_root', parentId: other.cardId }), h.config);
    expect([...h.cards.values()].at(-1)?.markdown).toContain('请引用原审批卡');
    expect(h.resolvePermission).not.toHaveBeenCalled();

    await h.coordinator.handle(event('om_matching_quote', command, { parentId: request.cardId }), h.config);
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', action === 'approve');
    expect((await h.interactions()).find(item => item.id === other.id)?.state).toBe('pending');
    await h.completed();
  });

  it.each([true, false])('counts only unresolved tasks in /status and /tasks (resolved=%s)', async resolvedUnknown => {
    const h = await harness();
    await h.coordinator.handle(event('om_task', '检查报告'), h.config);
    await h.completed();
    const [session] = await h.runtime.listSessions();
    const [original] = await h.runtime.getTasks(session.id);
    const task = { ...original, status: 'reconcile_required' as const };
    vi.spyOn(h.runtime, 'getTask').mockResolvedValue(task);
    vi.spyOn(h.runtime, 'getTasks').mockResolvedValue([task]);
    vi.spyOn(h.runtime, 'getInboxTasks').mockResolvedValue([{ ...task, resolvedUnknown }]);
    await h.coordinator.handle(event('om_status', '/status'), h.config);
    const status = [...h.cards.values()].find(card => card.taskName === '任务状态');
    expect(status.markdown).toContain('**需要核对**：' + (resolvedUnknown ? 0 : 1) + ' 条');
    await h.coordinator.handle(event('om_tasks', '/tasks'), h.config);
    const card = JSON.stringify([...h.cards.values()].find(item => item.taskId === 'om_tasks'));
    expect(card).toContain(resolvedUnknown ? '结果未知' : '需要核对');
    if (resolvedUnknown) expect(card).not.toContain('需要核对');
  });

  it('shows approval blockers in /status, /queue and queue summaries while decisions require the original card', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    await h.coordinator.handle(event('om_task_queued', '再补一份说明'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(request.sessionId)).some(task => task.status === 'queued')).toBe(true));
    await vi.waitFor(() => expect([...h.cards.values()].some(card => JSON.stringify(card).includes('排队 1 条（被审批阻塞）'))).toBe(true), { timeout: 5_000 });

    await h.coordinator.handle(event('om_queue', '/queue'), h.config);
    await vi.waitFor(() => expect([...h.cards.values()].find(card => card.taskName === '待执行指令')?.markdown).toContain('排队 1 条（被审批阻塞）'));
    await h.coordinator.handle(event('om_status', '/status'), h.config);
    await vi.waitFor(() => expect([...h.cards.values()].some(card => card.taskName === '任务状态')).toBe(true));
    const [statusCardId, status] = [...h.cards.entries()].find(([, card]) => card.taskName === '任务状态')!;
    expect(status.markdown).toContain('**待执行指令**：1 条（被审批阻塞）');
    expect(status.markdown).toContain('**被审批阻塞**：当前一轮在等审批');
    expect(status.markdown).toContain('到时仍未处理将自动拒绝');
    expect(status.markdown).toContain('前一轮在等审批，处理完后才会执行。');
    expect(status.markdown).toContain('请回这一轮的原审批卡核对完整内容后处理。');
    expect(JSON.stringify(status.elements ?? [])).not.toContain('dutydeck_workflow');
    const dashboardOrigin = `lark.task_dashboard.${h.config.appId}.${statusCardId}`;
    expect(await h.repos.config.get(dashboardOrigin)).toBeUndefined();
    await h.repos.config.set(dashboardOrigin, JSON.stringify(event('om_old_status', '/status')));

    for (const action of ['approve', 'reject']) {
      const value = { dutydeck_workflow: action, request_id: request.id, generation: request.boot };
      expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: statusCardId, chatId: 'oc_group' })).toMatchObject({ type: 'error', content: '请回原请求卡片处理。' });
    }
    for (const action of ['approve', 'reject']) {
      await h.coordinator.handle(event(`om_status_${action}`, `/${action} ${request.id}`, { parentId: statusCardId }), h.config);
      expect([...h.cards.values()].at(-1)?.markdown).toContain('请引用原审批卡');
    }
    const value = { dutydeck_workflow: 'reject', request_id: request.id, generation: request.boot };
    const original = { messageId: request.cardId, chatId: 'oc_group' };
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: 'om_unregistered', chatId: 'oc_group' })).toMatchObject({ type: 'error' });
    expect(await h.coordinator.handleAction(value, 'ou_bob', original)).toMatchObject({ type: 'error', content: '当前账号无权操作此任务。' });
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect((await h.runtime.getTasks(request.sessionId)).find(task => task.id === request.taskId)?.status).toBe('running');
    expect(await h.coordinator.handleAction(value, 'ou_alice', original)).toMatchObject({ type: 'success', content: '执行端已接受拒绝。' });
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', false);
    await vi.waitFor(async () => {
      const tasks = await h.runtime.getTasks(request.sessionId);
      expect(tasks.find(task => task.id === request.taskId)?.status).toBe('completed');
      expect(tasks.find(task => task.id !== request.taskId)?.status).toBe('running');
    });
  });

  it('uses the original approval card for decisions after a busy status reply', async () => {
    const participation = { mode: async () => 'off', handle: async () => ({ handled: false, enabled: false }), guardBotTurn: async () => undefined, noteHumanMessage: () => undefined,
      taskContext: async () => undefined, instructions: async () => '', describe: async () => undefined,
      triageBusy: async () => ({ kind: 'command', command: '/status', action: 'status', view: 'status' }) } as unknown as LarkGroupParticipation;
    const h = await harness('permission', { participation });
    h.config.busyTriage = true;
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    h.config.busyTriage = false;
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await h.coordinator.handle(event('om_queued', '补充测试'), h.config);
    h.config.busyTriage = true;
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await vi.waitFor(async () => expect((await h.runtime.getTasks((await h.interactions())[0]!.sessionId)).some(task => task.status === 'queued')).toBe(true));
    await h.coordinator.handle(event('om_busy_status', '现在是什么状态'), h.config);
    const [cardId, card] = [...h.cards.entries()].find(([, card]) => card.taskName === '忙时消息')!;
    expect(card.markdown).toContain('**待执行指令**：1 条（被审批阻塞）');
    expect(card.markdown).toContain('请回这一轮的原审批卡核对完整内容后处理。');
    expect(JSON.stringify(card.elements ?? [])).not.toContain('dutydeck_workflow');
    expect(await h.repos.config.get(`lark.task_dashboard.${h.config.appId}.${cardId}`)).toBeUndefined();
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    for (const action of ['approve', 'reject']) {
      const value = { dutydeck_workflow: action, request_id: request.id, generation: request.boot };
      expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: cardId, chatId: 'oc_group' })).toMatchObject({ type: 'error', content: '请回原请求卡片处理。' });
    }
    expect(h.resolvePermission).not.toHaveBeenCalled();
    const value = { dutydeck_workflow: 'approve', request_id: request.id, generation: request.boot };
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: request.cardId, chatId: 'oc_group' })).toMatchObject({ type: 'success', content: '执行端已接受本次批准。' });
    expect(h.resolvePermission).toHaveBeenCalledExactlyOnceWith('native_permission', true);
    await h.completed();
  });

  it('sends the blocked /status summary and the original-card guidance to Feishu', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '修改实现'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    await h.coordinator.handle(event('om_task_queued', '再补一份说明'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(request.sessionId)).some(task => task.status === 'queued')).toBe(true));
    // /status 回执走真实的 LarkCardService，只替换 fetcher：按发往飞书的请求体验收，而不是 service 入参。
    const sent: any[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.includes('/tenant_access_token/')) return json({ code: 0, tenant_access_token: 'token', expire: 7200 });
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return json({ code: 0, data: { message_id: 'om_status_card', chat_id: 'oc_group' } });
    });
    const feishu = createLarkCardService({ LARK_APP_ID: 'cli_status', LARK_APP_SECRET: 'status_secret' }, fetcher as unknown as typeof fetch);
    const deliver = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async (input: any) => input.taskName === '任务状态' ? feishu.reply(input) : deliver(input));
    await h.coordinator.handle(event('om_status', '/status'), h.config);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].url).toMatch(/\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/);
    const elements = JSON.parse(sent[0].body.content).body.elements as any[];
    const texts = JSON.stringify(elements.filter(element => element.tag === 'markdown').map(element => element.content));
    expect(texts).toContain('**Agent**');
    expect(texts).not.toContain('**会话**');
    expect(texts).not.toContain('**执行身份**');
    expect(texts).not.toContain(h.config.workspace);
    expect(texts).toContain('**待执行指令**：1 条（被审批阻塞）');
    expect(texts).toContain('**被审批阻塞**：当前一轮在等审批');
    expect(texts).toContain('请回这一轮的原审批卡核对完整内容后处理。');
    expect(JSON.stringify(elements)).not.toMatch(/dutydeck_workflow|拒绝这条审批/);
  });

  it('rejects revoked members and old cards after coordinator recreation', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '等待批准'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'permission')?.cardId).toBeTruthy());
    const request = (await h.interactions()).find(item => item.kind === 'permission')!;
    h.service.listChatMembers.mockResolvedValue({ items: [], hasMore: false });
    await h.coordinator.handle(event('om_revoked', '/approve', { parentId: request.cardId }), h.config);
    expect(h.resolvePermission).not.toHaveBeenCalled();
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config); await restored.startReconciliation(h.config);
      expect(await restored.handleAction({ dutydeck_workflow: 'approve', request_id: request.id, generation: request.boot }, 'ou_alice', { messageId: request.cardId, chatId: 'oc_group' })).toMatchObject({ type: 'error' });
      expect(h.resolvePermission).not.toHaveBeenCalled();
    } finally { restored.stop(); }
  });

  it('uses each task requester for managed-group cancel and retries with the current operator after restart', async () => {
    const h = await harness('permission', { managedGroup: true });
    await h.coordinator.handle(event('om_alice_task', 'Alice 的任务'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    const alicePermission = (await h.interactions()).find(item => item.kind === 'permission' && item.state === 'pending')!;

    await h.coordinator.handle(event('om_bob_task', 'Bob 的任务', { senderOpenId: 'ou_bob' }), h.config);
    await h.runtime.resolvePermission!(alicePermission.sessionId, alicePermission.nativeId, true);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending' && item.event.senderOpenId === 'ou_bob')).toBe(true));

    const interrupt = vi.spyOn(h.runtime, 'interrupt');
    await h.coordinator.handle(event('om_alice_cancel_bob', '/cancel'), h.config);
    await vi.waitFor(() => expect([...h.cards.values()].some(card => card.taskId === 'om_alice_cancel_bob' && String(card.markdown).includes('只有本轮发起人') && String(card.markdown).includes('部署者可在 Web 停止'))).toBe(true));
    expect(interrupt).not.toHaveBeenCalled();

    await h.coordinator.handle(event('om_bob_cancel_self', '/cancel', { senderOpenId: 'ou_bob' }), h.config);
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
    const [session] = await h.runtime.listSessions();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session!.id)).at(-1)?.status).toBe('interrupted'));

    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await restored.startReconciliation(h.config);
      await restored.handle(event('om_bob_retry', '/retry', { senderOpenId: 'ou_bob' }), h.config);
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(3));
      const tasks = await h.runtime.getTasks(session!.id);
      const retried = tasks.at(-1)!;
      expect((await h.repos.tasks.get!(retried.id))?.executionContext?.actorId).toBe('ou_bob');
      const retryPermission = (await h.interactions()).find(item => item.kind === 'permission' && item.state === 'pending' && item.event.senderOpenId === 'ou_bob');
      expect(retryPermission).toBeDefined();
      await h.runtime.resolvePermission!(retryPermission!.sessionId, retryPermission!.nativeId, true);
      await vi.waitFor(async () => expect((await h.runtime.getTasks(session!.id)).at(-1)?.status).toBe('completed'));
    } finally { restored.stop(); }
  });

  it('requires a retry operator, reloads current config, and dispatches one concurrent card retry', async () => {
    const h = await harness();
    h.send.mockImplementationOnce(() => { throw new Error('synthetic retry failure'); });
    await h.coordinator.handle(event('om_retry_task', '重试这项工作'), h.config);
    await vi.waitFor(() => expect([...h.cards.values()].some(card => card.taskId === 'om_retry_task' && card.state === 'failed')).toBe(true));

    const action = { action: 'retry', task_id: 'om_retry_task' };
    await expect(h.coordinator.handleAction(action)).resolves.toMatchObject({ type: 'warning', content: '缺少操作人身份，无法重试' });
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] }]));
    const outcomes = await Promise.all([
      h.coordinator.handleAction(action, 'ou_bob'),
      h.coordinator.handleAction(action, 'ou_bob')
    ]);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(outcomes.filter(outcome => outcome.type === 'success')).toHaveLength(1);
    const [session] = await h.runtime.listSessions();
    const retried = (await h.runtime.getTasks(session!.id)).at(-1)!;
    expect((await h.repos.tasks.get!(retried.id))?.executionContext?.actorId).toBe('ou_bob');
  });

  it('replays a crash between Runtime acceptance and inbox bookkeeping without dispatching the task again', async () => {
    const h = await harness();
    const compareAndSet = h.repos.config.compareAndSet!.bind(h.repos.config);
    h.repos.config.compareAndSet = async (key, expected, value) => {
      if (key.startsWith('bot_prompt_version/usage/')) throw new Error('crash before usage');
      if (key.includes('lark.inbox.') && JSON.parse(value).state === 'accepted') throw new Error('crash after dispatch');
      if (key.startsWith('lark.context.')) throw new Error('crash before cursor commit');
      return compareAndSet(key, expected, value);
    };
    await h.coordinator.handle(event('om_task', '执行一次'), h.config);
    await h.completed();
    expect(h.send).toHaveBeenCalledOnce();
    expect(await h.repos.config.list!('bot_prompt_version/pending/')).toHaveLength(1);
    h.coordinator.stop(); h.repos.config.compareAndSet = compareAndSet;
    const [updated] = await saveLarkConfig(h.repos.config, undefined, { originalAppId: h.config.appId, preInjectPrompt: '重启后的提示词版本' });
    Object.assign(h.config, updated);
    h.service.listChatMessages.mockResolvedValue({ items: [{ messageId: 'om_late', chatId: 'oc_group', threadId: 'omt_topic', createTime: '2000',
      messageType: 'text', rawContent: JSON.stringify({ text: '停机期间新增的材料' }), sender: { type: 'user' }, mentions: [] }] as any, hasMore: false });
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await vi.waitFor(async () => expect(JSON.parse((await h.repos.config.get('lark.inbox.cli_workflows.om_task'))!).state).toBe('accepted'));
      expect(h.send).toHaveBeenCalledOnce();
      const usages = await h.repos.config.list!('bot_prompt_version/usage/');
      expect(usages).toHaveLength(1);
      expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
      expect(JSON.parse(usages[0]!.value)).toMatchObject({ botPromptVersion: 0, appId: h.config.appId });
      expect((await h.runtime.listSessions())).toHaveLength(1);
      const [session] = await h.runtime.listSessions();
      expect(await h.repos.config.get(`lark.context.cli_workflows.${session!.id}`)).not.toContain('om_late');
      await restored.handle(event('om_after_restart', '继续处理新材料'), h.config);
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
      expect(h.send.mock.calls[1]?.[0]).toContain('停机期间新增的材料');
    } finally { restored.stop(); }
  });

  it('reattaches an accepted waiter after mapping persistence fails without dispatching a second runtime task', async () => {
    const h = await harness('ask');
    const saveMapping = h.repos.channelMappings.save.bind(h.repos.channelMappings);
    const casMapping = h.repos.channelMappings.compareAndSetExtra.bind(h.repos.channelMappings);
    let failRuntimeMapping = true;
    // 存储故障必须挡住两条写路径：协调器对已存在的记录走 compareAndSetExtra（与对账同一把锁），
    // 只挡 save 等于没挡住，这条用例声称的「mapping persistence fails」就不成立。
    h.repos.channelMappings.save = async mapping => {
      if (failRuntimeMapping && JSON.parse(mapping.extra ?? '{}').runtime_task_id) throw new Error('synthetic mapping outage');
      await saveMapping(mapping);
    };
    h.repos.channelMappings.compareAndSetExtra = async (id, expected, extra) => {
      if (failRuntimeMapping && JSON.parse(extra || '{}').runtime_task_id) throw new Error('synthetic mapping outage');
      return casMapping(id, expected, extra);
    };
    await h.coordinator.handle(event('om_task', '等待恢复'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    expect(JSON.parse((await h.repos.config.get('lark.inbox.cli_workflows.om_task'))!)).toMatchObject({ state: 'accepted' });
    const firstAsk = (await h.interactions()).find(item => item.kind === 'ask')!;
    expect(await h.repos.channelMappings.list('lark-card:cli_workflows')).toHaveLength(1);

    h.coordinator.stop();
    failRuntimeMapping = false;
    h.repos.channelMappings.save = saveMapping;
    h.repos.channelMappings.compareAndSetExtra = casMapping;
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'ask' && item.boot !== firstAsk.boot && item.cardId)).toBe(true));
      const freshAsk = (await h.interactions()).find(item => item.kind === 'ask' && item.boot !== firstAsk.boot)!;
      await restored.handle(event('om_after_restart', '方案 A', { parentId: freshAsk.cardId, mentions: [] }), h.config);
      await h.completed();
      expect(h.send).toHaveBeenCalledOnce();
      const [session] = await h.runtime.listSessions();
      expect(await h.runtime.getTasks(session!.id)).toHaveLength(1);
      expect(JSON.parse((await h.repos.config.get('lark.inbox.cli_workflows.om_task'))!)).toMatchObject({ state: 'accepted' });
    } finally { restored.stop(); }
  });

  it('reattaches a live question after listener recreation and answers through a new card', async () => {
    const h = await harness('ask');
    await h.coordinator.handle(event('om_task', '等我回答'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask')?.cardId).toBeTruthy());
    const old = (await h.interactions()).find(item => item.kind === 'ask')!;
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await vi.waitFor(async () => expect((await h.interactions()).find(item => item.kind === 'ask' && item.boot !== old.boot)?.cardId).toBeTruthy());
      const fresh = (await h.interactions()).find(item => item.kind === 'ask' && item.boot !== old.boot)!;
      expect((await h.interactions()).find(item => item.id === old.id)?.state).toBe('expired');
      await restored.handle(event('om_fresh_answer', '继续', { parentId: fresh.cardId, mentions: [] }), h.config);
      await h.completed();
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.broker.get(fresh.nativeId)).toMatchObject({ status: 'answered', answer: '继续' });
    } finally { restored.stop(); }
  });

  it('keeps private task navigation limited to the requester and current group membership', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_task', 'Alice 的目标'), h.config);
    await h.completed();
    await h.coordinator.handle(event('om_bob_task', 'Bob 的目标', { senderOpenId: 'ou_bob' }), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    await h.coordinator.handle(event('om_dm_tasks', '/tasks', { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined }), h.config);
    const dm = JSON.stringify([...h.cards.values()].find(card => card.taskId === 'om_dm_tasks'));
    expect(dm).toContain('第 1/1 页，共 1 项');
    expect(dm).toContain('群任务');
    expect(dm).not.toMatch(/Alice 的目标|Bob 的目标/);
    await h.coordinator.handle(event('om_group_tasks', '/tasks'), h.config);
    const group = JSON.stringify([...h.cards.values()].find(card => card.taskId === 'om_group_tasks'));
    expect(group).toContain('Alice 的目标'); expect(group).toContain('Bob 的目标');
    h.service.listChatMembers.mockResolvedValue({ items: [{ memberId: 'ou_bob' }], hasMore: false });
    await h.coordinator.handle(event('om_revoked_tasks', '/tasks', { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined }), h.config);
    expect(JSON.stringify([...h.cards.values()].find(card => card.taskId === 'om_revoked_tasks'))).toContain('暂无可查看的任务');
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it('restores a failed task with its original attachment/document material and separate user goal', async () => {
    const h = await harness();
    const fileMessageId = `om_workflow_file_${randomUUID()}`;
    h.send.mockImplementationOnce(() => { throw new Error('synthetic execution failure'); });
    h.service.getMessageItems.mockResolvedValueOnce([{ messageId: fileMessageId, chatId: 'oc_group', threadId: 'omt_topic', messageType: 'file',
      rawContent: JSON.stringify({ file_key: 'file_reference', file_name: 'evidence.txt' }), sender: { type: 'user' }, mentions: [] }]);
    const goal = '检查证据 https://team.feishu.cn/docx/spec';
    await h.coordinator.handle(event('om_task', goal, { parentId: fileMessageId }), h.config);
    await vi.waitFor(() => expect([...h.cards.values()].some(card => card.taskId === 'om_task' && card.state === 'failed')).toBe(true));
    expect(h.send.mock.calls[0]?.[0]).toContain('evidence.txt');
    expect(h.send.mock.calls[0]?.[0]).toContain('文档中的明确验收条件');
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await restored.handle(event('om_retry', '/retry'), h.config);
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
      expect(h.send.mock.calls[1]?.[0]).toContain('evidence.txt');
      expect(h.send.mock.calls[1]?.[0]).toContain('文档中的明确验收条件');
      expect(h.service.downloadMessageResourceToFile).toHaveBeenCalledOnce();
      const filePath = /已下载到本地：([^。]+)。/.exec(h.send.mock.calls[0]?.[0] ?? '')?.[1];
      expect(filePath).toBeTruthy();
      expect(await readFile(filePath!, 'utf8')).toBe('ABC');
      expect(h.send.mock.calls[1]?.[0]).toContain(filePath);
      const [session] = await h.runtime.listSessions();
      expect((await h.runtime.getTasks(session!.id)).map(task => task.prompt)).toEqual([goal, goal]);
    } finally { restored.stop(); }
  });

  it('does not add feedback controls when the terminal mapping is saved after result delivery', async () => {
    const h = await harness();
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    const save = h.repos.channelMappings.save.bind(h.repos.channelMappings);
    const cas = h.repos.channelMappings.compareAndSetExtra.bind(h.repos.channelMappings);
    let blocked = false;
    // 终态落库既可能走 save（新建记录），也可能走 compareAndSetExtra（记录已存在）；
    // 两条都要能被卡住，否则这条用例卡不到「结果已送达、映射还没落库」那个窗口。
    h.repos.channelMappings.save = async mapping => {
      if (JSON.parse(mapping.extra ?? '{}').final_delivery_state === 'delivered' && !blocked) { blocked = true; await gate; }
      await save(mapping);
    };
    h.repos.channelMappings.compareAndSetExtra = async (id, expected, extra) => {
      if (JSON.parse(extra || '{}').final_delivery_state === 'delivered' && !blocked) { blocked = true; await gate; }
      return cas(id, expected, extra);
    };
    try {
      await h.coordinator.handle(event('om_task', '生成最终结果'), h.config);
      await vi.waitFor(() => expect(blocked).toBe(true));
      const before = h.cards.get('om_card_2');
      expect(JSON.stringify(before)).toContain('工作已完成');
      expect(JSON.stringify(before)).not.toContain('workflow_accept');
      expect(await h.interactions()).toEqual([]);
      release();
      await h.completed();
      expect(h.cards.get('om_card_2')).toEqual(before);
    } finally { release(); }
  });

  it('keeps a persisted legacy acceptance card actionable after restart when the process card is missing', async () => {
    const h = await harness();
    const update = h.service.update.getMockImplementation()!;
    h.service.update.mockImplementation(async input => {
      if (input.messageId === 'om_card_1' && input.state === 'completed') throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message not found', 502, { upstreamCode: 230030 });
      return update(input);
    });
    await h.coordinator.handle(event('om_task', '生成结果'), h.config);
    await h.completed();
    const record = await seedLegacyResult(h);
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await restored.reconcile(h.config);
      const value = { dutydeck_workflow: 'changes', request_id: record.id, generation: record.boot };
      expect(await restored.handleAction(value, 'ou_bob', { messageId: 'om_card_2', chatId: 'oc_group' })).toMatchObject({ type: 'error' });
      expect(await restored.handleAction(value, 'ou_alice', { messageId: 'om_card_2', chatId: 'oc_group' })).toMatchObject({ type: 'success' });
      await restored.handle(event('om_revision', '增加一个例子', { parentId: 'om_card_2', rootId: 'om_branch', threadId: 'omt_branch' }), h.config);
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
      expect(await h.runtime.listSessions()).toHaveLength(1);
    } finally { restored.stop(); }
  });

  it('keeps the agent host on the result card when acceptance refreshes it in place', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_task', '生成结果'), h.config);
    await h.completed();
    expect(h.cards.get('om_card_2')).toMatchObject({ agentName: 'Mock' });
    const record = await seedLegacyResult(h);
    expect(await h.coordinator.handleAction({ dutydeck_workflow: 'accept', request_id: record.id, generation: record.boot },
      'ou_alice', { messageId: 'om_card_2', chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    // 验收是对结果卡的原地覆盖。这里漏传执行宿主名，卡上的 Claude Code / Codex
    // 就会被服务端兜底名改写，读者再也看不出这轮任务是哪个 CLI 跑的。
    expect(h.service.update).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: 'om_card_2', agentName: 'Mock' }));
    expect(h.cards.get('om_card_2')).toMatchObject({ agentName: 'Mock' });
  });

  it('continues a direct result reply in the same session without creating feedback records', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_task', '生成初稿'), h.config);
    await h.completed();
    await h.coordinator.handle(event('om_direct_revision', '补充一个例子', { parentId: 'om_card_2' }), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect((await h.interactions()).some(item => item.kind === 'result')).toBe(false);
    expect(await h.runtime.listSessions()).toHaveLength(1);
    const [session] = await h.runtime.listSessions();
    const tasks = await h.runtime.getTasks(session!.id);
    expect(tasks.map(task => task.prompt)).toEqual(['生成初稿', '补充一个例子']);
    expect(await h.repos.tasks.get!(tasks[1]!.id)).toMatchObject({ sessionId: session!.id, prompt: '补充一个例子' });
  });

  it('lists a pending plan card under 等你决定 on /tasks with a link back to the topic, without repeating result-acceptance cards already shown on task rows', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_task', '先出计划'), h.config);
    await h.completed();
    const record = { ...await seedLegacyResult(h), kind: 'plan', question: '计划', cardCreatedAt: new Date(Date.now() - 5 * 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() } as LarkInteraction;
    await h.repos.config.set(`lark.interaction.${h.config.appId}.${record.id}`, JSON.stringify(record));
    const [session] = await h.runtime.listSessions();
    const getInboxTasks = vi.spyOn(h.repos.tasks, 'getInboxTasks'), listBySession = vi.spyOn(h.repos.tasks, 'listBySession');
    const getTask = vi.spyOn(h.repos.tasks, 'get');
    await h.coordinator.handle(event('om_tasks', '/tasks'), h.config);
    expect(getInboxTasks).toHaveBeenCalledWith(session!.id);
    expect(getTask).toHaveBeenCalledWith(record.taskId);
    expect(listBySession).not.toHaveBeenCalled();
    const card = JSON.stringify([...h.cards.values()].find(item => item.taskId === 'om_tasks'));
    expect(card).toContain('**等你决定**（1）');
    expect(card).toContain('计划待批准 1');
    expect(card).toContain('已等待 5 分钟');
    expect(card).toContain('client/thread/open');
    // 验收卡已经在任务行上显示「待验收」，等你决定区不重复列。
    await h.repos.config.set(`lark.interaction.${h.config.appId}.${record.id}`, JSON.stringify({ ...record, kind: 'result' }));
    await h.coordinator.handle(event('om_tasks2', '/tasks'), h.config);
    expect(JSON.stringify([...h.cards.values()].find(item => item.taskId === 'om_tasks2'))).not.toContain('等你决定');
  });
});

it.each([false, true])('restores the original waiter with mapping reads failing before restart = %s', async failReads => {
  const h = await harness('ask');
  const channel = 'lark-card:' + h.config.appId;
  const receiptKey = 'lark.inbox.' + h.config.appId + '.om_task';
  const originalGet = h.repos.channelMappings.get.bind(h.repos.channelMappings);
  const reader = vi.spyOn(h.repos.channelMappings, 'get').mockImplementation(async (key, id) => {
    if (failReads && key === channel && id === 'om_task') throw new Error('synthetic mapping read failure');
    return originalGet(key, id);
  });

  await h.coordinator.handle(event('om_task', '等待回答'), h.config);
  const questions = async () => (await h.interactions()).filter(row => row.kind === 'ask' && row.cardId);
  await vi.waitFor(async () => expect(await questions()).toHaveLength(1));
  await vi.waitFor(async () => expect(JSON.parse((await h.repos.config.get(receiptKey))!).state).toBe('accepted'));
  const [oldQuestion] = await questions();
  h.coordinator.stop();
  reader.mockRestore();

  const restored = h.createCoordinator();
  try {
    await restored.initializeWorkflows(h.config);
    await restored.startReconciliation(h.config);
    await restored.reconcile(h.config);
    const newQuestion = async () => (await questions()).find(row => row.boot !== oldQuestion!.boot && row.state === 'pending');
    await vi.waitFor(async () => expect(await newQuestion()).toBeDefined());
    const accepted = JSON.parse((await h.repos.config.get(receiptKey))!);
    expect(JSON.parse((await originalGet(channel, 'om_task'))!.extra!)).toMatchObject({
      runtime_task_id: accepted.taskId, card_message_id: accepted.cardId
    });
    expect((await questions()).find(row => row.id === oldQuestion!.id)?.state).toBe('expired');
    const [session] = await h.runtime.listSessions();
    const tasks = await h.runtime.getTasks(session!.id);
    expect(tasks.map(task => task.status)).toEqual(['running']);
    const question = (await newQuestion())!;
    await restored.handle(event('om_reply', '继续', { parentId: question.cardId, mentions: [] }), h.config);
    await h.completed();
    expect(h.broker.get(question.nativeId)).toMatchObject({ status: 'answered', answer: '继续' });
    expect(h.send).toHaveBeenCalledOnce();
  } finally { restored.stop(); }
});

it.each([
  ['legacy', 'same'], ['current', 'same'], ['legacy', 'prompt'], ['current', 'prompt'],
  ['legacy', 'actor'], ['current', 'actor'], ['current', 'next turn']
] as const)('replays a %s turn with %s identity', async (format, change) => {
  const h = await harness('normal', { participationMode: 'observe' });
  const groupContext = vi.spyOn(h.participation!, 'taskContext').mockResolvedValue({ text: '首次派发的群消息', watermark: '1' });
  const agent = { ...(await h.repos.agents.get('mock'))!, adapterId: 'claude' };
  await h.repos.agents.save(agent);
  await installLarkHook(agent.id, h.config.workspace, agent);
  h.config.riskControlMode = 'enforced';
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
  const original = event('om_task', '原请求');
  const inboxKey = 'lark.inbox.' + h.config.appId + '.' + original.messageId;
  const key = 'lark:' + h.config.appId + ':' + original.messageId + ':1';
  // A historical writer accepts through the positional API, with the same material the bot prepared.
  if (format === 'legacy') vi.spyOn(h.runtime, 'dispatchRequest').mockImplementationOnce((req, material = {}) =>
    h.runtime.dispatch(req.sessionId, req.prompt, req.mode, material.agentPrompt, material.riskPolicy,
      original.senderOpenId, req.key, req.skills, undefined, material.idleCompactHours, material.promptParts, req.options.permissionMode));
  await h.coordinator.handle(original, h.config);
  await h.completed();
  h.coordinator.stop();
  const receipt = JSON.parse((await h.repos.config.get(inboxKey))!);
  const originalId = executionTaskId('runtime', receipt.sessionId, key);
  expect(receipt.taskId).toBe(originalId);
  const accepted = h.repos.execution.getAcceptedTask(originalId)!;
  if (format === 'current') {
    expect(accepted.request?.sourcePayload).toEqual({});
    expect(accepted.input?.executionContext.promptParts?.length).toBeGreaterThan(0);
    await expect(h.runtime.dispatch(receipt.sessionId, '原请求', 'queue', '旧程序重新准备的材料', undefined,
      original.senderOpenId, key)).rejects.toMatchObject({ code: 'TASK_IDEMPOTENCY_CONFLICT' });
    // Previous releases recovered the task with this derived ID on conflict.
    expect((await h.runtime.getTasks(receipt.sessionId)).find(t => t.id === originalId)?.id).toBe(receipt.taskId);
  } else expect(accepted.request?.sourcePayload).toHaveProperty('agentPrompt');
  const policy = accepted.input?.executionContext.riskPolicy;
  expect(policy).toMatchObject({ enabled: true, authorized: true });
  expect(JSON.parse(await readFile(join(h.config.workspace!, '.dutydeck', 'security', 'sessions', receipt.sessionId + '.json'), 'utf8'))).toEqual(policy);
  const usage = await h.repos.config.get('bot_prompt_version/usage/' + originalId);
  expect(usage).toBeTruthy();
  const firstMaterial = h.send.mock.calls[0]![0];
  expect(firstMaterial).toContain('首次派发的群消息');
  groupContext.mockResolvedValue({ text: '重放时更新的材料', watermark: '2' });
  const dispatch = vi.spyOn(h.runtime, 'dispatchRequest');
  dispatch.mockClear();
  if (change === 'prompt') receipt.request.prompt = '被更改的请求';
  if (change === 'actor') receipt.event.senderOpenId = 'ou_bob';
  if (change === 'next turn') receipt.turn++;
  await h.repos.config.set(inboxKey, JSON.stringify({ ...receipt, state: 'received', boot: 'previous', taskId: undefined }));
  const restored = h.createCoordinator();
  try {
    await restored.initializeWorkflows(h.config);
    const read = async () => JSON.parse((await h.repos.config.get(inboxKey))!);
    if (change === 'prompt' || change === 'actor') {
      const error = '这条消息的执行记录对不上，系统没有自动重发。请在网页控制台核对这一轮。';
      await vi.waitFor(async () => expect(await read()).toMatchObject({ state: 'failed', error }));
      await vi.waitFor(() => expect(h.cards.get(receipt.cardId)).toMatchObject({ state: 'failed', markdown: error }));
      expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ appId: h.config.appId, messageId: original.messageId,
        turn: 1, taskId: originalId, mismatch: change }), expect.any(String));
    } else {
      await vi.waitFor(async () => expect(await read()).toMatchObject({ state: 'accepted',
        taskId: executionTaskId('runtime', receipt.sessionId, key.slice(0, -1) + receipt.turn) }));
    }
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(change === 'next turn' ? 2 : 1));
    expect(dispatch).toHaveBeenCalledTimes(change === 'next turn' ? 1 : 0);
    if (change === 'same') expect(groupContext).toHaveBeenCalledTimes(2);
    if (change === 'next turn') expect(h.send.mock.calls[1]![0]).toContain('重放时更新的材料');
    expect(await h.repos.config.get('bot_prompt_version/usage/' + originalId)).toBe(usage);
    expect(accepted.input?.executionContext.agentPrompt).toBe(firstMaterial);
    expect(h.send.mock.calls[0]![0]).not.toContain('重放时更新的材料');
  } finally { restored.stop(); }
});

it.each(['session', 'chat', 'sender', 'task'] as const)('holds the process card for review when the accepted inbox has a different %s', async field => {
  const h = await harness('ask');
  await h.coordinator.handle(event('om_task', '等待回答'), h.config);
  await vi.waitFor(async () => expect((await h.interactions()).some(i => i.kind === 'ask' && i.cardId)).toBe(true));
  h.coordinator.stop();
  const key = 'lark.inbox.' + h.config.appId + '.om_task';
  const stored = JSON.parse((await h.repos.config.get(key))!);
  expect(stored.state).toBe('accepted');
  if (field === 'session') stored.sessionId = 'another_session';
  if (field === 'chat') stored.event.chatId = 'oc_other';
  if (field === 'sender') stored.event.senderOpenId = 'ou_bob';
  if (field === 'task') stored.taskId = 'missing_execution';
  await h.repos.config.set(key, JSON.stringify(stored));
  h.service.update.mockClear();
  const restored = h.createCoordinator();
  try {
    await restored.initializeWorkflows(h.config);
    expect(await restored.startReconciliation(h.config)).toBeGreaterThan(0);
    expect(h.service.update.mock.calls.some(([card]) => card.messageId === stored.cardId)).toBe(false);
    expect((await h.interactions()).filter(i => i.kind === 'ask' && i.state === 'pending')).toEqual([]);
    expect(h.send).toHaveBeenCalledOnce();
  } finally { restored.stop(); }
});

it('rebuilds a live mapping on the next reconciliation after storage recovers', async () => {
  const h = await harness('ask');
  const channel = 'lark-card:' + h.config.appId;
  const get = h.repos.channelMappings.get.bind(h.repos.channelMappings);
  const outage = vi.spyOn(h.repos.channelMappings, 'get').mockImplementation(async (key, id) => {
    if (key === channel && id === 'om_task') throw new Error('read failed');
    return get(key, id);
  });
  await h.coordinator.handle(event('om_task', '等待回答'), h.config);
  await vi.waitFor(async () => expect((await h.interactions()).some(i => i.kind === 'ask' && i.cardId)).toBe(true));
  await h.coordinator.reconcile(h.config);
  expect(await get(channel, 'om_task')).toBeUndefined();
  outage.mockRestore();
  await h.coordinator.reconcile(h.config);
  const receipt = JSON.parse((await h.repos.config.get('lark.inbox.' + h.config.appId + '.om_task'))!);
  expect(JSON.parse((await get(channel, 'om_task'))!.extra!)).toMatchObject({ runtime_task_id: receipt.taskId, card_message_id: receipt.cardId });
  expect(h.send).toHaveBeenCalledOnce();
});

it('creates the missing process card for an accepted queued turn before it starts', async () => {
  const h = await harness();
  h.runtime.setQueueHeld(true);
  const channel = 'lark-card:' + h.config.appId;
  const get = h.repos.channelMappings.get.bind(h.repos.channelMappings);
  const outage = vi.spyOn(h.repos.channelMappings, 'get').mockImplementation(async (key, id) => {
    if (key === channel && id === 'om_task') throw new Error('read failed');
    return get(key, id);
  });
  h.config.silentProgress = true;
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
  await h.coordinator.handle(event('om_task', '等待执行'), h.config);
  const read = async () => JSON.parse((await h.repos.config.get('lark.inbox.' + h.config.appId + '.om_task'))!);
  await vi.waitFor(async () => expect(await read()).toMatchObject({ state: 'accepted' }));
  expect((await read()).cardId).toBeUndefined();
  h.coordinator.stop();
  outage.mockRestore();
  expect(await get(channel, 'om_task')).toBeUndefined();

  h.config.silentProgress = false;
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
  const restored = h.createCoordinator();
  try {
    await restored.initializeWorkflows(h.config);
    await vi.waitFor(async () => {
      const receipt = await read();
      expect(h.cards.get(receipt.cardId)).toMatchObject({ taskId: 'om_task', state: 'queued' });
      expect(JSON.parse((await get(channel, 'om_task'))!.extra!)).toMatchObject({ runtime_task_id: receipt.taskId, card_message_id: receipt.cardId });
    });
    expect(h.send).not.toHaveBeenCalled();
    h.runtime.setQueueHeld(false);
    await h.completed();
    expect(h.send).toHaveBeenCalledOnce();
  } finally { restored.stop(); }
});

it('quarantines a legacy same-text card binding before either terminal shortcut', async () => {
  const answerChunks = ['第一条请求的结果'];
  const h = await harness('normal', { answerChunks });
  await h.coordinator.handle(event('om_task', '相同正文'), h.config);
  await h.completed();
  h.coordinator.stop();
  const channel = 'lark-card:' + h.config.appId;
  const first = (await h.repos.channelMappings.get(channel, 'om_task'))!;
  const saved = JSON.parse(first.extra!);
  answerChunks[0] = '第二条请求的结果';
  const other = await h.runtime.dispatch(first.sessionId, saved.prompt, 'queue', undefined, undefined, 'ou_bob', 'second-request');
  await vi.waitFor(async () => expect((await h.runtime.getTasks(first.sessionId)).find(t => t.id === other.id)?.status).toBe('completed'));
  expect(other.id).not.toBe(saved.runtime_task_id);
  // This historical process card has no delivery receipt.
  const key = 'lark.inbox.cli_workflows.om_task';
  const inbox = JSON.parse((await h.repos.config.get(key))!);
  const cardId = 'om_legacy_card';
  await h.repos.config.set(key, JSON.stringify({ ...inbox, cardId }));
  await h.repos.channelMappings.save({ ...first, extra: JSON.stringify({ ...saved, card_message_id: cardId, runtime_task_id: other.id,
    state: 'running', progress_frozen: false, final_message_id: undefined, final_delivery_state: undefined }) });
  const restored = h.createCoordinator();
  try {
    h.service.reply.mockClear();
    h.service.update.mockClear();
    await restored.startReconciliation(h.config);
    expect(h.service.reply).not.toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_task', cardKind: 'result' }));
    expect(h.service.update).not.toHaveBeenCalledWith(expect.objectContaining({ messageId: cardId }));
    expect(JSON.parse((await h.repos.channelMappings.get(channel, 'om_task'))!.extra!).final_delivery_state).toBeUndefined();
  } finally { restored.stop(); }
});

it('rechecks a transient acceptance read on the same listener before dispatching once', async () => {
  const h = await harness();
  vi.spyOn(h.runtime, 'getAcceptedTask').mockImplementationOnce(() => { throw new Error('ledger busy'); });
  await h.coordinator.receive(event('om_task', '执行一次'), h.config);
  await h.completed();
  await h.coordinator.receive(event('om_task', '执行一次'), h.config);
  expect(h.send).toHaveBeenCalledOnce();
  expect(JSON.parse((await h.repos.config.get('lark.inbox.cli_workflows.om_task'))!)).toMatchObject({ state: 'accepted', duplicateCount: 1 });
});

it('releases an unreadable acceptance with a review notice and no dispatch', async () => {
  const h = await harness();
  const read = vi.spyOn(h.runtime, 'getAcceptedTask').mockImplementation(() => { throw new Error('ledger unavailable'); });
  await h.coordinator.receive(event('om_task', '核对执行记录'), h.config);
  await vi.waitFor(async () => expect(JSON.parse((await h.repos.config.get('lark.inbox.cli_workflows.om_task'))!)).toMatchObject({
    state: 'received', boot: '' }), { timeout: 5_000 });
  expect(read.mock.calls.length).toBeGreaterThan(1);
  expect(h.send).not.toHaveBeenCalled();
  await vi.waitFor(() => expect([...h.cards.values()]).toContainEqual(expect.objectContaining({
    state: 'reconcile_required', markdown: '请求结果未知' })));
  read.mockRestore();
  await h.coordinator.receive(event('om_task', '核对执行记录'), h.config);
  await h.completed();
  expect(h.send).toHaveBeenCalledOnce();
});

it('reattaches by ID even when the agent can no longer log in', async () => {
  const h = await harness('normal', { participationMode: 'observe' });
  await h.coordinator.handle(event('om_task', '接回原任务'), h.config);
  await h.completed();
  h.coordinator.stop();
  const key = 'lark.inbox.cli_workflows.om_task';
  const original = JSON.parse((await h.repos.config.get(key))!);
  await h.repos.config.set(key, JSON.stringify({ ...original, state: 'received', taskId: undefined, boot: 'previous' }));
  vi.spyOn(h.runtime, 'getAgentAvailability').mockReturnValue({ reason: '登录失效', remedy: '重新登录', at: new Date().toISOString() });
  const recheck = vi.spyOn(h.runtime, 'checkAgentAvailability').mockRejectedValue(new Error('login required'));
  vi.spyOn(h.participation!, 'taskContext').mockRejectedValue(new Error('new group material unavailable'));
  const dispatch = vi.spyOn(h.runtime, 'dispatchRequest');
  const restored = h.createCoordinator();
  try {
    await restored.initializeWorkflows(h.config);
    await vi.waitFor(async () => expect(JSON.parse((await h.repos.config.get(key))!)).toMatchObject({ state: 'accepted', taskId: original.taskId }));
    expect(recheck).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledOnce();
  } finally { restored.stop(); }
});
