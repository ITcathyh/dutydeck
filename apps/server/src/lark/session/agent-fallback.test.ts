import { handleCancel } from '../handlers/task-commands.js';
import { LarkTaskInbox } from '../inbox/task-inbox.js';
import { larkBotsConfigKey } from '../../bots/config.js';
import { createTestLarkCoordinator } from '../coordinator/test-fixture.js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { claudeApiError } from '../../../../../packages/pty-driver/src/transcript/claude.js';
import { RuntimeError, type Session } from '@dutydeck/shared';
import { larkAgentUnavailableReason, larkFallbackHasActivity } from './agent-fallback.js';
import { findPersistedLarkSession, resolveLarkSession, takeLarkNewSessionNote } from './resolver.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkGroup } from '../coordinator/coordinator.js';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach(clean => clean()); vi.restoreAllMocks(); });

function fixture() {
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  const config: StoredLarkConfig = { appId: 'app', appSecret: 'fixture', defaultAgentId: 'primary', fallbackAgentId: 'spare', defaultModel: 'primary-model', defaultReasoningEffort: 'high', permissionMode: 'ask' };
  const sessions: Session[] = [];
  const runtime = {
    listAgents: vi.fn(async () => [{ id: 'primary', protocol: 'acp' }, { id: 'spare', protocol: 'acp' }]),
    listSessions: vi.fn(async () => sessions), getSession: vi.fn(async (id: string) => sessions.find(item => item.id === id)),
    start: vi.fn(async (input: any) => {
      if (input.agentId === 'primary') throw new RuntimeError('START_FAILED', 'command missing', 503);
      const session = { ...input, protocol: 'acp', id: `session-${sessions.length}`, runId: 'run', state: 'idle', cwd: '/tmp', createdAt: '2026-01-01', updatedAt: '2026-01-01' } as Session;
      sessions.push(session); return session;
    }), stop: vi.fn(async () => {})
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const resolve = (group: LarkGroup = { tail: Promise.resolve() }, options?: any) => resolveLarkSession(runtime as any, log, group, config, 'chat', 'p2p', 'p2p', repos.channelMappings, options);
  return { repos, config, runtime, sessions, resolve };
}

describe('fallback session resolution', () => {
  it('switches startup failure without carrying the primary model, persists and reuses the fallback', async () => {
    const h = fixture();
    const session = await h.resolve();
    expect(session.agentId).toBe('spare');
    expect(h.runtime.start.mock.calls[1][0]).not.toHaveProperty('model');
    expect(h.runtime.start.mock.calls[1][0]).not.toHaveProperty('reasoningEffort');
    expect(takeLarkNewSessionNote(session)).toContain('command missing');
    expect((await findPersistedLarkSession(h.runtime as any, h.config, 'chat', 'p2p', 'p2p', h.repos.channelMappings))?.id).toBe(session.id);
    expect(await h.resolve()).toBe(session);
    expect(h.runtime.start).toHaveBeenCalledTimes(2);
    h.config.fallbackAgentId = undefined;
    expect(await h.resolve()).toBe(session);
    h.config.fallbackAgentId = 'another-spare';
    expect(await h.resolve()).toBe(session);
    expect(h.runtime.stop).not.toHaveBeenCalled();
  });

  it('uses the configured fallback model only after primary startup fails', async () => {
    const h = fixture();
    h.config.fallbackModel = 'gpt-6.1-sol';
    const session = await h.resolve();
    expect(h.runtime.start.mock.calls[0][0]).toMatchObject({ agentId: 'primary', model: 'primary-model', reasoningEffort: 'high' });
    expect(h.runtime.start.mock.calls[1][0]).toMatchObject({ agentId: 'spare', model: 'gpt-6.1-sol' });
    expect(h.runtime.start.mock.calls[1][0]).not.toHaveProperty('reasoningEffort');
    h.config.fallbackModel = 'changed-model';
    expect(await h.resolve()).toBe(session);
    expect(h.runtime.start).toHaveBeenCalledTimes(2);
  });

  it.each(['manual', 'weighted'])('does not apply the fallback model to %s selection of the same Agent', async selection => {
    const h = fixture();
    h.config.fallbackModel = 'fallback-only';
    if (selection === 'weighted') h.config.defaultAgentWeights = [{ agentId: 'spare', weight: 100 }];
    await h.resolve(undefined, selection === 'manual' ? { agentId: 'spare' } : undefined);
    expect(h.runtime.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'spare' }));
    expect(h.runtime.start.mock.calls[0][0]).not.toHaveProperty('model');
  });

  it('uses the fallback directly when a cached login check confirms the primary is unavailable', async () => {
    const h = fixture();
    Object.assign(h.runtime, { getAgentAvailability: (id: string) => id === 'primary' ? { reason: 'signed out' } : undefined,
      checkAgentAvailability: vi.fn(async () => ({ reason: 'signed out' })) });
    expect((await h.resolve()).agentId).toBe('spare');
    expect(h.runtime.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'spare' }));
  });

  it('handles a removed primary and validates fallback approval support', async () => {
    const h = fixture();
    h.runtime.listAgents.mockResolvedValue([{ id: 'spare', protocol: 'pty-cli' }]);
    await expect(h.resolve()).rejects.toMatchObject({ code: 'LARK_AGENT_FALLBACK_FAILED', message: expect.stringContaining('飞书无法逐项审批') });
    expect(h.runtime.start).not.toHaveBeenCalled();
  });

  it.each([{ agentId: 'primary' }, { model: 'explicit-model' }, { reasoningEffort: 'low' }, { nativeForkSessionId: 'parent' }])('preserves an explicit launch option %j without switching', async options => {
    const h = fixture();
    await expect(h.resolve(undefined, options)).rejects.toMatchObject({ code: 'START_FAILED' });
    expect(h.runtime.start).toHaveBeenCalledTimes(1);
  });

  it('does not retry the fallback when weight routing already selected it', async () => {
    const h = fixture();
    h.config.defaultAgentWeights = [{ agentId: 'spare', weight: 100 }];
    h.runtime.start.mockRejectedValue(new RuntimeError('START_FAILED', 'spare unavailable', 503));
    await expect(h.resolve()).rejects.toThrow('spare unavailable');
    expect(h.runtime.start).toHaveBeenCalledTimes(1);
  });

  it('returns a fallback startup failure after exactly two attempts', async () => {
    const h = fixture();
    h.runtime.start.mockRejectedValue(new RuntimeError('START_FAILED', 'unavailable', 503));
    await expect(h.resolve()).rejects.toThrow('unavailable');
    expect(h.runtime.start.mock.calls.map(([input]) => input.agentId)).toEqual(['primary', 'spare']);
  });

  it('does not switch for workspace or permission errors', async () => {
    const h = fixture();
    h.runtime.start.mockRejectedValue(new RuntimeError('WORKSPACE_PREPARATION_FAILED', 'invalid cwd', 422));
    await expect(h.resolve()).rejects.toThrow('invalid cwd');
    expect(h.runtime.start).toHaveBeenCalledTimes(1);
  });
});

