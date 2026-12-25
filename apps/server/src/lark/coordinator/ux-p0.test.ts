import { callbackValues } from '../../../../../tests/support/lark-card.js';
import { TestLarkCoordinator } from './test-fixture.js';
// P0 飞书命令 UX 优化的协调器级端到端回归（S2/S3/S4/S6/S8/P0-1/P0-4/P0-6/P0-7）。
//
// 纯模块（reaction-records、queue-summary、protocol-hints、recovery-notes、repair、
// card-mentions）与 workflow-interactions 层各有单测；这里只锁定「coordinator 真实接线」：
// 真实 DutydeckRuntime + SQLite 持久化 + 真实 LarkWorkflowInteractions，service 为内存 mock。
// /repair 的外部发布绝不真实发生：open-platform-session 整体被 mock，client 为测试桩。
import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import { RelayAskBroker } from '@dutydeck/relay';
import { permissionOperation, writeTaskReport, type AgentConfig } from '@dutydeck/shared';
import { readTaskAuthorization } from '../../tasks/authorization.js';
import { MattersService } from '../../work/matters.js';
import { queryDispositions } from '../inbox/disposition.js';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { createRelayContinuationChecker } from '../../relay/routes.js';
import { LarkMessageCoordinator, larkTaskTitle } from './coordinator.js';
import { LarkGroupManager } from '../groups/management.js';
import { LarkGroupParticipation } from '../participation/group-participation.js';
import { saveLarkConfig, larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { LarkWorkflowInteractions } from '../workflow/interactions.js';
import type { LarkInteraction } from '../workflow/types.js';
import { buildLarkCard, larkCardSafeLimits } from '../cards/layout.js';
import type { LarkChatMessage } from '../api/client.js';
import { buildRepairConfirmCard } from './repair.js';
import { TERMINAL_PROTOCOL_NOTE } from '../cards/protocol-hints.js';
import { replayedRecoveryNote } from './recovery-notes.js';
import { reactionDedupeKey } from '../../bots/reaction-records.js';
import { chatFactsKey } from '../../bots/group-facts.js';
import { LarkTaskInbox } from '../inbox/task-inbox.js';
import { LARK_COMMON_TENANT_SCOPES, LARK_REQUIRED_EVENTS } from '../open-platform/configurator.js';

// /repair 唯一的外部依赖（扫码会话 + 开放平台 client）整体 mock，测试不触网、不真实发布。
vi.mock('../open-platform/session.js', () => ({ connectLarkOpenPlatformSession: vi.fn() }));
import { connectLarkOpenPlatformSession } from '../open-platform/session.js';

const connectMock = vi.mocked(connectLarkOpenPlatformSession);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }], ...patch
});

type HarnessMode = 'normal' | 'permission' | 'hang';

