import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { recordRiskDenial } from '@dutydeck/shared/secret-guard';
import { LarkRiskApprovals, readRiskApproval, riskApprovalKey, riskContinuationText, type RiskApproval } from './risk-approvals.js';
import { LarkGroupManager } from '../groups/management.js';
import { larkBotsConfigKey } from '../../bots/config.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { CoordinatorState } from './state.js';
import { withholdLarkNotice } from '../groups/external-withhold.js';
import { deliverableStatuses, externalGroup, externalGroups } from './colleague-input.test-helpers.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });
async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'risk-approval-'));
  const db = join(cwd, 'tasks.db');
  let repos = createRepositories(db);
  const appId = 'cli_example';
  const sessionId = 'ses_example';
  const actorId = 'ou_requester';
  const scopeId = 'thread:om_example';
  const event = { messageId: 'om_request', senderOpenId: actorId, chatId: 'oc_example', chatType: 'group', threadId: 'omt_example',
    senderType: 'user', messageType: 'text', content: '{"text":"Publish the reviewed changes"}' } as const;
  const session = { id: sessionId, sourceId: appId + ':' + event.chatId + ':group:' + scopeId, source: 'lark', state: 'running', cwd, agentId: 'example' };
  const config = { appId, defaultAgentId: 'example', highRiskAllowedUsers: [{ openId: 'ou_first', name: 'First' }],
    highRiskAllowedEmails: ['second@example.com'], highRiskPattern: 'publish', riskControlMode: 'enforced', listening: true } as StoredLarkConfig;
  const request = { sessionId, taskId: 'task_example', turnToken: 'example-turn', actorId, summary: 'Publish the reviewed changes', command: 'publish ' + 'x'.repeat(700) };
  recordRiskDenial(cwd, sessionId, { requestPrefix: 'dutydeck agent --turn ' + request.turnToken }, { tool_name: 'Bash', tool_input: { command: request.command } });
  const runtime = { getSession: async () => session, listSessions: async () => [session], riskContinuationReady: vi.fn(() => false) };
  const service = {
    getUserEmails: async (id: string) => id === 'ou_second' ? ['second@example.com'] : [],
    batchGetIdByEmail: async () => 'ou_second', getContactUser: async (id: string) => ({ name: id === actorId ? 'Requester' : 'Second' }),
    getMessageLink: async () => 'https://example.com/message', getChatPreflightInfo: async () => ({ name: 'Example group' }), replyText: vi.fn(),
    callOpenApi: vi.fn(async (_path: string, init: { method: string; body: Record<string,string> }) =>
      ({ data: { message_id: init.method === 'POST' ? 'om_card_' + init.body.receive_id : undefined } }))
  };
  const gate = vi.fn(async (_app: string, _chat: string, _actor: string, _action: string, _session: string, _options: { taskRequesterOpenId?: string }) => ({ allowed: true }));
  const log = { info: vi.fn(), warn: vi.fn() };
  const resume = vi.fn(async () => {});
  const { status, groupManager: groups } = externalGroups();
  await repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...config, appSecret: 'fixture', workspace: cwd, allowedUsers: [], allowedEmails: [] }]));
  const coordinator = () => new LarkRiskApprovals({ workflowOptions: { store: repos.config }, runtime, service, groupManager: { authorize: gate },
    cardMappings: repos.channelMappings, log } as unknown as CoordinatorState, resume,
    (place, key, text) => withholdLarkNotice({ store: repos.config, groups, client: () => service as any, log }, place, key, text));
  let approvals = coordinator();
  cleanup.push(async () => { repos.close(); await rm(cwd, { recursive: true, force: true }); });
  return { status, config, request, event, session, runtime, service, gate, log, resume, get repos() { return repos; },
    create: (changes = {}) => approvals.request({ ...request, ...changes }, config, event, scopeId),
    click: (id = 'ou_first', decision = 'approve', taskId = request.taskId) => approvals.decide(config, taskId, decision, id, { messageId: 'om_card_' + id }),
    record: () => readRiskApproval(repos.config, appId, request.taskId), reconcile: () => approvals.reconcile(config),
    restart() { repos.close(); repos = createRepositories(db); approvals = coordinator(); } };
}