it.each(['USER_CANCELLED', 'PERMISSION_DENIED', 'WORKSPACE_UNAVAILABLE', 'AGENT_IDLE_TIMEOUT', 'DRIVER_RESULT_UNKNOWN'])('does not classify %s as provider unavailable', code => {
  expect(larkAgentUnavailableReason({ code, message: 'not available' })).toBeUndefined();
});

it('recognizes typed ACP quota failures and keeps terminal status and completion out of activity', () => {
  expect(larkAgentUnavailableReason({ code: 'ACP_PROVIDER_TERMINAL_ERROR', detailCode: 'usage_limit_exceeded', message: 'quota exhausted' })).toBe('quota exhausted');
  expect(larkFallbackHasActivity({ type: 'raw_terminal', data: { text: 'status screen' } } as any)).toBe(false);
  expect(larkFallbackHasActivity({ type: 'completed', data: { stopReason: 'end_turn' } } as any)).toBe(false);
  expect(larkFallbackHasActivity({ type: 'permission_request', data: {} } as any)).toBe(true);
  expect(larkFallbackHasActivity({ type: 'status', data: { state: 'program_status', programState: 'blocked', kind: 'permission' } } as any)).toBe(true);
});


it.each([503, undefined, 400, 403])('classifies the real Claude transcript mapper unknown API error at HTTP %s', apiErrorStatus => {
  const event = claudeApiError({ isApiErrorMessage: true, error: 'unknown', apiErrorStatus,
    message: { content: [{ type: 'text', text: 'API Error: upstream request failed' }] } });
  expect(event?.type).toBe('error');
  expect(Boolean(larkAgentUnavailableReason(event?.data))).toBe(apiErrorStatus === undefined || apiErrorStatus >= 500);
});