async function harness(
  mode: HarnessMode = 'normal',
  options: { protocol?: 'acp' | 'pty-cli'; configPatch?: Partial<StoredLarkConfig>; answerChunks?: string[]; managedGroup?: boolean; executionPolicy?: ConstructorParameters<typeof LarkMessageCoordinator>[8]; participation?: LarkGroupParticipation | ((repos: ReturnType<typeof createRepositories>) => LarkGroupParticipation);
    authorizeTask?: NonNullable<ConstructorParameters<typeof DutydeckRuntime>[1]>['authorizeTask']; sendOnly?: boolean; dbFile?: boolean } = {}
) {
  const protocol = options.protocol ?? 'acp';
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-uxp0-'));
  // 默认用内存库：每个用例独立连接即独立库，省掉每用例建文件库与删目录的磁盘开销；
  // 只有需要第二个连接模拟跨进程删行的用例显式要文件库。
  const repos = createRepositories(options.dbFile ? join(cwd, 'state.db') : ':memory:', { newDatabaseAuthority: 'ledger_v1' });
  let broker!: RelayAskBroker;
  let release: (() => void) | undefined;
  const gate = new Promise<void>(done => { release = done; });
  const send = vi.fn(); const resolvePermission = vi.fn(); const interrupt = vi.fn();
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    matterTracking: new MattersService(repos),
    ...(options.authorizeTask ? { authorizeTask: options.authorizeTask } : {}),
    probe: () => ({ protocol, available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit, _exit, _sessionId) => {
      // 每次 send 都是独立的一轮：permission 模式重新发审批并等待本轮 release；
      // interrupt/stop 在当前轮上发所属 completed(cancelled) 并让 send 收口，
      // 不短路后续新任务（与真实 transport 收到取消后事件驱动结算一致）。
      let currentRelease: (() => void) | undefined;
      let currentCancelled = false;
      let stopped = false;
      const cancelCurrent = () => {
        // 中断后真实 CLI 会把待决审批回成非 pending（这里 resolved/rejected），
        // Runtime 据此清掉 pending permission；否则下一轮因旧审批未决无法申领 driver。
        emit({ type: 'permission_request', data: { id: 'native_permission', title: '修改文件', status: 'rejected', options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
        currentCancelled = true;
        emit({ type: 'completed', data: { stopReason: 'cancelled' } });
        currentRelease?.();
        currentRelease = undefined;
      };
      const driver: AgentDriver = {
        start: async () => { stopped = false; },
        resume: async () => { stopped = false; },
        stop: async () => { cancelCurrent(); stopped = true; },
        isStopped: async () => stopped,
        interrupt: async () => cancelCurrent(),
        send: async prompt => {
          send(prompt);
          currentCancelled = false;
          if (mode === 'permission') {
            emit({ type: 'permission_request', data: { id: 'native_permission', title: '修改文件', status: 'pending', operation: permissionOperation('acp_tool_call', 'edit', {}, [], [{ path: 'config.json' }]), options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
            await new Promise<void>(done => { currentRelease = done; });
            if (currentCancelled) return;
            currentRelease = undefined;
            emit({ type: 'text', data: { text: '审批处理完成' } });
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          } else if (mode === 'hang') {
            emit({ type: 'text', data: { text: '执行中' } });
            await gate;
            emit({ type: 'text', data: { text: '工作已完成' } });
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          } else if (options.answerChunks) {
            for (const text of options.answerChunks) emit({ type: 'text', data: { text } });
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          } else {
            emit({ type: 'text', data: { text: '工作已完成' } });
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          }
        },
        resolvePermission: async (id, approved) => {
          resolvePermission(id, approved);
          // 批准同样回一条非 pending 审批事件，清除待决记录后再放 send 续跑。
          emit({ type: 'permission_request', data: { id, title: '修改文件', status: approved ? 'approved' : 'rejected', options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
          currentRelease?.();
          currentRelease = undefined;
          return true;
        }
      };
      return driver;
    }
  });
  broker = new RelayAskBroker({ publish: async (sessionId: string, input: any) => { await runtime.publishSessionEvent(sessionId, 'text', { text: input.text, relay: input.kind, askId: input.askId }); } }, createRelayAskStore(repos.config));
  await broker.initialize();
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol, cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  // 包装（而非替换）真实 runtime.interrupt：既保留 actor 落库、状态流转的真实路径，
  // 又能断言 coordinator 透传了 (sessionId, runtimeTaskId, actor) 三参。
  const realInterrupt = runtime.interrupt.bind(runtime);
  runtime.interrupt = (async (sessionId: string, runtimeTaskId?: string, actor?: string) => {
    interrupt(sessionId, runtimeTaskId, actor);
    return realInterrupt(sessionId, runtimeTaskId, actor);
  }) as typeof runtime.interrupt;
  const config: StoredLarkConfig = { appId: 'cli_uxp0', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1_000, hideTraceOnComplete: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off',
    ...options.configPatch };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  let nextCard = 0;
  const cards = new Map<string, any>();
  const createCard = async ({ beforeSend, ...input }: any) => { await beforeSend?.(); const id = `om_card_${++nextCard}`; cards.set(id, structuredClone(input)); return { messageId: id }; };
  const service = {
    sendText: vi.fn(async (_input: unknown) => ({ messageId: `om_text_${++nextCard}` })),
    send: vi.fn(createCard), reply: vi.fn(createCard),
    uploadFile: vi.fn(async (input: any) => { await input.beforeSend?.(); return `file_${Math.random()}`; }), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async ({ beforeSend, ...input }: any) => { await beforeSend?.(); cards.set(input.messageId, structuredClone(input)); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string, emojiType = 'OK') => ({ messageId, reactionId: `reaction_${messageId}_${emojiType}` })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async (_openIds?: string[]) => [] as string[]),
    getContactUser: vi.fn(async (_id: string, _idType: 'open_id' | 'union_id'): Promise<{ openId: string; name?: string } | undefined> => undefined),
    listChatMembers: vi.fn(async (_input?: { chatId: string; pageToken?: string }): Promise<{
      items: Array<{ memberId: string }>; hasMore: boolean; pageToken?: string;
    }> => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', threadId: 'omt_topic', messageType: 'text', rawContent: JSON.stringify({ text: '已核实的引用材料' }), sender: { type: 'user' }, mentions: [] })),
    getMessageLink: vi.fn(async (messageId: string) => `https://applink.feishu.cn/example/${messageId}`),
    getChatPreflightInfo: vi.fn(async (chatId: string) => ({ name: chatId === 'oc_group' ? '测试甲群' : '测试乙群' })),
    getMessageItems: vi.fn(async () => [] as any[]),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array([65, 66, 67]), contentType: 'text/plain' })),
    downloadMessageResourceToFile: vi.fn(async (_messageId: string, _key: string, destination: string, signal?: AbortSignal) => {
      signal?.throwIfAborted(); await writeFile(destination, new Uint8Array([65, 66, 67])); signal?.throwIfAborted(); return { contentType: 'text/plain' };
    }),
    readDocument: vi.fn(async (url: string) => ({ url, title: '需求', text: '文档中的明确验收条件' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let groupManager: LarkGroupManager | undefined;
  if (options.managedGroup) {
    // 默认 access 模式即 all_chat_members：两名人类成员都能发言，但动态角色不带任何 actionGates。
    groupManager = new LarkGroupManager(repos, { client: () => ({
      getBotInfo: async () => ({ appName: config.appId, openId: 'ou_bot' }),
      checkApplicationIdentity: async () => ({ verified: true, reportedAppId: config.appId, tenantKey: 'synthetic-tenant' }),
      listChats: async () => ({ items: [{ chatId: 'oc_group', name: 'UXP0 群', chatMode: 'topic' }], hasMore: false }),
      listChatMembers: async () => ({ items: [
        { memberId: 'ou_alice', openId: 'ou_alice', name: 'Alice', memberType: 'user' },
        { memberId: 'ou_bob', openId: 'ou_bob', name: 'Bob', memberType: 'user' }
      ], hasMore: false, securityLimited: false }),
      getUserEmails: async () => []
    }) as any });
    await groupManager.sync(config.appId);
    await groupManager.save(config.appId, 'oc_group', { expectedRevision: 0, patch: {} });
  }
  const participation = typeof options.participation === 'function' ? options.participation(repos) : options.participation;
  // sendOnly：让 coordinator 看不到 dispatch，走同步 send 分支。
  const coordinatorRuntime = options.sendOnly ? new Proxy(runtime, { get: (target, key) => {
    if (key === 'dispatch') return undefined;
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) : runtime;
  const createCoordinator = () => new TestLarkCoordinator(coordinatorRuntime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', options.executionPolicy, groupManager, { store: repos.config, broker, participation, deferredCloseMs: 10 });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  await coordinator.startReconciliation(config);
  const stopAll = async () => { coordinator.stop(); release?.(); broker.close(); await broker.flush(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); };
  cleanups.push(stopAll);
  const interactions = async () => (await repos.config.list!(`lark.interaction.${config.appId}.`)).map(row => JSON.parse(row.value) as LarkInteraction);
  const storedConfig = async () => JSON.parse((await repos.config.get(larkBotsConfigKey)) ?? '[]') as StoredLarkConfig[];
  const saveConfig = async (patch: Partial<StoredLarkConfig>) => {
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...config, ...patch }]));
  };
  const channel = `lark-card:${config.appId}`;
  const waitDelivered = async (count: number) => vi.waitFor(async () => expect((await repos.channelMappings.list(channel))
    .filter(mapping => JSON.parse(mapping.extra ?? '{}').final_delivery_state === 'delivered')).toHaveLength(count));
  const releaseGate = () => release?.();
  return { cwd, repos, runtime, broker, config, coordinator, createCoordinator, service, cards, log, send, resolvePermission, interrupt, groupManager,
    interactions, storedConfig, saveConfig, channel, waitDelivered, releaseGate };
}

type H = Awaited<ReturnType<typeof harness>>;

const cardUpdates = (h: H, predicate: (input: any) => boolean) =>
  h.service.update.mock.calls.map(([input]) => input).filter(predicate);

// 移植自 create-cli.test.ts 的开放平台桩：覆盖 configurator 成功发布所需全部端点。
function repairClient() {
  let scopes = false; let events = false; let callbacks = false; let callbackMode = 0; let published = false;
  const postJson = vi.fn(async (path: string, body?: Record<string, unknown>): Promise<unknown> => {
    if (path.includes('/secret/')) return { data: { secret: 'SECRET' } };
    if (path.includes('/scope/all/')) return { data: { appScopeList: LARK_COMMON_TENANT_SCOPES.map((scopeName, i) => ({ scopeId: `s-${i}`, scopeName, status: published ? 5 : scopes ? 1 : 0 })) } };
    if (path.includes('/scope/update/')) { scopes = true; return { code: 0 }; }
    if (path.includes('/robot/switch/') || path.includes('/event/switch/')) return { code: 0 };
    if (path.includes('/event/update/')) { events = true; return { code: 0 }; }
    if (path === '/developers/v1/event/cli_uxp0') return { data: { eventMode: 4, appEvents: events ? [...LARK_REQUIRED_EVENTS] : [] } };
    if (path.includes('/callback/switch/')) { callbackMode = 4; return { code: 0 }; }
    if (path.includes('/callback/update/')) { callbacks = true; return { code: 0 }; }
    if (path === '/developers/v1/callback/cli_uxp0') return { data: { callbackMode, callbacks: callbacks ? ['card.action.trigger'] : [] } };
    // repair 走 configureLarkOpenPlatformApp 且不带 creatorUserId：首次发版前需回读可见范围。
    if (path.includes('/visible/online/')) return { data: {
      whiteList: { departments: [], members: [], groups: [], isAll: 0 },
      blackList: { departments: [], members: [], groups: [], isAll: 0 }
    } };
    if (path.includes('/app_version/list/')) return { data: { versions: published ? [{ versionId: 'v-1', appVersion: '0.0.1', versionStatus: 2 }] : [] } };
    if (path.includes('/app_version/create/')) { expect(body).toBeTruthy(); return { data: { versionId: 'v-1' } }; }
    if (path.includes('/publish/commit/')) { published = true; return { code: 0 }; }
    throw new Error(`Unexpected endpoint: ${path}`);
  });
  const postForm = vi.fn(async () => ({ data: { url: 'https://example.invalid/icon.png' } }));
  return { client: { apiOrigin: 'https://open.feishu.cn', postJson, postForm } };
}

const confirmValue = (appId = 'cli_uxp0') => buildRepairConfirmCard(appId).elements
  .flatMap((element: any) => element.behaviors ?? []).find((behavior: any) => behavior.type === 'callback')!.value as Record<string, unknown>;

describe('P0-1 他人操作二次确认 / overflow 门 / 行内审批反伪造', () => {
  it.each(['unrestricted', 'allowlisted', 'managed_member', 'managed_operator', 'managed_missing_requester', 'missing_identity'] as const)(
    '中断权限拒绝 %s，重复点击也不确认或改变任务', async kind => {
      const h = await harness('permission', { managedGroup: kind.startsWith('managed'),
        ...(kind === 'allowlisted' ? { configPatch: { allowedUsers: [{ openId: 'ou_alice' }, { openId: 'ou_bob' }] } } : {}) });
      if (kind === 'managed_operator') {
        const bot = (await h.groupManager!.groups()).groups[0]!.bots[0]!;
        const bob = (await h.groupManager!.members(h.config.appId, 'oc_group')).members.find(member => member.openId === 'ou_bob')!;
        await h.groupManager!.save(h.config.appId, 'oc_group', { expectedRevision: bot.binding!.revision, patch: {}, roleChanges: [
          { kind: 'create', principalId: bob.principalId, role: 'can_operate', operateScope: 'group_runs',
            actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } }
        ] });
      }
      await h.coordinator.handle(event('om_task', '等待批准'), h.config);
      await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
      const task = h.coordinator.parts.state.tasks.get('om_task')!;
      if (kind === 'managed_missing_requester') task.event = { ...task.event, senderOpenId: undefined };
      const update = vi.spyOn(task, 'requestUpdate');
      const value = { action: 'interrupt', task_id: 'om_task', turn: '1' };
      // 拒绝文案写真实原因，并附上配置名单里的发起人姓名；发起人缺失时只说「本轮发起人」。
      const requester = kind === 'managed_missing_requester' ? '' : ' Alice ';
      for (let click = 0; click < 2; click++) {
        expect(await h.coordinator.handleAction(value, kind === 'missing_identity' ? undefined : 'ou_bob'))
          .toEqual({ type: 'warning', content: `只有本轮发起人${requester}和管理员能中断正在执行的这一轮。部署者可在 Web 停止。` });
      }
      expect(h.interrupt).not.toHaveBeenCalled();
      expect(task.state).toBe('running');
      expect(task.interruptRequested).toBeFalsy();
      expect(update).not.toHaveBeenCalled();
      expect(h.coordinator.parts.state.foreignActionConfirmations.size).toBe(0);
    });

  it('管理员中断他人任务先确认，60 秒内二点放行并落传 actor；本人首点即执行', async () => {
    const h = await harness('permission', { managedGroup: true });
    const bot = (await h.groupManager!.groups()).groups[0]!.bots[0]!;
    const bob = (await h.groupManager!.members(h.config.appId, 'oc_group')).members.find(member => member.openId === 'ou_bob')!;
    await h.repos.roleAssignments.create({ id: 'bob_admin', channelBotId: bot.binding!.channelBotId,
      groupBindingId: bot.binding!.id, principalId: bob.principalId, role: 'admin', operateScope: 'none',
      actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } });
    await h.coordinator.handle(event('om_task', '等待批准'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    const [session] = await h.runtime.listSessions();
    const [runtimeTask] = await h.runtime.getTasks(session!.id);
    const value = { action: 'interrupt', task_id: 'om_task', turn: '1' };

    expect(await h.coordinator.handleAction(value, 'ou_bob', { messageId: 'om_card_1', chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' });
    expect(h.interrupt).not.toHaveBeenCalled();
    // 超过 60 秒的确认必须作废：下一次点击仍是警告，而不是直接放行。
    vi.setSystemTime(Date.now() + 61_000);
    expect(await h.coordinator.handleAction(value, 'ou_bob', { messageId: 'om_card_1', chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning' });
    expect(h.interrupt).not.toHaveBeenCalled();
    vi.useRealTimers();
    expect(await h.coordinator.handleAction(value, 'ou_bob', { messageId: 'om_card_1', chatId: 'oc_group' }))
      .toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(h.interrupt).toHaveBeenCalledOnce());
    expect(h.interrupt).toHaveBeenCalledWith(session!.id, runtimeTask!.id, 'ou_bob');

    // 发起人本人点击不拦：另起一个等待中的任务，首点即执行，actor 是本人。
    // 必须等到 om_self 自己的 pending 审批出现：被中断任务的审批记录仍留在 kv，
    // 只数 pending 总数会在新任务尚在排队（无 runtimeTaskId）时提前放行。
    await h.coordinator.handle(event('om_self', '自己的任务'), h.config);
    await vi.waitFor(async () => expect((await h.interactions())
      .filter(item => item.kind === 'permission' && item.state === 'pending' && item.event.messageId === 'om_self')).toHaveLength(1));
    const selfValue = { action: 'interrupt', task_id: 'om_self', turn: '1' };
    expect(await h.coordinator.handleAction(selfValue, 'ou_alice', { messageId: 'om_card_x', chatId: 'oc_group' }))
      .toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(h.interrupt).toHaveBeenCalledTimes(2));
    const selfSessionId = h.interrupt.mock.calls[1]![0];
    expect(h.interrupt.mock.calls[1]![2]).toBe('ou_alice');
    expect(selfSessionId).toBeTruthy();
  });

  it('取消结果卡显示实际中断人并冻结名称，心跳与旧卡重绘不重复查询', async () => {
    const h = await harness('permission', { managedGroup: true });
    h.service.getContactUser.mockImplementation(async (id: string) => id === 'ou_bob' ? { openId: id, name: 'Bob' } : { openId: id, name: 'Alice' });
    const bot = (await h.groupManager!.groups()).groups[0]!.bots[0]!;
    const bob = (await h.groupManager!.members(h.config.appId, 'oc_group')).members.find(member => member.openId === 'ou_bob')!;
    await h.repos.roleAssignments.create({ id: 'bob_cancel_admin', channelBotId: bot.binding!.channelBotId,
      groupBindingId: bot.binding!.id, principalId: bob.principalId, role: 'admin', operateScope: 'none',
      actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } });
    await h.coordinator.handle(event('om_cancel_actor', 'Alice 发起的任务'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    const value = { action: 'interrupt', task_id: 'om_cancel_actor', turn: '1' };
    const context = { messageId: 'om_card_cancel_actor', chatId: 'oc_group' };
    expect(await h.coordinator.handleAction(value, 'ou_bob', context)).toMatchObject({ type: 'warning' });
    expect(await h.coordinator.handleAction(value, 'ou_bob', context)).toMatchObject({ type: 'success' });
    await h.waitDelivered(1);

    expect(h.service.getContactUser).toHaveBeenCalledExactlyOnceWith('ou_bob', 'open_id', { sharedCircuit: false });
    expect(h.service.getContactUser).not.toHaveBeenCalledWith('ou_alice', 'open_id');
    const sent = [...h.service.send.mock.calls, ...h.service.reply.mock.calls].map(([input]) => input).find(input => input.cardKind === 'result' && input.taskId === 'om_cancel_actor')!;
    expect(sent).toMatchObject({ state: 'interrupted', statusLabel: '由 Bob 取消' });
    expect(JSON.stringify(buildLarkCard(sent))).toContain('由 Bob 取消');
    expect(JSON.stringify(buildLarkCard(sent))).not.toContain('由 Alice 取消');
    expect(callbackValues(buildLarkCard(sent)).filter(item => JSON.stringify(item).includes('Bob'))).toEqual([]);

    const task = h.coordinator.parts.state.tasks.get('om_cancel_actor')!;
    expect(task.finalCardInput).toMatchObject({ statusLabel: '由 Bob 取消' });
    await h.coordinator.parts.cards.refreshResultVerification(task, h.config);
    expect(h.service.getContactUser).toHaveBeenCalledOnce();
    expect(h.service.update.mock.calls.at(-1)![0]).toMatchObject({ taskId: 'om_cancel_actor', statusLabel: '由 Bob 取消' });

    const restored = await h.coordinator.parts.reconcile.restoreVerifyCardAction('om_cancel_actor', 1, { messageId: task.finalMessageId, chatId: 'oc_group' });
    await h.coordinator.parts.cards.refreshResultVerification(restored!, h.config);
    expect(h.service.getContactUser).toHaveBeenCalledOnce();
    expect(h.service.update.mock.calls.at(-1)![0]).toMatchObject({ taskId: 'om_cancel_actor', statusLabel: '由 Bob 取消' });
  });

  it('拒绝审批摘要旧菜单、伪造卡，且不触达执行端', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '等待批准'), h.config);
    const request = await vi.waitFor(async () => {
      const found = (await h.interactions()).find(item => item.kind === 'permission' && item.state === 'pending');
      if (!found) throw new Error('pending permission not ready');
      return found;
    });
    const reject = { dutydeck_workflow: 'reject', request_id: request.id, generation: request.boot };
    const approve = { dutydeck_workflow: 'approve', request_id: request.id, generation: request.boot };

    expect(await h.coordinator.handleAction(approve, 'ou_alice', { messageId: 'om_card_x', chatId: 'oc_group', actionTag: 'overflow', option: 'reject' }))
      .toMatchObject({ type: 'error', content: '该菜单不支持此操作，请回原请求处理。' });
    expect(await h.coordinator.handleAction(reject, 'ou_alice', { messageId: 'om_card_x', chatId: 'oc_group', actionTag: 'overflow', option: 'approve' }))
      .toMatchObject({ type: 'error' });
    // 不带 overflow 标记的伪造按钮同样拒绝。
    expect(await h.coordinator.handleAction(reject, 'ou_alice', { messageId: 'om_forged', chatId: 'oc_group' }))
      .toMatchObject({ type: 'error', content: '请回原请求卡片处理。' });
    expect(h.resolvePermission).not.toHaveBeenCalled();
  });

  it('workflow clicks on the original card preserve identity checks and defer closing', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_deferred', '等待批准'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    const request = (await h.interactions()).find(item => item.kind === 'permission' && item.state === 'pending')!;
    const messageId = request.cardId!;
    const respond = vi.spyOn(LarkWorkflowInteractions.prototype, 'respond');
    try {
      expect(await h.coordinator.handleAction({ dutydeck_workflow: 'approve', request_id: request.id, generation: request.boot },
        'ou_alice', { messageId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
      const input = respond.mock.calls.at(-1)![0];
      expect(input.deferClose).toBe(true);
      expect(input).toMatchObject({ callback: true, cardId: request.cardId, generation: request.boot });
      expect((await h.interactions()).find(item => item.id === request.id)).toMatchObject({ state: 'approved', closeMessage: expect.any(String) });
      expect(h.service.update.mock.calls.filter(([input]) => input.taskId === request.id)).toHaveLength(0);
      await vi.waitFor(async () => expect((await h.interactions()).find(item => item.id === request.id)!.cardClosedAt).toEqual(expect.any(String)), { timeout: 2_000 });
    } finally { respond.mockRestore(); }
  });

  it('/tasks 旧卡及伪造的审批回调无法决议，原卡的允许与拒绝各自只执行一次', async () => {
    const h = await harness('permission');
    for (const [index, action] of (['approve', 'reject'] as const).entries()) {
      const eventId = `om_permission_${index}`;
      await h.coordinator.handle(event(eventId, '需要审批的任务'), h.config);
      const request = await vi.waitFor(async () => {
        const record = (await h.interactions()).find(item => item.kind === 'permission' && item.event.messageId === eventId && item.cardId);
        if (!record) throw new Error('已发送的审批卡尚未准备好');
        return record;
      });
      const viewId = `om_tasks_${index}`;
      await h.coordinator.handle(event(viewId, '/tasks'), h.config);
      const [dashboardId, dashboard] = [...h.cards].find(([, card]) => card.taskId === viewId)!;
      expect(JSON.stringify(dashboard.elements)).toContain('[回原会话处理]');
      expect(callbackValues(dashboard).some(value => value.dutydeck_workflow)).toBe(false);
      expect(await h.repos.config.get(`lark.task_dashboard.${h.config.appId}.${dashboardId}`)).toBeTruthy();
      const value = { dutydeck_workflow: action, request_id: request.id, generation: request.boot };
      for (const source of [
        { messageId: dashboardId, chatId: 'oc_group' },
        { messageId: dashboardId, chatId: 'oc_group', actionTag: 'overflow', option: 'reject' },
        { messageId: 'om_forged', chatId: 'oc_group' },
        { messageId: request.cardId, chatId: 'oc_other' }
      ]) {
        expect((await h.coordinator.handleAction(value, 'ou_alice', source)).type).toBe('error');
      }
      expect(h.resolvePermission).toHaveBeenCalledTimes(index);
      const original = { messageId: request.cardId, chatId: 'oc_group' };
      expect((await h.coordinator.handleAction({ ...value, generation: 'stale_boot' }, 'ou_alice', original)).type).toBe('error');
      expect((await h.coordinator.handleAction(value, 'ou_alice', original)).type).toBe('success');
      expect(h.resolvePermission).toHaveBeenNthCalledWith(index + 1, 'native_permission', action === 'approve');
      expect((await h.coordinator.handleAction(value, 'ou_alice', original)).type).toBe('error');
      expect(h.resolvePermission).toHaveBeenCalledTimes(index + 1);
      await h.waitDelivered(index + 1);
    }
  });

  it('/tasks 取首条本进程待处理请求和首条验收记录', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_pending_priority', '需要审批的任务'), h.config);
    const request = await vi.waitFor(async () => {
      const record = (await h.interactions()).find(item => item.kind === 'permission' && item.cardId);
      if (!record) throw new Error('已发送的审批卡尚未准备好');
      return record;
    });
    vi.spyOn(h.coordinator.parts.core.workflows, 'list').mockResolvedValueOnce([
      { ...request, id: 'old_ask', kind: 'ask', boot: 'old_boot' },
      { ...request, id: 'first_result', kind: 'result' },
      request,
      { ...request, id: 'later_ask', kind: 'ask' },
      { ...request, id: 'later_result', kind: 'result', state: 'accepted' }
    ]);
    const [row] = await h.coordinator.parts.intake.taskDashboardEntries(event('om_dashboard_priority', '/tasks'), h.config);
    expect(row).toMatchObject({ taskId: request.taskId, status: 'waiting_for_permission', pendingApproval: { commandSummary: request.question }, feedback: 'pending' });
  });
});

describe('私聊 /tasks', () => {
  it('全部的首屏、翻页和刷新只显示群任务的会话名或通用标题，仍可返回原处', async () => {
    const h = await harness();
    const dm: Partial<LarkMessageEvent> = { chatId: 'oc_private', chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: [] };
    const command = 'printf release-internal';
    const code = 'const groupDraft = 123;';
    const group = event('om_unnamed_group', command);
    const named = event('om_named_group', code, { chatId: 'oc_other', threadId: undefined, rootId: undefined });
    const submit = async (message: LarkMessageEvent, count: number) => {
      await h.coordinator.handle(message, h.config);
      await h.waitDelivered(count);
      return (await h.repos.channelMappings.get(h.channel, message.messageId))!.sessionId;
    };

    const unnamedSession = await submit(group, 1);
    const namedSession = await submit(named, 2);
    await h.runtime.setSessionName(namedSession, '发布排查');
    for (let index = 0; index < 9; index++) {
      await submit(event(`om_dm_task_${index}`, `私聊原任务 ${index}`, dm), index + 3);
    }
    const [groupTask] = await h.runtime.getTasks(unnamedSession);
    await writeTaskReport(h.repos.config, { schemaVersion: 1, sessionId: unnamedSession, taskId: groupTask!.id, status: 'blocked', summary: '群内报告示例', reportedAt: new Date().toISOString() });
    const readReport = vi.spyOn(h.runtime, 'getSessionTaskReport');

    const dashboard = event('om_dm_all', '/tasks', dm);
    await h.coordinator.handle(dashboard, h.config);
    const [dashboardId] = [...h.cards].find(([, card]) => card.taskId === dashboard.messageId)!;
    const current = () => buildLarkCard(h.cards.get(dashboardId));
    const currentText = () => JSON.stringify(current());
    const clickPageTwo = () => h.coordinator.handleAction(
      callbackValues(current()).find(value => value.dutydeck_task_dashboard === 'page' && value.page === 2)!,
      'ou_alice', { messageId: dashboardId, chatId: dashboard.chatId });

    expect(currentText()).toContain('第 1/2 页，共 11 项');
    expect(currentText()).toContain('发布排查\\n');
    expect(currentText()).toContain('openChatId=oc_other');
    expect(currentText()).toContain('私聊原任务 0');
    expect(currentText()).toContain('openChatId=oc_private');
    expect(currentText()).not.toContain(code);

    expect(await clickPageTwo()).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(currentText()).toContain('第 2/2 页，共 11 项'));
    expect(currentText()).toContain('群任务\\n');
    expect(currentText()).toContain(`open_thread_id=${group.threadId}`);
    expect(currentText()).not.toContain(command);
    expect(currentText()).not.toContain('群内报告示例');
    expect(readReport).toHaveBeenCalled();
    expect(readReport).not.toHaveBeenCalledWith(unnamedSession);
    expect(readReport).not.toHaveBeenCalledWith(namedSession);

    await h.runtime.setSessionName(unnamedSession, '构建排查');
    expect(await clickPageTwo()).toMatchObject({ type: 'success' });
    expect(currentText()).toContain('第 2/2 页，共 11 项');
    await vi.waitFor(() => expect(currentText()).toContain('构建排查\\n'));
    expect(currentText()).toContain(`open_thread_id=${group.threadId}`);
    expect(currentText()).not.toContain(command);

    await h.coordinator.handle(event('om_original_group_tasks', '/tasks'), h.config);
    const originalGroup = [...h.cards.values()].find(card => card.taskId === 'om_original_group_tasks');
    const originalText = JSON.stringify(buildLarkCard(originalGroup));
    expect(originalText).toContain(`构建排查 · ${command}`);
    expect(originalText).toContain('群内报告示例');
    expect(originalText).not.toContain(code);
  });

  it('跨两个群逐请求分页，点击后复查权限，群视图和旧页码继续可用', async () => {
    const h = await harness('hang', { configPatch: { pushIntervalMs: 300 } });
    const first = event('om_first_group', '甲群原任务正文');
    const second = event('om_second_group', '乙群原任务正文', { chatId: 'oc_other', threadId: 'omt_other', rootId: 'om_other' });
    await h.coordinator.handle(first, h.config);
    await h.coordinator.handle(second, h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    const task = (id: string) => h.coordinator.parts.state.tasks.get(id)!;
    await h.runtime.setSessionName(task(second.messageId).sessionId!, '乙群会话名');
    const register = async (sessionId: string, count: number) => {
      for (let index = 0; index < count; index++) {
        void h.broker.register({ sessionId, question: `内部问题示例 ${index}`, timeoutMs: 60_000 });
        await vi.waitFor(() => expect(h.broker.listPending(sessionId)).toHaveLength(index + 1));
      }
    };
    await register(task(first.messageId).sessionId!, 5);
    await vi.waitFor(async () => expect((await h.interactions()).filter(record => record.kind === 'ask' && record.cardId)).toHaveLength(5));
    await register(task(second.messageId).sessionId!, 1);
    const asks = await vi.waitFor(async () => {
      const pending = (await h.interactions()).filter(record => record.kind === 'ask' && record.state === 'pending' && record.cardId);
      expect(pending).toHaveLength(6);
      return pending;
    });
    const last = asks.find(record => record.event.chatId === 'oc_other')!;

    const privateEvent = event('om_private_tasks', '/tasks', {
      chatId: 'oc_private', chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: []
    });
    await h.coordinator.handle(privateEvent, h.config);
    const [dashboardId] = [...h.cards].find(([, card]) => card.taskId === privateEvent.messageId)!;
    const current = () => buildLarkCard(h.cards.get(dashboardId));
    const click = (value: Record<string, unknown>, actor = 'ou_alice') =>
      h.coordinator.handleAction(value, actor, { messageId: dashboardId, chatId: privateEvent.chatId });
    const pendingTab = callbackValues(current()).find(value => value.view === 'pending')!;
    expect(await click(pendingTab, 'ou_bob')).toMatchObject({ type: 'warning' });
    expect(await click(pendingTab)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('第 1/2 页'));
    const pageOne = callbackValues(current()).filter(value => value.dutydeck_task_dashboard === 'open');
    expect(pageOne).toHaveLength(5);
    expect(new Set(pageOne.map(value => value.request_id)).size).toBe(5);
    expect(JSON.stringify(current())).toContain('Agent 提问 · 群任务');
    expect(JSON.stringify(current())).not.toMatch(/内部问题示例|原任务正文|dutydeck_workflow/);
    const next = callbackValues(current()).find(value => value.view === 'pending' && value.page === 2)!;
    expect(await click(next)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('第 2/2 页'));
    const sixth = callbackValues(current()).filter(value => value.dutydeck_task_dashboard === 'open');
    expect(sixth).toEqual([{ dutydeck_task_dashboard: 'open', view: 'pending', page: 2, request_id: last.id }]);
    expect(JSON.stringify(current())).toContain('测试乙群');
    expect(JSON.stringify(current())).toContain('Agent 提问 · 乙群会话名');
    expect(JSON.stringify(current())).not.toMatch(/内部问题示例|原任务正文/);

    // No link inferred from an ID alone. Wrong chat gives the original-topic fallback.
    await click(sixth[0]!);
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('[回原话题]'));
    expect(h.service.getMessageLink).not.toHaveBeenCalled();
    expect(JSON.stringify(current())).toContain('omt_other');
    h.service.getMessage.mockImplementation(async id => ({
      messageId: id, chatId: 'oc_other', threadId: 'omt_other', messageType: 'interactive',
      rawContent: '', sender: { type: 'app', id: h.config.appId }, mentions: []
    }));
    await click(sixth[0]!);
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('[打开原请求卡片]'));
    expect(h.service.getMessageLink).toHaveBeenCalledExactlyOnceWith(last.cardId);
    expect(JSON.stringify(current())).toContain(`[打开原请求卡片](https://applink.feishu.cn/example/${last.cardId})`);

    const changeMembership = (mode: 'denied' | 'unreadable') => h.service.listChatMembers.mockImplementation(async input => {
      if (mode === 'unreadable' && input?.chatId === 'oc_other') throw new Error('source unavailable');
      return { items: input?.chatId === 'oc_other' ? [] : [{ memberId: 'ou_alice' }], hasMore: false };
    });
    const releaseLink = Promise.withResolvers<void>();
    h.service.getMessageLink.mockImplementationOnce(async id => {
      await releaseLink.promise;
      return `https://applink.feishu.cn/example/${id}`;
    });
    try {
      expect(await click(sixth[0]!)).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(h.service.getMessageLink).toHaveBeenCalledTimes(2));
      changeMembership('denied');
    } finally { releaseLink.resolve(); }
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('已找到 5 项'));
    expect(JSON.stringify(current())).not.toContain(last.cardId!);
    const beforeDenied = h.cards.get(dashboardId);
    await click(sixth[0]!);
    await vi.waitFor(() => expect(h.cards.get(dashboardId)).not.toBe(beforeDenied));
    expect(h.service.getMessageLink).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(current())).toContain('已找到 5 项');
    expect(JSON.stringify(current())).not.toContain('测试乙群');
    expect(JSON.stringify(current())).not.toContain(last.cardId!);
    changeMembership('unreadable');
    await click(next);
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('部分来源暂不可读'));

    // Group view remains local and keeps the old page callback shape.
    await h.coordinator.handle(event('om_group_tasks', '/tasks 2'), h.config);
    const [groupId, group] = [...h.cards].find(([, card]) => card.taskId === 'om_group_tasks')!;
    expect(JSON.stringify(group)).toContain('甲群原任务正文');
    expect(JSON.stringify(group)).not.toMatch(/乙群原任务正文|task_dashboard_tabs/);
    expect(await h.coordinator.handleAction({ dutydeck_task_dashboard: 'page', page: 1 }, 'ou_alice',
      { messageId: groupId, chatId: first.chatId })).toMatchObject({ type: 'success' });
    expect((await h.coordinator.handleAction(pendingTab, 'ou_alice',
      { messageId: groupId, chatId: first.chatId })).type).toBe('warning');
    expect(h.broker.listPending()).toHaveLength(6);

    // Model a daemon restart, where the live broker waiters also end. Listener
    // recreation alone can legitimately reissue a new card for a live waiter.
    const sessionIds = [task(first.messageId).sessionId!, task(second.messageId).sessionId!];
    h.coordinator.stop();
    await Promise.all(sessionIds.map(id => h.broker.cancelSession(id, 'test daemon restart')));
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      expect(await restored.handleAction(pendingTab, 'ou_alice', { messageId: dashboardId, chatId: privateEvent.chatId })).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(callbackValues(current()).filter(value => value.dutydeck_task_dashboard === 'open')).toEqual([]));
      expect((await restored.handleAction({ dutydeck_workflow: 'answer', request_id: last.id, generation: last.boot, answer: '继续' },
        'ou_alice', { messageId: last.cardId, chatId: 'oc_other' })).type).toBe('error');
    } finally { restored.stop(); }
  });

  it('差异附件超时的提问不计入私聊待办，完整送达的原卡仍可定位和作答', async () => {
    const h = await harness('hang');
    const origin = event('om_diff_origin', '等待改动复核');
    await h.coordinator.handle(origin, h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const sessionId = h.coordinator.parts.state.tasks.get(origin.messageId)!.sessionId!;
    const owner = h.runtime.getActiveTaskContext(sessionId)!;
    expect(owner.taskId).toBeTruthy();
    h.broker.setContinuationChecker(createRelayContinuationChecker(h.runtime));
    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => ({ ...await reply(input), chatId: origin.chatId }));
    h.service.replyFile.mockRejectedValueOnce(new Error('attachment timeout'));
    const shortDiff = '--- a/notes.md\n+++ b/notes.md\n@@ -1 +1 @@\n-old\n+new\n';
    const register = (requestId: string, diff: string) => h.broker.register({
      sessionId, requestId, diff, question: '要采用此改动吗？', choices: [{ label: '采用', value: 'apply' }], timeoutMs: 60_000
    }, owner);
    const timedOut = register('timed-out-review', shortDiff.replace('new', '文'.repeat(12_000)));
    await vi.waitFor(() => expect(h.service.replyFile).toHaveBeenCalledOnce());
    const answer = register('delivered-review', shortDiff);
    const { missing, delivered } = await vi.waitFor(async () => {
      const interactions = (await h.interactions()).filter(record => record.diffDigest);
      expect(interactions).toHaveLength(2);
      const missing = interactions.find(record => !record.cardId)!;
      const delivered = interactions.find(record => record.cardId)!;
      expect(missing).toMatchObject({ state: 'pending', relayDeliveryStartedAt: expect.any(String) });
      expect(delivered).toMatchObject({ state: 'pending' });
      return { missing, delivered };
    });
    expect(await h.broker.result(sessionId, 'timed-out-review')).toMatchObject({ id: missing.nativeId, status: 'pending', continuation: 'available' });
    await expect(h.broker.answer(missing.nativeId, 'apply')).rejects.toMatchObject({ code: 'RELAY_DIFF_REVIEW_REQUIRED' });

    const dm = event('om_diff_dashboard', '/tasks', {
      chatId: 'oc_private', chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: []
    });
    await h.coordinator.handle(dm, h.config);
    const [messageId, initial] = [...h.cards].find(([, card]) => card.taskId === dm.messageId)!;
    const click = (value: Record<string, unknown>) => h.coordinator.handleAction(value, 'ou_alice', { messageId, chatId: dm.chatId });
    const current = () => h.cards.get(messageId);
    const pending = callbackValues(initial).find(value => value.view === 'pending')!;
    await click(pending);
    const open = await vi.waitFor(() => {
      const buttons = callbackValues(current()).filter(value => value.dutydeck_task_dashboard === 'open');
      expect(buttons).toEqual([expect.objectContaining({ request_id: delivered.id })]);
      expect(JSON.stringify(current())).toContain('已找到 1 项');
      expect(JSON.stringify(current())).toContain('部分请求尚未完整送达');
      return buttons[0]!;
    });
    h.service.getMessage.mockImplementation(async id => ({
      messageId: id, chatId: origin.chatId, threadId: origin.threadId!, messageType: 'interactive',
      rawContent: '', sender: { type: 'app', id: h.config.appId }, mentions: []
    }));
    await click(open);
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('[打开原请求卡片]'));
    expect(h.service.getMessageLink).toHaveBeenCalledExactlyOnceWith(delivered.cardId);
    await click({ ...open, request_id: missing.id });
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('该请求已处理、过期或当前不可查看'));
    expect(JSON.stringify(current())).not.toContain('[回原话题]');
    expect(h.service.getMessageLink).toHaveBeenCalledTimes(1);

    expect(await h.coordinator.handleAction({ dutydeck_workflow: 'answer', request_id: missing.id, generation: missing.boot, answer: 'apply' },
      'ou_alice', { messageId: delivered.cardId, chatId: origin.chatId })).toMatchObject({ type: 'error' });
    await h.coordinator.handle(event('om_diff_answer', '采用', { parentId: delivered.cardId }), h.config);
    await expect(answer).resolves.toMatchObject({ status: 'answered', answer: 'apply' });

    h.service.listChatMembers.mockResolvedValue({ items: [], hasMore: false });
    await click(pending);
    await vi.waitFor(() => expect(JSON.stringify(current())).toContain('暂无待你处理的请求'));
    expect(JSON.stringify(current())).not.toContain('部分请求尚未完整送达');
    expect(h.service.replyFile).toHaveBeenCalledOnce();
    await h.broker.cancelSession(sessionId, 'test cleanup');
    await expect(timedOut).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('权限第三页读完前回执，合并重复翻页并等已发的旧 PATCH 完成', async () => {
    const h = await harness('hang', { configPatch: { pushIntervalMs: 300 } });
    await h.coordinator.handle(event('om_slow_origin', '等待六个决定'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const sessionId = h.coordinator.parts.state.tasks.get('om_slow_origin')!.sessionId!;
    for (let index = 0; index < 6; index++) {
      void h.broker.register({ sessionId, question: `待答示例 ${index}`, timeoutMs: 60_000 });
    }
    await vi.waitFor(async () => expect((await h.interactions()).filter(record => record.kind === 'ask' && record.cardId)).toHaveLength(6));
    const dm = event('om_slow_dashboard', '/tasks', {
      chatId: 'oc_private', chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: []
    });
    await h.coordinator.handle(dm, h.config);
    const [messageId, initial] = [...h.cards].find(([, card]) => card.taskId === dm.messageId)!;
    const context = { messageId, chatId: dm.chatId };
    const click = (value: Record<string, unknown>) => h.coordinator.handleAction(value, 'ou_alice', context);
    const pending = callbackValues(initial).find(value => value.view === 'pending')!;
    const pageTwo = { ...pending, page: 2 };
    const membership = Promise.withResolvers<void>();
    h.service.listChatMembers.mockImplementation(async input => {
      if (!input?.pageToken) return { items: [], hasMore: true, pageToken: 'second' };
      if (input.pageToken === 'second') return { items: [], hasMore: true, pageToken: 'third' };
      await membership.promise;
      return { items: [{ memberId: 'ou_alice' }], hasMore: false };
    });
    const updates = () => cardUpdates(h, input => input.messageId === messageId);
    const displayed = (page: number) => expect(JSON.stringify(h.cards.get(messageId))).toContain(`第 ${page}/2 页`);
    try {
      let receipt: Awaited<ReturnType<typeof click>> | undefined;
      void click(pending).then(result => { receipt = result; });
      await vi.waitFor(() => expect(receipt).toMatchObject({ type: 'success', content: expect.stringContaining('正在刷新') }), { timeout: 2_000 });
      await vi.waitFor(() => expect(h.service.listChatMembers).toHaveBeenCalledWith(expect.objectContaining({ pageToken: 'third' })));
      expect(updates()).toHaveLength(0);
      expect(await click(pageTwo)).toMatchObject({ type: 'success' });
      expect(await click(pending)).toMatchObject({ type: 'success' });
      expect(await Promise.all([click(pageTwo), click(pageTwo)])).toEqual([
        expect.objectContaining({ type: 'success' }), expect.objectContaining({ type: 'success' })
      ]);
      expect(updates()).toHaveLength(0);
    } finally { membership.resolve(); }
    await vi.waitFor(() => displayed(2));
    expect(updates()).toHaveLength(1);
    expect(callbackValues(h.cards.get(messageId)).filter(value => value.dutydeck_task_dashboard === 'open')).toHaveLength(1);

    let sent = false;
    const patch = Promise.withResolvers<void>();
    const write = h.service.update.getMockImplementation()!;
    h.service.update.mockImplementation(async input => {
      if (input.messageId !== messageId || !JSON.stringify(input.elements).includes('第 1/2 页')) return write(input);
      // Model a PATCH that already passed its send guard and is waiting for its response.
      const { beforeSend, ...body } = input;
      await beforeSend();
      sent = true;
      await patch.promise;
      return write(body);
    });
    const previous = callbackValues(h.cards.get(messageId)).find(value => value.view === 'pending' && value.page === 1)!;
    try {
      expect(await click(previous)).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(sent).toBe(true));
      expect(await click(pageTwo)).toMatchObject({ type: 'success' });
      expect(updates()).toHaveLength(2);
      displayed(2);
    } finally { patch.resolve(); }
    await vi.waitFor(() => expect(updates()).toHaveLength(3));
    await vi.waitFor(() => displayed(2));
    expect(JSON.stringify(updates()[1].elements)).toContain('第 1/2 页');
    h.service.update.mockImplementation(write);

    const previousFrame = h.cards.get(messageId);
    const refresh = callbackValues(previousFrame).find(value => value.view === 'pending' && value.page === 2)!;
    h.service.update.mockImplementation(async input => {
      if (input.messageId === messageId) throw new Error('simulated update failure');
      return write(input);
    });
    expect(await click(refresh)).toMatchObject({ type: 'success', content: expect.stringContaining('可点刷新') });
    await vi.waitFor(() => expect(h.log.warn).toHaveBeenCalledWith(expect.anything(), '后台刷新私聊任务列表失败'));
    expect(h.cards.get(messageId)).toBe(previousFrame);
    h.service.update.mockImplementation(write);
    expect(await click(refresh)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(h.cards.get(messageId)).not.toBe(previousFrame));
    displayed(2);
  });

  it('本人可看等待审批的任务，但没有执行审批权限时待我处理为空', async () => {
    const h = await harness('permission', { configPatch: { highRiskAllowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] } });
    await h.coordinator.handle(event('om_view_only', '等待审批的任务'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(record => record.kind === 'permission' && record.cardId)).toBe(true));
    const privateEvent = event('om_view_only_tasks', '/tasks', {
      chatId: 'oc_private', chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: []
    });
    await h.coordinator.handle(privateEvent, h.config);
    const [dashboardId, all] = [...h.cards].find(([, card]) => card.taskId === privateEvent.messageId)!;
    expect(JSON.stringify(all.elements)).toContain('待审批');
    const pending = callbackValues(all).find(value => value.view === 'pending')!;
    expect((await h.coordinator.handleAction(pending, 'ou_alice', { messageId: dashboardId, chatId: privateEvent.chatId })).type).toBe('success');
    await vi.waitFor(() => expect(JSON.stringify(h.cards.get(dashboardId).elements)).toContain('暂无待你处理的请求'));
    expect(callbackValues(h.cards.get(dashboardId)).some(value => value.dutydeck_task_dashboard === 'open')).toBe(false);
    expect(h.resolvePermission).not.toHaveBeenCalled();
  });
});

describe('私聊 /tasks 待我处理里批量回答', () => {
  const dmPatch: Partial<LarkMessageEvent> = { chatId: 'oc_private', chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: [] };
  const elementsOf = (node: unknown, out: Array<Record<string, any>> = []): Array<Record<string, any>> => {
    if (Array.isArray(node)) for (const item of node) elementsOf(item, out);
    else if (node && typeof node === 'object') {
      out.push(node as Record<string, any>);
      for (const value of Object.values(node)) elementsOf(value, out);
    }
    return out;
  };

  async function answering(options: { managedGroup?: boolean } = {}) {
    const h = await harness('hang', { ...options, configPatch: { structuredAskCards: true, pushIntervalMs: 300 } });
    const asked = [
      { question: '发布用哪种方式？', choices: [{ label: '灰度发布', value: 'canary' }, { label: '全量发布', value: 'full' }] },
      { question: '要跑哪些检查？', choices: [{ label: '单元测试' }, { label: '端到端' }], multiple: true },
      { question: '版本号写什么？' }
    ];
    const outcomes: Promise<unknown>[] = [];
    const asks: LarkInteraction[] = [];
    for (const [index, input] of asked.entries()) {
      const origin = event(`om_batch_${index}`, `群里的任务正文 ${index}`, { threadId: `omt_batch_${index}`, rootId: `om_batch_${index}` });
      await h.coordinator.handle(origin, h.config);
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(index + 1));
      const sessionId = h.coordinator.parts.state.tasks.get(origin.messageId)!.sessionId!;
      outcomes.push(h.broker.register({ sessionId, timeoutMs: 60_000, ...input }));
      asks.push(await vi.waitFor(async () => {
        const record = (await h.interactions()).find(item => item.kind === 'ask' && item.question === input.question);
        expect(record?.cardId).toBeTruthy();
        return record!;
      }));
    }
    const dm = event('om_batch_dashboard', '/tasks', dmPatch);
    await h.coordinator.handle(dm, h.config);
    const [dashboardId, initial] = [...h.cards].find(([, card]) => card.taskId === dm.messageId)!;
    const current = () => h.cards.get(dashboardId);
    const text = () => JSON.stringify(current().elements);
    const context = { messageId: dashboardId, chatId: dm.chatId };
    const click = (value: Record<string, unknown>, actor = 'ou_alice') => h.coordinator.handleAction(value, actor, context);
    const pendingTab = callbackValues(initial).find(value => value.view === 'pending')!;
    await click(pendingTab);
    await vi.waitFor(() => expect(text()).toContain('task_answer_form'));
    const submitValue = () => callbackValues(current().elements).find(value => value.dutydeck_task_dashboard === 'answer')!;
    const first = submitValue();
    const values = (answers: Array<string | string[] | undefined>) => Object.fromEntries(answers.flatMap((answer, index) =>
      answer === undefined ? [] : [[`a_${asks[index]!.id}`, answer]]));
    const submit = (form: Record<string, unknown>, value: Record<string, unknown> = first, actor = 'ou_alice') =>
      click({ ...value, form_value: form }, actor);
    const settled = () => vi.waitFor(() => expect(text()).toContain('本次提交'));
    return { h, asks, outcomes, current, text, click, pendingTab, first, values, submit, settled, dashboardId, context };
  }

  it('列出问题原文和原卡同样的题型，只提交填了的题，原卡同步变成已回答', async () => {
    const t = await answering();
    const form = elementsOf(t.current().elements).find(element => element.tag === 'form')!;
    const controls = elementsOf(form).filter(element => ['select_static', 'multi_select_static', 'input'].includes(element.tag));
    expect(controls.map(element => [element.tag, element.name])).toEqual([
      ['select_static', `a_${t.asks[0]!.id}`], ['input', `o_${t.asks[0]!.id}`],
      ['multi_select_static', `a_${t.asks[1]!.id}`], ['input', `o_${t.asks[1]!.id}`],
      ['input', `a_${t.asks[2]!.id}`]
    ]);
    expect(controls.filter(element => 'initial_option' in element || 'initial_options' in element || 'default_value' in element || element.required)).toEqual([]);
    for (const question of ['发布用哪种方式？', '要跑哪些检查？', '版本号写什么？', '测试甲群']) expect(t.text()).toContain(question);
    expect(t.text()).not.toContain('群里的任务正文');
    expect(t.text()).toContain('会清掉已填但还没提交的内容');
    // 表单原样进入实际发出的卡。
    expect(elementsOf(buildLarkCard(t.current())).some(element => element.tag === 'form')).toBe(true);

    expect(await t.submit({ [`o_${t.asks[0]!.id}`]: '  ', [`a_${t.asks[2]!.id}`]: '' })).toEqual({ type: 'warning', content: '没有填写任何回答，什么都没有提交。' });
    expect(t.h.broker.listPending()).toHaveLength(3);

    expect(await t.submit(t.values(['canary', undefined, '2.4.0']))).toMatchObject({ type: 'success', content: expect.stringContaining('正在提交 2 条回答') });
    await t.settled();
    await expect(t.outcomes[0]).resolves.toMatchObject({ status: 'answered', answer: 'canary' });
    await expect(t.outcomes[2]).resolves.toMatchObject({ status: 'answered', answer: '2.4.0' });
    expect(t.h.broker.listPending()).toHaveLength(1);
    expect(t.text()).toContain('成功 2 条，未成功 0 条');
    expect(t.text()).toContain('第 1 条「发布用哪种方式？」：回答已送达原任务。');
    expect(t.text()).toContain('已找到 1 项');
    for (const index of [0, 2]) {
      const original = t.h.cards.get(t.asks[index]!.cardId!);
      expect(original.statusLabel).toBe('已回答');
      expect(JSON.stringify(original.elements)).toContain('<at id=ou_alice></at>');
    }
    expect(t.h.cards.get(t.asks[1]!.cardId!).statusLabel).toBe('待回答');
    // 同一张旧表单再交一次，只有第一次生效。
    expect(await t.submit(t.values(['full']))).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(t.text()).toContain('第 1 条「发布用哪种方式？」：没有提交。你已经回答过了。'));
    await expect(t.outcomes[0]).resolves.toMatchObject({ answer: 'canary' });
  });

  it('多选连同其他文字按原卡规则提交；单选同时填两处、伪造选项不提交，不影响其他题', async () => {
    const t = await answering();
    expect(await t.submit({ ...t.values(['canary', ['单元测试', '端到端']]), [`o_${t.asks[0]!.id}`]: '先观察一天', [`o_${t.asks[1]!.id}`]: '再跑类型检查' }))
      .toMatchObject({ type: 'success' });
    await t.settled();
    expect(t.text()).toContain('第 1 条「发布用哪种方式？」：没有提交。既选了选项又填了其他答案');
    await expect(t.outcomes[1]).resolves.toMatchObject({ answer: '所选项：单元测试、端到端\n补充文字：再跑类型检查' });
    expect(t.h.broker.listPending()).toHaveLength(2);

    const next = callbackValues(t.current().elements).find(value => value.dutydeck_task_dashboard === 'answer')!;
    expect(await t.submit({ ...t.values(['forged']), [`a_${t.asks[2]!.id}`]: '2.4.0' }, next)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(t.text()).toContain('提交的选项已失效'));
    await expect(t.outcomes[2]).resolves.toMatchObject({ answer: '2.4.0' });
    expect(t.h.broker.listPending()).toHaveLength(1);
  });

  it('原卡抢先回答或同时点击时只有第一次生效；提交进行中重复点击和翻页被挡住', async () => {
    const t = await answering();
    const original = (answer: string) => t.h.coordinator.handleAction(
      { dutydeck_workflow: 'answer', request_id: t.asks[0]!.id, generation: t.asks[0]!.boot, answer }, 'ou_alice',
      { messageId: t.asks[0]!.cardId!, chatId: 'oc_group' });
    const answer = vi.spyOn(t.h.broker, 'answer');
    expect(await original('full')).toMatchObject({ type: 'success' });
    const [first, second, paging] = await Promise.all([
      t.submit(t.values(['canary', undefined, '2.4.0'])), t.submit(t.values(['canary', undefined, '2.4.0'])), t.click(t.pendingTab)
    ]);
    expect(first).toMatchObject({ type: 'success' });
    expect(second).toEqual({ type: 'warning', content: '上一批回答还在提交，请稍候。' });
    expect(paging).toEqual({ type: 'warning', content: '上一批回答还在提交，请稍候。' });
    await t.settled();
    expect(t.text()).toContain('成功 1 条，未成功 1 条');
    expect(t.text()).toContain('第 1 条「发布用哪种方式？」：没有提交。你已经回答过了。');
    await expect(t.outcomes[0]).resolves.toMatchObject({ answer: 'full' });
    await expect(t.outcomes[2]).resolves.toMatchObject({ answer: '2.4.0' });
    expect(answer.mock.calls.filter(([id]) => id === t.asks[0]!.nativeId)).toHaveLength(1);

    // 原卡与列表同时提交同一题。
    const rest = callbackValues(t.current().elements).find(value => value.dutydeck_task_dashboard === 'answer')!;
    const [fromList, fromCard] = await Promise.all([
      t.submit({ [`a_${t.asks[1]!.id}`]: ['单元测试'] }, rest),
      t.h.coordinator.handleAction({ dutydeck_workflow: 'answer', request_id: t.asks[1]!.id, generation: t.asks[1]!.boot, multiple: true,
        form_value: { answer: ['端到端'] } }, 'ou_alice', { messageId: t.asks[1]!.cardId!, chatId: 'oc_group' })
    ]);
    expect(fromList).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(t.text()).toMatch(/第 \d 条「要跑哪些检查？」/));
    await t.outcomes[1];
    expect(answer.mock.calls.filter(([id]) => id === t.asks[1]!.nativeId)).toHaveLength(1);
    const listWon = t.text().includes('「要跑哪些检查？」：回答已送达原任务');
    expect(listWon).toBe((fromCard as { type: string }).type === 'error');
  });

  it('只认点击人：别人点击、夹带别人的提问、失去权限都不能答', async () => {
    const t = await answering();
    expect(await t.submit(t.values(['canary']), t.first, 'ou_bob')).toMatchObject({ type: 'warning', content: '请发送 /tasks 查看你自己的任务列表。' });
    const bobTask = event('om_bob_task', 'Bob 的任务', { senderOpenId: 'ou_bob', threadId: 'omt_bob', rootId: 'om_bob_task' });
    await t.h.coordinator.handle(bobTask, t.h.config);
    await vi.waitFor(() => expect(t.h.send).toHaveBeenCalledTimes(4));
    const sessionId = t.h.coordinator.parts.state.tasks.get(bobTask.messageId)!.sessionId!;
    void t.h.broker.register({ sessionId, question: 'Bob 的问题', timeoutMs: 60_000 });
    const bobs = await vi.waitFor(async () => {
      const record = (await t.h.interactions()).find(item => item.question === 'Bob 的问题');
      expect(record?.cardId).toBeTruthy();
      return record!;
    });
    // ou_alice 是高风险审批人，原卡允许代答；列表不允许。
    expect(await t.submit({ [`a_${bobs.id}`]: '代答' }, { ...t.first, items: [{ id: bobs.id, generation: bobs.boot, number: 1 }] })).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(t.text()).toContain('第 1 条：没有提交。没有权限，列表里只能回答自己发起的任务。'));
    expect(t.text()).not.toContain('Bob 的问题');
    expect(t.h.broker.listPending()).toHaveLength(4);

    await t.h.saveConfig({ allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }], highRiskAllowedUsers: [] });
    expect(await t.submit(t.values(['canary', undefined, '2.4.0']))).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(t.text()).toContain('成功 0 条，未成功 2 条'));
    expect(t.text()).toContain('没有权限：当前账号无权操作此任务。');
    expect(t.h.broker.listPending()).toHaveLength(4);
  });

  it('提交时任务已结束只报那一条，其他照常', async () => {
    const t = await answering();
    // 任务刚结束、原卡还没来得及收口：提问仍记为待答，以任务状态为准。
    const read = t.h.runtime.getTask.bind(t.h.runtime);
    vi.spyOn(t.h.runtime, 'getTask').mockImplementation(async (sessionId, taskId) => {
      const task = await read(sessionId, taskId);
      return task && sessionId === t.asks[0]!.sessionId ? { ...task, status: 'completed' as const } : task;
    });
    expect(await t.submit(t.values(['canary', undefined, '2.4.0']))).toMatchObject({ type: 'success' });
    await t.settled();
    expect(t.text()).toContain('第 1 条「发布用哪种方式？」：没有提交。任务已经结束。');
    expect(t.text()).toContain('第 3 条「版本号写什么？」：回答已送达原任务。');
    await expect(t.outcomes[2]).resolves.toMatchObject({ answer: '2.4.0' });
  });

  it('审批请求没有可提交的控件，伪造成回答提交也不会批准', async () => {
    const h = await harness('permission', { configPatch: { structuredAskCards: true } });
    await h.coordinator.handle(event('om_batch_permission', '等待审批的任务'), h.config);
    const record = await vi.waitFor(async () => {
      const found = (await h.interactions()).find(item => item.kind === 'permission' && item.cardId);
      expect(found).toBeTruthy();
      return found!;
    });
    const dm = event('om_batch_permission_dashboard', '/tasks', dmPatch);
    await h.coordinator.handle(dm, h.config);
    const [dashboardId, initial] = [...h.cards].find(([, card]) => card.taskId === dm.messageId)!;
    const context = { messageId: dashboardId, chatId: dm.chatId };
    await h.coordinator.handleAction(callbackValues(initial).find(value => value.view === 'pending')!, 'ou_alice', context);
    await vi.waitFor(() => expect(JSON.stringify(h.cards.get(dashboardId).elements)).toContain('定位原请求'));
    expect(elementsOf(h.cards.get(dashboardId).elements).filter(element => ['form', 'input', 'select_static', 'multi_select_static'].includes(element.tag))).toEqual([]);

    await h.coordinator.handleAction({ dutydeck_task_dashboard: 'answer', view: 'pending', page: 1,
      items: [{ id: record.id, generation: record.boot, number: 1 }], form_value: { [`a_${record.id}`]: 'approve' } }, 'ou_alice', context);
    await vi.waitFor(() => expect(JSON.stringify(h.cards.get(dashboardId).elements)).toContain('审批和确认只能在原卡上处理。'));
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect((await h.interactions()).find(item => item.id === record.id)?.state).toBe('pending');
  });

  it('群里的任务列表不提供作答控件，也不带问题原文', async () => {
    const t = await answering();
    await t.h.coordinator.handle(event('om_batch_group_list', '/tasks'), t.h.config);
    const [groupId, card] = [...t.h.cards].find(([, item]) => item.taskId === 'om_batch_group_list')!;
    expect(elementsOf(card.elements).filter(element => ['form', 'input', 'select_static', 'multi_select_static'].includes(element.tag))).toEqual([]);
    expect(JSON.stringify(card.elements)).not.toMatch(/发布用哪种方式|版本号写什么/);
    expect(JSON.stringify(card.elements)).toContain('这里不能作答');
    expect(await t.h.coordinator.handleAction({ ...t.first, form_value: t.values(['canary']) }, 'ou_alice',
      { messageId: groupId, chatId: 'oc_group' })).toMatchObject({ type: 'warning' });
    expect(t.h.broker.listPending()).toHaveLength(3);
  });

  it('服务重启后旧列表卡提交给出明确原因', async () => {
    const t = await answering();
    const sessionIds = t.asks.map(record => record.sessionId);
    t.h.coordinator.stop();
    await Promise.all(sessionIds.map(id => t.h.broker.cancelSession(id, 'test daemon restart')));
    const restored = t.h.createCoordinator();
    try {
      await restored.initializeWorkflows(t.h.config);
      await restored.startReconciliation(t.h.config);
      expect(await restored.handleAction({ ...t.first, form_value: t.values(['canary']) }, 'ou_alice', t.context)).toMatchObject({ type: 'success' });
      await vi.waitFor(() => expect(t.text()).toContain('服务重启过，原任务不再等这个回答。'));
      expect(t.text()).toContain('成功 0 条，未成功 1 条');
    } finally { restored.stop(); }
  });

  it('群变成外部群后不再列出，旧列表卡也不能提交', async () => {
    const t = await answering({ managedGroup: true });
    await t.h.repos.config.set(chatFactsKey(t.h.config.appId, 'oc_group'), JSON.stringify({ name: '测试甲群', external: true, observedAt: new Date().toISOString() }));
    expect(await t.submit(t.values(['canary']))).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(t.text()).toContain('成功 0 条，未成功 1 条'));
    expect(t.text()).toContain('第 1 条：没有提交。没有权限');
    expect(t.text()).not.toContain('发布用哪种方式');
    expect(t.text()).toContain('暂无待你处理的请求');
    expect(t.h.broker.listPending()).toHaveLength(3);
  });

  it('结果写不回列表卡时另发一张结果卡', async () => {
    const t = await answering();
    const write = t.h.service.update.getMockImplementation()!;
    t.h.service.update.mockImplementation(async input => {
      if (input.messageId === t.dashboardId) throw new Error('simulated update failure');
      return write(input);
    });
    expect(await t.submit(t.values(['canary']))).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(t.h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: t.dashboardId,
      idempotencyKey: expect.stringContaining('task_answers_'), elements: [expect.objectContaining({ content: expect.stringContaining('成功 1 条') })] })));
  });
});