it('requires an eligible Lark actor and the exact command denied in this attempt', async () => {
  const h = await fixture();
  h.session.source = 'web';
  await expect(h.create()).rejects.toMatchObject({ code: 'RISK_APPROVAL_UNAVAILABLE' });
  h.session.source = 'lark'; h.config.riskControlMode = 'guidance';
  await expect(h.create()).rejects.toMatchObject({ code: 'RISK_APPROVAL_UNAVAILABLE' });
  h.config.riskControlMode = 'enforced';
  h.config.highRiskAllowedUsers.push({ openId: h.request.actorId, name: 'Requester' });
  await expect(h.create()).rejects.toMatchObject({ code: 'RISK_ALREADY_ALLOWED' });
  h.config.highRiskAllowedUsers.pop();
  for (const changes of [{ turnToken: 'other-attempt' }, { command: 'publish other' }, { command: 'publish .env' }])
    await expect(h.create(changes)).rejects.toMatchObject({ code: 'RISK_REQUEST_INELIGIBLE' });
  expect(h.service.callOpenApi).not.toHaveBeenCalled();
  h.config.highRiskAllowedEmails = []; h.config.highRiskAllowedUsers = [];
  await expect(h.create()).rejects.toThrow('没有可送达的管理员');
  h.config.highRiskAllowedUsers = [{ openId: 'ou_first', name: 'First' }];
  h.service.callOpenApi.mockRejectedValue(new Error('unreachable'));
  await expect(h.create()).rejects.toThrow('没有可送达的管理员');
});

it('sends one private card per resolved recipient, persists approval before waiting, resumes once eligible', async () => {
  const h = await fixture();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 0, 15, 18, 7));
  for (const result of await Promise.all([h.create(), h.create()])) expect(result).toMatchObject({ pendingApproval: true, approvers: ['First', 'Second'] });
  expect(h.service.callOpenApi.mock.calls.map(([path, init]) => [path, init.body.receive_id])).toEqual(['ou_first','ou_second'].map(id => ['/open-apis/im/v1/messages?receive_id_type=open_id', id]));
  const card = JSON.parse(h.service.callOpenApi.mock.calls[0]![1].body.content);
  expect(card.header.title.content).toBe('高危操作待批准');
  const text = JSON.stringify(card.body);
  for (const part of ['Requester', 'Example group', 'https://example.com/message', h.request.summary, '…', '有效至']) expect(text).toContain(part);
  expect(text).toContain('有效至：01-16 18:07');
  expect(text).not.toContain(h.request.command);
  expect(card.body.elements.filter((e: any) => e.tag === 'button').map((e: any) => [e.text.content,e.type])).toEqual([['批准本次','primary'],['拒绝','default']]);
  h.restart();
  expect(await h.click('ou_other')).toMatchObject({ content: '你没有批准高危操作的权限' });
  h.gate.mockResolvedValueOnce({ allowed: false });
  expect(await h.click()).toMatchObject({ content: '你没有批准高危操作的权限' });
  expect((await h.record())?.status).toBe('pending');
  await Promise.all([h.click(), h.click('ou_second','reject')]);
  expect(await h.record()).toMatchObject({ status: 'approved', decision: { actor: 'ou_first', approved: true }, waiting: true });
  expect(h.service.callOpenApi.mock.calls.filter(([,init]) => init.method === 'PATCH' && init.body.content.includes('等会话里的后台任务结束后继续'))).toHaveLength(2);
  h.restart(); await h.reconcile();
  expect(h.resume).not.toHaveBeenCalled();
  h.runtime.riskContinuationReady.mockReturnValue(true);
  await h.reconcile();
  expect(h.resume).toHaveBeenCalledOnce();
  const approvedCard = JSON.parse(h.service.callOpenApi.mock.calls.at(-1)![1].body.content);
  expect(approvedCard.header.title.content).toBe('已批准 · First · 01-15 18:07');
  expect(approvedCard.body.elements).toEqual([]);
  const record = (await h.record())!;
  expect(record).toMatchObject({ event: h.event, actorId: h.request.actorId, sessionId: h.request.sessionId, taskId: h.request.taskId });
  expect(riskContinuationText(record)).toBe('管理员 First 已批准本次请求中的高危操作（Publish the reviewed changes）。继续完成原请求；本轮的高危命令已放行。');
});

