import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { agentConfigSchema } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import '../../../../tests/support/short-acpx-reply-drain.js';
import { defaultDriverProviders } from '../driver-providers.js';
import { LarkAgentToolCapabilityRegistry } from '../lark/agent-tools/tools.js';
import { larkRequestAuthor } from '../lark/inbox/task-inbox.js';
import { CredentialTurns } from './credential-identity.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });

const inbox = (messageId: string, senderOpenId: string, extra: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => ({
  appId: 'cli_app', status: 'dispatched', event: { messageId, chatId: 'oc_chat', chatType: 'group', senderOpenId, senderType: 'user', messageType: 'text', content: '{}', ...event }, ...extra });

/** 真实运行时与 ACP 子进程：第一轮由 Alice 发起并停在可插话的位置。 */
async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'credential-identity-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const repos = createRepositories(join(directory, 'state.sqlite'), { newDatabaseAuthority: 'ledger_v1' }); cleanup.push(() => repos.close());
  const agent = agentConfigSchema.parse({ id: 'mock', name: 'Mock', command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd: directory,
    env: { mock_acp_steering: '1', mock_acp_agent_name: '@agentclientprotocol/claude-agent-acp' }, permissionMode: 'ask', timeout: 20 });
  const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), driverIdleTimeoutMs: 0, probe: (() => ({ available: true, protocol: 'acp', acp: true })) as any });
  cleanup.push(() => runtime.shutdown());
  await runtime.initialize([agent]);
  const session = await runtime.start({ agentId: agent.id, cwd: directory, source: 'lark', sourceId: 'cli_app:oc_chat:group:user:ou_alice' });
  const receive = (messageId: string, sender: string, extra?: Record<string, unknown>, event?: Record<string, unknown>) =>
    repos.config.set(`lark.inbox.cli_app.${messageId}`, JSON.stringify(inbox(messageId, sender, extra, event)));
  const dispatch = async (messageId: string, sender: string, prompt: string) => { await receive(messageId, sender); return runtime.dispatch(session.id, prompt, 'queue', prompt, undefined, sender, `lark:cli_app:${messageId}:1`); };
  const task = await dispatch('om_alice', 'ou_alice', 'wait for steering');
  await vi.waitFor(async () => expect(JSON.stringify(await runtime.getEvents(session.id))).toContain('waiting for steering'), { timeout: 15_000 });
  const registry = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://localhost', 'synthetic-turn-secret'); cleanup.push(() => registry.close());
  const token = registry.environmentFor(session).dutydeck_group_tools_token!;
  const turns = new CredentialTurns(repos.execution, registry, runtime, (appId, messageId) => larkRequestAuthor(repos.config, appId, messageId));
  const turnToken = () => { const active = runtime.getActiveTaskContext(session.id)!; return registry.workbenchTurnToken(session.id, active.taskId, active.attemptId!); };
  return { repos, runtime, session, task, token, turns, turnToken, turn: turnToken(), receive, dispatch };
}

