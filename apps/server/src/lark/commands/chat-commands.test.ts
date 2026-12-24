import { leakedRaw, rawFailures } from '../../platform/group-reason.test-helpers.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { runtimeComponents } from '../../../../../packages/agent-runtime/test-support/components.js';
import { TestLarkCoordinator } from '../coordinator/test-fixture.js';
import { SessionAutomationService } from '../../automation/session-automation.js';
import { MattersService } from '../../work/matters.js';
import { LarkMemoryStore } from '../../memory/store.js';
import { larkMemoryScope } from '../../memory/scope.js';
// 聊天内指挥命令的协调器级回归：/agents、/queue、/steer、/grant、/revoke，
// 以及 /status 的执行身份说明与 /tasks 行内 Agent。
//
// 与 lark/coordinator/ux-p0.test.ts 同样接真实 DutydeckRuntime + SQLite + 真实 LarkGroupManager，
// 只把飞书网络层换成内存桩：这几条命令的价值全在「真的改了运行时/群绑定」，
// 只 mock runtime 的测试证明不了任何事。
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { initGitWorkspace } from '../../../../../tests/support/git-workspace.js';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { buildSessionMarker, claudeProjectDir } from '@dutydeck/pty-driver/support';
import { pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import { permissionOperation, RuntimeError, type AgentConfig } from '@dutydeck/shared';
import { LarkGroupManager } from '../groups/management.js';
import { larkBotsConfigKey, larkExecutionIdentity, type StoredLarkConfig } from '../../bots/config.js';
import { chatFactsKey } from '../../bots/group-facts.js';
import { buildLarkCard } from '../cards/layout.js';
import { LarkServiceError, type LarkChatMessage, type LarkReplyTextInput } from '../api/client.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { computeAgentModelProbeKey, discoverAgentModels } from '../../models/agent-models.js';

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };

// /model、/effort 按 Agent 的模型列表校验；不要在测试里真的探测 ACP。
vi.mock('../../models/agent-models.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../models/agent-models.js')>(),
  discoverAgentModels: vi.fn(async () => ({
    models: [{ id: 'model-a', name: 'A' }, { id: 'model-b', name: 'B' }],
    reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], source: 'acp' as const
  }))
}));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }], ...patch
});

/** `/grant @Bob` 形态的事件：机器人提及之外再带一个真实群成员提及。 */
const mentioning = (id: string, text: string, member: { openId?: string; name: string }, senderOpenId = 'ou_bob'): LarkMessageEvent =>
  event(id, text, { senderOpenId, mentions: [
    { key: '@_user_1', name: 'Dock', openId: 'ou_bot' },
    { key: '@_user_2', name: member.name, ...(member.openId ? { openId: member.openId } : {}), mentionedType: 'user' }
  ] });

async function harness(options: { native?: boolean; answer?: boolean; managedGroup?: boolean; configPatch?: Partial<StoredLarkConfig>; steer?: AgentDriver['steer']; hold?: (prompt: string) => Promise<void> | undefined; reportIdle?: boolean; switching?: { model?: boolean; effort?: boolean }; workspaceRoot?: string; spareModel?: string; permissionPrompt?: string } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-commands-'));
  // 每用例独立内存库；git worktree / claude 会话标记仍写在 cwd 临时目录，不受影响。
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  let release: (() => void) | undefined;
  const gate = new Promise<void>(done => { release = done; });
  const prompts: string[] = [];
  const forks: Array<string | undefined> = [];
  const switched: string[] = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    matterTracking: new MattersService(repos),
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    probe: () => ({ protocol: options.native ? 'pty-cli' : 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit, _exit, _id, context) => {
      forks.push(context.nativeForkSessionId);
      let cancelled = false, sending = false;
      const cancel = () => { cancelled = true; emit({ type: 'completed', data: { stopReason: 'cancelled' } }); };
      const driver: AgentDriver = {
        start: async () => {}, resume: async () => {},
        isStopped: async () => true,
        hasBackgroundWork: () => false,
        stop: async () => cancel(), interrupt: async () => cancel(),
        send: async prompt => {
          prompts.push(prompt);
          cancelled = false;
          sending = true;
          try {
            if (options.permissionPrompt && prompt.includes(options.permissionPrompt)) {
              emit({ type: 'permission_request', data: { id: 'native_permission', title: '修改配置文件', status: 'pending',
                operation: permissionOperation('acp_tool_call', 'edit', {}, [], [{ path: 'config.json' }]),
                options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
            }
            // 第一轮一直挂着，后续消息才会真的排队；释放闸门后所有轮次立刻收口。
            await gate;
            await options.hold?.(prompt);
            if (cancelled) return;
            if (options.answer) emit({ type: 'text', data: { text: '已完成原任务' } });
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          } finally { sending = false; }
        },
        ...(options.permissionPrompt ? { resolvePermission: async (id: string, approved: boolean) => {
          emit({ type: 'permission_request', data: { id, title: '修改配置文件', status: approved ? 'approved' : 'rejected' } });
          return true;
        } } : {}),
        ...(options.steer ? { steer: options.steer } : {}),
        ...(options.switching?.model ? { setModel: async (model: string) => { switched.push(`model:${model}`); } } : {}),
        ...(options.switching?.effort ? { setReasoningEffort: async (effort: string) => { switched.push(`effort:${effort}`); } } : {}),
        // 与真实 ACP 驱动一样报告自己是否空闲：结果未知的一轮要等驱动空闲才能人工处理。
        ...(options.reportIdle ? { isIdle: () => !sending } : {})
      };
      return driver;
    }
  });
  const agents: AgentConfig[] = [
    { id: 'mock', name: 'Mock Agent', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, version: '1.2.3', capabilities: { pause: false, resume: true }, builtin: false },
    { id: 'spare', name: 'Spare Agent', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, model: options.spareModel, capabilities: { pause: false, resume: true }, builtin: false }
  ];
  if (options.native) Object.assign(agents[0]!, { protocol: 'pty-cli', adapterId: 'claude-code', env: { CLAUDE_CONFIG_DIR: join(cwd, 'claude-fixture') }, permissionMode: 'full-trust' });
  await runtime.initialize(agents);
  const steerQueued = vi.fn();
  const realSteer = runtime.steerQueued.bind(runtime);
  runtime.steerQueued = (id, taskId, actorId, ...options) => {
    steerQueued(id, taskId, actorId);
    return realSteer(id, taskId, actorId, ...options);
  };

  const config: StoredLarkConfig = { appId: 'cli_cmd', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false,
    pushIntervalMs: 1_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off', ...options.configPatch };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));

  let nextCard = 0;
  const cards: any[] = [];
  const createCard = async (input: any) => { cards.push(input); return { messageId: `om_card_${++nextCard}` }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard),
    sendText: vi.fn(createCard), getMessageLink: vi.fn(async (id: string) => `https://example.test/message/${id}`),
    uploadFile: vi.fn(async () => 'file_x'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => { cards.push(input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: `reaction_${messageId}` })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessage: vi.fn(async (id: string): Promise<LarkChatMessage> => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '{"text":""}', sender: { type: 'user' }, mentions: [], createTime: '0' })),
    getMessageItems: vi.fn(async () => [] as any[]),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array(), contentType: 'text/plain' })),
    readDocument: vi.fn(async (url: string) => ({ url, title: '', text: '' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let groupManager: LarkGroupManager | undefined;
  if (options.managedGroup) {
    groupManager = new LarkGroupManager(repos, { client: () => ({
      getBotInfo: async () => ({ appName: config.appId, openId: 'ou_bot' }),
      checkApplicationIdentity: async () => ({ verified: true, reportedAppId: config.appId, tenantKey: 'synthetic-tenant' }),
      listChats: async () => ({ items: [{ chatId: 'oc_group', name: '指挥群', chatMode: 'topic' }], hasMore: false }),
      listChatMembers: async () => ({ items: [
        { memberId: 'ou_alice', openId: 'ou_alice', name: 'Alice', memberType: 'user' },
        { memberId: 'ou_bob', openId: 'ou_bob', name: 'Bob', memberType: 'user' }
      ], hasMore: false, securityLimited: false }),
      getUserEmails: async () => []
    }) as any });
    await groupManager.sync(config.appId);
    await groupManager.save(config.appId, 'oc_group', { expectedRevision: 0, patch: {} });
  }
  const memory = config.memoryEnabled ? new LarkMemoryStore(repos.config) : undefined;
  const createCoordinator = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, groupManager, { store: repos.config, ...(memory ? { memory: { store: memory } } : {}) });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => { coordinator.stop(); release?.(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });

  /** 命令回执卡（只读卡片，taskName 是命令自己的标题）。 */
  const receipts = () => cards.filter(card => card.readOnly === true);
  const lastReceipt = () => receipts().at(-1);
  /** 指定标题的那张回执卡（任务终态卡也是只读卡，按标题取才不会拿错）。 */
  const receiptNamed = (taskName: string) => receipts().filter(card => card.taskName === taskName).at(-1);
  const markdownOf = (card: any) => String(card?.markdown ?? '') + JSON.stringify(card?.elements ?? []);
  /** 发给某条指令的结果未知提醒卡（带「重新执行」「标为已完成」「标为失败」的那张）。 */
  const unknownNotices = (taskId: string) => [...service.reply.mock.calls, ...service.send.mock.calls].map(([input]) => input as any)
    .filter(input => input.taskId === taskId && JSON.stringify(input.elements ?? []).includes('unknown_task_notice'));
  /** 给本群下一条指令并等它进入队列（runtime 已经登记了这条任务）。 */
  const dispatch = async (id: string, text: string, senderOpenId = 'ou_alice') => {
    await coordinator.handle(event(id, text, { senderOpenId }), config);
    await vi.waitFor(async () => {
      const [session] = await runtime.listSessions();
      expect((await runtime.getTasks(session!.id)).some(task => task.prompt.includes(text))).toBe(true);
    });
  };
  const sessionId = async () => (await runtime.listSessions())[0]!.id;
  /** 等某条指令真的开跑：只等它出现在队列里的用例，会在「谁在执行」上偶发竞态。 */
  const waitRunning = async (text: string) => vi.waitFor(async () =>
    expect((await runtime.getTasks(await sessionId())).some(task => task.prompt.includes(text) && task.status === 'running')).toBe(true));
  return { forks, switched, agents, repos, runtime, config, coordinator, createCoordinator, service, cards, log, groupManager, steerQueued, prompts, memory,
    receipts, lastReceipt, receiptNamed, markdownOf, unknownNotices, dispatch, sessionId, waitRunning, cwd, release: () => release?.() };
}

describe('/agents 列出本机可用 Agent', () => {
  it('列出 id、显示名、可探测到的版本，并标出本机器人当前默认', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_agents', '/agents'), h.config);
    const text = h.markdownOf(h.lastReceipt());
    expect(text).toContain('Mock Agent');
    expect(text).toContain('mock');
    expect(text).toContain('1.2.3');
    expect(text).toContain('Spare Agent');
    // 探测不到版本时如实说明，不编一个版本号。
    expect(text).toContain('版本未探测到');
    expect(text).toMatch(/Mock Agent[\s\S]*当前默认/);
    expect(text).not.toMatch(/Spare Agent[^\n]*当前默认/);
  });
});