it.each(['reject','expire-pending','expire-waiting','stopped','archived','replaced'])('closes %s in the original topic without submitting a turn', async kind => {
  const h = await fixture();
  await h.create();
  if (kind === 'reject') {
    await h.click('ou_second','reject'); await h.reconcile();
    expect(h.service.replyText).toHaveBeenCalledTimes(1);
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: h.event.messageId, replyInThread: true,
      text: expect.stringContaining('管理员拒绝了本次高危操作：' + h.request.summary) }));
  } else {
    if (kind !== 'expire-pending') await h.click();
    if (kind.startsWith('expire')) vi.spyOn(Date, 'now').mockReturnValueOnce((await h.record())!.expiresAt + 1);
    else if (kind === 'stopped') h.session.state = 'stopped';
    else if (kind === 'archived') Object.assign(h.session, { archivedAt: new Date().toISOString() });
    else h.session.id = 'ses_replacement';
    if (kind === 'expire-pending') await h.click(); else await h.reconcile();
  }
  expect(h.service.callOpenApi.mock.calls.at(-1)![1].body.content).toContain(kind === 'reject' ? '已拒绝 · Second' : kind.startsWith('expire') ? '已过期，请重新发起' : '原会话已结束，请重新发起');
  expect(h.resume).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

it('binds the persisted grant to the original continuation attempt across reopen and revokes it at settlement', async () => {
  const h = await fixture(); await h.create(); await h.click();
  const record = (await h.record())!;
  const base = { enabled: true, authorized: false, pattern: 'publish', approvalRequestId: record.taskId };
  const active = { taskId: record.continuationTaskId, attemptId: 'attempt_example', actorId: record.actorId, token: 'example-turn', command: 'dutydeck', url: 'http://localhost/example' };
  const task = { sessionId: record.sessionId, status: 'running' };
  const accepted = { task, request: { actor: { kind: 'channel', id: active.actorId, appId: record.appId }, key: 'lark:example', prompt: riskContinuationText(record) },
    input: { executionContext: { riskPolicy: base } } };
  const manager = async () => {
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, appSecret: 'fixture' }]));
    return new LarkGroupManager({ ...h.repos, sessions: { get: async () => h.session, list: async () => [h.session] }, execution: {
      getAcceptedTask: () => accepted, getTaskExecution: () => ({ task, currentAttempt: { attemptId: active.attemptId, state: 'active', submissionState: 'intent_recorded', number: 1 } })
    } } as any);
  };
  let group = await manager();
  expect(await group.riskPolicy(record.sessionId, base, active)).toMatchObject({ authorized: false, approvedAttempt: active.token });
  expect(await h.record()).toMatchObject({ status: 'started', startedAttempt: active.attemptId });
  h.restart(); group = await manager();
  expect((await group.riskPolicy(record.sessionId, base, active))?.approvedAttempt).toBe(active.token);
  for (const change of [{ taskId: 'queued_task' }, { attemptId: 'later_attempt' }, { actorId: 'ou_other' }])
    expect((await group.riskPolicy(record.sessionId, base, { ...active, ...change }))?.approvedAttempt).toBeUndefined();
  task.status = 'completed';
  expect((await group.riskPolicy(record.sessionId, base, active))?.approvedAttempt).toBeUndefined();
  expect((await group.riskPolicy(record.sessionId, { ...base, approvedAttempt: active.token }))?.approvedAttempt).toBeUndefined();
});