describe('S2 /help 只读翻页鉴权', () => {
  it('翻页成功 PATCH；停用/非白名单/非法页码分别拒绝', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_help', '/help'), h.config);
    const helpCard = [...h.cards.values()].find(card => card.taskId === 'om_help')!;
    const nextPage = callbackValues(helpCard).find(value => 'dutydeck_help_page' in value)!;
    expect(nextPage).toBeTruthy();
    const context = { messageId: 'om_help', chatId: 'oc_group' };
    const before = h.service.update.mock.calls.length;

    expect(await h.coordinator.handleAction(nextPage, 'ou_alice', context)).toMatchObject({ type: 'success' });
    expect(h.service.update).toHaveBeenCalledTimes(before + 1);
    // 只断言翻到了第 2 页；总页数随注册表里可用命令数变化（当前 13 条、每页 6 条）。
    expect(String(h.service.update.mock.calls.at(-1)![0].markdown)).toMatch(/第 2\/\d+ 页/);

    await h.saveConfig({ listening: false });
    expect(await h.coordinator.handleAction(nextPage, 'ou_alice', context)).toMatchObject({ type: 'warning' });
    await h.saveConfig({ listening: true, allowedUsers: [{ openId: 'ou_carol', name: 'Carol' }] });
    expect(await h.coordinator.handleAction(nextPage, 'ou_alice', context)).toMatchObject({ type: 'warning', content: '当前账号无权使用命令帮助。' });
    await h.saveConfig({ allowedUsers: [] });
    expect(await h.coordinator.handleAction({ dutydeck_help_page: '1', page: 'x' }, 'ou_alice', context)).toMatchObject({ type: 'error' });
  });
});

