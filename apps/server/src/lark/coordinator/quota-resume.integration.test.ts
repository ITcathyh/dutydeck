import { components } from '../../../../../tests/support/lark-card.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { TestLarkCoordinator } from './test-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { claudeApiError } from '@dutydeck/pty-driver';
import { BACKGROUND_FOLLOWUP, type AgentConfig, type DriverContext, type DriverFactory, type NormalizedDriverEvent } from '@dutydeck/shared';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { buildLarkCard } from '../cards/layout.js';
import { deliverableStatuses, externalGroup, externalGroups } from './colleague-input.test-helpers.js';
import { cancelQuotaResume, readQuotaResume, writeQuotaResume } from '../../tasks/quota-resume.js';

/**
 * 额度失败后到点接着跑：真实 Runtime + SQLite + 受控 ACP driver，只有时钟是假的（Date），对账由用例主动推进。
 * driver 按脚本回复：字符串是额度报错，undefined 是正常完成，'lost' 是提交后断线（结果未知），后面可以跟断线前的报错。
 */

const start = Date.parse('2026-03-02T12:00:00Z');
const minute = 60_000, hour = 60 * minute;
const subscription = "You've hit your session limit · resets 3pm (UTC)";
const gateway = 'API Error: 429 Too Many Requests';
const lost = 'lost';
/** 先有输出再限流：有了活动，兜底 Agent 不会接手。 */
const partial = 'API Error: 429 Rate limited after partial output';
const claudeError = (text: string, error = 'rate_limit') => claudeApiError({ type: 'assistant', uuid: randomUUID(), isApiErrorMessage: true, error, apiErrorStatus: 429,
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } })!.data;
const crashed = 'server exploded';
const failure = (reply: string) => reply === crashed ? { message: crashed } : reply.startsWith('billing') ? claudeError(reply, 'billing_error') : claudeError(reply);

const buttons = (input: any) => components(buildLarkCard(input)).filter(el => el.tag === 'button').map(el => el.element_id as string);
const shown = (input: any) => JSON.stringify(buildLarkCard(input));

interface DriverState { idle: boolean; background: boolean; stops: number; emit?: (event: NormalizedDriverEvent) => void }
function quotaFactory(replies: Array<string | undefined>, sent: Array<{ sessionId: string; prompt: string; at: number }>, state: DriverState): DriverFactory {
  const factory: DriverFactory = (configured, _protocol, emit, _onExit, sessionId, context) => {
    const ctx = context as DriverContext;
    state.emit = emit;
    return {
      start: async () => {
        if (ctx.protocol === 'controlled-v1' && ctx.native?.expected) ctx.native.confirmed(ctx.native.expected);
        else if (ctx.protocol === 'controlled-v1' && ctx.native) {
          const expected = { nativeCreationId: randomUUID(), sessionKey: ctx.native.sessionKey, agent: configured.id, command: [process.execPath], cwd: configured.cwd ?? '/tmp', executionDomain: ctx.executionDomain };
          ctx.native.reserve(expected);
          ctx.native.confirmed({ ...expected, acpxRecordId: 'acp-record-1', backendSessionId: 'backend-1', defaults: {} });
        }
      },
      prepareSubmission: input => ctx.prepareSubmission(input),
      send: async input => {
        const prompt = typeof input === 'string' ? input : input.prompt;
        sent.push({ sessionId, prompt, at: Date.now() });
        const reply = replies.shift();
        if (reply?.startsWith(lost)) {
          if (reply !== lost) emit({ type: 'error', data: failure(reply.slice(lost.length)) });
          throw new Error('connection lost after submission');
        }
        if (typeof input !== 'string') input.onAccepted({ submissionId: input.submissionId, kind: 'provider_accepted', provider: 'acp', receiptRef: `prompt-result:${input.submissionId}`, digest: input.inputDigest });
        if (reply?.startsWith(partial)) emit({ type: 'text', data: { text: '已经改了一半' } });
        if (reply) emit({ type: 'error', data: failure(reply) });
        else emit({ type: 'text', data: { text: '请求已完成' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      },
      isIdle: () => state.idle, hasBackgroundWork: () => state.background, prepareForIdleRetirement: async () => true,
      interrupt: async () => {}, resume: async () => {}, stop: async () => { state.stops++; }, isStopped: async () => true,
      configureNative: async request => {
        const prepared = ctx.prepareSubmission({ taskId: 'configuration', attemptId: 'configuration', submissionId: request.operationId, prompt: '', executionOptions: { permissionMode: 'full-trust' as const } });
        return { context: prepared.nativeContextRef!, driverInstanceId: ctx.driverInstanceId, operationId: request.operationId, target: request.target, evidence: {} };
      }
    };
  };
  factory.controlledResources = () => true;
  return factory;
}

const message = (id: string, text = '修一下构建', extra: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', rootId: 'om_root', threadId: 'omt_topic',
  messageType: 'text', content: JSON.stringify({ text: `@_user_1 ${text}` }), senderOpenId: 'ou_alice', senderType: 'user',
  mentions: [{ key: '@_user_1', name: 'Dutydeck', openId: 'ou_bot' }], ...extra
});

const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: start }); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.useRealTimers(); });