it('filters private delivery by the original requester and rechecks own-runs permission when clicked', async () => {
  const h = await fixture();
  let groupWide = 'ou_second';
  h.gate.mockImplementation(async (_app, _chat, actor, _action, _session, options) =>
    ({ allowed: actor === groupWide || actor === (options?.taskRequesterOpenId ?? 'ou_first') }));
  expect(await h.create()).toMatchObject({ approvers: ['Second'] });
  expect(h.service.callOpenApi.mock.calls.map(([, init]) => init.body.receive_id)).toEqual(['ou_second']);
  for (const actor of ['ou_first', 'ou_second']) expect(h.gate).toHaveBeenCalledWith(h.config.appId, h.event.chatId, actor,
    'high_risk.execute', h.session.id, { taskRequesterOpenId: h.request.actorId });
  groupWide = '';
  expect(await h.click('ou_second')).toMatchObject({ content: '你没有批准高危操作的权限' });
  expect((await h.record())?.status).toBe('pending');
  await expect(h.create({ taskId: 'task_other' })).rejects.toThrow('没有可送达的管理员');
  expect(h.service.callOpenApi).toHaveBeenCalledTimes(1);
});

it('isolates broken records and abandons an undeliverable rejection notice after five attempts across restart', async () => {
  const h = await fixture();
  await h.create();
  h.service.replyText.mockRejectedValue(new Error('original message unavailable'));
  await h.click('ou_first', 'reject');
  expect((await h.record())?.rejectionNoticeFailures).toBe(1);
  await h.create({ taskId: 'task_later' });
  await h.click('ou_second', 'approve', 'task_later');
  h.runtime.riskContinuationReady.mockReturnValue(true);
  h.restart();
  const badKey = riskApprovalKey(h.config.appId, '000_bad');
  await h.repos.config.set(badKey, '{');
  await h.reconcile();
  expect(h.resume).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task_later' }), h.config);
  expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ key: badKey }), '单条高危审批记录对账失败');
  for (let i = 0; i < 5; i++) await h.reconcile();
  h.restart();
  await h.reconcile();
  expect(await h.record()).toMatchObject({ status: 'rejected', rejectionNoticeAbandoned: true, rejectionNoticeFailures: 5 });
  expect(h.service.replyText).toHaveBeenCalledTimes(5);
  expect(h.log.warn).toHaveBeenCalledWith(expect.objectContaining({ taskId: h.request.taskId, attempts: 5 }), '高危操作拒绝通知已放弃');
});

it('finishes failed delivery after reopening between the last recipient save and the terminal status save', async () => {
  const h = await fixture();
  h.service.callOpenApi.mockRejectedValue(new Error('recipient unavailable'));
  const store = h.repos.config;
  const save = store.compareAndSet!.bind(store);
  vi.spyOn(store, 'compareAndSet').mockImplementation(async (key, old, next) => {
    if (JSON.parse(next).status === 'undeliverable') throw new Error('simulated shutdown');
    return save(key, old, next);
  });
  await expect(h.create()).rejects.toThrow('simulated shutdown');
  expect(await h.record()).toMatchObject({ status: 'pending', recipients: [{ attempted: true }, { attempted: true }] });
  h.restart();
  expect(await h.reconcile()).toBe(0);
  expect((await h.record())?.status).toBe('undeliverable');
  await expect(h.create()).rejects.toThrow('没有可送达的管理员');
  expect(h.service.callOpenApi).toHaveBeenCalledTimes(2);
  expect(h.resume).not.toHaveBeenCalled();
});

type U2AttemptShape = { state: 'preparing' | 'active'; submissionState: 'not_submitted' | 'intent_recorded' | 'acknowledged' | 'legacy_unknown' };

/**
 * create + click leaves the record approved; the harness then persists the exact
 * post-started shape (the approved→started CAS in riskPolicy runs at turn-runner.ts:102,
 * before markSubmissionPending) with a controllable current Attempt projection.
 */