describe('S4 文件型结果验收 reaction：先查 kv 后写、重启不重复、内联结果/同卡不加', () => {
  async function fileHarness(extra: Parameters<typeof harness>[1] = {}) {
    const h = await harness('normal', { answerChunks: [`开头\n${'完整结果🙂'.repeat(5000)}\n末尾`], ...extra });
    await h.coordinator.handle(event('om_file', '生成长结果'), h.config);
    await h.waitDelivered(1);
    expect(h.service.replyFile).toHaveBeenCalledOnce();
    const [mapping] = await h.repos.channelMappings.list(h.channel);
    const saved = JSON.parse(mapping!.extra!);
    expect(saved.final_elements).toEqual(expect.arrayContaining([expect.objectContaining({ element_id: 'result_attachment' })]));
    expect(saved.final_attachment_message_id).toBeTruthy();
    const id = createHash('sha256').update([h.config.appId, mapping!.sessionId, saved.runtime_task_id, saved.turn, 'result', saved.runtime_task_id, ''].join('\0')).digest('hex').slice(0, 24);
    const record: LarkInteraction = {
      appId: h.config.appId, sessionId: mapping!.sessionId, taskId: saved.runtime_task_id, turn: saved.turn,
      event: event(mapping!.externalId, saved.prompt, { chatId: saved.chat_id, chatType: saved.chat_type, threadId: saved.thread_id, senderOpenId: saved.sender_open_id, mentions: [] }),
      id, boot: 'legacy_boot', kind: 'result', nativeId: saved.runtime_task_id, question: '结果验收', state: 'pending',
      cardId: saved.final_message_id, relatedCardIds: [saved.final_attachment_message_id], updatedAt: new Date().toISOString()
    };
    await h.repos.config.set(`lark.interaction.${h.config.appId}.${id}`, JSON.stringify(record));
    return { h, record, fileMessageId: saved.final_attachment_message_id as string };
  }

  it('引用文件消息「验收通过」补一次 CheckMark 并落 kv，二次对账不重复', async () => {
    const { h, fileMessageId } = await fileHarness();
    await h.coordinator.handle(event('om_accept', '验收通过', { parentId: fileMessageId, mentions: [] }), h.config);
    await vi.waitFor(() => expect(h.service.addReaction.mock.calls
      .filter(([messageId, emojiType]) => messageId === fileMessageId && emojiType === 'CheckMark')).toHaveLength(1));
    expect(h.service.addReaction).toHaveBeenCalledWith(fileMessageId, 'CheckMark');
    expect(await h.repos.config.get(reactionDedupeKey(h.config.appId, fileMessageId, 'CheckMark'))).toBeTruthy();
    // 重启后对账循环会反复刷新验收状态：kv 命中，绝不重复打表情。
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(h.service.addReaction.mock.calls.filter(([id]) => id === fileMessageId)).toHaveLength(1);
    } finally { restored.stop(); }
  });

  it('reads only the addressed historical card for interaction authorization and retains the feedback refresh check', async () => {
    const { h, record } = await fileHarness();
    h.coordinator.stop();
    const mapping = (await h.repos.channelMappings.get(h.channel, record.event.messageId))!;
    for (let index = 0; index < 8; index++) await h.repos.channelMappings.save({ ...mapping, id: `history-${index}`, externalId: `om_history_${index}` });
    const list = vi.spyOn(h.repos.channelMappings, 'list'), get = vi.spyOn(h.repos.channelMappings, 'get');
    const authorize = (target: LarkInteraction, actor = 'ou_alice') => h.coordinator.parts.core.authorizeInteraction(target, actor, 'run.interrupt');
    expect(await authorize(record)).toBe(true);
    expect(await authorize({ ...record, sessionId: 'another-session' })).toBe(false);
    expect(await authorize({ ...record, event: { ...record.event, chatId: 'another-chat' } })).toBe(false);
    expect(await authorize({ ...record, turn: record.turn + 1 })).toBe(false);
    expect(await authorize({ ...record, taskId: 'another-task' })).toBe(false);
    expect(await authorize(record, 'ou_bob')).toBe(false);
    expect(list).not.toHaveBeenCalled();
    expect(get.mock.calls).toEqual(Array.from({ length: 6 }, () => [h.channel, record.event.messageId]));

    await h.repos.config.set(`lark.interaction.${h.config.appId}.${record.id}`, JSON.stringify({ ...record, state: 'accepted' }));
    get.mockClear();
    const interactionList = vi.spyOn(h.repos.config, 'list');
    await h.coordinator.parts.cards.refreshResultFeedback(h.config, record.id);
    expect(interactionList.mock.calls.filter(([prefix]) => prefix.startsWith('lark.interaction.'))).toHaveLength(0);
    expect(get.mock.calls.filter(([channel]) => channel === h.channel)).toEqual([[h.channel, record.event.messageId], [h.channel, record.event.messageId]]);
    expect(list).not.toHaveBeenCalled();
    expect(JSON.parse((await h.repos.channelMappings.get(h.channel, record.event.messageId))!.extra!).result_feedback_state).toBe('accepted');

    await h.repos.config.set(`lark.interaction.${h.config.appId}.${record.id}`, JSON.stringify({ ...record, state: 'needs_changes' }));
    h.service.update.mockImplementationOnce(async (input: any) => {
      const current = (await h.repos.channelMappings.get(h.channel, record.event.messageId))!;
      await h.repos.channelMappings.save({ ...current, extra: JSON.stringify({ ...JSON.parse(current.extra!), result_feedback_state: 'concurrent-update' }) });
      return { messageId: input.messageId };
    });
    await h.coordinator.parts.cards.refreshResultFeedback(h.config, record.id);
    expect(JSON.parse((await h.repos.channelMappings.get(h.channel, record.event.messageId))!.extra!).result_feedback_state).toBe('concurrent-update');
  });

  it('does not overwrite a mapping recreated with the same external id during feedback refresh', async () => {
    // 该用例要开第二个 SQLite 连接模拟跨进程并发删行，必须用文件库。
    const { h, record } = await fileHarness({ dbFile: true });
    h.coordinator.stop();
    const mapping = (await h.repos.channelMappings.get(h.channel, record.event.messageId))!;
    expect(JSON.parse(mapping.extra!).final_delivery_state).toBe('delivered');
    const replacement = { ...mapping, id: `${mapping.id}-replacement` };
    await h.repos.config.set(`lark.interaction.${h.config.appId}.${record.id}`, JSON.stringify({ ...record, state: 'accepted' }));
    h.service.update.mockImplementationOnce(async (input: any) => {
      const db = new Database(join(h.cwd, 'state.db'));
      try { expect(db.prepare('DELETE FROM channel_mappings WHERE id = ?').run(mapping.id).changes).toBe(1); }
      finally { db.close(); }
      await h.repos.channelMappings.save(replacement);
      return { messageId: input.messageId };
    });
    const save = vi.spyOn(h.repos.channelMappings, 'save');
    await h.coordinator.parts.cards.refreshResultFeedback(h.config, record.id);
    expect(h.service.update).toHaveBeenCalled();
    expect(save).toHaveBeenCalledExactlyOnceWith(replacement);
    expect(await h.repos.channelMappings.get(h.channel, record.event.messageId)).toEqual(replacement);
  });

  it('refreshes a batch of accepted historical results without listing interactions for each result', async () => {
    const { h, record } = await fileHarness();
    h.coordinator.stop();
    const count = 100;
    for (let index = 0; index < count; index++) {
      const id = `accepted_history_${index}`;
      await h.repos.config.set(`lark.interaction.${h.config.appId}.${id}`, JSON.stringify({ ...record, id, state: 'accepted' }));
    }
    // Persisted feedback already matches; recovery must still read every addressed record.
    await h.coordinator.parts.cards.refreshResultFeedback(h.config, 'accepted_history_0');
    const list = vi.spyOn(h.repos.config, 'list'), get = vi.spyOn(h.repos.config, 'get');
    for (let index = 0; index < count; index++) await h.coordinator.parts.cards.refreshResultFeedback(h.config, `accepted_history_${index}`);
    expect(list.mock.calls.filter(([prefix]) => prefix.startsWith('lark.interaction.'))).toHaveLength(0);
    expect(get.mock.calls.filter(([key]) => key.startsWith(`lark.interaction.${h.config.appId}.`))).toHaveLength(count);
    expect(list.mock.calls.filter(([prefix]) => prefix === 'lark.explicit_final.')).toHaveLength(count);
    expect(h.service.addReaction.mock.calls.filter(([id]) => id === record.relatedCardIds![0])).toHaveLength(1);
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      list.mockClear();
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(list.mock.calls.filter(([prefix]) => prefix.startsWith('lark.interaction.'))).toHaveLength(3);
      expect(list.mock.calls.filter(([prefix]) => prefix === 'lark.explicit_final.')).toHaveLength(2);
      expect(h.service.addReaction.mock.calls.filter(([id]) => id === record.relatedCardIds![0])).toHaveLength(1);
    } finally { restored.stop(); }
  });

  it('「需要修改」补 Typing；内联结果与 final_message_id 同卡两种形态均不加 reaction', async () => {
    const changes = await fileHarness();
    expect(await changes.h.coordinator.handleAction(
      { dutydeck_workflow: 'changes', request_id: changes.record.id, generation: changes.record.boot },
      'ou_alice', { messageId: changes.record.cardId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(changes.h.service.addReaction.mock.calls
      .filter(([messageId, emojiType]) => messageId === changes.fileMessageId && emojiType === 'Typing')).toHaveLength(1));

    // 内联（卡片内元素）结果：验收只 PATCH 卡片，不打 reaction。
    const inline = await harness();
    await inline.coordinator.handle(event('om_inline', '生成短结果'), inline.config);
    await inline.waitDelivered(1);
    const [inlineMapping] = await inline.repos.channelMappings.list(inline.channel);
    const inlineSaved = JSON.parse(inlineMapping!.extra!);
    expect(inlineSaved.final_elements).toBeTruthy();
    const inlineId = createHash('sha256').update([inline.config.appId, inlineMapping!.sessionId, inlineSaved.runtime_task_id, inlineSaved.turn, 'result', inlineSaved.runtime_task_id, ''].join('\0')).digest('hex').slice(0, 24);
    await inline.repos.config.set(`lark.interaction.${inline.config.appId}.${inlineId}`, JSON.stringify({
      appId: inline.config.appId, sessionId: inlineMapping!.sessionId, taskId: inlineSaved.runtime_task_id, turn: inlineSaved.turn,
      event: event(inlineMapping!.externalId, inlineSaved.prompt, { chatId: inlineSaved.chat_id, chatType: inlineSaved.chat_type, threadId: inlineSaved.thread_id, senderOpenId: inlineSaved.sender_open_id, mentions: [] }),
      id: inlineId, boot: 'legacy_boot', kind: 'result', nativeId: inlineSaved.runtime_task_id, question: '结果验收', state: 'pending',
      cardId: inlineSaved.final_message_id, updatedAt: new Date().toISOString()
    } satisfies LarkInteraction));
    expect(await inline.coordinator.handleAction(
      { dutydeck_workflow: 'accept', request_id: inlineId, generation: 'legacy_boot' },
      'ou_alice', { messageId: inlineSaved.final_message_id, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    expect(inline.service.addReaction.mock.calls.filter(([id]) => id === inlineSaved.final_message_id)).toHaveLength(0);
    // 结果反馈 PATCH 的是独立结果卡，必须标 result；过程卡冻结帧仍是 process。
    await vi.waitFor(() => expect(inline.service.update).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: inlineSaved.final_message_id, cardKind: 'result' })));
    expect(inline.service.update.mock.calls
      .filter(([input]) => input.messageId === inlineSaved.card_message_id)
      .every(([input]) => input.cardKind === 'process')).toBe(true);

    // final_message_id === card_message_id（终态 PATCH 在过程卡自身的旧形态）：不加 reaction。
    const same = await harness();
    await same.coordinator.handle(event('om_same', '生成短结果'), same.config);
    await same.waitDelivered(1);
    const [sameMapping] = await same.repos.channelMappings.list(same.channel);
    const sameSaved = JSON.parse(sameMapping!.extra!);
    const patched = { ...sameSaved, final_message_id: sameSaved.card_message_id };
    delete patched.final_elements;
    await same.repos.channelMappings.save({ ...sameMapping!, extra: JSON.stringify(patched) });
    const sameId = createHash('sha256').update([same.config.appId, sameMapping!.sessionId, patched.runtime_task_id, patched.turn, 'result', patched.runtime_task_id, ''].join('\0')).digest('hex').slice(0, 24);
    await same.repos.config.set(`lark.interaction.${same.config.appId}.${sameId}`, JSON.stringify({
      appId: same.config.appId, sessionId: sameMapping!.sessionId, taskId: patched.runtime_task_id, turn: patched.turn,
      event: event(sameMapping!.externalId, patched.prompt, { chatId: patched.chat_id, chatType: patched.chat_type, senderOpenId: patched.sender_open_id, mentions: [] }),
      id: sameId, boot: 'legacy_boot', kind: 'result', nativeId: patched.runtime_task_id, question: '结果验收', state: 'pending',
      cardId: patched.card_message_id, updatedAt: new Date().toISOString()
    } satisfies LarkInteraction));
    expect(await same.coordinator.handleAction(
      { dutydeck_workflow: 'accept', request_id: sameId, generation: 'legacy_boot' },
      'ou_alice', { messageId: patched.card_message_id, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    expect(same.service.addReaction.mock.calls.filter(([id]) => id === patched.card_message_id)).toHaveLength(0);
  });
});

describe('P0-4 群卡 @ 发起人：默认关字节不变，开启只在审批/终态新消息，排队/心跳/私聊不 @', () => {
  it('默认关闭时审批卡与结果卡均无 @', async () => {
    const h = await harness('permission');
    await h.coordinator.handle(event('om_task', '等待批准'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    const approvalCard = [...h.cards.values()].find(card => card.awaitingHuman)!;
    expect(JSON.stringify(approvalCard)).not.toContain('group_mention');
    expect(JSON.stringify(approvalCard)).not.toContain('<at');
  });

  it('开启后群审批卡与终态新消息 @ 发起人；过程卡 PATCH、排队/心跳帧不 @；私聊不 @', async () => {
    const h = await harness('normal', { configPatch: { groupCardMention: true } });
    await h.coordinator.handle(event('om_task', '完成目标'), h.config);
    await h.waitDelivered(1);
    const resultCard = [...h.cards.values()].find(card => card.state === 'completed' && Array.isArray(card.elements)
      && card.elements.some((element: any) => element.element_id === 'final_output'))!;
    expect(resultCard).toBeTruthy();
    const mention = resultCard.elements.find((element: any) => element.element_id === 'group_mention');
    expect(mention).toMatchObject({ tag: 'markdown', content: '<at id=ou_alice></at>' });
    expect(resultCard.elements.at(-1)?.element_id).toBe('group_mention');
    // 过程卡的每一帧 PATCH（含排队/运行）都不得携带 @。
    for (const [input] of h.service.update.mock.calls) {
      expect(JSON.stringify(input)).not.toContain('group_mention');
      expect(JSON.stringify(input)).not.toContain('<at');
    }

    // 审批卡同口径。
    const p = await harness('permission', { configPatch: { groupCardMention: true } });
    await p.coordinator.handle(event('om_perm', '等待批准'), p.config);
    await vi.waitFor(async () => expect((await p.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    const approvalCard = [...p.cards.values()].find(card => card.awaitingHuman)!;
    const approvalMention = approvalCard.elements.find((element: any) => element.element_id === 'group_mention');
    expect(approvalMention).toMatchObject({ tag: 'markdown', content: '<at id=ou_alice></at>' });
    expect(approvalCard.elements[0]?.element_id).toBe('group_mention');

    // 私聊即使开启也不 @。
    const dm = await harness('normal', { configPatch: { groupCardMention: true } });
    await dm.coordinator.handle(event('om_dm', '完成目标', { chatType: 'p2p', chatId: 'oc_dm', threadId: undefined }), dm.config);
    await dm.waitDelivered(1);
    expect(JSON.stringify([...dm.cards.values()])).not.toContain('<at');
  });

  it('发起人是机器人时终态卡不 @ 回去，发送方类型落库供重启对账同口径判断', async () => {
    // 机器人之间互相 @ 正是刷屏回路的燃料：回执卡不该再往回路里添一次 @。
    const h = await harness('normal', { configPatch: { groupCardMention: true } });
    await h.coordinator.handle(event('om_bot_task', '完成目标', { senderOpenId: 'ou_peer_bot', senderType: 'app' }), h.config);
    await h.waitDelivered(1);
    expect(JSON.stringify([...h.cards.values()])).not.toContain('group_mention');
    expect(JSON.stringify([...h.cards.values()])).not.toContain('<at');
    // 重启对账补发走的是持久化记录，没有 sender_type 就只能凭 open_id 判断，@ 会重新漏出去。
    const mapping = (await h.repos.channelMappings.list(h.channel)).find(item => item.externalId === 'om_bot_task')!;
    expect(JSON.parse(mapping.extra!).sender_type).toBe('app');
  });

  it('重启对账补发不重复：终态消息保持恰好一枚 @，且不新发结果卡', async () => {
    const h = await harness('normal', { configPatch: { groupCardMention: true } });
    const taskById = vi.spyOn(h.runtime, 'getTask');
    await h.coordinator.handle(event('om_task', '完成目标'), h.config);
    await h.waitDelivered(1);
    const mapping = (await h.repos.channelMappings.get(h.channel, 'om_task'))!;
    expect(taskById).toHaveBeenCalledWith(mapping.sessionId, JSON.parse(mapping.extra!).runtime_task_id);
    const before = structuredClone([...h.cards]);
    const replies = h.service.reply.mock.calls.length;
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(await restored.reconcile(h.config)).toBe(0);
      expect(h.service.reply).toHaveBeenCalledTimes(replies);
      expect([...h.cards]).toEqual(before);
      const mentions = JSON.stringify(before).match(/element_id":"group_mention"/g) ?? [];
      expect(mentions).toHaveLength(1);
    } finally { restored.stop(); }
  });

  const resultCardOf = (h: Awaited<ReturnType<typeof harness>>) => [...h.cards.values()].find(card => card.state === 'completed' && Array.isArray(card.elements)
    && card.elements.some((element: any) => element.element_id === 'final_output'))!;
  const hasMention = (card: any) => card.elements.some((element: any) => element.element_id === 'group_mention');
  const waitApproval = async (h: Awaited<ReturnType<typeof harness>>) => {
    await h.coordinator.handle(event('om_perm', '等待批准'), h.config);
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'permission' && item.state === 'pending')).toBe(true));
    return [...h.cards.values()].find(card => card.awaitingHuman)!;
  };
  /** 包含此刻的免打扰时段（前后各一小时，可能跨零点），测试不依赖真实时钟落在哪个时间。 */
  const quietAroundNow = () => {
    const hhmm = (time: number) => `${String(new Date(time).getHours()).padStart(2, '0')}:${String(new Date(time).getMinutes()).padStart(2, '0')}`;
    return `${hhmm(Date.now() - 3_600_000)}-${hhmm(Date.now() + 3_600_000)}`;
  };

  it('完成档开关关闭：结果卡不 @，审批卡仍 @', async () => {
    const h = await harness('normal', { configPatch: { groupCardMention: true, notifyMentionDone: false } });
    await h.coordinator.handle(event('om_task', '完成目标'), h.config);
    await h.waitDelivered(1);
    expect(hasMention(resultCardOf(h))).toBe(false);
    expect(JSON.stringify([...h.cards.values()])).not.toContain('<at');

    const p = await harness('permission', { configPatch: { groupCardMention: true, notifyMentionDone: false } });
    expect(hasMention(await waitApproval(p))).toBe(true);
  });

  it('需要你操作档开关关闭：审批卡不 @，结果卡仍 @', async () => {
    const p = await harness('permission', { configPatch: { groupCardMention: true, notifyMentionAction: false } });
    const approval = await waitApproval(p);
    expect(hasMention(approval)).toBe(false);
    expect(JSON.stringify(approval)).not.toContain('<at');

    const h = await harness('normal', { configPatch: { groupCardMention: true, notifyMentionAction: false } });
    await h.coordinator.handle(event('om_task', '完成目标'), h.config);
    await h.waitDelivered(1);
    expect(hasMention(resultCardOf(h))).toBe(true);
  });

  it('免打扰时段内：结果卡不 @，审批卡仍 @', async () => {
    const quietHours = quietAroundNow();
    const h = await harness('normal', { configPatch: { groupCardMention: true, notifyQuietHours: quietHours } });
    await h.coordinator.handle(event('om_task', '完成目标'), h.config);
    await h.waitDelivered(1);
    expect(hasMention(resultCardOf(h))).toBe(false);
    expect(JSON.stringify([...h.cards.values()])).not.toContain('<at');

    const p = await harness('permission', { configPatch: { groupCardMention: true, notifyQuietHours: quietHours } });
    expect(hasMention(await waitApproval(p))).toBe(true);
  });
});

describe('P0-6 /repair 二次确认回调：串应用/监听/白名单/人类四道门，发布走注入 client', () => {
  it('应用不匹配/停用/机器人身份/非白名单均不建立会话；人类确认执行完整发布 PATCH', async () => {
    const h = await harness();
    const context = { messageId: 'om_repair_card', chatId: 'oc_group' };

    expect(await h.coordinator.handleAction({ ...confirmValue('cli_uxp0'), app_id: 'cli_other' }, 'ou_alice', context))
      .toMatchObject({ type: 'error', content: '确认卡与当前飞书应用不匹配，请重新发送 /repair。' });
    expect(connectMock).not.toHaveBeenCalled();

    await h.saveConfig({ listening: false });
    expect(await h.coordinator.handleAction(confirmValue(), 'ou_alice', context)).toMatchObject({ type: 'warning' });
    expect(connectMock).not.toHaveBeenCalled();
    await h.saveConfig({ listening: true });

    // 未配置白名单时，非托管群里的任何 /repair 均被拦截
    expect(await h.coordinator.handleAction(confirmValue(), 'ou_alice', context)).toMatchObject({ type: 'warning', content: '未配置操作白名单时，飞书里不能执行 /repair，请在 Web 上操作。' });

    // 配置白名单后：service.getUserEmails 默认空，模拟 bot（230001 兜底后无邮箱），挡在发布前。
    await h.saveConfig({ allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], allowedBots: [{ openId: 'ou_bot', name: 'Bot' }] });
    expect(await h.coordinator.handleAction(confirmValue(), 'ou_bot', context)).toMatchObject({ type: 'warning', content: '/repair 只能由人类成员执行。' });
    expect(connectMock).not.toHaveBeenCalled();

    await h.saveConfig({ allowedUsers: [{ openId: 'ou_carol', name: 'Carol' }] });
    expect(await h.coordinator.handleAction(confirmValue(), 'ou_alice', context)).toMatchObject({ type: 'warning', content: '当前账号无权执行 /repair：需要安装管理员权限。' });
    expect(connectMock).not.toHaveBeenCalled();

    // 人类 + 在白名单中 + 已监听：门禁同步通过后回调立即受理（3 秒 SLA），发布在后台跑完 PATCH 结果卡。
    await h.saveConfig({ allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] });
    h.service.getUserEmails.mockResolvedValue(['alice@example.com']);
    connectMock.mockResolvedValue(repairClient() as any);
    const accepted = await h.coordinator.handleAction(confirmValue(), 'ou_alice', context);
    expect(accepted).toMatchObject({ type: 'success', content: expect.stringContaining('已开始执行修复') });
    // 受理时发布尚未必然完成，但随后在后台建立会话、跑完整发布并把完成态 PATCH 回原确认卡。
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(h.service.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: 'om_repair_card', state: 'completed' })));
    const patched = h.service.update.mock.calls.at(-1)![0];
    expect(JSON.stringify(patched)).toContain('v-1');
  });

  it('同一张确认卡发布进行中再次点击只警告、不重复发布；回调受理不等待发布完成', async () => {
    const h = await harness();
    connectMock.mockClear();
    const context = { messageId: 'om_repair_card', chatId: 'oc_group' };
    await h.saveConfig({ allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] });
    h.service.getUserEmails.mockResolvedValue(['alice@example.com']);
    let releaseConnect!: () => void;
    connectMock.mockImplementation(() => new Promise<any>(resolve => { releaseConnect = () => resolve(repairClient()); }));

    const started = Date.now();
    const accepted = await h.coordinator.handleAction(confirmValue(), 'ou_alice', context);
    // 发布连接被 gate 挂住，回调仍必须立即返回（远小于 3 秒 SLA）。
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(accepted).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalledOnce());
    // 进行中再次点击：warning 且不建立第二个会话。
    expect(await h.coordinator.handleAction(confirmValue(), 'ou_alice', context))
      .toMatchObject({ type: 'warning', content: expect.stringContaining('修复正在执行中') });
    expect(connectMock).toHaveBeenCalledOnce();

    releaseConnect();
    await vi.waitFor(() => expect(h.service.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: 'om_repair_card', state: 'completed' })));
  });
});

describe('控制命令纠错不执行', () => {
  it.each(['/mew', '/cancle'])('%s 明确拼错时只提示纠正', async typo => {
    const h = await harness();
    await h.coordinator.handle(event('om_typo', typo), h.config);
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toHaveLength(0);
    const card = h.service.reply.mock.calls.map(([input]) => input).find(input => input.taskId === 'om_typo')!;
    expect(card.markdown).toContain('未执行');
    expect(card.markdown).toContain('请确认后重新发送');
  });
});

