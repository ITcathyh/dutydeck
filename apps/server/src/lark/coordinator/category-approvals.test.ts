import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { approvalRuleSchema, type ApprovalRule } from '@dutydeck/shared';
import type { z } from 'zod';
import { LarkRiskApprovals, readRiskApproval, riskContinuationText, type RiskApproval } from './risk-approvals.js';
import { LarkServiceError } from '../api/client.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { CoordinatorState } from './state.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });

const rule = (changes: Partial<z.input<typeof approvalRuleSchema>> = {}): ApprovalRule => approvalRuleSchema.parse({ id: 'delete-records', category: { id: 'delete-records', name: '删除记录' },
  commands: ['recordctl delete'], approvers: { users: [{ openId: 'ou_first', name: 'First' }, { openId: 'ou_second', name: 'Second' }] }, timeoutMinutes: 30, ...changes });

async function fixture(rules = [rule()]) {
  const cwd = await mkdtemp(join(tmpdir(), 'category-approval-'));
  const db = join(cwd, 'tasks.db');
  let repos = createRepositories(db);
  const appId = 'cli_example', sessionId = 'ses_example', actorId = 'ou_requester', scopeId = 'thread:om_example';
  const event = { messageId: 'om_request', senderOpenId: actorId, chatId: 'oc_example', chatType: 'group', threadId: 'omt_example', senderType: 'user', messageType: 'text', content: '{"text":"clean up"}' } as const;
  const session = { id: sessionId, sourceId: `${appId}:${event.chatId}:group:${scopeId}`, source: 'lark', state: 'idle', cwd, agentId: 'example' };
  // 类别确认不依赖风险管控：全程保持关闭。
  const config = { appId, defaultAgentId: 'example', highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: '', riskControlMode: 'off', listening: true, approvalRules: rules } as unknown as StoredLarkConfig;
  const accepted = new Map<string, any>(), steering: unknown[] = [];
  const getSessionExecutions = vi.fn(() => steering);
  const runtime: Record<string, unknown> = { getSession: async () => session, listSessions: async () => [session], getAcceptedTask: (id: string) => accepted.get(id), getSessionExecutions, cancelQueued: vi.fn() };
  /** 一条飞书消息和它派发的任务，写法与真实收件记录、执行账本一致。 */
  const turn = async (taskId: string, messageId: string, openId = actorId, change: Record<string, unknown> = {}) => {
    accepted.set(taskId, { task: { id: taskId, sessionId }, request: { namespace: 'runtime', key: `lark:${appId}:${messageId}:1`, actor: { kind: 'channel', appId, id: openId } } });
    await repos.config.set(`lark.inbox.${appId}.${messageId}`, JSON.stringify({ appId, event: { ...event, messageId, senderOpenId: openId, ...change } }));
  };
  /** openId 在 target 那一轮中途插话。 */
  const interject = async (openId: string, target = 'task_example', change: Record<string, unknown> = {}, state = 'delivered') => {
    const id = `${openId}_${steering.length}`;
    await turn(`task_${id}`, `om_${id}`, openId, change); steering.push({ steering: { taskId: `task_${id}`, state, target: { taskId: target, attemptId: 'attempt-1' } } });
  };
  const service = { getUserEmails: async () => [], getContactUser: async (id: string) => ({ name: id === actorId ? 'Requester' : id }), getMessageLink: async () => 'https://example.com/message',
    getChatPreflightInfo: async () => ({ name: 'Example group' }), replyText: vi.fn(async (_input: { text: string }) => ({})),
    callOpenApi: vi.fn(async (_path: string, init: { method: string; body: Record<string, string> }) => ({ data: { message_id: init.method === 'POST' ? 'om_card_' + init.body.receive_id : undefined } })) };
  const roles: Record<string, string[]> = {};
  const groupManager = { authorize: vi.fn(async () => ({ allowed: true })), approverOpenIds: vi.fn(async (_app: string, _chat: string | undefined, role: string) => roles[role] ?? []) };
  const log = { info: vi.fn(), warn: vi.fn() };
  const resume = vi.fn(async (_record: RiskApproval) => {});
  const coordinator = () => new LarkRiskApprovals({ workflowOptions: { store: repos.config }, runtime, service, groupManager, cardMappings: repos.channelMappings, log } as unknown as CoordinatorState, resume);
  let approvals = coordinator();
  cleanup.push(async () => { repos.close(); await rm(cwd, { recursive: true, force: true }); });
  const ensure = async (taskId: string) => { if (!accepted.has(taskId)) await turn(taskId, taskId === 'task_example' ? event.messageId : `om_${taskId}`); };
  const operate = async (text = 'recordctl delete 42', options: { taskId?: string; useId?: string; attemptId?: string; cwd?: string; actorId?: string; description?: string } = {}) => { await ensure(options.taskId ?? 'task_example'); return approvals.operate({
    sessionId, taskId: options.taskId ?? 'task_example', actorId: options.actorId ?? actorId, turnToken: 'turn', command: text, summary: options.description ?? '删除重复记录',
    operation: { kind: 'command', name: 'Bash', text, cwd: options.cwd ?? '/work/repo', useId: options.useId ?? 'use-1', attemptId: options.attemptId ?? 'attempt-1' } }, config, event, scopeId); };
  const request = async (input: Pick<Parameters<LarkRiskApprovals['operate']>[0], 'taskId' | 'command' | 'summary' | 'operation'>) => { await ensure(input.taskId); return approvals.operate({ sessionId, actorId, turnToken: 'turn', ...input }, config, event, scopeId); };
  return { request, interject, turn, getSessionExecutions, config, session, runtime, service, groupManager, roles, log, resume, accepted, operate,
    click: (id: string | undefined, decision = 'approve', messageId = 'om_card_' + id) => approvals.decide(config, 'task_example', decision, id, { messageId }),
    record: (taskId = 'task_example') => readRiskApproval(repos.config, appId, taskId), reconcile: () => approvals.reconcile(config),
    /** 续跑任务已开始执行。 */
    async start() {
      const record = (await readRiskApproval(repos.config, appId, 'task_example'))!;
      await turn(record.continuationTaskId, 'risk_approval_task_example');
      accepted.get(record.continuationTaskId).task.status = 'running';
      session.state = 'running';
      return record.continuationTaskId;
    },
    lastCard: () => JSON.parse(service.callOpenApi.mock.calls.at(-1)![1].body.content!),
    restart() { repos.close(); repos = createRepositories(db); approvals = coordinator(); } };
}
const buttons = (card: any) => card.body.elements.filter((item: any) => item.tag === 'button').map((item: any) => item.text.content);

