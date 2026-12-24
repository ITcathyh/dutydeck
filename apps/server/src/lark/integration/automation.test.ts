import { leakedRaw, rawFailures } from '../../platform/group-reason.test-helpers.js';
import { setTopicMute } from '../session/topic-mute.js';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalExecutionJson, installationOwnerTaskActor, type AttemptResultV1, type RepositoryBundle, type TaskRequestV1, writeTaskReport } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { buildLarkCard } from '../cards/layout.js';
import { createAutomationIntegration } from './automation.js';
import { deliverableStatuses, externalGroup, internalGroup } from '../coordinator/colleague-input.test-helpers.js';
import { createLarkCardService, type LarkCardService } from '../api/client.js';
import { runAgentScheduleRequest } from '../agent-tools/schedule-request.js';
import { SessionAutomationService } from '../../automation/session-automation.js';
import { targetGuard } from '../../../../../tests/support/target-server.js';

const opened: RepositoryBundle[] = [];
const claims: Array<ReturnType<RepositoryBundle['control']['attachRuntime']>> = [];
afterEach(() => { for (const claim of claims.splice(0)) claim.release(); for (const repo of opened.splice(0)) repo.close(); });

async function fixture() {
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' }); opened.push(repos);
  const claim = repos.control.attachRuntime('automation-integration-test'); claims.push(claim);
  const at = new Date().toISOString();
  const session = { id: 's1', agentId: 'a', source: 'lark', sourceId: 'cli_a:oc_chat:group:thread:om_root', cwd: process.cwd(), state: 'completed', runId: 'r', createdAt: at, updatedAt: at };
  repos.execution.bind(claim).createSession({ id: 's1', runId: 'r', agentId: 'a', cwd: process.cwd(), state: 'idle', source: 'lark', sourceId: 'cli_a:oc_chat:group:thread:om_root', permissionMode: 'ask', createdAt: at, updatedAt: at });
  let bot = { appId: 'cli_a', appSecret: 'secret-canary', listening: true, fullTrustConfirmed: true, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], allowedEmails: [] };
  const setBot = async (patch: object) => { bot = { ...bot, ...patch }; await repos.config.set('lark.bots', JSON.stringify([bot])); };
  await setBot({});
  const externalStatus = vi.fn(async (..._args: any[]) => internalGroup);
  const groups = { authorize: vi.fn(async () => undefined), beginTurn: vi.fn(), externalStatus };
  const client = {
    callOpenApi: vi.fn(async (_path: string, _init: { method: string; body: Record<string, string> }) => ({ data: { message_id: 'om_dm' } })),
    getUserEmails: vi.fn(async () => []),
    getMessageLink: vi.fn(async (id: string) => `https://example.test/messages/${id}`),
    reply: vi.fn<(...args: Parameters<LarkCardService['reply']>) => ReturnType<LarkCardService['reply']>>(async () => ({ messageId: 'om_result' })),
    send: vi.fn<(...args: Parameters<LarkCardService['send']>) => ReturnType<LarkCardService['send']>>(async () => ({ messageId: 'om_result' }))
  };
  const runtime = { getSession: vi.fn(async () => session), getEvents: vi.fn(async () => []) };
  const integration = createAutomationIntegration(repos, runtime as any, groups as any, { client: () => client as any, log: { warn: vi.fn() } });
  /** 经真实账本接受并结算 number=1 Attempt，冻结 AttemptResultV1；不依赖 getEvents 切片。 */
  const settleTask = (status: 'completed' | 'failed' | 'interrupted', text = 'target result', occurrenceId = 'occ1', sourceId = 'automation1', retry?: 'capacity' | 'manual'): AttemptResultV1 => {
    const x = repos.execution.bind(claim);
    const requestKey = `session-automation:schedule:${occurrenceId}`;
    const request: TaskRequestV1 = { version: 1, namespace: 'schedule', key: requestKey, sessionId: 's1', actor: { kind: 'channel', id: 'ou_alice', appId: 'cli_a' }, prompt: 'target', mode: 'queue', skills: [], options: { permissionMode: 'ask' }, sources: [], sourcePayload: { agentPrompt: 'target', skills: [] } };
    const input: any = { version: 2, prompt: 'target', executionContext: { agentPrompt: 'target', actorId: 'ou_alice' }, contentSources: [], executionOptions: { permissionMode: 'ask' } };
    const { digest: _digest, ...unsigned } = input;
    input.digest = createHash('sha256').update(canonicalExecutionJson(unsigned)).digest('hex');
    const accepted = x.acceptTask({ sessionId: 's1', runId: 'r' }, request, input, 'back');
    const taskId = accepted.task!.id;
    const claimed = x.claimNext({ sessionId: 's1', runId: 'r' })!;
    const first = claimed.attempt!;
    let attempt = first;
    if (retry) {
      let priorFence = { sessionId: 's1', runId: 'r', taskId, attemptId: first.attemptId, expectedRevision: first.revision };
      x.markSubmissionPending(priorFence, { submissionId: 'prior-submission', inputDigest: input.digest, resourceRefs: [], authorizationRefs: [] });
      priorFence = { ...priorFence, expectedRevision: repos.execution.getTaskExecution(taskId)!.currentAttempt!.revision };
      const failed = { kind: 'driver_result' as const, submissionId: 'prior-submission', outcome: 'failed' as const, outputDigest: createHash('sha256').update('').digest('hex'), stopReason: 'end_turn', complete: true };
      if (retry === 'capacity') {
        x.appendEvent(priorFence, { id: 'capacity-error', type: 'error', data: { code: 'codex_capacity', nativeSource: 'codex', nativeTerminal: true, capacityReason: 'selected_model_capacity', nativeTurnId: 'turn' } });
        x.settleCapacityRetry(priorFence, 'prior-settlement', failed);
        vi.useFakeTimers({ toFake: ['Date'] });
        try { vi.setSystemTime(Date.now() + 31_000); attempt = x.claimNext({ sessionId: 's1', runId: 'r' })!.attempt!; }
        finally { vi.useRealTimers(); }
      } else {
        x.settleAttempt(priorFence, 'prior-settlement', failed);
        const settled = repos.execution.getTaskExecution(taskId)!.currentAttempt!;
        x.retryAttempt({ ...priorFence, expectedRevision: settled.revision }, { decisionId: 'manual-retry', actor: request.actor, action: 'retry', allowDuplicateEffects: true, evidenceRefs: ['operator'], resourceChecks: [] }, []);
        attempt = x.claimNext({ sessionId: 's1', runId: 'r' })!.attempt!;
      }
    }
    let fence: any = { sessionId: 's1', runId: 'r', taskId, attemptId: attempt.attemptId, expectedRevision: attempt.revision };
    x.appendEvent(fence, { id: 'out', type: 'text', data: { role: 'assistant', text } });
    x.markSubmissionPending(fence, { submissionId: 'sub1', inputDigest: input.digest, resourceRefs: [], authorizationRefs: [] });
    const current = repos.execution.getTaskExecution(taskId)!.attempts.find(item => item.attemptId === attempt.attemptId)!;
    fence = { ...fence, expectedRevision: current.revision };
    const digest = createHash('sha256').update(text, 'utf8').digest('hex');
    const settled = x.settleAttempt(fence, 'set1', { kind: 'driver_result', submissionId: 'sub1', outcome: status, outputDigest: digest, stopReason: 'end_turn', complete: true });
    const events = repos.execution.getAttemptEvents(attempt.attemptId);
    const throughSequence = events.filter(event => event.type === 'completed' && event.settlementId === 'set1').at(-1)!.sequence;
    const result: AttemptResultV1 = { version: 1, taskId, attemptId: attempt.attemptId, settlementId: 'set1', throughSequence, outcome: status, output: { text, digest } };
    repos.config.set(`session_automation/occurrence/${occurrenceId}`, JSON.stringify({
      schemaVersion: 2,
      id: occurrenceId,
      revision: 1,
      scheduleId: sourceId,
      sessionId: 's1',
      generation: 1,
      scheduledForUtc: new Date().toISOString(),
      conditionStatus: 'passed',
      runStatus: 'completed',
      taskId,
      runtimeAttemptId: first.attemptId,
      result,
      admission: {
        version: 1,
        kind: 'canonical',
        taskIdVersion: 'v1',
        taskId,
        request
      },
      actor: { kind: 'channel', id: 'ou_alice', appId: 'cli_a' },
      delivery: { status: 'pending', attempts: 0, updatedAt: new Date().toISOString() },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }));
    return result;
  };
  return { repos, session, setBot, groups, externalStatus, client, runtime, settleTask, ...integration };
}