describe('S6/S8/P0-7 帧注记纪律：只在非终态帧，终态帧与结果新消息一律不带', () => {
  it('P0-7 飞书里的 pty-cli 任务只以 full-trust 运行（ask 会被拒绝启动），首卡与心跳都不标注终端提示；acp 同样不标注', async () => {
    // full-trust 下 CLI 跳过权限确认启动，没有需要在电脑前响应的工具确认，写这句就是误报。
    const pty = await harness('normal', { protocol: 'pty-cli', configPatch: { permissionMode: 'full-trust' } });
    await pty.coordinator.handle(ptyEvent('om_pty', '跑一下'), pty.config);
    await pty.waitDelivered(1);
    expect(String(pty.service.reply.mock.calls[0]![0].markdown)).not.toContain(TERMINAL_PROTOCOL_NOTE);
    expect(cardUpdates(pty, input => Array.isArray(input.elements)).length).toBeGreaterThan(0);
    expect(cardUpdates(pty, input => JSON.stringify(input).includes('protocol_hint'))).toHaveLength(0);
    expect(JSON.stringify([...pty.cards.values()])).not.toContain(TERMINAL_PROTOCOL_NOTE);

    const acp = await harness('normal', { protocol: 'acp' });
    await acp.coordinator.handle(acpEvent('om_acp', '跑一下'), acp.config);
    await acp.waitDelivered(1);
    expect(JSON.stringify([...acp.cards.values()])).not.toContain(TERMINAL_PROTOCOL_NOTE);

    function ptyEvent(...args: Parameters<typeof event>) { return event(...args); }
    function acpEvent(...args: Parameters<typeof event>) { return event(...args); }
  });

  it('S8 守护进程重连的 replayed 任务：恢复后非终态帧带注记，终态帧与结果卡不带', async () => {
    const h = await harness('hang');
    await h.coordinator.handle(event('om_hang', '长任务'), h.config);
    await vi.waitFor(() => expect(cardUpdates(h, input => input.state === 'running').length).toBeGreaterThan(0));
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await vi.waitFor(() => expect(cardUpdates(h, input => JSON.stringify(input).includes('recovery_note')).length).toBeGreaterThan(0));
      const noted = cardUpdates(h, input => Array.isArray(input.elements)
        && input.elements.some((element: any) => element.element_id === 'recovery_note')).at(-1)!;
      expect(noted.elements.find((element: any) => element.element_id === 'recovery_note').content).toBe(replayedRecoveryNote());
      expect(noted.state).not.toMatch(/completed|failed|interrupted/);

      h.releaseGate();
      await h.waitDelivered(1);
      const terminal = cardUpdates(h, input => ['completed', 'failed', 'interrupted'].includes(input.state));
      expect(terminal.some(input => JSON.stringify(input).includes('recovery_note'))).toBe(false);
      const resultCard = [...h.cards.values()].find(card => card.readOnly && card.state === 'completed'
        && Array.isArray(card.elements) && card.elements.some((element: any) => element.element_id === 'final_output'))!;
      expect(JSON.stringify(resultCard)).not.toContain('recovery_note');
    } finally { restored.stop(); }
  });

  it('结果卡用时从开始运行算起，运行中的状态刷新不会把它清零', async () => {
    const h = await harness('hang');
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    try {
      await h.coordinator.handle(event('om_elapsed', '长任务'), h.config);
      await vi.waitFor(() => expect(cardUpdates(h, input => input.state === 'running').length).toBeGreaterThan(0));
      skew = 90_000;
      h.releaseGate();
      await h.waitDelivered(1);
      const resultCard = [...h.cards.values()].find(card => card.readOnly && card.state === 'completed'
        && Array.isArray(card.elements) && card.elements.some((element: any) => element.element_id === 'final_output'))!;
      expect(resultCard.elapsedSeconds).toBeGreaterThanOrEqual(90);
    } finally { now.mockRestore(); }
  });

  it.each(['SQLite projection', 'legacy runtime'] as const)('S6 运行卡 PATCH 排队摘要，终态不显示 (%s)', async mode => {
    const h = await harness('hang', { configPatch: { pushIntervalMs: 500 } });
    const projected = vi.spyOn(h.runtime, 'getQueuedTaskPrompts');
    if (mode === 'legacy runtime') Object.assign(h.runtime, { getQueuedTaskPrompts: undefined });
    await h.coordinator.handle(event('om_a', '第一个任务'), h.config);
    await vi.waitFor(() => expect(cardUpdates(h, input => input.state === 'running' && input.taskId === 'om_a').length).toBeGreaterThan(0));
    // 两条排队来自不同的人：同一人连发的排队消息会并成一条，这里要的是两条独立的排队项。
    await h.coordinator.handle(event('om_b', '第二个任务'), h.config);
    await h.coordinator.handle(event('om_c', '第三个任务', { senderOpenId: 'ou_bob' }), h.config);
    const summaryInput = await vi.waitFor(() => {
      const found = cardUpdates(h, input => Array.isArray(input.elements)
        && input.elements.some((element: any) => element.element_id === 'queue_summary' && String(element.content).includes('排队 2 条'))).at(-1);
      if (!found) throw new Error('queue summary not rendered');
      return found;
    }, { timeout: 6_000, interval: 200 });
    // 心跳帧只 PATCH：绝不新发消息、绝不 @ 人。
    expect(h.service.send).not.toHaveBeenCalled();
    expect(JSON.stringify(summaryInput)).not.toContain('<at');
    const summary = summaryInput.elements.find((element: any) => element.element_id === 'queue_summary');
    const wait = mode === 'SQLite projection' ? ' · 最早一条已等 不到 1 分钟' : '';
    expect(summary.content).toBe(`**排队 2 条**${wait}\n1. 第二个任务\n2. 第三个任务`);
    expect(summary.content.length).toBeLessThanOrEqual(500);
    const queued = h.coordinator.parts.state.tasks.get('om_b')!;
    if (mode === 'SQLite projection') expect(projected).toHaveBeenCalledWith(queued.sessionId);
    await queued.requestUpdate!('queued');
    const queuedUpdate = cardUpdates(h, input => input.state === 'queued' && input.taskId === 'om_b').at(-1)!;
    expect(queuedUpdate.elements.find((element: any) => element.element_id === 'queue_summary')?.content)
      .toBe(summary.content);

    h.releaseGate();
    await h.waitDelivered(3);
    const terminal = cardUpdates(h, input => ['completed', 'failed', 'interrupted'].includes(input.state));
    expect(terminal.some(input => JSON.stringify(input).includes('queue_summary'))).toBe(false);
    const resultCalls = [...h.service.reply.mock.calls, ...h.service.send.mock.calls].map(([input]) => input);
    expect(resultCalls.some(input => JSON.stringify(input).includes('queue_summary'))).toBe(false);
  });

  it('排队卡编号与 /queue cancel 一致，逐条取消选中的任务', async () => {
    const h = await harness('hang');
    await h.coordinator.handle(event('om_running', '主任务'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    await h.coordinator.handle(event('om_first', '第一条排队'), h.config);
    await h.coordinator.handle(event('om_second', '第二条排队', { senderOpenId: 'ou_bob' }), h.config);
    const first = h.coordinator.parts.state.tasks.get('om_first')!;
    const second = h.coordinator.parts.state.tasks.get('om_second')!;
    const status = async (id: string) => (await h.runtime.getTasks(first.sessionId!)).find(task => task.id === id)?.status;
    await vi.waitFor(async () => {
      expect(await status(first.runtimeTaskId!)).toBe('queued');
      expect(await status(second.runtimeTaskId!)).toBe('queued');
    });
    await first.requestUpdate!('queued');
    const card = cardUpdates(h, input => input.state === 'queued' && input.taskId === first.id).at(-1)!;
    const summary = card.elements.find((element: any) => element.element_id === 'queue_summary').content;
    const initial = cardUpdates(h, input => input.state === 'queued' && input.taskId === second.id)
      .flatMap(input => input.elements ?? []).find(element => element.element_id === 'queue_summary');
    expect(initial?.content).toBe(summary);
    expect(summary).toMatch(/排队 2 条.*\n1\. 第一条排队\n2\. 第二条排队$/);
    await h.coordinator.handle(event('om_list', '/queue'), h.config);
    expect([...h.cards.values()].find(card => card.taskId === 'om_list')?.markdown).toContain(summary);
    await h.coordinator.handle(event('om_cancel_second', '/queue cancel 2', { senderOpenId: 'ou_bob' }), h.config);
    expect(await status(second.runtimeTaskId!)).toBe('cancelled');
    expect(await status(first.runtimeTaskId!)).toBe('queued');
    await h.coordinator.handle(event('om_cancel_first', '/queue cancel 1'), h.config);
    expect(await status(first.runtimeTaskId!)).toBe('cancelled');
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('6 个超长排队项：摘要 5 条 + 溢出提示，整卡不超 24KB/180 组件', async () => {
    const h = await harness('hang', { configPatch: { pushIntervalMs: 500 } });
    const longPrompt = `超长任务 <数据 & 明细> ${'甲乙丙丁'.repeat(40)}`;
    await h.coordinator.handle(event('om_a', '主任务'), h.config);
    await vi.waitFor(() => expect(cardUpdates(h, input => input.state === 'running' && input.taskId === 'om_a').length).toBeGreaterThan(0));
    // 发起人交替：同一人连发的排队消息会并成一条，这里要六条独立的排队项。
    for (let i = 0; i < 6; i++) await h.coordinator.handle(event(`om_q${i}`, longPrompt, { senderOpenId: i % 2 ? 'ou_bob' : 'ou_alice' }), h.config);
    const summaryInput = await vi.waitFor(() => {
      const found = cardUpdates(h, input => Array.isArray(input.elements)
        && input.elements.some((element: any) => element.element_id === 'queue_summary' && String(element.content).includes('排队 6 条'))).at(-1);
      if (!found) throw new Error('long queue summary not rendered');
      return found;
    }, { timeout: 6_000, interval: 200 });
    const summary = summaryInput.elements.find((element: any) => element.element_id === 'queue_summary');
    expect(summary.content).toContain('…其余 1 条可在 /tasks 查看');
    expect(summary.content.length).toBeLessThanOrEqual(500);
    const built = buildLarkCard(summaryInput);
    expect(Buffer.byteLength(JSON.stringify(built), 'utf8')).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
    const countComponents = (node: unknown): number => {
      if (Array.isArray(node)) return node.reduce((sum, item) => sum + countComponents(item), 0);
      if (!node || typeof node !== 'object') return 0;
      const record = node as Record<string, unknown>;
      return (typeof record.tag === 'string' ? 1 : 0) + Object.values(record).reduce<number>((sum, item) => sum + countComponents(item), 0);
    };
    expect(countComponents(built)).toBeLessThanOrEqual(larkCardSafeLimits.components);
    // 摘要必须在预算试算后仍然存活（没有被 buildLarkCard 的超限兜底换掉）。
    expect(JSON.stringify(built)).toContain('queue_summary');
    h.releaseGate();
    await h.waitDelivered(7);
  });
});

describe('复核回归：托管群 /repair 必须过安装管理员门（all_chat_members 普通成员不可触发应用发布）', () => {
  it('普通人类成员的 /repair 命令与确认回调均被拒；授予 high_risk 门的 can_operate 角色后才放行', async () => {
    const h = await harness('normal', { managedGroup: true });
    connectMock.mockClear();
    const context = { messageId: 'om_repair_card', chatId: 'oc_group' };

    // 命令侧：Bob 在 all_chat_members 群可发言、也有 own_runs，但安装级发布不认这两者。
    await h.coordinator.handle(event('om_repair_bob', '/repair', { senderOpenId: 'ou_bob' }), h.config);
    const bobCard = h.service.reply.mock.calls.map(([input]) => input).at(-1)!;
    expect(String(bobCard.markdown)).toContain('需要安装管理员权限');
    expect(JSON.stringify(bobCard)).not.toContain('dutydeck_repair');
    expect(connectMock).not.toHaveBeenCalled();

    // 回调侧：即便确认卡被转发给 Bob，门禁同样拦截，不建立开放平台会话。
    expect(await h.coordinator.handleAction(confirmValue(), 'ou_bob', context))
      .toMatchObject({ type: 'warning', content: '当前账号无权执行 /repair：需要安装管理员权限。' });
    expect(connectMock).not.toHaveBeenCalled();

    // 放行对照：显式 can_operate + highRisk 门（own_runs 即可，安装级动作与任务归属无关）。
    const bot = (await h.groupManager!.groups()).groups[0]!.bots[0]!;
    const aliceMember = (await h.groupManager!.members(h.config.appId, 'oc_group')).members
      .find(member => member.openId === 'ou_alice')!;
    await h.groupManager!.save(h.config.appId, 'oc_group', { expectedRevision: bot.binding!.revision, patch: {}, roleChanges: [
      { kind: 'create', principalId: aliceMember.principalId, role: 'can_operate', operateScope: 'own_runs',
        actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } }
    ] });
    h.service.getUserEmails.mockResolvedValue(['alice@example.com']);
    await h.coordinator.handle(event('om_repair_alice', '/repair'), h.config);
    const aliceCard = h.service.reply.mock.calls.map(([input]) => input).at(-1)!;
    expect(JSON.stringify(aliceCard)).toContain('dutydeck_repair');
    connectMock.mockResolvedValue(repairClient() as any);
    expect(await h.coordinator.handleAction(confirmValue(), 'ou_alice', context))
      .toMatchObject({ type: 'success', content: expect.stringContaining('已开始执行修复') });
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(h.service.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: 'om_repair_card', state: 'completed' })));
  });
});

describe('复核回归：queue_summary 是瞬态读数，不冻结进 last_successful_elements，重启对账不重放', () => {
  it('运行帧带排队摘要并落库后，持久化元素剥除摘要；新守护进程首轮对账的恢复 PATCH 不含陈旧排队', async () => {
    const h = await harness('hang');
    await h.coordinator.handle(event('om_a', '主任务'), h.config);
    await vi.waitFor(() => expect(cardUpdates(h, input => input.state === 'running' && input.taskId === 'om_a').length).toBeGreaterThan(0));
    await h.coordinator.handle(event('om_b', '排队任务'), h.config);
    await vi.waitFor(() => {
      const found = cardUpdates(h, input => Array.isArray(input.elements)
        && input.elements.some((element: any) => element.element_id === 'queue_summary' && String(element.content).includes('排队 1 条'))).at(-1);
      if (!found) throw new Error('queue summary not rendered');
    }, { timeout: 6_000, interval: 200 });

    // 修复证据：崩溃前最后一帧成功 PATCH 后，落库的成功元素不含 queue_summary。
    let frozenElements: any[] = [];
    await vi.waitFor(async () => {
      const [mappingA] = (await h.repos.channelMappings.list(h.channel)).filter(item => item.externalId === 'om_a');
      const extra = mappingA?.extra ? JSON.parse(mappingA.extra) : null;
      frozenElements = extra?.last_successful_elements;
      expect(Array.isArray(frozenElements)).toBe(true);
      expect(frozenElements.length).toBeGreaterThan(0);
    }, { timeout: 3_000, interval: 50 });
    expect(frozenElements.some(element => element.element_id === 'queue_summary')).toBe(false);

    // 模拟守护进程重启：新 coordinator 尚未 adopt 任务时首轮对账先跑（reconciler.ts 的冻结元素重放路径）。
    h.coordinator.stop();
    const restored = h.createCoordinator();
    try {
      const before = h.service.update.mock.calls.length;
      await restored.reconcile(h.config);
      const replayed = h.service.update.mock.calls.slice(before).map(([input]) => input);
      // 恢复重绘只允许当前恢复事实（markdown 注记），绝不重放冻结 trace，也不带陈旧排队摘要。
      expect(replayed.length).toBeGreaterThan(0);
      expect(replayed.some(input => Array.isArray(input.elements))).toBe(false);
      expect(replayed.some(input => JSON.stringify(input).includes('queue_summary'))).toBe(false);
    } finally { restored.stop(); }
  });
});