it('asks the designated people with the whole operation on the card, and only once per operation', async () => {
  const h = await fixture();
  const results = await Promise.all([h.operate(), h.operate(undefined, { useId: 'use-2' })]);
  for (const result of results) expect(result).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First、Second 确认') });
  expect(h.service.callOpenApi.mock.calls.map(([, init]) => init.body.receive_id)).toEqual(['ou_first', 'ou_second']);
  const card = JSON.parse(h.service.callOpenApi.mock.calls[0]![1].body.content!), text = JSON.stringify(card);
  expect(card.header.title.content).toBe('「删除记录」待确认');
  for (const part of ['发起人：Requester', '群：Example group', '操作类别：删除记录', 'Agent 的说明：删除重复记录', '执行目录：/work/repo', 'recordctl delete 42', '可以确认的人：First、Second', '到期没有人处理会自动拒绝']) expect(text).toContain(part);
  expect(buttons(card)).toEqual(['批准这一次', '本会话允许相同操作', '拒绝']);
  expect(await h.operate('recordctl delete 43')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('本轮已有一条操作在等确认') });
  expect(h.service.callOpenApi).toHaveBeenCalledTimes(2);
  expect(await h.operate('recordctl get 42')).toEqual({ decision: 'unmatched' });
});

it('ignores clicks from anyone who is not an approver, using only the callback operator', async () => {
  const h = await fixture();
  await h.operate();
  for (const id of ['ou_other', 'ou_requester', undefined]) for (const decision of ['approve', 'approve_session', 'reject']) {
    expect(await h.click(id, decision)).toEqual({ type: 'warning', content: '这次操作只能由 First、Second 确认，你的点击没有生效。' });
  }
  expect(await h.click('ou_first', 'approve', 'om_card_ou_second')).toMatchObject({ type: 'warning', content: expect.stringContaining('私聊发给你的那张确认卡') });
  expect(await h.click('ou_first', 'anything')).toMatchObject({ type: 'warning' });
  h.config.approvalRules = [rule({ approvers: { users: [{ openId: 'ou_second', name: 'Second' }] } })];
  expect(await h.click('ou_first')).toEqual({ type: 'warning', content: '你现在不是这类操作的确认人，点击没有生效。' });
  expect((await h.record())!.status).toBe('pending');
  expect(h.resume).not.toHaveBeenCalled();
  expect(await h.click('ou_second')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准 · Second') });
  expect((await h.record())!.decision).toMatchObject({ actor: 'ou_second', name: 'Second', approved: true });
  expect(h.lastCard().header.title.content).toContain('已批准 · Second');
  expect(buttons(h.lastCard())).toEqual([]);
});

it('releases exactly the approved content once in the continuation, across a restart', async () => {
  const h = await fixture();
  await h.operate(); await h.click('ou_first');
  expect(h.resume).toHaveBeenCalledOnce();
  const text = riskContinuationText((await h.record())!);
  expect(text).toContain('First 批准了这一次「删除记录」操作');
  expect(text).toContain('执行目录：/work/repo');
  expect(text).toContain('recordctl delete 42');
  expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已经批准，本轮结束后') });
  const taskId = await h.start();
  h.restart();
  await h.reconcile();
  expect((await h.record())!.status).toBe('started');
  const [first, repeated] = await Promise.all([h.operate(undefined, { taskId, attemptId: 'attempt-2', useId: 'use-9' }), h.operate(undefined, { taskId, attemptId: 'attempt-2', useId: 'use-9' })]);
  expect([first, repeated]).toEqual([{ decision: 'allow' }, { decision: 'allow' }]);
  expect(await h.operate(undefined, { taskId, attemptId: 'attempt-2', useId: 'use-10' })).toMatchObject({ decision: 'deny' });
  h.restart();
  // 同一次调用编号换了执行编号，就是重新执行的一轮，不再放行。
  expect(await h.operate(undefined, { taskId, attemptId: 'attempt-3', useId: 'use-9' })).toMatchObject({ decision: 'deny' });
  expect(await h.operate(undefined, { taskId, attemptId: 'attempt-2', useId: 'use-10' })).toMatchObject({ decision: 'deny' });
});

it.each([['content', 'recordctl delete 43', '/work/repo'], ['directory', 'recordctl delete 42', '/work/other']])('asks again when the %s changes after approval', async (_kind, text, cwd) => {
  const h = await fixture();
  await h.operate(); await h.click('ou_first');
  const taskId = await h.start();
  expect(await h.operate(text, { taskId, cwd, attemptId: 'attempt-2' })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First、Second 确认') });
  expect((await h.record())!.category!.consumed).toBeUndefined();
  expect(await h.record(taskId)).toMatchObject({ status: 'pending', command: text });
});

it('rejects once, tells the requester who did, and does not ask the same thing again in that turn', async () => {
  const h = await fixture();
  await h.operate(); await h.click('ou_second', 'reject'); await h.reconcile();
  expect(h.service.replyText.mock.calls.map(([input]) => input.text)).toEqual(['<at user_id="ou_requester"></at> Second 拒绝了这次「删除记录」操作，没有执行。']);
  expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('Second 拒绝了这次操作') });
  expect(h.resume).not.toHaveBeenCalled();
  expect(await h.operate('recordctl delete 43')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First、Second 确认') });
});

it('rejects by default when time runs out, and only auto-approves when the rule says so', async () => {
  const h = await fixture();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-01-15T10:00:00Z'));
  await h.operate();
  vi.setSystemTime(new Date('2026-01-15T10:29:00Z')); await h.reconcile();
  expect((await h.record())!.status).toBe('pending');
  h.restart();
  vi.setSystemTime(new Date('2026-01-15T10:30:00Z')); await h.reconcile(); await h.reconcile();
  expect((await h.record())!.status).toBe('expired');
  expect(h.service.replyText.mock.calls.map(([input]) => input.text)).toEqual(['<at user_id="ou_requester"></at> 这次「删除记录」操作到期没有人确认，已拒绝，没有执行。']);
  expect(h.lastCard().header.title.content).toBe('到期没有人确认，已拒绝');
  expect(await h.click('ou_first')).toMatchObject({ content: '到期没有人确认，已拒绝' });
  expect(h.resume).not.toHaveBeenCalled();

  const auto = await fixture([rule({ onTimeout: 'approve' })]);
  await auto.operate();
  expect(JSON.stringify(auto.lastCard())).toContain('到期没有人处理会自动放行');
  vi.setSystemTime(new Date('2026-01-15T11:00:00Z')); await auto.reconcile(); await auto.reconcile();
  expect(await auto.record()).toMatchObject({ status: 'approved', decision: { actor: '', name: '到期自动放行', approved: true } });
  expect(auto.resume).toHaveBeenCalledOnce();
  expect(riskContinuationText((await auto.record())!)).toContain('等待确认的时间已到，按规则自动放行了');
});

it('lets only an approver allow the same operation for the session, until restart or removal', async () => {
  const h = await fixture();
  await h.operate(); await h.click('ou_requester', 'approve_session');
  expect(await h.operate()).toMatchObject({ decision: 'deny' });
  await h.click('ou_first', 'approve_session');
  expect((await h.record())!.status).toBe('approved');
  expect(await h.operate(undefined, { taskId: 'task_next' })).toEqual({ decision: 'allow' });
  expect(await h.operate(undefined, { taskId: 'task_next', useId: 'use-3' })).toEqual({ decision: 'allow' });
  expect(await h.operate('recordctl delete 43', { taskId: 'task_next' })).toMatchObject({ decision: 'deny' });
  h.config.approvalRules = [rule({ approvers: { users: [{ openId: 'ou_second', name: 'Second' }] } })];
  expect(await h.operate(undefined, { taskId: 'task_other' })).toMatchObject({ decision: 'deny' });
  h.config.approvalRules = [rule()];
  h.restart();
  expect(await h.operate(undefined, { taskId: 'task_after' })).toMatchObject({ decision: 'deny' });
});

it('resolves approvers by role and excludes the requester unless the rule allows self approval', async () => {
  const roles = { approvers: { roles: ['bot_admin', 'group_operator'] as Array<'bot_admin' | 'group_operator'> } };
  const h = await fixture([rule(roles)]);
  h.roles.bot_admin = ['ou_requester'];
  expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('没有可以确认的人（设置的是机器人管理员、能处理本群任务的成员，发起人和中途补充的人不能批准自己提出的操作）') });
  expect(h.service.callOpenApi).not.toHaveBeenCalled();
  h.roles.group_operator = ['ou_operator', 'ou_requester'];
  await h.operate();
  expect((await h.record())!.recipients.map(user => user.openId)).toEqual(['ou_operator']);
  h.roles.group_operator = [];
  expect(await h.click('ou_operator')).toMatchObject({ type: 'warning', content: expect.stringContaining('点击没有生效') });
  expect(await h.record()).toMatchObject({ status: 'superseded' }); expect((await h.record())!.decision).toBeUndefined();

  const self = await fixture([rule({ ...roles, allowSelfApproval: true })]);
  self.roles.bot_admin = ['ou_requester'];
  await self.operate();
  expect(await self.click('ou_requester')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
});