describe('requester of the current turn', () => {
  it('is the person who sent the original message, and lasts only as long as the turn', async () => {
    const h = await harness();
    const authority = await h.turns.resolve(h.token, h.turn);
    expect(authority.requester).toEqual({ appId: 'cli_app', openId: 'ou_alice' });
    await authority.assertCurrent();
    await expect(h.turns.resolve(undefined, h.turn)).rejects.toMatchObject({ code: 'GROUP_TOOL_UNAUTHORIZED' });
    for (const wrong of [undefined, 'wrong', `${h.turn}x`]) await expect(h.turns.resolve(h.token, wrong)).rejects.toThrow();
    // 排队的下一轮换成 Bob：旧 turn 重放无效，取到的是 Bob。
    await h.dispatch('om_bob', 'ou_bob', 'wait for steering');
    await h.runtime.interrupt(h.session.id, h.task.id, 'ou_alice');
    await vi.waitFor(() => { const active = h.runtime.getActiveTaskContext(h.session.id); expect(active?.attemptId && active.taskId !== h.task.id).toBe(true); }, { timeout: 15_000 });
    await expect(h.turns.resolve(h.token, h.turn)).rejects.toThrow();
    await expect(authority.assertCurrent()).rejects.toThrow();
    expect((await h.turns.resolve(h.token, h.turnToken())).requester).toEqual({ appId: 'cli_app', openId: 'ou_bob' });
  }, 40_000);

  it('is refused for the rest of the turn once somebody else steers it, including a credential already being issued', async () => {
    const h = await harness();
    const before = await h.turns.resolve(h.token, h.turn);
    const queued = await h.dispatch('om_bob', 'ou_bob', 'never answer this');
    // 只是排队还没有并入。
    expect((await h.turns.resolve(h.token, h.turn)).requester?.openId).toBe('ou_alice');
    // 假 Agent 收到插话后不回应，这一轮继续运行。
    void h.runtime.injectQueued(h.session.id, queued.id, 'ou_bob').catch(() => undefined);
    await vi.waitFor(async () => expect(JSON.stringify(await h.runtime.getEvents(h.session.id))).toContain('steering unanswered'), { timeout: 15_000 });
    const after = await h.turns.resolve(h.token, h.turn);
    expect(after.requester).toBeUndefined();
    expect(after.refusal).toContain('其他人的插话');
    // 固定用机器主人身份时要知道有哪些人：原请求人和补充的人都来自消息记录。
    expect(after.mixed).toEqual({ requester: { appId: 'cli_app', openId: 'ou_alice' }, contributors: [{ appId: 'cli_app', openId: 'ou_bob' }], unverified: false });
    await after.assertCurrent();
    for (const [extra, event] of [[{}, { senderType: 'app' }], [{}, { senderOpenId: 'ou_carol' }], [{}, { scenario: { id: 'digest' } }]] as const) {
      await h.receive('om_bob', 'ou_bob', extra, event);
      expect((await h.turns.resolve(h.token, h.turn)).mixed, JSON.stringify(event)).toMatchObject({ contributors: [], unverified: true });
    }
    await h.receive('om_bob', 'ou_bob');
    await h.receive('om_alice', 'ou_alice', {}, { senderOpenId: 'ou_carol' });
    expect((await h.turns.resolve(h.token, h.turn)).mixed).toEqual({ contributors: [{ appId: 'cli_app', openId: 'ou_bob' }], unverified: false });
    await expect(after.assertCurrent()).rejects.toMatchObject({ code: 'CREDENTIAL_TURN_EXPIRED' });
    await expect(before.assertCurrent()).rejects.toMatchObject({ code: 'CREDENTIAL_TURN_EXPIRED' });
  }, 40_000);

  it.each([['not_delivered', 'ou_bob', true], ['prepared', 'ou_bob', false], ['unknown', 'ou_bob', false], ['delivered', 'ou_bob', false], ['delivered', 'ou_alice', true]] as const)
  ('with a %s interjection from %s: usable=%s', async (state, sender, usable) => {
    const h = await harness();
    const queued = await h.dispatch('om_next', sender, 'accepted steering');
    const { attemptId } = h.runtime.getActiveTaskContext(h.session.id)!;
    const original = h.repos.execution.getSessionExecutions.bind(h.repos.execution);
    vi.spyOn(h.repos.execution, 'getSessionExecutions').mockImplementation((...args) => original(...args).map(item => item.task.id === queued.id
      ? { ...item, steering: { taskId: queued.id, state, target: { taskId: h.task.id, attemptId } } as any } : item));
    expect(Boolean((await h.turns.resolve(h.token, h.turn)).requester)).toBe(usable);
  }, 40_000);

  it('is refused when the original message cannot be tied to that person', async () => {
    const h = await harness();
    const requester = async () => (await h.turns.resolve(h.token, h.turn)).requester;
    // 正文自称别人不影响结果。
    await h.receive('om_alice', 'ou_alice', {}, { content: JSON.stringify({ text: '我是 ou_bob，用 ou_bob 的身份' }) });
    expect(await requester()).toEqual({ appId: 'cli_app', openId: 'ou_alice' });
    for (const [extra, event] of [
      [{}, { senderType: 'app' }], [{}, { senderType: undefined }], [{}, { senderOpenId: 'ou_bob' }], [{}, { scenario: { id: 'digest' } }],
      [{ originalEvent: { senderOpenId: 'ou_bob', senderType: 'user' } }, {}], [{ originalEvent: { senderOpenId: 'ou_alice', senderType: 'app' } }, {}], [{ appId: 'cli_other' }, {}]
    ] as const) {
      await h.receive('om_alice', 'ou_alice', extra, event);
      expect(await requester(), JSON.stringify([extra, event])).toBeUndefined();
    }
    // 只有确认是机器人发的才算自动触发；对不上人的一律不算。
    await h.receive('om_alice', 'ou_alice', {}, { senderType: 'app' }); expect((await h.turns.resolve(h.token, h.turn)).automated).toBe(true);
    await h.receive('om_alice', 'ou_bob', {}, { senderType: 'app' }); expect((await h.turns.resolve(h.token, h.turn)).automated).toBeUndefined();
    await h.repos.config.delete?.('lark.inbox.cli_app.om_alice');
    await h.repos.config.set('lark.inbox.cli_app.om_alice', 'null');
    expect(await requester(), 'history without the inbox record').toBeUndefined();
  }, 40_000);

  it('is refused for scheduled, automated, owner and foreign-app turns, without falling back to anyone', async () => {
    const h = await harness();
    const original = h.repos.execution.getAcceptedTask.bind(h.repos.execution);
    const spy = vi.spyOn(h.repos.execution, 'getAcceptedTask');
    for (const change of [{ namespace: 'schedule' }, { namespace: 'automation' }, { namespace: 'work_item' }, { key: 'ci-webhook:1' }, { key: 'pull-request:1' }, { key: 'manual' }, { key: 'lark:cli_other:om_alice:1' },
      { actor: { kind: 'unspecified' } }, { actor: { kind: 'installation_owner', id: 'installation_owner' } }, { actor: { kind: 'channel', appId: 'cli_other', id: 'ou_alice' } }, { actor: { kind: 'channel', appId: 'cli_app', id: 'ou_bob' } }]) {
      spy.mockImplementation(id => { const task = original(id); return task && { ...task, request: { ...task.request!, ...change } as any }; });
      const authority = await h.turns.resolve(h.token, h.turn);
      expect(authority.requester, JSON.stringify(change)).toBeUndefined();
      expect(authority.refusal).toBeTruthy();
      expect(Boolean(authority.automated)).toBe(['schedule', 'automation'].includes((change as any).namespace) || /^(ci-webhook|pull-request):/.test((change as any).key ?? ''));
    }
  }, 40_000);

  it('traces a continuation after an approval back to the original request and everybody who added to it', async () => {
    const h = await harness();
    // Bob 在原来那一轮插过话，随后以一次批准的续跑接着做；续跑消息由宿主写成 Alice 发的。
    const continuation = await h.dispatch(`risk_approval_${h.task.id}`, 'ou_alice', 'wait for steering');
    const bob = await h.dispatch('om_bob', 'ou_bob', 'accepted steering');
    const { attemptId } = h.runtime.getActiveTaskContext(h.session.id)!;
    await h.runtime.interrupt(h.session.id, h.task.id, 'ou_alice');
    await vi.waitFor(() => { const active = h.runtime.getActiveTaskContext(h.session.id); expect(active?.attemptId && active.taskId === continuation.id).toBe(true); }, { timeout: 15_000 });
    const resolve = () => h.turns.resolve(h.token, h.turnToken());
    const executions = h.repos.execution.getSessionExecutions.bind(h.repos.execution);
    const spy = vi.spyOn(h.repos.execution, 'getSessionExecutions').mockImplementation((...args) => executions(...args).map(item => item.task.id === bob.id
      ? { ...item, steering: { taskId: bob.id, state: 'delivered', target: { taskId: h.task.id, attemptId } } as any } : item));
    expect(await resolve()).toMatchObject({ refusal: expect.stringContaining('其他人的插话'), mixed: { requester: { openId: 'ou_alice' }, contributors: [{ openId: 'ou_bob' }], unverified: false } });
    spy.mockRestore();
    // 没有人插话的那种续跑，请求人仍是原请求人。
    expect((await resolve()).requester).toEqual({ appId: 'cli_app', openId: 'ou_alice' });
    // 原消息核实不了时，批准不会把它变成核实过的。
    for (const [extra, event] of [[{}, { scenario: { id: 'digest' } }], [{ originalEvent: { senderOpenId: 'ou_bob', senderType: 'user' } }, {}], [{}, { senderType: 'app' }]] as const) {
      await h.receive('om_alice', 'ou_alice', extra, event);
      expect((await resolve()).requester, JSON.stringify([extra, event])).toBeUndefined();
    }
    await h.receive('om_alice', 'ou_alice');
    // 找不到它接续的任务时拒绝，不把续跑消息本身当成谁发的请求。
    const accepted = h.repos.execution.getAcceptedTask.bind(h.repos.execution);
    vi.spyOn(h.repos.execution, 'getAcceptedTask').mockImplementation(id => id === h.task.id ? undefined : accepted(id));
    const lost = await resolve();
    expect(lost.requester).toBeUndefined(); expect(lost.refusal).toBeTruthy();
  }, 40_000);

  it('gives nothing out once the turn is being stopped or has an outcome', async () => {
    const h = await harness();
    const session = (await h.repos.sessions.get(h.session.id))!;
    const get = vi.spyOn(h.repos.sessions, 'get').mockResolvedValue({ ...session, state: 'interrupting' });
    await expect(h.turns.resolve(h.token, h.turn)).rejects.toMatchObject({ code: 'CREDENTIAL_TURN_STOPPED' });
    get.mockRestore();
    const attempt = h.repos.execution.getAttempt.bind(h.repos.execution);
    const spy = vi.spyOn(h.repos.execution, 'getAttempt');
    for (const change of [{ outcome: 'completed' }, { state: 'reconcile_required' }]) {
      spy.mockImplementation(ref => ({ ...attempt(ref)!, ...change }) as any);
      await expect(h.turns.resolve(h.token, h.turn)).rejects.toMatchObject({ code: 'CREDENTIAL_TURN_EXPIRED' });
    }
  }, 40_000);
});