it.each(['queued', 'running', 'new-turn', 'cancelled'] as const)('rechecks %s arriving while fallback handoff is being read', async change => {
  const h = fixture();
  const primary = { id: 'primary-session', agentId: 'primary', sourceId: 'app:chat:p2p', cwd: '/tmp' } as Session;
  const group = { tail: Promise.resolve(), sessionId: primary.id, epoch: 0 } as LarkGroup;
  const runtime = { ...h.runtime, getTasks: vi.fn(async () => [{ id: 'failed-task', status: 'failed' }]) };
  const coordinator = createTestLarkCoordinator(h.config, runtime as any, {} as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    Math.random, undefined, undefined, h.repos.channelMappings);
  const task = { id: 'request', group, config: h.config, event: { messageId: 'om_request', chatId: 'chat', chatType: 'p2p' },
    sessionId: primary.id, runtimeTaskId: 'failed-task', turn: 1, epoch: 0, state: 'failed' } as any;
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(coordinator.parts.routing, 'newSessionHandoff').mockImplementation(async () => { entered(); await gate; return 'handoff'; });
  const recovering = coordinator.parts.runner.recoverFallbackSession(task, primary, 'rate limit', false);
  await reading;
  if (change === 'new-turn') task.turn++;
  else if (change === 'cancelled') task.interruptRequested = true;
  else coordinator.parts.state.tasks.set('other', { ...task, id: 'other', group, state: change });
  release();
  expect(await recovering).toBe(false);
  expect(group.sessionId).toBe(primary.id);
  expect(group.retiredSessionIds?.has(primary.id)).not.toBe(true);
  expect(runtime.start).not.toHaveBeenCalled();
  coordinator.stop();
});

