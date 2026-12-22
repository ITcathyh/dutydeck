import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { approvalRuleSchema, type ApprovalRule } from '@dutydeck/shared';
import type { z } from 'zod';
import { LarkRiskApprovals, readRiskApproval, riskContinuationText, type RiskApproval } from './risk-approvals.js';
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
  const accepted = new Map<string, unknown>();
  const runtime = { getSession: async () => session, listSessions: async () => [session], getAcceptedTask: (id: string) => accepted.get(id), cancelQueued: vi.fn() };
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
  const operate = (text = 'recordctl delete 42', options: { taskId?: string; useId?: string; attemptId?: string; cwd?: string; actorId?: string; description?: string } = {}) => approvals.operate({
    sessionId, taskId: options.taskId ?? 'task_example', actorId: options.actorId ?? actorId, turnToken: 'turn', command: text, summary: options.description ?? '删除重复记录',
    operation: { kind: 'command', name: 'Bash', text, cwd: options.cwd ?? '/work/repo', useId: options.useId ?? 'use-1', attemptId: options.attemptId ?? 'attempt-1' } }, config, event, scopeId);
  const request = (input: Pick<Parameters<LarkRiskApprovals['operate']>[0], 'taskId' | 'command' | 'summary' | 'operation'>) => approvals.operate({ sessionId, actorId, turnToken: 'turn', ...input }, config, event, scopeId);
  return { request, config, session, runtime, service, groupManager, roles, log, resume, accepted, operate,
    click: (id: string | undefined, decision = 'approve', messageId = 'om_card_' + id) => approvals.decide(config, 'task_example', decision, id, { messageId }),
    record: (taskId = 'task_example') => readRiskApproval(repos.config, appId, taskId), reconcile: () => approvals.reconcile(config),
    /** 续跑任务已开始执行。 */
    async start() {
      const record = (await readRiskApproval(repos.config, appId, 'task_example'))!;
      accepted.set(record.continuationTaskId, { task: { id: record.continuationTaskId, status: 'running' }, request: { key: `lark:${appId}:risk_approval_task_example:1` } });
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
  expect(await h.operate()).toMatchObject({ decision: 'deny', reason: expect.stringContaining('没有可以确认的人（设置的是机器人管理员、能处理本群任务的成员，发起人不能批准自己）') });
  expect(h.service.callOpenApi).not.toHaveBeenCalled();
  h.roles.group_operator = ['ou_operator', 'ou_requester'];
  await h.operate();
  expect((await h.record())!.recipients.map(user => user.openId)).toEqual(['ou_operator']);
  h.roles.group_operator = [];
  expect(await h.click('ou_operator')).toMatchObject({ content: '你现在不是这类操作的确认人，点击没有生效。' });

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
  h.accepted.set('task_forged', { request: { key: 'lark:cli_example:risk_approval_task_example:1' } });
  h.accepted.set('task_plain', { request: { key: 'lark:cli_example:om_other:1' } });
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
  expect(await externalCall(h, { contributors: [{ openId: 'ou_second', name: 'Second' }] })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('已请 First 确认') });
  // 中途补充的人也算提出要求的人，不能批准自己。
  expect(h.service.callOpenApi.mock.calls.map(([, init]) => init.body.receive_id)).toEqual(['ou_first']);
  const text = JSON.stringify(h.lastCard());
  for (const part of ['发起人：Requester', '中途补充的人：Second', '操作类别：删除记录', '外部系统：文档系统', '操作：删除', '资源：tbl_shared', '使用的身份：机器主人（Owner）', 'docs records delete --table tbl_shared --record rec_1']) expect(text).toContain(part);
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