async function setup(replies: Array<string | undefined>, overrides: Partial<StoredLarkConfig> = {}, groupManager?: any, resultImages?: any) {
  const cwd = await mkdtemp(join(tmpdir(), 'dd-quota-resume-card-'));
  const config: StoredLarkConfig = {
    appId: 'app', appSecret: 'fixture', name: 'Dutydeck', workspace: cwd, defaultAgentId: 'primary',
    fullTrustConfirmed: true, listening: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false,
    groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 60_000, hideTraceOnComplete: false,
    allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'danger', riskControlMode: 'off', ...overrides
  };
  const agent: AgentConfig = { id: 'primary', name: 'Primary', command: 'unused', args: [], protocol: 'acp', cwd, env: {},
    permissionMode: 'full-trust', timeout: 0, capabilities: { pause: false, resume: true }, builtin: false };
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  const issued: any[] = [];
  let echoes = 0;
  const service = {
    addReaction: vi.fn(async () => ({ reactionId: 'r1' })), deleteReaction: vi.fn(async () => {}),
    reply: vi.fn(async (input: any) => { issued.push(input); return { messageId: `om_reply_${issued.length}` }; }),
    send: vi.fn(async (input: any) => { issued.push(input); return { messageId: `om_send_${issued.length}` }; }),
    callOpenApi: vi.fn(async (_path: string, _init: { method: string; body: Record<string, string> }) => ({ data: { message_id: 'om_dm' } })),
    replyText: vi.fn(async (_input: any) => ({ messageId: `om_echo_${++echoes}` })), update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
    getUserEmails: vi.fn(async () => ['alice@example.com']),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false }))
  };
  const sent: Array<{ sessionId: string; prompt: string; at: number }> = [];
  const driver: DriverState = { idle: true, background: false, stops: 0 };
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(), driverIdleTimeoutMs: 0, workspaceRoot: join(cwd, 'worktrees'),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), driverFactory: quotaFactory(replies, sent, driver)
  });
  await runtime.initialize([agent, { ...agent, id: 'spare', name: 'Spare' }]);
  const open = async () => {
    const next = new TestLarkCoordinator(runtime, service as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => 0, 'ou_bot', undefined, repos.channelMappings, undefined, undefined, groupManager, { store: repos.config, resultImages,
        accountQuotas: { forSession: async () => ({ client: 'claude', agents: [], windows: { fiveHour: { usedPercent: 100, resetsAt: (start + 3 * hour) / 1000, observedAt: new Date(start).toISOString() } } }) } });
    cleanups.push(async () => { next.stop(); });
    await next.initializeWorkflows(config);
    // 对账由用例主动推进：周期定时器排到用例不会等到的时间之后。
    await next.startReconciliation(config, 3_600_000);
    return next;
  };
  cleanups.push(async () => { await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  let coordinator = await open();
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 1000; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 10)); }
    throw new Error('condition not reached');
  };
  const saved = async (id: string) => { const extra = (await repos.channelMappings.get('lark-card:app', id))?.extra; return extra ? JSON.parse(extra) : undefined; };
  const h = {
    config, repos, runtime, issued, service, sent, driver, until, saved,
    get coordinator() { return coordinator; },
    result: async (id: string) => {
      await until(async () => Boolean((await saved(id))?.final_message_id));
      return issued.find(input => input.cardKind === 'result' && input.taskId === id);
    },
    /** 原结果卡现在的样子：发出时的内容，或最近一次重绘。 */
    card: async (id: string) => {
      const finalId = (await saved(id)).final_message_id;
      return service.update.mock.calls.map(([input]) => input).filter(input => input.messageId === finalId).at(-1) ?? await h.result(id);
    },
    click: async (action: string, id: string, operator = 'ou_alice', turn = '1') => coordinator.handleAction({ action, task_id: id, turn }, operator,
      { messageId: (await saved(id)).final_message_id, chatId: 'oc_group' }),
    record: async (session = sent[0]!.sessionId) => (await readQuotaResume(repos.config, session))!.record,
    /** 把钟拨到某个时刻并完整对账一轮。 */
    reconcileAt: async (time: number) => { vi.setSystemTime(time); await coordinator.reconcile(config); },
    setConfig: async (patch: Partial<StoredLarkConfig>) => { Object.assign(config, patch); await repos.config.set(larkBotsConfigKey, JSON.stringify([config])); },
    restart: async (time = Date.now()) => { coordinator.stop(); vi.setSystemTime(time); coordinator = await open(); }
  };
  return h;
}
type Harness = Awaited<ReturnType<typeof setup>>;

