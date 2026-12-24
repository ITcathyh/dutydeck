import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig, DriverFactory, NormalizedDriverEvent } from '@dutydeck/shared';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { LarkMessageCoordinator, type PersistedLarkCardTask } from './coordinator.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { buildLarkCard } from '../cards/layout.js';
import { createLarkCardService, LarkServiceError } from '../api/client.js';
import { LarkContextBootstrap } from '../context/context-bootstrap.js';
import { LarkTaskInbox } from '../inbox/task-inbox.js';
import { resolveUnknownTask } from '../../tasks/resolution.js';
import { deliverableStatuses, externalGroup, externalGroups, internalGroup } from './colleague-input.test-helpers.js';

/**
 * 结果未知的一轮：提醒卡（真实 Runtime + SQLite，按守护进程重启的顺序关停再打开）。
 * 第一轮执行过 git push 后被服务重启切断：不自动重投，停在结果未知，对账发一张带「重新执行」「标为已完成」「标为失败」的提醒卡。
 */

const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 600; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('condition not reached');
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const silentLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

function cardService(prefix: string, reject?: (input: any) => Error | undefined) {
  let issued = 0;
  const byKey = new Map<string, string>();
  const deliver = async (input: any) => {
    const rejected = reject?.(input);
    if (rejected) throw rejected;
    const existing = input.idempotencyKey ? byKey.get(input.idempotencyKey) : undefined;
    if (existing) return { messageId: existing };
    const messageId = `${prefix}_card_${++issued}`;
    if (input.idempotencyKey) byKey.set(input.idempotencyKey, messageId);
    return { messageId };
  };
  return {
    addReaction: vi.fn(async () => ({ messageId: 'om_any', reactionId: 'reaction', emojiType: 'OK' })),
    deleteReaction: vi.fn(async () => {}),
    reply: vi.fn(deliver), send: vi.fn(deliver),
    update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
    getUserEmails: vi.fn(async () => ['alice@example.com']),
    listChatMembers: vi.fn(async () => ({ items: [], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })),
    callOpenApi: vi.fn(async (_path: string, _init: { method: string; body: Record<string, string> }) => ({ data: { message_id: 'om_dm' } })),
    urgentApp: vi.fn(async () => ({ invalidUserIdList: [] as string[] }))
  };
}

const message = (messageId: string, text: string): LarkMessageEvent => ({
  messageId, chatId: 'oc_group', chatType: 'group', rootId: 'om_root', threadId: 'omt_topic', messageType: 'text',
  content: JSON.stringify({ text: `@_user_1 ${text}` }), senderOpenId: 'ou_alice', senderType: 'user',
  mentions: [{ key: '@_user_1', name: 'Dutydeck', openId: 'ou_bot' }]
});
const buttonsOf = (card: any) => {
  const found: any[] = [];
  const visit = (node: any) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'button') found.push(node);
    Object.values(node).forEach(visit);
  };
  visit(buildLarkCard(card));
  return found;
};
const valueOf = (card: any, elementId: string) => buttonsOf(card).find(button => button.element_id === elementId)?.behaviors?.find((item: any) => item.type === 'callback')?.value;
const isNotice = (input: any) => input?.elements?.some((element: any) => element.element_id === 'unknown_task_notice');
const isRecoveryNotice = (input: any) => input?.elements?.some((element: any) => element.element_id === 'task_recovery_notice');