describe('/agents 开新话题复核', () => {
  async function card(send: Awaited<ReturnType<typeof harness>>['service']['reply'], title: string, chatId: string) {
    const index = send.mock.calls.findLastIndex(([input]) => input.taskName === title);
    expect(index).toBeGreaterThanOrEqual(0);
    return { input: send.mock.calls[index]![0], context: { ...(await send.mock.results[index]!.value), chatId } };
  }
  async function confirmCard(h: Awaited<ReturnType<typeof harness>>, place: Partial<LarkMessageEvent> = {}) {
    const chatId = place.chatId ?? 'oc_group';
    await h.coordinator.handle(event('om_agents_review', '/agents', place), h.config);
    const entry = await card(place.chatType === 'p2p' ? h.service.send : h.service.reply, '本机可用 Agent', chatId);
    const value = entry.input.elements.find((element: any) => element.behaviors?.[0]?.value?.agentId === 'spare').behaviors[0].value;
    expect(await h.coordinator.handleAction(value, 'ou_bob', entry.context)).toMatchObject({ type: 'warning' });
    expect(await h.coordinator.handleAction(value, 'ou_alice', { ...entry.context, chatId: 'oc_other' })).toMatchObject({ type: 'warning' });
    expect(await h.coordinator.handleAction(value, 'ou_alice', entry.context)).toMatchObject({ type: 'success' });
    const preview = await card(h.service.reply, '开新话题复核', chatId);
    const confirm = preview.input.elements.find((element: any) => element.tag === 'button').behaviors[0].value;
    expect(h.service.sendText).not.toHaveBeenCalled();
    return { ...preview, confirm };
  }

  it.each([
    { command: '/agents', chatType: 'group', sameRoot: true },
    { command: '/agents', chatType: 'group', sameRoot: false },
    { command: '/fork', chatType: 'group', sameRoot: true },
    { command: '/agents', chatType: 'p2p', sameRoot: true },
    { command: '/agents', chatType: 'p2p', sameRoot: false },
    { command: '/fork', chatType: 'p2p', sameRoot: true },
    { command: '普通任务', chatType: 'p2p', sameRoot: true }
  ])('$chatType $command 首轮用飞书真实话题验证旁问、审批跳转与结果去向（同根=$sameRoot）', async ({ command, chatType, sameRoot }) => {
    const review = command === '/agents';
    const fork = review || command === '/fork';
    const group = chatType === 'group';
    const matches = sameRoot && fork;
    const goal = '核对配置文件';
    const sourceId = 'om_source';
    const place = group ? {} : { chatId: 'oc_private', chatType, rootId: sourceId, threadId: 'omt_dm', mentions: [] };
    const h = await harness({ answer: true, reportIdle: true, spareModel: 'model-b',
      configPatch: { highRiskAllowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], ...(!group ? { p2pMode: fork ? 'thread' : 'chat' } : {}) },
      permissionPrompt: review ? '独立复核交接材料' : goal });
    const sourcePlace = !group && fork ? { ...place, rootId: undefined, threadId: undefined } : place;
    await h.coordinator.handle(event(sourceId, fork ? '保持源任务' : goal, sourcePlace), h.config);
    await vi.waitFor(async () => expect(await h.coordinator.parts.core.inbox.lookup(h.config.appId, sourceId)).toMatchObject({ state: 'accepted' }));
    if (review) {
      const preview = await confirmCard(h, place);
      expect(await h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context)).toMatchObject({ type: 'success' });
    } else if (fork) {
      await h.coordinator.handle(event('om_fork', `/fork --workspace shared -- ${goal}`, place), h.config);
    }
    if (fork) await vi.waitFor(() => expect(h.receiptNamed('已开分身')).toBeDefined());
    const seedId = fork ? (await h.service.sendText.mock.results[0]!.value).messageId : sourceId;
    const seeded = await h.coordinator.parts.core.inbox.lookup(h.config.appId, seedId);
    expect(seeded).toMatchObject({ state: 'accepted',
      ...(fork ? { lineage: { relation: 'fork' }, request: { scopeId: `thread:${seedId}` } } : { request: { scopeId: 'p2p' } }) });
    const processId = seeded!.cardId!;
    const getApproval = async (coordinator: typeof h.coordinator) => vi.waitFor(async () => {
      const approval = (await coordinator.parts.core.workflows.list(h.config.appId))
        .find(item => item.kind === 'permission' && item.event.messageId === seedId && item.state === 'pending' && item.cardId);
      expect(approval, coordinator === h.coordinator ? '重启前的审批卡' : '重启后的审批卡').toBeDefined();
      return approval!;
    });
    await getApproval(h.coordinator);
    h.coordinator.stop();
    const restarted = h.createCoordinator();
    cleanups.push(() => restarted.stop());
    await restarted.initializeWorkflows(h.config);
    const approval = await getApproval(restarted);

    const topic = { rootId: sameRoot ? seedId : 'om_different_root', threadId: 'omt_fork_topic' };
    const query = event('om_side', group ? '@_user_1 /btw 还有多少' : '/btw 还有多少', { ...place, ...topic });
    h.service.getMessage.mockImplementation(async messageId => ({
      messageId, chatId: query.chatId, ...topic, messageType: messageId === query.messageId ? 'text' : 'interactive',
      createTime: '0', rawContent: messageId === query.messageId ? query.content : '',
      sender: messageId === query.messageId ? { type: 'user', id: query.senderOpenId } : { type: 'app', id: h.config.appId },
      mentions: []
    }));
    const replyText = vi.fn(async (input: LarkReplyTextInput) => {
      await input.beforeSend?.();
      return { messageId: 'om_side_reply' };
    });
    Object.assign(h.service, { replyText });
    await restarted.handle(query, h.config);
    expect(replyText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messageId: query.messageId, replyInThread: true, text: expect.stringContaining(matches ? '当前会话有 0 项排队' : '无法确认你发起的当前轮次')
    }));
    expect(await h.runtime.getTasks(seeded!.sessionId!)).toHaveLength(1);

    const dashboard = event('om_dashboard', '/tasks', { chatId: 'oc_private', chatType: 'p2p', rootId: undefined, threadId: undefined, mentions: [] });
    await restarted.handle(dashboard, h.config);
    const index = h.service.send.mock.calls.findIndex(([input]) => input.taskId === dashboard.messageId);
    expect(index).toBeGreaterThanOrEqual(0);
    const dashboardId = (await h.service.send.mock.results[index]!.value).messageId;
    const context = { messageId: dashboardId, chatId: dashboard.chatId };
    const rendered = () => buildLarkCard(h.service.update.mock.calls.filter(([input]) => input.messageId === dashboardId).at(-1)![0]);
    expect(await restarted.handleAction({ dutydeck_task_dashboard: 'page', view: 'pending', page: 1 }, 'ou_alice', context)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(JSON.stringify(rendered())).toContain(approval.id));
    h.service.getMessageLink.mockResolvedValueOnce('https://applink.feishu.cn/example/approval');
    expect(await restarted.handleAction({ dutydeck_task_dashboard: 'open', view: 'pending', page: 1, request_id: approval.id }, 'ou_alice', context)).toMatchObject({ type: 'success' });
    const linkLabel = matches ? '打开原请求卡片' : group ? '打开原群' : fork ? '回原私聊' : '回原话题';
    await vi.waitFor(() => expect(JSON.stringify(rendered())).toContain(linkLabel));
    expect(h.service.getMessageLink.mock.calls.some(([id]) => id === approval.cardId)).toBe(matches);
    if (!fork) expect(JSON.stringify(rendered())).toContain('open_thread_id=omt_dm');

    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => {
      if (input.cardKind === 'result' && input.taskId === seedId && input.messageId === seedId) {
        throw new LarkServiceError('LARK_OPENAPI_ERROR', 'not visible', 502, { upstreamCode: 230050, upstreamHttpStatus: 400 });
      }
      return reply(input);
    });
    expect(await restarted.handleAction({ dutydeck_workflow: 'approve', request_id: approval.id, generation: approval.boot },
      'ou_alice', { messageId: approval.cardId, chatId: query.chatId })).toMatchObject({ type: 'success' });
    h.release();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(seeded!.sessionId!))[0]?.status).toBe('completed'));
    await restarted.reconcile(h.config);
    const results = ([input]: [any]) => input.cardKind === 'result' && input.taskId === seedId;
    await vi.waitFor(() => expect(h.service.reply.mock.calls.filter(results).map(([input]) => input.messageId))
      .toEqual(group ? matches ? [seedId, processId] : [seedId] : []));
    expect(h.service.send.mock.calls.filter(results)).toHaveLength(group && matches ? 0 : 1);
  });

  it('确认后换 Agent 和模型，重复点击只建一次话题，原执行、排队和计划完整保留', async () => {
    const holding = deferred();
    const h = await harness({ answer: true, reportIdle: true, spareModel: 'model-b', configPatch: { defaultModel: 'model-a', memoryEnabled: true },
      hold: prompt => prompt.includes('保持源任务运行') && !prompt.includes('独立复核交接材料') ? holding.promise : undefined });
    cleanups.push(() => holding.resolve());
    const otherGroupMemory = '示例业务系统的另一群共享记忆';
    // 已确认是内部群，才看得到其他群的共享记忆。
    await h.repos.config.set(chatFactsKey(h.config.appId, 'oc_group'), JSON.stringify({ external: false, observedAt: new Date().toISOString() }));
    await h.memory!.add(larkMemoryScope(h.config.appId, 'oc_other_group', 'group'), { content: otherGroupMemory, source: 'user', topic: 'conventions', chatId: 'oc_other_group' });
    h.release();
    await h.dispatch('om_previous', '原始任务背景');
    const source = await h.sessionId();
    await vi.waitFor(async () => {
      expect((await h.runtime.getTasks(source))[0]?.status).toBe('completed');
      const mappings = await h.repos.channelMappings.list(`lark-card:${h.config.appId}`);
      expect(mappings.some(mapping => /"final_delivery_state":"delivered"/.test(mapping.extra ?? ''))).toBe(true);
    });
    await h.dispatch('om_active', '保持源任务运行');
    await h.waitRunning('保持源任务运行');
    expect(h.prompts.some(prompt => prompt.includes(otherGroupMemory))).toBe(true);
    await h.dispatch('om_source_queue', '留在源话题的排队内容', 'ou_bob');
    const sourceTasks = await h.runtime.getTasks(source);
    const automation = new SessionAutomationService({ runtime: h.runtime, repositories: h.repos, authorize: async () => true });
    cleanups.push(() => automation.close());
    const schedule = await automation.createSchedule(source, {
      name: '保留计划', prompt: '定期核对', trigger: { kind: 'interval', everySeconds: 3600, anchorAt: new Date().toISOString() },
      timezone: 'UTC', dstPolicy: { gap: 'skip', overlap: 'first' }, condition: { kind: 'always' }
    }, 'ou_alice');
    const enabled = await automation.updateSchedule(source, schedule.id, { expectedRevision: schedule.revision, enabled: true }, 'ou_alice');
    const preview = await confirmCard(h);
    const text = JSON.stringify(buildLarkCard(preview.input));
    expect(text).toContain('Spare Agent');
    expect(text).toContain('model-b');
    expect(text).toContain('已送达结果');
    expect(text).toContain('共享工作区');
    expect(text).toContain('额外模型用量');
    expect(text).not.toContain(h.cwd);

    const clicks = await Promise.all([
      h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context),
      h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context)
    ]);
    expect(clicks.filter(click => click.type === 'success')).toHaveLength(1);
    await vi.waitFor(() => expect(h.receiptNamed('已开分身')).toBeDefined());
    const children = (await h.runtime.listSessions()).filter(session => session.id !== source);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ agentId: 'spare', model: 'model-b', workspaceMode: 'shared' });
    expect(children[0]!.sourceId).toMatch(/:group:thread:om_card_/);
    expect((await h.runtime.getTasks(source)).map(task => ({ ...task, updatedAt: undefined }))).toEqual(sourceTasks.map(task => ({ ...task, updatedAt: undefined })));
    expect(await automation.getScheduleDefinition(source, schedule.id, 'ou_alice')).toEqual(enabled);

    const restarted = h.createCoordinator();
    await restarted.initializeWorkflows(h.config);
    try {
      expect(await restarted.handleAction(preview.confirm, 'ou_alice', preview.context)).toMatchObject({ type: 'warning', content: expect.stringContaining('已受理') });
      expect(h.service.sendText).toHaveBeenCalledTimes(1);
    } finally { restarted.stop(); }
    holding.resolve();
    await vi.waitFor(() => expect(h.prompts.find(prompt => prompt.includes('独立复核交接材料'))).toContain('已完成原任务'));
    const reviewPrompt = h.prompts.find(prompt => prompt.includes('独立复核交接材料'));
    expect(reviewPrompt).not.toContain('留在源话题的排队内容');
    expect(reviewPrompt).not.toContain(otherGroupMemory);
  });

  it.each(['revoked', 'missing-agent', 'changed-model'] as const)('确认时重新核对权限和目标 (%s)', async change => {
    const h = await harness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] } });
    await h.dispatch('om_source_review', '保留源任务');
    await h.waitRunning('保留源任务');
    const source = await h.sessionId();
    const preview = await confirmCard(h);
    if (change === 'revoked') await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] }]));
    else {
      const agents = await h.runtime.listAgents();
      vi.spyOn(h.runtime, 'listAgents').mockResolvedValue(change === 'missing-agent' ? agents.filter(agent => agent.id !== 'spare') :
        agents.map(agent => agent.id === 'spare' ? { ...agent, model: 'model-updated' } : agent));
    }
    expect(await h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context)).toMatchObject({ type: 'warning' });
    expect(h.service.sendText).not.toHaveBeenCalled();
    expect((await h.runtime.listSessions()).map(session => session.id)).toEqual([source]);
    expect((await h.runtime.getTasks(source))[0]?.status).toBe('running');
  });

  it('读取材料期间撤权时不创建新话题', async () => {
    const h = await harness();
    await h.dispatch('om_source_review', '保留源任务');
    const preview = await confirmCard(h);
    const entered = deferred();
    const gate = deferred();
    const original = h.coordinator.parts.routing.newSessionHandoff.bind(h.coordinator.parts.routing);
    vi.spyOn(h.coordinator.parts.routing, 'newSessionHandoff').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await gate.promise;
      return original(...args);
    });
    expect(await h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context)).toMatchObject({ type: 'success' });
    await entered.promise;
    try {
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] }]));
    } finally { gate.resolve(); }
    await vi.waitFor(() => expect(h.receiptNamed('复核未能确认启动')).toBeDefined());
    expect(h.service.sendText).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toHaveLength(1);
  });

  it('首张进度卡发送期间撤回群权限，已经创建的话题也不会收到复核材料', async () => {
    const h = await harness({ managedGroup: true, spareModel: 'model-b',
      configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] } });
    const manager = h.groupManager!;
    const { appId } = h.config;
    const alice = (await manager.members(appId, 'oc_group')).members.find(member => member.openId === 'ou_alice')!;
    const owner = (await manager.owner(appId))!;
    const binding = (await h.repos.groupBindings.getByNaturalKey(owner.channelBotId, 'oc_group'))!;
    await h.repos.roleAssignments.create({ id: 'review_admin', channelBotId: owner.channelBotId, groupBindingId: binding.id,
      principalId: alice.principalId, role: 'admin', operateScope: 'none' });
    await h.dispatch('om_source_review', '包含源材料的运行中任务');
    await h.waitRunning('包含源材料的运行中任务');
    const source = await h.sessionId();
    const [sourceTask] = await h.runtime.getTasks(source);
    const preview = await confirmCard(h);
    const entered = deferred(), gate = deferred();
    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => {
      if (input.cardKind === 'process' && input.sessionId !== source) { entered.resolve(); await gate.promise; }
      return reply(input);
    });
    expect(await h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context)).toMatchObject({ type: 'success' });
    await entered.promise;
    const access = (await manager.groupAccess(h.config.appId, 'oc_group'))!;
    try {
      expect((await manager.authorize(h.config.appId, 'oc_group', 'ou_alice', 'task.view_result', source))?.allowed).toBe(true);
      await manager.save(h.config.appId, 'oc_group', { expectedRevision: access.revision, patch: { accessOverride: { mode: 'disabled', principalIds: [] } } });
      expect((await manager.authorize(h.config.appId, 'oc_group', 'ou_alice', 'task.view_result', source))?.allowed).toBe(false);
    } finally { gate.resolve(); }
    await vi.waitFor(() => expect(h.markdownOf(h.receiptNamed('复核未执行'))).toContain('回源话题发送 /agents 重新确认'));
    const [{ id: child }] = (await h.runtime.listSessions()).filter(session => session.id !== source);
    expect(await h.runtime.getTasks(child)).toEqual([]);
    expect(h.prompts.some(prompt => prompt.includes('独立复核交接材料'))).toBe(false);
    expect((await h.runtime.getTasks(source))[0]).toMatchObject({ id: sourceTask!.id, status: 'running' });
  });

  it.each(['restart-changed', 'restart-unchanged', 'restart-owner-changed', 'restart-legacy', 'retry-changed'] as const)('首卡未送达后的恢复仍绑定来源和确认模型 (%s)', async scenario => {
    const h = await harness({ spareModel: 'model-b' });
    await h.dispatch('om_source_review', '保留源任务和交接材料');
    const source = await h.sessionId();
    const [sourceTask] = await h.runtime.getTasks(source);
    await vi.waitFor(async () => expect((await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_source_review'))?.extra).toContain(sourceTask!.id));
    const preview = await confirmCard(h);
    expect(h.markdownOf(preview.input)).toContain('model-b');
    const storedPreview = JSON.parse((await h.repos.config.get(`lark.fork_review.${h.config.appId}.${preview.context.messageId}`))!).preview;
    expect(storedPreview.revision).toMatch(/^[a-f0-9]{64}$/);
    const reply = h.service.reply.getMockImplementation()!;
    let failed = false;
    h.service.reply.mockImplementation(async input => {
      if (!failed && input.cardKind === 'process' && input.sessionId !== source) {
        failed = true;
        throw new LarkServiceError('SYNTHETIC_CARD_OUTAGE', 'temporary progress card failure', 503);
      }
      return reply(input);
    });
    const inProcess = scenario === 'retry-changed';
    if (inProcess) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const recovering = inProcess ? h.coordinator : h.createCoordinator();
    try {
      expect(await h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context)).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(h.service.sendText).toHaveBeenCalledTimes(1));
      const { messageId } = await h.service.sendText.mock.results[0]!.value;
      const lookup = () => recovering.parts.core.inbox.lookup(h.config.appId, messageId);
      await vi.waitFor(async () => expect(await lookup()).toMatchObject({
        boot: '', state: 'received', sessionId: expect.any(String), lineage: { sessionId: source, review: {
          actorId: 'ou_alice', sourceTaskId: sourceTask!.id, agentId: 'spare', revision: storedPreview.revision, permissionMode: 'ask'
        } }, request: { launchOptions: { model: 'model-b' }, materialPrompt: expect.stringContaining('独立复核交接材料') }
      }));
      const { sessionId: child } = (await lookup())!;
      expect(failed).toBe(true);
      expect(await h.runtime.getTasks(child!)).toEqual([]);

      if (!inProcess) h.coordinator.stop();
      if (scenario === 'restart-legacy') {
        const record = (await lookup())!;
        await h.repos.config.set(`lark.inbox.${h.config.appId}.${messageId}`, JSON.stringify({
          ...record, lineage: { ...record.lineage, review: true }
        }));
      }
      if (scenario === 'restart-owner-changed') {
        const mapping = (await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_source_review'))!;
        await h.repos.channelMappings.save({ ...mapping, extra: JSON.stringify({ ...JSON.parse(mapping.extra!), sender_open_id: 'ou_bob' }) });
      }
      if (scenario === 'restart-changed' || scenario === 'retry-changed') {
        await h.repos.agents.save({ ...h.agents[1]!, model: 'model-c' });
        expect((await h.runtime.listAgents()).find(agent => agent.id === 'spare')?.model).toBe('model-c');
      }
      if (inProcess) await vi.advanceTimersByTimeAsync(30_000);
      else await recovering.initializeWorkflows(h.config);

      if (scenario === 'restart-unchanged') {
        await vi.waitFor(async () => expect(await lookup()).toMatchObject({ state: 'accepted', taskId: expect.any(String) }));
        const [task] = await h.runtime.getTasks(child!);
        expect(h.runtime.getAcceptedTask(task!.id)?.request).toMatchObject({ options: { model: 'model-b', permissionMode: 'ask' } });
        await vi.waitFor(() => expect(h.prompts.some(prompt => prompt.includes('独立复核交接材料'))).toBe(true));
      } else {
        await vi.waitFor(async () => expect(await lookup()).toMatchObject({ state: 'failed', error: expect.stringContaining('/agents 重新确认') }));
        expect(await h.runtime.getTasks(child!)).toEqual([]);
        expect(h.prompts.some(prompt => prompt.includes('独立复核交接材料'))).toBe(false);
      }
      expect((await h.runtime.getTasks(source))[0]).toMatchObject({ id: sourceTask!.id, status: 'running' });
    } finally {
      if (!inProcess) recovering.stop();
      else vi.useRealTimers();
    }
  });

  it('新话题首次启动失败保留源执行，整段私聊没有复核按钮', async () => {
    const h = await harness();
    await promisify(execFile)('git', ['init', '-q', '--template=', h.cwd]);
    await h.dispatch('om_source_review', '仍在运行的源任务');
    const source = await h.sessionId();
    const preview = await confirmCard(h);
    expect(JSON.stringify(preview.input.elements)).toContain('独立工作区');
    expect(await h.coordinator.handleAction(preview.confirm, 'ou_alice', preview.context)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(h.receiptNamed('分身未启动')).toBeDefined());
    expect((await h.runtime.getTasks(source))[0]?.status).toBe('running');
    // 留下准备失败的会话会挡住同一仓库后面的任务。
    expect((await h.runtime.listSessions()).map(session => session.id)).toEqual([source]);

    const dm = { chatType: 'p2p', chatId: 'oc_private', threadId: undefined, rootId: undefined, mentions: [] };
    await h.coordinator.handle(event('om_private_task', '整段私聊任务', dm), h.config);
    await vi.waitFor(async () => expect((await h.runtime.listSessions()).some(session => session.sourceId === `${h.config.appId}:oc_private:p2p`)).toBe(true));
    await h.coordinator.handle(event('om_private_agents', '/agents', dm), h.config);
    expect(h.markdownOf(h.receiptNamed('本机可用 Agent'))).toContain('Spare Agent');
    expect(h.markdownOf(h.receiptNamed('本机可用 Agent'))).not.toContain('dutydeck_fork_review');
  });
});

