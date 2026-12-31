import '../../../../../tests/support/wait-for-defaults.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import { RelayAskBroker } from '@dutydeck/relay';
import type { AgentConfig } from '@dutydeck/shared';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { LarkMessageCoordinator } from './coordinator.js';
import { LarkGroupManager } from '../groups/management.js';
import { chatFactsKey } from '../../bots/group-facts.js';
import { buildLarkCard } from '../cards/layout.js';
import { LarkTaskInbox } from '../inbox/task-inbox.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { buildRepairConfirmCard } from './repair.js';
import { SessionAutomationService } from '../../automation/session-automation.js';
import { executeScheduleCommand, scheduleConfirmationKey, scheduleRequestCard, scheduleTargetVersion, scheduleTransferCard } from '../cards/schedule-command.js';

// mock 开放平台发布会话，避免触网
vi.mock('../open-platform/session.js', () => ({ connectLarkOpenPlatformSession: vi.fn() }));
import { connectLarkOpenPlatformSession } from '../open-platform/session.js';
const connectMock = vi.mocked(connectLarkOpenPlatformSession);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id,
  chatId: 'oc_group',
  chatType: 'group',
  threadId: 'omt_topic',
  rootId: 'om_root',
  senderOpenId: 'ou_alice',
  senderType: 'user',
  messageType: 'text',
  content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }],
  ...patch
});

const repairCallbackValue = (appId = 'cli_test_app') =>
  buildRepairConfirmCard(appId).elements.find(el => el.element_id === 'repair_confirm_run')!.behaviors[0]!.value;

async function testHarness(options: { managedGroup?: boolean; configPatch?: Partial<StoredLarkConfig> } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-l3-test-'));
  const repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: () => {
      const driver: AgentDriver = {
        start: async () => {},
        resume: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        send: async () => {},
        resolvePermission: async () => true
      };
      return driver;
    }
  });

  const broker = new RelayAskBroker(
    { publish: async (sessionId: string, input: any) => { await runtime.publishSessionEvent(sessionId, 'text', { text: input.text, relay: input.kind, askId: input.askId }); } },
    createRelayAskStore(repos.config)
  );
  await broker.initialize();

  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);

  const config: StoredLarkConfig = {
    appId: 'cli_test_app',
    appSecret: 'fake-secret',
    workspace: cwd,
    defaultAgentId: 'mock',
    permissionMode: 'ask',
    listening: true,
    fullTrustConfirmed: true,
    preInjectPrompt: '',
    structuredAskCards: false,
    groupCardMention: false,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    pushIntervalMs: 1_000,
    hideTraceOnComplete: false,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: false,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: 'dangerous',
    riskControlMode: 'off',
    ...options.configPatch
  };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));

  let nextCard = 0;
  const cards = new Map<string, any>();
  const createCard = async (input: any) => { const id = `om_card_${++nextCard}`; cards.set(id, input); return { messageId: id }; };
  const service = {
    send: vi.fn(createCard),
    reply: vi.fn(createCard),
    getMessageLink: vi.fn(async (id: string) => `https://example.test/messages/${id}`),
    uploadFile: vi.fn(async () => `file_${Math.random()}`),
    replyFile: vi.fn(createCard),
    sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => { cards.set(input.messageId, input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string, emojiType = 'OK') => ({ messageId, reactionId: `reaction_${messageId}_${emojiType}` })),
    deleteReaction: vi.fn(async () => {}),
    getUserEmails: vi.fn(async () => ['alice@example.com']),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', threadId: 'omt_topic', messageType: 'text', rawContent: JSON.stringify({ text: 'text' }), sender: { type: 'user' }, mentions: [] })),
    getMessageItems: vi.fn(async () => [] as any[]),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array([65, 66, 67]), contentType: 'text/plain' })),
    readDocument: vi.fn(async (url: string) => ({ url, title: 'doc', text: 'text' }))
  };

  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  let groupManager: LarkGroupManager | undefined;
  if (options.managedGroup) {
    groupManager = new LarkGroupManager(repos, {
      client: () => ({
        getBotInfo: async () => ({ appName: config.appId, openId: 'ou_bot' }),
        checkApplicationIdentity: async () => ({ verified: true, reportedAppId: config.appId, tenantKey: 'synthetic-tenant' }),
        listChats: async () => ({ items: [{ chatId: 'oc_group', name: 'Test Group', chatMode: 'topic' }], hasMore: false }),
        listChatMembers: async () => ({
          items: [
            { memberId: 'ou_alice', openId: 'ou_alice', name: 'Alice', memberType: 'user' },
            { memberId: 'ou_bob', openId: 'ou_bob', name: 'Bob', memberType: 'user' }
          ],
          hasMore: false,
          securityLimited: false
        }),
        getUserEmails: async () => ['alice@example.com']
      }) as any
    });
    await groupManager.sync(config.appId);
    await groupManager.save(config.appId, 'oc_group', { expectedRevision: 0, patch: {} });
  }

  const authorize = vi.fn(async () => true);
  const authorizeGroup = vi.fn(async () => true);
  const automation = new SessionAutomationService({ repositories: repos, runtime, authorize, authorizeGroup });

  const coordinator = new LarkMessageCoordinator(
    runtime,
    service as any,
    log,
    Math.random,
    'ou_bot',
    undefined,
    repos.channelMappings,
    async () => 'group',
    undefined,
    groupManager,
    { store: repos.config, broker, automation }
  );
  await coordinator.initializeWorkflows(config);
  await coordinator.startReconciliation(config);

  const saveConfig = async (patch: Partial<StoredLarkConfig>) => {
    Object.assign(config, patch);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    await coordinator.initializeWorkflows(config);
  };

  const stopAll = async () => {
    coordinator.stop();
    automation.close();
    broker.close();
    await broker.flush();
    await runtime.shutdown();
    repos.close();
    await rm(cwd, { recursive: true, force: true });
  };
  cleanups.push(stopAll);

  return { cwd, repos, runtime, config, service, groupManager, automation, authorize, authorizeGroup, coordinator, saveConfig };
}