describe('automation service integration', () => {
  it('accepts only a verified automatic successor while keeping the source pinned to its first admission', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', 'safe capacity result', 'occ1', 'automation1', 'capacity');
    const source = JSON.parse((await f.repos.config.get('session_automation/occurrence/occ1'))!);
    expect(source.runtimeAttemptId).not.toBe(result.attemptId);
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    await f.deliver('s1', result, 'occ1', 'automation1');
    await f.deliver('s1', result, 'occ1', 'automation1');
    expect(f.client.reply).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.client.reply.mock.calls)).toContain('safe capacity result');
    expect(JSON.parse((await f.repos.config.get('session_automation/occurrence/occ1'))!).runtimeAttemptId).toBe(source.runtimeAttemptId);
  });

  it('shows local images on a scheduled result, checked against the task that produced it', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', '巡检完成\n\n![大盘](./board.png)');
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    const forTask = vi.fn(async () => () => async () => ({ keys: { './board.png': 'img_v3_board' }, agent: [], missing: 0 }));
    const integration = createAutomationIntegration(f.repos, f.runtime as any, f.groups as any, { client: () => f.client as any, resultImages: { forTask }, log: { warn: vi.fn() } });
    await integration.deliver('s1', result, 'occ1', 'automation1');
    expect(forTask).toHaveBeenCalledExactlyOnceWith(f.client, expect.objectContaining({ appId: 'cli_a' }), 's1', result.taskId);
    expect(JSON.stringify(buildLarkCard(f.client.reply.mock.calls[0]![0]))).toContain('![大盘](img_v3_board)');
  });

  it.each([['before', 0], ['after', 1]] as const)('sends no scheduled result when the group stops allowing responses %s the image upload', async (_when, uploads) => {
    const f = await fixture();
    const result = f.settleTask('completed', '巡检完成\n\n![大盘](./board.png)');
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    const deny = () => { f.externalStatus.mockResolvedValue(externalGroup); f.groups.authorize.mockResolvedValue({ allowed: false } as any); };
    const upload = vi.fn(async () => { deny(); return { keys: { './board.png': 'img_v3_board' }, agent: [], missing: 0 }; });
    const forTask = vi.fn(async () => { if (!uploads) deny(); return () => async (guard?: () => Promise<void>) => { await guard?.(); return upload(); }; });
    const integration = createAutomationIntegration(f.repos, f.runtime as any, f.groups as any, { client: () => f.client as any, resultImages: { forTask }, log: { warn: vi.fn() } });
    await expect(integration.deliver('s1', result, 'occ1', 'automation1')).rejects.toThrow();
    expect(forTask).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledTimes(uploads);
    expect(f.client.reply).not.toHaveBeenCalled(); expect(f.client.send).not.toHaveBeenCalled();
  });

  it('delivers an audited manual successor while preserving the first admission', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', 'manual retry output', 'occ1', 'automation1', 'manual');
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    await f.deliver('s1', result, 'occ1', 'automation1');
    expect(f.client.reply).toHaveBeenCalledOnce();
    expect(f.client.send).not.toHaveBeenCalled();
  });

  it('checks the lease again after a slow authorization before any provider send or fallback', async () => {
    const f = await fixture(); const result = f.settleTask('completed');
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    let expired = false, authorizations = 0;
    f.groups.authorize.mockImplementation(async () => { if (++authorizations === 2) expired = true; return undefined; });
    const controller = new AbortController();
    const assertCurrent = vi.fn(async () => { if (expired) throw new Error('lease expired during authorization'); });
    await expect(f.deliver('s1', result, 'occ1', 'automation1', { signal: controller.signal, assertCurrent })).rejects.toThrow('lease expired during authorization');
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(f.client.reply).not.toHaveBeenCalled(); expect(f.client.send).not.toHaveBeenCalled();
  });

  it('reuses the persisted provider receipt before the source delivered flag is saved', async () => {
    const f = await fixture();
    const result = f.settleTask('completed');
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    await f.deliver('s1', result, 'occ1', 'automation1');
    await f.deliver('s1', result, 'occ1', 'automation1');
    expect(f.client.reply).toHaveBeenCalledOnce();
    expect(await f.repos.config.list!('lark.delivery.')).toHaveLength(1);
  });

  it('checks the captured actor without changing a running turn identity, and rechecks revocation', async () => {
    const f = await fixture();
    expect(await f.previewAuthorize('s1', 'ou_alice')).toBe(true);
    expect(await f.previewAuthorize('s1', 'ou_bob')).toBe(false);
    expect(f.client.getUserEmails).not.toHaveBeenCalled();
    expect(await f.authorize('s1', 'ou_alice')).toBe(true);
    expect(await f.authorize('s1', 'ou_bob')).toBe(false);
    expect(f.groups.beginTurn).not.toHaveBeenCalled();
    await f.setBot({ allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    expect(await f.authorize('s1', 'ou_alice')).toBe(false);
    await f.setBot({ listening: false });
    expect(await f.authorize('s1', installationOwnerTaskActor)).toBe(false);
  });

  it('requires a known actor for local sessions and keeps foundation bindings disabled', async () => {
    const f = await fixture();
    f.session.source = 'web';
    expect(await f.authorize('s1')).toBe(false);
    expect(await f.authorize('s1', 'ou_alice')).toBe(false);
    expect(await f.authorize('s1', installationOwnerTaskActor)).toBe(true);
    f.session.source = 'foundation_group_binding';
    expect(await f.authorize('s1', installationOwnerTaskActor)).toBe(false);
  });

  it.each(['completed', 'failed', 'interrupted'] as const)('delivers %s from the frozen attempt result and pins the recipient across retries', async status => {
    const f = await fixture();
    const result = f.settleTask(status, 'target result');
    const timestamp = new Date().toISOString();
    const mapping = (id: string, reply: string) => ({ id, channel: 'lark-card:cli_a', externalId: id, sessionId: 's1', createdAt: timestamp, extra: JSON.stringify({ app_id: 'cli_a', chat_id: 'oc_chat', reply_message_id: reply, reply_in_thread: true }) });
    await f.repos.channelMappings.save(mapping('original', 'om_original'));
    await f.repos.channelMappings.save({ ...mapping('old_inserted_last', 'om_old'), createdAt: '2000-01-01T00:00:00.000Z' });
    await f.prepareDelivery('s1', 'automation1');
    await f.repos.channelMappings.save(mapping('later', 'om_later'));
    await f.deliver('s1', result, 'occ1', 'automation1');
    await f.deliver('s1', result, 'occ1', 'automation1');
    const first = f.client.reply.mock.calls[0]![0] as any;
    expect(first.messageId).toBe('om_original');
    expect(f.client.reply).toHaveBeenCalledOnce();
    const receipt = await f.repos.config.get(`lark.delivery.${first.idempotencyKey}.summary`);
    expect(JSON.parse(receipt!)).toMatchObject({ messageId: 'om_result' });
    expect(first.state).toBe(status);
    expect(JSON.stringify(first)).toContain('target result');
    expect(JSON.stringify(first)).not.toContain('secret-canary');
    await f.setBot({ listening: false });
    await expect(f.deliver('s1', result, 'occ1', 'automation1')).rejects.toThrow('权限');
    expect(f.client.reply).toHaveBeenCalledOnce();
  });

  it('rejects a forged body/throughSequence even with a real task, attempt and settlement; nothing is sent', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', 'real output');
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    const forgedText = 'FORGED-BODY-CANARY';
    const forged: AttemptResultV1 = {
      ...result,
      throughSequence: result.throughSequence + 100,
      output: { text: forgedText, digest: createHash('sha256').update(forgedText).digest('hex') }
    };
    await expect(f.deliver('s1', forged, 'occ1', 'automation1')).rejects.toMatchObject({ code: 'AUTOMATION_RESULT_NOT_READY' });
    expect(f.client.reply).not.toHaveBeenCalled();
  });

  it('rejects a real task result presented for an unrelated source/occurrence; nothing is sent to its thread', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', 'source-one result');
    // 即使无关来源已冻结自己的回报话题，也不能借同 Session 的真实结果投递过去。
    await f.repos.config.set('automation.delivery-target.unrelated-automation', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_other_thread', replyInThread: true }));
    await expect(f.deliver('s1', result, 'unrelated-occ', 'unrelated-automation')).rejects.toMatchObject({ code: 'AUTOMATION_RESULT_NOT_READY' });
    expect(f.client.reply).not.toHaveBeenCalled();
  });

  it('rejects delivery when source actor is modified to an authorized actor but actual accepted actor was revoked', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', 'valid result');
    const key = 'session_automation/occurrence/occ1';
    const record = JSON.parse((await f.repos.config.get(key))!);
    record.actor = { kind: 'channel', id: 'ou_bob', appId: 'cli_a' };
    await f.repos.config.set(key, JSON.stringify(record));
    await f.setBot({ allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    expect(await f.authorize('s1', 'ou_alice')).toBe(false);
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    await expect(f.deliver('s1', result, 'occ1', 'automation1')).rejects.toMatchObject({ code: 'AUTOMATION_RESULT_NOT_READY' });
    expect(f.client.reply).not.toHaveBeenCalled();
  });

  it('rejects delivery when a real second source carries a matching admission key but points to a task accepted under another key', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', 'valid result');
    const key = 'session_automation/occurrence/other-occ';
    const record = JSON.parse((await f.repos.config.get('session_automation/occurrence/occ1'))!);
    record.id = 'other-occ';
    record.scheduleId = 'other-source';
    record.admission.request.key = 'session-automation:schedule:other-occ';
    await f.repos.config.set(key, JSON.stringify(record));
    await f.repos.config.set('automation.delivery-target.other-source', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_other_thread', replyInThread: true }));
    await expect(f.deliver('s1', result, 'other-occ', 'other-source')).rejects.toMatchObject({ code: 'AUTOMATION_RESULT_NOT_READY' });
    expect(f.client.reply).not.toHaveBeenCalled();
  });

  it('fails before send when a notice target is missing and reports to the frozen target after recovery', async () => {
    const f = await fixture();
    const schedule: any = { id: 'sch_1', sessionId: 's1', name: '每日数据巡检', generation: 2, actorId: 'ou_alice', disabledReason: 'Session is no longer active' };
    // 1. 无 delivery-target 时静默跳过
    await expect(f.onScheduleDisabled!(schedule, 'Session is no longer active')).rejects.toMatchObject({ code: 'AUTOMATION_DESTINATION_MISSING' });
    expect(f.client.reply).not.toHaveBeenCalled();

    // 2. 有 delivery-target 时向原位置发送通知卡片
    await f.repos.config.set('automation.delivery-target.sch_1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_target_thread', replyInThread: true }));
    await f.onScheduleDisabled!(schedule, 'Session is no longer active');
    expect(f.client.reply).toHaveBeenCalledTimes(1);
    const sent = f.client.reply.mock.calls[0]![0] as any;
    expect(sent.messageId).toBe('om_target_thread');
    expect(sent.taskName).toBe('每日数据巡检');
    expect(JSON.stringify(sent.elements)).toContain('定时计划『每日数据巡检』已停用：原来的会话已经结束');
  });

  it('sets result card taskName to schedule name and adds disable button for schedule deliveries', async () => {
    const f = await fixture();
    const result = f.settleTask('completed', '巡检通过');
    await f.repos.config.set('session_automation/schedule/automation1', JSON.stringify({
      id: 'automation1',
      sessionId: 's1',
      name: '自动化日常巡检',
      prompt: 'run check'
    }));
    await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_sched_thread', replyInThread: true }));
    await f.deliver('s1', result, 'occ1', 'automation1');
    expect(f.client.reply).toHaveBeenCalledTimes(1);
    const sent = f.client.reply.mock.calls[0]![0] as any;
    expect(sent.taskName).toBe('自动化日常巡检');
    const button = sent.elements.find((el: any) => el.element_id === 'disable_schedule');
    expect(button).toBeDefined();
    expect(button.text?.content).toBe('停用此计划');
    expect(button.behaviors?.[0]?.value).toEqual({ dutydeck_schedule_disable: 'automation1' });
  });

  describe('话题静音', () => {
    const mute = (f: Awaited<ReturnType<typeof fixture>>, id: string) => setTopicMute(f.repos.config, 'cli_a', 'oc_chat', [id], { muted: true, by: 'ou_alice', at: new Date().toISOString() });
    const target = (f: Awaited<ReturnType<typeof fixture>>, id = 'automation1') => f.repos.config.set(`automation.delivery-target.${id}`, JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_sched_thread', replyInThread: true }));

    it.each([['completed', undefined, 0], ['failed', undefined, 1], ['completed', 'blocked', 1]] as const)('定时计划 %s、收尾报告 %s：发言 %i 次', async (status, report, sent) => {
      const f = await fixture();
      const result = f.settleTask(status, '巡检结果');
      await f.repos.config.set('session_automation/schedule/automation1', JSON.stringify({ id: 'automation1', sessionId: 's1', name: '巡检', prompt: 'run' }));
      await target(f);
      await mute(f, 'om_sched_thread');
      if (report) await writeTaskReport(f.repos.config, { schemaVersion: 1, taskId: result.taskId, sessionId: 's1', status: report, summary: '缺少发布权限', reportedAt: new Date().toISOString() });
      await f.deliver('s1', result, 'occ1', 'automation1');
      expect(f.client.reply).toHaveBeenCalledTimes(sent);
    });

    it('静音的是别的话题时照常发结果；停用说明在静音话题里照发', async () => {
      const f = await fixture();
      const result = f.settleTask('completed', '巡检结果');
      await f.repos.config.set('session_automation/schedule/automation1', JSON.stringify({ id: 'automation1', sessionId: 's1', name: '巡检', prompt: 'run' }));
      await target(f);
      await mute(f, 'om_other');
      await f.deliver('s1', result, 'occ1', 'automation1');
      expect(f.client.reply).toHaveBeenCalledTimes(1);
      await mute(f, 'om_sched_thread');
      await f.onScheduleDisabled!({ id: 'automation1', sessionId: 's1', name: '巡检', generation: 2, actorId: 'ou_alice' } as any, '连续 3 次没做成');
      expect(f.client.reply).toHaveBeenCalledTimes(2);
    });

    it('群变成不许响应的外部群：CI 通知不发进群，私信订阅人一次，不带正文', async () => {
      const f = await fixture();
      await target(f, 'ci_1');
      f.externalStatus.mockResolvedValue(externalGroup);
      for (let i = 0; i < 2; i++) expect(await f.notify('s1', 'ci_1', { key: 'a', title: 'CI 失败', markdown: '失败输出原文', failed: true }, 'ou_alice')).toBeUndefined();
      expect(f.client.reply).not.toHaveBeenCalled(); expect(f.client.send).not.toHaveBeenCalled();
      expect(f.client.callOpenApi.mock.calls.map(([, init]) => init.body)).toEqual([expect.objectContaining({ receive_id: 'ou_alice', content: expect.stringContaining('「CI 失败」有新进展') })]);
      expect(f.client.callOpenApi.mock.calls[0]![1].body.content).not.toContain('失败输出原文');
    });

    it.each(deliverableStatuses)('%s：CI 通知照常发进群里', async (_name, answer) => {
      const f = await fixture();
      await target(f, 'ci_1');
      f.externalStatus.mockImplementation(answer);
      expect(await f.notify('s1', 'ci_1', { key: 'a', title: 'CI 失败', markdown: '失败', failed: true }, 'ou_alice')).toBe('om_result');
      expect(f.client.callOpenApi).not.toHaveBeenCalled();
    });

    it('CI 通知只发失败的和带按钮的', async () => {
      const f = await fixture();
      await target(f, 'ci_1');
      await mute(f, 'om_sched_thread');
      expect(await f.notify('s1', 'ci_1', { key: 'a', title: 'CI 等待已结束', markdown: '已通过' })).toBeUndefined();
      expect(f.client.reply).not.toHaveBeenCalled();
      await f.notify('s1', 'ci_1', { key: 'b', title: 'CI 失败', markdown: '失败', failed: true });
      await f.notify('s1', 'ci_1', { key: 'c', title: '需要你决定', markdown: '选一个', actions: [{ label: '停止跟进', value: { dutydeck_pr: 'x', op: 'stop' } }] });
      expect(f.client.reply).toHaveBeenCalledTimes(2);
    });
  });
});

