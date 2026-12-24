import { describe, expect, it, vi } from 'vitest';
import type { PluginHookHandler, PublicTaskRecord, Session, TaskRequestV1 } from '@dutydeck/shared';
import { PluginHookBus, type HookRegistration } from './hooks.js';
import { promptSegments } from '../prompt/context.js';
import { createTriggerDispatcher, PLUGIN_TRIGGER_SOURCE, PluginRuntimeHooks, sessionHookContext, triggerResultText } from './integration.js';

const session = { id: 's1', cwd: '/repo', source: 'lark', sourceId: 'cli_a:oc_b:group' } as Session;
const handler = (event: HookRegistration['event'], output: Record<string, unknown> | (() => never)): HookRegistration =>
  ({ kind: 'handler', plugin: 'p', scope: 'global', event, timeout: 1_000, handler: typeof output === 'function' ? output : () => output });

describe('PluginRuntimeHooks', () => {
  it('passes everything through when no hook is registered', async () => {
    const hooks = new PluginRuntimeHooks(new PluginHookBus([]));
    const prepared = { agentPrompt: 'p', skillDeliveries: [] };
    expect(await hooks.beforeRun(session, prepared)).toBe(prepared);
    await expect(hooks.taskReceived(session, { prompt: 'p', actor: { kind: 'user' } } as unknown as TaskRequestV1)).resolves.toBeUndefined();
    expect(await hooks.notify({}, 'ci_notice', {})).toBe(true);
  });

  it('task.received deny rejects the task with the hook reason', async () => {
    const hooks = new PluginRuntimeHooks(new PluginHookBus([handler('task.received', { decision: 'deny', reason: '值班时间外' })]));
    await expect(hooks.taskReceived(session, { prompt: 'p', actor: { kind: 'user' } } as unknown as TaskRequestV1)).rejects.toMatchObject({ code: 'PLUGIN_HOOK_DENIED', message: '值班时间外', statusCode: 403 });
  });

  it('task.beforeRun rewrites the frozen prompt and its parts', async () => {
    const hooks = new PluginRuntimeHooks(new PluginHookBus([handler('task.beforeRun', { updatedPrompt: 'new prompt', additionalContext: 'oncall: alice' })]));
    const prepared = await hooks.beforeRun(session, { agentPrompt: 'old', skillDeliveries: [], promptParts: [{ kind: 'user_request', trustScope: 'user', content: 'old' }] });
    expect(prepared.agentPrompt).toBe('new prompt\n\noncall: alice');
    expect(prepared.promptParts?.map(part => part.content).join('')).toBe(prepared.agentPrompt);
    expect(prepared.promptDiagnostics?.fallbackReason).toBeUndefined();
    expect(promptSegments(prepared.promptParts!)).toEqual([{ text: 'new prompt', role: 'request' }, { text: '\n\noncall: alice', role: 'data' }]);
  });

  it('maps permission and notify decisions', async () => {
    const hooks = new PluginRuntimeHooks(new PluginHookBus([handler('permission.request', { decision: 'ask' }), handler('notify', { decision: 'deny' })]));
    expect(await hooks.reviewPermission(session, { id: 'x', title: 'Write' } as never)).toBeUndefined();
    expect(await hooks.notify({}, 'ci_notice', {})).toBe(false);
    expect(await new PluginRuntimeHooks(new PluginHookBus([handler('permission.request', { decision: 'allow' })])).reviewPermission(session, { id: 'x' } as never)).toBe('allow');
  });

  it('gates tool calls with host supplied identity and observes completion', async () => {
    const seen = vi.fn<PluginHookHandler>(() => ({}));
    const hooks = new PluginRuntimeHooks(new PluginHookBus([
      handler('tool.beforeCall', { decision: 'allow' }),
      handler('delivery.completed', seen)
    ]));
    const identity = { sessionId: 's1', taskId: 't1', attemptId: 'a1', runId: 'r1', actor: { kind: 'installation_owner', id: 'installation_owner' } as const, channel: 'web' as const, cwd: '/repo', workspaceRoot: '/repo' };
    expect(await hooks.toolBeforeCall(identity, { tool: 'tickets/get', resource: 'ticket:T-1' })).toBe('allow');
    await hooks.deliveryCompleted(identity, { kind: 'tool', tool: 'tickets/get', status: 'succeeded' });
    expect(seen).toHaveBeenCalledWith(expect.objectContaining({ event: 'delivery.completed', eventId: expect.stringMatching(/^evt_[0-9a-f]{32}$/), attemptId: 'a1', actor: identity.actor }), { signal: expect.any(AbortSignal) });
  });

  it('derives bot and chat for bot-scoped sessions only', () => {
    expect(sessionHookContext(session)).toEqual({ sessionId: 's1', cwd: '/repo', botAppId: 'cli_a', chatId: 'oc_b' });
    expect(sessionHookContext({ ...session, source: PLUGIN_TRIGGER_SOURCE, sourceId: 'cli_a:oc_b:plugin:hello:ping' })).toEqual({ sessionId: 's1', cwd: '/repo', botAppId: 'cli_a', chatId: 'oc_b' });
    expect(sessionHookContext({ ...session, source: 'web', sourceId: 'x:y' })).toEqual({ sessionId: 's1', cwd: '/repo' });
  });
});