async function u2Harness(attempt: U2AttemptShape) {
  const h = await fixture();
  await h.create();
  await h.click();
  const record = (await h.record())!;
  const base = { enabled: true, authorized: false, pattern: 'publish', approvalRequestId: record.taskId };
  const active = { taskId: record.continuationTaskId, attemptId: 'attempt_example', actorId: record.actorId,
    token: 'example-turn', command: 'dutydeck', url: 'http://localhost/example' };
  const task = { sessionId: record.sessionId, status: 'running' };
  const currentAttempt = { attemptId: active.attemptId, number: 1, ...attempt };
  const accepted = { task, request: { actor: { kind: 'channel', id: active.actorId, appId: record.appId },
    key: 'lark:example', prompt: riskContinuationText(record) }, input: { executionContext: { riskPolicy: base } } };
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, appSecret: 'fixture' }]));
  const group = new LarkGroupManager({ ...h.repos, sessions: { get: async () => h.session, list: async () => [h.session] },
    execution: { getAcceptedTask: () => accepted, getTaskExecution: () => ({ task, currentAttempt }) } } as any);
  const key = riskApprovalKey(h.config.appId, record.taskId);
  const rewrite = async (patch: Partial<RiskApproval> | ((r: RiskApproval) => RiskApproval)) => {
    const current = (await h.record())!;
    const next = typeof patch === 'function' ? patch(current) : { ...current, ...patch };
    await h.repos.config.set(key, JSON.stringify(next));
    return next;
  };
  await rewrite(r => ({ ...r, status: 'started', waiting: false, startedAttempt: active.attemptId }));
  return { h, group, active, base, rewrite, record: () => h.record() };
}

const u2Matrix = [
  { id: '1', title: 'preparing/not_submitted 且已过期：started→expired CAS，policy 无 approvedAttempt',
    attempt: { state: 'preparing', submissionState: 'not_submitted' }, expired: true, kind: 'expire' },
  { id: '2', title: 'preparing/not_submitted 未过期：同形状正常签发 grant',
    attempt: { state: 'preparing', submissionState: 'not_submitted' }, expired: false, kind: 'grant' },
  { id: '3', title: 'active/intent_recorded 已过期：已提交，放行',
    attempt: { state: 'active', submissionState: 'intent_recorded' }, expired: true, kind: 'grant' },
  { id: '4a', title: 'active/acknowledged 已过期：结果未知语义，放行',
    attempt: { state: 'active', submissionState: 'acknowledged' }, expired: true, kind: 'grant' },
  { id: '4b', title: 'active/legacy_unknown 已过期：结果未知语义，放行',
    attempt: { state: 'active', submissionState: 'legacy_unknown' }, expired: true, kind: 'grant' },
  { id: '5', title: 'preparing/intent_recorded 已过期：提交意图已记录，不撤',
    attempt: { state: 'preparing', submissionState: 'intent_recorded' }, expired: true, kind: 'grant' },
  { id: '6', title: 'active/not_submitted 异常形状：拒发 grant 但不写 expired',
    attempt: { state: 'active', submissionState: 'not_submitted' }, expired: true, kind: 'reject' },
  { id: '7', title: 'started→expired CAS 首次竞争失败：递归重读重判并保留并发新状态',
    attempt: { state: 'preparing', submissionState: 'not_submitted' }, expired: true, kind: 'race' },
  { id: '8', title: '重复 riskPolicy 与重复批准回调幂等：expired 后不再 grant、记录不回退',
    attempt: { state: 'preparing', submissionState: 'not_submitted' }, expired: true, kind: 'repeat' },
  { id: '9', title: '撤权后 h.reconcile() 把 rendered=started 的卡 PATCH 为 expired 文案',
    attempt: { state: 'preparing', submissionState: 'not_submitted' }, expired: true, kind: 'reconcile' }
] as const;