/** 跑一条额度失败的任务并点「额度恢复后自动继续」。 */
async function scheduled(replies: Array<string | undefined> = [subscription, undefined], overrides: Partial<StoredLarkConfig> = {}, groupManager?: any) {
  const h = await setup(replies, overrides, groupManager);
  await h.coordinator.handle(message('om_task'), h.config);
  await h.result('om_task');
  expect(await h.click('quota_resume', 'om_task')).toMatchObject({ type: 'success' });
  return h;
}
const dueAt = async (h: Harness) => (await h.record()).dueAt!;
const cancelled = async (h: Harness, note: string) => {
  expect(await h.record()).toMatchObject({ status: 'cancelled', note: expect.stringContaining(note) });
  const card = await h.card('om_task');
  expect(shown(card)).toContain('自动继续已取消');
  expect(buttons(card).filter(id => id.startsWith('quota_resume'))).toEqual([]);
};

describe('三种失败的分流', () => {
  it('有重置时间：默认只给按钮，不点就不排期；只有发起人能点；到点后在原会话原话题接着做', async () => {
    const h = await setup([subscription, undefined]);
    await h.coordinator.handle(message('om_task'), h.config);
    const card = await h.result('om_task');
    expect(card.state).toBe('failed');
    expect(buttons(card)).toContain('quota_resume_schedule');
    expect(buttons(card)).not.toContain('retry');
    expect(shown(card)).toContain('额度恢复后自动继续');
    await h.reconcileAt(start + 5 * hour);
    expect(h.sent).toHaveLength(1);
    vi.setSystemTime(start);

    expect(await h.click('quota_resume', 'om_task', 'ou_bob')).toMatchObject({ type: 'warning', content: expect.stringContaining('只有发起这条任务的人') });
    expect(await h.record()).toMatchObject({ status: 'offered' });
    expect(await h.click('quota_resume', 'om_task')).toMatchObject({ type: 'success' });
    const due = await dueAt(h);
    expect(due).toBeGreaterThan(start + 3 * hour);
    expect(due).toBeLessThanOrEqual(start + 3 * hour + 2 * minute);
    await h.until(async () => buttons(await h.card('om_task')).includes('quota_resume_cancel'));
    expect(shown(await h.card('om_task'))).toContain('已安排自动继续');

    await h.reconcileAt(due - 1_000);
    expect(h.sent).toHaveLength(1);
    await h.reconcileAt(due);
    await h.until(() => h.sent.length === 2);
    expect(h.sent[1]!.sessionId).toBe(h.sent[0]!.sessionId);
    expect(h.sent[1]!.prompt).toContain('不要重复已经完成的操作');
    expect(h.sent[1]!.prompt).not.toContain('修一下构建');
    expect(h.service.replyText).toHaveBeenCalledTimes(1);
    expect(h.service.replyText.mock.calls[0]![0]).toMatchObject({ messageId: (await h.saved('om_task')).final_message_id, replyInThread: true });
    const resumed = await h.result('om_echo_1');
    expect(resumed.state).toBe('completed');
    expect((await h.saved('om_echo_1'))).toMatchObject({ sender_open_id: 'ou_alice', thread_id: 'omt_topic', chat_id: 'oc_group' });
    expect(await h.record()).toMatchObject({ status: 'started', resumeMessageId: 'om_echo_1' });
    const original = await h.card('om_task');
    expect(shown(original)).toContain('已自动继续');
    expect(buttons(original)).not.toContain('quota_resume_cancel');
    await h.reconcileAt(due + hour);
    expect(h.sent).toHaveLength(2);
  });

  it('自动继续的那一轮也按自己的任务判断能不能带图，不沿用失败那一轮的', async () => {
    const resultImages = { permitted: vi.fn(async () => false), forTask: vi.fn(async (..._args: any[]) => undefined) };
    const h = await setup([subscription, undefined], { quotaAutoResume: true }, undefined, resultImages);
    await h.coordinator.handle(message('om_task'), h.config);
    await h.result('om_task');
    await h.until(async () => (await h.record()).status === 'waiting');
    await h.reconcileAt(await dueAt(h));
    await h.result('om_echo_1');
    const [failed, resumed] = [(await h.saved('om_task')).runtime_task_id, (await h.saved('om_echo_1')).runtime_task_id];
    expect(resumed).not.toBe(failed);
    expect(resultImages.forTask.mock.calls.map(call => call[3])).toEqual([failed, resumed]);
  });

  it('机器人设置为总是自动继续时，失败后直接排期', async () => {
    const h = await setup([subscription, undefined], { quotaAutoResume: true });
    await h.coordinator.handle(message('om_task'), h.config);
    const card = await h.result('om_task');
    expect(buttons(card)).toContain('quota_resume_cancel');
    expect(await h.record()).toMatchObject({ status: 'waiting', ordinal: 1 });
    await h.reconcileAt(await dueAt(h));
    await h.until(() => h.sent.length === 2);
  });

  it('限流但没说时间：点一次后按 2、5、15 分钟退避，三次都不行就停', async () => {
    const h = await scheduled([gateway, gateway, gateway, gateway]);
    let from = start;
    for (const [index, wait] of [2, 5, 15].entries()) {
      const due = await dueAt(h);
      expect(due - from).toBe(wait * minute);
      await h.reconcileAt(due);
      await h.until(() => h.sent.length === index + 2);
      await h.result(`om_echo_${index + 1}`);
      from = Date.now();
    }
    expect(await h.record()).toMatchObject({ status: 'stopped', ordinal: 4 });
    expect(shown(await h.card('om_echo_3'))).toContain('不再自动继续');
    await h.reconcileAt(from + 2 * hour);
    expect(h.sent).toHaveLength(4);
  });

  it.each([
    ['账单问题', 'billing: please add credits', '账单'],
    ['额度耗尽且没有时间', 'API Error: 429 insufficient_quota', '没有可信的恢复时间'],
    ['恢复时间太远', "You've hit your usage limit · resets Apr 20, 3pm (UTC)", '8 天以后']
  ])('%s：即使设置了总是自动继续也不排期，直接说明要人处理', async (_name, reply, note) => {
    const h = await setup([reply], { quotaAutoResume: true });
    await h.coordinator.handle(message('om_task'), h.config);
    const card = await h.result('om_task');
    expect(shown(card)).toContain(note);
    expect(buttons(card).filter(id => id.startsWith('quota_resume'))).toEqual([]);
    expect(await readQuotaResume(h.repos.config, h.sent[0]!.sessionId)).toBeUndefined();
  });

  it('恢复后接着做又立刻撞上同样的限额：停下，不再排期', async () => {
    const h = await scheduled([subscription, "You've hit your session limit · resets 8pm (UTC)"], { quotaAutoResume: false });
    await h.reconcileAt(await dueAt(h));
    await h.result('om_echo_1');
    expect(await h.record()).toMatchObject({ status: 'stopped', note: expect.stringContaining('立刻遇到同样的限额') });
    expect(buttons(await h.card('om_echo_1')).filter(id => id.startsWith('quota_resume'))).toEqual([]);
  });

  it('结果未知的一轮不给按钮也不排期', async () => {
    const h = await setup([lost], { quotaAutoResume: true });
    await h.coordinator.handle(message('om_task'), h.config);
    await h.until(async () => (await h.runtime.getTasks(h.sent[0]?.sessionId ?? '').catch(() => [])).some(task => task.status === 'reconcile_required'));
    await h.reconcileAt(start + 5 * hour);
    expect(await readQuotaResume(h.repos.config, h.sent[0]!.sessionId)).toBeUndefined();
    expect(h.sent).toHaveLength(1);
  });
});