describe('Agent schedule request delivery', () => {
  const mapping = (externalId: string, taskId: string, createdAt: string, sessionId = 's1') => ({
    id: `lark-card:cli_a:${externalId}`, channel: 'lark-card:cli_a', externalId, sessionId, createdAt,
    extra: JSON.stringify({ app_id: 'cli_a', chat_id: 'oc_chat', reply_message_id: externalId, reply_in_thread: true, runtime_task_id: taskId })
  });
  const schedule = { schemaVersion: 1 as const, id: 'schedule_req', revision: 1, generation: 1, sessionId: 's1', name: '盯结论', prompt: '看看这个话题有没有排查结论',
    trigger: { kind: 'interval' as const, everySeconds: 900, anchorAt: '2026-10-16T00:00:00.000Z' }, timezone: 'Asia/Shanghai',
    dstPolicy: { gap: 'skip' as const, overlap: 'first' as const }, condition: { kind: 'always' as const }, enabled: false, createdAt: '', updatedAt: '' };

  it('persists once and recovers confirmation delivery through the real Lark service with bounded UUIDs', async () => {
    const f = await fixture();
    const prompt = ['检查最近七天的运行记录。'.repeat(50), '', '只提方案，不修改代码。', '每条建议列出问题、方案、预期收益和 P0–P3 优先级。'].join('\n');
    const bodies: any[] = [];
    const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('tenant_access_token')) return response({ code: 0, tenant_access_token: 'token', expire: 7200 });
      if (String(url).endsWith('/images')) return response({ code: 0, data: { image_key: 'img_test' } });
      if (String(url).endsWith('/om_request/message_link')) return response({ code: 0, data: { message_link: 'https://example.test/messages/om_request' } });
      const body = JSON.parse(String(init?.body)); bodies.push(body);
      if (body.uuid.length > 50) return response({ code: 99992402, msg: 'uuid exceeds 50 characters' }, 400);
      if (bodies.length === 1) return response({ code: 230001, msg: 'temporary card delivery failure' }, 400);
      return response({ code: 0, data: { message_id: 'om_confirmation' } });
    });
    const service = createLarkCardService({ LARK_APP_ID: 'cli_a', LARK_APP_SECRET: 'test-secret' }, fetcher as typeof fetch);
    try {
      const integration = createAutomationIntegration(f.repos, f.runtime as any, f.groups as any, { client: () => service, log: { warn: vi.fn() } });
      const automation = new SessionAutomationService({ repositories: f.repos, runtime: f.runtime as any, authorize: integration.authorize, prepareDelivery: integration.prepareDelivery });
      const request = () => runAgentScheduleRequest({ automation,
        prepareDelivery: id => integration.prepareMessageDelivery('s1', { appId: 'cli_a', chatId: 'oc_chat', messageId: 'om_request', replyInThread: true }, id),
        sendConfirmation: integration.sendScheduleRequest
      }, { sessionId: 's1', requestId: 'task_1', actorId: 'ou_alice' }, { every: 15, prompt });
      const failed = await request();
      expect(failed).toMatchObject({ saved: true, pendingConfirmation: true, confirmationDelivery: 'failed' });
      expect(JSON.parse((await f.repos.config.get(`session_automation/schedule/${failed.scheduleId}`))!).enabled).toBe(false);
      expect(await request()).toMatchObject({ scheduleId: failed.scheduleId, message: expect.stringContaining('已发确认卡') });
      await request();
      expect(bodies).toHaveLength(2);
      expect(bodies[0].uuid).toBe(bodies[1].uuid);
      expect(bodies[0].uuid.length).toBeLessThanOrEqual(50);
      expect((await f.repos.config.list('session_automation/schedule/'))).toHaveLength(1);
      expect(JSON.stringify(JSON.parse(bodies[1].content))).toContain('dutydeck_schedule_enable');
      const card = JSON.parse(bodies[1].content);
      const summary = card.body.elements.find((element: any) => element.element_id === 'schedule_request');
      expect(summary.content).toContain('**时区**：Asia/Shanghai');
      expect(summary.content).toContain('**发到哪**：[打开计划回报话题](https://example.test/messages/om_request)');
      expect(summary.content).toContain('当前未启用');
      expect(summary.content).not.toContain(prompt);
      const fullPrompt = card.body.elements.find((element: any) => element.element_id === 'schedule_request_prompt');
      expect(fullPrompt).toMatchObject({ expanded: false, elements: [{ tag: 'div', text: { tag: 'plain_text', content: prompt } }] });
      expect(fullPrompt.elements[0].text.content).toContain('只提方案，不修改代码');
      expect(fullPrompt.elements[0].text.content).toContain('P0–P3');
    } finally { service.close(); }
  });

  it('updates a same-name schedule from a later chat request and says so on a new confirmation card', async () => {
    const f = await fixture();
    const bodies: any[] = [];
    const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('tenant_access_token')) return response({ code: 0, tenant_access_token: 'token', expire: 7200 });
      if (String(url).endsWith('/images')) return response({ code: 0, data: { image_key: 'img_test' } });
      if (String(url).endsWith('/message_link')) return response({ code: 0, data: { message_link: 'https://example.test/messages/om_target' } });
      bodies.push(JSON.parse(String(init?.body)));
      return response({ code: 0, data: { message_id: `om_confirmation_${bodies.length}` } });
    });
    const service = createLarkCardService({ LARK_APP_ID: 'cli_a', LARK_APP_SECRET: 'test-secret' }, fetcher as typeof fetch);
    try {
      const integration = createAutomationIntegration(f.repos, f.runtime as any, f.groups as any, { client: () => service, log: { warn: vi.fn() } });
      const automation = new SessionAutomationService({ repositories: f.repos, runtime: f.runtime as any, authorize: integration.authorize, prepareDelivery: integration.prepareDelivery });
      const request = (requestId: string, prompt: string) => runAgentScheduleRequest({ automation,
        prepareDelivery: id => integration.prepareMessageDelivery('s1', { appId: 'cli_a', chatId: 'oc_chat', messageId: `om_${requestId}`, replyInThread: true }, id),
        sendConfirmation: integration.sendScheduleRequest
      }, { sessionId: 's1', requestId, actorId: 'ou_alice' }, { cron: '0 2 * * *', name: '更新并部署 Open Lark', prompt });
      const created = await request('task_1', '拉取最新代码并部署');
      expect(created).toMatchObject({ pendingConfirmation: true, message: expect.stringContaining('已发确认卡') });
      expect(created).not.toHaveProperty('updated');
      const updated = await request('task_2', '拉取最新代码、跑测试后部署');
      expect(updated).toMatchObject({ pendingConfirmation: true, updated: true, scheduleId: created.scheduleId, message: expect.stringContaining('已更新同名的现有任务') });
      expect(await f.repos.config.list('session_automation/schedule/')).toHaveLength(1);
      expect(JSON.parse((await f.repos.config.get(`session_automation/schedule/${created.scheduleId}`))!)).toMatchObject({ prompt: '拉取最新代码、跑测试后部署', enabled: false });
      expect(bodies).toHaveLength(2);
      expect(bodies[1].uuid).not.toBe(bodies[0].uuid);
      const notice = JSON.stringify(JSON.parse(bodies[1].content));
      expect(notice).toContain('已更新本对话里同名的现有任务「更新并部署 Open Lark」，没有新建');
      expect(notice).toContain('dutydeck_schedule_enable');
      expect(JSON.stringify(JSON.parse(bodies[0].content))).not.toContain('已更新');
      // 同一条更新请求重试：没有新改动，不再发卡。
      await request('task_2', '拉取最新代码、跑测试后部署');
      expect(bodies).toHaveLength(2);
    } finally { service.close(); }
  });

  it('resends the confirmation card for a repeated same-name request with unchanged settings without claiming an update', async () => {
    const f = await fixture();
    const bodies: any[] = [];
    const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('tenant_access_token')) return response({ code: 0, tenant_access_token: 'token', expire: 7200 });
      if (String(url).endsWith('/images')) return response({ code: 0, data: { image_key: 'img_test' } });
      if (String(url).endsWith('/message_link')) return response({ code: 0, data: { message_link: 'https://example.test/messages/om_target' } });
      bodies.push(JSON.parse(String(init?.body)));
      return response({ code: 0, data: { message_id: `om_confirmation_${bodies.length}` } });
    });
    const service = createLarkCardService({ LARK_APP_ID: 'cli_a', LARK_APP_SECRET: 'test-secret' }, fetcher as typeof fetch);
    try {
      const integration = createAutomationIntegration(f.repos, f.runtime as any, f.groups as any, { client: () => service, log: { warn: vi.fn() } });
      const automation = new SessionAutomationService({ repositories: f.repos, runtime: f.runtime as any, authorize: integration.authorize, prepareDelivery: integration.prepareDelivery });
      const request = (requestId: string) => runAgentScheduleRequest({ automation,
        prepareDelivery: id => integration.prepareMessageDelivery('s1', { appId: 'cli_a', chatId: 'oc_chat', messageId: `om_${requestId}`, replyInThread: true }, id),
        sendConfirmation: integration.sendScheduleRequest
      }, { sessionId: 's1', requestId, actorId: 'ou_alice' }, { cron: '0 2 * * *', name: '更新并部署 Open Lark', prompt: '拉取最新代码并部署' });
      const created = await request('task_1');
      expect(bodies).toHaveLength(1);
      const repeated = await request('task_2');
      expect(repeated).toMatchObject({ pendingConfirmation: true, updated: false, scheduleId: created.scheduleId, message: expect.stringContaining('已重新发确认卡') });
      expect(repeated.message).not.toContain('已更新同名');
      expect(JSON.parse((await f.repos.config.get(`session_automation/schedule/${created.scheduleId}`))!)).toMatchObject({ revision: 1, enabled: false });
      expect(bodies).toHaveLength(2);
      const notice = JSON.stringify(JSON.parse(bodies[1].content));
      expect(notice).toContain('本对话已有同名任务「更新并部署 Open Lark」，设置相同，尚未启用，没有改动');
      expect(notice).not.toContain('已更新');
      // 同一请求重试不再补发。
      await request('task_2');
      expect(bodies).toHaveLength(2);
    } finally { service.close(); }
  });

  it('reports to the message of the requesting turn, even when a later message in the session is newer', async () => {
    const f = await fixture();
    await f.repos.channelMappings.save(mapping('om_request', 'task_now', '2026-10-16T09:00:00.000Z'));
    await f.repos.channelMappings.save(mapping('om_queued', 'task_later', '2026-10-16T09:05:00.000Z'));
    await f.prepareTaskDelivery('s1', 'task_now', 'schedule_req');
    expect(JSON.parse((await f.repos.config.get('automation.delivery-target.schedule_req'))!)).toEqual({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_request', replyInThread: true });
    // 已有回报位置不覆盖；找不到这一轮的卡片时不写，交给 prepareDelivery 推断。
    await f.prepareTaskDelivery('s1', 'task_later', 'schedule_req');
    expect(JSON.parse((await f.repos.config.get('automation.delivery-target.schedule_req'))!).replyMessageId).toBe('om_request');
    await f.prepareTaskDelivery('s1', 'task_unknown', 'schedule_other');
    expect(await f.repos.config.get('automation.delivery-target.schedule_other')).toBeUndefined();
  });

  it('attaches a schedule created from the dashboard or CLI to the latest message of a private chat', async () => {
    const f = await fixture();
    f.runtime.getSession.mockResolvedValue({ ...f.session, sourceId: 'cli_a:oc_p2p:p2p' });
    const card = (id: string, createdAt: string, extra = {}) => f.repos.channelMappings.save({ id: `lark-card:cli_a:${id}`, channel: 'lark-card:cli_a', externalId: id, sessionId: 's1', createdAt,
      extra: JSON.stringify({ app_id: 'cli_a', chat_id: 'oc_p2p', chat_type: 'p2p', ...extra }) });
    await card('om_first', '2026-10-16T09:00:00.000Z');
    await card('om_latest', '2026-10-16T10:00:00.000Z');
    // 群卡片缺回复位置时仍不猜。
    await card('om_group', '2026-10-16T11:00:00.000Z', { chat_type: 'group' });
    await f.prepareDelivery('s1', 'schedule_cli');
    expect(JSON.parse((await f.repos.config.get('automation.delivery-target.schedule_cli'))!)).toEqual({ appId: 'cli_a', chatId: 'oc_p2p', replyMessageId: 'om_latest', replyInThread: false });
  });

  it('reports to the requesting message in private chats, whose card records carry no reply_message_id', async () => {
    const f = await fixture();
    f.runtime.getSession.mockResolvedValue({ ...f.session, sourceId: 'cli_a:oc_p2p:p2p' });
    await f.repos.channelMappings.save({ id: 'lark-card:cli_a:om_p2p_request', channel: 'lark-card:cli_a', externalId: 'om_p2p_request', sessionId: 's1', createdAt: '2026-10-16T09:00:00.000Z',
      extra: JSON.stringify({ app_id: 'cli_a', chat_id: 'oc_p2p', chat_type: 'p2p', runtime_task_id: 'task_now' }) });
    await f.prepareTaskDelivery('s1', 'task_now', 'schedule_req');
    expect(JSON.parse((await f.repos.config.get('automation.delivery-target.schedule_req'))!)).toEqual({ appId: 'cli_a', chatId: 'oc_p2p', replyMessageId: 'om_p2p_request', replyInThread: false });
    // createSchedule 接着调的通用 prepareDelivery 认这个位置，不再报找不到回报位置。
    await expect(f.prepareDelivery('s1', 'schedule_req')).resolves.toBeUndefined();
    await f.sendScheduleRequest({ ...schedule, sessionId: 's1' });
    expect(f.client.reply.mock.calls[0]![0]).toMatchObject({ messageId: 'om_p2p_request' });
    expect(JSON.stringify((f.client.reply.mock.calls[0]![0] as any).elements)).toContain('**发到哪**：本会话');
  });

  it('posts a confirmation card with an enable button to the frozen target', async () => {
    const f = await fixture();
    await expect(f.sendScheduleRequest(schedule)).rejects.toMatchObject({ code: 'AUTOMATION_DESTINATION_MISSING' });
    await f.repos.config.set('automation.delivery-target.schedule_req', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_request', replyInThread: true }));
    await f.sendScheduleRequest(schedule);
    expect(f.client.reply).toHaveBeenCalledTimes(1);
    const sent = f.client.reply.mock.calls[0]![0] as any;
    expect(sent).toMatchObject({ messageId: 'om_request', replyInThread: true, statusLabel: '未启用' });
    expect(JSON.stringify(sent.elements)).toContain('**做什么**：看看这个话题有没有排查结论');
    expect(JSON.stringify(sent.elements)).toContain('**什么时候**：每 15 分钟');
    expect(JSON.stringify(sent.elements)).toContain('**发到哪**：[打开计划回报话题](https://example.test/messages/om_request)');
    const button = sent.elements.find((element: any) => element.element_id === 'schedule_request_toggle');
    expect(button.text.content).toBe('确认启用');
    expect(await f.repos.config.get('lark.schedule_confirmation.cli_a.om_result')).toBe(schedule.id);
    expect(button.behaviors[0].value).toEqual({ dutydeck_schedule_enable: 'schedule_req', card: 'request', revision: schedule.revision, delivery: expect.stringMatching(/^[a-f0-9]{64}$/), targetLinkShown: true });
    expect(JSON.stringify(sent.elements)).not.toContain('**直到**');
  });

  it('shows the completion condition and deadline on the confirmation card', async () => {
    const f = await fixture();
    await f.repos.config.set('automation.delivery-target.schedule_req', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_request', replyInThread: true }));
    await f.sendScheduleRequest({ ...schedule, completionCondition: 'PR 已合并', deadlineAt: '2026-12-01T10:00:00.000Z' });
    const elements = JSON.stringify((f.client.reply.mock.calls[0]![0] as any).elements);
    expect(elements).toContain('**直到**：PR 已合并（达成后自动停用）');
    expect(elements).toContain('**截止**：2026/12/1 18:00:00（到点仍未完成就停用并告知）');
  });
});


it('freezes an explicit busy message origin and rejects cross-chat or conflicting targets', async () => {
  const f = await fixture();
  const origin = { appId: 'cli_a', chatId: 'oc_chat', messageId: 'om_busy_now', replyInThread: false };
  await f.prepareMessageDelivery('s1', origin, 'busy_schedule');
  expect(JSON.parse((await f.repos.config.get('automation.delivery-target.busy_schedule'))!)).toEqual({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_busy_now', replyInThread: false });
  await expect(f.prepareMessageDelivery('s1', { ...origin, chatId: 'oc_other' }, 'wrong_chat')).rejects.toMatchObject({ code: 'AUTOMATION_DESTINATION_MISSING' });
  await expect(f.prepareMessageDelivery('s1', { ...origin, messageId: 'om_changed' }, 'busy_schedule')).rejects.toMatchObject({ code: 'AUTOMATION_DESTINATION_CHANGED' });
});

it('delivers an independent execution to its frozen origin and rejects revoked origin authority', async () => {
  const f = await fixture();
  const result = f.settleTask('completed', 'independent result');
  const raw = JSON.parse((await f.repos.config.get('session_automation/occurrence/occ1'))!);
  await f.repos.config.set('session_automation/occurrence/occ1', JSON.stringify({ ...raw, sessionId: 'origin', executionSessionId: 's1' }));
  f.session.id = 'origin';
  await f.repos.config.set('automation.delivery-target.automation1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
  await f.deliver('origin', result, 'occ1', 'automation1');
  expect(f.client.reply).toHaveBeenCalledOnce();
  await f.setBot({ allowedUsers: [{ openId: 'ou_other', name: 'Other' }] });
  await expect(f.deliver('origin', result, 'occ1', 'automation1')).rejects.toMatchObject({ code: 'AUTOMATION_DELIVERY_REVOKED' });
  expect(f.client.reply).toHaveBeenCalledOnce();
});

it('posts a Chinese overdue reminder with the reason to the frozen topic, once per run key, and skips non-Lark sessions', async () => {
  const f = await fixture();
  const schedule: any = { id: 'sch_slow', sessionId: 's1', name: '每日部署', timezone: 'Asia/Shanghai', actorId: 'ou_alice' };
  const notice = { occurrenceId: 'occ_stuck', scheduledForUtc: '2026-10-28T16:00:00.000Z', reason: '任务一直在排队，还没开始' };
  await expect(f.onScheduleOverdue(schedule, notice)).rejects.toMatchObject({ code: 'AUTOMATION_DESTINATION_MISSING' });
  expect(f.client.reply).not.toHaveBeenCalled();

  await f.repos.config.set('automation.delivery-target.sch_slow', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
  await f.onScheduleOverdue(schedule, notice);
  expect(f.client.reply).toHaveBeenCalledOnce();
  const sent = f.client.reply.mock.calls[0]![0] as any;
  expect(sent).toMatchObject({ messageId: 'om_original', taskName: '每日部署' });
  const text = JSON.stringify(sent.elements);
  expect(text).toContain('定时计划『每日部署』2026/10/29 00:00:00 的那次触发超过一个周期还没结束：任务一直在排队，还没开始');
  expect(text).toContain('不会再生成新的触发');

  f.session.source = 'web';
  expect(await f.onScheduleOverdue(schedule, notice)).toBe('not_requested');
  expect(f.client.reply).toHaveBeenCalledOnce();
});

it('does not mistake a failed platform lookup for lost access when a personal schedule is checked', async () => {
  const f = await fixture();
  await f.setBot({ allowedUsers: [], allowedEmails: ['bob@example.com'] });
  expect(await f.authorize('s1', 'ou_bob')).toBe(false);
  expect(f.groups.authorize).toHaveBeenLastCalledWith('cli_a', 'oc_chat', 'ou_bob', 'turn.append', 's1', expect.objectContaining({ propagateRefreshErrors: true }));
  f.client.getUserEmails.mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  await expect(f.authorize('s1', 'ou_bob')).rejects.toThrow('timeout');
  expect(await f.authorizeActor({ appId: 'cli_a', chatId: 'oc_chat', chatType: 'group' }, 'ou_bob')).toBe(false);
});

it('says a run did not finish when it already stopped to wait for a person', async () => {
  const f = await fixture();
  const schedule: any = { id: 'sch_slow', sessionId: 's1', name: '每日部署', timezone: 'Asia/Shanghai', actorId: 'ou_alice' };
  await f.repos.config.set('automation.delivery-target.sch_slow', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
  await f.onScheduleOverdue(schedule, { occurrenceId: 'occ_blocked', scheduledForUtc: '2026-10-28T16:00:00.000Z', reason: '这一轮结果未知，等人确认处理', blocked: true });
  expect(JSON.stringify((f.client.reply.mock.calls[0]![0] as any).elements)).toContain('2026/10/29 00:00:00 的那次触发没跑成：这一轮结果未知，等人确认处理');
});

it('reconciles a persisted disabled notice receipt without another send and refuses missing evidence', async () => {
  const f = await fixture();
  const schedule: any = { id: 'notice', sessionId: 's1', name: 'Frozen name', actorId: 'ou_alice', disabledAt: '2026-10-26T00:00:00.000Z', disabledReason: 'Session is no longer active' };
  await f.repos.config.set('automation.delivery-target.notice', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
  expect(await f.reconcileDisabledNotification(schedule)).toBe(false);
  expect(f.client.reply).not.toHaveBeenCalled();
  const guard = vi.fn(async () => {});
  await f.onScheduleDisabled(schedule, schedule.disabledReason, guard);
  expect(guard).toHaveBeenCalled();
  expect(await f.reconcileDisabledNotification(schedule)).toBe(true);
  expect(f.client.reply).toHaveBeenCalledOnce();
  f.session.source = 'schedule';
  expect(await f.authorize('s1', installationOwnerTaskActor)).toBe(false);
  f.session.source = 'web';
  expect(await f.onScheduleDisabled(schedule, schedule.disabledReason)).toBe('not_requested');
});

describe('group-owned schedules and event waits', () => {
  const item = (messageId: string, createTime: number, patch: object = {}) => ({ messageId, chatId: 'oc_chat', rootId: 'om_root', threadId: 'omt_1', createTime: String(createTime), messageType: 'text', rawContent: JSON.stringify({ text: `内容 ${messageId}` }),
    sender: { id: 'ou_bob', idType: 'open_id', type: 'user' }, mentions: [], deleted: false, updated: false, ...patch });
  const source = { kind: 'reply' as const, appId: 'cli_a', chatId: 'oc_chat', rootMessageId: 'om_root' };

  it('requires current group membership even when the chat has no managed policy', async () => {
    const f = await fixture();
    const isMember = vi.fn(async () => true);
    Object.assign(f.groups, { isMember });
    await f.setBot({ allowedUsers: [] });
    expect(await f.authorizeGroup('s1', 'ou_bob')).toBe(true);
    isMember.mockResolvedValue(false);
    expect(await f.authorizeGroup('s1', 'ou_bob')).toBe(false);
    // 原来的个人计划检查不受影响。
    expect(await f.authorize('s1', 'ou_bob')).toBe(true);
    isMember.mockRejectedValue(new Error('平台暂时不可用'));
    await expect(f.authorizeGroup('s1', 'ou_bob')).rejects.toThrow('平台暂时不可用');
    await f.setBot({ listening: false });
    expect(await f.authorizeGroup('s1', 'ou_bob')).toBe(false);
  });

  it('asks the managed policy about the chat, not about who started the original task', async () => {
    const f = await fixture();
    f.groups.authorize.mockResolvedValue({ allowed: true } as never);
    expect(await f.authorizeGroup('s1', 'ou_bob')).toBe(true);
    expect(f.groups.authorize).toHaveBeenLastCalledWith('cli_a', 'oc_chat', 'ou_bob', 'turn.append', undefined, { installationOwner: false, propagateRefreshErrors: true });
  });

  it('backfills topic replies back to the starting point and says when it could not finish', async () => {
    const f = await fixture();
    const listChatMessages = vi.fn()
      .mockResolvedValueOnce({ items: [item('om_3', 3_000_000, { sender: { id: 'cli_a', type: 'app' } }), item('om_2', 2_000_000)], hasMore: true, pageToken: 'p2' })
      .mockResolvedValueOnce({ items: [item('om_1', 1_500_000, { deleted: true }), item('om_0', 500_000)], hasMore: true, pageToken: 'p3' });
    Object.assign(f.client, { listChatMessages, getMessage: vi.fn(async () => item('om_root', 1)) });
    const result = await f.waitSources.replies!(source, 1_000_000);
    expect(result.complete).toBe(true);
    expect(result.messages).toMatchObject([{ messageId: 'om_2', self: false, bot: false, senderOpenId: 'ou_bob', text: '内容 om_2', at: '1970-01-01T00:33:20.000Z' }, { messageId: 'om_3', self: true, bot: true }]);
    expect(listChatMessages.mock.calls[0]![0]).toMatchObject({ threadId: 'omt_1', order: 'desc' });

    listChatMessages.mockReset().mockImplementation(async () => ({ items: [item('om_9', 9_000_000)], hasMore: true, pageToken: `p${Math.random()}` }));
    expect((await f.waitSources.replies!(source, 1_000_000)).complete).toBe(false);
    expect(listChatMessages).toHaveBeenCalledTimes(5);
  });

  describe('reading a Lark task over real HTTP', () => {
    const path = '/open-apis/task/v2/tasks/guid-1?user_id_type=open_id';
    const servers: Server[] = [];
    afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } });
    /** 与真实接口一致：只认 GET，其他方法和路径返回 404。 */
    const setup = async (reply: () => { status?: number; body: unknown }) => {
      const f = await fixture();
      const requests: string[] = [];
      const guard = targetGuard(request => request.url!.startsWith('/open-apis/'));
      const server = createServer((request, response) => {
        if (!guard.accept(request, response)) return;
        request.resume();
        const json = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
        if (request.url!.includes('/tenant_access_token/')) return json(200, { code: 0, tenant_access_token: 'synthetic', expire: 7200 });
        requests.push(`${request.method} ${request.url}`);
        if (request.method !== 'GET' || request.url !== path) { response.writeHead(404); return void response.end('404 page not found'); }
        const { status = 200, body } = reply();
        json(status, body);
      });
      servers.push(server);
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      const env = { LARK_OPEN_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, LARK_API_RETRY_BASE_MS: '2' };
      const integration = createAutomationIntegration(f.repos, f.runtime as any, f.groups as any, { client: config => createLarkCardService(env, globalThis.fetch, config), log: { warn: vi.fn() } });
      return { read: integration.waitSources.larkTask!, requests };
    };

    it('uses GET, and only answers its creator, assignee or follower', async () => {
      const task = { summary: '评审', completed_at: '0', creator: { id: 'ou_creator', type: 'user' }, members: [{ id: 'ou_alice', type: 'user', role: 'assignee' }, { id: 'ou_follower', type: 'user', role: 'follower' }, { id: 'cli_a', type: 'app', role: 'assignee' }] };
      const { read, requests } = await setup(() => ({ body: { code: 0, data: { task } } }));
      for (const actor of ['ou_creator', 'ou_alice', 'ou_follower']) expect(await read('s1', 'guid-1', actor)).toEqual({ title: '评审' });
      expect(requests).toEqual(Array(3).fill(`GET ${path}`));
      task.completed_at = '1000';
      expect(await read('s1', 'guid-1', 'ou_alice')).toEqual({ title: '评审', completedAt: '1970-01-01T00:00:01.000Z' });
      for (const actor of ['ou_bob', 'cli_a', installationOwnerTaskActor, undefined]) {
        const error = await read('s1', 'guid-1', actor).then(() => undefined, failure => failure);
        expect(error).toMatchObject({ code: 'SCHEDULE_WAIT_LARK_TASK_FORBIDDEN' });
        expect(error.message).not.toContain('评审');
      }
    });

    it.each([200, 403])('explains in plain words that the bot cannot see the task, without retrying (HTTP %s)', async status => {
      const { read, requests } = await setup(() => ({ status, body: { code: 1470403, msg: 'bot lacks permission' } }));
      await expect(read('s1', 'guid-1', 'ou_alice')).rejects.toMatchObject({ code: 'SCHEDULE_WAIT_LARK_TASK_INVISIBLE', statusCode: 403, message: '机器人看不到这条飞书任务，或者任务不存在。请先把机器人加进这条任务，再重新设置' });
      expect(requests).toEqual([`GET ${path}`]);
    });

    it('leaves other platform errors retryable', async () => {
      const { read } = await setup(() => ({ status: 400, body: { code: 1470400, msg: 'invalid request' } }));
      await expect(read('s1', 'guid-1', 'ou_alice')).rejects.toMatchObject({ code: 'LARK_OPENAPI_ERROR' });
    });
  });

  it('judges whether someone may see a task like the task view: group members for group tasks, the owner for Web tasks', async () => {
    const f = await fixture();
    const isMember = vi.fn(async () => true);
    Object.assign(f.groups, { isMember });
    // 纳入管理的群：按「查看任务」判断，不要求能接着这个任务说话。
    f.groups.authorize.mockResolvedValue({ allowed: true } as never);
    expect(await f.canViewTask('s1', 'ou_bob')).toBe(true);
    expect(f.groups.authorize).toHaveBeenLastCalledWith('cli_a', 'oc_chat', 'ou_bob', 'task.view_result', 's1', { installationOwner: false, propagateRefreshErrors: true });
    f.groups.authorize.mockResolvedValue({ allowed: false } as never);
    expect(await f.canViewTask('s1', 'ou_alice')).toBe(false);
    // 没有纳入管理的群：机器人名单加群成员。
    f.groups.authorize.mockResolvedValue(undefined);
    expect(await f.canViewTask('s1', 'ou_alice')).toBe(true);
    expect(await f.canViewTask('s1', 'ou_bob')).toBe(false);
    isMember.mockResolvedValue(false);
    expect(await f.canViewTask('s1', 'ou_alice')).toBe(false);
    isMember.mockRejectedValue(new Error('平台暂时不可用'));
    await expect(f.canViewTask('s1', 'ou_alice')).rejects.toThrow('平台暂时不可用');
    f.session.source = 'web';
    expect(await f.canViewTask('s1', 'ou_alice')).toBe(false);
    expect(await f.canViewTask('s1', installationOwnerTaskActor)).toBe(true);
  });

  it('delivers the takeover notice although the executor is no longer allowed, and mentions real people only', async () => {
    const f = await fixture();
    const schedule = { id: 'schedule_g', sessionId: 's1', name: '巡检 <at id=all></at>', actorId: 'ou_gone', timezone: 'Asia/Shanghai', generation: 1 } as any;
    await f.repos.config.set('automation.delivery-target.schedule_g', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_request', replyInThread: true }));
    const text = `『${schedule.name}』改由负责人 {@ou_alice} 的身份执行`;
    await expect(f.onScheduleProblem(schedule, { occurrenceId: 'takeover_1', text })).rejects.toMatchObject({ code: 'AUTOMATION_DELIVERY_REVOKED' });
    await f.repos.config.set('session_automation/ownership/schedule_g', JSON.stringify({ version: 1, scheduleId: 'schedule_g', scope: 'group' }));
    await f.onScheduleProblem(schedule, { occurrenceId: 'takeover_1', text });
    const content = JSON.stringify((f.client.reply.mock.calls[0]![0] as any).elements);
    expect(content).toContain('<at id=ou_alice></at>');
    expect(content).not.toContain('<at id=all>');
  });

  it('shows what a wait is for, until when, and who a group schedule runs as', async () => {
    const f = await fixture();
    await f.repos.config.set('automation.delivery-target.schedule_w', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_request', replyInThread: true }));
    await f.sendScheduleRequest({ schemaVersion: 1, id: 'schedule_w', revision: 1, generation: 1, sessionId: 's1', name: '等回复', prompt: '按回复继续', trigger: { kind: 'at', localDateTime: '2026-12-02T18:00:00' }, timezone: 'Asia/Shanghai',
      dstPolicy: { gap: 'shift_forward', overlap: 'first' }, condition: { kind: 'always' }, enabled: false, createdAt: '', updatedAt: '',
      wait: { description: '{@ou_bob}在本话题回复', kind: 'reply', until: '2026-12-02T10:00:00.000Z', onTimeout: 'notify', repeat: false, maxFires: 1, fireCount: 0, state: 'draft' },
      ownership: { scope: 'group', responsibleId: 'ou_alice', accepted: false, identityRule: 'confirmer' } });
    const content = JSON.stringify((f.client.reply.mock.calls[0]![0] as any).elements);
    expect(content).toContain('**等什么**：<at id=ou_bob></at>在本话题回复');
    expect(content).toContain('**最多等到**：2026/12/2 18:00:00（没等到就只在这里说一声，不启动任务）');
    expect(content).toContain('**归属**：本群');
    expect(content).toContain('还没有亲自确认');
    expect(content).not.toContain('**什么时候**');
  });
});

it.each(rawFailures)('计划停用、逾期、没做成和 CI、PR 通知里的原始报错不进群，私聊照原文：%s', async raw => {
  for (const chatType of ['group', 'p2p']) {
    const f = await fixture();
    f.session.sourceId = `cli_a:oc_chat:${chatType}:thread:om_root`;
    const schedule: any = { id: 'sch_raw', sessionId: 's1', name: '每日部署', timezone: 'Asia/Shanghai', actorId: 'ou_alice', disabledAt: '2026-12-24T00:00:00.000Z', disabledReason: raw };
    for (const id of ['sch_raw', 'pr1']) await f.repos.config.set(`automation.delivery-target.${id}`, JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
    const sends: Array<[string, () => Promise<unknown>]> = [
      ['已停用', () => f.onScheduleDisabled(schedule, raw)],
      ['超过一个周期还没结束', () => f.onScheduleOverdue(schedule, { occurrenceId: 'o1', scheduledForUtc: '2026-12-24T00:00:00.000Z', reason: raw })],
      ['这次没跑起来', () => f.onScheduleProblem(schedule, { occurrenceId: 'o2', text: `定时计划『每日部署』这次没跑起来：${raw}。下次再跑。`, reason: raw })],
      ['开 PR 失败', () => f.notify('s1', 'pr1', { key: 'k1', title: '开 PR 失败', markdown: `开 PR 失败：${raw}`, raw: [{ text: raw, group: '没有开成，原因请联系管理员查看。' }], failed: true })]
    ];
    for (const [says, send] of sends) {
      f.client.reply.mockClear(); f.client.send.mockClear();
      await send();
      const sent = [...f.client.reply.mock.calls, ...f.client.send.mock.calls];
      expect(JSON.stringify(sent)).toContain(says);
      expect(leakedRaw(sent)).toEqual(chatType === 'group' ? [] : expect.arrayContaining(['/srv/private']));
    }
  }
});

it('计划连续等人决定时，第二次的说明照原样写出问题，但遮住凭据', async () => {
  const f = await fixture();
  const schedule: any = { id: 'sch_ask', sessionId: 's1', name: '每日部署', timezone: 'Asia/Shanghai', actorId: 'ou_alice' };
  await f.repos.config.set('automation.delivery-target.sch_ask', JSON.stringify({ appId: 'cli_a', chatId: 'oc_chat', replyMessageId: 'om_original', replyInThread: true }));
  await f.onScheduleProblem(schedule, { occurrenceId: 'o2', text: '定时计划『每日部署』已连续 2 次没做成：等你决定：是否启用 FEATURE_FLAG？构建见 https://ci.example.test/build?token=DEMO_PLACEHOLDER 。' });
  const sent = JSON.stringify([...f.client.reply.mock.calls, ...f.client.send.mock.calls]);
  expect(sent).toContain('是否启用 FEATURE_FLAG？');
  expect(sent).not.toContain('DEMO_PLACEHOLDER');
});
