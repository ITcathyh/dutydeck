import { pendingListener } from '../listener/startup.test-helpers.js';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { RuntimeError, type PublicSessionSchedule, type Session } from '@dutydeck/shared';
import { AgentGroupToolError, LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from './tools.js';
import { larkBotsConfigKey } from '../../bots/config.js';
import { AgentCommandParamError } from './command.js';
import { isAutomatedRequest } from '../../agent-host/automated-request.js';
import { registerAgentRequestTools, type AgentRequestToolsOptions } from './request-routes.js';

const apps: ReturnType<typeof Fastify>[] = [];
const repositories: Array<ReturnType<typeof createRepositories>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  for (const repository of repositories.splice(0)) repository.close();
});

const session = (id: string, sourceId: string): Session => ({ id, agentId: 'codex', state: 'idle', cwd: '/tmp', source: 'lark', sourceId, runId: 'run_1', createdAt: '', updatedAt: '' });

async function setup(waitForListener?: (appId: string) => boolean | Promise<boolean>) {
  const repos = createRepositories(':memory:'); repositories.push(repos);
  const group = session('ses_group', 'cli_bot:oc_group:group');
  const p2p = session('ses_p2p', 'cli_bot:oc_p2p:p2p');
  await repos.sessions.save(group);
  await repos.sessions.save(p2p);
  // 群协作工具关着也要能用：私聊和没开群工具的机器人同样不该让用户去记 /schedule。
  await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_bot', appSecret: 'secret', name: 'Bot', defaultAgentId: 'codex', groupToolsEnabled: false }]));
  const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://127.0.0.1:4310');
  const tools = new LarkAgentToolsService(capabilities, repos.config, {});
  let active: { taskId: string; actorId?: string; attemptId?: string } | undefined = { taskId: 'task_1', actorId: 'ou_alice', attemptId: 'attempt_1' };
  const automated = new Set<string>();
  const saved = new Map<string, PublicSessionSchedule>();
  const requestSchedule = vi.fn<AgentRequestToolsOptions['automation']['requestSchedule']>(async (sessionId, input, actorId, receipt) => {
    const id = `schedule_${receipt!.key}`;
    if (!saved.has(id)) {
      await receipt!.prepareDelivery!(id);
      saved.set(id, { schemaVersion: 1, id, revision: 1, generation: 1, sessionId, name: input.name, prompt: input.prompt, trigger: input.trigger, timezone: input.timezone,
        dstPolicy: input.dstPolicy, condition: { kind: 'always' }, enabled: false, createdAt: '', updatedAt: '' } as PublicSessionSchedule);
    }
    expect(actorId).toBe('ou_alice');
    return { schedule: saved.get(id)! };
  });
  const prepareDelivery = vi.fn(async () => {});
  const sendConfirmation = vi.fn<AgentRequestToolsOptions['sendConfirmation']>(async () => {});
  const app = Fastify(); apps.push(app);
  // 与 app.ts 相同的错误映射。
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: { code: 'INVALID_INPUT', message: error.message } });
    if (error instanceof AgentGroupToolError || error instanceof AgentCommandParamError) return reply.code(error.statusCode).send(error.response());
    if (error instanceof RuntimeError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: error.message } });
  });
  const requestScheduleStop = vi.fn(async () => ({ pendingDelivery: true, scheduleId: 'host_bound' }));
  const listBySession = vi.fn(async () => ({ schedules: [...saved.values()], subscriptions: [], occurrences: [] }));
  const updateSchedule = vi.fn(async (sessionId: string, id: string, patch: any, actorId?: string) => {
    const old = saved.get(id)!;
    expect(sessionId).toBe(old.sessionId); expect(actorId).toBe('ou_alice');
    const { expectedRevision: _revision, ...fields } = patch;
    const next = { ...old, ...fields, revision: old.revision + 1 };
    saved.set(id, next); return next;
  });
  await registerAgentRequestTools(app, { waitForListener, runtime: { getActiveTaskContext: () => active }, automatedTask: taskId => automated.has(taskId), tools, automation: { requestSchedule, requestScheduleStop, listBySession, updateSchedule }, prepareDelivery, sendConfirmation });
  const request = (target: Session, payload: object, turn = capabilities.workbenchTurnToken(target.id, active?.taskId ?? '', active?.attemptId ?? ''), path = 'schedules') => app.inject({
    method: 'POST', url: `/api/lark/agent-tools/${path}`, payload,
    headers: { authorization: `Bearer ${capabilities.environmentFor(target).dutydeck_group_tools_token}`, 'x-dutydeck-work-turn': turn }
  });
  const command = (payload: object, turn?: string) => request(group, payload, turn, 'commands');
  // 模拟本轮提示提供的不可变 agent --turn 前缀。
  const agent = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, turn = capabilities.workbenchTurnToken(group.id, active?.taskId ?? '', active?.attemptId ?? '')) => app.inject({
    method, url: `/api/lark/agent-tools/${path}`, ...(payload ? { payload } : {}),
    headers: { authorization: `Bearer ${capabilities.environmentFor(group).dutydeck_group_tools_token}`, ...(turn ? { 'x-dutydeck-work-turn': turn } : {}) }
  });
  const currentTurn = () => capabilities.workbenchTurnToken(group.id, active?.taskId ?? '', active?.attemptId ?? '');
  return { group, p2p, request, command, agent, requestScheduleStop, listBySession, updateSchedule, currentTurn, tools, requestSchedule, prepareDelivery, sendConfirmation, saved, automated, setActive: (value: typeof active) => { active = value; } };
}