async function unknownTopic(patch: Partial<StoredLarkConfig> = {}, options: { earlierCompleted?: LarkMessageEvent; groupManager?: any; reject?: (input: any) => Error | undefined; beforeNotice?: () => void; untilNotice?: (daemon: { service: ReturnType<typeof cardService> }) => boolean } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-unknown-'));
  const path = join(cwd, 'state.db');
  const agent: AgentConfig = { id: 'unknown-fixture', name: 'Fixture', command: 'unused', args: [], protocol: 'acp', cwd, env: {},
    permissionMode: 'full-trust', timeout: 60, capabilities: { pause: false, resume: true }, builtin: false };
  const config: StoredLarkConfig = { appId: 'app', appSecret: 'fixture', workspace: cwd, defaultAgentId: agent.id, webBaseUrl: 'https://deck.example',
    fullTrustConfirmed: true, listening: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false,
    groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 60_000, hideTraceOnComplete: false,
    allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'danger', riskControlMode: 'off', ...patch };
  const prompts: Array<{ sessionId: string; prompt: string }> = [];
  const agentState = { hang: true };
  const pending = new Set<() => void>();
  let script: NormalizedDriverEvent[] = [{ type: 'tool_call', data: { id: 'call_push', name: 'Bash', status: 'running', input: { command: 'git push origin master', description: 'Push' } } }];
  const factory: DriverFactory = (_agent, _protocol, emit, _exit, sessionId) => ({
    start: async () => {}, resume: async () => {}, interrupt: async () => {}, isStopped: async () => true,
    stop: async () => { for (const release of pending) release(); pending.clear(); },
    send: async (input: any) => {
      prompts.push({ sessionId, prompt: typeof input === 'string' ? input : input.prompt });
      if (agentState.hang) {
        for (const event of script) emit(event);
        script = [];
        await new Promise<void>(resolve => pending.add(resolve));
        return;
      }
      emit({ type: 'text', data: { text: '重新做完了' } });
      emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    }
  }) as any;
  const probe = () => ({ protocol: 'acp' as const, available: true, pause: false, resume: true });
  type Daemon = { repos: ReturnType<typeof createRepositories>; runtime: DutydeckRuntime; coordinator: LarkMessageCoordinator; service: ReturnType<typeof cardService> };
  let daemon: Daemon | undefined;
  let boots = 0;
  const boot = async (): Promise<Daemon> => {
    const repos = createRepositories(path, { newDatabaseAuthority: 'ledger_v1' });
    if (!boots) await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), driverIdleTimeoutMs: 0, probe, driverFactory: factory });
    await runtime.initialize([agent]);
    const service = cardService(`p${++boots}`, options.reject);
    const coordinator = new LarkMessageCoordinator(runtime, service as any, silentLog(), Math.random, 'ou_bot',
      undefined, repos.channelMappings, undefined, undefined, options.groupManager, { store: repos.config });
    await coordinator.initializeWorkflows(config);
    return { repos, runtime, coordinator, service };
  };
  const shutdown = async () => {
    if (!daemon) return;
    daemon.coordinator.stop();
    await daemon.runtime.shutdown();
    daemon.repos.close();
    daemon = undefined;
  };
  cleanups.push(async () => { await shutdown(); await rm(cwd, { recursive: true, force: true }); });
  const current = () => daemon!;
  const mapping = async () => {
    const row = await current().repos.channelMappings.get('lark-card:app', 'om_first');
    return { sessionId: row!.sessionId, saved: JSON.parse(row!.extra!) as PersistedLarkCardTask };
  };
  const restart = async () => {
    await shutdown();
    daemon = await boot();
    await daemon.coordinator.reconcile(config);
    return daemon;
  };
  const notices = () => current().service.reply.mock.calls.map(([input]) => input as any).filter(isNotice);
  const status = async () => { const { sessionId, saved } = await mapping(); return (await current().runtime.getTasks(sessionId)).find(task => task.id === saved.runtime_task_id)?.status; };
  const lastUpdate = (messageId: string) => current().service.update.mock.calls.map(([input]) => input as any).filter(input => input.messageId === messageId).at(-1);

  daemon = await boot();
  if (options.earlierCompleted) {
    const earlier = options.earlierCompleted;
    agentState.hang = false;
    await daemon.coordinator.receive(earlier, config);
    const inbox = new LarkTaskInbox(daemon.repos.config);
    await until(async () => {
      const record = await inbox.lookup(config.appId, earlier.messageId);
      return record?.state === 'accepted' && (await daemon!.repos.tasks.get!(record.taskId!))?.status === 'completed';
    });
    agentState.hang = true;
  }
  const priorSends = prompts.length;
  await daemon.coordinator.handle(message('om_first', '整理本周报警并回复群里'), config);
  await until(() => prompts.length === priorSends + 1);
  await until(async () => {
    const row = await current().repos.channelMappings.get('lark-card:app', 'om_first');
    return Boolean(row?.extra && JSON.parse(row.extra).runtime_task_id);
  });
  agentState.hang = false;
  options.beforeNotice?.();
  await restart();
  if (options.untilNotice) {
    await until(() => options.untilNotice!(current()));
    return { config, prompts, current, mapping, restart, notices, status, lastUpdate } as any;
  }
  await until(() => notices().length === 1);
  const notice = notices()[0];
  const noticeId = (await current().service.reply.mock.results.find((_result, index) => isNotice(current().service.reply.mock.calls[index]![0]))!.value).messageId as string;
  return { config, prompts, current, mapping, restart, notices, notice, noticeId, status, lastUpdate, context: { messageId: noticeId, chatId: 'oc_group' } };
}