it('refuses instead of sending credentials, unreadable content or cards that cannot be delivered', async () => {
  const h = await fixture();
  expect(await h.operate(`recordctl delete 42 --token=${'sk-' + 'a1B2'.repeat(12)}`)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('含有凭据') });
  expect(await h.operate('recordctl delete ' + '4'.repeat(3_001))).toMatchObject({ decision: 'deny', reason: expect.stringContaining('确认人看不全') });
  expect(await h.record()).toBeUndefined();
  h.service.callOpenApi.mockRejectedValue(new Error('unreachable'));
  expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('确认卡发不出去') });
  expect((await h.record())!.status).toBe('undeliverable');
  h.session.source = 'web';
  expect(await h.operate(undefined, { taskId: 'task_web' })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('不是由飞书用户本人发起') });
});

it('waits for the current turn to finish before continuing, and gives up when the session ended', async () => {
  const h = await fixture();
  h.session.state = 'running';
  await h.operate(); await h.click('ou_first'); await h.reconcile();
  expect(h.resume).not.toHaveBeenCalled();
  expect(JSON.stringify(h.lastCard())).toContain('等会话里的任务结束后继续');
  h.session.state = 'idle'; await h.reconcile();
  expect(h.resume).toHaveBeenCalledOnce();

  const ended = await fixture();
  await ended.operate(); ended.session.state = 'stopped'; await ended.click('ou_first');
  expect((await ended.record())!.status).toBe('ended');
  expect(ended.resume).not.toHaveBeenCalled();
});

it('does not treat another task or a forged content as the approved continuation', async () => {
  const h = await fixture();
  await h.operate(); await h.click('ou_first');
  const taskId = await h.start();
  await h.turn('task_forged', 'risk_approval_task_example'); await h.turn('task_plain', 'om_other');
  for (const other of ['task_forged', 'task_plain']) expect(await h.operate(undefined, { taskId: other })).toMatchObject({ decision: 'deny' });
  expect((await h.record())!.category!.consumed).toBeUndefined();
  expect(await h.operate(undefined, { taskId })).toEqual({ decision: 'allow' });
});