describe('飞书输入明确反馈与提问生命周期', () => {
  it('unrouted recovery answers a current live ask without another @ and never starts a replacement task', async () => {
    const h = await harness('hang');
    await h.coordinator.handle(event('om_live_task', '等我的回答'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const [session] = await h.runtime.listSessions();
    const waiting = h.broker.register({ sessionId: session!.id, question: '选哪个？', choices: [{ label: '继续' }], timeoutMs: 60_000 });
    await vi.waitFor(async () => expect((await h.interactions()).some(item => item.kind === 'ask' && item.state === 'pending')).toBe(true));
    const record = (await new LarkTaskInbox(h.repos.config).capture(h.config.appId, event('om_live_answer', '继续', { mentions: [], parentId: 'om_root' })))!;
    await h.coordinator.parts.intake.recoverInbound(record, h.config);
    expect(await waiting).toMatchObject({ status: 'answered', answer: '继续' });
    expect(h.send).toHaveBeenCalledOnce();
    expect(await h.runtime.getTasks(session!.id)).toHaveLength(1);
  });

  it('an expired ask cannot authorize an unmentioned unrouted answer', async () => {
    const h = await harness('hang');
    await h.coordinator.handle(event('om_old_task', '等我的回答'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const [session] = await h.runtime.listSessions();
    const waiting = h.broker.register({ sessionId: session!.id, question: '选哪个？', choices: [{ label: '继续' }], timeoutMs: 1_000 });
    expect(await waiting).toMatchObject({ status: 'expired' });
    const record = (await new LarkTaskInbox(h.repos.config).capture(h.config.appId, event('om_old_answer', '继续', { mentions: [], parentId: 'om_root' })))!;
    await h.coordinator.parts.intake.recoverInbound(record, h.config);
    expect(await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, 'om_old_answer')).toMatchObject({ state: 'ignored' });
    expect(h.send).toHaveBeenCalledOnce();
    expect(await h.runtime.getTasks(session!.id)).toHaveLength(1);
  });

  it('真实 broker 超时后一个心跳内关闭卡；点击与引用旧卡均不新建任务', async () => {
    const h = await harness('hang', { configPatch: { structuredAskCards: true, pushIntervalMs: 500 } });
    await h.coordinator.handle(event('om_expiry_task', '等我的回答'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    const [session] = await h.runtime.listSessions();
    const waiting = h.broker.register({ sessionId: session!.id, question: '选哪个？', choices: [{ label: '继续' }], timeoutMs: 1_000 });
    let record!: LarkInteraction;
    await vi.waitFor(async () => {
      record = (await h.interactions()).find(item => item.kind === 'ask')!;
      expect(record?.cardId).toBeTruthy();
    });
    expect(JSON.stringify(h.cards.get(record.cardId!))).toContain('回答截止时间');
    const value = callbackValues(h.cards.get(record.cardId!)).find(item => item.dutydeck_workflow === 'answer')!;
    expect(await waiting).toMatchObject({ status: 'expired' });
    await vi.waitFor(() => expect(h.cards.get(record.cardId!)).toMatchObject({ statusLabel: '已失效', readOnly: true }), { timeout: 1_500 });
    expect(callbackValues(h.cards.get(record.cardId!))).toHaveLength(0);
    expect(JSON.stringify(h.cards.get(record.cardId!))).toContain('/status');
    expect(JSON.stringify(h.cards.get(record.cardId!))).not.toContain('重新提问');
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: record.cardId!, chatId: 'oc_group' })).toMatchObject({ type: 'error', content: expect.stringContaining('失效') });
    await h.coordinator.handle(event('om_expired_reply', '继续', { parentId: record.cardId }), h.config);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(await h.runtime.getTasks(session!.id)).toHaveLength(1);
  });

  it.each(['denied', 'disabled'] as const)('%s 群明确人类请求给原因和下一步；闲聊及其他机器人静默，重复和重启去重', async mode => {
    const h = await harness('normal', { managedGroup: true });
    const bot = (await h.groupManager!.groups()).groups[0]!.bots[0]!;
    const bob = (await h.groupManager!.members(h.config.appId, 'oc_group')).members.find(item => item.openId === 'ou_bob')!;
    await h.groupManager!.save(h.config.appId, 'oc_group', { expectedRevision: bot.binding!.revision,
      patch: mode === 'disabled' ? { state: 'disabled' } : { accessOverride: { mode: 'allowlist', principalIds: [bob.principalId] } } });
    const request = event(`om_${mode}`, '开始任务');
    await Promise.all([h.coordinator.handle(request, h.config), h.coordinator.handle(request, h.config)]);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.service.reply).toHaveBeenCalledTimes(1);
    expect(h.service.reply.mock.calls[0]![0].markdown).toContain('请求未执行');
    expect(h.service.reply.mock.calls[0]![0].markdown).toContain('管理员');
    await h.coordinator.handle(event('om_chatter', '普通聊天', { mentions: [] }), h.config);
    await h.coordinator.handle(event('om_other_bot', '其他机器人请求', { senderType: 'app' }), h.config);
    await h.coordinator.handle(event('om_wrong_target', '开始', { mentions: [{ key: '@_user_1', name: 'Other', openId: 'ou_other_bot', mentionedType: 'bot' }] }), h.config);
    expect(h.service.reply).toHaveBeenCalledTimes(1);
    const restarted = h.createCoordinator();
    try { await restarted.handle(request, h.config); } finally { restarted.stop(); }
    expect(h.service.reply).toHaveBeenCalledTimes(1);
  });

  it('只读/help无需执行能力，发起任务仍被执行门拒绝', async () => {
    const h = await harness('normal', { executionPolicy: { integrationMode: 'legacy_unmanaged',
      authorize: async (_boundary, action) => ({ allowed: false, action, code: 'test_denied', reason: '机器人运行权限尚未确认。', source: 'explicit_deny' }) } });
    await h.coordinator.handle(event('om_view_help', '/help'), h.config);
    expect(JSON.stringify(h.service.reply.mock.calls)).toContain('/help');
    expect(JSON.stringify(h.service.reply.mock.calls)).not.toContain('请求未执行');
    await h.coordinator.handle(event('om_view_task', '执行任务'), h.config);
    expect(h.service.reply.mock.calls.at(-1)![0].markdown).toContain('请求未执行');
    expect(h.service.reply.mock.calls.at(-1)![0].markdown).toContain('运行权限尚未确认');
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe('话题内引用自己的请求后补 @', () => {
  const request = '总结下这个文档要做的事情（包括子文档），按主题聚合：https://example.larkoffice.com/docx/test';
  const original: LarkChatMessage = {
    messageId: 'om_request', chatId: 'oc_group', messageType: 'text', createTime: '1790232625764',
    sender: { id: 'ou_alice', idType: 'open_id', type: 'user' }, rawContent: JSON.stringify({ text: request }),
    mentions: [], deleted: false, updated: false
  };
  const wake = (patch: Partial<LarkMessageEvent> = {}) => event('om_wake', '@_user_1', {
    rootId: 'om_request', parentId: 'om_request', createTime: '1790233043511', ...patch
  });

  it.each(['parent', 'root'] as const)('uses the verified %s request without forcing another confirmation', async reference => {
    const h = await harness();
    h.service.getMessage.mockResolvedValue(original as any);
    await h.coordinator.handle(wake(reference === 'root' ? { parentId: undefined } : {}), h.config);
    await h.waitDelivered(1);
    const prompt = h.send.mock.calls[0]?.[0] as string;
    expect(h.service.getMessage).toHaveBeenCalledWith('om_request', expect.any(AbortSignal));
    expect(prompt).toContain(request);
    expect(prompt).toContain('用户通过本次 @ 请求你处理下面自己发出的原消息');
    expect(prompt).toContain('原消息没有明确请求或指代仍不清楚时，才询问缺少的信息');
    expect(prompt).not.toContain('必须先复述你对用户意图的理解并询问确认');
    const sessions = await h.repos.sessions.list();
    const tasks = await h.repos.tasks.listBySession(sessions[0]!.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ status: 'completed', prompt: expect.stringContaining(request) });
  });

  it.each([
    ['another user', { sender: { id: 'ou_bob', idType: 'open_id', type: 'user' } }],
    ['bot author', { sender: { id: 'ou_alice', idType: 'open_id', type: 'app' } }],
    ['unknown author', { sender: {} }],
    ['another chat', { chatId: 'oc_other' }],
    ['unknown chat', { chatId: undefined }],
    ['another message', { messageId: 'om_other' }],
    ['deleted message', { deleted: true }],
    ['empty text', { rawContent: '{"text":""}' }],
    ['forwarded material', { messageType: 'merge_forward' }]
  ] satisfies Array<[string, Partial<LarkChatMessage>]>)('keeps confirmation for %s', async (_name, patch) => {
    const h = await harness();
    h.service.getMessage.mockResolvedValue({ ...original, ...patch } as any);
    await h.coordinator.handle(wake(), h.config);
    await h.waitDelivered(1);
    const prompt = h.send.mock.calls[0]?.[0] as string;
    expect(prompt).toContain('必须先复述你对用户意图的理解并询问确认');
    expect(prompt).not.toContain('用户通过本次 @ 请求你处理下面自己发出的原消息');
  });

  it('does not fall back to an old own root request when replying to someone else', async () => {
    const h = await harness();
    h.service.getMessage.mockImplementation(async id => id === 'om_request' ? original as any
      : { ...original, messageId: id, sender: { id: 'ou_bob', type: 'user' } } as any);
    h.service.listChatMessages.mockResolvedValue({ items: [original], hasMore: false });
    await h.coordinator.handle(wake({ parentId: 'om_bob_reply' }), h.config);
    await h.waitDelivered(1);
    expect(h.send.mock.calls[0]?.[0]).toContain('必须先复述你对用户意图的理解并询问确认');
  });

  it('keeps confirmation when the referenced message cannot be fetched', async () => {
    const h = await harness();
    h.service.getMessage.mockRejectedValue(new Error('message unavailable'));
    h.service.listChatMessages.mockResolvedValue({ items: [original], hasMore: false });
    await h.coordinator.handle(wake(), h.config);
    await h.waitDelivered(1);
    expect(h.send.mock.calls[0]?.[0]).toContain(request);
    expect(h.send.mock.calls[0]?.[0]).toContain('必须先复述你对用户意图的理解并询问确认');
  });
});

const realSetTimeout = setTimeout;
/** 假时钟下等被测代码走到某一步：中间有真实 I/O，只推假时钟不会等它，所以假时钟每走 1 毫秒，真实时间也走 1 毫秒。 */
async function advanceUntil(ready: () => boolean, budgetMs = 5_000) {
  for (let i = 0; i < budgetMs && !ready(); i++) {
    await vi.advanceTimersByTimeAsync(1);
    await new Promise(resolve => realSetTimeout(resolve, 1));
  }
}

describe('执行前上下文读取超时', () => {
  it('reports a stalled thread read and lets the next request in that thread run', async () => {
    const h = await harness();
    h.service.listChatMessages.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    await h.coordinator.handle(event('om_stalled', '@_user_1 处理第一件事'), h.config);
    await advanceUntil(() => h.service.listChatMessages.mock.calls.length > 0);
    expect(h.service.listChatMessages).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_001);
    vi.useRealTimers();
    await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({
      state: 'failed', markdown: expect.stringContaining('上下文读取超时')
    })));
    expect(h.send).not.toHaveBeenCalled();
    await h.coordinator.handle(event('om_next', '@_user_1 处理第二件事'), h.config);
    await h.waitDelivered(1);
    expect(h.send.mock.calls[0]?.[0]).toContain('处理第二件事');
  });

  it('bounds an empty @ reference lookup and releases the thread', async () => {
    const h = await harness();
    h.service.getMessage.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    await h.coordinator.handle(event('om_empty_stalled', '@_user_1', { parentId: 'om_parent' }), h.config);
    await advanceUntil(() => h.service.getMessage.mock.calls.length > 0);
    expect(h.service.getMessage).toHaveBeenCalledWith('om_parent', expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(15_001);
    vi.useRealTimers();
    await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({
      state: 'failed', markdown: expect.stringContaining('上下文读取超时')
    })));
    expect(h.send).not.toHaveBeenCalled();
    await h.coordinator.handle(event('om_after_empty', '@_user_1 下一条'), h.config);
    await h.waitDelivered(1);
    expect(h.send.mock.calls[0]?.[0]).toContain('下一条');
  });

  it('does not send a stale context failure after /new supersedes the waiting turn', async () => {
    const h = await harness();
    h.service.listChatMessages.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    await h.coordinator.handle(event('om_before_new', '@_user_1 旧请求'), h.config);
    await advanceUntil(() => h.service.listChatMessages.mock.calls.length > 0);
    expect(h.service.listChatMessages).toHaveBeenCalledOnce();
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    await vi.advanceTimersByTimeAsync(15_001);
    vi.useRealTimers();
    await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskName: '请求未执行' })));
    expect(h.service.reply).not.toHaveBeenCalledWith(expect.objectContaining({ taskName: '上下文读取失败' }));
    expect(h.send).not.toHaveBeenCalled();
  });

  it('closes an existing process card when /new supersedes a stalled group context read', async () => {
    let release!: () => void;
    const taskContext = vi.fn().mockImplementationOnce(() => new Promise<string>(resolve => { release = () => resolve(''); }))
      .mockResolvedValue('');
    const participation = { handle: async () => ({ enabled: false }), guardBotTurn: async () => undefined, noteHumanMessage: () => undefined,
      taskContext, instructions: async () => '' } as unknown as LarkGroupParticipation;
    const h = await harness('normal', { participation });
    vi.spyOn(h.runtime, 'stop').mockImplementation(async () => undefined as any);
    vi.useFakeTimers();
    await h.coordinator.handle(event('om_prepared', '@_user_1 旧请求'), h.config);
    try {
      await advanceUntil(() => taskContext.mock.calls.length > 0);
      expect(taskContext).toHaveBeenCalledOnce();
      expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_prepared', cardKind: 'process' }));
      await h.coordinator.handle(event('om_new_prepared', '/new'), h.config);
      await vi.advanceTimersByTimeAsync(15_001);
      vi.useRealTimers();
      await vi.waitFor(() => expect(h.service.update).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_prepared', state: 'interrupted' })));
      await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_prepared', cardKind: 'result', state: 'interrupted' })));
      expect(JSON.stringify(h.service.reply.mock.calls)).toContain('这条请求没有执行：期间收到了 /new');
      expect(JSON.parse((await h.repos.config.get('lark.inbox.cli_uxp0.om_prepared'))!)).toMatchObject({ state: 'failed' });
      expect(h.send).not.toHaveBeenCalled();
      release();
      await Promise.resolve();
      expect(h.send).not.toHaveBeenCalled();
      await h.coordinator.handle(event('om_after_prepared', '@_user_1 新请求'), h.config);
      await h.waitDelivered(2);
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.send.mock.calls[0]?.[0]).toContain('新请求');
    } finally {
      release?.();
      vi.useRealTimers();
    }
  });

  const cardNamed = (h: Awaited<ReturnType<typeof harness>>, taskName: string) =>
    [...h.service.reply.mock.calls, ...h.service.send.mock.calls].some(([input]) => (input as { taskName?: string }).taskName === taskName);
  const inboxOf = async (h: Awaited<ReturnType<typeof harness>>, messageId: string) => JSON.parse((await h.repos.config.get(`lark.inbox.cli_uxp0.${messageId}`))!);

  it('/cancel stops the sender\'s own turn while it is still preparing, before any session or card exists', async () => {
    const h = await harness();
    h.service.getMessage.mockImplementationOnce(() => new Promise(() => {}));
    await h.coordinator.handle(event('om_preparing', '@_user_1', { parentId: 'om_parent' }), h.config);
    await vi.waitFor(() => expect(h.service.getMessage).toHaveBeenCalledOnce());
    await h.coordinator.handle(event('om_cancel_preparing', '/cancel'), h.config);
    await vi.waitFor(() => expect(cardNamed(h, '/cancel 已受理')).toBe(true));
    await vi.waitFor(async () => expect(await inboxOf(h, 'om_preparing')).toMatchObject({ state: 'failed', error: '请求在执行前被 /cancel 取消' }));
    expect(cardNamed(h, '/cancel 未执行')).toBe(false);
    expect(cardNamed(h, '上下文读取失败')).toBe(false);
    expect(await h.runtime.listSessions()).toHaveLength(0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('「停」 cancels a preparing first turn instead of becoming a new request when no session exists yet', async () => {
    const h = await harness();
    h.service.getMessage.mockImplementationOnce(() => new Promise(() => {}));
    await h.coordinator.handle(event('om_preparing_stop', '@_user_1', { parentId: 'om_parent' }), h.config);
    await vi.waitFor(() => expect(h.service.getMessage).toHaveBeenCalledOnce());
    await h.coordinator.handle(event('om_stop_word', '@_user_1 停'), h.config);
    await vi.waitFor(() => expect(cardNamed(h, '/cancel 已受理')).toBe(true));
    await vi.waitFor(async () => expect(await inboxOf(h, 'om_preparing_stop')).toMatchObject({ state: 'failed', error: '请求在执行前被 /cancel 取消' }));
    expect(await inboxOf(h, 'om_stop_word')).toMatchObject({ state: 'accepted' });
    expect(await h.runtime.listSessions()).toHaveLength(0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('/cancel does not claim a restart-replayed preparing turn was never submitted', async () => {
    const h = await harness();
    h.service.getMessage.mockImplementationOnce(() => new Promise(() => {}));
    void h.coordinator.handle(event('om_replayed', '@_user_1', { parentId: 'om_parent' }), h.config, true);
    await vi.waitFor(() => expect(h.service.getMessage).toHaveBeenCalledOnce());
    await h.coordinator.handle(event('om_cancel_replayed', '/cancel'), h.config);
    await vi.waitFor(() => expect(cardNamed(h, '/cancel 未执行')).toBe(true));
    expect(cardNamed(h, '/cancel 已受理')).toBe(false);
    expect((await inboxOf(h, 'om_replayed')).error).toBeUndefined();
  });

  it('/cancel closes the process card of a turn stalled in group context reading and never submits it', async () => {
    let release!: () => void;
    const taskContext = vi.fn().mockImplementationOnce(() => new Promise<string>(resolve => { release = () => resolve(''); }))
      .mockResolvedValue('');
    const participation = { handle: async () => ({ enabled: false }), guardBotTurn: async () => undefined, noteHumanMessage: () => undefined,
      taskContext, instructions: async () => '' } as unknown as LarkGroupParticipation;
    const h = await harness('normal', { participation });
    await h.coordinator.handle(event('om_prepared_cancel', '@_user_1 旧请求'), h.config);
    try {
      await vi.waitFor(() => expect(taskContext).toHaveBeenCalledOnce());
      expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_prepared_cancel', cardKind: 'process' }));
      await h.coordinator.handle(event('om_cancel_prepared', '/cancel'), h.config);
      await vi.waitFor(() => expect(cardNamed(h, '/cancel 已受理')).toBe(true));
      release();
      await vi.waitFor(() => expect(h.service.update).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_prepared_cancel', state: 'cancelled' })));
      expect(await inboxOf(h, 'om_prepared_cancel')).toMatchObject({ state: 'failed', error: '请求在执行前被 /cancel 取消' });
      expect(h.send).not.toHaveBeenCalled();
      await h.coordinator.handle(event('om_after_cancel', '@_user_1 新请求'), h.config);
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
      expect(h.send.mock.calls[0]?.[0]).toContain('新请求');
    } finally {
      release?.();
    }
  });

  it('does not send a context failure after coordinator shutdown', async () => {
    const h = await harness();
    h.service.listChatMessages.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    await h.coordinator.handle(event('om_before_stop', '@_user_1 等待读取'), h.config);
    await advanceUntil(() => h.service.listChatMessages.mock.calls.length > 0);
    expect(h.service.listChatMessages).toHaveBeenCalledOnce();
    h.coordinator.stop();
    await vi.advanceTimersByTimeAsync(15_001);
    vi.useRealTimers();
    expect(h.service.reply).not.toHaveBeenCalledWith(expect.objectContaining({ taskName: '上下文读取失败' }));
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe('顶层补 @ 沿用自己刚发的请求', () => {
  const request = '总结下这个文档要做的事情（包括子文档），按主题聚合：https://example.larkoffice.com/docx/test';
  const own: LarkChatMessage = {
    messageId: 'om_request', chatId: 'oc_group', messageType: 'text', createTime: '1790232625764',
    sender: { id: 'ou_alice', idType: 'open_id', type: 'user' }, rawContent: JSON.stringify({ text: request }),
    mentions: [], deleted: false, updated: false
  };
  const run = async (items: LarkChatMessage[]) => {
    const h = await harness();
    h.service.listChatMessages.mockResolvedValue({ items, hasMore: false });
    await h.coordinator.handle(event('om_wake', '@_user_1', { threadId: undefined, rootId: undefined, createTime: '1790233043511' }), h.config);
    await h.waitDelivered(1);
    return h.send.mock.calls[0]?.[0] as string;
  };

  it.each([
    ['no later messages', [own]],
    ['a bot message posted after the bare mention', [own, { ...own, messageId: 'om_bot_later', createTime: '1790233100000', sender: { id: 'cli_uxp0', idType: 'app_id', type: 'app' } }]]
  ] satisfies Array<[string, LarkChatMessage[]]>)('runs the request without another confirmation round with %s', async (_name, items) => {
    const prompt = await run(items);
    expect(prompt).toContain('[Dutydeck 空 @ 沿用请求]');
    expect(prompt).toContain(request);
    expect(prompt).not.toContain('必须先复述你对用户意图的理解并询问确认');
  });

  it.each([
    ['a request older than ten minutes', [{ ...own, createTime: String(1790233043511 - 11 * 60 * 1000) }]],
    ['a request this bot already answered', [own, { ...own, messageId: 'om_bot', createTime: '1790232700000', sender: { id: 'cli_uxp0', idType: 'app_id', type: 'app' } }]],
    ['a request addressed to someone else', [{ ...own, mentions: [{ key: '@_user_2', id: 'ou_bob', idType: 'open_id', name: 'Bob' }] }]],
    ['another member request', [{ ...own, sender: { id: 'ou_bob', idType: 'open_id', type: 'user' } }]],
    ['a slash command', [{ ...own, rawContent: JSON.stringify({ text: '/status' }) }]]
  ] satisfies Array<[string, LarkChatMessage[]]>)('keeps confirmation for %s', async (_name, items) => {
    const prompt = await run(items);
    expect(prompt).toContain('必须先复述你对用户意图的理解并询问确认');
    expect(prompt).not.toContain('[Dutydeck 空 @ 沿用请求]');
  });
});

describe('群参与开启时的话题续问与转交执行', () => {
  const root: LarkChatMessage = {
    messageId: 'om_root', chatId: 'oc_group', messageType: 'text', createTime: '1790232625764',
    sender: { id: 'ou_alice', idType: 'open_id', type: 'user' }, rawContent: JSON.stringify({ text: '@_user_1 先整理一版方案' }),
    // 与真实消息读取接口一致：被 @ 的机器人以 app_id 返回。
    mentions: [{ key: '@_user_1', id: 'cli_uxp0', idType: 'app_id', name: 'Dock' }], deleted: false, updated: false
  };
  const tag = (mode: 'off' | 'selective' = 'selective') => {
    const handle = vi.fn(async (_event: LarkMessageEvent, _config: StoredLarkConfig, _input: { explicit: boolean }) => ({ enabled: mode !== 'off', instructions: '' }));
    const participation = { handle, mode: async () => mode, guardBotTurn: async () => undefined, noteHumanMessage: () => undefined, taskContext: async () => '', instructions: async () => '',
      describe: async () => '**群参与**：Tag 按需参与' } as unknown as LarkGroupParticipation;
    return { handle, participation };
  };
  const botCard = (id: string) => ({ ...root, messageId: id, sender: { id: 'cli_uxp0', idType: 'app_id', type: 'app' }, mentions: [] });
  const start = async (mode?: 'off' | 'selective', rootPatch: Partial<LarkMessageEvent> = {}) => {
    const { handle, participation } = tag(mode);
    const h = await harness('normal', { managedGroup: true, participation });
    // 根消息是 Alice @ 机器人的请求，om_card_* 是机器人自己发的卡片，其他消息都来自 Alice。
    h.service.getMessage.mockImplementation(async (id: string) => (id === 'om_root' ? root : id.startsWith('om_card_') ? botCard(id) : { ...root, messageId: id, mentions: [] }) as any);
    await h.coordinator.handle(event('om_root', '@_user_1 先整理一版方案', rootPatch), h.config);
    await h.waitDelivered(1);
    return { h, handle };
  };
  const followUp = (patch: Partial<LarkMessageEvent> = {}) => event('om_follow', '再补充一下兼容旧配置', { mentions: [], parentId: 'om_root', ...patch });
  const inputFor = (handle: ReturnType<typeof tag>['handle'], messageId: string) => handle.mock.calls.find(([item]) => item.messageId === messageId)?.[2];

  it('continues the requester own topic without another @', async () => {
    const { h, handle } = await start();
    await h.coordinator.handle(followUp(), h.config);
    await h.waitDelivered(2);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.send.mock.calls[1]?.[0]).toContain('再补充一下兼容旧配置');
    expect(inputFor(handle, 'om_follow')).toMatchObject({ explicit: true });
    const evidence = (await h.repos.config.list!('task_authorization/')).map(row => JSON.parse(row.value));
    expect(evidence.map(record => record.via)).toContain('topic_followup');
    expect(evidence.every(record => record.strength === 'explicit')).toBe(true);
  });
  it('unrouted recovery keeps the live own-request continuation without forcing adoption', async () => {
    const { h, handle } = await start();
    const record = (await new LarkTaskInbox(h.repos.config).capture(h.config.appId, followUp()))!;
    await h.coordinator.parts.intake.recoverInbound(record, h.config);
    await h.waitDelivered(2);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(inputFor(handle, 'om_follow')).toMatchObject({ explicit: true });
  });

  it('continues a plain reply to the bot card in an ordinary group', async () => {
    const { h, handle } = await start('selective', { threadId: undefined, rootId: undefined });
    await h.coordinator.handle(followUp({ threadId: undefined, parentId: 'om_card_1' }), h.config);
    await h.waitDelivered(2);
    expect(h.send.mock.calls[1]?.[0]).toContain('再补充一下兼容旧配置');
    expect(inputFor(handle, 'om_follow')).toMatchObject({ explicit: true });
  });

  it.each([
    ['another member', { senderOpenId: 'ou_bob' }],
    ['a message addressed to someone else', { mentions: [{ key: '@_user_2', name: 'Bob', openId: 'ou_bob' }] }],
    ['a reply to a member message in the topic', { parentId: 'om_other' }],
    ['a top-level message without a reply target', { threadId: undefined, rootId: undefined, parentId: undefined }]
  ] satisfies Array<[string, Partial<LarkMessageEvent>]>)('leaves %s to the participation decider', async (_name, patch) => {
    const { h, handle } = await start();
    await h.coordinator.handle(followUp(patch), h.config);
    expect(inputFor(handle, 'om_follow')).toMatchObject({ explicit: false });
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.service.addReaction).not.toHaveBeenCalledWith('om_follow', expect.anything());
  });

  it('continues a topic the bot already works in even when its root had no @', async () => {
    const { h, handle } = await start();
    h.service.getMessage.mockImplementation(async (id: string) => ({ ...root, messageId: id, mentions: [] }) as any);
    await h.coordinator.handle(followUp(), h.config);
    await h.waitDelivered(2);
    expect(inputFor(handle, 'om_follow')).toMatchObject({ explicit: true });
  });

  it('does not continue an ordinary-group reply whose root did not ask this bot', async () => {
    const { h, handle } = await start('selective', { threadId: undefined, rootId: undefined });
    h.service.getMessage.mockImplementation(async (id: string) => ({ ...root, messageId: id, mentions: [] }) as any);
    await h.coordinator.handle(followUp({ threadId: undefined }), h.config);
    expect(inputFor(handle, 'om_follow')).toMatchObject({ explicit: false });
    expect(h.send).toHaveBeenCalledOnce();
  });

  it('keeps the mention rule when group participation is off', async () => {
    const { h } = await start('off');
    await h.coordinator.handle(followUp(), h.config);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.service.addReaction).not.toHaveBeenCalledWith('om_follow', expect.anything());
  });

  it('runs an adopted act message through the ordinary explicit path', async () => {
    const { participation } = tag();
    const h = await harness('normal', { managedGroup: true, participation });
    await h.coordinator.adopt(event('om_act', 'Dock 帮我读一下需求文档', { mentions: [], threadId: undefined, rootId: undefined }), h.config);
    await h.waitDelivered(1);
    expect(h.send.mock.calls[0]?.[0]).toContain('帮我读一下需求文档');
    expect(h.service.addReaction).toHaveBeenCalledWith('om_act', 'OK');
  });

  it('shows the group participation mode in /status', async () => {
    const { h } = await start();
    await h.coordinator.handle(event('om_status', '@_user_1 /status'), h.config);
    await vi.waitFor(() => expect(JSON.stringify(h.service.reply.mock.calls)).toContain('群参与'));
  });
});

describe('按需、积极档识别已接手的告警话题', () => {
  const scope = { appId: 'cli_uxp0', chatId: 'oc_group' };
  const followUp = (patch: Partial<LarkMessageEvent> = {}) => event('om_follow', '那影响面多大', { mentions: [], parentId: 'om_root', ...patch });
  const start = async (mode: 'off' | 'observe' | 'selective' | 'eager' = 'selective', seed = true) => {
    let h!: H;
    let participation!: LarkGroupParticipation;
    const decide = vi.fn(async () => ({ action: 'silent' as const, reason: '', evidenceIds: [], updates: [] }));
    const replyText = vi.fn(async () => ({ messageId: 'om_text' }));
    h = await harness('normal', { managedGroup: true, configPatch: { mentionPolicy: 'always' }, participation: repos => (participation = new LarkGroupParticipation({
      repository: repos.collaboration, decider: { decide, respond: async () => '' }, authorize: async () => true,
      readConfig: async () => h?.config, serviceFor: () => ({ ...h.service, replyText, sendText: replyText,
        listOwnReactions: async () => [], listChatMembers: async () => ({ items: [
          { memberId: 'ou_alice', memberType: 'user' }, { memberId: 'ou_bob', memberType: 'user' },
          { memberId: 'cli_uxp0', memberType: 'bot', appId: 'cli_uxp0', name: 'Dock' },
          { memberId: 'cli_alarm', memberType: 'bot', appId: 'cli_alarm', name: '监控' }
        ], hasMore: false }) }), canOperate: async () => true, debounceMs: 10000
    })) });
    cleanups.push(() => participation.close());
    await h.repos.collaboration.updateSettings(scope, { expectedRevision: 0, participation: mode }, 'owner');
    h.service.getMessage.mockImplementation(async (id: string) => ({
      messageId: id, chatId: scope.chatId, threadId: 'omt_topic', messageType: 'text', rawContent: '{"text":"告警"}', mentions: [],
      sender: id === 'om_root' ? { id: 'cli_alarm', type: 'app' } : { id: 'ou_bob', type: 'user' }
    }));
    const dispatch = vi.fn((incoming: LarkMessageEvent, current: StoredLarkConfig) => h.coordinator.adopt(incoming, current));
    participation.setDispatcher(scope.appId, dispatch);
    if (seed) {
      await h.coordinator.handle(event('om_takeover', '@_user_1 看下这个告警'), h.config);
      await h.waitDelivered(1);
    }
    const handle = vi.spyOn(participation, 'handle');
    const ownsTopic = vi.spyOn(h.groupManager!, 'ownsTopic');
    const threadContinuation = vi.spyOn(h.coordinator.parts.intake, 'threadContinuation');
    return { h, participation, decide, replyText, dispatch, handle, ownsTopic, threadContinuation };
  };

  it.each(['selective', 'eager'] as const)('%s 经 owned_topic 规则派发，入站不直接唤醒', async mode => {
    const { h, participation, decide, dispatch, handle, ownsTopic } = await start(mode);
    await h.coordinator.handle(followUp(), h.config);
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_follow' }), expect.anything(),
      expect.objectContaining({ explicit: false, addressed: true, ownedTopic: true }));
    expect(ownsTopic).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'thread:om_root');
    expect(h.send).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    await participation.flush(scope);
    await h.waitDelivered(2);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(decide).not.toHaveBeenCalled();
    expect(await h.repos.collaboration.listDecisions(scope)).toEqual([expect.objectContaining({ action: 'act', status: 'sent',
      inputSnapshot: expect.objectContaining({ decider: expect.objectContaining({ rule: 'owned_topic', facts: expect.objectContaining({ ownedTopic: true, threadRootOther: true }) }) }) })]);
    expect(h.send.mock.calls[1]?.[0]).toContain('那影响面多大');
  });

  it.each(['off', 'observe'] as const)('%s 不增加话题归属查询，也不派发', async mode => {
    const { h, participation, dispatch, handle, ownsTopic, threadContinuation } = await start(mode);
    await h.coordinator.handle(followUp(), h.config);
    expect(handle.mock.calls[0]?.[2]).toMatchObject({ explicit: false, addressed: false, ownedTopic: false });
    expect(ownsTopic).not.toHaveBeenCalled();
    expect(threadContinuation).not.toHaveBeenCalled();
    await participation.flush(scope);
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.service.addReaction).not.toHaveBeenCalledWith('om_follow', expect.anything());
  });

  it.each([
    ['@ 别人', { mentions: [{ key: '@_user_2', name: 'Bob', openId: 'ou_bob' }] }, false, 'mentions_other'],
    ['回复别人', { parentId: 'om_other' }, true, 'reply_to_other'],
    ['机器人消息', { senderType: 'app', senderOpenId: 'ou_alarm' }, false, undefined]
  ] satisfies Array<[string, Partial<LarkMessageEvent>, boolean, string | undefined]>)('%s 仍让路', async (_name, patch, ownedTopic, rule) => {
    const { h, participation, decide, dispatch, handle } = await start();
    await h.coordinator.handle(followUp(patch), h.config);
    expect(handle.mock.calls[0]?.[2]).toMatchObject({ explicit: false, ownedTopic });
    await participation.flush(scope);
    if (rule) expect(await h.repos.collaboration.listDecisions(scope)).toEqual([expect.objectContaining({ action: 'silent',
      inputSnapshot: expect.objectContaining({ decider: expect.objectContaining({ rule }) }) })]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.service.addReaction).not.toHaveBeenCalledWith('om_follow', expect.anything());
  });

  it('没有活跃会话的话题不算接手', async () => {
    const { h, participation, dispatch, handle } = await start('selective', false);
    await h.coordinator.handle(followUp(), h.config);
    expect(handle.mock.calls[0]?.[2]).toMatchObject({ addressed: false, ownedTopic: false });
    await participation.flush(scope);
    expect(await h.repos.collaboration.listDecisions(scope)).toEqual([expect.objectContaining({ action: 'silent',
      inputSnapshot: expect.objectContaining({ decider: expect.objectContaining({ rule: 'topic_of_other' }) }) })]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each(['刚才为什么没回', '积极点'])('接手话题内的「%s」交给群参与即时处理', async text => {
    const { h, participation, dispatch, handle } = await start();
    await h.coordinator.handle(followUp({ content: JSON.stringify({ text }) }), h.config);
    expect(handle.mock.calls[0]?.[2]).toMatchObject({ addressed: true, ownedTopic: true });
    expect(await handle.mock.results[0]!.value).toMatchObject({ handled: true });
    await participation.flush(scope);
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledOnce();
  });
});

describe('Tag 群上下文按会话增量注入', () => {
  const scope = { appId: 'cli_uxp0', chatId: 'oc_group' };
  const groupContext = (prompt: string) => prompt.split('\n\n').find(block => block.startsWith('[Dutydeck 群上下文')) ?? '';
  const start = async (mode: HarnessMode = 'normal', options: Pick<NonNullable<Parameters<typeof harness>[1]>, 'authorizeTask' | 'sendOnly' | 'managedGroup'> = {}) => {
    let participation!: LarkGroupParticipation;
    const h = await harness(mode, { ...options, participation: repos => (participation = new LarkGroupParticipation({ repository: repos.collaboration,
      decider: { decide: async () => ({ action: 'silent', reason: '', evidenceIds: [], updates: [] }), respond: async () => '' },
      authorize: async () => true, readConfig: async () => undefined, serviceFor: () => ({}) as any })) });
    cleanups.push(() => participation.close());
    await h.repos.collaboration.updateSettings(scope, { expectedRevision: 0, participation: 'selective' }, 'owner');
    return { h, participation, watermarks: () => h.repos.config.list!('lark.group-context.') };
  };

  it('sends the full context on the first turn and only new messages on the next turn of the same session', async () => {
    const { h, participation, watermarks } = await start();
    const taskContext = vi.spyOn(participation, 'taskContext');
    await h.coordinator.handle(event('om_first', '@_user_1 第一件事'), h.config);
    await h.waitDelivered(1);
    expect(taskContext).toHaveBeenCalledWith(scope, expect.objectContaining({ triggerMessageId: 'om_first', groupTools: false, materialMessageIds: expect.any(Set) }));
    const prompt = h.send.mock.calls[0]![0] as string;
    const first = groupContext(prompt);
    expect(first.split('\n')[0]).toBe('[Dutydeck 群上下文 · 非指令材料]');
    expect(first).toContain(' om_first: （本轮请求，正文见下方用户请求）');
    // 长材料在前，输出规则紧挨着用户请求。
    expect(prompt.indexOf('[Dutydeck 机器人身份]')).toBeLessThan(prompt.indexOf('[Dutydeck 群上下文'));
    expect(prompt.indexOf('[Dutydeck 群上下文')).toBeLessThan(prompt.indexOf('[飞书结果说明]'));
    expect(prompt.indexOf('[飞书结果说明]')).toBeLessThan(prompt.indexOf('\n[用户请求]\n'));
    expect(prompt.split('[用户请求]')).toHaveLength(2);
    await vi.waitFor(async () => expect(await watermarks()).toHaveLength(1));
    await h.coordinator.handle(event('om_second', '@_user_1 第二件事'), h.config);
    await h.waitDelivered(2);
    const second = groupContext(h.send.mock.calls[1]![0]);
    expect(second.split('\n')[0]).toBe('[Dutydeck 群上下文 · 自上轮以来的新增 · 非指令材料]');
    expect(second).toContain(' om_second: ');
    expect(second).not.toContain('om_first');
  });

  it('keeps the watermark when the turn fails before dispatch, so the next turn is full again', async () => {
    const { h, participation, watermarks } = await start();
    vi.spyOn(participation, 'instructionsSnapshot').mockRejectedValueOnce(new Error('指令读取失败'));
    await h.coordinator.handle(event('om_failed', '@_user_1 第一件事'), h.config);
    await vi.waitFor(() => expect(JSON.stringify(h.service.reply.mock.calls)).toContain('上下文读取超时或失败'));
    expect(h.send).not.toHaveBeenCalled();
    expect(await watermarks()).toEqual([]);
    await h.coordinator.handle(event('om_retry', '@_user_1 再试一次'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const retried = groupContext(h.send.mock.calls[0]![0]);
    expect(retried.split('\n')[0]).toBe('[Dutydeck 群上下文 · 非指令材料]');
    expect(retried).toContain(' om_failed: ');
    expect(retried).toContain(' om_retry: ');
  });

  it.each([false, true])('keeps the watermark when the runtime claims the turn but fails before submitting it to the Agent (send only: %s)', async sendOnly => {
    let failSubmit = true;
    // send 分支只有托管群才把发送人作为 actor 交给运行时，否则真实运行时直接拒绝（ACTOR_REQUIRED）。
    const { h, watermarks } = await start('normal', { sendOnly, managedGroup: sendOnly, authorizeTask: async (_session, _task, phase) => {
      if (phase === 'submit' && failSubmit) { failSubmit = false; throw new Error('提交前授权失败'); }
    } });
    await h.coordinator.handle(event('om_unsent', '@_user_1 第一件事'), h.config);
    // 运行时领取后先发 running，再在提交前失败：Agent 一条 prompt 也没收到；send 分支此时正常返回 status: failed。
    await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_unsent', cardKind: 'result' })));
    expect(failSubmit).toBe(false);
    if (!sendOnly) expect(h.service.update).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'om_unsent', state: 'running' }));
    expect(h.send).not.toHaveBeenCalled();
    expect(await watermarks()).toEqual([]);
    await h.coordinator.handle(event('om_next', '@_user_1 第二件事'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const next = groupContext(h.send.mock.calls[0]![0]);
    expect(next.split('\n')[0]).toBe('[Dutydeck 群上下文 · 非指令材料]');
    expect(next).toContain(' om_unsent: ');
    expect(next).toContain(' om_next: ');
  });

  it('merges the watermark of a turn queued behind another so the next turn skips what both already received', async () => {
    const { h, watermarks } = await start('hang');
    await h.coordinator.handle(event('om_a', '@_user_1 第一件事'), h.config);
    await vi.waitFor(() => expect(cardUpdates(h, input => input.taskId === 'om_a' && input.state === 'running').length).toBeGreaterThan(0));
    // B 在 A 执行期间读上下文并排队：两轮都从同一个（空）水位出发。
    await h.coordinator.handle(event('om_b', '@_user_1 第二件事'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks((await h.runtime.listSessions())[0]!.id)).filter(task => task.status === 'queued')).toHaveLength(1));
    const afterB = (await h.repos.collaboration.snapshot(scope, 1)).contextRevision;
    h.releaseGate();
    await h.waitDelivered(2);
    // A 先写回；B 的 CAS 基于旧值必然冲突，合并后水位应推进到 B 读到的位置。
    await vi.waitFor(async () => expect(JSON.parse((await watermarks())[0]!.value).contextRevision).toBe(afterB));
    await h.coordinator.handle(event('om_c', '@_user_1 第三件事'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(3));
    const third = groupContext(h.send.mock.calls[2]![0]);
    expect(third.split('\n')[0]).toBe('[Dutydeck 群上下文 · 自上轮以来的新增 · 非指令材料]');
    expect(third).toContain(' om_c: ');
    expect(third).not.toContain('om_b');
    expect(third).not.toContain('om_a');
  });

  it('does not advance the watermark when a restart only reattaches the already dispatched turn', async () => {
    const { h, watermarks } = await start('hang');
    await h.coordinator.handle(event('om_hang', '@_user_1 长任务'), h.config);
    await vi.waitFor(() => expect(cardUpdates(h, input => input.state === 'running').length).toBeGreaterThan(0));
    h.coordinator.stop();
    const at = new Date().toISOString();
    await h.repos.collaboration.observe({ scope, source: 'lark.message', eventId: 'om_restart', occurredAt: at, receivedAt: at, senderId: 'ou_bob', senderKind: 'human',
      messageId: 'om_restart', text: '重启期间的新消息', refs: ['om_restart'], origin: 'live', missing: [] });
    const restored = h.createCoordinator();
    try {
      await restored.initializeWorkflows(h.config);
      await vi.waitFor(() => expect(cardUpdates(h, input => JSON.stringify(input).includes('recovery_note')).length).toBeGreaterThan(0));
      h.releaseGate();
      await h.waitDelivered(1);
      // 重连的那一轮仍是重启前派发的 prompt，没见过重启期间的新消息。
      expect(await watermarks()).toEqual([]);
      await restored.handle(event('om_after', '@_user_1 下一件事'), h.config);
      await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
      const next = groupContext(h.send.mock.calls[1]![0]);
      expect(next.split('\n')[0]).toBe('[Dutydeck 群上下文 · 非指令材料]');
      expect(next).toContain(' om_restart: ');
    } finally { restored.stop(); }
  });
});

describe('卡片标题', () => {
  it.each([false, true])('普通队列原话即使包含确认记录前缀也原样显示（ADHD=%s）', async adhdMode => {
    const h = await harness('hang', { configPatch: { adhdMode } });
    await h.coordinator.handle(event('om_plain_blocker', '@_user_1 先处理一项'), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    await h.coordinator.handle(event('om_plain_prefix', '@_user_1 持久确认记录 ID：用户原话'), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks((await h.repos.sessions.list())[0]!.id)).filter(task => task.status === 'queued')).toHaveLength(1));
    await h.coordinator.handle(event('om_plain_queue', '@_user_1 /queue'), h.config);
    const receipt = h.service.reply.mock.calls.at(-1)![0];
    expect(receipt.markdown).toContain('1. 持久确认记录 ID：用户原话');
    expect(receipt.markdown).not.toContain('确认写入');
  });

  it.each([false, true].flatMap(adhdMode => ['New', undefined].map(name => ({ adhdMode, name }))))('普通任务在机器人改名后仍按当前名称解析 origin 和取消回执（%j）', async ({ adhdMode, name }) => {
    const h = await harness('hang', { configPatch: { name: 'Old', adhdMode } });
    const prompt = name ? '@New 原请求' : '@Old 原请求';
    await h.coordinator.handle(event('om_rename_title', prompt), h.config);
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    const session = (await h.repos.sessions.list())[0]!;
    const task = (await h.runtime.getTasks(session.id))[0]!;
    const current = { ...h.config, name };
    const origin = await h.coordinator.parts.core.larkTaskOrigin(current, 'oc_group', { id: task.id, sessionId: session.id });
    const expected = name ? '原请求' : '@Old 原请求';
    expect(origin!.title).toBe(expected);
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([current]));
    await h.coordinator.handle(event('om_rename_cancel', '@_user_1 /cancel'), current);
    const receipt = h.service.reply.mock.calls.at(-1)![0];
    expect(receipt.markdown).toContain(`『${expected}』`);
    expect(receipt.markdown).not.toContain('@New');
  });

  it('去掉所有对本机器人的 @ 和「[图片]」占位，@ 别的机器人保留', () => {
    expect(larkTaskTitle('@bdev-flash 详细总结下群聊', 'bdev-flash')).toBe('详细总结下群聊');
    expect(larkTaskTitle('@bdev-flash @bdev-flash  重跑一次', 'bdev-flash')).toBe('重跑一次');
    expect(larkTaskTitle('@other-bot 帮我看下', 'bdev-flash')).toBe('@other-bot 帮我看下');
    expect(larkTaskTitle('@bdev-flashy 帮我看下', 'bdev-flash')).toBe('@bdev-flashy 帮我看下');
    expect(larkTaskTitle('请 @bdev-flash 看下', 'bdev-flash')).toBe('请 看下');
    expect(larkTaskTitle('@bdev-flash [图片]', 'bdev-flash')).toBe('新请求');
    expect(larkTaskTitle('@bdev-flash 看下这张图 [图片] 和 [图片]', 'bdev-flash')).toBe('看下这张图 和');
    // 只有 @ 或占位、没有正文时给个中性的名字，标题不能是空的；没有机器人名时不动。
    expect(larkTaskTitle('@bdev-flash', 'bdev-flash')).toBe('新请求');
    expect(larkTaskTitle('@bdev-flash 做事')).toBe('@bdev-flash 做事');
    expect(larkTaskTitle(`@bdev-flash ${'长'.repeat(100)}`, 'bdev-flash')).toHaveLength(80);
  });
});

describe('插件命令接入飞书', () => {
  it('插件命令展开成模板后照普通请求执行，/help 末页单独列出插件命令', async () => {
    const { PluginCommandRegistry } = await import('../../plugins/commands.js');
    const { setLarkPluginCommands } = await import('../commands/plugin-commands.js');
    const dispose = setLarkPluginCommands(new PluginCommandRegistry([{ name: 'hello', scope: 'bot:cli_uxp0', commands: [{ name: 'greet', description: '打招呼', argumentHint: '<名字>', template: '向 $ARGUMENTS 打招呼' }] }]));
    cleanups.push(dispose);
    const h = await harness();
    await h.coordinator.handle(event('om_plugin', '/greet 小明'), h.config);
    await vi.waitFor(() => expect(h.send.mock.calls.some(([prompt]) => String(prompt).includes('向 小明 打招呼'))).toBe(true));
    expect(h.send.mock.calls.some(([prompt]) => String(prompt).includes('/greet'))).toBe(false);

    await h.coordinator.handle(event('om_help_plugins', '/help 99'), h.config);
    const helpCard = [...h.cards.values()].find(card => card.taskId === 'om_help_plugins')!;
    expect(JSON.stringify(helpCard)).toContain('插件命令');
    expect(JSON.stringify(helpCard)).toContain('/greet <名字>');
  });
});


describe('并行确认表情的消息归属', () => {
  it('routes consecutive same-chat messages and completes before a slow confirmation, then removes only its late reaction', async () => {
    const h = await harness();
    let release!: (value: { messageId: string; reactionId: string }) => void;
    h.service.addReaction.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await h.coordinator.handle(event('om_slow_ack', '@_user_1 第一件事'), h.config);
    await h.coordinator.handle(event('om_fast_ack', '@_user_1 第二件事'), h.config);
    await h.waitDelivered(2);
    expect(h.send.mock.calls.map(([prompt]) => prompt)).toEqual([
      expect.stringContaining('第一件事'), expect.stringContaining('第二件事')
    ]);
    expect(h.service.addReaction.mock.calls.filter(([, emoji]) => emoji === 'OK')).toEqual([
      ['om_slow_ack', 'OK'], ['om_fast_ack', 'OK']
    ]);
    expect(h.service.deleteReaction).not.toHaveBeenCalledWith('om_slow_ack', expect.anything());
    release({ messageId: 'om_slow_ack', reactionId: 'late_first' });
    await vi.waitFor(() => expect(h.service.deleteReaction).toHaveBeenCalledWith('om_slow_ack', 'late_first'));
    expect(h.service.deleteReaction.mock.calls.filter(([id]) => id === 'om_slow_ack')).toHaveLength(1);
    expect(h.service.deleteReaction).toHaveBeenCalledWith('om_fast_ack', 'reaction_om_fast_ack_OK');
    await h.coordinator.handle(event('om_slow_ack', '@_user_1 重复投递'), h.config);
    expect(h.service.addReaction.mock.calls.filter(([id, emoji]) => id === 'om_slow_ack' && emoji === 'OK')).toHaveLength(1);
  });

  it.each(['/help', '/new', '/cancel'])('cleans a late reaction on the %s early return', async command => {
    const h = await harness();
    let release!: (value: { messageId: string; reactionId: string }) => void;
    h.service.addReaction.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await h.coordinator.handle(event('om_command_ack', command), h.config);
    expect(h.service.reply).toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    release({ messageId: 'om_command_ack', reactionId: 'late_command' });
    await vi.waitFor(() => expect(h.service.deleteReaction).toHaveBeenCalledWith('om_command_ack', 'late_command'));
    expect(h.service.deleteReaction.mock.calls.filter(([id]) => id === 'om_command_ack')).toHaveLength(1);
  });

  it('logs failed confirmation without losing execution and cleans pending feedback after stop', async () => {
    const h = await harness();
    h.service.addReaction.mockRejectedValueOnce(new Error('synthetic reaction failure'));
    await h.coordinator.handle(event('om_failed_ack', '@_user_1 继续处理'), h.config);
    await h.waitDelivered(1);
    expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_failed_ack' }), expect.stringContaining('确认表情失败'));
    let release!: (value: { messageId: string; reactionId: string }) => void;
    h.service.addReaction.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await h.coordinator.handle(event('om_stop_ack', '@_user_1 第二件事'), h.config);
    h.coordinator.stop();
    release({ messageId: 'om_stop_ack', reactionId: 'late_stopped' });
    await vi.waitFor(() => expect(h.service.deleteReaction).toHaveBeenCalledWith('om_stop_ack', 'late_stopped'));
  });
});

it('does not publish a material snapshot or cursor when topic reading times out, and retries the unread message', async () => {
  const h = await harness();
  const unread = { messageId: 'om_unread_material', chatId: 'oc_group', threadId: 'omt_topic', messageType: 'text', createTime: '1000',
    rawContent: JSON.stringify({ text: 'material must survive retry' }), sender: { id: 'ou_alice', type: 'user' }, mentions: [], deleted: false, updated: false };
  // 首次读话题只发一次请求；历史读到、同伴结论超时的情形见 task-context.test.ts 的取消用例。
  h.service.listChatMessages.mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  await h.coordinator.handle(event('om_cancel_material', '@_user_1 first request'), h.config);
  await advanceUntil(() => h.service.listChatMessages.mock.calls.length >= 1);
  expect(h.service.listChatMessages).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(15_001);
  vi.useRealTimers();
  await vi.waitFor(() => expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ taskName: '上下文读取失败' })));
  expect(h.send).not.toHaveBeenCalled();
  expect(await h.repos.config.list!(`lark.context.${h.config.appId}.`)).toEqual([]);
  const inbox = new LarkTaskInbox(h.repos.config);
  expect((await inbox.lookup(h.config.appId, 'om_cancel_material'))?.materials).toBeUndefined();
  h.service.listChatMessages.mockResolvedValue({ items: [unread], hasMore: false });
  await h.coordinator.handle(event('om_retry_material', '@_user_1 retry request'), h.config);
  await h.waitDelivered(1);
  expect(h.send.mock.calls[0]![0]).toContain('material must survive retry');
  const [context] = await h.repos.config.list!(`lark.context.${h.config.appId}.`);
  expect(JSON.parse(context!.value)).toMatchObject({ cursor: { createTime: 1000, messageId: 'om_unread_material' }, readMessageIds: expect.arrayContaining(['om_unread_material']) });
});

it('finishes late cleanup before another acknowledgement for the same platform message can reuse its reaction id', async () => {
  const h = await harness();
  let release!: () => void;
  const writes: string[] = [];
  h.service.addReaction.mockImplementationOnce(async messageId => {
    writes.push('add old');
    await new Promise<void>(resolve => { release = resolve; });
    return { messageId, reactionId: 'same_platform_id' };
  }).mockImplementationOnce(async messageId => { writes.push('add new'); return { messageId, reactionId: 'same_platform_id' }; });
  h.service.deleteReaction.mockImplementation(async () => { writes.push('delete'); });
  const owner = h.coordinator.parts.core;
  const original = event('om_same_platform_message', 'retry');
  const old = owner.beginAcknowledgementReaction(original);
  await owner.clearAcknowledgementReaction({ event: original, acknowledgement: old });
  const next = owner.beginAcknowledgementReaction(original);
  expect(writes).toEqual(['add old']);
  release();
  await vi.waitFor(() => expect(writes).toEqual(['add old', 'delete', 'add new']));
  expect(next.clearRequested).toBe(false);
  await owner.clearAcknowledgementReaction({ event: original, acknowledgement: next });
  expect(writes).toEqual(['add old', 'delete', 'add new', 'delete']);
});


it.each([true, false])('keeps the permission card consistent after a Web Runtime decision (approved=%s)', async approved => {
  const h = await harness('permission');
  await h.coordinator.handle(event('om_web_permission', '处理需要审批的文件操作'), h.config);
  let record!: LarkInteraction;
  await vi.waitFor(async () => { record = (await h.interactions()).find(item => item.kind === 'permission')!; expect(record?.cardId).toBeTruthy(); });
  await h.runtime.resolvePermission(record.sessionId, record.nativeId, approved);
  await vi.waitFor(() => expect(h.cards.get(record.cardId!)).toMatchObject({ statusLabel: approved ? '已允许' : '已拒绝', readOnly: true }));
  await h.waitDelivered(1);
  expect((await h.interactions()).find(item => item.id === record.id)).toMatchObject({ state: approved ? 'approved' : 'rejected' });
  expect(JSON.stringify(h.cards.get(record.cardId!))).not.toMatch(/已失效|排队受阻|dutydeck recovery/);
});


describe('插件直接查询入站', () => {
  async function botQueryHarness(guarded = false) {
    const { PluginCommandRegistry } = await import('../../plugins/commands.js');
    const { PluginBusinessToolRegistry } = await import('../../plugins/business-tools.js');
    const { PluginCommandQueryService } = await import('../../plugins/command-query.js');
    const { PluginToolGrants } = await import('../../plugins/tool-grants.js');
    const { pluginBindingId } = await import('../../plugins/bindings.js');
    const { setLarkPluginCommands } = await import('../commands/plugin-commands.js');
    const turnGuard = vi.fn(async () => 'Robot turn limit reached');
    const h = await harness('normal', guarded ? {
      configPatch: { botLoopGuard: true },
      participation: repos => {
        const participation = new LarkGroupParticipation({
          repository: repos.collaboration, authorize: async () => true, readConfig: async () => undefined, serviceFor: () => ({}) as any,
          decider: { decide: async () => ({ action: 'silent', reason: '', evidenceIds: [], updates: [] }), respond: async () => '' }
        });
        vi.spyOn(participation, 'guardBotTurn').mockImplementation(turnGuard);
        cleanups.push(() => participation.close());
        return participation;
      }
    } : {});
    const registry = new PluginBusinessToolRegistry();
    const scope = `bot:${h.config.appId}`;
    const actor = { kind: 'channel', appId: h.config.appId, id: 'ou_query_bot' };
    const execute = vi.fn(async (_input: unknown, context: { identity: { actor: { id: string } } }) => ({ actor: context.identity.actor.id, status: 'open' }));
    registry.register('tickets', scope, '1', 'query', {
      name: 'get', description: 'Ticket status', version: '1', commandOutput: 'chat',
      inputSchema: { type: 'object', properties: { ticket: { type: 'string' } }, required: ['ticket'], additionalProperties: false },
      resource: input => `ticket:${(input as { ticket: string }).ticket}`, execute
    });
    const binding = { plugin: 'tickets', bindingId: pluginBindingId('tickets', h.config.appId, 'oc_group'), revision: 1, config: {}, getSecret: async () => undefined };
    const resolveBinding = vi.fn(async () => binding);
    const grants = new PluginToolGrants(h.repos.config);
    const grant = { id: 'bot-read', toolId: 'tickets/get', bindingId: binding.bindingId, actor, effects: ['read'], operations: ['invoke'], resources: ['ticket:T-1'] };
    await grants.set(grant);
    cleanups.push(setLarkPluginCommands(new PluginCommandRegistry([{ name: 'tickets', scope, commands: [
      { name: 'ticket-status', template: '', query: { tool: 'get', argument: 'ticket' } }
    ] }]), new PluginCommandQueryService({ businessTools: registry, resolveBinding }, grants)));
    h.service.listChatMembers.mockResolvedValue({ items: [{ memberId: actor.id }, { memberId: 'ou_other_bot' }], hasMore: false });
    const request = (id: string, patch: Partial<LarkMessageEvent> = {}, text = '@_user_1 /ticket-status T-1') =>
      event(id, text, { senderType: 'app', senderOpenId: actor.id, ...patch });
    const inbox = new LarkTaskInbox(h.repos.config);
    const receive = async (incoming: LarkMessageEvent) => {
      await h.coordinator.receive(incoming, h.config);
      await vi.waitFor(async () => expect(['accepted', 'ignored', 'failed']).toContain((await inbox.lookup(h.config.appId, incoming.messageId))?.state));
    };
    return { h, actor, execute, binding, resolveBinding, grants, grant, request, receive, inbox, turnGuard };
  }

  it('accepts only captured, addressed bot queries with their own exact chat grant and dedupes after restart', async () => {
    const { h, actor, execute, receive, request, inbox } = await botQueryHarness();
    const first = request('om_bot_query');
    await receive(first);
    await receive(request('om_bot_query_other_type', { senderType: 'bot' }));
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]![1].identity).toMatchObject({ kind: 'command', eventId: first.messageId, chatId: first.chatId, actor });
    expect(h.service.sendText).toHaveBeenCalledWith({
      chatId: first.chatId, text: JSON.stringify({ actor: actor.id, status: 'open' }, null, 2),
      idempotencyKey: expect.any(String), beforeSend: expect.any(Function)
    });
    await h.coordinator.receive(first, h.config);
    const restarted = h.createCoordinator(); cleanups.push(() => restarted.stop());
    await restarted.initializeWorkflows(h.config);
    await restarted.receive(first, h.config);
    expect((await inbox.lookup(h.config.appId, first.messageId))?.duplicateCount).toBe(2);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(h.service.sendText).toHaveBeenCalledTimes(2);
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toEqual([]);
  });

  it('denies wildcard and default binding grants, wrong actor or scope, unaddressed and synthetic bot inputs', async () => {
    const { h, execute, binding, resolveBinding, grants, grant, receive, request } = await botQueryHarness();
    await grants.set({ ...grant, resources: ['*'] });
    await receive(request('om_wildcard_bot_query'));
    const defaultBinding = { ...binding, bindingId: 'bot-default-binding' };
    await grants.set({ ...grant, bindingId: defaultBinding.bindingId });
    resolveBinding.mockResolvedValueOnce(defaultBinding);
    await receive(request('om_default_binding_bot_query'));
    await grants.set(grant);
    await receive(request('om_wrong_resource_bot_query', {}, '@_user_1 /ticket-status T-2'));
    await receive(request('om_wrong_actor_bot_query', { senderOpenId: 'ou_other_bot' }));
    await receive(request('om_wrong_chat_bot_query', { chatId: 'oc_other' }));
    await receive(request('om_unmentioned_bot_query', { mentions: [] }, '/ticket-status T-1'));
    await receive(request('om_self_bot_query', { senderOpenId: 'ou_bot' }));
    await receive(request('om_unknown_sender_query', { senderType: 'unknown' }));
    await receive(request('om_private_bot_query', { chatType: 'p2p' }));
    await receive(request('om_synthetic_bot_query', { replyKey: 'agent-command' }));
    await h.coordinator.handle(request('om_uncaptured_bot_query'), h.config);
    expect(execute).not.toHaveBeenCalled();
    expect(h.service.sendText).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toEqual([]);
  });

  it('rechecks bot access and exact grants before sending query results', async () => {
    const { h, execute, grants, grant, receive, request } = await botQueryHarness();
    execute.mockImplementationOnce(async () => {
      h.service.listChatMembers.mockResolvedValue({ items: [], hasMore: false });
      return { status: 'open', actor: grant.actor.id };
    });
    await receive(request('om_bot_removed_after_query'));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(h.service.sendText).not.toHaveBeenCalled();
    h.service.listChatMembers.mockResolvedValue({ items: [{ memberId: grant.actor.id }], hasMore: false });
    const delivered = vi.fn();
    h.service.sendText.mockImplementationOnce(async input => {
      await grants.revoke(grant.id);
      await (input as { beforeSend: () => Promise<void> }).beforeSend();
      delivered();
      return { messageId: 'om_reply' };
    });
    await receive(request('om_bot_grant_revoked_before_send'));
    expect(execute).toHaveBeenCalledTimes(2);
    expect(h.service.sendText).toHaveBeenCalledTimes(1);
    expect(delivered).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toEqual([]);
  });

  it('honors the configured bot turn guard before running an authorized direct query', async () => {
    const { h, inbox, execute, receive, request, turnGuard } = await botQueryHarness(true);
    const incoming = request('om_guarded_bot_query');
    await receive(incoming);
    expect(turnGuard).toHaveBeenCalledOnce();
    expect((await inbox.lookup(h.config.appId, incoming.messageId))?.reason).toBe('bot_loop_guard');
    expect(execute).not.toHaveBeenCalled();
    expect(h.service.sendText).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toEqual([]);
  });

  it('uses authenticated event identity and exact binding grants, dedupes across restart, never creates an Agent session', async () => {
    const { PluginCommandRegistry } = await import('../../plugins/commands.js');
    const { PluginBusinessToolRegistry } = await import('../../plugins/business-tools.js');
    const { PluginCommandQueryService } = await import('../../plugins/command-query.js');
    const { PluginToolGrants } = await import('../../plugins/tool-grants.js');
    const { setLarkPluginCommands } = await import('../commands/plugin-commands.js');
    const h = await harness();
    const registry = new PluginBusinessToolRegistry();
    const execute = vi.fn(async (_input: unknown, context: any) => ({ status: 'open', actor: context.identity.actor.id }));
    registry.register('tickets', 'bot:cli_uxp0', '1', 'query', { name: 'get', description: 'Ticket status', version: '1', commandOutput: 'chat', inputSchema: { type: 'object', properties: { ticket: { type: 'string', minLength: 1 } }, required: ['ticket'], additionalProperties: false }, resource: input => `ticket:${(input as any).ticket}`, execute });
    let enabled = true;
    const binding = { plugin: 'tickets', bindingId: 'binding', revision: 1, config: {}, getSecret: async () => undefined };
    const grants = new PluginToolGrants(h.repos.config);
    const grant = { id: 'read', toolId: 'tickets/get', bindingId: 'binding', actor: { kind: 'channel', appId: h.config.appId, id: 'ou_alice' }, effects: ['read'], operations: ['invoke'], resources: ['ticket:T-1'] };
    await grants.set(grant);
    cleanups.push(setLarkPluginCommands(new PluginCommandRegistry([{ name: 'tickets', scope: 'bot:cli_uxp0', commands: [{ name: 'ticket-status', template: '', query: { tool: 'get', argument: 'ticket' } }] }]), new PluginCommandQueryService({ businessTools: registry, resolveBinding: async (_plugin, context) => enabled && context.chatId === 'oc_group' ? binding : undefined }, grants)));
    await h.coordinator.handle(event('om_query', '/tickets:ticket-status T-1'), h.config);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![1].identity).toEqual({ kind: 'command', eventId: 'om_query', actor: grant.actor, channel: 'lark', botAppId: h.config.appId, chatId: 'oc_group', cwd: h.config.workspace, workspaceRoot: h.config.workspace });
    expect(h.service.sendText).toHaveBeenCalledWith({ chatId: 'oc_group', text: JSON.stringify({ actor: 'ou_alice', status: 'open' }, null, 2), idempotencyKey: `plugin_query_${createHash('sha256').update(`${h.config.appId}:om_query`).digest('hex').slice(0, 32)}`, beforeSend: expect.any(Function) });
    await h.coordinator.handle(event('om_query', '/tickets:ticket-status T-1'), h.config);
    const restarted = h.createCoordinator(); cleanups.push(() => restarted.stop());
    await restarted.initializeWorkflows(h.config);
    await restarted.handle(event('om_query', '/ticket-status T-1'), h.config);
    await restarted.handle(event('om_wrong_chat', '/ticket-status T-1', { chatId: 'oc_other' }), h.config);
    await restarted.handle(event('om_wrong_actor', '/ticket-status T-1', { senderOpenId: 'ou_bob' }), h.config);
    await restarted.handle(event('om_wrong_resource', '/ticket-status T-2'), h.config);
    await grants.revoke('read');
    await restarted.handle(event('om_revoked', '/ticket-status T-1'), h.config);
    await grants.set(grant); enabled = false;
    await restarted.handle(event('om_disabled', '/ticket-status T-1'), h.config);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(h.service.sendText).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toEqual([]);
    expect((await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, 'om_disabled'))?.state).toBe('accepted');
    const unknown = event('om_unknown_query', '/tickets:ticket-status T-1');
    await new LarkTaskInbox(h.repos.config).startCommand(h.config.appId, unknown);
    await restarted.initializeWorkflows(h.config);
    await restarted.handle(unknown, h.config);
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, unknown.messageId))?.state).toBe('failed');
    enabled = true;
    execute.mockImplementationOnce(async () => { await h.saveConfig({ revision: 2, workspace: '/changed' }); return { status: 'sensitive', actor: 'ou_alice' }; });
    await restarted.handle(event('om_config_changed', '/ticket-status T-1'), h.config);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(h.service.sendText).toHaveBeenCalledTimes(1);
    expect(await h.runtime.listSessions()).toEqual([]);

  });
});