describe('F2-14: 没配白名单时禁止执行 /repair', () => {
  it('未配置白名单时，非托管群中 /repair 命令被拒，提示在 Web 上操作', async () => {
    const h = await testHarness({ configPatch: { allowedUsers: [], allowedEmails: [] } });
    await h.coordinator.handle(event('msg_repair_1', '/repair', { senderOpenId: 'ou_alice' }), h.config);
    const reply = h.service.reply.mock.calls.at(-1)![0] as any;
    expect(reply.taskName).toBe('/repair 未执行');
    expect(reply.markdown).toBe('未配置操作白名单时，飞书里不能执行 /repair，请在 Web 上操作。');
    expect(JSON.stringify(reply)).not.toContain('dutydeck_repair');
  });

  it('未配置白名单时，确认卡回调同样被拒，文案提示在 Web 上操作', async () => {
    const h = await testHarness({ configPatch: { allowedUsers: [], allowedEmails: [] } });
    const context = { messageId: 'om_confirm_card', chatId: 'oc_group' };
    const res = await h.coordinator.handleAction(repairCallbackValue(h.config.appId), 'ou_alice', context);
    expect(res).toMatchObject({
      type: 'warning',
      content: '未配置操作白名单时，飞书里不能执行 /repair，请在 Web 上操作。'
    });
  });

  it('配置了白名单且操作人在名单中时，允许执行 /repair 命令并展示确认卡', async () => {
    const h = await testHarness({
      configPatch: {
        allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }]
      }
    });
    await h.coordinator.handle(event('msg_repair_2', '/repair', { senderOpenId: 'ou_alice' }), h.config);
    const reply = h.service.reply.mock.calls.at(-1)![0] as any;
    expect(JSON.stringify(reply)).toContain('dutydeck_repair');
  });

  it('配置了白名单但操作人不在名单中时，/repair 命令和确认卡回调均被拒，提示需要安装管理员权限', async () => {
    const h = await testHarness({
      configPatch: {
        allowedUsers: [{ openId: 'ou_carol', name: 'Carol' }]
      }
    });
    // 命令被拒
    await h.coordinator.handle(event('msg_repair_3', '/repair', { senderOpenId: 'ou_alice' }), h.config);
    const reply = h.service.reply.mock.calls.at(-1)![0] as any;
    expect(reply.taskName).toBe('/repair 未执行');
    expect(reply.markdown).toBe('当前账号不在机器人白名单中，无法执行 /repair。请联系机器人管理员把你加入白名单后重试。');

    // 确认卡回调被拒
    const context = { messageId: 'om_confirm_card', chatId: 'oc_group' };
    const res = await h.coordinator.handleAction(repairCallbackValue(h.config.appId), 'ou_alice', context);
    expect(res).toMatchObject({
      type: 'warning',
      content: '当前账号无权执行 /repair：需要安装管理员权限。'
    });
  });

  it('托管群里被授予 high_risk.execute 权限的人允许执行 /repair', async () => {
    const h = await testHarness({ managedGroup: true });
    // 普通成员 Bob 在托管群无 high_risk 权限被拒（保持原文案）
    await h.coordinator.handle(event('msg_repair_bob', '/repair', { senderOpenId: 'ou_bob' }), h.config);
    const bobReply = h.service.reply.mock.calls.at(-1)![0] as any;
    expect(bobReply.markdown).toBe('当前账号无权执行应用修复：需要安装管理员权限。');

    // 给 Alice 授予 high_risk 权限
    const bot = (await h.groupManager!.groups()).groups[0]!.bots[0]!;
    const aliceMember = (await h.groupManager!.members(h.config.appId, 'oc_group')).members
      .find(member => member.openId === 'ou_alice')!;
    await h.groupManager!.save(h.config.appId, 'oc_group', {
      expectedRevision: bot.binding!.revision,
      patch: {},
      roleChanges: [
        {
          kind: 'create',
          principalId: aliceMember.principalId,
          role: 'can_operate',
          operateScope: 'own_runs',
          actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false }
        }
      ]
    });
    await h.coordinator.handle(event('msg_repair_alice', '/repair', { senderOpenId: 'ou_alice' }), h.config);
    const aliceReply = h.service.reply.mock.calls.at(-1)![0] as any;
    expect(JSON.stringify(aliceReply)).toContain('dutydeck_repair');
  });
});

describe('/schedule every 遇到同名计划', () => {
  it('不新建也不更新，回复中文说明、当前状态、启停命令和 Web 编辑入口', async () => {
    const h = await testHarness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] } });
    const session = await h.runtime.start({ agentId: 'mock', cwd: h.cwd, source: 'lark', sourceId: `${h.config.appId}:oc_group:group` });
    const config = { ...h.config, webBaseUrl: 'https://dutydeck.example.com/' };
    const run = (id: string, text: string) => executeScheduleCommand(h.automation, h.repos.config, session.id, text, event(id, `/schedule ${text}`), config);
    expect(await run('om_first', 'every 30 巡检构建')).toContain('已保存「巡检构建」，每 30 分钟在新会话里执行一次');
    const [created] = (await h.automation.listBySession(session.id, 'ou_alice')).schedules;
    expect(created).toMatchObject({ mode: 'fresh' });
    const link = `https://dutydeck.example.com/?nav=automation&automationSession=${encodeURIComponent(session.id)}&schedule=${created!.id}`;

    const disabled = await run('om_second', 'every 60 巡检构建');
    expect(disabled).toContain('本对话已有同名定时任务「巡检构建」（状态：已停用），未重复创建；如需修改请编辑该任务。');
    expect(disabled).toContain(`/schedule enable ${created!.id}`);
    expect(disabled).toContain(`[在 Web 中编辑](${link})`);
    expect(disabled).not.toMatch(/already has a schedule/);

    await h.automation.updateSchedule(session.id, created!.id, { expectedRevision: created!.revision, enabled: true }, 'ou_alice');
    const enabled = await run('om_third', 'every 15 巡检构建');
    expect(enabled).toContain('（状态：启用）');
    expect(enabled).toContain(`/schedule disable ${created!.id}`);
    const schedules = (await h.automation.listBySession(session.id, 'ou_alice')).schedules;
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ id: created!.id, enabled: true, trigger: { kind: 'interval', everySeconds: 1800 } });
  });
});