describe('Agent schedule requests', () => {
  it('accepts only a self stop request without an arbitrary schedule id during an automated active turn', async () => {
    const f = await setup(); f.automated.add('task_1');
    const result = await f.agent('POST', 'schedules/stop-self', {});
    expect(result.statusCode).toBe(200);
    expect(f.requestScheduleStop).toHaveBeenCalledWith('ses_group', 'task_1', 'attempt_1', 'ou_alice');
    expect((await f.agent('POST', 'schedules/stop-self', { scheduleId: 'other' })).statusCode).toBe(400);
    expect(f.requestScheduleStop).toHaveBeenCalledOnce();
  });

  it('creates a disabled schedule for the turn requester, posts one confirmation card, and returns the same schedule on retry', async () => {
    const f = await setup();
    const first = await f.request(f.group, { every: 15, prompt: '看看这个话题有没有排查结论', name: '盯结论' });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ pendingConfirmation: true, scheduleId: expect.stringMatching(/^schedule_agent-request:/) });
    const input = f.requestSchedule.mock.calls[0]![1];
    expect(input).toMatchObject({ name: '盯结论', prompt: '看看这个话题有没有排查结论', trigger: { kind: 'interval', everySeconds: 900 }, timezone: 'Asia/Shanghai', condition: { kind: 'always' } });
    expect(f.prepareDelivery).toHaveBeenCalledWith('ses_group', 'task_1', first.json().scheduleId);
    expect(f.sendConfirmation).toHaveBeenCalledTimes(1);
    expect(f.sendConfirmation.mock.calls[0]![0]).toMatchObject({ id: first.json().scheduleId, enabled: false });

    const retry = await f.request(f.group, { every: 15, prompt: '看看这个话题有没有排查结论', name: '盯结论' });
    expect(retry.json().scheduleId).toBe(first.json().scheduleId);
    expect(f.saved.size).toBe(1);
    const other = await f.request(f.group, { cron: '0 9 * * *', prompt: '汇总昨天的告警' });
    expect(other.json().scheduleId).not.toBe(first.json().scheduleId);
    expect(f.requestSchedule.mock.calls[2]![1]).toMatchObject({ name: '汇总昨天的告警', trigger: { kind: 'cron', expression: '0 9 * * *' } });

    // 用户已经点过「启用」：不再发确认卡。
    f.saved.get(first.json().scheduleId)!.enabled = true;
    f.sendConfirmation.mockClear();
    expect((await f.request(f.group, { every: 15, prompt: '看看这个话题有没有排查结论', name: '盯结论' })).json()).toMatchObject({ pendingConfirmation: false });
    expect(f.sendConfirmation).not.toHaveBeenCalled();
  });

  it('turns "keep following until done" into a completion condition and a Beijing-time deadline on create and update', async () => {
    const f = await setup();
    const created = await f.request(f.group, { every: 30, prompt: '看看 PR 状态', name: '跟 PR', until: 'PR 已合并', deadline: '2026-12-01T18:00' });
    expect(created.statusCode).toBe(200);
    expect(f.requestSchedule.mock.calls[0]![1]).toMatchObject({ completionCondition: 'PR 已合并', deadlineAt: '2026-12-01T10:00:00.000Z' });
    expect((await f.request(f.group, { every: 30, prompt: '看看 PR 状态', deadline: 'not-a-time' })).statusCode).toBe(400);
    const patched = await f.agent('PATCH', `schedules/${created.json().scheduleId}`, { until: 'CI 通过', deadline: '2026-12-02T09:00' });
    expect(patched.statusCode).toBe(200);
    expect(f.updateSchedule.mock.calls[0]![2]).toMatchObject({ completionCondition: 'CI 通过', deadlineAt: '2026-12-02T01:00:00.000Z', enabled: false });
    expect((await f.agent('PATCH', `schedules/${created.json().scheduleId}`, { deadline: 'tomorrow' })).statusCode).toBe(400);
    // 计划时区不是北京时间时，--deadline 仍按北京时间解释，与新建一致。
    const id = created.json().scheduleId;
    f.saved.set(id, { ...f.saved.get(id)!, timezone: 'UTC' });
    expect((await f.agent('PATCH', `schedules/${id}`, { deadline: '2026-12-03T09:00' })).statusCode).toBe(200);
    expect(f.updateSchedule.mock.calls.at(-1)![2]).toMatchObject({ deadlineAt: '2026-12-03T01:00:00.000Z' });
  });

  it('rejects a pre-check command on Agent create and update routes without saving anything', async () => {
    const f = await setup();
    for (const field of [{ precondition: { command: 'test -f go' } }, { conditionCommand: 'test -f go' }, { condition: { kind: 'always' } }]) {
      const created = await f.request(f.group, { every: 15, prompt: '看看 PR 状态', ...field });
      expect(created.statusCode).toBe(400);
    }
    expect(f.requestSchedule).not.toHaveBeenCalled();
    expect(f.sendConfirmation).not.toHaveBeenCalled();
    const saved = await f.request(f.group, { every: 15, prompt: '看看 PR 状态' });
    const id = saved.json().scheduleId;
    for (const field of [{ precondition: { command: 'test -f go' } }, { precondition: null }, { conditionCommand: 'test -f go' }]) {
      expect((await f.agent('PATCH', `schedules/${id}`, field)).statusCode).toBe(400);
    }
    expect(f.updateSchedule).not.toHaveBeenCalled();
    expect(f.sendConfirmation).toHaveBeenCalledTimes(1);
  });

  it('passes the fresh-session mode through and rejects unknown modes', async () => {
    const f = await setup();
    expect((await f.request(f.group, { cron: '0 2 * * *', prompt: '更新并部署', name: '部署', mode: 'fresh' })).statusCode).toBe(200);
    expect(f.requestSchedule.mock.calls[0]![1]).toMatchObject({ name: '部署', mode: 'fresh' });
    expect((await f.request(f.group, { cron: '0 2 * * *', prompt: '更新并部署', mode: 'independent' })).statusCode).toBe(400);
    expect(f.requestSchedule).toHaveBeenCalledTimes(1);
  });

  it('defaults new recurring schedules to fresh sessions unless the user asked to continue the chat', async () => {
    const f = await setup();
    await f.request(f.group, { every: 15, prompt: '盯结论', name: 'A' });
    await f.request(f.group, { cron: '0 9 * * *', prompt: '汇总', name: 'B', mode: 'session' });
    await f.request(f.group, { at: '2099-10-17T10:00', prompt: '提醒我', name: 'C' });
    const [fresh, session, once] = f.requestSchedule.mock.calls;
    expect(fresh![1].mode).toBeUndefined();
    expect(fresh![3]).toMatchObject({ newMode: 'fresh' });
    expect(session![1].mode).toBe('session');
    expect(session![3].newMode).toBeUndefined();
    expect(once![3].newMode).toBeUndefined();
    const dryRun = await f.request(f.group, { every: 15, prompt: '盯结论', dryRun: true });
    expect(dryRun.json().effect).toContain('每次在新会话里执行');
  });

  it('works in p2p chats and for one-off times', async () => {
    const f = await setup();
    const response = await f.request(f.p2p, { at: '2099-10-17T10:00', prompt: '提醒我看发布结果' });
    expect(response.statusCode).toBe(200);
    expect(f.requestSchedule.mock.calls[0]![0]).toBe('ses_p2p');
    expect(f.requestSchedule.mock.calls[0]![1].trigger).toEqual({ kind: 'at', localDateTime: '2099-10-17T10:00' });
  });

  it('reports a saved, disabled schedule when confirmation delivery fails and retries the same schedule', async () => {
    const f = await setup();
    f.sendConfirmation.mockRejectedValueOnce(new Error('Lark confirmation unavailable'));
    const payload = { every: 15, prompt: '看看有没有结论' };
    const failed = await f.request(f.group, payload);
    expect(failed.statusCode).toBe(200);
    const result = failed.json();
    expect(result).toMatchObject({ saved: true, pendingConfirmation: true, confirmationDelivery: 'failed', scheduleId: expect.any(String),
      warning: { code: 'SCHEDULE_CONFIRMATION_DELIVERY_FAILED', message: 'Lark confirmation unavailable' },
      message: expect.stringContaining('已保存') });
    expect(result.message).toContain(`/schedule enable ${result.scheduleId}`);
    expect(result.message).toContain('相同参数');
    expect(result.message).not.toContain('已发确认卡');
    expect(f.saved.get(result.scheduleId)?.enabled).toBe(false);
    const retry = await f.request(f.group, payload);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ pendingConfirmation: true, scheduleId: result.scheduleId, message: expect.stringContaining('已发确认卡') });
    expect(f.saved.size).toBe(1);
    expect(f.sendConfirmation).toHaveBeenCalledTimes(2);
  });

  it('keeps save and delivery-target failures as errors before a schedule exists', async () => {
    const f = await setup();
    f.prepareDelivery.mockRejectedValueOnce(new Error('destination unavailable'));
    const response = await f.request(f.group, { every: 15, prompt: 'x' });
    expect(response.statusCode).toBe(500);
    expect(f.saved.size).toBe(0);
    expect(f.sendConfirmation).not.toHaveBeenCalled();
  });

  it('only accepts the current turn of an active requester and exactly one valid time', async () => {
    const f = await setup();
    expect((await f.request(f.group, { every: 15, prompt: 'x' }, 'stale-turn')).json().error.code).toBe('WORK_ITEM_TURN_EXPIRED');
    for (const payload of [{ prompt: 'x' }, { every: 15, cron: '0 9 * * *', prompt: 'x' }, { every: 0, prompt: 'x' }, { every: 15 }, { cron: 'not a cron', prompt: 'x' }, { at: '2026-02-30T09:00', prompt: 'x' }, { at: '2026-02-28T25:00', prompt: 'x' }]) {
      expect((await f.request(f.group, payload)).statusCode).toBe(400);
    }
    // 定时任务到点执行的那一轮不能再建计划，否则每次到点都会多一个。
    f.automated.add('task_1');
    expect((await f.request(f.group, { every: 15, prompt: 'x' })).json().error.code).toBe('AGENT_REQUEST_AUTOMATED');
    f.automated.clear();
    f.setActive({ taskId: 'task_1' });
    expect((await f.request(f.group, { every: 15, prompt: 'x' })).json().error.code).toBe('AGENT_REQUEST_ACTOR_REQUIRED');
    f.setActive(undefined);
    expect((await f.request(f.group, { every: 15, prompt: 'x' })).statusCode).toBe(403);
    expect(f.requestSchedule).not.toHaveBeenCalled();
    expect(f.sendConfirmation).not.toHaveBeenCalled();
  });

  it('dryRun previews the schedule and card without creating it; bad options name the parameter', async () => {
    const f = await setup();
    const preview = await f.request(f.group, { cron: '0 9 * * *', prompt: '汇总昨天的告警', dryRun: true });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ dryRun: true, needsConfirmation: true, schedule: { name: '汇总昨天的告警', prompt: '汇总昨天的告警', when: expect.any(String), nextRunAt: expect.any(String) },
      confirmCard: { body: expect.stringContaining('汇总昨天的告警') }, effect: expect.stringContaining('启用') });
    expect(f.requestSchedule).not.toHaveBeenCalled();
    expect(f.prepareDelivery).not.toHaveBeenCalled();
    expect(f.sendConfirmation).not.toHaveBeenCalled();
    const both = await f.request(f.group, { every: 15, cron: '0 9 * * *', prompt: 'x' });
    expect(both.statusCode).toBe(400);
    expect(both.json().error).toMatchObject({ code: 'INVALID_ARGUMENT', params: [{ name: '--every/--cron/--at' }], hint: expect.stringContaining('schedule create --help') });
    expect((await f.request(f.group, { every: 0, prompt: 'x' })).json().error.params).toEqual([{ name: '--every', reason: expect.any(String) }]);
    expect((await f.request(f.group, { cron: 'not a cron', prompt: 'x' })).json().error).toMatchObject({ code: 'SCHEDULE_REQUEST_INVALID', params: [{ name: '--cron' }] });
    for (const [param, when] of [['--at', { at: '2020-01-01T09:00' }], ['--cron', { cron: '0 0 30 2 *' }]] as const) {
      expect((await f.request(f.group, { ...when, prompt: 'x' })).json().error).toMatchObject({ code: 'SCHEDULE_REQUEST_INVALID', params: [{ name: param, reason: expect.stringContaining('不会再触发') }] });
    }
  });
});