describe('/status 按聊天受众展示任务状态', () => {
  const dm = { chatType: 'p2p', chatId: 'oc_private', threadId: undefined, rootId: undefined, mentions: [] };
  it('回执里出现部署这台服务的系统账号与它带来的访问面', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_task', '第一件事', dm), h.config);
    await h.waitRunning('第一件事');
    await h.coordinator.handle(event('om_status', '/status', dm), h.config);
    const text = h.markdownOf(h.lastReceipt());
    expect(text).toContain('执行身份');
    expect(text).toContain(userInfo().username);
    expect(text).toContain('凭据');
  });

  it('独立 worktree 会话写明基于哪个工作区，不把 worktree 目录当成和配置不一致', async () => {
    const worktrees = await mkdtemp(join(tmpdir(), 'dutydeck-lark-worktrees-'));
    cleanups.push(() => rm(worktrees, { recursive: true, force: true }));
    const h = await harness({ workspaceRoot: worktrees });
    await promisify(execFile)('git', ['init', '-q', '--template=', h.cwd]);
    await promisify(execFile)('git', ['-C', h.cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture']);
    await h.coordinator.handle(event('om_task', '/new --workspace worktree -- 独立任务', dm), h.config);
    // 新建 worktree 要跑 git，比普通任务入队慢。
    await vi.waitFor(async () => expect((await h.runtime.getTasks(await h.sessionId())).some(task => task.prompt.includes('独立任务'))).toBe(true), { timeout: 10_000 });
    const session = (await h.runtime.getSession(await h.sessionId()))!;
    expect(session.workspaceMode).toBe('worktree');
    expect(session.cwd).not.toBe(h.cwd);
    await h.coordinator.handle(event('om_status', '/status', dm), h.config);
    const text = h.markdownOf(h.receiptNamed('任务状态'));
    expect(text).toContain(`**工作区**：${session.cwd}（独立 worktree，基于 ${h.cwd}）`);
    expect(text).not.toContain('配置的工作区');

    // 机器人工作区之后真的改了，按 worktree 的源目录比较，照样提示下一个新会话用哪个目录。
    const moved = await mkdtemp(join(tmpdir(), 'dutydeck-lark-moved-'));
    cleanups.push(() => rm(moved, { recursive: true, force: true }));
    const movedConfig = { ...h.config, workspace: moved };
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([movedConfig]));
    await h.coordinator.handle(event('om_status_moved', '/status', dm), movedConfig);
    const movedText = h.markdownOf(h.receiptNamed('任务状态'));
    expect(movedText).toContain(`**工作区**：${session.cwd}（独立 worktree，基于 ${h.cwd}）`);
    expect(movedText).toContain(`**配置的工作区**：${moved}（下一个新会话生效）`);
  });

  it('群里的普通成员和管理员看到相同的独立工作区显示名，不含目录或宿主身份', async () => {
    const worktrees = await mkdtemp(join(tmpdir(), 'dutydeck-lark-worktrees-'));
    cleanups.push(() => rm(worktrees, { recursive: true, force: true }));
    const h = await harness({ workspaceRoot: worktrees, configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }],
      highRiskAllowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] } });
    h.config.workspaceAliases = { '项目示例': h.cwd };
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await promisify(execFile)('git', ['init', '-q', '--template=', h.cwd]);
    await promisify(execFile)('git', ['-C', h.cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture']);
    await h.coordinator.handle(event('om_task', '/new --workspace worktree -- 独立任务'), h.config);
    await h.waitRunning('独立任务');
    const session = (await h.runtime.getSession(await h.sessionId()))!;
    expect(session.workspaceMode).toBe('worktree');
    for (const actor of ['ou_alice', 'ou_bob']) {
      await h.coordinator.handle(event(`om_status_${actor}`, '/status', { senderOpenId: actor }), h.config);
      const text = JSON.stringify(buildLarkCard(h.receiptNamed('任务状态')));
      expect(text).toContain('**工作区**：项目示例（独立工作区）');
      expect(text).toContain('**Agent**：mock');
      expect(text).toContain('部署环境的访问权限');
      expect(text).not.toContain(session.cwd);
      expect(text).not.toContain(h.cwd);
      expect(text).not.toContain(larkExecutionIdentity());
    }
  });

  it('未建会话和状态读取失败均不向群发目录，回复回退也一样', async () => {
    const h = await harness();
    h.config.workspaceAliases = { '/synthetic/unsafe-alias': h.cwd };
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    h.service.reply.mockRejectedValueOnce(new LarkServiceError('LARK_OPENAPI_ERROR', '原消息不可见', 502, { upstreamCode: 230011, upstreamHttpStatus: 400 }));
    await h.coordinator.handle(event('om_empty_status', '/status'), h.config);
    expect(h.service.send).toHaveBeenCalled();
    const empty = JSON.stringify(buildLarkCard(h.receiptNamed('任务状态')));
    expect(empty).toContain('当前工作区');
    expect(empty).toContain('不在已有任务话题');
    expect(empty).not.toContain(h.cwd);
    expect(empty).not.toContain('unsafe-alias');
    expect(empty).not.toContain(larkExecutionIdentity());

    await h.dispatch('om_source', '原话题任务');
    const sessionId = await h.sessionId();
    const realSession = h.runtime.getSession.bind(h.runtime);
    vi.spyOn(h.runtime, 'getSession').mockImplementation(async id => {
      if (id === sessionId) throw new Error(`failed for ${larkExecutionIdentity()} at ${h.cwd}`);
      return realSession(id);
    });
    await h.coordinator.handle(event('om_error_status', '/status'), h.config);
    const failed = JSON.stringify(buildLarkCard(h.lastReceipt()));
    expect(failed).toMatch(/读取失败|暂时无法读取任务状态/);
    expect(failed).not.toContain(h.cwd);
    expect(failed).not.toContain(larkExecutionIdentity());
  });
});