describe('取消', () => {
  it('点「取消自动继续」', async () => {
    const h = await scheduled();
    expect(await h.click('quota_resume_cancel', 'om_task')).toMatchObject({ type: 'success' });
    await h.reconcileAt(await dueAt(h));
    await cancelled(h, '有人点了取消');
    expect(h.sent).toHaveLength(1);
  });

  it.each(['/cancel', '/stop'])('%s 取消，/status 和 /tasks 在此之前能看到排期', async command => {
    const h = await scheduled();
    const shows = async (command: string) => {
      const replies = h.issued.length;
      await h.coordinator.handle(message(`om_${command.slice(1)}`, command), h.config);
      await h.until(() => h.issued.slice(replies).some(input => JSON.stringify(input).includes('已安排自动继续：预计')));
    };
    await shows('/status');
    expect(JSON.stringify(h.issued.at(-1))).toMatch(/账号额度.*5 小时已用 100%.*7 天未知/);
    await shows('/tasks');
    await h.coordinator.handle(message('om_cancel', command), h.config);
    expect(h.issued.find(input => input.taskName === '/cancel 已受理')?.markdown).toContain('已取消自动继续');
    await h.reconcileAt(await dueAt(h));
    await cancelled(h, '收到了 /cancel');
    expect(h.sent).toHaveLength(1);
  });

  it('原话题来了新消息就取消，新消息照常执行', async () => {
    const h = await scheduled();
    const due = await dueAt(h);
    await h.coordinator.handle(message('om_new', '先看看日志'), h.config);
    await h.until(() => h.sent.length === 2);
    await h.result('om_new');
    await h.reconcileAt(due);
    await cancelled(h, '收到了新的消息');
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.prompt).toContain('先看看日志');
  });

  it('不经过飞书的新输入（例如 Web）同样取消', async () => {
    const h = await scheduled();
    await h.runtime.send(h.sent[0]!.sessionId, 'web input', 'web input', undefined, 'installation_owner');
    await h.reconcileAt(await dueAt(h));
    await cancelled(h, '有了新的任务');
    expect(h.sent).toHaveLength(2);
  });

  it('会话被停止时取消', async () => {
    const h = await scheduled();
    await h.runtime.stop(h.sent[0]!.sessionId, { kind: 'installation_owner', id: 'installation_owner' });
    await h.reconcileAt(await dueAt(h));
    await cancelled(h, '会话已停止或归档');
    expect(h.sent).toHaveLength(1);
  });

  it('话题用 /new 换了会话时取消', async () => {
    const h = await scheduled();
    await h.coordinator.handle(message('om_fresh', '/new'), h.config);
    await h.reconcileAt(await dueAt(h));
    expect((await h.record()).status).toBe('cancelled');
    expect(h.sent).toHaveLength(1);
  });

  it('发起人的权限被撤销后不续', async () => {
    const h = await scheduled();
    await h.setConfig({ allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    await h.reconcileAt(await dueAt(h));
    await cancelled(h, '权限');
    expect(h.sent).toHaveLength(1);
    expect(h.service.replyText).not.toHaveBeenCalled();
  });

  it('还有后台任务时不续，留给人决定', async () => {
    const h = await scheduled([gateway, undefined]);
    h.driver.background = true;
    await h.reconcileAt(await dueAt(h));
    await cancelled(h, '后台任务');
    expect(h.sent).toHaveLength(1);
  });

  it('到点后会话一直不空闲：先等，超过一小时停下', async () => {
    const h = await scheduled([gateway, undefined]);
    const due = await dueAt(h);
    h.driver.idle = false;
    await h.reconcileAt(due);
    expect(await h.record()).toMatchObject({ status: 'waiting', blockedSince: due });
    await h.reconcileAt(due + hour + minute);
    expect(await h.record()).toMatchObject({ status: 'stopped' });
    expect(h.sent).toHaveLength(1);
  });
});

describe('与 Claude 自己续跑互斥', () => {
  it('排期后先结束 Claude 进程，到点只由 Dutydeck 续一次', async () => {
    const h = await scheduled();
    expect(await h.record()).toMatchObject({ selfContinues: true });
    await h.reconcileAt(start + minute);
    expect(h.driver.stops).toBe(1);
    expect(await h.record()).toMatchObject({ released: true, status: 'waiting' });
    await h.reconcileAt(await dueAt(h));
    await h.until(() => h.sent.length === 2);
    expect(h.sent[1]!.sessionId).toBe(h.sent[0]!.sessionId);
  });

  it('Claude 已经自己有了新输出：不再续', async () => {
    const h = await scheduled();
    vi.setSystemTime(start + minute);
    h.driver.emit!({ type: 'text', data: { text: '额度已恢复，继续处理', origin: BACKGROUND_FOLLOWUP } } as NormalizedDriverEvent);
    await h.until(async () => (await h.runtime.getEvents(h.sent[0]!.sessionId)).some(event => JSON.stringify(event.data).includes('额度已恢复')));
    await h.reconcileAt(await dueAt(h));
    await cancelled(h, '已经自己接着做了');
    expect(h.sent).toHaveLength(1);
  });

  it('网关限流 Claude 不会自己续，等待期间不动它的进程', async () => {
    const h = await scheduled([gateway, undefined]);
    await h.reconcileAt(start + 30_000);
    expect(h.driver.stops).toBe(0);
  });
});

describe('与兜底 Agent 互斥', () => {
  it('切到兜底 Agent 后没有排期，也没有按钮', async () => {
    const h = await setup([gateway, undefined], { fallbackAgentId: 'spare', quotaAutoResume: true });
    await h.coordinator.handle(message('om_task'), h.config);
    await h.until(() => h.sent.length === 2);
    expect((await h.result('om_task')).state).toBe('completed');
    for (const { sessionId } of h.sent) expect(await readQuotaResume(h.repos.config, sessionId)).toBeUndefined();
    await h.reconcileAt(start + 5 * hour);
    expect(h.sent).toHaveLength(2);
  });

  it('兜底没接手的一轮可以排期；续跑的那一轮改由兜底接手后，不再继续排期', async () => {
    const h = await scheduled([partial, gateway, undefined], { fallbackAgentId: 'spare' });
    const primary = h.sent[0]!.sessionId;
    await h.reconcileAt(await dueAt(h));
    await h.until(() => h.sent.length === 3);
    expect(h.sent[1]!.sessionId).toBe(primary);
    expect(h.sent[2]!.sessionId).not.toBe(primary);
    expect((await h.result('om_echo_1')).state).toBe('completed');
    expect((await h.runtime.getSession(primary))!.state).toBe('stopped');
    expect(await h.record(primary)).toMatchObject({ status: 'started' });
    await h.reconcileAt(start + 5 * hour);
    expect(h.sent).toHaveLength(3);
  });
});

describe('重启与错开启动', () => {
  it('排期在重启后保留；停机期间到点的，恢复后只补一次', async () => {
    const h = await scheduled();
    const due = await dueAt(h);
    await h.restart(due + 2 * hour);
    await h.reconcileAt(due + 2 * hour);
    await h.until(() => h.sent.length === 2);
    await h.result('om_echo_1');
    await h.restart(due + 3 * hour);
    await h.reconcileAt(due + 3 * hour);
    expect(h.sent).toHaveLength(2);
  });

  it('错过预定时间一天以上的不补', async () => {
    const h = await scheduled();
    const due = await dueAt(h);
    await h.restart(due + 25 * hour);
    await h.reconcileAt(due + 25 * hour);
    expect(await h.record()).toMatchObject({ status: 'stopped', note: expect.stringContaining('一天以上') });
    expect(h.sent).toHaveLength(1);
  });

  it.each([
    ['代发消息的幂等期内：用同一个幂等键接着提交', 10 * minute, 'started', 2],
    ['超过幂等期：分不清发没发过，停下', 55 * minute, 'stopped', 1]
  ])('提交到一半时服务退出，%s', async (_name, later, status, sends) => {
    const h = await scheduled();
    const due = await dueAt(h);
    const current = (await readQuotaResume(h.repos.config, h.sent[0]!.sessionId))!;
    await writeQuotaResume(h.repos.config, current.raw, { ...current.record, status: 'submitting', boot: 'previous-process', submittingAt: due });
    await h.restart(due + later);
    for (let i = 0; i < 2; i++) await h.reconcileAt(due + later + i * 1_000);
    expect(await h.record()).toMatchObject({ status });
    if (sends === 2) {
      await h.until(() => h.sent.length === 2);
      expect(h.service.replyText.mock.calls[0]![0].idempotencyKey).toBe(`quota_${current.record.id}`);
    }
    expect(h.sent).toHaveLength(sends);
  });

  it('同一个 Agent 的多个任务同时恢复时，隔一分钟启动一个', async () => {
    const h = await setup([subscription, subscription, undefined, undefined], { quotaAutoResume: true });
    await h.coordinator.handle(message('om_task'), h.config);
    await h.result('om_task');
    await h.coordinator.handle(message('om_other', '修一下文档', { rootId: 'om_root_2', threadId: 'omt_other' }), h.config);
    await h.result('om_other');
    expect(h.sent[0]!.sessionId).not.toBe(h.sent[1]!.sessionId);
    const due = Math.max(await dueAt(h), (await h.record(h.sent[1]!.sessionId)).dueAt!);
    await h.reconcileAt(due);
    await h.until(() => h.sent.length === 3);
    await h.reconcileAt(due + 30_000);
    expect(h.sent).toHaveLength(3);
    await h.reconcileAt(due + minute);
    await h.until(() => h.sent.length === 4);
    expect(new Set(h.sent.slice(2).map(item => item.sessionId)).size).toBe(2);
  });
});

it('提交中的续跑不能再取消，登记不会被改坏', async () => {
  const h = await scheduled();
  const current = (await readQuotaResume(h.repos.config, h.sent[0]!.sessionId))!;
  await writeQuotaResume(h.repos.config, current.raw, { ...current.record, status: 'submitting' });
  expect(await cancelQuotaResume(h.repos.config, h.sent[0]!.sessionId, 'x')).toBe(false);
  expect(await h.record()).toMatchObject({ status: 'submitting' });
});

describe('登记只归自己那一轮', () => {
  /** 甲的任务已排期；乙随后的任务也撞上额度并排了自己的期。 */
  async function twoRounds() {
    const h = await setup([subscription, subscription, undefined], { quotaAutoResume: true });
    await h.coordinator.handle(message('om_task'), h.config);
    await h.result('om_task');
    const first = await h.record();
    const second = async () => {
      vi.setSystemTime(start + minute);
      await h.coordinator.handle(message('om_bob', '看看日志', { senderOpenId: 'ou_bob' }), h.config);
      await h.result('om_bob');
      const record = await h.record();
      expect(record).toMatchObject({ status: 'waiting' });
      expect(record.id).not.toBe(first.id);
      return record;
    };
    return { h, first, second };
  }

  it('核对取消权限期间换成了别人的排期：不取消别人的', async () => {
    const { h, second } = await twoRounds();
    const core = h.coordinator.parts.core;
    const allowed = core.isInterruptOperatorAllowed.bind(core);
    let other: Awaited<ReturnType<typeof second>> | undefined;
    vi.spyOn(core, 'isInterruptOperatorAllowed').mockImplementationOnce(async (...args) => {
      const result = await allowed(...args);
      other = await second();
      return result;
    });
    await h.click('quota_resume_cancel', 'om_task');
    expect(other).toBeDefined();
    expect(await h.record()).toMatchObject({ id: other!.id, status: 'waiting' });
  });

  it('按编号取消：编号对不上时不动现有排期', async () => {
    const h = await scheduled();
    const session = h.sent[0]!.sessionId;
    const { id } = await h.record();
    expect(await cancelQuotaResume(h.repos.config, session, 'x', 'other')).toBe(false);
    expect(await h.record()).toMatchObject({ status: 'waiting' });
    expect(await cancelQuotaResume(h.repos.config, session, 'x', id)).toBe(true);
  });

  it('旧任务的结果卡晚于新任务才补发：不覆盖新任务的排期，并写明没有安排', async () => {
    const { h, second } = await twoRounds();
    const task = (h.coordinator.parts.core as any).state.tasks.get('om_task')!;
    const other = await second();
    const elements = await h.coordinator.parts.reconcile.quotaResume.resultElements(task, h.config, task.events);
    expect(JSON.stringify(elements)).toContain('没有安排自动继续');
    expect(await h.record()).toEqual(other);
  });

  it.each([
    ['第一次撞额度、重跑后是别的错误', lost + subscription, crashed, false],
    ['第一次是别的错误、重跑后撞额度', lost + crashed, subscription, true]
  ])('同一个任务在后台重跑过，%s：只按最近这次执行判断', async (_name, first, latest, offered) => {
    const h = await setup([first, latest]);
    await h.coordinator.handle(message('om_task'), h.config);
    const session = await vi.waitFor(() => h.sent[0]!.sessionId);
    const task = async () => (await h.runtime.getTasks(session))[0]!;
    await h.until(async () => (await task()).status === 'reconcile_required');
    h.coordinator.stop();
    const owner = { kind: 'installation_owner', id: 'installation_owner' } as const;
    const { runId, tasks, resourceChecks } = await h.runtime.inspectExecutionRecovery(session, owner);
    const { attemptId, revision } = tasks[0]!.attempt!;
    await h.runtime.confirmExecutionRecovery(session, { runId, taskId: (await task()).id, attemptId, expectedRevision: revision, resourceChecks, evidenceRefs: ['operator:reviewed'],
      decisionId: 'retry', action: 'retry', allowDuplicateEffects: true }, owner);
    await h.until(async () => (await task()).status === 'failed');
    await h.restart();
    await h.reconcileAt(start + minute);
    const card = await h.result('om_task');
    expect(card.state).toBe('failed');
    expect(buttons(card).includes('quota_resume_schedule')).toBe(offered);
    if (offered) {
      expect(await h.record()).toMatchObject({ status: 'offered', attemptId: (await task()).currentAttemptId });
      expect(await h.click('quota_resume', 'om_task')).toMatchObject({ type: 'success' });
    } else expect(await readQuotaResume(h.repos.config, session)).toBeUndefined();
  });
});

describe('等待额度恢复期间群变成不许响应的外部群', () => {
  it.each([['外部群', async () => externalGroup, true], ...deliverableStatuses.map(([name, answer]) => [name, answer, false] as const)] as const)('自动继续取消，群此时是%s', async (_name, answer, denied) => {
    const { status, groupManager } = externalGroups();
    const h = await scheduled([subscription, undefined], {}, groupManager);
    await h.until(async () => shown(await h.card('om_task')).includes('已安排自动继续'));
    const updates = h.service.update.mock.calls.length;
    status.mockImplementation(answer);
    await cancelQuotaResume(h.repos.config, h.sent[0]!.sessionId, '会话已停止');
    await h.reconcileAt(start + minute);
    await h.reconcileAt(start + 2 * minute);
    const told = h.service.callOpenApi.mock.calls.map(([, init]) => init.body);
    if (denied) {
      expect(h.service.update.mock.calls.length).toBe(updates);
      expect(told).toEqual([expect.objectContaining({ receive_id: 'ou_alice', content: expect.stringContaining('自动继续已取消') })]);
    } else {
      await cancelled(h, '会话已停止');
      expect(told).toEqual([]);
    }
    expect(h.sent).toHaveLength(1);
  });
});