// Subscription Claude waits out a usage limit and later continues the same request by itself;
// the old session must be stopped before the switch is persisted and the fallback dispatched.
function quotaSwitch(stop?: (id: string) => Promise<void>) {
  const h = fixture();
  const primary = { id: 'primary-session', agentId: 'primary', sourceId: 'app:chat:p2p', cwd: '/tmp' } as Session;
  const group = { tail: Promise.resolve(), sessionId: primary.id, sessionConfigKey: 'primary-key', epoch: 0 } as LarkGroup;
  const runtime = { ...h.runtime, getTasks: vi.fn(async () => [{ id: 'failed-task', status: 'failed', currentAttemptId: 'attempt-1' }]) };
  if (stop) runtime.stop.mockImplementation(stop);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  h.config.listening = true;
  const coordinator = createTestLarkCoordinator(h.config, runtime as any, {} as any, log, Math.random, undefined, undefined, h.repos.channelMappings,
    undefined, undefined, undefined, { store: h.repos.config });
  const event = { messageId: 'om_request', chatId: 'chat', chatType: 'p2p', senderOpenId: 'ou_author' };
  const inbox = { appId: 'app', boot: 'original', event, state: 'accepted', turn: 1, taskId: 'failed-task', sessionId: primary.id,
    request: { prompt: 'fix the build', scopeId: 'p2p', resources: [] } };
  h.repos.transaction(tx => {
    tx.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    tx.config.set('lark.inbox.app.om_request', JSON.stringify(inbox));
  });
  const task = { id: 'om_request', group, config: h.config, event, prompt: 'fix the build', inbox,
    sessionId: primary.id, runtimeTaskId: 'failed-task', turn: 1, epoch: 0, state: 'failed', events: [] } as any;
  vi.spyOn(coordinator.parts.routing, 'newSessionHandoff').mockResolvedValue('handoff');
  const order: string[] = [];
  runtime.stop.mockImplementationOnce(async (id: string) => { order.push('stop'); await stop?.(id); });
  coordinator.parts.state.tasks.set(task.id, task);
  const save = coordinator.parts.core.inbox.update.bind(coordinator.parts.core.inbox);
  const persist = vi.spyOn(coordinator.parts.core.inbox, 'update').mockImplementation(async (...args) => { order.push('persist'); return save(...args); });
  const runTurn = vi.spyOn(coordinator.parts.runner, 'runTurn').mockImplementation(async () => { order.push('dispatch'); });
  onTestFinished(() => coordinator.stop());
  const cancel = async (entry: 'command' | 'button', operator = 'ou_author') => {
    if (entry === 'button') return coordinator.handleAction({ action: 'interrupt', task_id: task.id, turn: '1' }, operator);
    const replyCard = vi.fn();
    const { core, state, runner } = coordinator.parts;
    await handleCancel({ event: { ...event, senderOpenId: operator, messageId: 'om_stop' }, group, sessionId: group.sessionId,
      config: h.config, tasks: state.tasks, runtime: state.runtime, replyCard, preparingTurn: runner.preparingTurn.bind(runner),
      isInterruptOperatorAllowed: core.isInterruptOperatorAllowed.bind(core), requesterOnlyReason: core.requesterOnlyReason.bind(core),
      cancelPreparingTurns: runner.cancelPreparingTurns.bind(runner) } as any);
    const [title, content] = replyCard.mock.calls[0]!;
    return { type: title === '/cancel 已受理' ? 'success' : 'warning', content };
  };
  return { runtime, log, coordinator, primary, group, task, order, persist, runTurn, cancel, repos: h.repos };
}

describe.each(['button', 'command'] as const)('quota handoff interruption via %s', entry => {
  it.each(['read', 'stop', 'commit'] as const)('cancellation wins while paused at %s, even after inbox recovery', async phase => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    const ready = new Promise<void>(done => { entered = done; });
    const pause = async () => { entered(); await gate; };
    const s = quotaSwitch(phase === 'stop' ? pause : undefined);
    if (phase === 'read') vi.mocked(s.coordinator.parts.routing.newSessionHandoff).mockImplementation(async () => { await pause(); return 'handoff'; });
    if (phase === 'commit') {
      const cas = s.repos.config.compareAndSet!.bind(s.repos.config);
      vi.spyOn(s.repos.config, 'compareAndSet').mockImplementation(async (key, old, next) => {
        if (key === 'lark.inbox.app.om_request' && next && JSON.parse(next).fallbackFromSessionId) await pause();
        return cas(key, old, next);
      });
    }
    const switching = s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'rate limit', false, 'claude_api_rate_limit');
    await ready;
    try {
      expect((await s.cancel(entry, 'ou_other')).type).not.toBe('success');
      expect(await s.cancel(entry)).toMatchObject({ type: 'success', content: expect.stringContaining('已取消') });
      const restarted = new LarkTaskInbox(s.repos.config);
      expect(await restarted.recoverable('app')).toEqual([]);
      expect(await restarted.lookup('app', 'om_request')).toMatchObject({ state: 'accepted', taskId: 'failed-task', turn: 1,
        quotaSwitch: { status: 'cancelled', attemptId: 'attempt-1', taskId: 'failed-task', turn: 1 } });
    } finally { release(); }
    expect(await switching).toBe(false);
    expect(s.runTurn).not.toHaveBeenCalled();
    expect(s.task.launchOptions).toBeUndefined();
    expect(await new LarkTaskInbox(s.repos.config).recoverable('app')).toEqual([]);
  });
});