describe('/queue 查看与操作待执行指令', () => {
  it('列出排队项，按编号取消，按编号提到队首', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await h.dispatch('om_2', '第二件事');
    // 换一个发起人：同一人紧接着连发的两条会并成一条排队，这里要的是两条独立的排队项。
    await h.dispatch('om_3', '第三件事', 'ou_bob');
    const session = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session)).filter(task => task.status === 'queued')).toHaveLength(2));

    await h.coordinator.handle(event('om_q1', '/queue'), h.config);
    const listed = h.markdownOf(h.lastReceipt());
    expect(listed).toContain('排队 2 条');
    expect(listed).toContain('第二件事');
    expect(listed).toContain('第三件事');

    // 编号对应提升前的队列：提到队首会中断当前这一轮，被提的那条随即开跑、离开排队列表，提升后再读编号就对不上了。
    const queuedIds = (await h.runtime.getTasks(session)).filter(task => task.status === 'queued').map(task => task.id);
    await h.coordinator.handle(event('om_q2', '/queue top 2'), h.config);
    expect(h.steerQueued).toHaveBeenCalledWith(session, queuedIds[1], 'ou_alice');

    await h.coordinator.handle(event('om_q3', '/queue cancel 1'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session)).find(task => task.id === queuedIds[0])?.status).toBe('cancelled'));

    await h.coordinator.handle(event('om_q4', '/queue cancel 9'), h.config);
    expect(h.receiptNamed('/queue 未执行')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/queue 未执行'))).toContain('编号');
  });

  it('回执回显排队原文时转义 <at>，不让排队内容在卡面变成真的 @', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await h.dispatch('om_2', '叫上 <at user_id="ou_alice"></at> 一起');
    await h.coordinator.handle(event('om_q', '/queue cancel 1'), h.config);
    const text = h.markdownOf(h.receiptNamed('已取消排队指令'));
    expect(text).toContain('&lt;at');
    expect(text).not.toContain('<at');
  });

  it('用法写错时给出用法而不是猜一个编号', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await h.coordinator.handle(event('om_q', '/queue drop 1'), h.config);
    expect(h.receiptNamed('/queue 执行失败')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/queue 执行失败'))).toContain('/queue cancel');
  });
});

describe('/steer 插话降级为队首', () => {
  it('如实说明当前 Agent 不支持插话，并真的把这条提到队首', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await h.coordinator.handle(event('om_steer', '/steer 改成另一个方向'), h.config);
    const session = await h.sessionId();
    await vi.waitFor(() => expect(h.steerQueued).toHaveBeenCalledTimes(1));
    const steered = (await h.runtime.getTasks(session)).find(task => task.prompt.includes('改成另一个方向'));
    expect(steered).toBeDefined();
    expect(h.steerQueued).toHaveBeenCalledWith(session, steered!.id, 'ou_alice');
    // 卡面必须说清这不是真正的插话。
    await vi.waitFor(() => expect(h.cards.map(card => h.markdownOf(card)).join('\n')).toContain('不支持插话'));
    // 派进 runtime 的是内容本身，命令名不会被带进去。
    expect(steered!.prompt).toContain('改成另一个方向');
    expect(steered!.prompt).not.toContain('/steer');
  });

  it('没有别人可插队时也把限制说清楚，不让用户以为真的插了话', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_steer', '/steer 直接开始'), h.config);
    // 走的必须是「没有排在别人后面」这条分支，而不是笼统一句「不支持插话」。
    await vi.waitFor(() => expect(h.cards.map(card => h.markdownOf(card)).join('\n')).toContain('没有别的任务排在前面'));
    expect(h.steerQueued).not.toHaveBeenCalled();
  });

  it('正在跑的是他人的任务时拒绝插队，不借 /steer 绕开 /cancel 的中断门', async () => {
    const h = await harness({ managedGroup: true });
    await h.dispatch('om_1', '第一件事');
    await h.waitRunning('第一件事');
    await h.coordinator.handle(event('om_steer', '/steer 换个方向', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.receiptNamed('/steer 未执行')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/steer 未执行'))).toContain('中断');
    expect(h.steerQueued).not.toHaveBeenCalled();
    // 同一道门也要挡住 /queue top：Bob 提升的是**他自己**那条排队指令（queue.promote 必然通过），
    // 拦住他的只能是「提到队首会中断 Alice 正在跑的那一轮」这道 run.interrupt 门。
    await h.dispatch('om_2', '第二件事', 'ou_bob');
    await h.coordinator.handle(event('om_q', '/queue top 1', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.markdownOf(h.receiptNamed('/queue 未执行'))).toContain('中断当前正在执行的那一轮');
    expect(h.steerQueued).not.toHaveBeenCalled();
  });

  it('没带内容时只给用法，不派发空任务', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_steer', '/steer'), h.config);
    expect(h.lastReceipt()).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.lastReceipt())).toContain('/steer <内容>');
    expect(await h.runtime.listSessions()).toHaveLength(0);
  });
});

describe('Agent 支持插话时送进正在执行的这一轮', () => {
  it('/steer 送达后不提到队首，也不另起一轮', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    // 插话要等第一轮真的交给 Agent；只看任务状态 running 时它可能还在准备。
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.coordinator.handle(event('om_steer', '/steer 改成另一个方向'), h.config);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    expect(steer.mock.calls[0]![0]).toContain('改成另一个方向');
    const session = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session)).find(task => task.prompt.includes('改成另一个方向'))?.status).toBe('completed'));
    await vi.waitFor(() => expect(h.cards.map(card => h.markdownOf(card)).join('\n')).toContain('已把这条内容送进正在执行的这一轮'));
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(1);
  });

  it('插话送达的那条不自动验证：它没有自己的一轮，验证留给正在执行的那一轮', async () => {
    let cwd = '';
    // 插话期间正在执行的那一轮改了代码。
    const steer = vi.fn(async (_prompt: string) => { writeFileSync(join(cwd, 'steered.txt'), 'changed\n'); return 'injected' as const; });
    const h = await harness({ steer, configPatch: { verificationCommand: 'true' } });
    cwd = h.cwd;
    const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    git('init', '-q');
    // 状态库一直在写，排除在代码指纹之外：本轮前后只有 steered.txt 这一处改动。
    writeFileSync(join(cwd, '.gitignore'), 'state.db*\n');
    writeFileSync(join(cwd, 'README.md'), 'baseline\n');
    git('add', '.gitignore', 'README.md');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=Dutydeck Test', 'commit', '-qm', 'baseline');
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.coordinator.handle(event('om_steer', '/steer 改成另一个方向'), h.config);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    const saved = await vi.waitFor(async () => {
      const mapping = await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_steer');
      const extra = JSON.parse(mapping?.extra ?? '{}');
      expect(extra.final_message_id).toBeTruthy();
      return extra;
    });
    expect(saved.verification_auto).toBeUndefined();
  });

  it('/queue steer 按编号把排队指令送进这一轮', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.coordinator.handle(event('om_q', '/queue steer 1'), h.config);
    expect(h.receiptNamed('已插话')).toBeDefined();
    expect(steer.mock.calls[0]![0]).toContain('第二件事');
    expect((await h.runtime.getTasks(await h.sessionId())).find(task => task.prompt.includes('第二件事'))?.status).toBe('completed');
    expect(h.steerQueued).not.toHaveBeenCalled();
  });

  it('重启后补发的终态卡按账本写插话结果，而不是「结果不完整」', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    const session = await h.sessionId();
    const second = (await h.runtime.getTasks(session)).find(task => task.prompt.includes('第二件事'))!;
    // 插话在飞书这一侧停机期间送达（例如 Web 上插话后服务重启），内存里没有任何插话标记。
    h.coordinator.stop();
    await h.runtime.injectQueued(session, second.id, 'ou_alice');
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await restored.reconcile(h.config);
      const result = h.cards.filter(card => card.cardKind === 'result' && card.taskId === 'om_2').at(-1);
      expect(h.markdownOf(result)).toContain('已把这条内容送进正在执行的这一轮。Agent 是否采纳，请看这一轮的后续回复。');
      expect(h.markdownOf(result)).not.toContain('这一轮还有审批没处理');
      expect(h.markdownOf(result)).not.toContain('结果不完整');
    } finally { restored.stop(); }
  });

  it('/steer 派发后、插话前这条已经开跑时，回执写它已经开始执行', async () => {
    let releaseSteered!: () => void;
    const steered = new Promise<void>(done => { releaseSteered = done; });
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer, hold: prompt => prompt.includes('改成另一个方向') ? steered : undefined });
    cleanups.push(() => releaseSteered());
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const realInject = h.runtime.injectQueued.bind(h.runtime);
    h.runtime.injectQueued = (async (id: string, taskId: string, actorId?: string) => {
      // 派发与插话之间第一轮结束，这条自己开跑了。
      h.release();
      await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).find(task => task.id === taskId)?.status).toBe('running'));
      return realInject(id, taskId, actorId);
    }) as typeof h.runtime.injectQueued;
    await h.coordinator.handle(event('om_steer', '/steer 改成另一个方向'), h.config);
    await vi.waitFor(() => expect(h.cards.map(card => h.markdownOf(card)).join('\n')).toContain('已经开始执行'), { timeout: 5_000 });
    expect(h.cards.map(card => h.markdownOf(card)).join('\n')).not.toContain('提升队首也失败了');
    expect(steer).not.toHaveBeenCalled();
    expect(h.steerQueued).not.toHaveBeenCalled();
  });

  it.each(['result', 'exception', 'moved'] as const)('/steer 投递结果未知时保留恢复状态，不降级为提升队首（%s）', async mode => {
    const steer = vi.fn(async () => { throw new Error('acknowledgement lost after delivery'); });
    const h = await harness({ steer, reportIdle: true });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    if (mode !== 'result') {
      const inject = h.runtime.injectQueued.bind(h.runtime);
      vi.spyOn(h.runtime, 'injectQueued').mockImplementation(async (...args) => {
        await inject(...args);
        throw mode === 'moved' ? new RuntimeError('QUEUED_TASK_NOT_FOUND', 'Queued task is missing', 404) : new Error('response projection failed');
      });
    }
    await h.coordinator.handle(event('om_unknown', '/steer 改成另一个方向'), h.config);
    const id = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).find(task => task.prompt.includes('改成另一个方向'))?.status).toBe('reconcile_required'));
    expect(h.steerQueued).not.toHaveBeenCalled();
    const note = await vi.waitFor(() => { const card = h.cards.filter(card => card.taskId === 'om_unknown').at(-1); expect(h.markdownOf(card)).toContain('投递结果未知'); return h.markdownOf(card); });
    expect(note).toContain('请在随后发出的「结果未知」提醒卡上选择重新执行、标为已完成或标为失败');
    expect(note).not.toContain('已把这条内容提到队首');
    expect(note).not.toContain('这条内容按正常顺序排队');
    // 回执里说的提醒卡由周期对账发到这条指令所在的话题，且只发一张。
    await h.coordinator.startReconciliation(h.config, 50);
    await vi.waitFor(() => expect(h.unknownNotices('om_unknown')).toHaveLength(1));
    h.release();
    // 夹具没有助手文本，原轮结束时标为 failed；未知插话仍不能随后自行执行。
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).find(task => task.prompt.includes('第一件事'))?.status).toBe('failed'));
    expect(steer).toHaveBeenCalledTimes(1); expect(h.prompts).toHaveLength(1);
    // 在提醒卡上标为已完成：插话按已送达结算，不重发；再对账也不补发第二张提醒卡。
    const notice = h.unknownNotices('om_unknown')[0];
    const noticeId = (await h.service.reply.mock.results[h.service.reply.mock.calls.findIndex(([input]) => input === notice)]!.value).messageId;
    const value = { action: 'resolve_completed', task_id: 'om_unknown', turn: String(notice.turn), target: notice.capabilities.unknownTaskTarget };
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: noticeId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    expect((await h.runtime.getTasks(id)).find(task => task.prompt.includes('改成另一个方向'))?.status).toBe('completed');
    await h.coordinator.reconcile(h.config);
    expect(h.unknownNotices('om_unknown')).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
  });

  it('/steer 回执丢失但持久任务已完成时不重新提升队列', async () => {
    const h = await harness({ steer: async () => 'injected' });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const inject = h.runtime.injectQueued.bind(h.runtime);
    vi.spyOn(h.runtime, 'injectQueued').mockImplementation(async (...args) => { await inject(...args); throw new Error('response projection failed'); });
    await h.coordinator.handle(event('om_committed', '/steer 已送达但回执丢失'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(await h.sessionId())).find(task => task.prompt.includes('已送达但回执丢失'))?.status).toBe('completed'));
    expect(h.steerQueued).not.toHaveBeenCalled();
    const note = await vi.waitFor(() => { const card = h.cards.filter(card => card.taskId === 'om_committed').at(-1); expect(h.markdownOf(card)).toContain('已把这条内容送进正在执行的这一轮'); return h.markdownOf(card); });
    expect(note).not.toContain('已把这条内容提到队首'); expect(note).not.toContain('这条内容按正常顺序排队');
    expect(h.prompts).toHaveLength(1);
  });

  it('/queue steer 投递结果未知时要求核对，不提示继续排队或提升', async () => {
    const steer = vi.fn(async () => { throw new Error('acknowledgement lost after delivery'); });
    const h = await harness({ steer, reportIdle: true });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.coordinator.handle(event('om_q_unknown', '/queue steer 1'), h.config);
    const receipt = h.receiptNamed('/queue 插话结果未知');
    expect(h.markdownOf(receipt)).toContain('可能已送达');
    expect(h.markdownOf(receipt)).toContain('请在随后发出的「结果未知」提醒卡上选择重新执行、标为已完成或标为失败');
    expect(h.markdownOf(receipt)).not.toContain('仍在排队');
    expect(h.markdownOf(receipt)).not.toContain('/queue top');
    const second = (await h.runtime.getTasks(await h.sessionId())).find(task => task.prompt.includes('第二件事'))!;
    expect(second.status).toBe('reconcile_required');
    expect(h.steerQueued).not.toHaveBeenCalled(); expect(steer).toHaveBeenCalledTimes(1);
    await h.coordinator.startReconciliation(h.config, 50);
    await vi.waitFor(() => expect(h.unknownNotices('om_2')).toHaveLength(1));
  });

  it('/queue steer 在 Agent 不支持插话时如实说明，这条仍在排队', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.coordinator.handle(event('om_q', '/queue steer 1'), h.config);
    expect(h.receiptNamed('/queue 未插话')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/queue 未插话'))).toContain('不支持插话');
    expect((await h.runtime.getTasks(await h.sessionId())).find(task => task.prompt.includes('第二件事'))?.status).toBe('queued');
  });
});