const external = (changes: Record<string, unknown> = {}) => ({ systemId: 'sample/docs', system: '文档系统', operation: { id: 'delete-records', label: '删除' }, resources: ['tbl_shared'], identity: { kind: 'owner', openId: 'ou_owner', label: '机器主人（Owner）' },
  command: 'docs records delete --table tbl_shared --record rec_1', declared: ['read', 'delete-records'], ...changes });
const externalCall = (h: Awaited<ReturnType<typeof fixture>>, changes: Record<string, unknown> = {}, options: { taskId?: string; useId?: string; text?: string; cwd?: string } = {}) => {
  const target = external(changes) as ReturnType<typeof external>, text = options.text ?? `credential run sample/docs --hosted -- ${target.command}`;
  return h.request({ taskId: options.taskId ?? 'task_example', command: text, summary: '', operation: { kind: 'tool', name: 'credential:sample/docs/delete-records', text, cwd: options.cwd ?? '', ...(target.operation ? { category: target.operation.id } : {}),
    external: target, useId: options.useId ?? 'use-1', attemptId: 'attempt-1' } });
};

it('shows the external system, operation, exact resources, identity and people, and offers this one release only', async () => {
  const h = await fixture();
  await h.interject('ou_second');
  expect(await externalCall(h)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First 确认') });
  // 中途补充的人也算提出要求的人，不能批准自己。
  expect(h.service.callOpenApi.mock.calls.map(([, init]) => init.body.receive_id)).toEqual(['ou_first']);
  const text = JSON.stringify(h.lastCard());
  for (const part of ['发起人：Requester', '中途补充的人：ou_second', '操作类别：删除记录', '外部系统：文档系统', '操作：删除', '资源：tbl_shared', '使用的身份：机器主人（Owner）', 'docs records delete --table tbl_shared --record rec_1']) expect(text).toContain(part);
  expect(text).not.toContain('执行目录'); expect(text).not.toContain('没能判断');
  expect(buttons(h.lastCard())).toEqual(['批准这一次', '拒绝']);
  expect(await h.click('ou_second')).toMatchObject({ type: 'warning' });
  expect(await h.click('ou_first', 'approve_session')).toEqual({ type: 'warning', content: '无法识别的操作，没有生效。' });
  expect(await h.click('ou_first')).toMatchObject({ type: 'info' });
  expect(riskContinuationText((await h.record())!)).toContain('dutydeck agent 命令（前面照常带上本轮的 --turn）');
});

it('releases an approved external operation once after a restart, and asks again when anything about it changes', async () => {
  const h = await fixture();
  await externalCall(h);
  h.restart();
  await h.click('ou_first');
  const taskId = await h.start();
  h.restart();
  for (const changes of [{ resources: ['tbl_other'] }, { resources: ['tbl_shared', 'tbl_other'] }, { identity: { kind: 'bot', label: '机器人账号' } }, { identity: { kind: 'owner', openId: 'ou_other', label: '机器主人（Owner）' } }, { systemId: 'sample/other' }, { command: 'docs records delete --table tbl_shared --record rec_2' }]) {
    expect(await externalCall(h, changes, { taskId }), JSON.stringify(changes)).toMatchObject({ decision: 'deny' });
  }
  expect((await h.record())!.category!.consumed).toBeUndefined();
  const results = await Promise.all(['a', 'b', 'c'].map(useId => externalCall(h, {}, { taskId, useId })));
  expect(results.filter(result => result.decision === 'allow')).toHaveLength(1);
  h.restart();
  expect(await externalCall(h, {}, { taskId, useId: 'd' })).toMatchObject({ decision: 'deny' });
});

it('explains an unrecognised operation on the card and never releases it by timeout', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const h = await fixture([rule({ onTimeout: 'approve' })]);
  await externalCall(h, { operation: undefined, resources: [], command: 'sh -c x' }, { cwd: '/work/repo' });
  const text = JSON.stringify(h.lastCard());
  for (const part of ['没能判断这次操作属于哪一类', '操作：没能判断', '资源：没能判断', '执行目录：/work/repo', '自动拒绝']) expect(text).toContain(part);
  vi.setSystemTime(Date.now() + 31 * 60_000);
  await h.reconcile();
  expect((await h.record())!.status).toBe('expired');
  expect(h.resume).not.toHaveBeenCalled();
});