it.each(['button', 'command'] as const)('a %s authorized across the commit interrupts only the accepted replacement attempt', async entry => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const s = quotaSwitch(() => gate);
  const core = s.coordinator.parts.core;
  const interrupt = vi.fn(async () => ({ interrupted: true }));
  Object.assign(s.coordinator.parts.state.runtime, { interrupt, getTask: async (sessionId: string, id: string) => ({
    status: 'running', id, sessionId, currentAttemptId: 'attempt-2' }) });
  const switchResult = s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'rate limit', false, 'claude_api_rate_limit');
  await vi.waitFor(() => expect(s.runtime.stop).toHaveBeenCalledOnce());
  s.runTurn.mockImplementationOnce(async task => {
    Object.assign(task, { turn: 2, runtimeTaskId: 'replacement-task', sessionId: 'replacement', state: 'running', submissionStarted: true });
    await core.inbox.update(task.inbox!, { state: 'accepted', taskId: task.runtimeTaskId, sessionId: task.sessionId });
  });
  const allowed = core.isInterruptOperatorAllowed.bind(core);
  const authorization = vi.spyOn(core, 'isInterruptOperatorAllowed').mockImplementationOnce(async (...args) => {
    const permitted = await allowed(...args);
    release();
    expect(await switchResult).toBe(true);
    return permitted;
  });
  expect(await s.cancel(entry)).toMatchObject({ type: 'success', content: expect.stringContaining('已请求中断') });
  expect(authorization.mock.calls.map(args => args[3])).toEqual([s.primary.id, 'replacement']);
  expect(interrupt).toHaveBeenCalledExactlyOnceWith('replacement', 'replacement-task', 'ou_author', undefined, 'attempt-2');
  expect(s.runTurn).toHaveBeenCalledTimes(1);
  expect((await core.inbox.lookup('app', 'om_request'))?.quotaSwitch?.status).toBe('accepted');
  expect(await s.cancel('button')).toMatchObject({ type: 'warning' });
  expect(interrupt).toHaveBeenCalledTimes(1);
});

it.each(['claude_api_rate_limit', 'claude_api_billing_error'] as const)('stops the old session, then persists and dispatches the fallback for %s', async code => {
  const s = quotaSwitch();
  expect(await s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'Provider unavailable', false, code)).toBe(true);
  expect(s.runtime.stop).toHaveBeenCalledTimes(1);
  expect(s.runtime.stop).toHaveBeenCalledWith(s.primary.id);
  expect(s.order).toEqual(['stop', 'persist', 'dispatch']);
  expect(s.task.launchOptions).toMatchObject({ agentId: 'spare', automaticFallback: true });
  expect(s.group.retiredSessionIds?.has(s.primary.id)).toBe(true);
});

it('does not switch or stop for a stale quota error from another attempt of the task', async () => {
  const s = quotaSwitch();
  expect(await s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'quota', false, 'claude_api_rate_limit', 'old-attempt')).toBe(false);
  expect(s.order).toEqual([]);
});

it('keeps the old session running when the switch is not for a Claude quota failure', async () => {
  const s = quotaSwitch();
  expect(await s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'Provider unavailable', false)).toBe(true);
  expect(s.runtime.stop).not.toHaveBeenCalled();
  expect(s.order).toEqual(['persist', 'dispatch']);
});

it.each([
  ['an unverified stop', () => Promise.reject(new RuntimeError('DRIVER_STOP_UNVERIFIED', 'Driver physical resource exit is unverified', 409))],
  ['a stop that never returns', () => new Promise<void>(() => {})]
])('does not switch after %s and hands the scope back to the old session', async (_name, stop) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const s = quotaSwitch(stop);
    const recovering = s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'Provider unavailable', false, 'claude_api_rate_limit');
    for (let tick = 0; tick < 1_000 && !s.runtime.stop.mock.calls.length; tick++) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await recovering).toBe(false);
    expect(s.order).toEqual(['stop']);
    expect(s.persist).not.toHaveBeenCalled();
    expect(s.runTurn).not.toHaveBeenCalled();
    expect(s.group).toMatchObject({ sessionId: s.primary.id, sessionConfigKey: 'primary-key' });
    expect(s.group.retiredSessionIds?.has(s.primary.id)).toBe(false);
    expect(s.task.launchOptions).toBeUndefined();
    expect(s.task.retryMaterialPrompt).toBeUndefined();
    // The note belongs to this result card only; a retry must not carry it into the next turn.
    expect(s.task.fallbackResultNote).toBe('旧会话未能确认停止，没有自动切换到兜底 Agent spare。');
    // The old session may still continue by itself, so the card keeps hiding retry.
    expect(s.task.quotaSessionStopped).toBe(false);
    expect(s.task.retryable).toBeUndefined();
    expect(s.task.fallbackNote).toBeUndefined();
    expect(s.log.warn).toHaveBeenCalledWith(expect.objectContaining({ sessionId: s.primary.id }), expect.stringContaining('未能确认停止'));
  } finally { vi.useRealTimers(); }
});