describe('/tasks 行内带上 Agent 与工作区', () => {
  it('任务行显示 Agent 显示名', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await h.coordinator.handle(event('om_tasks', '/tasks'), h.config);
    await vi.waitFor(() => expect(h.cards.map(card => h.markdownOf(card)).join('\n')).toContain('Mock Agent'));
  });
});

describe('/grant 与 /revoke 在聊天里开通对话权限', () => {
  const grantRole = async (h: Awaited<ReturnType<typeof harness>>) => {
    // 本部署形态下 admin 角色只能在 Web 授予；高风险授权是聊天里唯一能改群授权的身份。
    const bob = (await h.groupManager!.members('cli_cmd', 'oc_group')).members.find(member => member.openId === 'ou_bob')!;
    const current = (await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!;
    await h.groupManager!.save('cli_cmd', 'oc_group', { expectedRevision: current.revision, patch: {}, roleChanges: [
      { kind: 'create', principalId: bob.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } }
    ] });
  };

  it('没有授权的成员改不动本群授权，且回执说清需要什么', async () => {
    const h = await harness({ managedGroup: true });
    await h.coordinator.handle(event('om_grant', '/grant'), h.config);
    expect(h.lastReceipt()).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.lastReceipt())).toContain('权限');
    expect((await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!.override.mode).toBe('inherit');
  });

  it('有权限的成员用 /grant 放开全员、用 /revoke 收回', async () => {
    const h = await harness({ managedGroup: true });
    await grantRole(h);
    await h.coordinator.handle(event('om_grant', '/grant', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.lastReceipt()).toMatchObject({ state: 'completed' });
    expect((await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!.override.mode).toBe('all_chat_members');

    await h.coordinator.handle(event('om_revoke', '/revoke', { senderOpenId: 'ou_bob' }), h.config);
    expect((await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!.override.mode).toBe('owner_only');
  });

  it("话题内免 @ 时，在接过的话题里不 @ 机器人发 /grant @成员 也生效（@ 是命令参数，不是在叫别人）", async () => {
    const h = await harness({ managedGroup: true, configPatch: { mentionPolicy: 'topic' } });
    await grantRole(h);
    await h.dispatch('om_task', '整理方案', 'ou_bob');
    await h.coordinator.handle(event('om_grant', '/grant @Alice', { senderOpenId: 'ou_bob',
      mentions: [{ key: '@_user_2', name: 'Alice', openId: 'ou_alice', mentionedType: 'user' }] }), h.config);
    expect((await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!.override.mode).toBe('allowlist');
  });

  it('/grant @成员 按 open_id 解析进名单，/revoke @成员 反向移出', async () => {
    const h = await harness({ managedGroup: true });
    await grantRole(h);
    await h.coordinator.handle(mentioning('om_grant', '/grant @Alice', { openId: 'ou_alice', name: 'Alice' }), h.config);
    const granted = (await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!;
    expect(granted.override.mode).toBe('allowlist');
    expect(granted.override.principalIds).toHaveLength(1);
    // 从「继承机器人默认」切成群名单会让原先按默认放行的人失效，回执必须说出来。
    const receipt = h.markdownOf(h.receiptNamed('/grant 已生效'));
    expect(receipt).toContain('继承机器人默认授权');
    expect(receipt).toContain('不再自动可用');
    // 群 access 不是「谁能用」的唯一口径：Web 上单独授予的角色不受影响，回执不能说成排他。
    expect(receipt).toContain('单独授予过角色');

    await h.coordinator.handle(mentioning('om_revoke', '/revoke @Alice', { openId: 'ou_alice', name: 'Alice' }), h.config);
    const revoked = (await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!;
    expect(revoked.override.mode).toBe('owner_only');
    expect(revoked.override.principalIds).toEqual([]);
  });

  it('本群还没有自己的名单时，/revoke @成员 说清没得移除，而不是顺手整体收回', async () => {
    const h = await harness({ managedGroup: true });
    await grantRole(h);
    await h.coordinator.handle(mentioning('om_revoke', '/revoke @Alice', { openId: 'ou_alice', name: 'Alice' }), h.config);
    expect(h.lastReceipt()).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.lastReceipt())).toContain('名单');
    expect((await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!.override.mode).toBe('inherit');
  });

  it('成员解析不到就拒绝，绝不静默跳过', async () => {
    const h = await harness({ managedGroup: true });
    await grantRole(h);
    await h.coordinator.handle(mentioning('om_grant', '/grant @Carol', { openId: 'ou_carol', name: 'Carol' }), h.config);
    expect(h.lastReceipt()).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.lastReceipt())).toContain('Carol');
    expect((await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!.override.mode).toBe('inherit');

    // 纯文字的名字不是提及，同样拒绝而不是当成「放开全员」。
    await h.coordinator.handle(event('om_grant_text', '/grant 张三', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.lastReceipt()).toMatchObject({ state: 'failed' });
    expect((await h.groupManager!.groupAccess('cli_cmd', 'oc_group'))!.override.mode).toBe('inherit');
  });

  it('群没有同步群配置时如实拒绝，而不是替用户新建一份', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_grant', '/grant'), h.config);
    // 没有 groupManager 时命令本身停用；回执必须说明原因而不是假装成功。
    expect(h.lastReceipt()).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.lastReceipt())).toContain('群');
  });
});


describe('恢复已关闭会话与并行分身', () => {
  it('只列出同 scope 的已关闭非归档非空会话，默认恢复最近关闭的一条', async () => {
    const h = await harness({ answer: true }); h.release();
    await h.dispatch('om_old', '原始任务');
    const old = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(old))[0]?.status).toBe('completed'));
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    await h.coordinator.handle(event('om_second', '第二个任务'), h.config);
    let second = '';
    await vi.waitFor(async () => { second = (await h.runtime.listSessions()).find(s => s.id !== old)!.id; expect((await h.runtime.getTasks(second))[0]?.status).toBe('completed'); });
    await h.coordinator.handle(event('om_new2', '/new'), h.config);
    // A later metadata update is not a later closure.
    await h.repos.sessions.save({ ...(await h.runtime.getSession(old))!, updatedAt: '2099-01-01T00:00:00.000Z' });
    const other = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: `${h.config.appId}:oc_other:group:thread:om_root`, permissionMode: 'ask' });
    await h.runtime.send(other.id, '跨聊天的任务不该出现', undefined, undefined, 'ou_alice');
    await h.runtime.stop(other.id);
    const otherThread = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_other_root`, permissionMode: 'ask' });
    await h.runtime.send(otherThread.id, '同聊天其他话题的任务不该出现', undefined, undefined, 'ou_alice');
    await h.runtime.stop(otherThread.id);
    const empty = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_root`, permissionMode: 'ask' });
    await h.runtime.stop(empty.id);
    await h.coordinator.handle(event('om_wrong', `/resume ${other.id}`), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('没有这个可见的已关闭会话');
    await h.coordinator.handle(event('om_wrong_thread', `/resume ${otherThread.id}`), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('没有这个可见的已关闭会话');
    await h.coordinator.handle(event('om_list', '/resume list'), h.config);
    const list = h.markdownOf(h.lastReceipt());
    expect(list).toContain('原始任务'); expect(list).toContain('第二个任务'); expect(list).not.toContain(other.id); expect(list).not.toContain(otherThread.id); expect(list).not.toContain(empty.id); expect(list).not.toContain('2099-01-01'); expect(list.indexOf(second)).toBeLessThan(list.indexOf(old));
    const track = vi.spyOn(h.runtime, 'trackMatterSession');
    await h.coordinator.handle(event('om_resume', '/resume'), h.config);
    expect(track).toHaveBeenCalledWith(second, expect.objectContaining({ sourceSessionId: second, relation: 'resume' }));
    expect(h.markdownOf(h.lastReceipt())).toContain(`已恢复会话 \`${second}\``);
    expect((await h.runtime.getSession(second))?.state).toBe('idle');
    expect(h.repos.matters!.find('session', old)?.id).not.toBe(h.repos.matters!.find('session', second)?.id);
    expect(h.repos.matters!.links(h.repos.matters!.find('session', second)!.id).some(link => link.refId === second)).toBe(true);
    const rebuilt = h.createCoordinator(); await rebuilt.initializeWorkflows(h.config);
    await rebuilt.handle(event('om_after', '恢复后的任务'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(second)).some(t => t.prompt.includes('恢复后的任务'))).toBe(true));
    rebuilt.stop();
  });

  it('all_chat_members 只能列出和恢复自己有 run.resume 权限的会话', async () => {
    const h = await harness({ managedGroup: true, answer: true }); h.release();
    const access = (await h.groupManager!.groupAccess(h.config.appId, 'oc_group'))!;
    await h.groupManager!.save(h.config.appId, 'oc_group', { expectedRevision: access.revision, patch: { accessOverride: { mode: 'all_chat_members', principalIds: [] } } });
    await h.dispatch('om_old', 'Alice 的旧任务');
    const old = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(old))[0]?.status).toBe('completed'));
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    await h.coordinator.handle(event('om_bob_list', '/resume list', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.markdownOf(h.lastReceipt())).not.toContain(old);
    await h.coordinator.handle(event('om_bob_resume', `/resume ${old}`, { senderOpenId: 'ou_bob' }), h.config);
    expect((await h.runtime.getSession(old))?.state).toBe('stopped');
    await h.coordinator.handle(event('om_alice_resume', `/resume ${old}`), h.config);
    expect((await h.runtime.getSession(old))?.state).toBe('idle');
  });

  it('无法核实原请求人时不列出或恢复已关闭会话', async () => {
    const h = await harness({ answer: true }); h.release();
    const old = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_root`, permissionMode: 'ask' });
    await h.runtime.send(old.id, '没有飞书来源映射的旧任务', undefined, undefined, 'ou_alice');
    await h.runtime.stop(old.id);
    await h.coordinator.handle(event('om_list', '/resume list'), h.config);
    expect(h.markdownOf(h.lastReceipt())).not.toContain(old.id);
    await h.coordinator.handle(event('om_resume', `/resume ${old.id}`), h.config);
    expect((await h.runtime.getSession(old.id))?.state).toBe('stopped');
  });

  it('不支持恢复时保留当前会话并明确提示交接', async () => {
    const h = await harness({ answer: true }); h.release(); await h.dispatch('om_old', '旧任务');
    const id = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id))[0]?.status).toBe('completed'));
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    const listAgents = h.runtime.listAgents.bind(h.runtime);
    h.runtime.listAgents = async () => (await listAgents()).map(a => ({ ...a, capabilities: { pause: false, resume: false } }));
    await h.coordinator.handle(event('om_resume', '/resume'), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('不支持恢复');
    expect(h.markdownOf(h.lastReceipt())).toContain('/new --handoff');
    expect((await h.runtime.getSession(id))?.state).toBe('stopped');
  });

  it.each([undefined, 'om_prior_confirmation'])('ACP 分身用交接，保留原会话正在执行的任务和排队内容（原锚点=%s）', async replyMessageId => {
    const h = await harness({ reportIdle: true, answer: true });
    // 普通目录允许对话并行。用同一个 Git 工作区验证分身排队。
    initGitWorkspace(h.cwd);
    await h.dispatch('om_task', '第一条任务'); await h.waitRunning('第一条任务');
    await h.dispatch('om_queue', '排队任务');
    const id = await h.sessionId(); const before = await h.runtime.getTasks(id); const source = await h.runtime.getSession(id);
    h.config.defaultAgentWeights = [{ agentId: 'spare', weight: 100 }];
    await h.coordinator.handle(event('om_fork', '/fork --workspace shared -- 检查另一种实现', { ...(replyMessageId ? { replyMessageId } : {}) }), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('已在新话题开分身');
    // 原会话还在执行，updatedAt 会随事件变化；其余字段（状态、绑定、配置）必须不变。
    expect({ ...(await h.runtime.getSession(id)), updatedAt: undefined }).toEqual({ ...source, updatedAt: undefined });
    expect((await h.runtime.getTasks(id)).map(task => ({ ...task, updatedAt: undefined }))).toEqual(before.map(task => ({ ...task, updatedAt: undefined })));
    await vi.waitFor(async () => expect(await h.runtime.listSessions()).toHaveLength(2));
    const child = (await h.runtime.listSessions()).find(s => s.id !== id)!;
    expect(child.sourceId).toContain(':thread:om_card_');
    expect(h.repos.matters!.find('session', child.id)?.id).toBe(h.repos.matters!.find('session', id)?.id);
    expect(h.repos.matters!.links(h.repos.matters!.find('session', id)!.id)).toContainEqual(expect.objectContaining({ kind: 'session', refId: child.id, relation: 'fork' }));
    expect(child.agentId).toBe(source!.agentId);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(child.id))[0]?.status).toBe('queued'));
    expect(h.prompts.some(prompt => prompt.includes('会话交接'))).toBe(false);
    h.release();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).every(task => task.status === 'completed')).toBe(true));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(child.id))[0]?.status).toBe('completed'));
    await vi.waitFor(() => expect(h.prompts).toEqual(expect.arrayContaining([expect.stringContaining('会话交接')])));
    expect(h.service.sendText.mock.calls[0]![0].text).toContain('最近结果');
    const childMapping = (await h.repos.channelMappings.list(`lark-card:${h.config.appId}`)).find(item => item.sessionId === child.id)!;
    expect(JSON.parse(childMapping.extra!).reply_message_id).toBe(childMapping.externalId);
  });

  it('Claude 有落盘上下文时传递原生分身 ID，并默认独立 worktree', async () => {
    const h = await harness({ native: true, configPatch: { permissionMode: 'full-trust' } });
    initGitWorkspace(h.cwd);
    await h.dispatch('om_task', '源任务'); await h.waitRunning('源任务');
    const id = await h.sessionId();
    const nativeId = pinnedSessionUuid(id);
    const dir = claudeProjectDir(h.cwd, h.agents[0]!.env); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${nativeId}.jsonl`), JSON.stringify({ type: 'user', sessionId: nativeId, message: { role: 'user', content: buildSessionMarker(id) } }) + '\n');
    await h.coordinator.handle(event('om_fork', '/fork 并行任务'), h.config);
    await vi.waitFor(() => expect(h.forks).toContain(nativeId));
    const child = (await h.runtime.listSessions()).find(s => s.id !== id)!;
    expect(child.workspaceMode).toBe('worktree'); expect(child.cwd).not.toBe(h.cwd);
    expect(h.service.sendText.mock.calls[0]![0].text).toContain('不含原会话未提交的改动');
    expect((await h.runtime.getTasks(id))[0]?.status).toBe('running');
  });

  it.each([false, true])('机器人收紧为 ask 后分身使用当前权限，native=%s', async native => {
    const h = await harness({ native, configPatch: { permissionMode: 'full-trust' } });
    await h.dispatch('om_permission_source', '源任务'); await h.waitRunning('源任务');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const id = await h.sessionId();
    if (native) {
      const nativeId = pinnedSessionUuid(id);
      const dir = claudeProjectDir(h.cwd, h.agents[0]!.env); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${nativeId}.jsonl`), JSON.stringify({ type: 'user', sessionId: nativeId, message: { role: 'user', content: buildSessionMarker(id) } }) + '\n');
    }
    h.config.permissionMode = 'ask';
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    const before = await h.runtime.getTasks(id);
    await h.coordinator.handle(event('om_permission_fork', '/fork 按当前权限检查'), h.config);
    const child = (await h.runtime.listSessions()).find(s => s.id !== id)!;
    expect(child.permissionMode).toBe('ask');
    expect((await h.runtime.getSession(id))?.permissionMode).toBe('full-trust');
    expect((await h.runtime.getTasks(id)).map(task => ({ ...task, updatedAt: undefined }))).toEqual(before.map(task => ({ ...task, updatedAt: undefined })));
    expect(h.forks.filter(Boolean)).toEqual(native ? [pinnedSessionUuid(id)] : []);
    const binding = await h.repos.channelMappings.get(`lark-launch:${h.config.appId}`, child.sourceId!);
    expect(JSON.parse(binding!.extra!)).not.toHaveProperty('permissionMode');
  });

  it('权限收紧后拒绝恢复旧权限，当前会话和队列不受影响', async () => {
    const h = await harness({ answer: true, configPatch: { permissionMode: 'full-trust' } }); h.release();
    await h.dispatch('om_old', '旧任务'); const old = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(old))[0]?.status).toBe('completed'));
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    h.config.permissionMode = 'approve-reads';
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await h.coordinator.handle(event('om_current', '当前任务'), h.config);
    let current = '';
    await vi.waitFor(async () => { current = (await h.runtime.listSessions()).find(s => s.id !== old)!.id; expect((await h.runtime.getTasks(current))[0]?.status).toBe('completed'); });
    const before = await h.runtime.getSession(current);
    await h.coordinator.handle(event('om_resume', `/resume ${old}`), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('不能恢复旧权限');
    expect(await h.runtime.getSession(current)).toEqual(before);
  });

  it('换 Agent 时用交接，不继承原 Agent 的模型；私聊 thread 模式建立独立 scope', async () => {
    const h = await harness({ native: true, configPatch: { permissionMode: 'full-trust', defaultModel: 'claude-source-model', p2pMode: 'thread' } });
    await h.coordinator.handle(event('om_dm', '源任务', { chatType: 'p2p', threadId: undefined, rootId: undefined }), h.config);
    let source = '';
    await vi.waitFor(async () => { source = (await h.runtime.listSessions())[0]!.id; expect((await h.runtime.getTasks(source))[0]?.status).toBe('running'); });
    await h.coordinator.handle(event('om_fork', '/fork --agent spare -- 并行检查', { chatType: 'p2p', threadId: 'omt_dm', rootId: 'om_dm' }), h.config);
    await vi.waitFor(async () => expect((await h.runtime.listSessions()).filter(s => s.agentId === 'spare')).toHaveLength(1));
    const child = (await h.runtime.listSessions()).find(s => s.agentId === 'spare')!;
    expect(child.model).toBeFalsy(); expect(child.reasoningEffort).toBeFalsy();
    expect(child.sourceId).toContain(':p2p:thread:om_card_');
    expect(h.forks.every(id => id === undefined)).toBe(true);
    expect(h.service.sendText.mock.calls[0]![0].text).toContain('交接');
  });

  it('未提交过的 git 仓库无法创建分身 worktree 时，不回成功且不影响源会话', async () => {
    const h = await harness();
    execFileSync('git', ['init', '-q', h.cwd]);
    await h.dispatch('om_task', '原任务继续'); await h.waitRunning('原任务继续');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const id = await h.sessionId(), source = await h.runtime.getSession(id), tasks = await h.runtime.getTasks(id);
    await h.coordinator.handle(event('om_fork', '/fork 并行检查'), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('新话题已创建，但分身未启动');
    expect(h.markdownOf(h.lastReceipt())).toContain('https://example.test/message/');
    expect({ ...(await h.runtime.getSession(id)), updatedAt: undefined }).toEqual({ ...source, updatedAt: undefined });
    expect((await h.runtime.getTasks(id)).map(task => ({ ...task, updatedAt: undefined }))).toEqual(tasks.map(task => ({ ...task, updatedAt: undefined })));
    expect((await h.runtime.listSessions()).map(session => session.id)).toEqual([id]);
  });

  it('整段私聊和非原请求人的分身请求明确拒绝', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_p2p', '/fork 任务', { chatType: 'p2p', threadId: undefined, rootId: undefined }), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('每条消息一个话题');
    await h.dispatch('om_task', '源任务'); await h.waitRunning('源任务');
    await h.coordinator.handle(event('om_fork', '/fork 任务', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('第一条任务发起人');
    expect(h.service.sendText).not.toHaveBeenCalled();
  });
});


it.each([true, false])('persists the /new matter boundary across coordinator restart (handoff=%s)', async handoff => {
  const h = await harness({ answer: true }); h.release();
  await h.dispatch('om_matter_first', 'first matter goal');
  const parent = await h.sessionId();
  await vi.waitFor(async () => expect((await h.runtime.getTasks(parent))[0]?.status).toBe('completed'));
  const originalMatter = h.repos.matters!.find('session', parent)!.id;
  if (handoff) await h.coordinator.handle(event('om_matter_new', '/new --handoff -- continue goal'), h.config);
  else {
    await h.coordinator.handle(event('om_matter_new', '/new'), h.config);
    const rebuilt = h.createCoordinator(); await rebuilt.initializeWorkflows(h.config);
    await rebuilt.handle(event('om_matter_after', 'unrelated goal'), h.config);
    cleanups.push(() => rebuilt.stop());
  }
  let child = '';
  await vi.waitFor(async () => {
    child = (await h.runtime.listSessions()).find(session => session.id !== parent)?.id ?? '';
    expect(child).not.toBe(''); expect((await h.runtime.getTasks(child)).length).toBeGreaterThan(0);
  });
  const nextMatter = h.repos.matters!.find('session', child)!.id;
  if (handoff) {
    expect(nextMatter).toBe(originalMatter);
    expect(h.repos.matters!.links(originalMatter)).toContainEqual(expect.objectContaining({ kind: 'session', refId: child, relation: 'handoff' }));
  } else expect(nextMatter).not.toBe(originalMatter);
});

it('inherits the persisted source matter on agent switch after coordinator restart', async () => {
  const h = await harness({ answer: true }); h.release();
  await h.dispatch('om_before_switch', 'switchable goal');
  const parent = await h.sessionId();
  await vi.waitFor(async () => expect((await h.runtime.getTasks(parent))[0]?.status).toBe('completed'));
  h.config.defaultAgentId = 'spare';
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
  const rebuilt = h.createCoordinator(); await rebuilt.initializeWorkflows(h.config);
  cleanups.push(() => rebuilt.stop());
  await rebuilt.handle(event('om_after_switch', 'continue after switch'), h.config);
  let child = '';
  await vi.waitFor(async () => { child = (await h.runtime.listSessions()).find(session => session.id !== parent)?.id ?? ''; expect((await h.runtime.getTasks(child)).length).toBeGreaterThan(0); });
  expect(h.repos.matters!.find('session', child)?.id).toBe(h.repos.matters!.find('session', parent)?.id);
  expect(h.repos.matters!.links(h.repos.matters!.find('session', parent)!.id)).toContainEqual(expect.objectContaining({ kind: 'session', refId: child, relation: 'agent_switch' }));
});


it('records the source matter when /retry replaces a stopped interrupted session', async () => {
  const h = await harness({ answer: true, reportIdle: true });
  await h.dispatch('om_retry_source', 'retry this request'); await h.waitRunning('retry this request');
  const parent = await h.sessionId();
  await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
  // Confirm the interruption before closing the session; stopping a submitted turn alone leaves an unknown result.
  const [original] = await h.runtime.getTasks(parent);
  await h.runtime.interrupt(parent, original!.id, 'ou_alice');
  h.release();
  await vi.waitFor(async () => expect((await h.runtime.getTasks(parent))[0]?.status).toBe('interrupted'));
  await h.runtime.stop(parent, { kind: 'channel', id: 'ou_alice', appId: h.config.appId });
  expect((await h.runtime.getSession(parent))?.state).toBe('stopped');
  expect((await h.runtime.getTasks(parent))[0]?.status).toBe('interrupted');
  const track = vi.spyOn(h.runtime, 'trackMatterSession');
  await h.coordinator.handle(event('om_retry_command', '/retry'), h.config);
  let child = '';
  await vi.waitFor(async () => { child = (await h.runtime.listSessions()).find(session => session.id !== parent)?.id ?? ''; expect((await h.runtime.getTasks(child)).length).toBeGreaterThan(0); });
  expect(track).toHaveBeenCalledWith(child, expect.objectContaining({ sourceSessionId: parent, relation: 'retry' }));
  expect(h.repos.matters!.find('session', child)?.id).toBe(h.repos.matters!.find('session', parent)?.id);
});

/** 跑完一轮任务让会话空闲；/model、/effort 只在空闲时切换。 */
async function idleSession(h: Awaited<ReturnType<typeof harness>>, text = '原始任务') {
  h.release();
  await h.dispatch('om_task', text);
  const id = await h.sessionId();
  await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).at(-1)?.status).toBe('completed'));
  return id;
}
/** 群里放开给全体成员对话：成员能发命令，但不是机器人所有者或管理员。 */
async function openToMembers(h: Awaited<ReturnType<typeof harness>>) {
  const access = (await h.groupManager!.groupAccess(h.config.appId, 'oc_group'))!;
  await h.groupManager!.save(h.config.appId, 'oc_group', { expectedRevision: access.revision, patch: { accessOverride: { mode: 'all_chat_members', principalIds: [] } } });
}

describe('/model 与 /effort 切换当前会话', () => {
  it('不带参数回当前值与可选项，不改任何东西', async () => {
    const h = await harness({ answer: true, switching: { model: true, effort: true }, configPatch: { defaultModel: 'model-a' } });
    await idleSession(h);
    await h.coordinator.handle(event('om_m0', '/model'), h.config);
    const model = h.markdownOf(h.receiptNamed('当前模型'));
    expect(model).toContain('model-a'); expect(model).toContain('model-b'); expect(model).toContain('/model <模型>');
    await h.coordinator.handle(event('om_e0', '/effort'), h.config);
    const effort = h.markdownOf(h.receiptNamed('当前思考强度'));
    expect(effort).toContain('未指定'); expect(effort).toContain('low'); expect(effort).toContain('high');
    expect(h.switched).toEqual([]);
  });

  it('空闲时 /model 与 /effort 调用运行时切换，会话保存新值', async () => {
    const h = await harness({ answer: true, switching: { model: true, effort: true }, configPatch: { defaultModel: 'model-a' } });
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_m1', '/model model-b'), h.config);
    expect(h.receiptNamed('已切换模型')).toMatchObject({ state: 'completed' });
    expect(h.markdownOf(h.receiptNamed('已切换模型'))).toContain('model-a');
    await h.coordinator.handle(event('om_e1', '/effort high'), h.config);
    expect(h.receiptNamed('已切换思考强度')).toMatchObject({ state: 'completed' });
    expect(h.switched).toEqual(['model:model-b', 'effort:high']);
    expect(await h.runtime.getSession(id)).toMatchObject({ model: 'model-b', reasoningEffort: 'high' });
    // 再发同一个值不重复切换。
    await h.coordinator.handle(event('om_m2', '/model model-b'), h.config);
    expect(h.receiptNamed('/model 无需切换')).toBeTruthy();
    expect(h.switched).toHaveLength(2);
  });

  it('本轮运行中被拒绝并提示等本轮结束，模型不变', async () => {
    const h = await harness({ answer: true, switching: { model: true, effort: true }, configPatch: { defaultModel: 'model-a' } });
    await h.dispatch('om_task', '长任务'); await h.waitRunning('长任务');
    const id = await h.sessionId();
    await h.coordinator.handle(event('om_m3', '/model model-b'), h.config);
    expect(h.receiptNamed('/model 未执行')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('本轮结束');
    await h.coordinator.handle(event('om_e3', '/effort high'), h.config);
    expect(h.markdownOf(h.receiptNamed('/effort 未执行'))).toContain('本轮结束');
    expect(h.switched).toEqual([]);
    expect((await h.runtime.getSession(id))?.model).toBe('model-a');
  });

  it('Agent 不支持运行中切换时写明原因，模型不变', async () => {
    const h = await harness({ answer: true, configPatch: { defaultModel: 'model-a' } });
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_m4', '/model model-b'), h.config);
    expect(h.receiptNamed('/model 未执行')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('不支持');
    expect((await h.runtime.getSession(id))?.model).toBe('model-a');
  });

  it('不在 Agent 模型列表里或格式不对的值不会交给运行时', async () => {
    const h = await harness({ answer: true, switching: { model: true, effort: true } });
    await idleSession(h);
    await h.coordinator.handle(event('om_m5', '/model nope-model'), h.config);
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('未提供所选模型');
    await h.coordinator.handle(event('om_m6', '/model bad!name'), h.config);
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('格式不正确');
    await h.coordinator.handle(event('om_e6', '/effort extreme'), h.config);
    expect(h.markdownOf(h.receiptNamed('/effort 未执行'))).toContain('推理强度');
    await h.coordinator.handle(event('om_m7', '/model model-a model-b'), h.config);
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('用法');
    expect(h.switched).toEqual([]);
  });

  it('没有会话或会话已关闭时不切换', async () => {
    const h = await harness({ answer: true, switching: { model: true } });
    await h.coordinator.handle(event('om_m8', '/model model-b'), h.config);
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('还没有会话');
    await idleSession(h);
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    await h.coordinator.handle(event('om_m9', '/model model-b'), h.config);
    expect(h.switched).toEqual([]);
  });

  it('执行策略拒绝时不切换', async () => {
    const h = await harness({ answer: true, switching: { model: true } });
    await idleSession(h);
    const authorize = vi.fn(async (_boundary: string, action: string) => ({ allowed: action !== 'run.change_model', action, code: 'denied', reason: '策略不允许切换模型', source: 'integration' as const }));
    Object.assign(h.coordinator.parts.state, { executionPolicy: { integrationMode: 'legacy_unmanaged', authorize } });
    await h.coordinator.handle(event('om_m10', '/model model-b'), h.config);
    expect(authorize).toHaveBeenCalledWith('session', 'run.change_model');
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('策略不允许切换模型');
    expect(h.switched).toEqual([]);
  });

  it('受管理的群里需要 run.change_model 群级授权，普通成员被拒', async () => {
    const h = await harness({ managedGroup: true, switching: { model: true, effort: true }, answer: true });
    await openToMembers(h);
    await idleSession(h);
    const authorize = vi.spyOn(h.groupManager!, 'authorize');
    await h.coordinator.handle(event('om_m11', '/model model-b'), h.config);
    expect(authorize.mock.calls.some(call => call[3] === 'run.change_model')).toBe(true);
    expect(h.receiptNamed('/model 未执行')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('权限');
    await h.coordinator.handle(event('om_e11', '/effort high'), h.config);
    expect(h.markdownOf(h.receiptNamed('/effort 未执行'))).toContain('权限');
    expect(h.switched).toEqual([]);
    // 有群级授权才放行。
    authorize.mockImplementation(async (_app, _chat, _actor, action) => ({ allowed: true, action, code: 'ok', reason: 'ok', source: 'admin' as const }));
    await h.coordinator.handle(event('om_m12', '/model model-b'), h.config);
    expect(h.switched).toEqual(['model:model-b']);
  });

  it('切换后服务重启，下一条消息仍用同一会话和新模型（默认模型不同也不另开会话）', async () => {
    const h = await harness({ answer: true, switching: { model: true }, configPatch: { defaultModel: 'model-a' } });
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_m13', '/model model-b'), h.config);
    expect((await h.runtime.getSession(id))?.model).toBe('model-b');
    const rebuilt = h.createCoordinator(); await rebuilt.initializeWorkflows(h.config);
    await rebuilt.handle(event('om_after', '重启后的任务'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).some(task => task.prompt.includes('重启后的任务'))).toBe(true));
    expect(await h.runtime.listSessions()).toHaveLength(1);
    expect((await h.runtime.getSession(id))?.model).toBe('model-b');
    rebuilt.stop();
  });

  it('写持久绑定时不把别的会话的事项边界标记带过来', async () => {
    const h = await harness({ answer: true, switching: { model: true }, configPatch: { defaultModel: 'model-a' } });
    const id = await idleSession(h);
    const sourceId = (await h.runtime.getSession(id))!.sourceId!;
    const channel = `lark-launch:${h.config.appId}`;
    await h.repos.channelMappings.save({ id: `lark-launch:${sourceId}`, channel, externalId: sourceId, sessionId: 'ses_retired',
      extra: JSON.stringify({ baseConfigKey: 'old', matterBoundary: true, explicitAgent: true }), createdAt: new Date().toISOString() });
    await h.coordinator.handle(event('om_pin', '/model model-b'), h.config);
    const binding = await h.repos.channelMappings.get(channel, sourceId);
    expect(binding?.sessionId).toBe(id);
    expect(JSON.parse(binding!.extra!)).toEqual({ baseConfigKey: expect.any(String), explicitAgent: false });
  });

  it('/new --model 开的会话切换后重启，首轮配置不把新值覆盖回去', async () => {
    const h = await harness({ answer: true, switching: { model: true } });
    h.release();
    await h.coordinator.handle(event('om_first', '/new --model model-a -- 首轮任务'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.listSessions()).length).toBe(1));
    const id = await h.sessionId();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).at(-1)?.status).toBe('completed'));
    expect((await h.runtime.getSession(id))?.model).toBe('model-a');
    await h.coordinator.handle(event('om_m14', '/model model-b'), h.config);
    const rebuilt = h.createCoordinator(); await rebuilt.initializeWorkflows(h.config);
    await rebuilt.handle(event('om_after2', '重启后的任务'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).some(task => task.prompt.includes('重启后的任务'))).toBe(true));
    expect(await h.runtime.listSessions()).toHaveLength(1);
    expect((await h.runtime.getSession(id))?.model).toBe('model-b');
    rebuilt.stop();
  });

  it('切换后 /new 再 /resume，恢复的会话仍是新模型', async () => {
    const h = await harness({ answer: true, switching: { model: true }, configPatch: { defaultModel: 'model-a' } });
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_m15', '/model model-b'), h.config);
    await h.coordinator.handle(event('om_new2', '/new'), h.config);
    expect((await h.runtime.getSession(id))?.state).toBe('stopped');
    await h.coordinator.handle(event('om_resume2', '/resume'), h.config);
    expect((await h.runtime.getSession(id))?.state).toBe('idle');
    expect((await h.runtime.getSession(id))?.model).toBe('model-b');
    const rebuilt = h.createCoordinator(); await rebuilt.initializeWorkflows(h.config);
    await rebuilt.handle(event('om_after3', '恢复后的任务'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(id)).some(task => task.prompt.includes('恢复后的任务'))).toBe(true));
    expect(await h.runtime.listSessions()).toHaveLength(1);
    rebuilt.stop();
  });
  it('有待审批请求时切换被拒，回执是“上一次配置变更还没完成”而不是通用失败', async () => {
    const h = await harness({ answer: true, switching: { model: true, effort: true }, configPatch: { defaultModel: 'model-a' } });
    const id = await idleSession(h);
    vi.spyOn(runtimeComponents(h.runtime).humanWaits, 'pendingPermissionCount').mockReturnValue(1);
    await h.coordinator.handle(event('om_busy_m', '/model model-b'), h.config);
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('上一次配置变更还没完成');
    await h.coordinator.handle(event('om_busy_e', '/effort high'), h.config);
    expect(h.markdownOf(h.receiptNamed('/effort 未执行'))).toContain('上一次配置变更还没完成');
    expect(h.switched).toEqual([]);
    expect((await h.runtime.getSession(id))?.model).toBe('model-a');
  });

  it('终端会话的 /effort 直接说明不支持，不列档位、不去连终端', async () => {
    const h = await harness({ native: true, answer: true });
    const id = await idleSession(h);
    expect((await h.runtime.getSession(id))?.protocol).toBe('pty-cli');
    const setEffort = vi.spyOn(h.runtime, 'setReasoningEffort');
    const probe = vi.mocked(discoverAgentModels); probe.mockClear();
    await h.coordinator.handle(event('om_pty_e0', '/effort'), h.config);
    const view = h.markdownOf(h.receiptNamed('当前思考强度'));
    expect(view).toContain('当前 Agent 不支持在会话中切换思考强度');
    expect(view).not.toContain('可选'); expect(view).not.toContain('xhigh');
    await h.coordinator.handle(event('om_pty_e1', '/effort high'), h.config);
    expect(h.markdownOf(h.receiptNamed('/effort 未执行'))).toContain('不支持在会话中切换思考强度');
    expect(setEffort).not.toHaveBeenCalled(); expect(probe).not.toHaveBeenCalled();
  });

  it('查看与切换用同一份探测参数（命中同一份缓存），切换时探测超过 10 秒就回执，不等底层超时', async () => {
    const h = await harness({ answer: true, switching: { model: true }, configPatch: { defaultModel: 'model-a' } });
    await idleSession(h);
    const probe = vi.mocked(discoverAgentModels); probe.mockClear();
    await h.coordinator.handle(event('om_probe_view', '/model'), h.config);
    await h.coordinator.handle(event('om_probe_switch', '/model model-b'), h.config);
    expect(h.switched).toEqual(['model:model-b']);
    const keys = probe.mock.calls.map(([agent, model]) => computeAgentModelProbeKey(agent, model));
    expect(keys).toHaveLength(2); expect(keys[1]).toBe(keys[0]);

    probe.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = h.coordinator.handle(event('om_probe_slow', '/model model-a'), h.config);
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(3));
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
    } finally { vi.useRealTimers(); }
    expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('10 秒内没有读到');
    expect(h.switched).toEqual(['model:model-b']);
  });

  it('切换后改绑定与 /new 写事项边界不交错：边界标记保留', async () => {
    const h = await harness({ answer: true, switching: { model: true }, configPatch: { defaultModel: 'model-a' } });
    const id = await idleSession(h);
    const sourceId = (await h.runtime.getSession(id))!.sourceId!;
    const channel = `lark-launch:${h.config.appId}`;
    // 切换已经发给驱动之后，第一次读启动绑定时停住，让 /new 在这个窗口里结束会话并写边界。
    const reading = deferred(), proceed = deferred();
    const get = h.repos.channelMappings.get.bind(h.repos.channelMappings);
    let paused = false;
    vi.spyOn(h.repos.channelMappings, 'get').mockImplementation(async (mappingChannel, externalId) => {
      const value = await get(mappingChannel, externalId);
      if (!paused && mappingChannel === channel && h.switched.length) { paused = true; reading.resolve(); await proceed.promise; }
      return value;
    });
    const switching = h.coordinator.handle(event('om_race_m', '/model model-b'), h.config);
    await reading.promise;
    const renewing = h.coordinator.handle(event('om_race_new', '/new'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getSession(id))?.state).toBe('stopped'));
    proceed.resolve();
    await Promise.all([switching, renewing]);
    expect(h.receiptNamed('/new 已受理')).toBeTruthy();
    expect(JSON.parse((await get(channel, sourceId))!.extra!)).toMatchObject({ matterBoundary: true });
  });
});

describe('/rename 给会话改名', () => {
  const admin = { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] };

  it('安装管理员改名后 Web、/tasks、/resume list 都显示新名称，--clear 恢复默认', async () => {
    const h = await harness({ answer: true, configPatch: admin });
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_r1', '/rename 发布排查'), h.config);
    expect(h.receiptNamed('已改名')).toMatchObject({ state: 'completed' });
    expect((await h.runtime.getSession(id))?.name).toBe('发布排查');
    expect((await h.runtime.listSessions()).find(session => session.id === id)?.name).toBe('发布排查');
    await h.coordinator.handle(event('om_tasks', '/tasks'), h.config);
    await vi.waitFor(() => expect(h.cards.map(card => h.markdownOf(card)).join('\n')).toContain('发布排查 · '));

    await h.coordinator.handle(event('om_r2', '/rename --clear'), h.config);
    expect(h.markdownOf(h.receiptNamed('已改名'))).toContain('已恢复默认标题');
    expect((await h.runtime.getSession(id))?.name).toBeUndefined();

    await h.coordinator.handle(event('om_r2b', '/rename 发布排查'), h.config);
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    await h.coordinator.handle(event('om_list', '/resume list'), h.config);
    expect(h.markdownOf(h.receiptNamed('最近关闭的会话'))).toContain('发布排查');
  });

  it('受管理的群里群管理员也改不了，只认机器人所有者（操作白名单里的人）', async () => {
    const h = await harness({ managedGroup: true, answer: true });
    await openToMembers(h);
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_r3', '/rename 偷偷改名'), h.config);
    expect(h.receiptNamed('/rename 未执行')).toMatchObject({ state: 'failed' });
    expect(h.markdownOf(h.receiptNamed('/rename 未执行'))).toContain('未配置操作白名单');
    // 群管理员来源的群级授权放行一切动作，改名照样被拒。
    const authorize = vi.spyOn(h.groupManager!, 'authorize');
    authorize.mockImplementation(async (_app, _chat, _actor, action) => ({ allowed: true, action, code: 'ok', reason: 'ok', source: 'admin' as const }));
    h.config.allowedUsers = [{ openId: 'ou_bob', name: 'Bob' }];
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    await h.coordinator.handle(event('om_r4', '/rename 管理员改名'), h.config);
    expect(h.markdownOf(h.lastReceipt())).toContain('群管理员不够');
    expect((await h.runtime.getSession(id))?.name).toBeUndefined();
    // 机器人所有者才放行。
    await h.coordinator.handle(event('om_r5', '/rename 所有者改名', { senderOpenId: 'ou_bob' }), h.config);
    expect((await h.runtime.getSession(id))?.name).toBe('所有者改名');
  });

  it('未配置白名单时飞书里不开放改名，请在 Web 上操作', async () => {
    const h = await harness({ answer: true });
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_r6', '/rename 新名'), h.config);
    expect(h.markdownOf(h.receiptNamed('/rename 未执行'))).toContain('未配置操作白名单');
    expect((await h.runtime.getSession(id))?.name).toBeUndefined();
  });

  it('白名单之外的发送人不能改名', async () => {
    const h = await harness({ answer: true, configPatch: admin });
    const id = await idleSession(h);
    await h.coordinator.handle(event('om_r7', '/rename 新名', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.lastReceipt()).toMatchObject({ state: 'failed' });
    expect((await h.runtime.getSession(id))?.name).toBeUndefined();
  });

  it('工作项管理的会话与 Web 一样被拒绝', async () => {
    const h = await harness({ answer: true, configPatch: admin });
    const id = await idleSession(h);
    // 运行时对工作项子会话的拒绝由 packages/agent-runtime/src/session-name.test.ts 覆盖；这里验证飞书把它翻成人话，名称不变。
    const setName = vi.spyOn(h.runtime, 'setSessionName').mockRejectedValueOnce(new RuntimeError('INVALID_WORK_SESSION', 'Work-item managed sessions cannot be renamed', 400));
    await h.coordinator.handle(event('om_r8', '/rename 子会话'), h.config);
    expect(h.receiptNamed('/rename 未执行')).toMatchObject({ state: 'failed' });
    expect(setName).toHaveBeenCalledWith(id, '子会话');
    expect(h.markdownOf(h.receiptNamed('/rename 未执行'))).toContain('工作项');
    expect((await h.runtime.getSession(id))?.name).toBeUndefined();
  });

  it('用法与名称不合法时给出原因，不改名', async () => {
    const h = await harness({ answer: true, configPatch: admin });
    const id = await idleSession(h);
    for (const [index, text] of ['/rename', '/rename --foo', `/rename ${'长'.repeat(81)}`, '/rename 第一行\n第二行'].entries()) {
      await h.coordinator.handle(event(`om_bad_${index}`, text), h.config);
      expect(h.lastReceipt()).toMatchObject({ taskName: '/rename 未执行', state: 'failed' });
    }
    expect(h.markdownOf(h.lastReceipt())).toContain('不能换行');
    expect((await h.runtime.getSession(id))?.name).toBeUndefined();
  });
});

describe('/fork list 列出分身', () => {
  const idsIn = (text: string) => [...text.matchAll(/ses_[\w-]+/g)].map(match => match[0]);

  it('没有分身时直说；有分身时源会话与任一分身里列出同一组，含状态、Agent、更新时间和话题链接', async () => {
    const h = await harness();
    await h.dispatch('om_task', '源任务'); await h.waitRunning('源任务');
    const source = await h.sessionId();
    await h.coordinator.handle(event('om_none', '/fork list'), h.config);
    expect(h.markdownOf(h.receiptNamed('分身列表'))).toContain('还没有分身');

    await h.coordinator.handle(event('om_fork1', '/fork 并行任务一'), h.config);
    await h.coordinator.handle(event('om_fork2', '/fork 并行任务二'), h.config);
    const forks = (await h.runtime.listSessions()).filter(session => session.id !== source);
    expect(forks).toHaveLength(2);

    await h.coordinator.handle(event('om_list1', '/fork list'), h.config);
    const fromSource = h.markdownOf(h.lastReceipt());
    expect(idsIn(fromSource).sort()).toEqual(forks.map(fork => fork.id).sort());
    expect(fromSource).not.toContain(source);
    for (const label of ['并行任务一', '并行任务二', 'Mock Agent', 'https://example.test/message/']) expect(fromSource).toContain(label);
    expect(fromSource).toMatch(/(进行中|排队中)/);
    expect(fromSource).not.toContain('当前话题');

    // 在其中一个分身的话题里查，结果相同，并标出当前话题。
    const child = forks.find(fork => fork.sourceId!.endsWith(':thread:om_card_1')) ?? forks[0]!;
    const threadId = child.sourceId!.split(':').at(-1)!;
    await h.coordinator.handle(event('om_list2', '/fork list', { threadId, rootId: threadId }), h.config);
    const fromFork = h.markdownOf(h.lastReceipt());
    expect(idsIn(fromFork).sort()).toEqual(idsIn(fromSource).sort());
    expect(fromFork).toContain('当前话题');
  });

  it('只列同一个群里、调用人看得到结果的分身；其他群或没有任务的不出现', async () => {
    const h = await harness({ answer: true });
    await h.dispatch('om_task', '源任务'); await h.waitRunning('源任务');
    const source = await h.sessionId();
    await h.coordinator.handle(event('om_fork', '/fork 本群分身'), h.config);
    const own = (await h.runtime.listSessions()).find(session => session.id !== source)!;
    h.release();
    // 先登记事项再发任务，让它们和源会话在同一事项里，只差所在的群和有没有任务。
    const otherChat = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: `${h.config.appId}:oc_other:group:thread:om_other`, permissionMode: 'ask' });
    await h.runtime.trackMatterSession(otherChat.id, { sourceSessionId: source, relation: 'fork', title: '别的群' });
    await h.runtime.send(otherChat.id, '别的群的分身', undefined, undefined, 'ou_alice');
    const noTask = await h.runtime.start({ agentId: 'mock', source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_empty`, permissionMode: 'ask' });
    await h.runtime.trackMatterSession(noTask.id, { sourceSessionId: source, relation: 'fork', title: '没有任务' });
    expect(h.runtime.getMatter(source)?.forkSessionIds).toEqual(expect.arrayContaining([own.id, otherChat.id, noTask.id]));

    await h.coordinator.handle(event('om_list', '/fork list'), h.config);
    const text = h.markdownOf(h.lastReceipt());
    expect(text).toContain(own.id);
    expect(text).not.toContain(otherChat.id); expect(text).not.toContain('别的群的分身'); expect(text).not.toContain('oc_other'); expect(text).not.toContain('om_other');
    expect(text).not.toContain(noTask.id);
    expect(h.service.getMessageLink.mock.calls.map(call => call[0])).not.toContain('om_other');
  });

  it('管理的群里看不到结果的分身不列出', async () => {
    const h = await harness({ managedGroup: true });
    await openToMembers(h);
    await h.dispatch('om_task', '源任务'); await h.waitRunning('源任务');
    const source = await h.sessionId();
    await h.coordinator.handle(event('om_fork', '/fork 本群分身'), h.config);
    const own = (await h.runtime.listSessions()).find(session => session.id !== source)!;
    // 查看结果的权限被收回时，分身不出现，也不泄露存在。
    const authorize = vi.spyOn(h.groupManager!, 'authorize');
    authorize.mockImplementation(async (_app, _chat, _actor, action, sessionId) => ({ allowed: action !== 'task.view_result' || sessionId !== own.id, action, code: 'x', reason: 'x', source: 'group_policy' as const }));
    await h.coordinator.handle(event('om_list', '/fork list'), h.config);
    const text = h.markdownOf(h.lastReceipt());
    expect(text).not.toContain(own.id);
    expect(text).toContain('没有你可查看的分身');
  });
});