describe('people who add to the turn', () => {
  const tool = (h: Awaited<ReturnType<typeof fixture>>) => h.request({ taskId: 'task_example', command: '{"id":42}', summary: '', operation: { kind: 'tool', name: 'records.delete', text: '{"id":42}', cwd: '', category: 'delete-records', useId: 'use-1', attemptId: 'attempt-1' } });
  it.each([['a command', (h: Awaited<ReturnType<typeof fixture>>) => h.operate()], ['a plugin tool', tool]])('cannot approve %s they asked for, in the group of approvers or not', async (_kind, call) => {
    const h = await fixture();
    await h.interject('ou_second'); await h.interject('ou_second');
    expect(await call(h)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First 确认') });
    expect(h.service.callOpenApi.mock.calls.map(([, init]) => init.body.receive_id)).toEqual(['ou_first']);
    expect(JSON.stringify(h.lastCard())).toContain('中途补充的人：ou_second');
    // 没有别的确认人时说清楚原因，不发卡。
    const alone = await fixture([rule({ approvers: { users: [{ openId: 'ou_second', name: 'Second' }] } })]);
    await alone.interject('ou_second');
    expect(await call(alone)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('发起人和中途补充的人不能批准自己提出的操作') });
    expect(alone.service.callOpenApi).not.toHaveBeenCalled();
    // 规则允许本人确认时，插话的人也可以。
    const self = await fixture([rule({ allowSelfApproval: true })]);
    await self.interject('ou_second'); await call(self);
    expect(await self.click('ou_second')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
  });

  it('counts whoever joined after the card was sent, at the moment of the click', async () => {
    const h = await fixture();
    await h.operate();
    await h.interject('ou_first');
    for (const decision of ['approve', 'approve_session']) expect(await h.click('ou_first', decision)).toEqual({ type: 'warning', content: expect.stringContaining('你中途补充过这次任务的要求') });
    expect((await h.record())!.status).toBe('pending');
    expect(await h.click('ou_second')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
  });

  it.each([['a bot', { senderType: 'app' }], ['a scenario', { scenario: { id: 'digest' } }], ['a message somebody else wrote', { senderOpenId: 'ou_third' }]])('sends no card when %s added to the turn, and does not approve once that happens', async (_kind, change) => {
    const h = await fixture();
    await h.interject('ou_other', 'task_example', change);
    expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('无法核实是真人本人') });
    expect(h.service.callOpenApi).not.toHaveBeenCalled(); expect(await h.record()).toBeUndefined();

    const late = await fixture();
    await late.operate(); await late.interject('ou_other', 'task_example', change);
    expect(await late.click('ou_first')).toEqual({ type: 'warning', content: expect.stringContaining('核实不了是谁发出的消息') });
    expect((await late.record())!.status).toBe('pending');
    expect(await late.click('ou_first', 'reject')).toMatchObject({ type: 'info', content: expect.stringContaining('已拒绝') });
  });

  it('never releases by timeout once an unknown sender joined', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await fixture([rule({ onTimeout: 'approve' })]);
    await h.operate(); await h.interject('ou_other', 'task_example', { senderType: 'app' });
    vi.setSystemTime(Date.now() + 31 * 60_000); await h.reconcile();
    expect((await h.record())!.status).toBe('expired'); expect(h.resume).not.toHaveBeenCalled();
  });

  describe('when the only approver who got a card adds to the turn', () => {
    const only = (changes: Parameters<typeof rule>[0] = {}) => rule({ onTimeout: 'approve', approvers: { users: [{ openId: 'ou_first', name: 'First' }] }, ...changes });

    it.each<[string, Parameters<typeof rule>[0], boolean]>([
      ['nobody else is on the list', {}, false], ['nobody else is on the list, after a restart', {}, true],
      ['somebody else is on the list but never got a card', { approvers: { users: [{ openId: 'ou_first', name: 'First' }, { openId: 'ou_third', name: 'Third' }] } }, false]
    ])('rejects at the deadline and tells the requester when %s', async (_name, later, restart) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const h = await fixture([only()]);
      await h.operate(); await h.interject('ou_first'); h.config.approvalRules = [only(later)];
      if (restart) h.restart();
      vi.setSystemTime(Date.now() + 31 * 60_000); await h.reconcile(); await h.reconcile();
      expect(await h.record()).toMatchObject({ status: 'expired' }); expect((await h.record())!.decision).toBeUndefined();
      expect(h.resume).not.toHaveBeenCalled();
      expect(h.service.replyText.mock.calls.map(([input]) => input.text)).toEqual([expect.stringContaining('到期没有人确认，已拒绝')]);
    });

    it.each(['approve', 'reject'])('voids the card when they click %s, so the requester can ask again instead of waiting', async decision => {
      const h = await fixture([only()]);
      await h.operate(); await h.interject('ou_first');
      expect(await h.click('ou_first', decision)).toEqual({ type: 'warning', content: expect.stringContaining('不再按这张卡确认') });
      expect(await h.record()).toMatchObject({ status: 'superseded' }); expect((await h.record())!.decision).toBeUndefined();
      expect(h.service.replyText).toHaveBeenCalledOnce(); expect(h.resume).not.toHaveBeenCalled();
      // 新的一轮里他没有补充过要求，可以确认。
      expect(await h.operate(undefined, { taskId: 'task_next' })).toMatchObject({ reason: expect.stringContaining('已请 First 确认') });
    });

    it('still releases at the deadline when they may approve their own request, or another approver got a card', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      for (const current of [only({ allowSelfApproval: true }), rule({ onTimeout: 'approve' })]) {
        const h = await fixture([current]);
        await h.operate(); await h.interject('ou_first');
        vi.setSystemTime(Date.now() + 31 * 60_000); await h.reconcile(); await h.reconcile();
        expect(await h.record()).toMatchObject({ status: 'approved' }); expect(h.resume).toHaveBeenCalledOnce();
        expect(await h.operate(undefined, { taskId: await h.start() })).toEqual({ decision: 'allow' });
      }
    });

    it('does not use an automatic release once nobody who got a card is an approver any more', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const h = await fixture([only()]);
      await h.operate(); vi.setSystemTime(Date.now() + 31 * 60_000); await h.reconcile(); await h.reconcile();
      const taskId = await h.start(); h.config.approvalRules = [only({ approvers: { users: [{ openId: 'ou_third', name: 'Third' }] } })];
      expect(await h.operate(undefined, { taskId })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 Third 确认') });
    });
  });

  it.each([['released', false], ['released, with a rule that rejects', true]])('is never %s when the service stopped before any card went out', async (_name, rejects) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await fixture([rule({ onTimeout: rejects ? 'reject' : 'approve' })]);
    h.service.callOpenApi.mockImplementationOnce(() => new Promise(() => {}));
    void h.operate(); await vi.waitFor(() => expect(h.service.callOpenApi).toHaveBeenCalled());
    h.restart(); vi.setSystemTime(Date.now() + 31 * 60_000); await h.reconcile(); await h.reconcile();
    expect(await h.record()).toMatchObject({ status: 'expired' }); expect(h.resume).not.toHaveBeenCalled();
    expect(h.service.replyText).toHaveBeenCalledOnce();
  });

  it('follows a continuation back to the original task, and still releases what was approved', async () => {
    const h = await fixture();
    await h.interject('ou_second');
    await h.operate(); await h.click('ou_first');
    const taskId = await h.start();
    expect(await h.operate(undefined, { taskId, attemptId: 'attempt-2' })).toEqual({ decision: 'allow' });
    // 续跑里再申请一条：原任务里插话的人仍不能批准。
    h.service.callOpenApi.mockClear();
    expect(await h.operate('recordctl delete 43', { taskId, attemptId: 'attempt-2' })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First 确认') });
    expect((await h.record(taskId))!.recipients.map(user => user.openId)).toEqual(['ou_first']);
  });

  it('does not let a session grant cover an operation its holder asked for', async () => {
    const h = await fixture();
    await h.operate(); await h.click('ou_first', 'approve_session');
    expect(await h.operate(undefined, { taskId: 'task_next' })).toEqual({ decision: 'allow' });
    await h.interject('ou_first', 'task_mine');
    expect(await h.operate(undefined, { taskId: 'task_mine' })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 Second 确认') });
  });

  it('ignores interjections that were not delivered, and looks nobody up when no rule applies', async () => {
    const h = await fixture();
    expect(await h.operate('recordctl get 42')).toEqual({ decision: 'unmatched' });
    expect(h.getSessionExecutions).not.toHaveBeenCalled();
    await h.interject('ou_second', 'task_example', {}, 'not_delivered'); await h.interject('ou_second', 'task_elsewhere');
    expect(await h.operate()).toMatchObject({ reason: expect.stringContaining('已请 First、Second 确认') });
    // 查不到账本时不当作没有人插话。
    const blind = await fixture(); delete blind.runtime.getSessionExecutions;
    expect(await blind.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('无法核实') });
  });
});