describe('F2-5: 定时结果卡「停用此计划」按钮与标题', () => {
  it('点击停用按钮成功停用计划，并返回成功反馈', async () => {
    const h = await testHarness({
      configPatch: {
        allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }]
      }
    });
    // 建立一个 session 和对应的 schedule
    const session = await h.runtime.start({
      agentId: 'mock',
      cwd: h.cwd,
      source: 'lark',
      sourceId: `${h.config.appId}:oc_group:group`
    });
    const at = new Date().toISOString();
    const sched = await h.automation.createSchedule(
      session.id,
      {
        name: '夜间构建分析',
        prompt: 'analyze build',
        trigger: { kind: 'interval', everySeconds: 3600, anchorAt: at },
        timezone: 'Asia/Shanghai',
        dstPolicy: { gap: 'skip', overlap: 'first' },
        condition: { kind: 'always' }
      },
      'ou_alice'
    );
    await h.automation.updateSchedule(session.id, sched.id, { expectedRevision: 1, enabled: true }, 'ou_alice');

    // 绑定计划的投递位置
    await h.repos.config.set(`automation.delivery-target.${sched.id}`, JSON.stringify({
      appId: h.config.appId,
      chatId: 'oc_group',
      replyMessageId: 'om_root'
    }));

    // 此时计划已启用
    const listBefore = await h.automation.listBySession(session.id);
    expect(listBefore.schedules.find(s => s.id === sched.id)?.enabled).toBe(true);

    // 触发点击「停用此计划」按钮
    const context = { messageId: 'om_result_card', chatId: 'oc_group' };
    const res = await h.coordinator.handleAction(
      { dutydeck_schedule_disable: sched.id },
      'ou_alice',
      context
    );
    expect(res).toMatchObject({
      type: 'success',
      content: expect.stringContaining('已停用')
    });

    // 校验计划确实已被停用
    const listAfter = await h.automation.listBySession(session.id);
    expect(listAfter.schedules.find(s => s.id === sched.id)?.enabled).toBe(false);
  });

  it('跨会话伪造另一个聊天里的计划 id 时被拒，计划保持启用', async () => {
    const h = await testHarness({
      configPatch: {
        allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }]
      }
    });
    const session = await h.runtime.start({
      agentId: 'mock',
      cwd: h.cwd,
      source: 'lark',
      sourceId: `${h.config.appId}:oc_bob_group:group`
    });
    const at = new Date().toISOString();
    const sched = await h.automation.createSchedule(
      session.id,
      {
        name: 'Bob 的群计划',
        prompt: 'run check',
        trigger: { kind: 'interval', everySeconds: 3600, anchorAt: at },
        timezone: 'Asia/Shanghai',
        dstPolicy: { gap: 'skip', overlap: 'first' },
        condition: { kind: 'always' }
      },
      'ou_bob'
    );
    await h.automation.updateSchedule(session.id, sched.id, { expectedRevision: 1, enabled: true }, 'ou_bob');
    await h.repos.config.set(`automation.delivery-target.${sched.id}`, JSON.stringify({
      appId: h.config.appId,
      chatId: 'oc_bob_group',
      replyMessageId: 'om_bob_root'
    }));

    // Alice 在另一个群 oc_alice_chat 里尝试停用 Bob 的计划
    const forgedContext = { messageId: 'om_alice_card', chatId: 'oc_alice_chat' };
    const res = await h.coordinator.handleAction(
      { dutydeck_schedule_disable: sched.id },
      'ou_alice',
      forgedContext
    );
    expect(res).toMatchObject({
      type: 'warning',
      content: '这张卡不属于这个计划，无法停用。'
    });

    // 校验计划仍然是启用状态
    const listAfter = await h.automation.listBySession(session.id);
    expect(listAfter.schedules.find(s => s.id === sched.id)?.enabled).toBe(true);
  });

  it('没有权限的人点击停用按钮被拒绝', async () => {
    const h = await testHarness({
      configPatch: {
        allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }]
      }
    });
    const session = await h.runtime.start({
      agentId: 'mock',
      cwd: h.cwd,
      source: 'lark',
      sourceId: `${h.config.appId}:oc_group:group`
    });
    const at = new Date().toISOString();
    const sched = await h.automation.createSchedule(
      session.id,
      {
        name: '夜间分析',
        prompt: 'analyze build',
        trigger: { kind: 'interval', everySeconds: 3600, anchorAt: at },
        timezone: 'Asia/Shanghai',
        dstPolicy: { gap: 'skip', overlap: 'first' },
        condition: { kind: 'always' }
      },
      'ou_alice'
    );
    await h.repos.config.set(`automation.delivery-target.${sched.id}`, JSON.stringify({
      appId: h.config.appId,
      chatId: 'oc_group',
      replyMessageId: 'om_root'
    }));

    // 未在白名单的 Bob 点击
    const context = { messageId: 'om_result_card', chatId: 'oc_group' };
    const res = await h.coordinator.handleAction(
      { dutydeck_schedule_disable: sched.id },
      'ou_bob',
      context
    );
    expect(res).toMatchObject({
      type: 'warning',
      content: '当前账号没有操作此任务的权限。'
    });
  });

  it('点击不存在的计划按钮返回提示', async () => {
    const h = await testHarness({
      configPatch: {
        allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }]
      }
    });
    const context = { messageId: 'om_result_card', chatId: 'oc_group' };
    const res = await h.coordinator.handleAction(
      { dutydeck_schedule_disable: 'non_existent_schedule' },
      'ou_alice',
      context
    );
    expect(res).toMatchObject({
      type: 'warning',
      content: '当前话题没有此计划'
    });
  });
});