it.each(u2Matrix)('U2 九行矩阵行 $id — $title', async row => {
  const ctx = await u2Harness(row.attempt as U2AttemptShape);
  const { h, group, active, base } = ctx;
  await ctx.rewrite(r => ({ ...r, expiresAt: row.expired ? Date.now() - 10_000 : Date.now() + 86_400_000 }));

  if (row.kind === 'grant') {
    const policy = await group.riskPolicy(h.session.id, base, active);
    expect(policy).toMatchObject({ authorized: false, approvedAttempt: active.token });
    expect(await ctx.record()).toMatchObject({ status: 'started', startedAttempt: active.attemptId });
    return;
  }
  if (row.kind === 'expire') {
    const policy = await group.riskPolicy(h.session.id, base, active);
    expect(policy?.approvedAttempt).toBeUndefined();
    expect(await ctx.record()).toMatchObject({ status: 'expired', startedAttempt: active.attemptId });
    return;
  }
  if (row.kind === 'reject') {
    const policy = await group.riskPolicy(h.session.id, base, active);
    expect(policy?.approvedAttempt).toBeUndefined();
    expect(await ctx.record()).toMatchObject({ status: 'started', startedAttempt: active.attemptId });
    return;
  }
  if (row.kind === 'race') {
    const store = h.repos.config;
    const realCas = store.compareAndSet!.bind(store);
    let firstExpiredCas = true;
    const casSpy = vi.spyOn(store, 'compareAndSet').mockImplementation(async (key, expected, next) => {
      const nextRecord = JSON.parse(next) as RiskApproval;
      if (nextRecord.status === 'expired' && firstExpiredCas) {
        firstExpiredCas = false;
        // The concurrent reconcile save (risk-approvals.ts:199) advances recipients[].rendered first.
        const raced = JSON.parse(expected!) as RiskApproval;
        const updated = { ...raced, recipients: raced.recipients.map(user => ({ ...user, rendered: 'started' })) };
        await realCas(key, expected, JSON.stringify(updated));
        return false; // our started→expired CAS loses the race
      }
      return realCas(key, expected, next);
    });
    const policy = await group.riskPolicy(h.session.id, base, active);
    expect(policy?.approvedAttempt).toBeUndefined();
    const persisted = await ctx.record();
    expect(persisted?.status).toBe('expired');
    expect(persisted?.recipients.map(user => user.rendered)).toEqual(['started', 'started']);
    const expiredCasCalls = casSpy.mock.calls.filter(call => (JSON.parse(call[2]) as RiskApproval).status === 'expired');
    expect(expiredCasCalls).toHaveLength(2);
    return;
  }
  if (row.kind === 'repeat') {
    const firstPolicy = await group.riskPolicy(h.session.id, base, active);
    expect(firstPolicy?.approvedAttempt).toBeUndefined();
    expect(await ctx.record()).toMatchObject({ status: 'expired' });
    const secondPolicy = await group.riskPolicy(h.session.id, base, active);
    expect(secondPolicy?.approvedAttempt).toBeUndefined();
    const clickAgain = await h.click();
    expect(clickAgain).toMatchObject({ type: 'info', content: '已过期，请重新发起' });
    expect(await ctx.record()).toMatchObject({ status: 'expired', startedAttempt: active.attemptId });
    return;
  }
  // row 9: reconcile drives the card PATCH to the existing expired copy.
  await ctx.rewrite(r => ({ ...r, recipients: r.recipients.map(user => ({ ...user, rendered: 'started' })) }));
  const policy = await group.riskPolicy(h.session.id, base, active);
  expect(policy?.approvedAttempt).toBeUndefined();
  expect(await ctx.record()).toMatchObject({ status: 'expired' });
  const patchesBefore = h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'PATCH').length;
  expect(await h.reconcile()).toBe(0);
  const expiredPatches = h.service.callOpenApi.mock.calls.slice(patchesBefore)
    .filter(([, init]) => init.method === 'PATCH' && init.body.content.includes('已过期，请重新发起'));
  expect(expiredPatches).toHaveLength(2);
  for (const [path, init] of expiredPatches) {
    expect(path).toContain('/open-apis/im/v1/messages/om_card_');
    expect(JSON.parse(init.body.content).header.title.content).toBe('已过期，请重新发起');
  }
});