describe('rules that change while an operation waits', () => {
  const stricter = () => rule({ id: 'delete-strict', category: { id: 'delete-strict', name: '严格删除' }, approvers: { users: [{ openId: 'ou_second', name: 'Second' }] } });
  const titles = (h: Awaited<ReturnType<typeof fixture>>) => h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'PATCH').map(([path, init]) => [path.split('/').at(-1), JSON.parse(init.body.content!).header.title.content]);

  it.each(['approve', 'approve_session', 'reject'])('voids an old card on %s once another rule covers the operation, and tells the requester once', async decision => {
    const h = await fixture();
    await h.operate();
    h.config.approvalRules = [stricter(), rule()];
    expect(await h.click('ou_first', decision)).toEqual({ type: 'warning', content: expect.stringContaining('不再按这张卡确认') });
    expect(await h.record()).toMatchObject({ status: 'superseded' }); expect((await h.record())!.decision).toBeUndefined();
    await h.reconcile(); await h.click('ou_first', decision);
    expect(titles(h)).toEqual([['om_card_ou_first', '确认规则或确认人已变化，这次确认已作废'], ['om_card_ou_second', '确认规则或确认人已变化，这次确认已作废']]);
    expect(h.service.replyText.mock.calls.map(([input]) => input.text)).toEqual([expect.stringContaining('确认规则或确认人变了')]);
    expect(h.resume).not.toHaveBeenCalled();
    // 重新执行就按新规则申请。
    expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 Second 确认') });
    expect(await h.record()).toMatchObject({ status: 'pending', category: { ruleId: 'delete-strict' } });
  });

  it('asks the right person straight away when the Agent repeats the operation under the new rule', async () => {
    const h = await fixture();
    await h.operate();
    h.config.approvalRules = [stricter(), rule()];
    expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 Second 确认') });
    await h.reconcile();
    expect(titles(h).map(([, title]) => title)).toEqual(['确认规则或确认人已变化，这次确认已作废', '确认规则或确认人已变化，这次确认已作废']);
    expect(h.service.replyText).not.toHaveBeenCalled();
    expect(await h.click('ou_second')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
  });

  it('does not release by timeout under a rule that no longer covers the operation or no longer allows it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    for (const next of [[stricter(), rule({ onTimeout: 'approve' })], [rule()], []]) {
      const h = await fixture([rule({ onTimeout: 'approve' })]);
      await h.operate(); h.config.approvalRules = next;
      vi.setSystemTime(Date.now() + 31 * 60_000); await h.reconcile();
      expect((await h.record())!.status).toBe('expired'); expect(h.resume).not.toHaveBeenCalled();
    }
  });

  it.each<[string, () => ApprovalRule[], string]>([
    ['another rule comes first', () => [stricter(), rule()], 'Second'],
    ['the approver was removed', () => [rule({ approvers: { users: [{ openId: 'ou_second', name: 'Second' }] } })], 'Second']
  ])('does not use an approval in the continuation when %s, and asks again there', async (_name, next, asked) => {
    const h = await fixture();
    await h.operate(); await h.click('ou_first'); const taskId = await h.start();
    h.config.approvalRules = next();
    expect(await h.operate(undefined, { taskId })).toMatchObject({ decision: 'deny', reason: expect.stringContaining(`已请 ${asked} 确认`) });
    expect(await h.record()).toMatchObject({ status: 'superseded' }); expect((await h.record())!.category!.consumed).toBeUndefined();
    expect(await h.record(taskId)).toMatchObject({ status: 'pending' });
    // 规则改回去也不会让作废的批准复活。
    h.config.approvalRules = [rule()];
    expect(await h.operate(undefined, { taskId })).toMatchObject({ decision: 'deny' });
    await h.reconcile(); expect(h.service.replyText).not.toHaveBeenCalled();
  });

  it('keeps an approval through changes that do not affect who decides this operation', async () => {
    const h = await fixture();
    await h.interject('ou_other');
    await h.operate(); await h.click('ou_first');
    h.config.approvalRules = [rule({ timeoutMinutes: 5, approvers: { users: [{ openId: 'ou_first', name: 'Renamed' }] } }), rule({ id: 'other', category: { id: 'other', name: '发布' }, commands: ['deployctl publish'] })];
    const taskId = await h.start();
    // 批准之后才插话，不影响已经做出的决定。
    await h.interject('ou_first', taskId);
    expect(await h.operate(undefined, { taskId })).toEqual({ decision: 'allow' });
  });

  it('stops trusting an automatic release, and a self approval, once the rule no longer allows them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const auto = await fixture([rule({ onTimeout: 'approve' })]);
    await auto.operate(); vi.setSystemTime(Date.now() + 31 * 60_000); await auto.reconcile(); await auto.reconcile();
    expect(auto.resume).toHaveBeenCalledOnce();
    let taskId = await auto.start(); auto.config.approvalRules = [rule()];
    expect(await auto.operate(undefined, { taskId })).toMatchObject({ decision: 'deny' });

    const self = await fixture([rule({ allowSelfApproval: true })]);
    await self.interject('ou_second'); await self.operate(); await self.click('ou_second');
    taskId = await self.start(); self.config.approvalRules = [rule()];
    expect(await self.operate(undefined, { taskId })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First 确认') });
  });

  it('refuses a repeated check of a released call once the rule changed in between', async () => {
    const h = await fixture();
    await h.operate(); await h.click('ou_first'); const taskId = await h.start();
    expect(await h.operate(undefined, { taskId })).toEqual({ decision: 'allow' });
    expect(await h.operate(undefined, { taskId })).toEqual({ decision: 'allow' });
    h.config.approvalRules = [stricter(), rule()];
    expect(await h.operate(undefined, { taskId })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 Second 确认') });
  });

  describe('when only the approvers of the same rule change', () => {
    const replaced = (changes: Parameters<typeof rule>[0] = {}) => rule({ approvers: { users: [{ openId: 'ou_new', name: 'New' }] }, ...changes });
    const sent = (h: Awaited<ReturnType<typeof fixture>>) => h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => init.body.receive_id);

    it.each([['at once', false], ['after a restart', true]])('asks the new approver %s when nobody who got a card may decide any more', async (_name, restart) => {
      const h = await fixture();
      await h.operate(); h.config.approvalRules = [replaced()];
      if (restart) { h.restart(); await h.reconcile(); }
      expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 New 确认') });
      expect(sent(h)).toEqual(['ou_first', 'ou_second', 'ou_new']); await h.reconcile();
      expect(titles(h)).toEqual([['om_card_ou_first', '确认规则或确认人已变化，这次确认已作废'], ['om_card_ou_second', '确认规则或确认人已变化，这次确认已作废']]);
      expect(await h.click('ou_first')).toMatchObject({ type: 'warning' }); expect(await h.record()).toMatchObject({ status: 'pending' });
      expect(await h.click('ou_new')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准 · New') });
      expect(h.resume).toHaveBeenCalledOnce();
    });

    it('keeps waiting without new cards while somebody who got one may still decide, and names only them', async () => {
      const h = await fixture();
      await h.operate(); h.config.approvalRules = [rule({ approvers: { users: [{ openId: 'ou_second', name: 'Second' }, { openId: 'ou_new', name: 'New' }] } })];
      expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 Second 确认') });
      expect(sent(h)).toEqual(['ou_first', 'ou_second']);
      expect(await h.click('ou_second')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
    });

    it('voids the card and tells the requester when a replaced approver clicks, instead of waiting for the deadline', async () => {
      const h = await fixture();
      await h.operate(); h.config.approvalRules = [replaced()];
      expect(await h.click('ou_first')).toEqual({ type: 'warning', content: expect.stringContaining('不再按这张卡确认') });
      expect(await h.record()).toMatchObject({ status: 'superseded' });
      expect(h.service.replyText).toHaveBeenCalledOnce();
    });

    it('does not release by timeout what no current approver was ever asked about', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const h = await fixture([rule({ onTimeout: 'approve' })]);
      await h.operate(); h.config.approvalRules = [replaced({ onTimeout: 'approve' })];
      vi.setSystemTime(Date.now() + 31 * 60_000); await h.reconcile();
      expect(await h.record()).toMatchObject({ status: 'expired' }); expect(h.resume).not.toHaveBeenCalled();
    });

    it.each([['before the new request is saved', 'lookup'], ['before the new card goes out', 'send']])('loses neither the request nor the card when the service stops %s', async (_name, at) => {
      const h = await fixture();
      await h.operate(); h.config.approvalRules = [replaced()];
      const before = h.service.callOpenApi.mock.calls.length, never = () => new Promise<never>(() => {});
      const lookup = vi.spyOn(h.service, 'getMessageLink');
      if (at === 'lookup') lookup.mockImplementationOnce(never); else h.service.callOpenApi.mockImplementationOnce(never);
      void h.operate(); await vi.waitFor(() => expect(at === 'lookup' ? lookup.mock.calls.length : h.service.callOpenApi.mock.calls.length - before).toBe(1));
      h.restart(); await h.reconcile();
      if (at === 'lookup') {
        // 新申请还没保存：旧申请照旧等着，再申请一次就换成新的。
        expect(await h.record()).toMatchObject({ status: 'pending', recipients: [{ openId: 'ou_first' }, { openId: 'ou_second' }] });
        expect(await h.operate()).toMatchObject({ reason: expect.stringContaining('已请 New 确认') });
      }
      expect(await h.record()).toMatchObject({ status: 'pending', recipients: [{ openId: 'ou_new', cardId: 'om_card_ou_new' }] });
      await h.reconcile(); expect(titles(h).map(([card]) => card)).toEqual(['om_card_ou_first', 'om_card_ou_second']);
    });

    it('tells the requester when the service stopped before the new card and nobody can be reached afterwards', async () => {
      const h = await fixture();
      h.service.callOpenApi.mockImplementationOnce(() => new Promise(() => {}));
      void h.operate(); await vi.waitFor(() => expect(h.service.callOpenApi).toHaveBeenCalled());
      h.restart(); h.service.callOpenApi.mockRejectedValue(new Error('recipient unavailable'));
      await h.reconcile(); await h.reconcile();
      expect(await h.record()).toMatchObject({ status: 'undeliverable' });
      expect(h.service.replyText.mock.calls.map(([input]) => input.text)).toEqual([expect.stringContaining('确认卡没能发给任何确认人')]);
    });

    it('says so when nobody is left to decide, and asks again once somebody is', async () => {
      const h = await fixture();
      await h.operate(); h.config.approvalRules = [rule({ approvers: { users: [{ openId: 'ou_requester', name: 'Requester' }] } })];
      expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('没有可以确认的人') });
      // 没有新的人可以问，旧申请先留着，等管理员改好名单。
      expect(await h.record()).toMatchObject({ status: 'pending' });
      h.config.approvalRules = [replaced()];
      expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 New 确认') });
      await h.reconcile(); expect(titles(h)).toHaveLength(2);
    });
  });

  describe('when the old cards cannot be updated', () => {
    const updates = (h: Awaited<ReturnType<typeof fixture>>) => h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'PATCH').length;
    /** 更新卡片失败，发卡照常。 */
    const failUpdates = (h: Awaited<ReturnType<typeof fixture>>, error: Error) => h.service.callOpenApi.mockImplementation(async (_path, init) => { if (init.method === 'PATCH') throw error; return { data: { message_id: 'om_card_' + init.body.receive_id } }; });

    it.each<[string, () => Error, number]>([
      ['temporarily', () => new Error('network down'), 10],
      ['for good', () => new LarkServiceError('LARK_OPENAPI_ERROR', 'expired', 502, { upstreamCode: 230031 }), 1]
    ])('still asks under the new rule straight away, and stops trying after a while (%s)', async (_name, error, attempts) => {
      const h = await fixture();
      await h.operate(); failUpdates(h, error()); h.config.approvalRules = [stricter(), rule()];
      expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 Second 确认') });
      for (let index = 0; index < 4; index++) await h.reconcile();
      h.restart();
      for (let index = 0; index < 12; index++) await h.reconcile();
      expect(updates(h)).toBe(2 * attempts);
      expect(await h.record()).toMatchObject({ status: 'pending', category: { ruleId: 'delete-strict' } });
      expect(await h.click('ou_second')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
      expect(h.resume).toHaveBeenCalledOnce();
    });

    it('never holds up the use of an approval while cards are being updated slowly', async () => {
      const h = await fixture();
      await h.operate(); h.config.approvalRules = [stricter(), rule()]; failUpdates(h, new Error('network down')); await h.operate();
      const slow: Array<() => void> = [];
      h.service.callOpenApi.mockImplementation(async (_path, init) => { if (init.method === 'PATCH') await new Promise<void>(done => { slow.push(done); }); return { data: { message_id: 'om_card_' + init.body.receive_id } }; });
      // 旧卡还没更新完，新卡就被批准并用掉；新卡自己的更新同样不占着。
      const reconciling = h.reconcile(); await vi.waitFor(() => expect(slow).toHaveLength(1));
      const clicked = h.click('ou_second'); await vi.waitFor(() => expect(h.resume).toHaveBeenCalledOnce());
      expect(await h.operate(undefined, { taskId: await h.start() })).toEqual({ decision: 'allow' });
      const finished = Promise.all([reconciling, clicked]); let done = false; void finished.then(() => { done = true; });
      while (!done) { slow.splice(0).forEach(release => release()); await new Promise(resolve => setImmediate(resolve)); }
      for (let index = 0; index < 2; index++) { const round = h.reconcile(); let over = false; void round.then(() => { over = true; }); while (!over) { slow.splice(0).forEach(release => release()); await new Promise(resolve => setImmediate(resolve)); } }
      expect(await h.record()).toMatchObject({ status: 'started', recipients: [{ rendered: 'started' }] });
      expect((await h.record())!.category!.consumed).toBeDefined();
    });

    it('updates them later once updating works again, without touching the new request', async () => {
      const h = await fixture();
      await h.operate(); failUpdates(h, new Error('network down')); h.config.approvalRules = [stricter(), rule()];
      await h.operate(); const waiting = await h.record(); h.restart();
      h.service.callOpenApi.mockReset(); h.service.callOpenApi.mockResolvedValue({ data: { message_id: undefined } });
      await h.reconcile(); await h.reconcile();
      expect(titles(h)).toEqual([['om_card_ou_first', '确认规则或确认人已变化，这次确认已作废'], ['om_card_ou_second', '确认规则或确认人已变化，这次确认已作废']]);
      expect(await h.record()).toEqual(waiting);
    });

    it('does not hold up another operation after a rejection, and still delivers the pending notice once', async () => {
      const h = await fixture();
      await h.operate(); failUpdates(h, new Error('network down')); h.service.replyText.mockRejectedValueOnce(new Error('network down')).mockRejectedValueOnce(new Error('network down'));
      await h.click('ou_first', 'reject');
      expect(await h.operate('recordctl delete 43')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First、Second 确认') });
      for (let index = 0; index < 3; index++) await h.reconcile();
      expect(h.service.replyText).toHaveBeenCalledTimes(3);
      expect(await h.record()).toMatchObject({ status: 'pending', command: 'recordctl delete 43' });
    });
  });
});