describe('结果未知提醒卡（真实 Runtime + SQLite）', () => {
  it('keeps authorized history reads separate from inbox and execution across a failed page, restart, and duplicate pushes', async () => {
    const earlier = { ...message('om_processed', ''), mentions: [], content: '{"text":"已执行的免 @ 请求"}' };
    const h = await unknownTopic({ mentionPolicy: 'never' }, { earlierCompleted: earlier });
    const scope = { appId: h.config.appId, chatId: earlier.chatId };
    const historical = (id: string, content: string) => ({ message_id: id, chat_id: scope.chatId, thread_id: earlier.threadId,
      root_id: earlier.rootId, msg_type: 'text', create_time: String(Date.now() - 1000), body: { content },
      sender: { id: 'ou_alice', sender_type: 'user' }, mentions: [], deleted: false });
    const firstPage = [historical(earlier.messageId, earlier.content), historical('om_old_command', '{"text":"/stop"}')];
    const unknown = (await new LarkTaskInbox(h.current().repos.config).lookup(scope.appId, 'om_first'))!.event;
    const oldApproval = JSON.stringify({ elements: [
      { tag: 'markdown', content: '旧审批' },
      { tag: 'button', text: { tag: 'plain_text', content: '允许本次' }, behaviors: [{ type: 'callback',
        value: { dutydeck_workflow: 'approve', request_id: 'wf_fixture', generation: 'old_boot' } }] }
    ] });
    const secondPage = [historical(unknown.messageId, unknown.content), historical('om_unseen', '{"text":"免 @ 追问"}'),
      { ...historical('om_bot', '{"text":"机器人回报"}'), sender: { id: 'ou_peer', sender_type: 'app' } },
      { ...historical('om_old_approval', oldApproval), msg_type: 'interactive',
        sender: { id: 'ou_bot', sender_type: 'app' } },
      { ...historical('om_recalled', '{"text":"已撤回正文"}'), deleted: true }];
    const tokens: Array<string | null> = [];
    const client = createLarkCardService({ LARK_APP_ID: scope.appId, LARK_APP_SECRET: 'fake', LARK_API_RETRY_MAX_ATTEMPTS: '1' }, async (url, init) => {
      const target = new URL(String(url));
      if (target.pathname.includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 'fake', expire: 7200 });
      expect(init?.method).toBe('GET');
      expect(target.pathname).toBe('/open-apis/im/v1/messages');
      expect(target.searchParams.get('container_id')).toBe(scope.chatId);
      const token = target.searchParams.get('page_token');
      tokens.push(token);
      if (!token) return Response.json({ code: 0, data: { items: firstPage, has_more: true, page_token: 'page_2' } });
      if (tokens.length === 2) return Response.json({ code: 1, msg: 'synthetic history page unavailable' }, { status: 400 });
      return Response.json({ code: 0, data: { items: secondPage, has_more: false } });
    });
    const bootstrap = () => new LarkContextBootstrap({ repository: h.current().repos.collaboration,
      authorize: async candidate => candidate.appId === scope.appId && candidate.chatId === scope.chatId,
      readConfig: async () => h.config, serviceFor: () => client });
    const readInbox = () => h.current().repos.config.list!(`lark.inbox.${scope.appId}.`);
    await h.current().repos.collaboration.updateSettings(scope, { expectedRevision: 0, participation: 'observe' }, 'ou_alice');
    const inboxBefore = await readInbox();
    const first = bootstrap();
    try { await first.ensure(scope); } finally { await first.close(); }
    expect(await h.current().repos.collaboration.getBootstrap(scope)).toMatchObject({ status: 'failed', cursor: expect.stringContaining('page_2') });
    expect((await h.current().repos.collaboration.listObservations(scope)).map(item => item.messageId).sort())
      .toEqual(['om_old_command', 'om_processed']);
    expect(await readInbox()).toEqual(inboxBefore);

    const { repos, coordinator, service } = await h.restart();
    const writesBefore = [service.send, service.reply, service.update].map(write => write.mock.calls.length);
    const dispatch = vi.spyOn(h.current().runtime, 'dispatchRequest');
    const next = bootstrap();
    try { await next.ensure(scope); } finally { await next.close(); }
    expect(tokens).toEqual([null, 'page_2', 'page_2']);
    expect(await repos.collaboration.getBootstrap(scope)).toMatchObject({ status: 'complete' });
    const observations = await repos.collaboration.listObservations(scope);
    expect(observations).toHaveLength(7);
    expect(observations.every(item => item.origin === 'history' && item.threadId === earlier.threadId)).toBe(true);
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageId: 'om_unseen', senderKind: 'human', text: '免 @ 追问' }),
      expect.objectContaining({ messageId: 'om_old_command', text: '/stop' }),
      expect.objectContaining({ messageId: 'om_bot', senderKind: 'bot' }),
      expect.objectContaining({ messageId: 'om_old_approval', senderKind: 'bot' }),
      expect.objectContaining({ messageId: 'om_recalled', text: '', missing: ['message_deleted'] })
    ]));

    const inbox = new LarkTaskInbox(repos.config);
    const [processed, uncertain] = await Promise.all([earlier, unknown].map(event => inbox.lookup(scope.appId, event.messageId)));
    expect(processed?.state).toBe('accepted');
    expect(uncertain?.state).toBe('accepted');
    expect((await repos.tasks.get!(processed!.taskId!))?.status).toBe('completed');
    expect((await repos.tasks.get!(uncertain!.taskId!))?.status).toBe('reconcile_required');
    expect(await readInbox()).toEqual(inboxBefore);

    // Model provider redelivery separately from the history scan. No history item is sent to intake.
    await Promise.all([earlier, unknown, earlier, unknown].map(event => coordinator.receive({ ...event, content: '{"text":"替换正文"}' }, h.config)));
    for (const record of [processed!, uncertain!]) {
      expect(await inbox.lookup(scope.appId, record.event.messageId)).toEqual({ ...record, duplicateCount: 2 });
      expect(repos.execution.getTaskExecution(record.taskId!)?.attempts).toHaveLength(1);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect([service.send, service.reply, service.update].map(write => write.mock.calls.length)).toEqual(writesBefore);
    expect(h.prompts).toHaveLength(2);
  });

  it('进入结果未知时在原话题发一张带三个按钮和详情链接的提醒卡；重复对账、再次重启都不重发', async () => {
    const h = await unknownTopic();
    const { sessionId, saved } = await h.mapping();
    const attempt = h.current().repos.execution.getTaskExecution(saved.runtime_task_id!)!.currentAttempt!;
    expect(h.notice).toMatchObject({ messageId: saved.reply_message_id ?? expect.any(String), state: 'reconcile_required', statusLabel: '结果未知', sessionId, taskId: 'om_first' });
    const markdown = h.notice.elements[0].content as string;
    // 第一行结论、第二行推荐动作（执行过 git push：先核对，不推荐重发）；首屏不依赖「查看详情」。
    expect(markdown).toMatch(/^\*\*服务重启打断了这一轮，不知道做完没有\*\*\n\n建议先核对，不要直接重发：这一轮执行过 git push，可能已经对外生效。\n\n/);
    for (const phrase of ['是否已提交给 Agent：', '最后输出：', '确认要按原请求再做一遍才点「重新执行」（要再点一次确认）', '本轮发起人和管理员可以操作']) expect(markdown).toContain(phrase);
    expect(markdown).not.toContain('查看详情');
    expect(markdown).not.toContain('origin master');
    expect(buttonsOf(h.notice).map(button => button.text?.content)).toEqual(expect.arrayContaining(['重新执行', '标为已完成', '标为失败']));
    expect(valueOf(h.notice, 'resolve_failed')).toEqual({ action: 'resolve_failed', task_id: 'om_first', turn: '1', target: attempt.attemptId });
    // 「查看详情」沿用页脚的会话详情链接。
    expect(JSON.stringify(buildLarkCard(h.notice))).toContain(`https://deck.example/sessions/${encodeURIComponent(sessionId)}`);

    await h.current().coordinator.reconcile(h.config);
    await h.current().coordinator.reconcile(h.config);
    expect(h.notices()).toHaveLength(1);
    await h.restart();
    await h.current().coordinator.reconcile(h.config);
    expect(h.notices()).toHaveLength(0);
    expect(h.current().service.send.mock.calls.filter(([input]) => isNotice(input))).toHaveLength(0);
    expect(h.prompts).toHaveLength(1);
  });

  it.each([{ silentProgress: true }, {}])('同一件事只有一张「结果未知」卡；排在后面的消息写明在等哪一条并链接到它（%o）', async patch => {
    const h = await unknownTopic(patch);
    const sent = () => [...h.current().service.reply.mock.calls, ...h.current().service.send.mock.calls].map(([input]) => input as any);
    await h.current().coordinator.reconcile(h.config);
    expect(sent().filter(isRecoveryNotice)).toHaveLength(0);
    await h.current().coordinator.handle(message('om_next', '下一条问题'), h.config);
    const inbox = new LarkTaskInbox(h.current().repos.config);
    await until(async () => (await inbox.lookup(h.config.appId, 'om_next'))?.state === 'accepted');
    await h.current().coordinator.reconcile(h.config);
    const queued = () => JSON.stringify([...sent().filter(isRecoveryNotice), ...h.current().service.update.mock.calls.map(([input]) => input).filter((input: any) => input.taskId === 'om_next')]);
    await until(() => queued().includes('整理本周报警并回复群里'));
    expect(queued()).toContain(`messageId=${h.noticeId}`);
    expect(queued()).toContain('排队受阻');
    expect(queued()).not.toContain('dutydeck recovery');
    expect(sent().filter(isRecoveryNotice)).toHaveLength(patch.silentProgress ? 1 : 0);
    expect(h.notices()).toHaveLength(1);
  });

  it('没有过程卡时「结果未知」卡被飞书明确拒收，改发一条文字提醒，不让人漏掉', async () => {
    const h = await unknownTopic({ silentProgress: true }, {
      reject: input => isNotice(input) ? new LarkServiceError('LARK_OPENAPI_ERROR', 'invalid card', 502, { upstreamCode: 230099, upstreamHttpStatus: 400 }) : undefined,
      untilNotice: ({ service }) => service.reply.mock.calls.some(([input]) => isRecoveryNotice(input))
    });
    await h.current().coordinator.reconcile(h.config);
    const recovery = h.current().service.reply.mock.calls.map(([input]: any) => input).filter(isRecoveryNotice);
    expect(recovery).toHaveLength(1);
    expect(JSON.stringify(recovery[0])).toContain('不确定');
    expect(JSON.stringify(recovery[0])).not.toContain('dutydeck recovery');
  });

  it('按钮卡被拒收并改发文字提醒后，后续对账和重启都不再补发按钮卡，也不反复改写提醒', async () => {
    let rejectCard = true;
    const h = await unknownTopic({ silentProgress: true }, {
      reject: input => rejectCard && isNotice(input) ? new LarkServiceError('LARK_OPENAPI_ERROR', 'invalid card', 502, { upstreamCode: 230099, upstreamHttpStatus: 400 }) : undefined,
      untilNotice: ({ service }) => service.reply.mock.calls.some(([input]) => isRecoveryNotice(input))
    });
    rejectCard = false;
    const attempts = h.notices().length;
    await h.current().coordinator.reconcile(h.config);
    await h.current().coordinator.reconcile(h.config);
    const { service } = h.current();
    expect(h.notices()).toHaveLength(attempts);
    expect(service.reply.mock.calls.filter(([input]: any) => isRecoveryNotice(input))).toHaveLength(1);
    expect(service.update).not.toHaveBeenCalled();
    await h.restart();
    await h.current().coordinator.reconcile(h.config);
    expect(h.notices()).toHaveLength(0);
    expect(h.current().service.reply.mock.calls.filter(([input]: any) => isRecoveryNotice(input))).toHaveLength(0);
    expect(await h.status()).toBe('reconcile_required');
  });

  it('按钮卡被拒收、文字提醒也没发成功：继续重试文字提醒，直到发出一条', async () => {
    let textFailures = 2, cardRejections = 1;
    const h = await unknownTopic({ silentProgress: true }, {
      reject: input => isNotice(input) && cardRejections-- > 0 ? new LarkServiceError('LARK_OPENAPI_ERROR', 'invalid card', 502, { upstreamCode: 230099, upstreamHttpStatus: 400 })
        : isRecoveryNotice(input) && textFailures-- > 0 ? new LarkServiceError('LARK_NETWORK_ERROR', 'timeout', 504) : undefined,
      untilNotice: ({ service }) => service.reply.mock.calls.some(([input]) => isRecoveryNotice(input))
    });
    const { coordinator, service } = h.current();
    const delivered = (match: (input: any) => boolean) => Promise.all(service.reply.mock.calls.map(async ([input], index) =>
      match(input) && await Promise.resolve(service.reply.mock.results[index]!.value).then(() => true, () => false))).then(items => items.filter(Boolean).length);
    for (let i = 0; i < 6 && !await delivered(isRecoveryNotice); i++) await coordinator.reconcile(h.config);
    await coordinator.reconcile(h.config);
    expect(textFailures).toBeLessThan(1);
    expect(await delivered(isRecoveryNotice)).toBe(1);
    expect(await delivered(isNotice)).toBe(0);
  });

  it('不显示过程卡时，排队提醒一直带着处理链接；状态没变，服务重启和反复对账都不改写', async () => {
    const h = await unknownTopic({ silentProgress: true });
    const { coordinator, service } = h.current();
    await coordinator.handle({ ...message('om_followup', '后续问题'), senderOpenId: 'ou_bob' }, h.config);
    await until(() => service.reply.mock.calls.some(([input]) => isRecoveryNotice(input)));
    const index = service.reply.mock.calls.findIndex(([input]) => isRecoveryNotice(input));
    const noticeId = (await service.reply.mock.results[index]!.value).messageId;
    expect(JSON.stringify(service.reply.mock.calls[index]![0].elements)).toMatch(/请先到\[它的卡片\]\(https:/);
    await h.restart();
    for (let i = 0; i < 3; i++) await h.current().coordinator.reconcile(h.config);
    expect(h.current().service.update.mock.calls.map(([input]) => input as any).filter(input => input.messageId === noticeId)
      .map(input => JSON.stringify(input.elements).includes('它的卡片'))).toEqual([]);
    expect(h.current().service.reply.mock.calls.filter(([input]) => isRecoveryNotice(input))).toHaveLength(0);
  });

  it('提醒被撤回后保留回执，原过程卡恢复操作入口，重启也不重发', async () => {
    const h = await unknownTopic();
    const { saved } = await h.mapping();
    const card = saved.card_message_id!;
    const { coordinator, service, repos } = h.current();
    service.update.mockImplementation(async input => {
      if (input.messageId === h.noticeId) throw new LarkServiceError('LARK_OPENAPI_ERROR', 'withdrawn', 400, { upstreamCode: 230011 });
      return { messageId: input.messageId };
    });
    await coordinator.handle(message('om_next', '下一条问题'), h.config);
    const inbox = new LarkTaskInbox(repos.config);
    await until(async () => (await inbox.lookup(h.config.appId, 'om_next'))?.state === 'accepted');
    await coordinator.reconcile(h.config);
    await coordinator.reconcile(h.config);
    expect(h.lastUpdate(card)).toMatchObject({ readOnly: false, capabilities: { canReplay: true, canContinueInPlace: true } });
    expect(service.update.mock.calls.filter(([input]) => input.messageId === h.noticeId)).toHaveLength(1);
    expect(h.notices()).toHaveLength(1);
    await h.restart();
    expect(h.notices()).toHaveLength(0);
    expect(h.lastUpdate(h.noticeId)).toBeUndefined();
    expect(await h.status()).toBe('reconcile_required');
    expect(h.prompts).toHaveLength(1);
  });

  it('原地展示两条待执行消息，重启后由 Web 重试并收尾旧提醒，独立结果只交付当前尝试', async () => {
    const h = await unknownTopic();
    const { sessionId, saved } = await h.mapping();
    const taskId = saved.runtime_task_id!;
    const target = valueOf(h.notice, 'resolve_retry').target as string;
    // Two senders keep the ordinary same-sender message coalescing rule out of this queue.
    const queue = async (id: string, text: string, senderOpenId: string) => {
      await h.current().coordinator.handle({ ...message(id, text), senderOpenId }, h.config);
      const inbox = new LarkTaskInbox(h.current().repos.config);
      await until(async () => (await inbox.lookup(h.config.appId, id))?.state === 'accepted');
      await h.current().coordinator.reconcile(h.config);
    };
    await queue('om_followup_1', '第一个后续问题', 'ou_alice');
    expect(h.lastUpdate(h.noticeId)?.elements.at(-1).content).toContain('同一会话还有 1 条消息排队');
    await queue('om_followup_2', '第二个后续问题', 'ou_bob');
    expect(h.lastUpdate(h.noticeId)?.elements.at(-1).content).toContain('同一会话还有 2 条消息排队');
    expect(h.lastUpdate(h.noticeId)?.elements.at(-1).content).toContain('当前这一轮的结果还未确认');
    expect(valueOf(h.lastUpdate(h.noticeId), 'resolve_retry').target).toBe(target);
    expect(h.notices()).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);

    await h.restart();
    expect(h.notices()).toHaveLength(0);
    expect(h.lastUpdate(h.noticeId)).toBeUndefined();
    expect(await h.current().runtime.getQueuedTaskPrompts(sessionId)).toHaveLength(2);
    expect(h.prompts).toHaveLength(1);
    h.current().coordinator.stop();
    await resolveUnknownTask(h.current().runtime, { sessionId, taskId, target, action: 'retry', operator: { channel: 'web', id: 'fixture' } });
    await until(async () => (await h.current().runtime.getTasks(sessionId)).every(task => task.status === 'completed'));
    const beforeRestart = h.current().service;
    await h.restart();
    await h.current().coordinator.reconcile(h.config);
    expect(h.lastUpdate(h.noticeId)).toMatchObject({ statusLabel: '已重新执行', readOnly: true, markdown: expect.stringContaining('Web 管理员') });
    expect(valueOf(h.lastUpdate(h.noticeId), 'resolve_retry')).toBeUndefined();
    expect(h.current().service.update.mock.calls.filter(([input]) => input.messageId === h.noticeId)).toHaveLength(1);
    const [record] = await h.current().repos.config.list('lark.unknown_task.');
    expect(JSON.parse(record!.value)).toMatchObject({ closed: true, messageId: h.noticeId });
    const execution = h.current().repos.execution.getTaskExecution(taskId)!;
    expect(execution.attempts.map(attempt => attempt.outcome)).toEqual(['unknown', 'completed']);
    expect(execution.currentAttempt?.manualRetry?.causeAttemptId).toBe(target);
    expect(h.prompts).toHaveLength(4);
    expect(h.prompts.filter(sent => sent.prompt === h.prompts[0]!.prompt)).toHaveLength(2);
    expect((await h.mapping()).saved).toMatchObject({ retry_attempt_id: execution.currentAttempt?.attemptId, final_delivery_state: 'delivered' });
    const originalResults = [beforeRestart, h.current().service].flatMap(service => service.reply.mock.calls.map(([input]) => input))
      .filter(input => input.taskId === 'om_first' && input.cardKind === 'result');
    expect(originalResults).toHaveLength(1);
    expect(originalResults[0].elements).toEqual(expect.arrayContaining([expect.objectContaining({ element_id: 'final_output', content: expect.stringContaining('重新做完了') })]));
    expect(h.notices()).toHaveLength(0);
  });

  it('群里 @ 发起人放在提醒卡卡首；两档开关关闭或免打扰时段内的「需要你操作」档仍 @', async () => {
    const mentioned = await unknownTopic({ groupCardMention: true });
    expect(mentioned.notice.elements.map((element: any) => element.element_id)).toEqual(['group_mention', 'unknown_task_notice']);
    expect(mentioned.notice.elements[0].content).toBe('<at id=ou_alice></at>');

    const quiet = new Date(Date.now() - 3_600_000), quietEnd = new Date(Date.now() + 3_600_000);
    const hhmm = (time: Date) => `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
    const night = await unknownTopic({ groupCardMention: true, notifyQuietHours: `${hhmm(quiet)}-${hhmm(quietEnd)}` });
    expect(night.notice.elements[0].element_id).toBe('group_mention');

    const off = await unknownTopic({ groupCardMention: true, notifyMentionAction: false });
    expect(off.notice.elements.map((element: any) => element.element_id)).toEqual(['unknown_task_notice']);
  });

  it('提醒卡挂过加急阈值仍没人处理，加急发起人一次；对账再跑、重启都不重发', async () => {
    const h = await unknownTopic({ urgentEnabled: true, urgentThresholdMs: 60_000 });
    await h.current().coordinator.reconcile(h.config);
    expect(h.current().service.urgentApp).not.toHaveBeenCalled();

    // 把提醒卡的发出时间拨到 2 分钟前，模拟挂了一阵。
    const [row] = await h.current().repos.config.list('lark.unknown_task.');
    await h.current().repos.config.set(row!.key, JSON.stringify({ ...JSON.parse(row!.value), sentAt: Date.now() - 120_000 }));
    await h.current().coordinator.reconcile(h.config);
    await h.current().coordinator.reconcile(h.config);
    expect(h.current().service.urgentApp).toHaveBeenCalledExactlyOnceWith({ messageId: h.noticeId, userIdList: ['ou_alice'], userIdType: 'open_id' });
    expect(JSON.parse((await h.current().repos.config.get(row!.key))!).urgentAt).toEqual(expect.any(String));

    await h.restart();
    await h.current().coordinator.reconcile(h.config);
    expect(h.current().service.urgentApp).not.toHaveBeenCalled();
  });

  it('免打扰时段内提醒卡超时也不加急；加急没开则从不加急', async () => {
    const hhmm = (time: number) => `${String(new Date(time).getHours()).padStart(2, '0')}:${String(new Date(time).getMinutes()).padStart(2, '0')}`;
    const quiet = await unknownTopic({ urgentEnabled: true, urgentThresholdMs: 60_000, notifyQuietHours: `${hhmm(Date.now() - 3_600_000)}-${hhmm(Date.now() + 3_600_000)}` });
    const off = await unknownTopic();
    for (const h of [quiet, off]) {
      const [row] = await h.current().repos.config.list('lark.unknown_task.');
      await h.current().repos.config.set(row!.key, JSON.stringify({ ...JSON.parse(row!.value), sentAt: Date.now() - 120_000 }));
      await h.current().coordinator.reconcile(h.config);
      expect(h.current().service.urgentApp).not.toHaveBeenCalled();
    }
  });

  it('非发起人、非管理员的点击被拒，任务不动', async () => {
    const h = await unknownTopic();
    const value = valueOf(h.notice, 'resolve_failed');
    for (const operator of ['ou_bob', 'ou_mallory']) {
      expect(await h.current().coordinator.handleAction(value, operator, h.context)).toMatchObject({ type: 'warning', content: expect.stringContaining('只有本轮发起人') });
    }
    expect(await h.current().coordinator.handleAction(value, 'ou_alice', { messageId: 'om_forged', chatId: 'oc_group' })).toMatchObject({ type: 'warning', content: expect.stringContaining('已失效') });
    expect(await h.status()).toBe('reconcile_required');
  });

  it('在停掉原进程后把原因追加到成功提示', async () => {
    const h = await unknownTopic();
    const runtime = h.current().runtime;
    const resolve = runtime.resolveUnknownTask.bind(runtime);
    vi.spyOn(runtime, 'resolveUnknownTask').mockImplementation(async (...args) => ({ ...await resolve(...args), stoppedOriginal: true }));
    expect(await h.current().coordinator.handleAction(valueOf(h.notice, 'resolve_failed'), 'ou_alice', h.context))
      .toMatchObject({ type: 'success', content: '已标为失败，这一轮不会再重发。Agent 当时没有确认停下，已先停掉它的进程再处理。' });
  });

  it('标为失败：并发重复点击只结算一次，记下操作人与时间，提醒卡收尾，之后的点击写明谁已处理', async () => {
    const h = await unknownTopic();
    const { saved } = await h.mapping();
    const value = valueOf(h.notice, 'resolve_failed');
    const results = await Promise.all([1, 2, 3].map(() => h.current().coordinator.handleAction(value, 'ou_alice', h.context)));
    expect(results.some(result => result.type === 'success')).toBe(true);
    expect(await h.status()).toBe('failed');
    const execution = h.current().repos.execution.getTaskExecution(saved.runtime_task_id!)!;
    expect(execution.attempts).toHaveLength(1);
    expect(execution.currentAttempt!.settlement).toMatchObject({ kind: 'manual', outcome: 'failed',
      decision: { decisionId: expect.stringMatching(/:failed:lark:ou_alice$/), evidenceRefs: ['manual_resolution', 'operator:lark:ou_alice', expect.stringMatching(/^at:/)] } });
    await until(() => h.lastUpdate(h.noticeId)?.statusLabel === '已标为失败');
    expect(h.lastUpdate(h.noticeId).markdown).toContain('<at id=ou_alice></at> 于 ');
    expect(buttonsOf(h.lastUpdate(h.noticeId)).filter(button => button.behaviors?.some((item: any) => item.type === 'callback'))).toHaveLength(0);
    expect(await h.current().coordinator.handleAction(valueOf(h.notice, 'resolve_completed'), 'ou_alice', h.context))
      .toMatchObject({ type: 'warning', content: expect.stringMatching(/^这一轮已经处理过：飞书用户 ou_alice 于 .+ 已标为失败$/) });
    expect(await h.status()).toBe('failed');
    expect(h.prompts).toHaveLength(1);
  });

  it('标为已完成：人工结算为完成，不再重发', async () => {
    const h = await unknownTopic();
    expect(await h.current().coordinator.handleAction(valueOf(h.notice, 'resolve_completed'), 'ou_alice', h.context)).toMatchObject({ type: 'success' });
    expect(await h.status()).toBe('completed');
    await h.current().coordinator.reconcile(h.config);
    expect(h.prompts).toHaveLength(1);
  });

  it('重新执行要再点一次确认；确认后按原请求在原会话再执行一次，进程卡上停下等人选的按钮随之失效', async () => {
    const h = await unknownTopic();
    const { sessionId } = await h.mapping();
    const value = valueOf(h.notice, 'resolve_retry');
    expect(await h.current().coordinator.handleAction(value, 'ou_alice', h.context)).toMatchObject({ type: 'warning', content: expect.stringContaining('可能被重复执行') });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(h.prompts).toHaveLength(1);
    expect(await h.status()).toBe('reconcile_required');
    expect(await h.current().coordinator.handleAction(value, 'ou_alice', h.context)).toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]).toEqual({ sessionId, prompt: h.prompts[0]!.prompt });
    await until(async () => await h.status() === 'completed');
    expect(JSON.parse(await h.current().repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'moved' });
    await until(() => h.lastUpdate(h.noticeId)?.statusLabel === '已重新执行');
    // 旧卡再点：这次执行已经换掉，不会作用到新的执行上。
    expect(await h.current().coordinator.handleAction(valueOf(h.notice, 'resolve_failed'), 'ou_alice', h.context)).toMatchObject({ type: 'warning', content: expect.stringContaining('已经处理过') });
    expect(await h.status()).toBe('completed');
    expect(h.prompts).toHaveLength(2);
  });
});

describe('群变成不许响应的外部群后的结果未知提醒', () => {
  const told = (h: any): string[] => h.current().service.callOpenApi.mock.calls.map(([, init]: any) => init.body);
  it('不发提醒卡、不改过程卡，私信发起人一次；重启不重复；放行后补发到群里', async () => {
    const { status, groupManager } = externalGroups();
    const h = await unknownTopic({}, { groupManager, beforeNotice: () => status.mockResolvedValue(externalGroup), untilNotice: ({ service }) => service.callOpenApi.mock.calls.length > 0 });
    await h.current().coordinator.reconcile(h.config);
    expect(told(h)).toHaveLength(1);
    expect(told(h)[0]).toMatchObject({ receive_id: 'ou_alice', content: expect.stringContaining('结果未知，不会自动重做') });
    expect(told(h)[0]).toMatchObject({ content: expect.stringContaining('https://deck.example/sessions/') });
    expect(JSON.stringify(told(h))).not.toContain('git push');
    const { service } = h.current();
    expect([service.reply, service.send, service.update].map(write => write.mock.calls.length)).toEqual([0, 0, 0]);
    await h.restart();
    expect(told(h)).toEqual([]);
    expect(h.notices()).toEqual([]);
    status.mockResolvedValue(internalGroup);
    await h.current().coordinator.reconcile(h.config);
    await until(() => h.notices().length === 1);
    expect(told(h)).toEqual([]);
  });

  it.each(deliverableStatuses)('%s：提醒卡照常发进群里，不私信', async (_name, answer) => {
    const { status, groupManager } = externalGroups();
    const h = await unknownTopic({}, { groupManager, beforeNotice: () => status.mockImplementation(answer) });
    expect(h.notices()).toHaveLength(1);
    expect(told(h)).toEqual([]);
  });
});