describe('plugin hooks on background sessions (decision, response, memory)', () => {
  // 与 readonly-decider、memory-pipeline 开的后台会话同形。
  const background = (source: string) => ({ ...session, id: source, sourceId: source === 'lark-memory' ? 'cli_a:groups:memory' : 'cli_a:oc_b', source }) as Session;
  const bound = (event: HookRegistration['event'], handle: PluginHookHandler, plugin = 'p'): HookRegistration => ({ kind: 'handler', plugin, scope: 'bot:cli_a', event, timeout: 1_000, handler: handle });
  const sources = ['lark-decision', 'lark-response', 'lark-memory', 'lark-reply-polish'];
  const prepared = () => ({ agentPrompt: 'old', skillDeliveries: [], promptParts: [{ kind: 'user_request' as const, trustScope: 'user', content: 'old' }] });

  it('gives bot-scoped hooks the bot of each background session; memory sessions carry no chat', async () => {
    const seen = vi.fn<PluginHookHandler>(() => ({}));
    const hooks = new PluginRuntimeHooks(new PluginHookBus([bound('task.received', seen), bound('task.beforeRun', seen)]));
    for (const source of sources) {
      await hooks.taskReceived(background(source), { prompt: 'p', actor: { kind: 'user' } } as unknown as TaskRequestV1);
      await hooks.beforeRun(background(source), prepared());
    }
    expect(seen.mock.calls.map(([input]) => [input.event, input.sessionId, input.botAppId, input.chatId])).toEqual([
      ['task.received', 'lark-decision', 'cli_a', 'oc_b'], ['task.beforeRun', 'lark-decision', 'cli_a', 'oc_b'],
      ['task.received', 'lark-response', 'cli_a', 'oc_b'], ['task.beforeRun', 'lark-response', 'cli_a', 'oc_b'],
      ['task.received', 'lark-memory', 'cli_a', undefined], ['task.beforeRun', 'lark-memory', 'cli_a', undefined],
      ['task.received', 'lark-reply-polish', 'cli_a', 'oc_b'], ['task.beforeRun', 'lark-reply-polish', 'cli_a', 'oc_b']
    ]);
  });

  it.each(sources.flatMap(source => [[source, { updatedPrompt: 'new prompt' }], [source, { additionalContext: 'oncall: alice' }]] as const))('ignores %s rewrites %j and warns', async (source, output) => {
    const warn = vi.fn();
    const hooks = new PluginRuntimeHooks(new PluginHookBus([bound('task.beforeRun', () => output)]), { warn });
    const input = prepared();
    expect(await hooks.beforeRun(background(source), input)).toBe(input);
    expect(input.agentPrompt).toBe('old');
    expect(warn).toHaveBeenCalledExactlyOnceWith({ sessionId: source, source, plugins: ['p'] }, '插件对后台会话的改写已忽略');
  });

  it.each(sources)('still lets a hook deny a %s session', async source => {
    const hooks = new PluginRuntimeHooks(new PluginHookBus([bound('task.beforeRun', () => ({ decision: 'deny', reason: '值班外不处理' })), bound('task.received', () => ({ decision: 'deny', reason: '不收' }))]));
    await expect(hooks.beforeRun(background(source), prepared())).rejects.toMatchObject({ code: 'PLUGIN_HOOK_DENIED', message: '值班外不处理' });
    await expect(hooks.taskReceived(background(source), { prompt: 'p', actor: { kind: 'user' } } as unknown as TaskRequestV1)).rejects.toMatchObject({ code: 'PLUGIN_HOOK_DENIED', message: '不收' });
  });

  it.each(sources.flatMap(source => [[source, 'global'], [source, 'bot:cli_a']]))('ignores a %s permission allow from a %s plugin and warns, but honours deny', async (source, scope) => {
    const warn = vi.fn();
    const allow = new PluginRuntimeHooks(new PluginHookBus([{ ...bound('permission.request', () => ({ decision: 'allow' })), scope }]), { warn });
    expect(await allow.reviewPermission(background(source), { id: 'x', title: 'Write' } as never)).toBeUndefined();
    expect(warn).toHaveBeenCalledExactlyOnceWith({ sessionId: source, source, plugins: ['p'] }, '插件对后台会话的批准已忽略');
    const deny = new PluginRuntimeHooks(new PluginHookBus([{ ...bound('permission.request', () => ({ decision: 'deny' })), scope }]), { warn });
    expect(await deny.reviewPermission(background(source), { id: 'x', title: 'Write' } as never)).toBe('deny');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('delivers completion events of each background session to bot-scoped hooks with the session source', async () => {
    const seen = vi.fn<PluginHookHandler>(() => ({}));
    const hooks = new PluginRuntimeHooks(new PluginHookBus([bound('task.completed', seen), bound('verification.completed', seen)]));
    for (const source of sources) {
      await hooks.taskCompleted(background(source), { id: `t_${source}`, currentAttemptId: `a_${source}`, status: 'completed', prompt: 'p' } as PublicTaskRecord);
      await hooks.verificationCompleted(background(source), { status: 'passed', taskId: `t_${source}` } as never);
    }
    expect(seen.mock.calls.map(([input]) => [input.event, input.botAppId, input.taskId, input.attemptId, (input.payload as { source?: string }).source])).toEqual(sources.flatMap(source => [
      ['task.completed', 'cli_a', `t_${source}`, `a_${source}`, source], ['verification.completed', 'cli_a', `t_${source}`, undefined, source]
    ]));
  });

  it('keeps permission allow effective in the main lark session', async () => {
    const warn = vi.fn();
    for (const scope of ['global', 'bot:cli_a']) {
      const hooks = new PluginRuntimeHooks(new PluginHookBus([{ ...bound('permission.request', () => ({ decision: 'allow' })), scope }]), { warn });
      expect(await hooks.reviewPermission(session, { id: 'x', title: 'Write' } as never)).toBe('allow');
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps rewriting the main lark session for bot-scoped hooks', async () => {
    const warn = vi.fn();
    const hooks = new PluginRuntimeHooks(new PluginHookBus([bound('task.beforeRun', () => ({ updatedPrompt: 'new prompt', additionalContext: 'oncall: alice' }))]), { warn });
    expect((await hooks.beforeRun(session, prepared())).agentPrompt).toBe('new prompt\n\noncall: alice');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('trigger delivery', () => {
  const runtime = () => ({
    listSessions: vi.fn(async () => [] as Session[]),
    start: vi.fn(async () => ({ id: 'new-session' }) as Session),
    dispatch: vi.fn(async () => ({ id: 'task-1' }) as PublicTaskRecord)
  });
  const request = { scope: 'global', plugin: 'hello', triggerId: 'ping', target: { botAppId: 'cli_a', chatId: 'oc_b', session: 'new' as const }, prompt: 'wrapped', key: 'hello/ping:abc' };

  it('opens a trigger session in the bot workspace and dispatches as the installation owner', async () => {
    const fake = runtime();
    const deliver = createTriggerDispatcher({ runtime: fake, readBot: async () => ({ appId: 'cli_a', workspace: '/repo', defaultAgentId: 'codex', permissionMode: 'full-trust' }), fallbackAgentId: () => 'claude' });
    expect(await deliver(request)).toEqual({ sessionId: 'new-session', taskId: 'task-1' });
    expect(fake.start).toHaveBeenCalledWith({ agentId: 'codex', cwd: '/repo', source: PLUGIN_TRIGGER_SOURCE, sourceId: 'cli_a:oc_b:plugin:hello:ping' });
    expect(fake.dispatch).toHaveBeenCalledWith('new-session', 'wrapped', 'queue', 'wrapped', undefined, 'installation_owner', 'plugin-trigger:hello/ping:abc');
  });

  it('reuses the latest live trigger session and fails for unknown bots', async () => {
    const fake = runtime();
    fake.listSessions.mockResolvedValue([
      { id: 'old', source: PLUGIN_TRIGGER_SOURCE, sourceId: 'cli_a:oc_b:plugin:hello:ping', state: 'idle', updatedAt: '2026-01-01' },
      { id: 'newer', source: PLUGIN_TRIGGER_SOURCE, sourceId: 'cli_a:oc_b:plugin:hello:ping', state: 'idle', updatedAt: '2026-02-01' },
      { id: 'human', source: 'lark', sourceId: 'cli_a:oc_b:group', state: 'idle', updatedAt: '2026-03-01' }
    ] as Session[]);
    const deliver = createTriggerDispatcher({ runtime: fake, readBot: async appId => appId === 'cli_a' ? { appId } : undefined, fallbackAgentId: () => 'claude' });
    expect(await deliver({ ...request, target: { ...request.target, session: 'reuse' } })).toEqual({ sessionId: 'newer', taskId: 'task-1' });
    expect(fake.start).not.toHaveBeenCalled();
    await expect(deliver({ ...request, target: { ...request.target, botAppId: 'cli_x' } })).rejects.toThrow('cli_x');
  });

  it('formats the result text for the target chat', () => {
    const task = { id: 'task-1', status: 'completed' } as PublicTaskRecord;
    expect(triggerResultText({ sourceId: 'cli_a:oc_b:plugin:hello:ping' }, task, ' pong ')).toEqual({ appId: 'cli_a', chatId: 'oc_b', text: '【插件 hello · 触发器 ping】\npong', idempotencyKey: expect.stringMatching(/^plugin_[0-9a-f]{40}$/) });
    expect(triggerResultText({ sourceId: 'cli_a:oc_b:group' }, task, 'x')).toBeUndefined();
    expect(triggerResultText({ sourceId: 'cli_a:oc_b:plugin:hello:ping' }, { ...task, status: 'failed' } as PublicTaskRecord, undefined)?.text).toContain('任务失败');
  });
});