describe('Agent 代建计划的确认卡：启用与停用', () => {
  async function pendingSchedule(h: Awaited<ReturnType<typeof testHarness>>) {
    const session = await h.runtime.start({ agentId: 'mock', cwd: h.cwd, source: 'lark', sourceId: `${h.config.appId}:oc_group:group` });
    const sched = await h.automation.createSchedule(session.id, {
      name: '盯结论', prompt: '看看这个话题有没有排查结论', trigger: { kind: 'interval', everySeconds: 900, anchorAt: new Date().toISOString() },
      timezone: 'Asia/Shanghai', dstPolicy: { gap: 'skip', overlap: 'first' }, condition: { kind: 'always' }
    }, 'ou_alice');
    const target = { appId: h.config.appId, chatId: 'oc_group', replyMessageId: 'om_request', replyInThread: true };
    await h.repos.config.set(`automation.delivery-target.${sched.id}`, JSON.stringify(target));
    await h.repos.config.set(scheduleConfirmationKey(h.config.appId, 'om_request_card'), sched.id);
    return { session, sched, target, enable: toggleButton(scheduleRequestCard(sched, target, await h.service.getMessageLink(target.replyMessageId))).behaviors[0].value };
  }
  const toggleButton = (card: any) => card.elements.find((element: any) => element.element_id === 'schedule_request_toggle');

  it('点「启用」后计划开始执行，确认卡原位改成已启用并给「停用」；再点停用改回待启用', async () => {
    const h = await testHarness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] } });
    const { session, sched, enable } = await pendingSchedule(h);
    const context = { messageId: 'om_request_card', chatId: 'oc_group' };

    const enabled = await h.coordinator.handleAction(enable, 'ou_alice', context);
    expect(enabled).toMatchObject({ type: 'success', content: expect.stringContaining('已启用') });
    expect((await h.automation.listBySession(session.id)).schedules[0]!.enabled).toBe(true);
    await vi.waitFor(() => expect(h.service.update).toHaveBeenCalledTimes(1));
    const redrawn = h.service.update.mock.calls[0]![0] as any;
    expect(redrawn).toMatchObject({ messageId: 'om_request_card', statusLabel: '已启用' });
    expect(toggleButton(redrawn).text.content).toBe('停用');
    expect(toggleButton(redrawn).behaviors[0].value).toEqual({ dutydeck_schedule_disable: sched.id, card: 'request' });

    const disabled = await h.coordinator.handleAction({ dutydeck_schedule_disable: sched.id, card: 'request' }, 'ou_alice', context);
    expect(disabled).toMatchObject({ type: 'success', content: expect.stringContaining('已停用') });
    await vi.waitFor(() => expect(h.service.update).toHaveBeenCalledTimes(2));
    expect(toggleButton(h.service.update.mock.calls[1]![0]).text.content).toBe('确认启用');
    const stopped = await h.automation.getScheduleDefinition(session.id, sched.id);
    expect(await h.coordinator.handleAction(enable, 'ou_alice', context)).toEqual(enabled);
    expect(await h.automation.getScheduleDefinition(session.id, sched.id)).toEqual(stopped);

    // 结果卡上的「停用此计划」不带 card 标记：只停用，不重绘结果正文。
    await h.coordinator.handleAction(toggleButton(h.service.update.mock.calls[1]![0]).behaviors[0].value, 'ou_alice', context);
    await vi.waitFor(() => expect(h.service.update).toHaveBeenCalledTimes(3));
    await h.coordinator.handleAction({ dutydeck_schedule_disable: sched.id }, 'ou_alice', { messageId: 'om_result_card', chatId: 'oc_group' });
    expect((await h.automation.listBySession(session.id)).schedules[0]!.enabled).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.service.update).toHaveBeenCalledTimes(3);
  });

  it.each(['body', 'time', 'condition', 'target', 'legacy'] as const)('要求重新确认变更后的计划或无版本旧卡 (%s)', async changed => {
    const h = await testHarness();
    const { session, sched, target, enable } = await pendingSchedule(h);
    const context = { messageId: 'om_request_card', chatId: 'oc_group' };
    if (changed === 'body') await h.automation.updateSchedule(session.id, sched.id, { expectedRevision: sched.revision, prompt: '核对修改后的结论' }, 'ou_alice');
    if (changed === 'time') await h.automation.updateSchedule(session.id, sched.id, {
      expectedRevision: sched.revision, trigger: { ...sched.trigger, kind: 'interval', everySeconds: 1800, anchorAt: new Date().toISOString() }, timezone: 'UTC'
    }, 'ou_alice');
    if (changed === 'condition') await h.automation.updateSchedule(session.id, sched.id, {
      expectedRevision: sched.revision, mode: 'fresh', completionCondition: '直到确认完成'
    }, 'ou_alice');
    if (changed === 'target') await h.repos.config.set(`automation.delivery-target.${sched.id}`, JSON.stringify({ ...target, replyMessageId: 'om_changed' }));
    const value = changed === 'legacy' ? { dutydeck_schedule_enable: sched.id, card: 'request' } : enable;
    const current = () => h.automation.getScheduleDefinition(session.id, sched.id, 'ou_alice');

    expect(await h.coordinator.handleAction(value, 'ou_alice', context)).toMatchObject({ type: 'warning', content: expect.stringContaining('重新确认') });
    const before = await current();
    expect(before.enabled).toBe(false);
    const latest = h.service.update.mock.calls[0]![0];
    const body = latest.elements.find((element: any) => element.element_id === 'schedule_request').content;
    expect(body).toContain(before.prompt);
    expect(body).toContain(before.timezone);
    if (changed === 'time') expect(body).toContain('每 30 分钟');
    if (changed === 'condition') expect(body).toContain('直到确认完成');
    expect(body).toContain(`**发到哪**：[打开计划回报话题](https://example.test/messages/${changed === 'target' ? 'om_changed' : 'om_request'})`);
    const latestValue = toggleButton(latest).behaviors[0].value;
    expect(latestValue).toMatchObject({ revision: before.revision, delivery: expect.any(String) });

    const results = await Promise.all([h.coordinator.handleAction(latestValue, 'ou_alice', context), h.coordinator.handleAction(latestValue, 'ou_alice', context)]);
    expect(results[0]).toMatchObject({ type: 'success', content: expect.stringContaining('已启用') });
    expect(results[1]).toEqual(results[0]);
    expect(await current()).toMatchObject({ enabled: true, revision: before.revision + 1 });
  });

  it.each(['unversioned', 'versioned', 'link-unavailable'] as const)('重绑后旧卡始终标明实际回报话题 (%s)', async kind => {
    const h = await testHarness();
    const { session, sched, target, enable } = await pendingSchedule(h);
    const context = { messageId: 'om_request_card', chatId: 'oc_group' };
    const newTarget = { ...target, replyMessageId: 'om_new_topic' };
    await h.repos.config.set(`automation.delivery-target.${sched.id}`, JSON.stringify(newTarget));
    // Some old builds already wrote the new binding's revision and digest, but showed "本话题".
    const { targetLinkShown: _shown, ...oldVersioned } = { ...enable, delivery: scheduleTargetVersion(newTarget) };
    const old = kind === 'unversioned' ? { dutydeck_schedule_enable: sched.id, card: 'request' } : oldVersioned;
    if (kind === 'link-unavailable') h.service.getMessageLink.mockRejectedValueOnce(new Error('message link unavailable'));
    expect(await h.coordinator.handleAction(old, 'ou_alice', context)).toMatchObject({ type: 'warning' });
    expect(await h.automation.getScheduleDefinition(session.id, sched.id)).toMatchObject({ enabled: false });
    const latest = () => h.service.update.mock.calls.at(-1)![0];
    if (kind === 'link-unavailable') {
      expect(toggleButton(latest())).toBeUndefined();
      expect(JSON.stringify(latest().elements)).toContain('请到实际回报话题核对位置');
      expect(await h.coordinator.handleAction(old, 'ou_alice', context)).toMatchObject({ type: 'warning' });
    }
    const assertTarget = () => {
      expect(latest().messageId).toBe(context.messageId);
      const rendered = JSON.stringify(latest().elements);
      expect(rendered).toContain('**发到哪**：[打开计划回报话题](https://example.test/messages/om_new_topic)');
      expect(rendered).not.toContain('本话题');
      expect(rendered).not.toContain('/messages/om_request');
    };
    assertTarget();
    expect(await h.coordinator.handleAction(toggleButton(latest()).behaviors[0].value, 'ou_alice', context)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(toggleButton(latest()).text.content).toBe('停用'));
    assertTarget();
    expect(await h.coordinator.handleAction(toggleButton(latest()).behaviors[0].value, 'ou_alice', context)).toMatchObject({ type: 'success' });
    await vi.waitFor(() => expect(toggleButton(latest()).text.content).toBe('确认启用'));
    assertTarget();
  });

  it('验权期间修改计划后，旧确认不会启用新版本', async () => {
    const h = await testHarness();
    const { session, sched, enable } = await pendingSchedule(h);
    let resume!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    h.authorize.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { resume = resolve; entered(); });
      return true;
    });
    const click = h.coordinator.handleAction(enable, 'ou_alice', { messageId: 'om_request_card', chatId: 'oc_group' });
    await waiting;
    try {
      await h.automation.updateSchedule(session.id, sched.id, { expectedRevision: sched.revision, prompt: '并发修改后的正文' }, 'ou_alice');
    } finally { resume(); }
    expect(await click).toMatchObject({ type: 'warning' });
    expect(await h.automation.getScheduleDefinition(session.id, sched.id)).toMatchObject({ enabled: false, prompt: '并发修改后的正文' });
    expect(JSON.stringify(h.service.update.mock.calls[0])).toContain('并发修改后的正文');
  });

  it.each(['definition', 'delivery'] as const)('写入前变化仍拦截旧确认 (%s)', async changed => {
    const h = await testHarness();
    const { session, sched, target, enable } = await pendingSchedule(h);
    const repo = h.repos.config;
    const original = repo.compareAndSetBatch!.bind(repo);
    vi.spyOn(repo, 'compareAndSetBatch').mockImplementationOnce(async (checks, writes, project) => {
      if (changed === 'definition') {
        await h.automation.updateSchedule(session.id, sched.id, { expectedRevision: sched.revision, prompt: '写入前修改正文' }, 'ou_alice');
      } else {
        await repo.set(`automation.delivery-target.${sched.id}`, JSON.stringify({ ...target, replyMessageId: 'om_other_root' }));
      }
      return original(checks, writes, project);
    });
    expect(await h.coordinator.handleAction(enable, 'ou_alice', { messageId: 'om_request_card', chatId: 'oc_group' })).toMatchObject({ type: 'warning' });
    const current = await h.automation.getScheduleDefinition(session.id, sched.id, 'ou_alice');
    expect(current.enabled).toBe(false);
    expect(current.revision).toBe(sched.revision + (changed === 'definition' ? 1 : 0));
    expect(await repo.list!('lark.schedule_enable.')).toEqual([]);
  });

  it('明确管理命令仍能启用和停用，撤权后不能从旧卡启用', async () => {
    const h = await testHarness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] } });
    const { session, sched, enable } = await pendingSchedule(h);
    const message = event('om_manage', '/schedule');
    expect(await executeScheduleCommand(h.automation, h.repos.config, session.id, `enable ${sched.id}`, message, h.config)).toContain('已启用');
    expect(await executeScheduleCommand(h.automation, h.repos.config, session.id, `disable ${sched.id}`, message, h.config)).toContain('已停用');
    await h.saveConfig({ allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    expect(await h.coordinator.handleAction(enable, 'ou_alice', { messageId: 'om_request_card', chatId: 'oc_group' })).toMatchObject({ type: 'warning', content: '当前账号没有操作此任务的权限。' });
    expect(await h.automation.getScheduleDefinition(session.id, sched.id)).toMatchObject({ enabled: false });
    expect(h.service.update).not.toHaveBeenCalled();
  });

  it('没有权限的人或别的聊天里点「启用」被拒，计划保持停用', async () => {
    const h = await testHarness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] } });
    const { session, sched, enable } = await pendingSchedule(h);
    expect(await h.coordinator.handleAction({ dutydeck_schedule_enable: sched.id, card: 'request' }, 'ou_bob', { messageId: 'om_request_card', chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning', content: '当前账号没有操作此任务的权限。' });
    expect(await h.coordinator.handleAction({ dutydeck_schedule_enable: sched.id, card: 'request' }, 'ou_alice', { messageId: 'om_other', chatId: 'oc_other' }))
      .toMatchObject({ type: 'warning', content: '这张卡不属于这个计划，无法启用。' });
    expect(await h.coordinator.handleAction(enable, 'ou_alice', { messageId: 'om_copied', chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning', content: expect.stringContaining('无法核实') });
    expect((await h.automation.listBySession(session.id)).schedules[0]!.enabled).toBe(false);
    expect(h.service.update).not.toHaveBeenCalled();
  });
});

describe('定时委托卡片按钮回调', () => {
  it('把确认、暂停、停止等点击交给 mandateCards，并把拒绝原因原样回给点击者', async () => {
    const h = await testHarness();
    const context = { messageId: 'om_result_card', chatId: 'oc_group' };
    const value = { dutydeck_mandate: 'stop', ref: 'mandate-1' };
    expect(await h.coordinator.handleAction(value, 'ou_alice', context)).toMatchObject({ type: 'error', content: '这张卡片已失效。' });
    const callback = vi.fn(async () => '已停止，这个定时任务不会再执行。');
    h.automation.mandateCards = { callback };
    expect(await h.coordinator.handleAction(value, 'ou_alice', context)).toEqual({ type: 'success', content: '已停止，这个定时任务不会再执行。' });
    expect(callback).toHaveBeenCalledWith('cli_test_app', value, 'ou_alice', context);
    callback.mockRejectedValueOnce(new Error('只有发起人或有操作权限的人能处理这个定时任务。'));
    expect(await h.coordinator.handleAction(value, 'ou_bob', context)).toMatchObject({ type: 'error', content: '只有发起人或有操作权限的人能处理这个定时任务。' });
  });
});


it('enables and disables a sibling session plan using its original authorization scope', async () => {
  const h = await testHarness();
  const source = await h.runtime.start({ agentId: 'mock', cwd: h.cwd, source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_root`, permissionMode: 'ask' });
  const child = await h.runtime.start({ agentId: 'mock', cwd: h.cwd, source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_child`, permissionMode: 'ask' });
  const created = await h.automation.createSchedule(source.id, { name: '检查', prompt: '检查构建', trigger: { kind: 'interval', everySeconds: 60, anchorAt: '2026-01-01T00:00:00Z' }, timezone: 'UTC', dstPolicy: { gap: 'skip', overlap: 'first' }, condition: { kind: 'always' } }, 'ou_alice');
  h.repos.matters!.ensureSession({ sessionId: child.id, sourceSessionId: source.id, relation: 'handoff', title: '检查' });
  expect(await executeScheduleCommand(h.automation, h.repos.config, child.id, `enable ${created.id}`, event('om_enable_sibling', ''), h.config)).toContain('已启用');
  expect((await h.automation.getScheduleDefinition(source.id, created.id, 'ou_alice')).enabled).toBe(true);
  expect(await executeScheduleCommand(h.automation, h.repos.config, child.id, `disable ${created.id}`, event('om_disable_sibling', ''), h.config)).toContain('已停用');
});

describe('等待与归群计划', () => {
  const at = () => new Date(Date.now() + 8 * 3_600_000).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false }).replace(' ', 'T');
  async function setup(ownership = false, configPatch: Partial<StoredLarkConfig> = {}) {
    const h = await testHarness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }], ...configPatch } });
    const session = await h.runtime.start({ agentId: 'mock', cwd: h.cwd, source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_root` });
    const wait = await h.automation.createSchedule(session.id, { name: '等确认', prompt: '按回复继续', trigger: { kind: 'at', localDateTime: at() }, timezone: 'Asia/Shanghai', dstPolicy: { gap: 'shift_forward', overlap: 'first' },
      condition: { kind: 'always' }, wait: { kind: 'reply', fromOpenId: 'ou_bob' }, ...(ownership ? { ownership: { scope: 'group' as const } } : {}) }, 'ou_alice');
    await h.repos.config.set(`automation.delivery-target.${wait.id}`, JSON.stringify({ appId: h.config.appId, chatId: 'oc_group', replyMessageId: 'om_request', replyInThread: true }));
    const command = (id: string, text: string, sender = 'ou_alice', mentions = event('x', '').mentions) => executeScheduleCommand(h.automation, h.repos.config, session.id, text, event(id, `/schedule ${text}`, { senderOpenId: sender, mentions }), h.config);
    return { ...h, session, wait, command };
  }

  it('/schedule 显示在等什么、等到什么时候，并能取消', async () => {
    const h = await setup();
    const draft = await h.command('om_1', '', 'ou_bob');
    expect(draft).toContain('**未启用 · 等确认**');
    await h.command('om_2', `enable ${h.wait.id}`);
    const listed = await h.command('om_3', '', 'ou_bob');
    expect(listed).toContain('**在等 · 等确认**');
    expect(listed).toContain('**等什么**：你在本话题回复');
    expect(listed).toContain('**最多等到**');
    expect(listed).toContain('最后修改：Alice（启用');
    expect(listed).toContain(`取消等待：\`/schedule disable ${h.wait.id}\``);
    await h.command('om_4', `disable ${h.wait.id}`);
    expect(await h.command('om_5', '')).toContain('**已停止 · 等确认**');
  });

  it('收到话题里的回复就登记，机器人自己发的不算，而且不挡住消息本身的处理', async () => {
    const h = await setup();
    await h.command('om_2', `enable ${h.wait.id}`);
    const observe = vi.spyOn(h.automation, 'observeMessage');
    const fires = async () => JSON.parse((await h.repos.config.get(`session_automation/wait/${h.wait.id}`))!).fireCount;
    await h.coordinator.receive(event('om_self', '我自己说的', { senderOpenId: 'ou_bot', senderType: 'app', mentions: [], createTime: String(Date.now()) }), h.config);
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
    expect(observe.mock.calls[0]![0]).toMatchObject({ self: true, bot: true });
    expect(await fires()).toBe(0);
    await h.coordinator.receive(event('om_answer', '可以', { senderOpenId: 'ou_bob', mentions: [], createTime: String(Date.now()) }), h.config);
    await vi.waitFor(async () => expect(await fires()).toBe(1));
    observe.mockRejectedValueOnce(new Error('storage down'));
    await expect(h.coordinator.receive(event('om_more', '再说一句', { senderOpenId: 'ou_bob', mentions: [], createTime: String(Date.now()) }), h.config)).resolves.toBeUndefined();
  });

  it('外部群里的回复不登记为等到的事件，内部群照常登记', async () => {
    const h = await testHarness({ managedGroup: true });
    const observe = vi.spyOn(h.automation, 'observeMessage').mockResolvedValue(undefined);
    const mark = (external: boolean) => h.repos.config.set(chatFactsKey(h.config.appId, 'oc_group'), JSON.stringify({ name: 'Test Group', external, observedAt: new Date().toISOString() }));
    const inbox = new LarkTaskInbox(h.repos.config);
    await mark(true);
    await h.coordinator.receive(event('om_external', '可以', { senderOpenId: 'ou_bob', mentions: [] }), h.config);
    await vi.waitFor(async () => expect(await inbox.lookup(h.config.appId, 'om_external')).toMatchObject({ reason: 'access_denied' }));
    expect(observe).not.toHaveBeenCalled();
    await mark(false);
    await h.coordinator.receive(event('om_internal', '可以', { senderOpenId: 'ou_bob', mentions: [] }), h.config);
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
    expect(observe.mock.calls[0]![0]).toMatchObject({ messageId: 'om_internal' });
  });

  it('/schedule enable 归群计划时，没确认过现在内容的人先拿到写着当前内容的确认卡，点了才启用', async () => {
    const h = await setup(true);
    const enable = (id: string, sender = 'ou_alice') => h.coordinator.handle(event(id, `@_user_1 /schedule enable ${h.wait.id}`, { senderOpenId: sender }), h.config);
    const cards = () => h.service.reply.mock.calls.map(([input], index) => ({ input, index })).filter(({ input }) => JSON.stringify(input).includes('dutydeck_schedule_enable'));
    const state = () => h.automation.getScheduleDefinition(h.session.id, h.wait.id);
    const toggle = (card: any) => card.elements.find((element: any) => element.element_id === 'schedule_request_toggle').behaviors[0].value;
    await enable('om_e1');
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    expect(await state()).toMatchObject({ enabled: false, ownership: { confirmed: false } });
    const first = cards()[0]!;
    const messageId = (await h.service.reply.mock.results[first.index]!.value).messageId;
    await vi.waitFor(async () => expect(await h.repos.config.get(scheduleConfirmationKey(h.config.appId, messageId))).toBe(h.wait.id));

    // 看卡期间别人改了内容：旧卡作废，原位换成现在的内容。
    await h.automation.updateSchedule(h.session.id, h.wait.id, { expectedRevision: (await state()).revision, prompt: '别人改过的要求' }, 'ou_bob');
    expect(await h.coordinator.handleAction(toggle(first.input), 'ou_alice', { messageId, chatId: 'oc_group' })).toMatchObject({ type: 'warning', content: expect.stringContaining('重新确认') });
    expect(await state()).toMatchObject({ enabled: false });
    const redrawn = h.service.update.mock.calls.at(-1)![0];
    expect(JSON.stringify(redrawn.elements)).toContain('别人改过的要求');
    expect(await h.coordinator.handleAction(toggle(redrawn), 'ou_alice', { messageId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    expect(await state()).toMatchObject({ enabled: true, ownership: { runsAs: 'ou_alice', confirmed: true } });

    // 确认过同一份内容的人停用后可以直接启用；另一个人仍要先看卡。
    await h.command('om_e2', `disable ${h.wait.id}`);
    expect(await h.command('om_e3', `enable ${h.wait.id}`)).toContain('已启用');
    await h.command('om_e4', `disable ${h.wait.id}`);
    await enable('om_e5', 'ou_bob');
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    expect(await state()).toMatchObject({ enabled: false });
  });

  it('归群的持续等待触发过一次后再修改，确认卡和刷新后的旧卡都能重新启用', async () => {
    const h = await setup();
    const created = await h.automation.createSchedule(h.session.id, { name: '持续等回复', prompt: '每条回复都处理', trigger: { kind: 'at', localDateTime: at() }, timezone: 'Asia/Shanghai', dstPolicy: { gap: 'shift_forward', overlap: 'first' },
      condition: { kind: 'always' }, wait: { kind: 'reply', fromOpenId: 'ou_bob', repeat: true }, ownership: { scope: 'group' } }, 'ou_alice');
    await h.repos.config.set(`automation.delivery-target.${created.id}`, JSON.stringify({ appId: h.config.appId, chatId: 'oc_group', replyMessageId: 'om_request', replyInThread: true }));
    const state = () => h.automation.getScheduleDefinition(h.session.id, created.id);
    const button = (card: any) => card.elements.find((element: any) => element.element_id === 'schedule_request_toggle')?.behaviors[0].value;
    const cards = () => h.service.reply.mock.calls.map(([input], index) => ({ input, index })).filter(({ input }) => JSON.stringify(input).includes('schedule_request'));
    const enable = async (id: string) => {
      const before = cards().length;
      await h.coordinator.handle(event(id, `@_user_1 /schedule enable ${created.id}`), h.config);
      await vi.waitFor(() => expect(cards()).toHaveLength(before + 1));
      const { input, index } = cards().at(-1)!;
      const { messageId } = await h.service.reply.mock.results[index]!.value;
      await vi.waitFor(async () => expect(await h.repos.config.get(scheduleConfirmationKey(h.config.appId, messageId))).toBe(created.id));
      return { input, messageId };
    };
    const first = await enable('om_w1');
    expect(await h.coordinator.handleAction(button(first.input), 'ou_alice', { messageId: first.messageId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await h.automation.observeMessage({ appId: h.config.appId, chatId: 'oc_group', messageId: 'om_answer', rootId: 'om_root', senderOpenId: 'ou_bob', bot: false, self: false, at: new Date().toISOString(), text: '可以' });
    await h.automation.tick();
    expect((await state()).wait).toMatchObject({ fireCount: 1, state: 'waiting' });
    await h.automation.updateSchedule(h.session.id, created.id, { expectedRevision: (await state()).revision, prompt: '改过一次的正文', enabled: false }, 'ou_alice');
    const second = await enable('om_w2');
    expect(JSON.stringify(second.input.elements)).toContain('改过一次的正文');
    expect(button(second.input)).toMatchObject({ dutydeck_schedule_enable: created.id });
    expect(await h.command('om_list', '')).toContain(`\`/schedule enable ${created.id}\``);

    // 看卡期间又延长了时间：旧卡刷新成现在的内容，仍然给按钮。
    const later = new Date(Date.now() + 20 * 3_600_000).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false }).replace(' ', 'T');
    await h.automation.updateSchedule(h.session.id, created.id, { expectedRevision: (await state()).revision, trigger: { kind: 'at', localDateTime: later } }, 'ou_bob');
    expect(await h.coordinator.handleAction(button(second.input), 'ou_alice', { messageId: second.messageId, chatId: 'oc_group' })).toMatchObject({ type: 'warning', content: expect.stringContaining('重新确认') });
    const redrawn = h.service.update.mock.calls.at(-1)![0];
    expect(button(redrawn)).toMatchObject({ dutydeck_schedule_enable: created.id });
    expect(await h.coordinator.handleAction(button(redrawn), 'ou_alice', { messageId: second.messageId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    expect(await state()).toMatchObject({ enabled: true, wait: { state: 'waiting', fireCount: 0 } });
  });

  it('确认卡和转移卡写明 CI 条件只看哪个工作流', () => {
    const cards = (workflow?: string) => {
      const schedule = { schemaVersion: 1, id: 'schedule_ci', revision: 4, generation: 3, sessionId: 's1', name: '跟进构建', prompt: '看失败原因', trigger: { kind: 'interval', everySeconds: 900, anchorAt: '2026-01-01T00:00:00.000Z' }, timezone: 'Asia/Shanghai',
        dstPolicy: { gap: 'skip', overlap: 'first' }, condition: { kind: 'ci_new_failure', provider: 'github', ...(workflow ? { workflow } : {}), repository: { owner: 'octo', name: 'repo', slug: 'octo/repo' }, headSha: 'a'.repeat(40), observedRunIds: [] }, mode: 'fresh', enabled: false, createdAt: '', updatedAt: '',
        ownership: { scope: 'personal', transfer: { id: 't1', to: 'group', targetId: 'ou_bob', identityRule: 'confirmer', waitingFor: ['ou_bob'], expiresAt: '2026-12-09T00:00:00.000Z' } } } as any;
      return [scheduleTransferCard(schedule), scheduleRequestCard(schedule, { appId: 'cli_test_app', chatId: 'oc_group', replyMessageId: 'om_request', replyInThread: true }, 'https://example.test/m')].map(card => JSON.stringify(card.elements));
    };
    for (const text of cards('build')) expect(text).toContain('工作流「build」');
    for (const text of cards('test')) expect(text).toContain('工作流「test」');
    for (const text of cards()) { expect(text).toContain('出现新的失败构建时才执行'); expect(text).not.toContain('工作流「'); }
  });

  it('转移卡和启用确认卡写的是同一份执行内容', () => {
    const schedule = { schemaVersion: 1, id: 'schedule_same', revision: 4, generation: 3, sessionId: 's1', name: '跟进', prompt: `先看一遍。${'长正文'.repeat(80)}末尾要求`, trigger: { kind: 'interval', everySeconds: 900, anchorAt: '2026-01-01T00:00:00.000Z' }, timezone: 'Asia/Shanghai',
      dstPolicy: { gap: 'skip', overlap: 'first' }, condition: { kind: 'always' }, mode: 'fresh', completionCondition: '全部合并', deadlineAt: '2026-12-01T10:00:00.000Z', enabled: false, createdAt: '', updatedAt: '',
      ownership: { scope: 'personal', transfer: { id: 't1', to: 'group', targetId: 'ou_bob', identityRule: 'confirmer', waitingFor: ['ou_bob'], expiresAt: '2026-12-09T00:00:00.000Z' } } } as any;
    const target = { appId: 'cli_test_app', chatId: 'oc_group', replyMessageId: 'om_request', replyInThread: true };
    for (const card of [scheduleTransferCard(schedule), scheduleRequestCard(schedule, target, 'https://example.test/m')]) {
      const text = JSON.stringify(card.elements);
      for (const part of ['末尾要求', '**什么时候**：每 15 分钟', '**直到**：全部合并', '**截止**：2026/12/1 18:00:00', '**怎么执行**：每次开新会话']) expect(text).toContain(part);
    }
    const long = { ...schedule, prompt: '字'.repeat(9000) + '末尾要求' };
    const request = scheduleRequestCard(long, target, 'https://example.test/m');
    for (const card of [scheduleTransferCard(long), request, { ...request, elements: [{ tag: 'markdown', content: '更新' }, ...request.elements] }]) {
      const rendered = JSON.stringify(buildLarkCard(card));
      expect(rendered).not.toContain('末尾要求');
      expect(rendered).not.toMatch(/schedule_transfer_approve|dutydeck_schedule_enable/);
    }
    const template = { ...schedule, workTemplate: { id: 'release', version: 3 } };
    for (const card of [scheduleTransferCard(template), scheduleRequestCard(template, target, 'https://example.test/m')]) expect(JSON.stringify(card.elements)).toContain('**工作项模板**：release（版本 3）');
  });

  it('没有原话题权限的本群成员能看到并停用归群计划，看不到个人计划', async () => {
    const h = await setup(true);
    const target = `automation.delivery-target.${h.wait.id}`;
    await h.automation.confirmScheduleEnable(h.session.id, h.wait.id, h.wait.revision, 'ou_alice', { check: { key: target, expected: (await h.repos.config.get(target))! }, receiptKey: 'lark.schedule_enable.cli_test_app.setup' });
    h.authorize.mockImplementation(async (...args: unknown[]) => args[1] !== 'ou_bob');
    const listed = await h.command('om_3', '', 'ou_bob');
    expect(listed).toContain('归属：本群 · 负责人：Alice · 执行身份：Alice');
    const other = await h.runtime.start({ agentId: 'mock', cwd: h.cwd, source: 'lark', sourceId: `${h.config.appId}:oc_group:group:thread:om_other` });
    h.authorize.mockResolvedValue(true);
    expect(await executeScheduleCommand(h.automation, h.repos.config, other.id, '', event('om_4', '/schedule', { senderOpenId: 'ou_bob' }), h.config)).toContain(h.wait.id);
    expect(await executeScheduleCommand(h.automation, h.repos.config, other.id, `disable ${h.wait.id}`, event('om_5', '', { senderOpenId: 'ou_bob' }), h.config)).toContain('已停用');
  });

  it('/schedule group 发出双方确认卡，各自点确认后才生效', async () => {
    const h = await setup();
    await h.command('om_2', `enable ${h.wait.id}`);
    await h.coordinator.handle(event('om_cmd', `@_user_1 /schedule group ${h.wait.id} @_user_2`, { mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }, { key: '@_user_2', name: 'Bob', openId: 'ou_bob' }] }), h.config);
    await vi.waitFor(() => expect(h.service.reply.mock.calls.some(([input]) => JSON.stringify(input).includes('dutydeck_schedule_transfer'))).toBe(true));
    const card = h.service.reply.mock.calls.map(([input]) => input).find(input => JSON.stringify(input).includes('dutydeck_schedule_transfer'));
    expect(card.elements[0].content).toContain('转为本群所有，负责人是 <at id=ou_bob></at>');
    const approve = card.elements.find((element: any) => element.element_id === 'schedule_transfer_approve').behaviors[0].value;
    const context = { messageId: 'om_transfer_card', chatId: 'oc_group' };
    expect(await h.coordinator.handleAction(approve, 'ou_carol', context)).toMatchObject({ type: 'warning', content: expect.stringContaining('本人') });
    expect(await h.coordinator.handleAction(approve, 'ou_bob', { ...context, chatId: 'oc_elsewhere' })).toMatchObject({ type: 'warning' });
    expect(await h.coordinator.handleAction(approve, 'ou_bob', context)).toMatchObject({ type: 'success', content: expect.stringContaining('还差另一方') });
    expect(await h.automation.isGroupSchedule(h.wait.id)).toBe(false);
    expect(await h.coordinator.handleAction(approve, 'ou_alice', context)).toMatchObject({ type: 'success', content: expect.stringContaining('生效') });
    expect(await h.automation.isGroupSchedule(h.wait.id)).toBe(true);
    await vi.waitFor(() => expect(JSON.stringify(h.service.update.mock.calls.at(-1))).toContain('现在归本群所有'));
    expect(await h.coordinator.handleAction(approve, 'ou_alice', context)).toMatchObject({ type: 'warning' });
  });
});