const stoppedNote = '原会话已停止，没有切换到兜底 Agent spare。需要时请在额度恢复后重新发送原消息。';

// While waiting for the old session to stop, the scope keeps serving new messages and commands.
it.each(['rebound', 'queued', 'cancelled'] as const)('does not dispatch the fallback when the scope changed (%s) while the old session was stopping', async change => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const s = quotaSwitch(() => gate);
  const recovering = s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'Provider unavailable', false, 'claude_api_rate_limit');
  for (let tick = 0; tick < 1_000 && !s.runtime.stop.mock.calls.length; tick++) await Promise.resolve();
  expect(s.group.sessionId).toBeUndefined();
  if (change === 'rebound') s.group.sessionId = 'newer-primary-session';
  else if (change === 'queued') s.coordinator.parts.state.tasks.set('other', { ...s.task, id: 'other', group: s.group, state: 'queued' });
  else s.task.interruptRequested = true;
  release();
  expect(await recovering).toBe(false);
  expect(s.order).toEqual(['stop']);
  expect(s.persist).not.toHaveBeenCalled();
  expect(s.runTurn).not.toHaveBeenCalled();
  expect(s.runtime.stop).toHaveBeenCalledExactlyOnceWith(s.primary.id);
  // The stopped session is not handed back; a newer binding is left alone.
  expect(s.group.sessionId).toBe(change === 'rebound' ? 'newer-primary-session' : undefined);
  expect(s.group.retiredSessionIds?.has(s.primary.id)).toBe(true);
  expect(s.task.launchOptions).toBeUndefined();
  expect(s.task.retryMaterialPrompt).toBeUndefined();
  expect(s.task.fallbackNote).toBeUndefined();
  expect(s.task.fallbackResultNote).toBe(stoppedNote);
  expect(s.task.quotaSessionStopped).toBe(true);
  expect(s.task.retryable).toBe(false);
});

it('leaves the scope empty when an unconfirmed stop actually ended the old session', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const s = quotaSwitch(() => new Promise<void>(() => {}));
    s.runtime.getSession.mockResolvedValue({ ...s.primary, state: 'stopped' } as Session);
    const recovering = s.coordinator.parts.runner.recoverFallbackSession(s.task, s.primary, 'Provider unavailable', false, 'claude_api_rate_limit');
    for (let tick = 0; tick < 1_000 && !s.runtime.stop.mock.calls.length; tick++) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await recovering).toBe(false);
    expect(s.runTurn).not.toHaveBeenCalled();
    expect(s.runtime.getSession).toHaveBeenCalledWith(s.primary.id);
    expect(s.group.sessionId).toBeUndefined();
    expect(s.group.retiredSessionIds?.has(s.primary.id)).toBe(true);
    expect(s.task.fallbackNote).toBeUndefined();
    expect(s.task.fallbackResultNote).toBe(stoppedNote);
    expect(s.task.quotaSessionStopped).toBe(true);
  expect(s.task.retryable).toBe(false);
  } finally { vi.useRealTimers(); }
});