it('treats expiresAt exactly equal to Date.now() as expired (inclusive <=)', async () => {
  const ctx = await u2Harness({ state: 'preparing', submissionState: 'not_submitted' });
  const fixedNow = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
  await ctx.rewrite(r => ({ ...r, expiresAt: fixedNow }));
  const policy = await ctx.group.riskPolicy(ctx.h.session.id, ctx.base, ctx.active);
  expect(policy?.approvedAttempt).toBeUndefined();
  expect(await ctx.record()).toMatchObject({ status: 'expired' });
});

// 每行只让记录上的一项身份与本次续跑不符，其余全部匹配，确保调用真正走到对应的身份守卫；
// 守卫缺失时会落进过期分支把记录翻成 expired。对照行全部匹配，证明同一形状确实会被翻成 expired。
it.each([
  { dimension: 'task', patch: { continuationTaskId: 'task_other' } },
  { dimension: 'actor', patch: { actorId: 'ou_other' } },
  { dimension: 'session', patch: { sessionId: 'ses_other' } },
  { dimension: 'runId', patch: { runId: 'run_other' } },
  { dimension: 'none (control)', patch: {} }
] as const)('expires an approval only when every identity matches (differs: $dimension)', async ({ dimension, patch }) => {
  const ctx = await u2Harness({ state: 'preparing', submissionState: 'not_submitted' });
  const { h, group, active, base } = ctx;
  const before = await ctx.rewrite(r => ({ ...r, ...patch, expiresAt: Date.now() - 10_000 }));
  expect((await group.riskPolicy(h.session.id, base, active))?.approvedAttempt).toBeUndefined();
  if (dimension === 'none (control)') expect(await ctx.record()).toMatchObject({ status: 'expired' });
  else expect(await ctx.record()).toEqual(before);
});

it('withholds the rejection notice from a denied external group and tells the requester once without the command', async () => {
  const h = await fixture();
  await h.create();
  h.status.mockResolvedValue(externalGroup);
  const cards = h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'POST').length;
  await h.click('ou_first', 'reject');
  const told = () => h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'POST').slice(cards).map(([, init]) => init.body);
  await vi.waitFor(() => expect(told()).toHaveLength(1));
  await h.reconcile(); h.restart(); await h.reconcile();
  expect(h.service.replyText).not.toHaveBeenCalled();
  expect(told()).toHaveLength(1);
  expect(told()[0]).toMatchObject({ receive_id: 'ou_requester', content: expect.stringContaining('管理员拒绝了本次高危操作') });
  expect(told()[0]!.content).not.toMatch(/publish|Publish/);
});

it('retries a withheld rejection notice that could not be delivered yet, and still never posts it to the group', async () => {
  const h = await fixture();
  await h.create();
  h.status.mockResolvedValue(externalGroup);
  h.service.callOpenApi.mockImplementation(async (_path, init) => { if (init.body.receive_id === 'ou_requester') throw new Error('network down'); return { data: { message_id: undefined } }; });
  await h.click('ou_first', 'reject');
  for (let i = 0; i < 8; i++) await h.reconcile();
  const attempts = h.service.callOpenApi.mock.calls.filter(([, init]) => init.body.receive_id === 'ou_requester').length;
  expect(attempts).toBeGreaterThan(1);
  expect(attempts).toBeLessThanOrEqual(5);
  expect(h.service.replyText).not.toHaveBeenCalled();
});

it.each(deliverableStatuses)('%s: posts the rejection notice to the group as usual', async (_name, status) => {
  const h = await fixture();
  await h.create();
  h.status.mockImplementation(status);
  await h.click('ou_first', 'reject');
  await vi.waitFor(() => expect(h.service.replyText).toHaveBeenCalledTimes(1));
  expect(h.service.replyText.mock.calls[0]![0].text).toBe('<at user_id="ou_requester"></at> 管理员拒绝了本次高危操作：Publish the reviewed changes');
});