describe('命令和入站失败时，原始报错只在私聊里给', () => {
  const direct: Partial<LarkMessageEvent> = { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined, rootId: undefined, mentions: [] };
  const all = (h: Awaited<ReturnType<typeof harness>>) => [...h.cards, ...h.service.sendText.mock.calls];
  const expectOnlyPrivate = (sent: unknown, chatType: string) => {
    expect(leakedRaw(sent)).toEqual(chatType === 'group' ? [] : expect.arrayContaining(['/srv/private']));
  };

  it.each(['group', 'p2p'])('命令执行失败、/status 的职责边界、切换模型失败（%s）', async chatType => {
    const place = chatType === 'p2p' ? direct : {};
    for (const raw of rawFailures) {
      const h = await harness({ answer: true, switching: { model: true, effort: true } });
      h.release();
      await h.coordinator.handle(event('om_first', '原始任务', place), h.config);
      await vi.waitFor(async () => expect((await h.runtime.getTasks(await h.sessionId())).at(-1)?.status).toBe('completed'));

      vi.spyOn(h.runtime, 'setModel').mockRejectedValue(new RuntimeError('MODEL_SWITCH_FAILED', raw, 502));
      await h.coordinator.handle(event('om_model', '/model model-b', place), h.config);
      expectOnlyPrivate(h.markdownOf(h.receiptNamed('/model 未执行')), chatType);
      expect(h.markdownOf(h.receiptNamed('/model 未执行'))).toContain('切换模型失败');

      (h.coordinator.parts.state.workflowOptions as any).roleBoundaries = { summary: async () => { throw new Error(raw); } };
      await h.coordinator.handle(event('om_status', '/status', place), h.config);
      const status = h.markdownOf(h.lastReceipt());
      expect(status).toContain('职责边界');
      expectOnlyPrivate(status, chatType);

      vi.spyOn(h.runtime, 'getTasks').mockRejectedValue(new Error(raw));
      await h.coordinator.handle(event('om_queue', '/queue', place), h.config);
      expectOnlyPrivate(h.markdownOf(h.receiptNamed('/queue 执行失败')), chatType);
      if (chatType === 'group') expect(leakedRaw(all(h))).toEqual([]);
    }
  });

  it.each(['group', 'p2p'])('消息没能解析（%s）', async chatType => {
    for (const raw of rawFailures) {
      const h = await harness();
      // 解析时读到的提及数据坏了，报错里带着原始内容。
      const broken = Object.defineProperty({ key: '@_user_1', openId: 'ou_bot' }, 'name', { get() { throw new Error(raw); } });
      const mentions = [broken as LarkMessageEvent['mentions'][number]];
      await h.coordinator.handle(event('om_parse', '看一下', { ...(chatType === 'p2p' ? direct : {}), mentions }), h.config);
      const card = h.cards.find(item => item.taskName === '消息接收失败');
      expect(card?.markdown).toContain('消息未能解析');
      expectOnlyPrivate(card, chatType);
    }
  });

  it('群配置读不出来时的未执行回执', async () => {
    for (const raw of rawFailures) {
      const h = await harness({ managedGroup: true });
      vi.spyOn(h.groupManager!, 'resolved').mockRejectedValue(new Error(raw));
      await h.coordinator.handle(event('om_denied', '@_user_1 看一下'), h.config);
      const card = h.cards.find(item => item.taskName === '请求未执行');
      expect(card?.markdown).toContain('机器人现在不能在这里执行任务。');
      expect(leakedRaw(all(h))).toEqual([]);
    }
  });
});