// Both markers describe one result card. A later turn of the same task (retry is hidden on those cards, so
// today only restart recovery or future paths would get here) must start without them.
it('starts every turn without the previous turn\'s fallback result markers', async () => {
  const h = fixture();
  const coordinator = createTestLarkCoordinator(h.config, h.runtime as any, {} as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    Math.random, undefined, undefined, h.repos.channelMappings);
  onTestFinished(() => coordinator.stop());
  const group = { tail: Promise.resolve(), epoch: 0 } as LarkGroup;
  const task = { id: 'request', group, config: h.config, event: { messageId: 'om_request', chatId: 'chat', chatType: 'p2p', messageType: 'text', content: '{}', mentions: [] },
    prompt: 'fix the build', resources: [], events: [], state: 'failed', scopeId: 'p2p', turn: 1, epoch: 0,
    quotaSessionStopped: true, fallbackResultNote: '原会话已停止，没有切换到兜底 Agent spare。需要时请在额度恢复后重新发送原消息。' } as any;
  await coordinator.parts.runner.runTurn(task).catch(() => undefined);
  expect(task.turn).toBe(2);
  expect(task.quotaSessionStopped).toBeUndefined();
  expect(task.fallbackResultNote).toBeUndefined();
});

it('conservatively keeps a legacy explicit launch binding pinned to its Agent', async () => {
  const h = fixture();
  const primary = { id: 'primary-session', agentId: 'primary', sourceId: 'app:chat:p2p', cwd: '/tmp' } as Session;
  await h.repos.channelMappings.save({ id: 'binding', channel: 'lark-launch:app', externalId: primary.sourceId!, sessionId: primary.id,
    extra: JSON.stringify({ baseConfigKey: 'legacy' }), createdAt: '2026-01-01' });
  const group = { tail: Promise.resolve(), sessionId: primary.id, epoch: 0 };
  const runtime = { ...h.runtime, getTasks: vi.fn(async () => []) };
  const coordinator = createTestLarkCoordinator(h.config, runtime as any, {} as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    Math.random, undefined, undefined, h.repos.channelMappings);
  const task = { id: 'request', group, config: h.config, event: { messageId: 'om_request', chatId: 'chat', chatType: 'p2p' as const, messageType: 'text', content: '{}', mentions: [] }, prompt: '', resources: [], events: [], state: 'failed' as const, scopeId: 'p2p', turn: 1, epoch: 0 };
  expect(await coordinator.parts.runner.recoverFallbackSession(task, primary, 'rate limit', false)).toBe(false);
  expect(runtime.getTasks).not.toHaveBeenCalled();
  expect(runtime.start).not.toHaveBeenCalled();
  coordinator.stop();
});


it.each([
  { configured: undefined, persisted: undefined, valid: true },
  { configured: 'gpt-6.1-sol', persisted: 'gpt-6.1-sol', valid: true },
  { configured: 'changed-model', persisted: 'gpt-6.1-sol', valid: false },
  { configured: undefined, persisted: 'gpt-6.1-sol', valid: false },
  { configured: 'gpt-6.1-sol', persisted: undefined, valid: false }
])('validates persisted automatic fallback against the current model: %j', async ({ configured, persisted, valid }) => {
  const h = fixture();
  h.config.fallbackModel = configured;
  h.runtime.listAgents.mockResolvedValue([{ id: 'spare', name: 'Spare', protocol: 'pty-cli', adapterId: 'codex' }] as any);
  const origin = { id: 'origin', source: 'lark', sourceId: 'app:chat:p2p', cwd: '/tmp' } as Session;
  h.sessions.push(origin);
  const options = { agentId: 'spare', cwd: '/tmp', ...(persisted ? { model: persisted } : {}), useAgentDefaults: true, automaticFallback: true } as const;
  const task = { scopeId: 'p2p', event: { chatId: 'chat', chatType: 'p2p' },
    inbox: { fallbackNote: 'switched', fallbackFromSessionId: origin.id, request: { launchOptions: options } } } as any;
  const coordinator = createTestLarkCoordinator(h.config, h.runtime as any, {} as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  try {
    const result = coordinator.parts.runner.validateFallbackRecovery(task, h.config, options);
    if (valid) {
      await expect(result).resolves.toEqual(options);
      await expect(coordinator.parts.runner.validateFallbackRecovery(task, h.config, { ...options, model: 'tampered-model' }))
        .rejects.toMatchObject({ code: 'LARK_FALLBACK_RECOVERY_INVALID' });
    } else await expect(result).rejects.toMatchObject({ code: 'LARK_FALLBACK_RECOVERY_INVALID' });
  } finally { coordinator.stop(); }
});