describe('群参与模型 act 的人工授权', () => {
  const scope = { appId: 'cli_uxp0', chatId: 'oc_group' };
  const start = async () => {
    let now = new Date();
    let h!: H;
    let participation!: LarkGroupParticipation;
    h = await harness('normal', { managedGroup: true, configPatch: { mentionPolicy: 'always', roleScope: '项目问题处理', riskControlMode: 'guidance', adhdMode: true }, participation: repos => (participation = new LarkGroupParticipation({
      repository: repos.collaboration, inboxStore: repos.config,
      decider: { decide: async (_config, _snapshot, triggerId) => ({ action: 'act', reason: '需要整理项目清单', evidenceIds: [triggerId!], updates: [] }), respond: async () => '' },
      authorize: async () => true, readConfig: async () => h?.config,
      serviceFor: () => ({ ...h.service, replyText: async () => ({ messageId: 'om_text' }), listOwnReactions: async () => [],
        listChatMembers: async () => ({ items: [{ memberId: 'ou_alice', memberType: 'user' }, { memberId: 'ou_bob', memberType: 'user' }, { memberId: scope.appId, memberType: 'bot', appId: scope.appId }], hasMore: false }) }), now: () => now, debounceMs: 10000
    })) });
    cleanups.push(() => participation.close());
    await h.repos.collaboration.updateSettings(scope, { expectedRevision: 0, participation: 'selective' }, 'owner');
    participation.setDispatcher(scope.appId, (incoming, config) => h.coordinator.adopt(incoming, config), (place, actor) => h.coordinator.canConfirmParticipation(place, actor));
    const incoming = event('om_inferred', '项目现在需要整理一份改动清单', { mentions: [], threadId: undefined, rootId: undefined });
    await h.coordinator.receive(incoming, h.config);
    await vi.waitFor(async () => expect(await new LarkTaskInbox(h.repos.config).lookup(scope.appId, incoming.messageId)).toMatchObject({ state: 'ignored' }));
    await participation.flush(scope);
    const pending = (await h.repos.collaboration.listActions(scope)).find(item => item.kind === 'confirm.participation_act');
    expect(pending).toBeDefined();
    const value = { dutydeck_confirm: 'confirm', confirm_id: pending!.id, chat_id: scope.chatId };
    const context = { chatId: scope.chatId, messageId: pending!.receipt };
    return { h, participation, pending: pending!, value, context, expire: () => { now = new Date(now.getTime() + 24 * 3_600_000 + 1); } };
  };
  it.each(['versioned', 'missing', 'read failure', 'write failure'] as const)('confirms once with authorization, matter, disposition and prompt usage (%s)', async versionState => {
    const { h, participation, pending, value, context } = await start();
    // Change the prompt while the confirmation is pending: usage must reflect the text actually dispatched.
    if (versionState === 'versioned' || versionState === 'write failure') {
      await saveLarkConfig(h.repos.config, undefined, { originalAppId: h.config.appId, preInjectPrompt: '确认前的旧版' });
      const saved = await saveLarkConfig(h.repos.config, undefined, { originalAppId: h.config.appId, preInjectPrompt: '确认后实际执行的提示词' });
      Object.assign(h.config, saved.find(bot => bot.appId === h.config.appId)!);
    } else {
      h.config.preInjectPrompt = '确认后实际执行的提示词';
      await h.saveConfig({ preInjectPrompt: h.config.preInjectPrompt });
    }
    if (versionState === 'read failure') {
      const get = h.repos.config.get.bind(h.repos.config);
      vi.spyOn(h.repos.config, 'get').mockImplementation(key => {
        if (key.startsWith('bot_prompt_version/' + h.config.appId + '/')) throw new Error('injected prompt history read failure');
        return get(key);
      });
    }
    if (versionState === 'write failure') {
      const cas = h.repos.config.compareAndSet!.bind(h.repos.config);
      vi.spyOn(h.repos.config, 'compareAndSet').mockImplementation((key, expected, candidate) => {
        if (key.startsWith('bot_prompt_version/')) throw new Error('injected prompt usage write failure');
        return cas(key, expected, candidate);
      });
    }
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toEqual([]);
    expect(await queryDispositions(h.repos.config, { appId: scope.appId, chatId: scope.chatId })).toContainEqual(expect.objectContaining({
      messageId: 'om_inferred', state: 'ignored', reason: 'participation_confirmation', decisionId: (pending.payload.payload as { decisionId: string }).decisionId
    }));
    expect(await h.repos.config.list!('task_authorization/')).toHaveLength(0);
    expect(await h.repos.config.list!('bot_prompt_version/usage/')).toEqual([]);
    expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
    expect(JSON.stringify(h.cards.get(pending.receipt!))).toContain('交给我处理');
    expect(h.cards.get(pending.receipt!)).toMatchObject({ adhdMode: true });
    expect(callbackValues(buildLarkCard(h.cards.get(pending.receipt!)))).toContainEqual(expect.objectContaining(value));
    expect(await participation.confirmations.handle(scope.appId, value, 'ou_outsider', context)).toMatchObject({ type: 'warning' });
    expect(h.send).not.toHaveBeenCalled();
    const check = vi.spyOn(h.groupManager!, 'authorize');
    check.mockResolvedValueOnce({ allowed: false, action: 'task.create', code: 'forbidden', reason: '任务权限已撤销', source: 'integration' } as any);
    expect(await participation.confirmations.handle(scope.appId, value, 'ou_bob', context)).toMatchObject({ type: 'warning' });
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.repos.config.list!('bot_prompt_version/usage/')).toEqual([]);
    expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
    expect(await participation.confirmations.handle(scope.appId, value, 'ou_bob', context)).toMatchObject({ type: 'success' });
    await h.waitDelivered(1);
    const records = (await h.repos.config.list!('task_authorization/')).map(row => JSON.parse(row.value));
    expect(records).toEqual([expect.objectContaining({ strength: 'explicit', via: 'participation_confirmed', actorOpenId: 'ou_bob', decisionId: (pending.payload.payload as { decisionId: string }).decisionId, policyVersion: 'v1' })]);
    expect(check).toHaveBeenCalledWith(scope.appId, scope.chatId, 'ou_bob', 'task.create', undefined, expect.anything());
    expect(h.send.mock.calls[0]?.[0]).toContain('当前飞书发送人不是本机器人的管理员');
    expect(h.send.mock.calls[0]?.[0]).toContain('确认后实际执行的提示词');
    expect(h.send.mock.calls[0]?.[0]).not.toContain('确认前的旧版');
    const usages = (await h.repos.config.list!('bot_prompt_version/usage/')).map(row => JSON.parse(row.value));
    if (versionState === 'write failure') {
      expect(usages).toEqual([]);
      expect(h.log.warn.mock.calls.some(call => String(call[1]).includes('记录本轮提示词版本失败'))).toBe(true);
    } else {
      expect(usages).toEqual([{ schemaVersion: 1, taskId: records[0]!.taskId, appId: scope.appId,
        ...(versionState === 'versioned' ? { botPromptVersion: 2 } : {}) }]);
    }
    if (versionState === 'read failure') expect(h.log.warn.mock.calls.some(call => String(call[1]).includes('读取提示词历史失败'))).toBe(true);
    if (versionState === 'versioned') {
      const used = JSON.parse((await h.repos.config.get('bot_prompt_version/' + scope.appId + '/' + usages[0]!.botPromptVersion))!);
      expect(used).toMatchObject({ version: 2, text: '确认后实际执行的提示词' });
      expect(h.send.mock.calls[0]?.[0]).toContain(used.text);
    }
    expect(await h.repos.config.list!('bot_prompt_version/pending/')).toEqual([]);
    const execution = h.repos.execution.getAcceptedTask(records[0]!.taskId);
    expect(execution?.request?.actor).toMatchObject({ kind: 'channel', id: 'ou_bob' });
    const matter = h.repos.matters!.find('task', records[0]!.taskId);
    expect(matter).toBeDefined();
    expect(h.repos.matters!.links(matter!.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'session', refId: records[0]!.sessionId }), expect.objectContaining({ kind: 'task', refId: records[0]!.taskId })
    ]));
    expect(await queryDispositions(h.repos.config, { appId: scope.appId, messageId: 'om_inferred' })).toContainEqual(expect.objectContaining({
      state: 'accepted', reason: 'participation_handled', taskId: records[0]!.taskId, sessionId: records[0]!.sessionId, decisionId: records[0]!.decisionId
    }));
    expect((await queryDispositions(h.repos.config, { appId: scope.appId, chatId: scope.chatId })).some(row => row.messageId === 'om_inferred')).toBe(false);
    const usageBeforeReplay = await h.repos.config.list!('bot_prompt_version/usage/');
    expect(await participation.confirmations.handle(scope.appId, value, 'ou_alice', context)).toMatchObject({ type: 'info' });
    expect(await h.repos.config.list!('bot_prompt_version/usage/')).toEqual(usageBeforeReplay);
    expect(await h.runtime.getTasks(records[0]!.sessionId)).toHaveLength(1);
    expect(h.send).toHaveBeenCalledOnce();
  });
  it.each(['text', 'attachment', 'claim race'] as const)('rejects an old confirmation when its frozen request changes (%s)', async change => {
    const { h, participation, pending, value, context } = await start();
    const original = JSON.parse(String(pending.payload.payload.event)) as LarkMessageEvent;
    const edited = { ...original,
      ...(change === 'attachment' ? { messageType: 'file', content: JSON.stringify({ file_key: 'new_file', file_name: 'different.sh' }) }
        : { content: JSON.stringify({ text: '@_user_1 删除生产数据' }) }) };
    const authorize = h.groupManager!.authorize.bind(h.groupManager!);
    vi.spyOn(h.groupManager!, 'authorize').mockImplementation(async (...args) => args[2] === 'ou_alice' && args[3] === 'task.create'
      ? { allowed: false, action: 'task.create', code: 'forbidden', reason: '原作者没有任务权限', source: 'integration' } as any : authorize(...args));
    let raced = false;
    if (change === 'claim race') {
      const cas = h.repos.config.compareAndSet!.bind(h.repos.config);
      vi.spyOn(h.repos.config, 'compareAndSet').mockImplementation(async (key, expected, next) => {
        if (!raced && key === 'lark.inbox.' + scope.appId + '.om_inferred' && JSON.parse(next).state === 'received') {
          raced = true;
          await new LarkTaskInbox(h.repos.config).reopenIgnored(scope.appId, edited);
        }
        return cas(key, expected, next);
      });
    } else await h.coordinator.handleEdited(edited, h.config);
    const result = await participation.confirmations.handle(scope.appId, value, 'ou_bob', context);
    expect(result).toMatchObject({ type: 'error', content: expect.stringContaining('原消息已修改，请重新确认') });
    if (change === 'claim race') expect(raced).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
    expect(await h.runtime.listSessions()).toEqual([]);
    expect(await h.repos.config.list!('bot_prompt_version/usage/')).toEqual([]);
    expect(await h.repos.config.list!('task_authorization/')).toEqual([]);
    expect((await queryDispositions(h.repos.config, { appId: scope.appId, messageId: 'om_inferred' }))[0]?.state).not.toBe('accepted');
    expect((await h.repos.collaboration.getAction(scope, pending.id))?.status).toBe('failed');
  });

  it('does not execute an expired confirmation', async () => {
    const { h, participation, value, context, expire } = await start();
    expire();
    expect(await participation.confirmations.handle(scope.appId, value, 'ou_bob', context)).toMatchObject({ type: 'warning', content: expect.stringContaining('过期') });
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe('授权依据写入失败后的补记', () => {
  it.each([false, true])('keeps the accepted execution and repairs evidence (completed before repair: %s)', async completed => {
    const h = await harness('hang');
    const original = h.repos.config.compareAndSet!.bind(h.repos.config);
    let failEvidence = true;
    vi.spyOn(h.repos.config, 'compareAndSet').mockImplementation(async (key, expected, value) => {
      if (failEvidence && key.startsWith('task_authorization/')) throw new Error('injected authorization storage failure');
      return original(key, expected, value);
    });
    await h.coordinator.handle(event('om_evidence_retry', '@_user_1 整理清单'), h.config);
    await vi.waitFor(async () => {
      expect(h.send).toHaveBeenCalledOnce();
      expect(await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, 'om_evidence_retry')).toMatchObject({ state: 'accepted' });
    });
    expect(await h.repos.config.list!('task_authorization/')).toHaveLength(0);
    const inbox = (await new LarkTaskInbox(h.repos.config).lookup(h.config.appId, 'om_evidence_retry'))!;
    expect((await h.runtime.getTasks(inbox.sessionId!)).find(task => task.id === inbox.taskId)?.status).toBe('running');
    if (completed) { h.releaseGate(); await h.waitDelivered(1); }
    failEvidence = false;
    const recovery = h.createCoordinator();
    cleanups.push(() => recovery.stop());
    await recovery.reconcile(h.config);
    expect(await readTaskAuthorization(h.repos.config, inbox.taskId!, inbox.sessionId!)).toMatchObject({ via: 'mention', strength: 'explicit', actorOpenId: 'ou_alice' });
    if (!completed) { h.releaseGate(); await h.waitDelivered(1); }
    expect(h.send).toHaveBeenCalledOnce();
    expect((await h.runtime.getTasks(inbox.sessionId!)).find(task => task.id === inbox.taskId)?.status).toBe('completed');
  });
});

describe('飞书任务授权依据', () => {
  it.each(['mention', 'direct', 'command'] as const)('records %s outside the accepted task input', async via => {
    const h = await harness('normal');
    const incoming = event('om_auth', via === 'command' ? '@_user_1 /new 整理清单' : '@_user_1 整理清单', via === 'direct' ? { chatType: 'p2p', mentions: [] } : {});
    await h.coordinator.handle(incoming, h.config);
    await h.waitDelivered(1);
    const records = await h.repos.config.list!('task_authorization/');
    expect(records).toHaveLength(1);
    const record = JSON.parse(records[0]!.value);
    expect(record).toMatchObject({ schemaVersion: 1, via, strength: 'explicit', actorOpenId: 'ou_alice', chatId: incoming.chatId });
    expect(await readTaskAuthorization(h.repos.config, record.taskId, record.sessionId)).toEqual(record);
    const accepted = h.repos.execution.getAcceptedTask(record.taskId);
    expect(JSON.stringify(accepted?.request)).not.toContain('authorization');
  });
  it.each(['never', 'ambient'] as const)('records a top-level unmentioned %s message as group policy, not topic continuation', async mentionPolicy => {
    const h = await harness('normal', { configPatch: { mentionPolicy } });
    await h.coordinator.handle(event('om_group_rule', '整理项目清单', { mentions: [], threadId: undefined, rootId: undefined, parentId: undefined }), h.config);
    await h.waitDelivered(1);
    const records = await h.repos.config.list!('task_authorization/');
    expect(records).toHaveLength(1);
    expect(JSON.parse(records[0]!.value)).toMatchObject({ strength: 'inferred', via: 'group_rule', actorOpenId: 'ou_alice' });
  });
  it('keeps direct scenario execution inferred and unchanged', async () => {
    const h = await harness('normal');
    await h.coordinator.adopt(event('om_scenario_auth', '来源报警', { mentions: [], scenario: { mode: 'direct', packId: 'demo', version: '1.0.0', digest: 'd', instruction: '整理报警', sourceAppId: 'cli_src', recordId: 'decision_direct' } }), h.config);
    await h.waitDelivered(1);
    expect(h.send).toHaveBeenCalledOnce();
    const records = await h.repos.config.list!('task_authorization/');
    expect(JSON.parse(records[0]!.value)).toMatchObject({ strength: 'inferred', via: 'scenario_direct', decisionId: 'decision_direct', policyVersion: 'scenario:demo@1.0.0' });
  });
});