describe('dutydeck agent views and actions', () => {
  it('rejects omitted and stale credentials after task or attempt changes, without borrowing the next actor', async () => {
    const f = await setup();
    const run = vi.fn(async (request: object) => ({ request }));
    const view = vi.fn(async (request: object) => ({ request }));
    f.tools.commands.set('cli_bot', run, view);
    const oldTurn = f.currentTurn();
    expect((await f.agent('GET', 'views/status')).statusCode).toBe(200);
    expect(view).toHaveBeenLastCalledWith({ sessionId: 'ses_group', taskId: 'task_1', actorId: 'ou_alice', view: 'status' });
    f.setActive({ taskId: 'task_2', attemptId: 'attempt_2', actorId: 'ou_bob' });
    for (const turn of ['', oldTurn, 'forged']) {
      expect((await f.agent('POST', 'actions/retry', {}, turn)).json().error.code).toBe('WORK_ITEM_TURN_EXPIRED');
      expect((await f.agent('GET', 'views/status', undefined, turn)).statusCode).toBe(403);
    }
    expect(run).not.toHaveBeenCalled();
    expect(view).toHaveBeenCalledOnce();
    expect((await f.agent('POST', 'actions/retry', {})).statusCode).toBe(200);
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ taskId: 'task_2', actorId: 'ou_bob' }));
    const secondTurn = f.currentTurn();
    f.setActive({ taskId: 'task_2', attemptId: 'attempt_3', actorId: 'ou_bob' });
    expect((await f.agent('POST', 'actions/retry', {}, secondTurn)).statusCode).toBe(403);
    expect((await f.agent('POST', 'actions/retry', {})).statusCode).toBe(200);
    f.setActive({ taskId: 'task_2', actorId: 'ou_bob' });
    expect((await f.agent('POST', 'actions/retry', {})).statusCode).toBe(403);
    f.setActive(undefined);
    expect((await f.agent('POST', 'actions/retry', {})).json().error.code).toBe('AGENT_REQUEST_ACTOR_REQUIRED');
    f.setActive({ taskId: 'task_1', attemptId: 'attempt_1', actorId: 'ou_alice' });
    f.automated.add('task_1');
    expect((await f.agent('GET', 'views/queue')).json().error.code).toBe('AGENT_REQUEST_AUTOMATED');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('actions turn parameters into the same slash command and pass dryRun through; bad parameters are named', async () => {
    const f = await setup();
    const run = vi.fn(async (request: object) => ({ request }));
    f.tools.commands.set('cli_bot', run, vi.fn());
    const created = await f.agent('POST', 'actions/session.new', { agent: 'claude', task: '修复登录页报错', dryRun: true });
    expect(created.statusCode).toBe(200);
    expect(run).toHaveBeenLastCalledWith({ sessionId: 'ses_group', taskId: 'task_1', actorId: 'ou_alice', command: '/new --agent claude -- 修复登录页报错', action: 'session.new', dryRun: true });
    await f.agent('POST', 'actions/access.grant', { members: ['Bob'] });
    expect(run).toHaveBeenLastCalledWith({ sessionId: 'ses_group', taskId: 'task_1', actorId: 'ou_alice', command: '/grant @Bob', action: 'access.grant', dryRun: false, members: ['Bob'] });
    // --member '@' 规范化后为空：dry-run 和真实执行都拒绝，不会变成对全群生效的命令。
    for (const [path, payload] of [['actions/access.grant', { members: ['@'], dryRun: true }], ['actions/access.grant', { members: ['@'] }], ['actions/access.revoke', { members: ['@ '] }]] as const) {
      const empty = await f.agent('POST', path, payload);
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error).toMatchObject({ code: 'INVALID_ARGUMENT', params: [{ name: '--member' }] });
    }
    const bad = await f.agent('POST', 'actions/queue.cancel', { index: 0 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatchObject({ code: 'INVALID_ARGUMENT', params: [{ name: '<编号>', reason: '从 1 开始' }] });
    expect((await f.agent('POST', 'actions/retry', { dryRun: 'yes' })).json().error.params).toEqual([{ name: '--dry-run', reason: '不带值' }]);
    expect((await f.agent('POST', 'actions/nope', {})).json().error).toMatchObject({ code: 'AGENT_ACTION_UNKNOWN', params: [{ name: '<命令>' }] });
    expect((await f.agent('GET', 'views/nope')).json().error).toMatchObject({ code: 'AGENT_ACTION_UNKNOWN', params: [{ name: '<命令>', reason: expect.stringContaining('status') }] });
    expect((await f.agent('GET', 'views/tasks?page=0')).json().error).toMatchObject({ code: 'INVALID_ARGUMENT', params: [{ name: '--page' }] });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('Agent commands', () => {
  it('forwards the command to the bot that owns the session, as the turn requester', async () => {
    const f = await setup();
    // 机器人的监听没在运行：不能代办。
    expect((await f.command({ command: '/status' })).json().error.code).toBe('AGENT_COMMAND_UNAVAILABLE');
    const handler = vi.fn(async () => ({ executed: true }));
    f.tools.commands.set('cli_bot', handler);
    const response = await f.command({ command: '  /new --agent claude -- 修复登录页报错 ' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ executed: true });
    expect(handler).toHaveBeenCalledWith({ sessionId: 'ses_group', taskId: 'task_1', actorId: 'ou_alice', command: '/new --agent claude -- 修复登录页报错' });
  });

  it('only runs for the current turn of an active requester that no schedule started', async () => {
    const f = await setup();
    const handler = vi.fn(async () => ({ executed: true }));
    f.tools.commands.set('cli_bot', handler);
    expect((await f.command({ command: '/status' }, 'stale-turn')).json().error.code).toBe('WORK_ITEM_TURN_EXPIRED');
    expect((await f.command({ command: '' })).statusCode).toBe(400);
    f.automated.add('task_1');
    expect((await f.command({ command: '/status' })).json().error.code).toBe('AGENT_REQUEST_AUTOMATED');
    f.automated.clear();
    f.setActive({ taskId: 'task_1' });
    expect((await f.command({ command: '/status' })).json().error.code).toBe('AGENT_REQUEST_ACTOR_REQUIRED');
    expect(handler).not.toHaveBeenCalled();
  });
});

it('treats schedule, CI and PR follow-up rounds as automated, and Lark or Web requests as not', () => {
  expect(isAutomatedRequest({ namespace: 'schedule', key: 'occurrence_1' })).toBe(true);
  expect(isAutomatedRequest({ namespace: 'automation', key: 'ci_1' })).toBe(true);
  expect(isAutomatedRequest({ namespace: 'runtime', key: 'ci-webhook:sub_1:fix:1:abc1234' })).toBe(true);
  expect(isAutomatedRequest({ namespace: 'runtime', key: 'pull-request:pr_1:ci:1' })).toBe(true);
  expect(isAutomatedRequest({ namespace: 'lark', key: 'om_1' })).toBe(false);
  expect(isAutomatedRequest({ namespace: 'runtime', key: 'request_1' })).toBe(false);
  expect(isAutomatedRequest(undefined)).toBe(false);
});


it('forwards settings operations using only the active human turn identity', async () => {
  const h = await setup();
  const settings = vi.fn(async () => ({ busyTriage: false }));
  h.tools.commands.set('cli_bot', vi.fn(), undefined, settings);
  expect((await h.agent('GET', 'settings')).statusCode).toBe(200);
  expect(settings).toHaveBeenLastCalledWith({ sessionId: h.group.id, taskId: 'task_1', actorId: 'ou_alice', action: 'show' });
  expect((await h.agent('POST', 'settings', { pairs: ['busyTriage=true'], dryRun: true })).statusCode).toBe(200);
  expect(settings).toHaveBeenLastCalledWith({ sessionId: h.group.id, taskId: 'task_1', actorId: 'ou_alice', action: 'set', pairs: ['busyTriage=true'], dryRun: true });
  const calls = settings.mock.calls.length;
  for (const body of [{ pairs: [] }, { pairs: ['busyTriage=true'], actorId: 'ou_admin' }, { pairs: ['busyTriage=true'], dryRun: 'true' }]) {
    expect((await h.agent('POST', 'settings', body)).statusCode).toBe(400);
  }
  h.automated.add('task_1');
  expect((await h.agent('GET', 'settings')).statusCode).toBe(403);
  expect(settings).toHaveBeenCalledTimes(calls);
});


it('does not accept a client-provided schedule origin or actor', async () => {
  const h = await setup();
  for (const extra of [{ replyMessageId: 'om_forged' }, { actorId: 'ou_admin' }, { origin: { appId: 'cli_bot', chatId: 'oc_other', messageId: 'om_forged' } }]) {
    expect((await h.agent('POST', 'schedules', { prompt: '看 CI', cron: '0 9 * * *', ...extra })).statusCode).toBe(400);
  }
  expect(h.requestSchedule).not.toHaveBeenCalled(); expect(h.prepareDelivery).not.toHaveBeenCalled(); expect(h.sendConfirmation).not.toHaveBeenCalled();
});


it('updates an existing visible plan by id and preserves the id through the agent tool', async () => {
  const f = await setup();
  const created = await f.agent('POST', 'schedules', { prompt: '旧内容', name: '定时检查', every: 15 });
  expect(created.statusCode).toBe(200);
  const id = created.json().scheduleId;
  const updated = await f.agent('PATCH', `schedules/${encodeURIComponent(id)}`, { prompt: '新内容', every: 30 });
  expect(updated.statusCode).toBe(200);
  expect(updated.json()).toMatchObject({ scheduleId: id, updated: true, pendingConfirmation: true });
  expect(f.saved.size).toBe(1);
  expect(f.saved.get(id)).toMatchObject({ id, prompt: '新内容', trigger: { kind: 'interval', everySeconds: 1800 }, enabled: false });
  expect(f.updateSchedule).toHaveBeenCalledWith(f.group.id, id, expect.objectContaining({ expectedRevision: 1, enabled: false }), 'ou_alice');
  expect((await f.agent('PATCH', 'schedules/invisible', { prompt: 'other' })).statusCode).toBe(404);
  f.automated.add('task_1');
  expect((await f.agent('PATCH', `schedules/${encodeURIComponent(id)}`, { prompt: 'not permitted' })).statusCode).toBe(403);
  expect(f.updateSchedule).toHaveBeenCalledTimes(1);
});


it('rejects a dry-run create against an enabled recurring plan without mutating it', async () => {
  const f = await setup();
  const created = await f.agent('POST', 'schedules', { prompt: '原内容', name: '巡检', every: 15 });
  const id = created.json().scheduleId;
  const original = { ...f.saved.get(id)!, enabled: true };
  f.saved.set(id, original);
  const preview = await f.agent('POST', 'schedules', { prompt: '不能自动改动', name: '巡检', every: 30, dryRun: true });
  expect(preview.statusCode).toBe(409); expect(preview.json().error.code).toBe('MATTER_SCHEDULE_EXISTS');
  expect(f.saved.get(id)).toEqual(original); expect(f.requestSchedule).toHaveBeenCalledTimes(1);
});


describe('agent commands during listener startup', () => {
  const paths = [
    ['POST', 'commands', { command: '/status' }], ['POST', 'actions/retry', {}],
    ['GET', 'views/status'], ['GET', 'settings'], ['POST', 'settings', { pairs: ['busyTriage=true'] }]
  ] as const;
  it.each(['ready', 'disabled', 'failed', 'timeout', 'expired turn'] as const)('%s', async outcome => {
    const listener = await pendingListener(outcome === 'disabled');
    try {
      let allWaiting!: () => void;
      const entered = new Promise<void>(resolve => { allWaiting = resolve; });
      const wait = vi.fn((id: string) => {
        if (wait.mock.calls.length === paths.length) allWaiting();
        return listener.pool.waitForReady(id);
      });
      const f = await setup(wait);
      const run = vi.fn(async () => ({ ok: true }));
      // Handlers may already exist while recovery is pending, including a previous registration.
      if (outcome !== 'ready') f.tools.commands.set('cli_bot', run, run, run);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const responded = vi.fn();
      const results = Promise.all(paths.map(([method, path, body]) => f.agent(method, path, body).then(r => { responded(); return r; })));
      await Promise.race([entered, results]);
      if (outcome !== 'disabled') {
        expect(run).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(29_999);
        expect(responded).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
      }
      if (outcome === 'expired turn') f.setActive({ taskId: 'task_1', actorId: 'ou_alice', attemptId: 'attempt_2' });
      if (outcome === 'ready') f.tools.commands.set('cli_bot', run, run, run);
      if (outcome === 'failed') listener.fail();
      if (outcome === 'ready' || outcome === 'expired turn') listener.finish();
      if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(1);
      for (const result of await results) {
        expect(result.statusCode).toBe(outcome === 'ready' ? 200 : outcome === 'expired turn' ? 403 : 503);
        if (result.statusCode === 503) expect(result.json().error.code).toBe('AGENT_COMMAND_UNAVAILABLE');
      }
      listener.finish();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(run).toHaveBeenCalledTimes(outcome === 'ready' ? paths.length : 0);
      expect(wait.mock.calls).toEqual(paths.map(() => ['cli_bot']));
    } finally { vi.useRealTimers(); await listener.close(); }
  });
});

it('checks the signed human turn before handing a risk request to the listener', async () => {
  const f = await setup();
  f.setActive({ taskId: 'task_example', attemptId: 'attempt_example', actorId: 'ou_requester' });
  const handler = vi.fn(async () => ({ pendingApproval: true, approvers: ['Admin'] }));
  f.tools.commands.set('cli_bot', vi.fn(), undefined, undefined, handler);
  const data = { summary: 'Publish the reviewed changes', command: 'publish example' };
  expect((await f.agent('POST', 'risk/requests', data, 'old-turn')).statusCode).toBe(403);
  f.automated.add('task_example');
  expect((await f.agent('POST', 'risk/requests', data)).statusCode).toBe(403);
  f.automated.clear();
  expect((await f.agent('POST', 'risk/requests', { ...data, actorId: 'ou_admin' })).statusCode).toBe(400);
  expect(handler).not.toHaveBeenCalled();
  expect((await f.agent('POST', 'risk/requests', data)).json()).toEqual({ pendingApproval: true, approvers: ['Admin'] });
  expect(handler).toHaveBeenCalledWith({ ...data, sessionId: f.group.id, actorId: 'ou_requester', taskId: 'task_example', turnToken: f.currentTurn() });
});

describe('event waits and group ownership', () => {
  it('turns --wait and --max-wait into a one-shot schedule and keeps the default conversation mode', async () => {
    const f = await setup();
    const before = Date.now();
    const created = await f.agent('POST', 'schedules', { prompt: '按回复继续', wait: 'reply', target: 'om_question', from: 'ou_bob', maxWait: '8h', group: true, runAs: 'responsible', responsible: 'ou_carol' });
    expect(created.statusCode).toBe(200);
    const [, input, , receipt] = f.requestSchedule.mock.calls[0]!;
    expect(input).toMatchObject({ trigger: { kind: 'at' }, wait: { kind: 'reply', messageId: 'om_question', fromOpenId: 'ou_bob' }, ownership: { scope: 'group', responsibleId: 'ou_carol', identityRule: 'responsible' } });
    const until = Date.parse(`${(input.trigger as { localDateTime: string }).localDateTime}+08:00`);
    expect(Math.abs(until - before - 8 * 3_600_000)).toBeLessThan(60_000);
    expect(receipt!.newMode).toBeUndefined();
  });

  it.each([
    [{ wait: 'reply' }, '--max-wait'],
    [{ wait: 'reply', maxWait: '40d' }, '--max-wait'],
    [{ wait: 'reply', maxWait: '8h', every: 5 }, '--every/--cron/--at'],
    [{ wait: 'session', maxWait: '8h' }, '--target'],
    [{ wait: 'ci', maxWait: '8h', from: 'ou_bob' }, '--from'],
    [{ wait: 'ci', maxWait: '8h', result: 'merged' }, '--result'],
    [{ wait: 'pr', maxWait: '8h', repeat: true }, '--repeat'],
    [{ wait: 'reply', maxWait: '8h', target: 'not-a-message' }, '--target'],
    [{ every: 5, onTimeout: 'notify' }, '--on-timeout'],
    [{ every: 5, responsible: 'ou_bob' }, '--responsible']
  ])('rejects %j and names the parameter', async (fields, name) => {
    const f = await setup();
    const response = await f.agent('POST', 'schedules', { prompt: '继续', ...fields });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain(name);
    expect(f.requestSchedule).not.toHaveBeenCalled();
  });

  it('previews a wait without creating it', async () => {
    const f = await setup();
    const response = await f.agent('POST', 'schedules', { prompt: '继续', wait: 'ci', result: 'success', maxWait: '2h', dryRun: true });
    expect(response.json()).toMatchObject({ dryRun: true, schedule: { wait: { kind: 'ci', result: 'success' } } });
    expect(f.requestSchedule).not.toHaveBeenCalled();
  });
});

it('takes the requester and attempt of a guarded operation from the signed turn, never from the hook body', async () => {
  const f = await setup();
  f.setActive({ taskId: 'task_example', attemptId: 'attempt_example', actorId: 'ou_requester' });
  const handler = vi.fn(async () => ({ decision: 'deny', reason: '等确认' }));
  f.tools.commands.set('cli_bot', vi.fn(), undefined, undefined, handler);
  const operation = { kind: 'command', name: 'Bash', text: 'npm publish', cwd: '/work' };
  expect((await f.agent('POST', 'risk/operations', operation, 'old-turn')).statusCode).toBe(403);
  for (const forged of [{ category: 'none' }, { attemptId: 'other' }, { actorId: 'ou_admin' }]) expect((await f.agent('POST', 'risk/operations', { ...operation, ...forged })).statusCode).toBe(400);
  f.automated.add('task_example');
  expect((await f.agent('POST', 'risk/operations', operation)).statusCode).toBe(403);
  f.automated.clear();
  expect(handler).not.toHaveBeenCalled();
  expect((await f.agent('POST', 'risk/operations', { ...operation, useId: 'use', description: 'Publish\n the package' })).json()).toEqual({ decision: 'deny', reason: '等确认' });
  expect(handler).toHaveBeenCalledWith({ sessionId: f.group.id, actorId: 'ou_requester', taskId: 'task_example', turnToken: f.currentTurn(), command: 'npm publish', summary: 'Publish the package',
    operation: { ...operation, useId: 'use', attemptId: 'attempt_example' } });
});