it.each<[string, Record<string, unknown>]>([['binding', { bindingId: 'binding-b' }], ['configuration', { bindingRevision: 2 }], ['resource', { resources: ['tbl_b'] }]])('asks again when the %s behind an approved plugin tool or external operation changed', async (_name, change) => {
  const target = { bindingId: 'binding-a', bindingRevision: 1, resources: ['tbl_a'] };
  for (const extra of [{ name: 'records.delete' }, { name: 'credential:sample/docs/delete-records', external: external() }]) {
    const h = await fixture();
    const call = (taskId: string, next: typeof target) => h.request({ taskId, command: '{"id":42}', summary: '', operation: { kind: 'tool', text: '{"id":42}', cwd: '', category: 'delete-records', useId: 'use-1', attemptId: 'attempt-1', target: next, ...extra } });
    await call('task_example', target);
    expect(JSON.stringify(h.lastCard())).toContain(extra.external ? '资源：tbl_shared' : '资源：tbl_a');
    await h.click('ou_first'); const taskId = await h.start();
    expect(await call(taskId, { ...target, ...change })).toMatchObject({ decision: 'deny' });
    expect((await h.record())!.category!.consumed).toBeUndefined();
    expect(await call(taskId, target)).toEqual({ decision: 'allow' });
  }
});
