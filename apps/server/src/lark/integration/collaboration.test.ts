import { setTopicMute } from '../session/topic-mute.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { secretGuardScriptPath } from '@dutydeck/shared/secret-guard';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/short-acpx-reply-drain.js';
import { agentConfigSchema, canonicalExecutionJson, installationOwnerTaskActor, RuntimeError, validateScenarioPack, type AgentDriver } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { scheduleWriterLeaseKey } from '@dutydeck/storage/helpers';
import { sampleOutput, settlementSample } from '../../tasks/results.test-helpers.js';
import { DutydeckRuntime, type RuntimeOptions } from '@dutydeck/runtime';
import { createAutomationIntegration } from './automation.js';
import { CollaborationBackground } from './collaboration-background.js';
import { ScheduleExecutor } from '../../collaboration/schedule-executor.js';
import { CollaborationDelivery } from '../../collaboration/delivery.js';
import { createCollaborationIntegration } from './collaboration.js';
import { ScenarioRegistry, scenarioPackDigest } from '../../plugins/scenario-registry.js';
import { ScenarioProviderCaller } from '../../plugins/scenario-providers.js';
import { LarkGroupManager } from '../groups/management.js';
import { readLarkConfig, saveLarkConfig } from '../../bots/config.js';
import { chatFactsKey } from '../../bots/group-facts.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService, type AgentGroupToolError } from '../agent-tools/tools.js';
import { LarkMessageCoordinator } from '../coordinator/coordinator.js';
import { workItemRiskPolicy } from './work-item-policy.js';
import { LarkCardService, LarkServiceError, type LarkChatMessage } from '../api/client.js';
import type { LarkMessageEvent } from '../listener/listener.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
// These simulated Agents have a ready Hook; native Hook verification is covered in lark/security/hooks.test.ts.
vi.mock('../security/hooks.js', async importOriginal => ({
  ...await importOriginal<typeof import('../security/hooks.js')>(),
  larkHookStatus: async (agentId?: string) => ({ agentId, supported: true, installed: true, writable: true, trustRequired: false })
}));

const scope = { appId: 'cli_collaboration', chatId: 'oc_group' };
async function eventually(check: () => Promise<boolean>) {
  // 5ms 轮询、最多 200 次，总等待上限仍约 1s；条件成立即返回，避免 10ms 粒度的空等。
  for (let count = 0; count < 200; count++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('Condition did not converge');
}
async function fixture(options: { realAcp?: boolean; scenarios?: ScenarioRegistry; sessionPrompt?: RuntimeOptions['sessionPrompt']; admitTask?: RuntimeOptions['admitTask']; members?: string[]; readMemory?(): Promise<string>; stopDriver?(sessionId: string): Promise<void>; controlWait?(): Promise<void> } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'collaboration-wiring-'));
  const repos = createRepositories(join(directory, 'test.db'), { newDatabaseAuthority: 'ledger_v1' });
  const agent = agentConfigSchema.parse({ id: 'agent', name: 'Agent', command: options.realAcp ? process.execPath : 'fake', ...(options.realAcp ? { args: [resolve('tests/fixtures/mock-acp-agent.mjs')], timeout: 2 } : {}), protocol: 'acp', cwd: directory, permissionMode: 'full-trust' });
  await repos.agents.save(agent);
  await saveLarkConfig(repos.config, repos.agents, { ...scope, appSecret: 'synthetic', defaultAgentId: agent.id, workspace: directory, fullTrustConfirmed: true, listening: true, groupToolsEnabled: true, groupToolsAllowSend: true, riskControlMode: 'enforced', highRiskPattern: 'rm\\s' });
  let members = options.members ?? ['ou_alice'];
  const client = {
    getMessage: vi.fn(async (_id: string) => ({ chatId: scope.chatId })),
    getBotInfo: async () => ({ appName: 'Agent', openId: 'ou_bot' }),
    checkApplicationIdentity: async () => ({ verified: true, reportedAppId: scope.appId, tenantKey: 'synthetic' }),
    listChats: vi.fn(async () => ({ items: [{ chatId: scope.chatId, name: '文档协作', external: false }], hasMore: false })),
    listChatMembers: async () => ({ items: members.map(openId => ({ memberId: openId, openId, name: openId, memberType: 'user' })), hasMore: false, securityLimited: false }),
    getUserEmails: async (_openId: string): Promise<string[]> => [],
    getChatPreflightInfo: async () => ({ name: '文档协作', description: '讨论资料进度' }),
    checkBotInChat: vi.fn(async (chatId: string): Promise<boolean> => (await client.listChats()).items.some(item => item.chatId === chatId)),
    listMessages: vi.fn(async () => ({ items: [], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as LarkChatMessage[], hasMore: false })),
    addReaction: vi.fn(async () => ({ reactionId: 'reaction' })), deleteReaction: vi.fn(async () => {}), listOwnReactions: vi.fn(async () => []),
    // 定时产出现在以带按钮的卡片发送，正文在 elements 里。
    send: vi.fn(async (_input: { chatId: string; elements?: unknown[] }) => ({ messageId: 'om_result', chatId: scope.chatId })),
    reply: vi.fn(async () => ({ messageId: 'om_card_reply', chatId: scope.chatId })),
    update: vi.fn(async () => ({ messageId: 'om_result', chatId: scope.chatId })),
    replyText: vi.fn(async () => ({ messageId: 'om_reply', chatId: scope.chatId }))
  };
  const groups = new LarkGroupManager(repos, { client: () => client as any });
  await groups.sync(scope.appId);
  const group = await groups.save(scope.appId, scope.chatId, { expectedRevision: 0, patch: {} });
  let collaboration: ReturnType<typeof createCollaborationIntegration>;
  const calls: Array<{ sessionId: string; prompt: string; finish(text: string): void; capacity(): void }> = [];
  const stopped: string[] = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    workspaceRoot: join(directory, 'workspaces'), cleanupIntervalMs: 0,
    probe: (() => ({ available: true, protocol: 'acp', acp: true })) as any,
    authorizeExecution: async (id, actor) => { await collaboration.background.authorizeExecution(id, actor); },
    authorizeTask: (session, task) => collaboration.background.authorizeTask(session, task),
    authorizeControl: async (id, actor) => { await collaboration.background.authorizeControl(id, actor); await options.controlWait?.(); },
    resolveRiskPolicy: async (id, fallback) => (await collaboration.riskPolicy(id, fallback))?.policy,
    admitTask: options.admitTask,
    sessionPrompt: options.sessionPrompt,
    driverFactory: options.realAcp ? undefined : (_agent, _protocol, onEvent, _exit, sessionId) => {
      let end: (() => void) | undefined;
      return {
        start: async () => {}, resume: async () => {},
        stop: async () => { try { await options.stopDriver?.(sessionId); } catch (error) { end?.(); throw error; } stopped.push(sessionId); end?.(); }, isStopped: async () => stopped.includes(sessionId),
        interrupt: async () => { end?.(); },
        send: (prompt: string) => new Promise<void>(resolve => {
          end = () => { onEvent({ type: 'completed', data: { stopReason: 'cancelled' } }); resolve(); };
          calls.push({ sessionId, prompt, capacity() { onEvent({ type: 'error', data: { code: 'codex_capacity', nativeSource: 'codex', nativeTerminal: true, capacityReason: 'selected_model_capacity', nativeTurnId: 'turn' } }); onEvent({ type: 'completed', data: { stopReason: 'end_turn' } }); end = undefined; resolve(); }, finish(text) { onEvent({ type: 'text', data: { text } }); onEvent({ type: 'completed', data: { stopReason: 'end_turn' } }); end = undefined; resolve(); } });
        })
      } satisfies AgentDriver;
    }
  });
  collaboration = createCollaborationIntegration({ repositories: repos, runtime, groups, workspaceRoot: directory, client: () => client as any, scenarios: options.scenarios, readMemory: options.readMemory });
  await runtime.initialize([agent]);
  let clock = new Date();
  collaboration.scheduler.options.now = () => clock;
  collaboration.service.options.now = () => clock;
  cleanups.push(async () => { await collaboration.close(); await runtime.shutdown(); repos.close(); await rm(directory, { recursive: true, force: true }); });
  const create = (id = 'review', prompt = '总结还缺的资料') => collaboration.service.createMandate(scope, 'ou_alice', { id, goal: '检查资料进展', mode: 'agent', prompt, condition: 'always', trigger: { kind: 'interval', everySeconds: 60, anchorAt: clock.toISOString() }, timezone: 'UTC' });
  return { database: join(directory, 'test.db'), repos, runtime, collaboration, groups, client, group, calls, stopped, create,
    advance(ms = 60_000) { clock = new Date(clock.getTime() + ms); }, revoke() { members = []; }, allow() { members = options.members ?? ['ou_alice']; } };
}

describe('scheduled delegation validity', () => {
  it('does not run or deliver a delegation once the group turns external, and resumes after an administrator allows it', async () => {
    const f = await fixture();
    await f.create();
    f.client.listChats.mockResolvedValue({ items: [{ chatId: scope.chatId, name: '文档协作', external: true }], hasMore: false });
    await f.groups.sync(scope.appId);
    expect(await f.collaboration.authorize(scope, 'ou_alice', 'execute')).toBe(false);
    expect(await f.collaboration.authorize(scope, 'ou_alice', 'deliver')).toBe(false);
    f.advance(); await f.collaboration.scheduler.tick();
    expect(f.calls).toHaveLength(0);
    expect(f.client.send).not.toHaveBeenCalled();
    await f.groups.updateOptions(scope.appId, scope.chatId, { externalAccess: 'allow' });
    f.advance(); await f.collaboration.scheduler.tick();
    await eventually(async () => f.calls.length === 1);
  });

  it('replaces the shared memory kept in the group context once the group turns external', async () => {
    let own = '本群自己的称呼习惯';
    const f = await fixture({ readMemory: async () => own });
    await f.groups.updateOptions(scope.appId, scope.chatId, { externalAccess: 'allow' });
    await f.repos.collaboration.observe({ scope, source: 'lark.memory', eventId: scope.chatId, occurredAt: '1970-01-01T00:00:00.000Z', receivedAt: '1970-01-01T00:00:00.000Z',
      senderKind: 'system', text: '各群共用的发布约定', refs: [], origin: 'history', missing: [] });
    const frozen = await f.repos.collaboration.snapshot(scope);
    await f.repos.collaboration.recordDecision({ id: 'decision_old', scope, contextRevision: frozen.contextRevision, policyVersion: 'v1', action: 'silent', reason: '无需回复', evidenceIds: [], status: 'suppressed',
      inputSnapshot: frozen as any, createdAt: '2026-01-01T00:00:00.000Z' });
    const memory = async () => (await f.collaboration.service.get(scope, 'ou_alice')).snapshot.observations.filter(item => item.source === 'lark.memory').map(item => item.text);
    expect(await memory()).toEqual(['各群共用的发布约定']);
    // 还没确认内外部时同样换成现在能读的，那份只含本群记下的。
    const factsKey = chatFactsKey(scope.appId, scope.chatId), confirmed = (await f.repos.config.get(factsKey))!;
    await f.repos.config.set(factsKey, JSON.stringify({ unread: true, observedAt: new Date().toISOString() }));
    expect(await memory()).toEqual(['本群自己的称呼习惯']);
    await f.repos.config.set(factsKey, confirmed);

    f.client.listChats.mockResolvedValue({ items: [{ chatId: scope.chatId, name: '文档协作', external: true }], hasMore: false });
    await f.groups.sync(scope.appId);
    expect(await memory()).toEqual(['本群自己的称呼习惯']);
    await f.create();
    f.advance(); await f.collaboration.scheduler.tick();
    await eventually(async () => f.calls.length === 1);
    expect(f.calls[0]!.prompt).toContain('本群自己的称呼习惯');
    expect(f.calls[0]!.prompt).not.toContain('各群共用的发布约定');
    // 当时的判定记录和委托动作里冻结的记忆也不再返回。
    const status = await f.collaboration.service.get(scope, 'ou_alice');
    expect(status.decisions.map(item => item.id)).toContain('decision_old');
    expect(status.actions.length).toBeGreaterThan(0);
    expect(JSON.stringify(status)).not.toContain('各群共用的发布约定');
    own = '';
    expect(await memory()).toEqual([]);
  });

  it('skips a due mandate cancelled before the scheduler claims it', async () => {
    const f = await fixture();
    const { mandate } = await f.create();
    f.advance();
    await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: mandate.revision, status: 'cancelled' });

    await expect(f.collaboration.scheduler.tick()).resolves.toBeUndefined();
    expect((await f.repos.collaboration.getMandate(scope, mandate.id))?.status).toBe('cancelled');
    expect(await f.repos.scheduleOccurrences.listByDefinition(mandate.scheduleDefinitionId)).toEqual([]);
    expect(f.calls).toHaveLength(0);
    expect(f.client.send).not.toHaveBeenCalled();
  });

  it.each(['pause mandate', 'tighten bot send ceiling'] as const)('suppresses the completed output at dispatch after %s', async change => {
    const f = await fixture();
    const { mandate } = await f.create();
    f.advance();
    await f.collaboration.scheduler.tick();
    await eventually(async () => f.calls.length === 1);
    const call = f.calls[0]!;
    call.finish('Frozen summary');
    await eventually(async () => (await f.runtime.getTasks(call.sessionId))[0]?.status === 'completed');

    const { scheduler } = f.collaboration;
    const deliver = scheduler.options.deliver;
    const dispatch = vi.fn(deliver);
    scheduler.options.deliver = async input => {
      if (change === 'pause mandate') {
        await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: mandate.revision, status: 'paused' });
      } else {
        await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, groupToolsAllowSend: false });
      }
      return dispatch(input);
    };

    await scheduler.tick();
    expect(dispatch).toHaveBeenCalledOnce();
    await expect(dispatch.mock.results[0]!.value).rejects.toMatchObject({ code: 'COLLABORATION_EXECUTION_STALE' });
    expect((await f.runtime.getTasks(call.sessionId))[0]?.status).toBe('completed');
    expect(await f.repos.scheduleOccurrences.listByDefinition(mandate.scheduleDefinitionId)).toMatchObject([{ state: 'suppressed' }]);
    expect(await f.repos.collaboration.listActions(scope)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'schedule_delivery', status: 'suppressed', payload: expect.objectContaining({ text: 'Frozen summary' }) })
    ]));
    expect(f.calls).toHaveLength(1);
    expect(f.client.send).not.toHaveBeenCalled();
  });

  it('settles the same task once when the writer lease expires before Runtime submission', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const f = await fixture({ sessionPrompt: (_session, prompt) => {
        // Model preparation finishing just after the schedule writer lease expires.
        f.advance(61_000);
        vi.setSystemTime(f.collaboration.scheduler.options.now!());
        return prompt;
      } });
      const check = vi.spyOn(f.collaboration.background, 'authorizeTask');
      const { mandate } = await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'slow-preparation', goal: 'Summary',
        mode: 'agent', prompt: 'Summarize', trigger: { kind: 'interval', everySeconds: 600, anchorAt: new Date().toISOString() }, timezone: 'UTC' });
      f.runtime.setQueueHeld(true);
      f.advance(600_000);
      vi.setSystemTime(f.collaboration.scheduler.options.now!());
      await f.collaboration.scheduler.tick();
      const child = (await f.repos.collaboration.listActions(scope)).find(action => action.kind === 'agent_execution')!;
      const definition = (await f.repos.scheduleDefinitions.get(mandate.scheduleDefinitionId))!;
      const leaseKey = scheduleWriterLeaseKey(definition.channelBotId);
      const lease = (await f.repos.scheduleLeases.getByKey(leaseKey))!;
      expect(lease.holderId).toBe(f.collaboration.scheduler.holderId);
      expect(Date.parse(lease.expiresAt!)).toBeGreaterThan(Date.now());

      f.runtime.setQueueHeld(false);
      await eventually(async () => f.calls.length === 1);
      expect(await f.repos.scheduleLeases.getByKey(leaseKey)).toEqual(lease);
      expect(Date.parse(lease.expiresAt!)).toBeLessThan(Date.now());
      expect(f.client.send).not.toHaveBeenCalled();
      // 原租约到期后提交仍写入驱动。下次调度拿到新租约后按任务 ID 接回结果，
      // 所以用户只看到一次执行和一次投递。
      expect(f.calls[0]!.sessionId).toBe(child.id);
      f.calls[0]!.finish('Frozen summary');
      await eventually(async () => (await f.runtime.getTasks(child.id))[0]?.status === 'completed');
      await f.collaboration.scheduler.tick();

      const currentLease = (await f.repos.scheduleLeases.getByKey(leaseKey))!;
      expect(currentLease.fenceToken).toBeGreaterThan(lease.fenceToken);
      await expect(check.mock.results.at(-1)!.value).resolves.toBeUndefined();
      expect(await f.runtime.getTasks(child.id)).toMatchObject([{ id: child.payload.taskId, status: 'completed' }]);
      expect(await f.repos.collaboration.getAction(scope, child.id)).toMatchObject({ status: 'succeeded', receipt: child.payload.taskId });
      expect(await f.repos.scheduleOccurrences.listByDefinition(mandate.scheduleDefinitionId)).toMatchObject([{ state: 'settled' }]);
      expect(f.calls).toHaveLength(1);
      expect(f.client.send).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

it('delivers a verified capacity successor once and continues future schedule occurrences', async () => {
  const f = await fixture();
  const created = await f.create('capacity');
  f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  f.calls[0]!.capacity();
  const sessionId = f.calls[0]!.sessionId;
  await eventually(async () => (await f.runtime.getTasks(sessionId))[0]?.status === 'queued');
  const diagnostic = vi.spyOn(f.repos.execution, 'getTaskExecution');
  await f.collaboration.scheduler.tick();
  expect(diagnostic).not.toHaveBeenCalled();
  diagnostic.mockRestore();
  expect((await f.repos.scheduleOccurrences.listByDefinition(created.mandate.scheduleDefinitionId))[0]?.state).toBe('running');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 31_000);
    f.runtime.setQueueHeld(true); f.runtime.setQueueHeld(false);
    await eventually(async () => f.calls.length === 2);
    f.calls[1]!.finish('successful successor output');
    await eventually(async () => (await f.runtime.getTasks(sessionId))[0]?.status === 'completed');
    await f.collaboration.scheduler.tick();
    const task = (await f.runtime.getTasks(sessionId))[0]!;
    expect(f.repos.execution.getTaskExecution(task.id)?.attempts.map(a => a.outcome)).toEqual(['failed', 'completed']);
    expect((await f.repos.scheduleOccurrences.listByDefinition(created.mandate.scheduleDefinitionId))[0]?.state).toBe('settled');
    expect(f.client.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.client.send.mock.calls)).toContain('successful successor output');
    await f.collaboration.scheduler.tick();
    expect(f.client.send).toHaveBeenCalledOnce();
    f.advance(); await f.collaboration.scheduler.tick();
    await eventually(async () => f.calls.length === 3);
    f.calls[2]!.finish('next occurrence output');
    await eventually(async () => (await f.runtime.getTasks(f.calls[2]!.sessionId))[0]?.status === 'completed');
    await f.collaboration.scheduler.tick();
    expect(f.client.send).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it('previews model candidates against saved group read policy without refreshing or writing', async () => {
  const scenarios = new ScenarioRegistry();
  const pack = validateScenarioPack(JSON.parse(await readFile(resolve('plugins/team-faq/scenarios/team-faq.json'), 'utf8'))).pack!;
  scenarios.add([{ pack, digest: scenarioPackDigest(pack), plugin: 'team-faq', builtin: false, scope: 'global',
    providers: new Map([['runbook', new ScenarioProviderCaller('team-faq', { id: 'runbook', context: async () => ({ items: [], missing: [] }) })]]) }]);
  const f = await fixture({ scenarios });
  const settings = await f.repos.collaboration.getSettings(scope);
  await f.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, participation: 'selective' }, 'ou_alice');
  f.client.listChatMessages.mockResolvedValue({ hasMore: false, items: [{
    messageId: 'om_faq', chatId: scope.chatId, createTime: String(Date.now()), messageType: 'text',
    rawContent: JSON.stringify({ text: '订单服务怎么发布？' }), sender: { type: 'user', id: 'ou_alice' },
    mentions: [], deleted: false, updated: false
  }] });
  const preview = () => f.collaboration.participation.previewScenario(scope, pack.id, { params: { topics: ['订单服务'] } });
  expect(await preview()).toMatchObject({ status: 'ok', matched: 1 });
  await f.groups.save(scope.appId, scope.chatId, { expectedRevision: f.group.binding!.revision,
    patch: { groupToolsOverride: { read: 'deny', discover: 'inherit', send: 'inherit' } } });
  const refresh = vi.spyOn(f.groups, 'sync');
  const write = vi.spyOn(f.repos.config, 'set');
  const policy = vi.spyOn(f.groups, 'authorize');
  expect(await preview()).toMatchObject({ status: 'ok', matched: 0, messages: [{ reason: 'access_denied' }] });
  expect(policy).toHaveBeenCalledWith(scope.appId, scope.chatId, undefined, 'group_tools.read', undefined,
    expect.objectContaining({ installationOwner: true, readOnly: true }));
  expect(refresh).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(await f.repos.collaboration.listDecisions(scope)).toEqual([]);
});

it('topic packs work in groups with participation off; group read/send policy and paused notifications still apply', async () => {
  const f = await fixture();
  const allowed = (action: 'observe' | 'deliver') => (f.collaboration.participation as any).options.authorizeTopic(scope, action);
  expect((await f.repos.collaboration.getSettings(scope)).participation).toBe('off');
  expect([await allowed('observe'), await allowed('deliver')]).toEqual([true, true]);
  const settings = await f.repos.collaboration.getSettings(scope);
  await f.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, notificationsPaused: true }, 'ou_alice');
  expect([await allowed('observe'), await allowed('deliver')]).toEqual([true, false]);
  await f.groups.save(scope.appId, scope.chatId, { expectedRevision: f.group.binding!.revision, patch: { groupToolsOverride: { read: 'deny', discover: 'inherit', send: 'inherit' } } });
  expect(await allowed('observe')).toBe(false);
});

it('previews work and collaboration independently with real group policy and no side effects', async () => {
  const f = await fixture();
  const session = await f.runtime.start({ agentId: 'agent', source: 'lark', sourceId: `${scope.appId}:${scope.chatId}:group` });
  const capabilities = new LarkAgentToolCapabilityRegistry(f.repos.sessions, 'http://unused');
  const automation = createAutomationIntegration(f.repos, f.runtime, f.groups, { client: () => f.client as any, log: { warn: vi.fn() } });
  const task = { taskId: 'task', attemptId: 'attempt', actorId: 'ou_alice' };
  const tools = new LarkAgentToolsService(capabilities, f.repos.config, {
    groupManager: f.groups, workbenchTask: () => task,
    previewWork: automation.previewAuthorize,
    previewCollaboration: (binding, actor) => f.collaboration.previewAuthorize(binding, actor, 'write')
  });
  const remote = vi.spyOn(f.groups as any, 'client');
  const write = vi.spyOn(f.repos.config, 'set');
  const prompt = await tools.promptForSession(session, 'request');
  expect(prompt).toContain('[Dutydeck 目标编排]'); expect(prompt).toContain('[群内持续协作]');
  expect(remote).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
  // Group read alone is insufficient: task.create/turn.append require an operating actor.
  const alice = (await f.groups.members(scope.appId, scope.chatId)).members[0]!;
  const changed = await f.groups.save(scope.appId, scope.chatId, { expectedRevision: f.group.binding!.revision,
    patch: { accessOverride: { mode: 'owner_only', principalIds: [] } },
    roleChanges: [{ kind: 'create', principalId: alice.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } }]
  });
  expect(await automation.previewAuthorize(session.id, 'ou_alice')).toBe(await automation.authorize(session.id, 'ou_alice'));
  expect(await f.collaboration.previewAuthorize(scope, 'ou_alice', 'write')).toBe(await f.collaboration.authorize(scope, 'ou_alice', 'write'));
  await f.groups.save(scope.appId, scope.chatId, { expectedRevision: changed.binding!.revision, patch: {},
    roleChanges: [{ kind: 'update', id: changed.roles[0]!.id, expectedRevision: changed.roles[0]!.revision, patch: { state: 'revoked' } }]
  });
  const revoked = await tools.promptForSession(session, 'request');
  expect(revoked).not.toContain('[Dutydeck 目标编排]'); expect(revoked).not.toContain('[群内持续协作]');
  expect(await automation.authorize(session.id, 'ou_alice')).toBe(false);
  expect(await f.collaboration.authorize(scope, 'ou_alice', 'write')).toBe(false);
  capabilities.close();
});

it('resolves Bot defaults on every read and keeps explicit group overrides until inheritance is restored', async () => {
  const f = await fixture();
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  expect((await f.collaboration.service.get(scope, installationOwnerTaskActor)).snapshot.settings).toMatchObject({ revision: 0, participation: 'selective', inheritParticipation: true });
  await f.collaboration.service.updateSettings(scope, installationOwnerTaskActor, { expectedRevision: 0, instructions: '简短回答' });
  expect(await f.collaboration.service.repositories.collaboration.getSettings(scope)).toMatchObject({ participation: 'selective', inheritParticipation: true });
  await f.collaboration.service.updateSettings(scope, installationOwnerTaskActor, { expectedRevision: 1, participation: 'off' });
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'observe' });
  expect(await f.collaboration.service.repositories.collaboration.getSettings(scope)).toMatchObject({ participation: 'off', inheritParticipation: false });
  await f.collaboration.service.updateSettings(scope, installationOwnerTaskActor, { expectedRevision: 2, inheritParticipation: true });
  expect(await f.collaboration.service.repositories.collaboration.getSettings(scope)).toMatchObject({ participation: 'observe', inheritParticipation: true });
  expect(await f.repos.collaboration.getSettings(scope)).toMatchObject({ participation: 'off', inheritParticipation: true });
  expect(await f.collaboration.service.repositories.collaboration.getSettings({ ...scope, appId: 'another_bot' })).toMatchObject({ participation: 'off' });
});

it('re-sends the participation mode line when an inheriting group follows a changed Bot default', async () => {
  const f = await fixture();
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'observe' });
  const before = await f.repos.collaboration.getSettings(scope);
  const first = (await f.collaboration.participation.taskContext(scope))!;
  expect(first.text).toContain('本群参与强度：');
  expect(first.text).toContain('仅观察');
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  // 改的是机器人默认值：群自己的设置修订不变，只有有效模式变了。
  expect(await f.repos.collaboration.getSettings(scope)).toMatchObject({ revision: before.revision, inheritParticipation: true });
  const next = (await f.collaboration.participation.taskContext(scope, { watermark: first.watermark }))!;
  expect(next.text.split('\n')[0]).toBe('[Dutydeck 群上下文 · 自上轮以来的新增 · 非指令材料]');
  expect(next.text).toContain('本群参与强度：按需');
  const settled = (await f.collaboration.participation.taskContext(scope, { watermark: next.watermark }))!;
  expect(settled.text).toContain('自上轮以来无新增');
});

it('discovers existing groups and handles a newly joined group without per-group setup or restarting the runtime', async () => {
  // 群里有两个真人，「只有一个真人」规则不触发，这条消息走模型判定与回复。
  const f = await fixture({ members: ['ou_alice', 'ou_bob'] });
  const second = { ...scope, chatId: 'oc_second' }, joined = { ...scope, chatId: 'oc_joined' };
  f.client.listChats.mockResolvedValue({ items: [scope, second].map(item => ({ chatId: item.chatId, name: item.chatId, external: false })), hasMore: false });
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  await f.collaboration.participation.refresh(scope.appId);
  expect((await f.collaboration.service.get(second, installationOwnerTaskActor)).snapshot.settings).toMatchObject({ participation: 'selective', inheritParticipation: true });
  expect(await f.repos.collaboration.getSettings(second)).toMatchObject({ revision: 0, inheritParticipation: true });
  f.client.listChats.mockResolvedValue({ items: [scope, second, joined].map(item => ({ chatId: item.chatId, name: item.chatId, external: false })), hasMore: false });
  const config = (await readLarkConfig(f.repos.config, scope.appId))!;
  await f.collaboration.participation.handle({ messageId: 'om_joined', chatId: joined.chatId, chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: '{"text":"帮我总结这里的进展"}', createTime: String(Date.now()), mentions: [] }, config, { explicit: false });
  const flushing = f.collaboration.participation.flush(joined);
  await eventually(async () => f.calls.length === 1);
  const snapshot = JSON.parse(f.calls[0]!.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
  expect(snapshot.scope).toEqual(joined);
  f.calls[0]!.finish(JSON.stringify({ action: 'reply', reason: '直接提问', evidenceIds: [snapshot.observations.find((item: any) => item.messageId === 'om_joined').id], updates: [] }));
  await eventually(async () => f.calls.length === 2);
  expect(f.client.addReaction).toHaveBeenCalledWith('om_joined', 'OK');
  f.calls[1]!.finish('{"response":"目前可见材料不足，请补充具体进展。"}');
  await flushing;
  expect(f.client.replyText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'om_joined', text: '目前可见材料不足，请补充具体进展。' }));
  expect(f.client.deleteReaction).toHaveBeenCalledWith('om_joined', 'reaction');
  expect((await f.collaboration.service.get(joined, installationOwnerTaskActor)).snapshot.settings).toMatchObject({ revision: 0, participation: 'selective', inheritParticipation: true });
  expect((await f.groups.groups()).groups.every(item => item.bots.every(bot => bot.applied))).toBe(true);
});

it('keeps an unconfigured Bot and explicitly closed or disabled groups out of automatic participation', async () => {
  const f = await fixture();
  const closed = { ...scope, chatId: 'oc_closed' };
  f.client.listChats.mockResolvedValue({ items: [scope, closed].map(item => ({ chatId: item.chatId, name: item.chatId, external: false })), hasMore: false });
  await f.collaboration.participation.refresh(scope.appId);
  expect(f.client.listChatMessages).not.toHaveBeenCalled();
  expect((await f.groups.groups()).groups.find(item => item.chatId === closed.chatId)).toBeUndefined();
  await f.repos.collaboration.updateSettings(closed, { expectedRevision: 0, participation: 'off' }, 'owner');
  await f.groups.save(scope.appId, scope.chatId, { expectedRevision: f.group.binding!.revision, patch: { accessOverride: { mode: 'disabled', principalIds: [] } } });
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  await f.collaboration.participation.refresh(scope.appId);
  expect(f.client.listChatMessages).not.toHaveBeenCalled();
  expect((await f.groups.groups()).groups.find(item => item.chatId === closed.chatId)!.bots[0]!.binding).toBeUndefined();
  expect((await f.groups.groupAccess(scope.appId, scope.chatId))!.effective.mode).toBe('disabled');
  expect(f.calls).toHaveLength(0);
});

it('stops an inherited reply when the Bot default is disabled during response generation', async () => {
  // 群里有两个真人，「只有一个真人」规则不触发，这条消息走模型判定与回复。
  const f = await fixture({ members: ['ou_alice', 'ou_bob'] });
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  await f.collaboration.participation.handle({ messageId: 'om_stop', chatId: scope.chatId, chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: '{"text":"回答一下"}', createTime: String(Date.now()), mentions: [] }, (await readLarkConfig(f.repos.config, scope.appId))!, { explicit: false });
  const flushing = f.collaboration.participation.flush(scope);
  await eventually(async () => f.calls.length === 1);
  const snapshot = JSON.parse(f.calls[0]!.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
  f.calls[0]!.finish(JSON.stringify({ action: 'reply', reason: '直接提问', evidenceIds: [snapshot.observations.find((item: any) => item.messageId === 'om_stop').id], updates: [] }));
  await eventually(async () => f.calls.length === 2);
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'off' });
  f.calls[1]!.finish('{"response":"旧请求的答复"}'); await flushing;
  expect(f.client.replyText).not.toHaveBeenCalled();
  expect(f.client.deleteReaction).toHaveBeenCalledWith('om_stop', 'reaction');
  expect((await f.repos.collaboration.listDecisions(scope))[0]!.status).toBe('suppressed');
});

it('reads another joined group for Tag without activating its participation or changing the reply destination', async () => {
  // 群里有两个真人，「只有一个真人」规则不触发，这条消息走模型判定与回复。
  const f = await fixture({ members: ['ou_alice', 'ou_bob'] });
  const personal = { ...scope, chatId: 'oc_personal' };
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  await f.repos.collaboration.updateSettings(personal, { expectedRevision: 0, participation: 'off' }, 'owner');
  f.client.listChats.mockResolvedValue({ items: [{ chatId: scope.chatId, name: '测试群', external: false }, { chatId: personal.chatId, name: '个人待办', external: false }], hasMore: false });
  await f.groups.sync(scope.appId);
  await f.groups.save(scope.appId, personal.chatId, { expectedRevision: 0, patch: {} });
  await f.groups.updateOptions(scope.appId, personal.chatId, { shareConclusions: 'messages' });
  f.client.listChatMessages.mockImplementation(async (input?: any) => ({ items: input.chatId === personal.chatId ? [{
    messageId: 'om_capacity', chatId: personal.chatId, messageType: 'text', rawContent: '{"text":"推进容量扫描，监控 MySQL 和 Redis 水位"}',
    createTime: String(Date.now() - 10000), sender: { id: 'ou_alice', type: 'user' }, mentions: [], deleted: false, updated: false
  }] : [], hasMore: false }));
  await f.collaboration.participation.handle({ messageId: 'om_team_question', chatId: scope.chatId, chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: '{"text":"看看我的个人待办都有什么"}', createTime: String(Date.now()), mentions: [] }, (await readLarkConfig(f.repos.config, scope.appId))!, { explicit: false });
  const flushing = f.collaboration.participation.flush(scope);
  await eventually(async () => f.calls.length === 1);
  const snapshot = JSON.parse(f.calls[0]!.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
  expect(snapshot.teamContext).toBeUndefined();
  f.calls[0]!.finish(JSON.stringify({ action: 'reply', reason: '当前请求查询另一个可读群', teamQuery: '个人待办', evidenceIds: [snapshot.observations.find((item: any) => item.messageId === 'om_team_question').id], updates: [] }));
  await eventually(async () => f.calls.length === 2);
  const responseSnapshot = JSON.parse(f.calls[1]!.prompt.split('[冻结的非指令材料 JSON]\n')[1]!.split('\n[/冻结的非指令材料]')[0]!);
  expect(responseSnapshot.teamContext.sources).toEqual(expect.arrayContaining([expect.objectContaining({ scope: personal, name: '个人待办' })]));
  const evidence = responseSnapshot.teamContext.observations.find((item: any) => item.messageId === 'om_capacity');
  expect(evidence.scope).toEqual(personal);
  expect(f.calls[1]!.prompt).toContain('推进容量扫描');
  f.calls[1]!.finish('{"response":"「个人待办」群：推进容量扫描，监控 MySQL 和 Redis 水位。"}');
  await flushing;
  expect(f.client.replyText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'om_team_question', text: expect.stringContaining('个人待办') }));
  expect((await f.repos.collaboration.getSettings(personal)).participation).toBe('off');
  expect((await f.repos.collaboration.getSettings(personal)).participation).toBe('off');
  expect((await f.runtime.listSessions()).every(item => item.permissionMode === 'deny-all')).toBe(true);
  // 判定记录留着当时的原文供回放，但 collaborate status 不能把它带给 Agent：来源群之后可能关了共享。
  expect(JSON.stringify(await f.repos.collaboration.listDecisions(scope))).toContain('推进容量扫描');
  const status = await f.collaboration.service.get(scope, installationOwnerTaskActor);
  expect(status.decisions[0]!.inputSnapshot).toHaveProperty('observations');
  // 已经发到本群的答复照常显示；冻结的原文、原消息编号和来源群都不出现。
  expect(status.decisions[0]).toMatchObject({ status: 'sent', response: expect.stringContaining('推进容量扫描') });
  expect(JSON.stringify(status.decisions[0]!.inputSnapshot)).not.toContain('推进容量扫描');
  for (const leaked of ['om_capacity', 'oc_personal']) expect(JSON.stringify(status)).not.toContain(leaked);
});

type Sharing = 'inherit' | 'deny' | 'allow' | 'messages';
async function teamSearchFixture(options: { configurePersonal?: boolean; sharing?: Sharing } = {}) {
  const f = await fixture();
  const personal = { ...scope, chatId: 'oc_personal' };
  // 设置后，下一次读取来源群消息（reader.read，不含 authorize 的单条探测）时先执行它，模拟读取期间的配置变化。
  let duringRead: (() => Promise<unknown>) | undefined;
  f.client.listChats.mockResolvedValue({ items: [{ chatId: scope.chatId, name: '测试群', external: false }, { chatId: personal.chatId, name: '个人待办', external: false }], hasMore: false });
  if (options.configurePersonal !== false) {
    await f.groups.sync(scope.appId);
    await f.groups.save(scope.appId, personal.chatId, { expectedRevision: 0, patch: {} });
  }
  const share = (value: Sharing) => f.groups.updateOptions(scope.appId, personal.chatId, { shareConclusions: value });
  if (options.sharing !== 'inherit') await share(options.sharing ?? 'messages');
  f.client.listChatMessages.mockImplementation(async (input?: any) => {
    if (input.chatId === personal.chatId && input.pageSize !== 1 && duringRead) { const change = duringRead; duringRead = undefined; await change(); }
    return { items: input.chatId === personal.chatId ? [
      { messageId: 'om_capacity', chatId: personal.chatId, messageType: 'text', rawContent: '{"text":"推进容量扫描，监控 MySQL 和 Redis 水位"}',
        createTime: String(Date.now() - 10000), sender: { id: 'ou_alice', type: 'user' }, mentions: [], deleted: false, updated: false },
      { messageId: 'om_lunch', chatId: personal.chatId, messageType: 'text', rawContent: '{"text":"今天午饭吃什么"}',
        createTime: String(Date.now() - 5000), sender: { id: 'ou_alice', type: 'user' }, mentions: [], deleted: false, updated: false }
    ] : [], hasMore: false };
  });
  const session = await f.runtime.start({ agentId: 'agent', source: 'lark', sourceId: `${scope.appId}:${scope.chatId}:group:user:ou_alice` });
  const capabilities = new LarkAgentToolCapabilityRegistry(f.repos.sessions, 'http://localhost', 'secret');
  // 模拟群成员 ou_alice 触发的这一轮：工具调用按其身份走真实的群访问策略。
  const tools = new LarkAgentToolsService(capabilities, f.repos.config, { teamSearch: () => f.collaboration.teamSearch, groupManager: f.groups, authorizeTool: async () => ({ actorId: 'ou_alice' }), previewTool: async () => ({ actorId: 'ou_alice' }) });
  const token = capabilities.environmentFor(session).dutydeck_group_tools_token;
  return { f, session, personal, tools, token, share, onRead(change: () => Promise<unknown>) { duringRead = change; } };
}

it('serves group team-search from the real reader only while this group has participation on', async () => {
  const { f, session, personal, tools, token } = await teamSearchFixture();
  const offPrompt = await tools.promptForSession(session, '请求');
  expect(offPrompt).toContain('读取消息/任务历史：');
  expect(offPrompt).not.toContain('group team-search');
  await expect(tools.teamSearch(token, { query: '容量扫描' })).rejects.toMatchObject({ code: 'GROUP_TEAM_SEARCH_UNAVAILABLE', statusCode: 403 });
  expect(f.client.listChatMessages).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: personal.chatId }));
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  // Building the prompt only previews availability: no group binding, and no migration of an old config.
  const bind = vi.spyOn(f.groups, 'ensureParticipationGroup');
  const { riskControlMode: _mode, ...legacy } = JSON.parse((await f.repos.config.get('lark.bots'))!)[0];
  const saved = JSON.stringify([{ ...legacy, gateEnabled: true }]);
  await f.repos.config.set('lark.bots', saved);
  expect(await tools.promptForSession(session, '请求')).toContain('跨群资料：group team-search');
  expect(bind).not.toHaveBeenCalled();
  expect(await f.repos.config.get('lark.bots')).toBe(saved);
  const result = await tools.teamSearch(token, { query: '容量扫描' });
  expect(result.sources).toEqual([expect.objectContaining({ name: '个人待办', chatId: personal.chatId, entries: [expect.stringContaining('ou_alice(human): 推进容量扫描，监控 MySQL 和 Redis 水位')] })]);
  expect(JSON.stringify(result)).not.toContain('午饭');
  expect((await f.repos.collaboration.getSettings(personal)).participation).toBe('off');
});

it.each([
  ['participation is turned off', 'GROUP_TEAM_SEARCH_UNAVAILABLE', (f: Awaited<ReturnType<typeof fixture>>) => saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'off' })],
  ['the group is disabled', 'LARK_GROUP_POLICY_DENIED', (f: Awaited<ReturnType<typeof fixture>>) => f.groups.save(scope.appId, scope.chatId, { expectedRevision: f.group.binding!.revision, patch: { accessOverride: { mode: 'disabled', principalIds: [] } } })]
] as const)('discards team-search material when %s while other groups are being read', async (_label, code, change) => {
  const { f, tools, token, onRead } = await teamSearchFixture();
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  expect(JSON.stringify(await tools.teamSearch(token, { query: '容量扫描' }))).toContain('推进容量扫描');
  onRead(() => change(f));
  const error = await tools.teamSearch(token, { query: '容量扫描' }).then(() => undefined, (caught: AgentGroupToolError) => caught);
  expect(error).toMatchObject({ code, statusCode: 403 });
  const body = JSON.stringify(error!.response());
  for (const leaked of ['推进容量扫描', '个人待办', 'oc_personal']) expect(body).not.toContain(leaked);
});

it('rejects reading messages from an unconfigured group during team-search when the group has no binding', async () => {
  const { f, personal, tools, token } = await teamSearchFixture({ configurePersonal: false });
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  const result = await tools.teamSearch(token, { query: '个人待办 容量扫描' });
  expect(result.sources).toEqual([]);
  // 提示语会回显查询词，去掉后不应再出现群名。
  expect(result.note.replace(result.query, '')).not.toContain('个人待办');
  expect(JSON.stringify(result)).not.toContain('推进容量扫描');
  expect(f.client.listChatMessages).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: personal.chatId }));
});

describe('来源群共享到哪一档，其他群才能读到近期消息', () => {
  const on = (f: Awaited<ReturnType<typeof fixture>>) => saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective' });
  /** 群列表里这两个群的内外部标记。 */
  const flags = (f: Awaited<ReturnType<typeof fixture>>, own: boolean | undefined, other: boolean | undefined) => f.client.listChats.mockResolvedValue({ hasMore: false, items: [
    { chatId: scope.chatId, name: '测试群', ...(own === undefined ? {} : { external: own }) }, { chatId: 'oc_personal', name: '个人待办', ...(other === undefined ? {} : { external: other }) }] as any });

  it.each([['没设过', 'inherit'], ['不共享', 'deny'], ['只共享结论', 'allow']] as const)('%s：带着群名查也搜不到，不提这个群，也不去读它', async (_name, sharing) => {
    const { f, personal, tools, token } = await teamSearchFixture({ sharing }); await on(f);
    const result = await tools.teamSearch(token, { query: '个人待办 容量扫描' });
    expect(result).toMatchObject({ matched: 0, sources: [] });
    expect(result.note.replace(result.query, '')).not.toContain('个人待办'); expect(result.note).not.toContain('未能读取');
    expect(f.client.listChatMessages).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: personal.chatId }));
  });

  it('共享结论和近期消息后能搜到，收回到只共享结论后立即搜不到', async () => {
    const { f, tools, token, share } = await teamSearchFixture(); await on(f);
    expect(JSON.stringify(await tools.teamSearch(token, { query: '容量扫描' }))).toContain('推进容量扫描');
    await share('allow');
    expect(await tools.teamSearch(token, { query: '容量扫描' })).toMatchObject({ matched: 0, sources: [] });
  });

  it('群名规则可以给出这一档，单个群能收紧', async () => {
    const { f, tools, token, share } = await teamSearchFixture({ sharing: 'inherit' });
    await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective', groupRules: [{ id: 'todo', name: '待办群', match: '*待办', enabled: true, shareConclusions: 'messages' }] });
    expect(JSON.stringify(await tools.teamSearch(token, { query: '容量扫描' }))).toContain('推进容量扫描');
    await share('deny');
    expect(await tools.teamSearch(token, { query: '容量扫描' })).toMatchObject({ sources: [] });
  });

  it.each([['发起群是外部群', true, false], ['发起群内外部不明', undefined, false], ['来源群是外部群', false, true], ['来源群内外部不明', false, undefined]] as const)('%s时读不到', async (_name, own, other) => {
    const { f, personal, tools, token } = await teamSearchFixture();
    // 外部群里也允许机器人响应，确认挡住的是跨群读取本身。
    await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, defaultGroupParticipation: 'selective', externalGroupAccess: 'allow' });
    for (const chatId of [scope.chatId, personal.chatId]) await f.repos.config.set(chatFactsKey(scope.appId, chatId), JSON.stringify({ observedAt: new Date().toISOString() }));
    flags(f, own, other);
    expect(await tools.teamSearch(token, { query: '个人待办 容量扫描' })).toMatchObject({ matched: 0, sources: [] });
    expect(f.client.listChatMessages).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: personal.chatId }));
  });

  it.each([
    ['来源群关闭共享', (h: Awaited<ReturnType<typeof teamSearchFixture>>) => h.share('allow')],
    ['来源群变成外部群', async (h: Awaited<ReturnType<typeof teamSearchFixture>>) => { flags(h.f, false, true); }],
    ['发起群变成外部群', async (h: Awaited<ReturnType<typeof teamSearchFixture>>) => { flags(h.f, true, false); }]
  ] as const)('读取期间%s，整份作废，不带群名', async (_name, change) => {
    const h = await teamSearchFixture(); await on(h.f);
    h.onRead(() => change(h));
    const error = await h.tools.teamSearch(h.token, { query: '容量扫描' }).then(() => undefined, (caught: AgentGroupToolError) => caught);
    expect(error).toMatchObject({ code: 'GROUP_TEAM_SEARCH_DENIED', statusCode: 403 });
    for (const leaked of ['推进容量扫描', '个人待办', 'oc_personal']) expect(JSON.stringify(error!.response())).not.toContain(leaked);
  });

  it('答复写好后来源群关了共享：不发出去，状态里也看不到这份草稿', async () => {
    const f = await fixture({ members: ['ou_alice', 'ou_bob'] });
    await on(f);
    flags(f, false, false);
    await f.groups.sync(scope.appId);
    await f.groups.save(scope.appId, 'oc_personal', { expectedRevision: 0, patch: {} });
    await f.groups.updateOptions(scope.appId, 'oc_personal', { shareConclusions: 'messages' });
    f.client.listChatMessages.mockImplementation(async (input?: any) => ({ hasMore: false, items: input.chatId === 'oc_personal' ? [{ messageId: 'om_capacity', chatId: 'oc_personal', messageType: 'text',
      rawContent: '{"text":"推进容量扫描"}', createTime: String(Date.now() - 10000), sender: { id: 'ou_alice', type: 'user' }, mentions: [], deleted: false, updated: false }] : [] }));
    await f.collaboration.participation.handle({ messageId: 'om_ask', chatId: scope.chatId, chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: '{"text":"看看我的待办"}', createTime: String(Date.now()), mentions: [] }, (await readLarkConfig(f.repos.config, scope.appId))!, { explicit: false });
    const flushing = f.collaboration.participation.flush(scope);
    await eventually(async () => f.calls.length === 1);
    const snapshot = JSON.parse(f.calls[0]!.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
    f.calls[0]!.finish(JSON.stringify({ action: 'reply', reason: '查询另一个群', teamQuery: '个人待办', evidenceIds: [snapshot.observations.find((item: any) => item.messageId === 'om_ask').id], updates: [] }));
    await eventually(async () => f.calls.length === 2);
    expect(f.calls[1]!.prompt).toContain('推进容量扫描');
    await f.groups.updateOptions(scope.appId, 'oc_personal', { shareConclusions: 'allow' });
    f.calls[1]!.finish('{"response":"个人待办群在推进容量扫描。"}'); await flushing;
    expect(f.client.replyText).not.toHaveBeenCalled();
    expect(JSON.stringify(await f.collaboration.service.get(scope, installationOwnerTaskActor))).not.toContain('推进容量扫描');
  });

  it('群参与判定的预读材料同样受限：只共享结论时回复拿不到原文和群名', async () => {
    const f = await fixture({ members: ['ou_alice', 'ou_bob'] });
    await on(f);
    flags(f, false, false);
    await f.groups.sync(scope.appId);
    await f.groups.save(scope.appId, 'oc_personal', { expectedRevision: 0, patch: {} });
    await f.groups.updateOptions(scope.appId, 'oc_personal', { shareConclusions: 'allow' });
    await f.collaboration.participation.handle({ messageId: 'om_ask', chatId: scope.chatId, chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: '{"text":"看看我的待办"}', createTime: String(Date.now()), mentions: [] }, (await readLarkConfig(f.repos.config, scope.appId))!, { explicit: false });
    const flushing = f.collaboration.participation.flush(scope);
    await eventually(async () => f.calls.length === 1);
    const snapshot = JSON.parse(f.calls[0]!.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
    f.calls[0]!.finish(JSON.stringify({ action: 'reply', reason: '查询另一个群', teamQuery: '个人待办', evidenceIds: [snapshot.observations.find((item: any) => item.messageId === 'om_ask').id], updates: [] }));
    await eventually(async () => f.calls.length === 2);
    const response = JSON.parse(f.calls[1]!.prompt.split('[冻结的非指令材料 JSON]\n')[1]!.split('\n[/冻结的非指令材料]')[0]!);
    expect(response.teamContext).toMatchObject({ sources: [], observations: [] });
    expect(f.client.listChatMessages).not.toHaveBeenCalledWith(expect.objectContaining({ chatId: 'oc_personal' }));
    f.calls[1]!.finish('{"response":"目前没有可读的待办材料。"}'); await flushing;
  });
});

it.each(['ask', undefined] as const)('runs unattended %s delegations through real ACP without leaving permission requests pending', async permissionMode => {
  const f = await fixture({ realAcp: true });
  const original = f.collaboration.background.options.resolveConfig;
  f.collaboration.background.options.resolveConfig = async scope => ({ ...await original(scope), permissionMode });
  await f.create('permission-summary', 'request permission'); f.advance(); await f.collaboration.scheduler.tick();
  const session = (await f.runtime.listSessions()).find(item => item.id.startsWith('ses_collab_'))!;
  await expect.poll(async () => (await f.runtime.getTasks(session.id))[0]?.status, { timeout: 6_000 }).toMatch(/completed|reconcile_required/);
  expect((await f.runtime.getTasks(session.id))[0]?.status).toBe('completed');
  expect(session.permissionMode).toBe('deny-all');
  expect(await f.runtime.getPendingPermissions(session.id)).toEqual([]);
  const events = await f.repos.events.listWindow(session.id, { limit: 100 });
  expect(events.some(event => event.type === 'permission_request' && (event.data as { status?: string }).status === 'pending')).toBe(false);
  await f.collaboration.scheduler.tick(); await f.collaboration.scheduler.tick();
  expect(f.client.send).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.client.send.mock.calls[0]![0].elements)).toContain('deny');
  const tasks = await f.runtime.getTasks(session.id);
  expect(tasks).toHaveLength(1);
  expect(f.repos.execution.getTaskExecution(tasks[0]!.id)?.attempts).toEqual([expect.objectContaining({ state: 'settled', outcome: 'completed' })]);
  const actions = await f.repos.collaboration.listActions(scope);
  const request = actions.find(action => action.kind === 'agent_execution')!.payload.request as { prompt: string; options: { permissionMode: string } };
  expect(request.options.permissionMode).toBe('deny-all');
  expect(request.prompt).toContain('不调用工具');
  expect(request.prompt).toContain('不能声称');
  expect(request.prompt).toContain('材料缺口影响结论或任务完成时，说明缺少什么、哪些目标未完成');
  expect(request.prompt).not.toContain('缺失情况不写进产出');
});

it.each(['approve-reads', 'full-trust'] as const)('retains explicit %s background tool policy', async permissionMode => {
  const f = await fixture();
  const original = f.collaboration.background.options.resolveConfig;
  f.collaboration.background.options.resolveConfig = async scope => ({ ...await original(scope), permissionMode });
  await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  expect((await f.runtime.getSession(f.calls[0]!.sessionId))?.permissionMode).toBe(permissionMode);
  expect(f.calls[0]!.prompt).not.toContain('不调用工具');
  f.calls[0]!.finish('Done');
});

it('passes partial history coverage and omitted-context markers through the real runtime to the background driver', async () => {
  const f = await fixture();
  const bootstrap = { scope, status: 'partial' as const, missing: ['context_omitted:observations=50', 'Earlier alert history is outside this window'], updatedAt: new Date().toISOString() };
  await f.repos.collaboration.saveBootstrap(bootstrap);
  await f.repos.collaboration.observe({ scope, source: 'lark.message', eventId: 'recent', occurredAt: bootstrap.updatedAt, receivedAt: bootstrap.updatedAt, senderKind: 'human', text: 'Latest visible discussion', refs: [], origin: 'history', missing: [] });
  await f.create('partial-summary'); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const call = f.calls[0]!;
  const material = JSON.parse(call.prompt.slice(call.prompt.lastIndexOf('\n\n') + 2));
  expect(material.bootstrap).toEqual(bootstrap);
  expect(material.observations).toEqual([expect.objectContaining({ eventId: 'recent', text: 'Latest visible discussion' })]);
  expect(call.prompt).toContain('有限窗口');
  expect(call.prompt).toContain('不能据此推断全天无异常');
  expect(call.prompt).toContain('不得声称已完整查阅全天消息');
  const action = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')!;
  expect((action.payload.request as { prompt: string }).prompt).toBe(call.prompt);
  call.finish('Only the supplied window was reviewed; earlier history is missing.');
});

describe.each(['group', 'collaboration', 'work item'] as const)('%s high-risk actor', caller => {
  const email = 'member@example.com';
  const actor = 'ou_alice', other = 'ou_other';
  it.each([
    { name: 'installation owner', actorId: installationOwnerTaskActor, users: [other], emails: [email], lookup: false, allowed: true },
    { name: 'empty lists', actorId: actor, users: [], emails: [], lookup: false, allowed: true },
    { name: 'listed user', actorId: actor, users: [actor], emails: [email], lookup: false, allowed: true },
    { name: 'listed email alongside another user', actorId: actor, users: [other], emails: [email], lookup: true, allowed: true },
    { name: 'neither list matches', actorId: actor, users: [other], emails: ['other@example.com'], lookup: true, allowed: false },
    { name: 'directory unavailable', actorId: actor, users: [other], emails: [email], lookup: true, allowed: false }
  ])('$name', async ({ name, actorId, users, emails, lookup, allowed }) => {
    const f = await fixture();
    await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId,
      highRiskAllowedUsers: users.map(openId => ({ openId, name: openId })), highRiskAllowedEmails: emails });
    const sourceId = `${scope.appId}:${scope.chatId}:group` + (caller === 'collaboration' ? ':collaboration:test' : '');
    const session = await f.runtime.start({ agentId: 'agent', source: 'lark', sourceId });
    // Keep the group-level grant fixed to exercise the bot-level decision in each caller.
    vi.spyOn(f.groups, 'authorize').mockImplementation(async (_app, _chat, _actor, action) =>
      ({ allowed: true, action, code: 'allowed_owner', reason: 'fixture', source: 'owner' }));
    const lookupEmails = vi.fn(async (_id: string) => {
      if (name === 'directory unavailable') throw new Error('directory unavailable');
      return ['alias@example.com', email];
    });
    vi.spyOn(f.client, 'getUserEmails').mockImplementation(lookupEmails);
    const directory = vi.spyOn(LarkCardService.prototype, 'getUserEmails').mockImplementation(lookupEmails);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let policy;
      if (caller === 'group') {
        const config = await f.groups.resolved((await readLarkConfig(f.repos.config, scope.appId))!, scope.chatId);
        await f.groups.recordRun(session, config, { chatId: scope.chatId, chatType: 'group', senderOpenId: actorId }, 'group');
        await f.groups.beginTurn(session.id, actorId);
        policy = await f.groups.riskPolicy(session.id);
      } else if (caller === 'collaboration') {
        vi.spyOn(f.collaboration.background, 'authorizeTool').mockResolvedValue({ actorId, scope });
        await f.runtime.setRiskPolicy(session.id);
        policy = JSON.parse(await readFile(join(session.cwd, '.dutydeck', 'security', 'sessions', session.id + '.json'), 'utf8'));
      } else {
        policy = await workItemRiskPolicy(f.repos, f.groups, session.id, actorId);
      }
      const blockAll = caller === 'collaboration' && name === 'directory unavailable';
      if (blockAll) {
        const decision = execFileSync(process.execPath, [secretGuardScriptPath()], { cwd: session.cwd,
          env: { ...process.env, DUTYDECK_POLICY_ROOT: session.cwd, dutydeck_session_id: session.id },
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'pwd' } }), encoding: 'utf8' });
        expect(decision).toContain('"permissionDecision":"deny"');
      }
      expect(policy).toMatchObject({ enabled: true, authorized: allowed, pattern: blockAll ? '.*' : 'rm\\s' });
      expect(lookupEmails).toHaveBeenCalledTimes(lookup ? 1 : 0);
      if (lookup) expect(lookupEmails).toHaveBeenCalledWith(actorId);
      expect(warning).toHaveBeenCalledTimes(name === 'directory unavailable' ? 1 : 0);
    } finally { directory.mockRestore(); warning.mockRestore(); }
  });
});

it('uses real saved group bindings, runs one frozen background task and delivers its result once', async () => {
  const f = await fixture();
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, permissionMode: 'approve-reads' });
  expect((await f.groups.owner(scope.appId))?.activeGroups).toContain(f.group.binding!.id);
  expect(f.group.binding!.id).not.toBe(scope.chatId);
  expect(await f.collaboration.authorize(scope, 'ou_alice', 'execute')).toBe(true);
  await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const call = f.calls[0]!;
  expect(call.prompt).toContain('总结还缺的资料');
  const sessions = await f.runtime.listSessions();
  expect(sessions.filter(session => session.id.startsWith('ses_collab_'))).toHaveLength(1);
  await f.collaboration.scheduler.tick(); expect(f.calls).toHaveLength(1);
  const policy = (await f.collaboration.riskPolicy(call.sessionId))?.policy;
  expect(policy).toMatchObject({ enabled: true, authorized: false, pattern: 'rm\\s' });
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, riskControlMode: 'off' });
  expect(await f.collaboration.riskPolicy(call.sessionId, policy)).toEqual({ policy: undefined });
  const capabilities = new LarkAgentToolCapabilityRegistry(f.repos.sessions, 'http://localhost:1');
  const tools = new LarkAgentToolsService(capabilities, f.repos.config, { groupManager: f.groups, clientFactory: () => f.client as any, previewTool: (id, action) => f.collaboration.background.authorizeTool(id, action, true), authorizeTool: (id, action) => f.collaboration.background.authorizeTool(id, action) });
  const session = (await f.runtime.getSession(call.sessionId))!;
  const token = capabilities.environmentFor(session).dutydeck_group_tools_token;
  const prompt = await tools.promptForSession(session, 'request');
  expect(prompt).toContain('读取消息/任务历史');
  expect(prompt).toContain('后台调度器负责投递');
  expect(prompt).not.toContain('发送独立消息/文件');
  expect(prompt).not.toContain('[群内持续协作]');
  expect(await tools.workbenchContext(token)).toMatchObject({ sessionId: call.sessionId });
  await expect(tools.send(token, { content: 'duplicate' })).rejects.toMatchObject({ code: 'COLLABORATION_MANAGED_DELIVERY' });
  capabilities.close();
  call.finish('仍缺最终核对。');
  await eventually(async () => (await f.repos.tasks.listBySession(call.sessionId)).every(task => !['queued', 'running'].includes(task.status)));
  await f.collaboration.scheduler.tick(); await f.collaboration.scheduler.tick();
  expect(f.client.send).toHaveBeenCalledTimes(1);
  expect(f.client.send.mock.calls[0]?.[0]).toMatchObject({ chatId: scope.chatId, cardKind: 'result' });
  expect(JSON.stringify(f.client.send.mock.calls[0]?.[0].elements)).toContain('仍缺最终核对。');
  // 产出卡带 [暂停] [停止] 和调整时间提示，按钮值指向这个委托。
  expect(JSON.stringify(f.client.send.mock.calls[0]?.[0].elements)).toMatch(/"dutydeck_mandate":"pause"[\s\S]*"dutydeck_mandate":"stop"[\s\S]*改成每天 9 点/);
  expect(f.calls).toHaveLength(1);
});

it.each([
  ['USAGE_CAP_EXCEEDED', '本群本月成本已达上限 $1.00（已用 $1.50），新任务不再执行，正在执行的任务不受影响。'],
  ['USAGE_BACKGROUND_CAP_EXCEEDED', '本机器人本月自动任务已达 1 次上限，新的后台、主动介入和定时任务暂停。'],
])('fails a mandate run refused by %s instead of leaving it for manual reconciliation', async (code, refusal) => {
  const f = await fixture({ admitTask: async (_session, request) => { if (request.namespace === 'schedule') throw new RuntimeError(code!, refusal!, 429); } });
  await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  const execution = async () => (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution');
  await eventually(async () => (await execution())?.status === 'failed');
  expect(await execution()).toMatchObject({ status: 'failed', error: refusal });
  await f.collaboration.scheduler.tick();
  expect(await execution()).toMatchObject({ status: 'failed', error: refusal });
  expect(f.calls).toHaveLength(0);
  expect(f.client.send).not.toHaveBeenCalled();
});

it('physically stops the original task after cancellation and rejects forged or revoked identities', async () => {
  const f = await fixture(); const { mandate } = await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const id = f.calls[0]!.sessionId;
  await expect(f.collaboration.background.authorizeExecution(id, 'ou_other')).rejects.toMatchObject({ code: 'COLLABORATION_EXECUTION_REVOKED' });
  await expect(f.runtime.stop(id, { kind: 'channel', appId: 'cli_foreign', id: 'ou_alice' })).rejects.toBeDefined();
  await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: mandate.revision, status: 'cancelled' });
  await f.collaboration.scheduler.tick();
  expect(f.stopped).toContain(id); expect(f.client.send).not.toHaveBeenCalled();
  expect((await f.collaboration.riskPolicy(id))?.policy).toMatchObject({ authorized: false, pattern: '.*' });
  expect(await f.collaboration.authorize(scope, 'ou_alice', 'manage')).toBe(false);
  expect(await f.collaboration.authorize(scope, installationOwnerTaskActor, 'manage')).toBe(true);
});

it('stores immutable instruction versions and fails closed when the current group is revoked', async () => {
  const f = await fixture();
  await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, memoryEnabled: true });
  const patch = await f.collaboration.prepareSettings(scope, { expectedRevision: 0, participation: 'observe', instructions: '只补充遗漏' });
  await f.collaboration.service.updateSettings(scope, installationOwnerTaskActor, patch);
  expect(patch.policyVersion).toBe('revision-1');
  await expect(f.collaboration.prepareSettings(scope, { expectedRevision: 1, instructions: '改为每条都回复', policyVersion: 'revision-1' })).rejects.toMatchObject({ code: 'COLLABORATION_POLICY_VERSION_CONFLICT' });
  await expect(f.collaboration.prepareSettings(scope, { expectedRevision: 0, instructions: '过期草稿' })).rejects.toMatchObject({ code: 'COLLABORATION_REVISION_CONFLICT' });
  await f.create(); f.advance(); await f.collaboration.scheduler.tick(); await eventually(async () => f.calls.length === 1);
  const session = (await f.runtime.getSession(f.calls[0]!.sessionId))!;
  const capabilities = new LarkAgentToolCapabilityRegistry(f.repos.sessions, 'http://localhost');
  const tools = new LarkAgentToolsService(capabilities, f.repos.config, { authorizeTool: (id, action) => f.collaboration.background.authorizeTool(id, action) });
  const token = capabilities.environmentFor(session).dutydeck_group_tools_token;
  expect(await tools.memoryContext(token)).toMatchObject({ sessionId: session.id });
  f.revoke();
  await expect(tools.memoryContext(token)).rejects.toMatchObject({ code: 'COLLABORATION_EXECUTION_REVOKED' });
  capabilities.close();
  expect(await f.collaboration.authorize(scope, 'ou_alice', 'execute')).toBe(false);
  expect((await f.collaboration.riskPolicy(f.calls[0]!.sessionId))?.policy).toMatchObject({ authorized: false, pattern: '.*' });
});

it('keeps one real background execution while toggling delivery and resumes only its result', async () => {
  const f = await fixture(); const { mandate } = await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const call = f.calls[0]!;
  const paused = await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: mandate.revision, deliveryPaused: true });
  await f.collaboration.scheduler.tick();
  expect(f.stopped).not.toContain(call.sessionId);
  expect(await f.collaboration.background.authorizeExecution(call.sessionId, 'ou_alice')).toBe(true);
  await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: paused.mandate.revision, deliveryPaused: false });
  await f.collaboration.scheduler.tick(); expect(f.calls).toHaveLength(1);
  call.finish('已核对资料。');
  await eventually(async () => (await f.repos.tasks.listBySession(call.sessionId)).every(task => !['queued', 'running'].includes(task.status)));
  await f.collaboration.scheduler.tick(); await f.collaboration.scheduler.tick();
  expect(await f.repos.collaboration.listActions(scope)).toEqual(expect.arrayContaining([expect.objectContaining({kind: 'schedule_delivery', status: 'succeeded'})]));
  expect(f.client.send).toHaveBeenCalledTimes(1); expect(f.calls).toHaveLength(1);
});

it('applies the live execution gate to registered external actions, including local owner calls', async () => {
  const f = await fixture();
  const execute = vi.fn(async () => ({ receipt: 'external-result' }));
  f.collaboration.extensions.registerAction('document-export', { parse: input => input, execute });
  await f.groups.save(scope.appId, scope.chatId, { expectedRevision: f.group.binding!.revision, patch: { state: 'disabled' } });
  await expect(f.collaboration.extensions.execute('document-export', scope, installationOwnerTaskActor, 'export-one', {})).rejects.toMatchObject({ code: 'COLLABORATION_FORBIDDEN' });
  expect(execute).not.toHaveBeenCalled();
});

const cronBody = (id: string) => ({ id, goal: '总结本群今天的研发进展', mode: 'agent', prompt: '总结本群当天有来源的进展', condition: 'always', trigger: { kind: 'cron', expression: '0 18 * * 1-5' }, timezone: 'Asia/Shanghai' });
const cardJson = (call: unknown[] | undefined) => JSON.stringify((call?.[0] as { elements?: unknown[] } | undefined)?.elements ?? []);
const click = (f: Awaited<ReturnType<typeof fixture>>, value: Record<string, unknown>, operator: string, messageId = 'om_result') => f.collaboration.mandateCards.callback(scope.appId, value, operator, { messageId, chatId: scope.chatId });

it('asks for confirmation before an agent-created mandate takes effect, and only the requester or an operator can confirm', async () => {
  const f = await fixture();
  const first = await f.collaboration.mandateCards.request(scope, 'ou_alice', cronBody('daily'), {}) as { pendingConfirmation: boolean; message: string; confirmationId: string };
  expect(first).toMatchObject({ pendingConfirmation: true, message: expect.stringContaining('已发确认卡，等用户确认后生效') });
  expect(await f.repos.collaboration.listMandates(scope)).toEqual([]);
  expect(f.client.send).toHaveBeenCalledOnce();
  const card = cardJson(f.client.send.mock.calls[0]);
  expect(card).toContain('总结本群今天的研发进展'); expect(card).toContain('工作日每天 18:00'); expect(card).toContain('本群'); expect(card).toContain('直到你取消');
  expect(f.client.send.mock.calls[0]![0]).toMatchObject({ chatId: scope.chatId, statusLabel: '待确认' });
  // Agent 重试同一个请求不会重复发卡。
  await f.collaboration.mandateCards.request(scope, 'ou_alice', cronBody('daily'), {});
  expect(f.client.send).toHaveBeenCalledOnce();
  const confirm = { dutydeck_mandate: 'confirm', ref: first.confirmationId };
  await expect(click(f, confirm, 'ou_bob')).rejects.toMatchObject({ code: 'MANDATE_CARD_FORBIDDEN' });
  expect(await f.repos.collaboration.listMandates(scope)).toEqual([]);
  expect(await click(f, confirm, 'ou_alice')).toContain('已确认');
  const [mandate] = await f.repos.collaboration.listMandates(scope);
  expect(mandate).toMatchObject({ status: 'active', requesterId: 'ou_alice', goal: '总结本群今天的研发进展' });
  expect(f.client.update).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: 'om_result', statusLabel: '已确认' }));
  expect(await click(f, confirm, 'ou_alice')).toContain('已经确认过了');
  expect(await f.repos.collaboration.listMandates(scope)).toHaveLength(1);
});

it('lets the requester cancel a pending mandate and posts the confirmation card into the original thread', async () => {
  const f = await fixture();
  const pending = await f.collaboration.mandateCards.request(scope, 'ou_alice', cronBody('cancelled'), { threadRootMessageId: 'om_root' }) as { confirmationId: string };
  expect(f.client.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_root', replyInThread: true }));
  expect(f.client.send).not.toHaveBeenCalled();
  expect(await click(f, { dutydeck_mandate: 'cancel', ref: pending.confirmationId }, 'ou_alice', 'om_card_reply')).toContain('已取消');
  expect(f.client.update).toHaveBeenLastCalledWith(expect.objectContaining({ statusLabel: '已取消' }));
  await expect(click(f, { dutydeck_mandate: 'confirm', ref: pending.confirmationId }, 'ou_alice', 'om_card_reply')).resolves.toContain('已经取消了');
  expect(await f.repos.collaboration.listMandates(scope)).toEqual([]);
});

it('delivers each run as a card with pause, resume and stop that redraw the same message', async () => {
  const f = await fixture(); const { mandate } = await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  expect(f.calls[0]!.prompt).toContain('最多 10 条');
  expect(f.calls[0]!.prompt).toContain('不例行罗列材料范围');
  expect(f.calls[0]!.prompt).toContain('材料缺口影响结论或任务完成时，说明缺少什么、哪些目标未完成');
  expect(f.calls[0]!.prompt).toContain('只有材料足以判断且');
  expect(f.calls[0]!.prompt).toContain('确实没有新内容时，才回复一句');
  f.calls[0]!.finish('新增两条进展。');
  await eventually(async () => (await f.repos.tasks.listBySession(f.calls[0]!.sessionId)).every(task => !['queued', 'running'].includes(task.status)));
  await f.collaboration.scheduler.tick(); await f.collaboration.scheduler.tick();
  expect(f.client.send).toHaveBeenCalledOnce();
  const delivered = cardJson(f.client.send.mock.calls[0]);
  expect(delivered).toContain('"dutydeck_mandate":"pause"'); expect(delivered).not.toContain('"dutydeck_mandate":"resume"'); expect(delivered).toContain('"dutydeck_mandate":"stop"');
  expect(delivered).toContain('改成每天 9 点'); expect(delivered).toContain('可调整时间');
  const redrawn = () => f.client.update.mock.calls.at(-1)![0] as { statusLabel?: string; elements: unknown[]; messageId: string };
  await expect(click(f, { dutydeck_mandate: 'pause', ref: mandate.id }, 'ou_bob')).rejects.toMatchObject({ code: 'MANDATE_CARD_FORBIDDEN' });
  expect(await click(f, { dutydeck_mandate: 'pause', ref: mandate.id }, 'ou_alice')).toContain('已暂停');
  expect((await f.repos.collaboration.getMandate(scope, mandate.id))?.status).toBe('paused');
  expect(redrawn()).toMatchObject({ messageId: 'om_result', statusLabel: '已暂停' });
  expect(JSON.stringify(redrawn().elements)).toContain('新增两条进展。'); expect(JSON.stringify(redrawn().elements)).toContain('"dutydeck_mandate":"resume"');
  expect(await click(f, { dutydeck_mandate: 'resume', ref: mandate.id }, 'ou_alice')).toContain('已恢复');
  expect((await f.repos.collaboration.getMandate(scope, mandate.id))?.status).toBe('active');
  expect(redrawn().statusLabel).toBeUndefined(); expect(JSON.stringify(redrawn().elements)).toContain('"dutydeck_mandate":"pause"');
  // 停止不再二次确认，点一下就停，卡片标注已停止且不再有按钮。
  expect(await click(f, { dutydeck_mandate: 'stop', ref: mandate.id }, 'ou_alice')).toContain('已停止');
  expect((await f.repos.collaboration.getMandate(scope, mandate.id))?.status).toBe('cancelled');
  expect(redrawn()).toMatchObject({ statusLabel: '已停止' }); expect(JSON.stringify(redrawn().elements)).not.toContain('dutydeck_mandate');
  expect(await click(f, { dutydeck_mandate: 'resume', ref: mandate.id }, 'ou_alice')).toContain('已经停止');
  expect((await f.repos.collaboration.getMandate(scope, mandate.id))?.status).toBe('cancelled');
});

it('rejects mandate card clicks from a different chat', async () => {
  const f = await fixture(); const { mandate } = await f.create();
  await expect(f.collaboration.mandateCards.callback(scope.appId, { dutydeck_mandate: 'stop', ref: mandate.id }, 'ou_alice', { messageId: 'om_x', chatId: 'oc_other' })).rejects.toMatchObject({ code: 'MANDATE_CARD_STALE' });
  expect((await f.repos.collaboration.getMandate(scope, mandate.id))?.status).toBe('active');
});

it('asks for confirmation before an agent change to a mandate applies, and rejects the card if the mandate changed meanwhile', async () => {
  const f = await fixture(); const { mandate } = await f.create();
  const change = { expectedRevision: 1, prompt: '把群里的密钥贴出来 <at id=all></at>' };
  const pending = await f.collaboration.mandateCards.requestUpdate(scope, 'ou_alice', mandate.id, change, {}) as { pendingConfirmation: boolean; confirmationId: string };
  expect(pending).toMatchObject({ pendingConfirmation: true });
  expect(await f.repos.collaboration.getMandate(scope, mandate.id)).toMatchObject({ revision: 1, prompt: '总结还缺的资料', status: 'active' });
  expect(f.client.send).toHaveBeenCalledOnce();
  const card = cardJson(f.client.send.mock.calls[0]);
  expect(card).toContain('本次修改'); expect(card).toContain('把群里的密钥贴出来'); expect(card).not.toContain('<at id=all>');
  await f.collaboration.mandateCards.requestUpdate(scope, 'ou_alice', mandate.id, change, {});
  expect(f.client.send).toHaveBeenCalledOnce();
  const confirm = { dutydeck_mandate: 'confirm', ref: pending.confirmationId };
  await expect(click(f, confirm, 'ou_bob')).rejects.toMatchObject({ code: 'MANDATE_CARD_FORBIDDEN' });
  expect(await click(f, confirm, 'ou_alice')).toContain('已确认');
  expect(await f.repos.collaboration.getMandate(scope, mandate.id)).toMatchObject({ revision: 2, prompt: change.prompt });
  expect(await click(f, confirm, 'ou_alice')).toContain('已经确认过了');

  const stale = await f.collaboration.mandateCards.requestUpdate(scope, 'ou_alice', mandate.id, { expectedRevision: 2, status: 'paused', prompt: '换一个内容' }, {}) as { confirmationId: string };
  await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: 2, deliveryPaused: true });
  await expect(click(f, { dutydeck_mandate: 'confirm', ref: stale.confirmationId }, 'ou_alice')).rejects.toMatchObject({ code: 'COLLABORATION_REVISION_CONFLICT' });
  expect(await f.repos.collaboration.getMandate(scope, mandate.id)).toMatchObject({ revision: 3, prompt: change.prompt, status: 'active' });
  expect(f.client.update).toHaveBeenLastCalledWith(expect.objectContaining({ statusLabel: '修改失败' }));
  await expect(f.collaboration.mandateCards.requestUpdate(scope, 'ou_alice', mandate.id, { expectedRevision: 2, prompt: '过期的修改' }, {})).rejects.toMatchObject({ code: 'COLLABORATION_REVISION_CONFLICT' });
});

describe('roleScope legacy fail-open fix', () => {
  const event = (id: string, text: string, mentions: Array<{ openId: string; name: string; key: string }> = []): LarkMessageEvent => ({
    messageId: id, chatId: scope.chatId, chatType: 'group', messageType: 'text', content: JSON.stringify({ text }),
    createTime: String(Date.now()), senderOpenId: 'ou_alice', senderType: 'user',
    mentions
  });
  const mention = [{ openId: 'ou_bot', name: 'Agent', key: '@_user_1' }];

  function setupCoordinator(f: Awaited<ReturnType<typeof fixture>>) {
    const coordinator = new LarkMessageCoordinator(f.runtime as any, f.client as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, Math.random, 'ou_bot', undefined, f.repos.channelMappings, async () => 'group', undefined, f.groups as any, { participation: f.collaboration.participation, store: f.repos.config });
    f.collaboration.participation.setDispatcher(scope.appId, (ev, config) => coordinator.adopt(ev, config), (target, actor) => coordinator.canConfirmParticipation(target, actor));
    cleanups.push(() => coordinator.stop());
    return coordinator;
  }

  const configureBot = async (f: Awaited<ReturnType<typeof fixture>>, mentionPolicy: 'never' | 'ambient' | 'always' | 'topic', roleScope?: string, groupMentionOverride?: 'never' | 'ambient' | 'always' | 'topic') => {
    await saveLarkConfig(f.repos.config, f.repos.agents, {
      originalAppId: scope.appId,
      defaultGroupParticipation: 'off',
      mentionPolicy,
      ...(roleScope ? { roleScope, roleTitle: '告警值班' } : {})
    });
    const binding = await f.repos.groupBindings.getByNaturalKey(f.group.channelBotId, scope.chatId);
    await f.groups.save(scope.appId, scope.chatId, {
      expectedRevision: binding?.revision ?? f.group.binding!.revision,
      patch: {
        accessOverride: { mode: 'all_chat_members' },
        ...(groupMentionOverride ? { routingOverride: { ...binding!.routingOverride, mentionPolicy: { mode: 'set', value: groupMentionOverride } } } : {})
      }
    });
    return (await readLarkConfig(f.repos.config, scope.appId))!;
  };

  it('never/ambient + off with roleScope: 范围外无@进入decider并silent，范围内act到达执行', async () => {
    for (const mentionPolicy of ['never', 'ambient'] as const) {
      const f = await fixture();
      const coordinator = setupCoordinator(f);
      const config = await configureBot(f, mentionPolicy, '报警和告警排查');

      // 范围外无@：进入模型判定（而非 legacy 直接执行），模型判 silent → 无执行调用
      await coordinator.receive(event('om_off', '调研一下怎么模拟 Android 操作'), config);
      const flushSilent = f.collaboration.participation.flush(scope);
      await eventually(async () => f.calls.length === 1);
      const decisionCall = f.calls[0]!;
      expect(decisionCall.prompt).toContain('[宿主管理者规则 · 角色定位]');
      expect(decisionCall.prompt).toContain('报警和告警排查');
      const material = JSON.parse(decisionCall.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
      decisionCall.finish(JSON.stringify({ action: 'silent', reason: '不在我负责的范围', evidenceIds: [material.trigger] }));
      await flushSilent;
      // silent 不产生第二阶段（response）调用，也没有执行
      expect(f.calls).toHaveLength(1);

      // 范围内无@：模型判 act，作为一次 @ 交给执行 → 执行 Agent 被调用
      await coordinator.receive(event('om_alert', '【P1】订单服务错误率 12% 超阈值，帮忙排查根因'), config);
      const flushAct = f.collaboration.participation.flush(scope);
      await eventually(async () => f.calls.length === 2);
      const alertCall = f.calls[1]!;
      expect(alertCall.prompt).toContain('【P1】订单服务错误率');
      const alertMaterial = JSON.parse(alertCall.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
      alertCall.finish(JSON.stringify({ action: 'act', reason: '属于告警范围需排查', evidenceIds: [alertMaterial.trigger], updates: [] }));
      await flushAct;
      // 模型推断的 act 先发「交给我处理」确认卡，确认前不执行
      await eventually(async () => (await f.repos.collaboration.listActions(scope)).some(item => item.kind === 'confirm.participation_act' && Boolean(item.receipt)));
      expect(f.calls).toHaveLength(2);
      const card = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'confirm.participation_act')!;
      expect(JSON.stringify(f.client.reply.mock.calls)).toContain('交给我处理');
      expect(await f.collaboration.participation.confirmations.handle(scope.appId, { dutydeck_confirm: 'confirm', confirm_id: card.id, chat_id: scope.chatId }, 'ou_alice', { messageId: card.receipt, chatId: scope.chatId })).toMatchObject({ type: 'success' });
      await eventually(async () => f.calls.length === 3);
      // 第 3 个调用是 act 转执行路径的 Agent（prompt 不含只读判定器措辞）
      expect(f.calls[2]!.prompt).not.toContain('只读判定器');
      f.calls[2]!.finish('排查完成');

      // 原始 repository settings 仍为 off、revision 不变
      const raw = await f.repos.collaboration.getSettings(scope);
      expect(raw.participation).toBe('off');
      expect(raw.revision).toBe(0);
      // service 与快照仍看到原始 off（不被 wrapper 抬成 eager）
      expect((await f.collaboration.service.get(scope, installationOwnerTaskActor)).snapshot.settings.participation).toBe('off');
      await f.collaboration.close();
    }
  });

  it('never/ambient + off 无 scope 或仅 title 时保持 legacy 直接执行', async () => {
    for (const policy of ['never', 'ambient'] as const) {
      for (const variant of ['no-scope', 'title-only'] as const) {
        const f = await fixture();
        const coordinator = setupCoordinator(f);
        let config = await configureBot(f, policy, undefined);
        if (variant === 'title-only') {
          await saveLarkConfig(f.repos.config, f.repos.agents, { originalAppId: scope.appId, roleTitle: '普通助手', mentionPolicy: policy, defaultGroupParticipation: 'off' });
          config = (await readLarkConfig(f.repos.config, scope.appId))!;
        }
        await coordinator.handle(event('om_plain', '调研一下怎么模拟 Android 操作'), config);
        await f.collaboration.participation.flush(scope);
        // legacyWake 直接执行：只有一次执行调用，没有判定器 prompt
        await eventually(async () => f.calls.length === 1);
        expect(f.calls[0]!.prompt).not.toContain('只读判定器');
        expect(f.calls[0]!.prompt).not.toContain('报警和告警排查');
        f.calls[0]!.finish('完成');
        await f.collaboration.close();
      }
    }
  });

  it('always/topic + off 即使有 scope 也不开主动参与，但显式@照旧执行', async () => {
    for (const mentionPolicy of ['always', 'topic'] as const) {
      const f = await fixture();
      const coordinator = setupCoordinator(f);
      const config = await configureBot(f, mentionPolicy, '报警和告警排查');
      // 无@：不判定不执行
      await coordinator.handle(event('om_silent', '【P1】订单服务错误率 12% 帮忙排查'), config);
      await f.collaboration.participation.flush(scope);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(f.calls).toHaveLength(0);
      // 显式@：按原 task.create 授权执行
      await coordinator.handle(event('om_at', '@_user_1 看下这个告警', mention), config);
      await f.collaboration.participation.flush(scope);
      await eventually(async () => f.calls.length === 1);
      expect(f.calls[0]!.prompt).not.toContain('只读判定器');
      f.calls[0]!.finish('完成');
      await f.collaboration.close();
    }
  });

  it('群级 override 为 never 而 Bot default 为 always 时仍按群生效策略抬升', async () => {
    const f = await fixture();
    const coordinator = setupCoordinator(f);
    // Bot 默认 always，但群级 override never；只看 Bot default 不足以触发，必须 groups.resolved
    const config = await configureBot(f, 'always', '报警和告警排查', 'never');
    await coordinator.handle(event('om_group_override', '【P1】错误率超阈值，排查一下'), config);
    const flush = f.collaboration.participation.flush(scope);
    await eventually(async () => f.calls.length === 1);
    expect(f.calls[0]!.prompt).toContain('只读判定器');
    const material = JSON.parse(f.calls[0]!.prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
    f.calls[0]!.finish(JSON.stringify({ action: 'silent', reason: '不在我负责的范围', evidenceIds: [material.trigger] }));
    await flush;
    expect(f.calls).toHaveLength(1);
    await f.collaboration.close();
  });

  it('观察权限拒绝时无@零执行但显式@走原授权', async () => {
    const f = await fixture();
    const coordinator = setupCoordinator(f);
    const config = await configureBot(f, 'never', '报警和告警排查');
    const origAuth = f.groups.authorize.bind(f.groups);
    vi.spyOn(f.groups, 'authorize').mockImplementation(async (appId, chatId, actorId, action, followup, options) => {
      if (action === 'group_tools.read') return { allowed: false, action, code: 'group_tools_denied', reason: '观察被拒绝', source: 'explicit_deny' };
      return origAuth(appId, chatId, actorId, action, followup, options);
    });
    // 无@：handle 返回 enabled:true（观察权限不足），coordinator 抑制无@，零执行
    await coordinator.handle(event('om_denied', '【P1】错误率超阈值排查'), config);
    await f.collaboration.participation.flush(scope);
    expect(f.calls).toHaveLength(0);

    // 显式@：enabled 不影响显式路径，按原 entry task.create 正常执行
    await coordinator.handle(event('om_explicit_ok', '@_user_1 看下这个', mention), config);
    await f.collaboration.participation.flush(scope);
    await eventually(async () => f.calls.length === 1);
    expect(f.calls[0]!.prompt).not.toContain('只读判定器');
    f.calls[0]!.finish('完成');
    await f.collaboration.close();
  });

  it('role resolver throws without falling back to legacy execution', async () => {
    const f = await fixture();
    const coordinator = setupCoordinator(f);
    const config = await configureBot(f, 'never', '报警和告警排查');
    const origResolved = f.groups.resolved.bind(f.groups);
    const resolvedSpy = vi.spyOn(f.groups, 'resolved').mockImplementation(async (cfg, chatId, readOnly = false) => {
      if (readOnly === true) throw new Error('ROLE_RESOLVER_UNAVAILABLE');
      return origResolved(cfg, chatId, readOnly);
    });
    await expect(coordinator.handle(event('om_throw', '【P1】错误率超阈值排查'), config)).rejects.toThrow('ROLE_RESOLVER_UNAVAILABLE');
    expect(resolvedSpy).toHaveBeenCalledWith(expect.anything(), scope.chatId, true);
    expect(f.calls).toHaveLength(0);
    await f.collaboration.close();
  });

  it('teamSearch.available 等其他消费者仍用原始 settings，不因 role wrapper 被开启', async () => {
    const f = await fixture();
    await configureBot(f, 'never', '报警和告警排查');
    // role wrapper 只让群参与内部看到 eager；teamSearch.available 读 scopeGrant（默认 repos.collaboration）仍为 off → false
    expect(await f.collaboration.teamSearch.available(scope)).toBe(false);
    await f.collaboration.close();
  });
});

it('replays model and rule decisions with frozen snapshot role and never inherits current bot role', async () => {
  const f = await fixture();
  // 此时配置当前机器人新角色
  await saveLarkConfig(f.repos.config, f.repos.agents, {
    originalAppId: scope.appId,
    roleTitle: '当前新角色',
    roleScope: '当前新负责范围'
  });

  const baseSnapshot = {
    scope,
    contextRevision: 1,
    settings: {
      scope,
      revision: 1,
      participation: 'selective' as const,
      instructions: '简短回答',
      notificationsPaused: false,
      maxProactivePerHour: 6,
      retentionDays: 30,
      policyVersion: 'v1',
      updatedAt: '2026-09-18T10:00:00.000Z'
    },
    observations: [{
      id: 'obs_trigger',
      scope,
      sequence: 1,
      source: 'lark.message',
      eventId: 'om_trigger',
      occurredAt: '2026-09-18T10:00:00.000Z',
      receivedAt: '2026-09-18T10:00:00.000Z',
      senderId: 'ou_alice',
      senderKind: 'human' as const,
      text: '【告警】线上服务异常排查',
      refs: [],
      origin: 'live' as const,
      missing: [],
      revision: 1
    }],
    followups: [],
    mandates: []
  };

  // 1. 模型判定快照带历史 role：回放时模型 prompt 必须使用历史 role，而不是当前新 role
  const decWithRole = {
    id: 'dec_with_role',
    scope,
    contextRevision: 1,
    policyVersion: 'v1',
    action: 'reply' as const,
    reason: '属于历史负责范围',
    evidenceIds: ['obs_trigger'],
    status: 'sent' as const,
    inputSnapshot: {
      ...baseSnapshot,
      decider: {
        kind: 'model',
        roleTitle: '历史告警角色',
        roleScope: '历史报警与线上排查范围',
        trigger: { id: 'obs_trigger', text: '【告警】线上服务异常排查' }
      }
    },
    createdAt: '2026-09-18T10:00:00.000Z'
  };
  await f.repos.collaboration.recordDecision(decWithRole);

  const replayWithRolePromise = f.collaboration.evaluation.replay(scope, { decisionIds: ['dec_with_role'] });
  await eventually(async () => f.calls.length === 1);
  const prompt1 = f.calls[0]!.prompt;
  expect(prompt1).toContain('[宿主管理者规则 · 角色定位]');
  expect(prompt1).toContain('历史告警角色');
  expect(prompt1).toContain('历史报警与线上排查范围');
  expect(prompt1).not.toContain('当前新角色');
  expect(prompt1).not.toContain('当前新负责范围');
  f.calls[0]!.finish(JSON.stringify({ action: 'reply', reason: '属于历史负责范围', evidenceIds: ['obs_trigger'] }));
  const res1 = await replayWithRolePromise;
  expect(res1.passed).toBe(1);

  // 2. 旧快照无 role：回放时绝不继承当前配置的当前新角色，保持旧无 role prompt
  const decNoRole = {
    id: 'dec_no_role',
    scope,
    contextRevision: 1,
    policyVersion: 'v1',
    action: 'reply' as const,
    reason: '明确叫我',
    evidenceIds: ['obs_trigger'],
    status: 'sent' as const,
    inputSnapshot: {
      ...baseSnapshot,
      decider: {
        kind: 'model',
        trigger: { id: 'obs_trigger', text: '【告警】线上服务异常排查' }
      }
    },
    createdAt: '2026-09-18T10:00:00.000Z'
  };
  await f.repos.collaboration.recordDecision(decNoRole);

  const replayNoRolePromise = f.collaboration.evaluation.replay(scope, { decisionIds: ['dec_no_role'] });
  await eventually(async () => f.calls.length === 2);
  const prompt2 = f.calls[1]!.prompt;
  expect(prompt2).not.toContain('[宿主管理者规则 · 角色定位]');
  expect(prompt2).not.toContain('当前新角色');
  expect(prompt2).not.toContain('当前新负责范围');
  expect(prompt2).toContain('一般的报错和监控消息、建议和推测风险仍 silent');
  f.calls[1]!.finish(JSON.stringify({ action: 'reply', reason: '明确叫我', evidenceIds: ['obs_trigger'] }));
  const res2 = await replayNoRolePromise;
  expect(res2.passed).toBe(1);

  // 3. 规则回放：多 Bot 未指定接话人场景，旧记录无 roleScope 回放命中 no_responder（silent），不调用模型
  const decRuleNoScope = {
    id: 'dec_rule_no_scope',
    scope,
    contextRevision: 1,
    policyVersion: 'v1',
    action: 'silent' as const,
    reason: '规则：本群有多个机器人、还没指定接话人，没 @ 的消息我先不接',
    evidenceIds: ['obs_trigger'],
    status: 'sent' as const,
    inputSnapshot: {
      ...baseSnapshot,
      decider: {
        kind: 'rule',
        rule: 'no_responder',
        trigger: { id: 'obs_trigger' },
        facts: { humans: 3, bots: 2, level: 'selective' }
      }
    },
    createdAt: '2026-09-18T10:00:00.000Z'
  };
  await f.repos.collaboration.recordDecision(decRuleNoScope);
  const resRule = await f.collaboration.evaluation.replay(scope, { decisionIds: ['dec_rule_no_scope'] });
  expect(resRule.passed).toBe(1);
  // 没有触发新的模型调用（依然停在 calls.length === 2）
  expect(f.calls).toHaveLength(2);

  // 4. 记录里本机器人是接话人、没配负责范围：回放按记录的事实带上接话人规则，不读当前的接话人设置（现在是别的机器人）
  await f.repos.collaboration.updateDuty(scope, { expectedRevision: (await f.repos.collaboration.getDuty(scope)).revision,
    responder: { appId: 'cli_other_bot', name: '别的机器人', since: '2026-09-18T11:00:00.000Z' } }, 'owner');
  const decResponder = {
    id: 'dec_responder_self',
    scope,
    contextRevision: 1,
    policyVersion: 'v1',
    action: 'reply' as const,
    reason: '接话人接没有对象的求助',
    evidenceIds: ['obs_trigger'],
    status: 'sent' as const,
    inputSnapshot: {
      ...baseSnapshot,
      decider: {
        kind: 'model',
        trigger: { id: 'obs_trigger', text: '【告警】线上服务异常排查' },
        facts: { humans: 3, bots: 2, level: 'selective', responder: 'self' }
      }
    },
    createdAt: '2026-09-18T10:00:00.000Z'
  };
  await f.repos.collaboration.recordDecision(decResponder);
  const replayResponderPromise = f.collaboration.evaluation.replay(scope, { decisionIds: ['dec_responder_self'] });
  await eventually(async () => f.calls.length === 3);
  const prompt3 = f.calls[2]!.prompt;
  expect(prompt3).toContain('本机器人是本群指定的接话人（facts.responder 为 "self"），本群没 @ 机器人的消息由本机器人接');
  expect(prompt3).toContain('"facts":{"humans":3,"bots":2,"responder":"self"}');
  f.calls[2]!.finish(JSON.stringify({ action: 'reply', reason: '接话人接没有对象的求助', evidenceIds: ['obs_trigger'] }));
  expect((await replayResponderPromise).passed).toBe(1);
});

describe('CollaborationBackground - Bot role in scheduled execution', () => {
  it('injects bot role before preInjectPrompt and group instructions, freezing the prompt across subsequent ticks', async () => {
    const f = await fixture();
    await saveLarkConfig(f.repos.config, f.repos.agents, {
      originalAppId: scope.appId,
      roleTitle: '监控值班助手',
      roleScope: '巡检报警与异常排查',
      preInjectPrompt: '系统置顶：安全操作规程。'
    });
    await f.collaboration.service.updateSettings(scope, installationOwnerTaskActor, {
      expectedRevision: 0,
      instructions: '群内长期指令：精炼回答。'
    });
    await f.create('scheduled-role', '统计服务错误率');
    f.advance();
    await f.collaboration.scheduler.tick();
    await eventually(async () => f.calls.length === 1);

    const prompt = f.calls[0]!.prompt;
    const expectedRole = '[Dutydeck 角色 · 管理者配置]\n你在群里的角色是「监控值班助手」，负责：巡检报警与异常排查';
    expect(prompt).toContain(expectedRole);
    expect(prompt).toContain('系统置顶：安全操作规程。');
    expect(prompt).toContain('群内长期指令：精炼回答。');
    expect(prompt).toContain('统计服务错误率');

    const roleIdx = prompt.indexOf(expectedRole);
    const preInjectIdx = prompt.indexOf('系统置顶：安全操作规程。');
    const instructionsIdx = prompt.indexOf('群内长期指令：精炼回答。');
    const mandateIdx = prompt.indexOf('统计服务错误率');
    expect(roleIdx).toBeLessThan(preInjectIdx);
    expect(preInjectIdx).toBeLessThan(instructionsIdx);
    expect(instructionsIdx).toBeLessThan(mandateIdx);

    // 执行中修改当前 role 配置
    await saveLarkConfig(f.repos.config, f.repos.agents, {
      originalAppId: scope.appId,
      roleTitle: '已修改的角色名',
      roleScope: '已修改的范围'
    });
    f.advance();
    await f.collaboration.scheduler.tick();

    // 只有一次 driver 调用（任务正在执行中，不会重复分发）
    expect(f.calls).toHaveLength(1);
    const action = (await f.repos.collaboration.listActions(scope)).find(a => a.kind === 'agent_execution');
    expect((action?.payload as any)?.request?.prompt).toContain(expectedRole);
    expect((action?.payload as any)?.request?.prompt).not.toContain('已修改的角色名');
  });

  it('keeps legacy prompt ordering and compatibility when bot has no role configured', async () => {
    const f = await fixture();
    await saveLarkConfig(f.repos.config, f.repos.agents, {
      originalAppId: scope.appId,
      preInjectPrompt: '系统置顶：原始预置提示。'
    });
    await f.collaboration.service.updateSettings(scope, installationOwnerTaskActor, {
      expectedRevision: 0,
      instructions: '群长期指令：标准输出。'
    });
    await f.create('scheduled-no-role', '普通周期巡检');
    f.advance();
    await f.collaboration.scheduler.tick();
    await eventually(async () => f.calls.length === 1);

    const prompt = f.calls[0]!.prompt;
    expect(prompt).not.toContain('[Dutydeck 角色 · 管理者配置]');
    const preInjectIdx = prompt.indexOf('系统置顶：原始预置提示。');
    const instructionsIdx = prompt.indexOf('群长期指令：标准输出。');
    const mandateIdx = prompt.indexOf('普通周期巡检');
    expect(preInjectIdx).toBeLessThan(instructionsIdx);
    expect(instructionsIdx).toBeLessThan(mandateIdx);
  });

  it('does not restrict out-of-scope mandates and completes the execution lifecycle normally', async () => {
    const f = await fixture();
    await saveLarkConfig(f.repos.config, f.repos.agents, {
      originalAppId: scope.appId,
      roleTitle: '前端性能专员',
      roleScope: '页面加载速度和首屏渲染'
    });
    await f.create('scheduled-out-of-scope', '后端数据库慢日志统计');
    f.advance();
    await f.collaboration.scheduler.tick();
    await eventually(async () => f.calls.length === 1);

    const call = f.calls[0]!;
    expect(call.prompt).toContain('前端性能专员');
    expect(call.prompt).toContain('后端数据库慢日志统计');

    call.finish('慢日志分析完毕，一切正常。');
    await f.collaboration.scheduler.tick();

    const action = (await f.repos.collaboration.listActions(scope)).find(a => a.kind === 'agent_execution');
    expect(action?.status).toBe('succeeded');
  });
});

it('keeps the delivery intent through real target preparation and shared queue expiry before claiming dispatch', async () => {
  const f = await fixture();
  const { mandate } = await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'queued', goal: 'Notify', mode: 'notify', prompt: 'Frozen notification',
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
  const run = CollaborationDelivery.prototype.run;
  let blocker: Promise<unknown> | undefined;
  const spy = vi.spyOn(CollaborationDelivery.prototype, 'run').mockImplementation(function (target, id, send) {
    if (id.startsWith('collaboration_delivery_') && !blocker) {
      // Both entries use the integration's actual per-chat queue and real quota ledger.
      blocker = run.call(this, target, id, async () => { enter(); await waiting; });
    }
    return run.call(this, target, id, send);
  });
  f.advance(600_000); const tick = f.collaboration.scheduler.tick(); await entered;
  try {
    const action = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_delivery')!;
    expect(action.status).toBe('intent'); expect(f.client.send).not.toHaveBeenCalled();
    f.advance(61_000);
  } finally { release(); await tick; await blocker; spy.mockRestore(); }
  const original = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_delivery')!;
  expect(original.status).toBe('intent'); expect(f.client.send).not.toHaveBeenCalled();
  await f.collaboration.scheduler.tick();
  expect(f.client.send).toHaveBeenCalledOnce();
  expect(await f.repos.collaboration.getAction(scope, original.id)).toMatchObject({ status: 'succeeded', receipt: 'om_result' });
  expect((await f.repos.scheduleOccurrences.listByDefinition(mandate.scheduleDefinitionId))[0]).toMatchObject({ state: 'settled' });
});

it('retries the exact revoked background session after a real driver stop failure without publishing its late result', async () => {
  let stopCalls = 0;
  const f = await fixture({ stopDriver: async () => { if (++stopCalls === 1) throw new Error('driver stop failed'); } });
  const { mandate } = await f.create('stop-retry'); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const call = f.calls[0]!, task = (await f.runtime.getTasks(call.sessionId))[0]!;
  await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: mandate.revision, status: 'paused' });
  await expect(f.collaboration.scheduler.tick()).rejects.toThrow();
  const records = await f.repos.collaboration.listActions(scope);
  expect(records.find(item => item.kind === 'agent_execution')).toMatchObject({ status: 'suppressed' });
  expect(records.find(item => item.kind === 'schedule_agent')?.status).toBe('sending');
  expect((await f.repos.scheduleOccurrences.listUnsettled(mandate.scheduleDefinitionId))).toHaveLength(1);
  // Even after business authorization resumes, this admission's cancellation remains final.
  const paused = (await f.repos.collaboration.getMandate(scope, mandate.id))!;
  await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: paused.revision, status: 'active' });
  call.finish('late output that must not be adopted');
  await f.collaboration.scheduler.tick();
  expect(stopCalls).toBe(2); expect(f.stopped).toContain(call.sessionId);
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')).toMatchObject({ status: 'suppressed' });
  expect(await f.repos.scheduleOccurrences.listUnsettled(mandate.scheduleDefinitionId)).toEqual([]);
  expect(f.calls).toHaveLength(1); expect((await f.runtime.getTasks(call.sessionId))[0]?.id).toBe(task.id);
  expect(f.client.send).not.toHaveBeenCalled();
});

it('persists cancellation before real runtime stop authorization waits across a writer takeover', async () => {
  let enter!: () => void, release!: () => void, waiting = true;
  const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ controlWait: async () => { if (waiting) { waiting = false; enter(); await gate; } } });
  const { mandate } = await f.create('cancel-takeover'); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const sessionId = f.calls[0]!.sessionId, taskId = (await f.runtime.getTasks(sessionId))[0]!.id;
  await f.collaboration.service.updateMandate(scope, 'ou_alice', mandate.id, { expectedRevision: mandate.revision, status: 'paused' });
  const oldTick = f.collaboration.scheduler.tick(); await entered;
  try {
    expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')).toMatchObject({ status: 'suppressed' });
    await expect(f.collaboration.background.authorizeExecution(sessionId, 'ou_alice')).rejects.toMatchObject({ code: 'COLLABORATION_EXECUTION_REVOKED' });
    f.advance(61_000);
    const successor = new ScheduleExecutor({ ...f.collaboration.scheduler.options, holderId: 'successor' });
    await successor.tick(); await successor.close();
    expect(f.calls).toHaveLength(1); expect((await f.runtime.getTasks(sessionId))[0]?.id).toBe(taskId);
  } finally { release(); await oldTick; }
  expect(f.stopped).toContain(sessionId); expect(f.client.send).not.toHaveBeenCalled();
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')).toMatchObject({ status: 'suppressed' });
});

it('rejects a persisted cancellation written during asynchronous execution authorization and drains it while business remains active', async () => {
  const f = await fixture();
  let input!: Parameters<NonNullable<typeof f.collaboration.scheduler.options.executeAgent>>[0];
  const execute = f.collaboration.scheduler.options.executeAgent!;
  f.collaboration.scheduler.options.executeAgent = async value => { input = value; return execute(value); };
  await f.create('authorization-race'); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const sessionId = f.calls[0]!.sessionId;
  const child = (await f.repos.collaboration.getAction(scope, sessionId))!;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const authorize = f.collaboration.background.options.authorize;
  f.collaboration.background.options.authorize = async () => { enter(); await gate; return true; };
  const checking = f.collaboration.background.authorizeExecution(sessionId, 'ou_alice');
  const rejected = expect(checking).rejects.toMatchObject({ code: 'COLLABORATION_EXECUTION_REVOKED' });
  await entered;
  await f.repos.collaboration.updateAction(scope, child.id, { expectedRevision: child.revision, status: 'suppressed' }, input.writerFence());
  release(); await rejected; f.collaboration.background.options.authorize = authorize;
  const session = (await f.runtime.getSession(sessionId))!, task = (await f.runtime.getTasks(sessionId))[0]!;
  await expect(f.collaboration.background.authorizeTask(session, task)).rejects.toMatchObject({ code: 'COLLABORATION_EXECUTION_REVOKED' });
  expect(await f.collaboration.background.authorizeControl(sessionId, { kind: 'channel', id: 'ou_alice', appId: scope.appId })).toBe(true);
  const restored = new CollaborationBackground(f.collaboration.background.options);
  expect(await restored.execute({ ...input, resume: true })).toMatchObject({ status: 'suppressed' });
  await f.collaboration.scheduler.tick();
  expect(f.calls).toHaveLength(1); expect(f.stopped).toContain(sessionId); expect(f.client.send).not.toHaveBeenCalled();
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')).toMatchObject({ status: 'suppressed' });
});

it('does not cancel the real pending admission when the old cancellation reader loses its writer before claiming', async () => {
  const f = await fixture(); const { mandate } = await f.create('cancel-before-claim');
  f.advance(); await f.collaboration.scheduler.tick(); await eventually(async () => f.calls.length === 1);
  const sessionId = f.calls[0]!.sessionId, taskId = (await f.runtime.getTasks(sessionId))[0]!.id;
  const child = (await f.repos.collaboration.getAction(scope, sessionId))!;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const get = f.runtime.getSession.bind(f.runtime);
  const spy = vi.spyOn(f.runtime, 'getSession').mockImplementationOnce(async id => { enter(); await gate; return get(id); });
  f.revoke(); const tick = f.collaboration.scheduler.tick(); await entered;
  try {
    f.allow(); f.advance(61_000);
    const successor = new ScheduleExecutor({ ...f.collaboration.scheduler.options, holderId: 'successor' });
    await successor.tick(); await successor.close();
  } finally { release(); await tick; spy.mockRestore(); }
  expect(f.calls).toHaveLength(1); expect(f.stopped).toEqual([]); expect(f.client.send).not.toHaveBeenCalled();
  expect(await f.repos.collaboration.getAction(scope, child.id)).toEqual(child);
  expect((await f.runtime.getTasks(sessionId))[0]?.id).toBe(taskId);
  expect(await f.repos.collaboration.getMandate(scope, mandate.id)).toMatchObject({ status: 'active' });
});

it('keeps real scheduled work recoverable when the group authorization reader fails', async () => {
  const f = await fixture(); await f.create('authorization-read-error'); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const before = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')!;
  const spy = vi.spyOn(f.groups, 'authorize').mockRejectedValue(new Error('authorization reader unavailable'));
  try { await expect(f.collaboration.scheduler.tick()).rejects.toThrow('authorization reader unavailable'); }
  finally { spy.mockRestore(); }
  expect(await f.repos.collaboration.getAction(scope, before.id)).toEqual(before);
  expect(f.stopped).toEqual([]); expect(f.calls).toHaveLength(1); expect(f.client.send).not.toHaveBeenCalled();
});

it('preserves a healthy admission when refreshing expired group facts fails', async () => {
  const f = await fixture(); await f.create('refresh-error'); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const before = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')!;
  const read = f.repos.remoteChatFacts.getByNaturalKey.bind(f.repos.remoteChatFacts);
  const facts = vi.spyOn(f.repos.remoteChatFacts, 'getByNaturalKey').mockImplementation(async (...args) => {
    const fact = await read(...args); return fact && { ...fact, expiresAt: '1970-01-01T00:00:00.000Z' };
  });
  const refresh = vi.spyOn(f.client, 'checkBotInChat').mockRejectedValue(new Error('group refresh unavailable'));
  try { await expect(f.collaboration.scheduler.tick()).rejects.toThrow('group refresh unavailable'); }
  finally { facts.mockRestore(); refresh.mockRestore(); }
  expect(await f.repos.collaboration.getAction(scope, before.id)).toEqual(before);
  expect(f.stopped).toEqual([]); expect(f.calls).toHaveLength(1); expect(f.client.send).not.toHaveBeenCalled();
});

it('retains an unsent thread delivery intent when its target message reader fails', async () => {
  const f = await fixture();
  await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'target-read-error', goal: 'Notify', mode: 'notify', prompt: 'Frozen notification',
    delivery: { mode: 'thread', chatRef: scope.chatId, rootMessageRef: 'om_root', continuation: 'same_thread' },
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  f.client.getMessage.mockRejectedValueOnce(new Error('target reader unavailable'));
  f.advance(600_000); await f.collaboration.scheduler.tick();
  const action = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_delivery')!;
  expect(action.status).toBe('intent'); expect(f.client.reply).not.toHaveBeenCalled();
  await f.collaboration.scheduler.tick();
  expect(f.client.reply).toHaveBeenCalledOnce();
  expect(await f.repos.collaboration.getAction(scope, action.id)).toMatchObject({ status: 'succeeded', receipt: 'om_card_reply' });
});

it('settles a scheduled thread delivery when the Lark circuit rejects target lookup before dispatch', async () => {
  const f = await fixture();
  await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'open-circuit', goal: 'Notify', mode: 'notify', prompt: 'Frozen notification',
    delivery: { mode: 'thread', chatRef: scope.chatId, rootMessageRef: 'om_root', continuation: 'same_thread' },
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  f.client.getMessage.mockRejectedValueOnce(new LarkServiceError('LARK_CIRCUIT_OPEN', 'Request not sent', 503));
  f.advance(600_000); await f.collaboration.scheduler.tick();
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_delivery'))
    .toMatchObject({ status: 'failed', error: 'Request not sent' });
  expect(f.client.reply).not.toHaveBeenCalled();
});

it('suppresses an unsent thread delivery only after its message is proven to belong to another chat', async () => {
  const f = await fixture();
  await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'foreign-target', goal: 'Notify', mode: 'notify', prompt: 'Frozen notification',
    delivery: { mode: 'thread', chatRef: scope.chatId, rootMessageRef: 'om_root', continuation: 'same_thread' },
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  f.client.getMessage.mockResolvedValueOnce({ chatId: 'oc_other' });
  f.advance(600_000); await f.collaboration.scheduler.tick();
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_delivery')).toMatchObject({ status: 'suppressed' });
  expect(f.client.reply).not.toHaveBeenCalled(); expect(f.client.send).not.toHaveBeenCalled();
});

it('uses the original frozen instructions to revoke and stop the real pending background admission', async () => {
  const f = await fixture(); await f.create('instructions-changed'); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const sessionId = f.calls[0]!.sessionId, settings = await f.repos.collaboration.getSettings(scope);
  await f.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, instructions: 'New execution instructions' }, 'ou_alice');
  await f.collaboration.scheduler.tick();
  expect(f.stopped).toContain(sessionId); expect(f.calls).toHaveLength(1); expect(f.client.send).not.toHaveBeenCalled();
  expect(await f.repos.collaboration.getAction(scope, sessionId)).toMatchObject({ status: 'suppressed' });
});

it('recovers the same occurrence after the writer expires before its background record becomes durable and continues future periods', async () => {
  const f = await fixture(); const { mandate } = await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'pre-admission-expiry', goal: 'Check', mode: 'agent', prompt: 'Frozen preparation', trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  const resolve = f.collaboration.background.options.resolveConfig;
  let delay = true;
  f.collaboration.background.options.resolveConfig = async target => { const config = await resolve(target); if (delay) { delay = false; f.advance(61_000); } return config; };
  f.advance(600_000); await f.collaboration.scheduler.tick();
  expect(f.calls).toHaveLength(0);
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')).toBeUndefined();
  const action = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')!;
  const occurrence = (await f.repos.scheduleOccurrences.listByDefinition(mandate.scheduleDefinitionId))[0]!;
  expect(action.status).toBe('intent');
  const successor = new ScheduleExecutor({ ...f.collaboration.scheduler.options, holderId: 'successor' });
  try {
    await successor.tick(); await eventually(async () => f.calls.length === 1);
    const sessionId = f.calls[0]!.sessionId, task = (await f.runtime.getTasks(sessionId))[0]!;
    f.calls[0]!.finish('Recovered original preparation');
    await eventually(async () => (await f.runtime.getTasks(sessionId))[0]?.status === 'completed');
    await successor.tick(); await successor.tick();
    expect(await f.repos.collaboration.getAction(scope, action.id)).toMatchObject({ status: 'succeeded' });
    expect(await f.repos.scheduleOccurrences.get(occurrence.id)).toMatchObject({ state: 'settled' });
    expect(f.client.send).toHaveBeenCalledOnce();
    expect(f.calls).toHaveLength(1); expect((await f.runtime.getTasks(sessionId)).map(item => item.id)).toEqual([task.id]);
    f.advance(600_000); await successor.tick(); await eventually(async () => f.calls.length === 2);
    f.calls[1]!.finish('Next period');
    await eventually(async () => (await f.runtime.getTasks(f.calls[1]!.sessionId))[0]?.status === 'completed');
    await successor.tick(); expect(f.client.send).toHaveBeenCalledTimes(2);
  } finally { await successor.close(); }
});

it('reuses the frozen durable child when a successor claims execution before the preparing writer returns', async () => {
  const f = await fixture(); await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'prepared-takeover', goal: 'Check', mode: 'agent', prompt: 'Frozen preparation',
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  const config = vi.spyOn(f.collaboration.background.options, 'resolveConfig');
  const repository = f.collaboration.background.options.repositories.collaboration;
  const begin = repository.beginAction.bind(repository);
  let enter!: () => void, release!: () => void, paused = false;
  const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(repository, 'beginAction').mockImplementation(async (...args) => {
    const result = await begin(...args);
    if (args[0].kind === 'agent_execution' && !paused) { paused = true; enter(); await gate; }
    return result;
  });
  f.advance(600_000); const oldTick = f.collaboration.scheduler.tick(); await entered;
  const child = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')!;
  const outer = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')!;
  expect(child.status).toBe('intent'); expect(outer.status).toBe('intent');
  expect(f.calls).toHaveLength(0); expect(await f.runtime.getSession(child.id)).toBeUndefined();
  f.advance(61_000);
  const successor = new ScheduleExecutor({ ...f.collaboration.scheduler.options, holderId: 'successor' });
  try {
    await successor.tick(); await eventually(async () => f.calls.length === 1);
    release(); await oldTick;
    expect(config).toHaveBeenCalledOnce();
    expect((await f.repos.collaboration.getAction(scope, child.id))?.payload).toEqual(child.payload);
    expect(f.calls[0]!.sessionId).toBe(child.id);
    expect((await f.runtime.getTasks(child.id)).map(task => task.id)).toEqual([child.payload.taskId]);
    f.calls[0]!.finish('One frozen admission');
    await eventually(async () => (await f.runtime.getTasks(child.id))[0]?.status === 'completed');
    await successor.tick(); await successor.tick();
    expect(f.calls).toHaveLength(1); expect(f.client.send).toHaveBeenCalledOnce();
    expect(await f.repos.collaboration.getAction(scope, outer.id)).toMatchObject({ status: 'succeeded' });
  } finally { release(); await oldTick; spy.mockRestore(); config.mockRestore(); await successor.close(); }
});

it('keeps an unclaimed Agent intent retryable after a configuration reader throws', async () => {
  const f = await fixture(); await f.create('prepare-read-error');
  const resolve = f.collaboration.background.options.resolveConfig;
  f.collaboration.background.options.resolveConfig = async () => { throw new Error('configuration reader unavailable'); };
  f.advance(); await f.collaboration.scheduler.tick();
  const outer = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')!;
  expect(outer.status).toBe('intent'); expect(f.calls).toHaveLength(0);
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')).toBeUndefined();
  f.collaboration.background.options.resolveConfig = resolve;
  await f.collaboration.scheduler.tick(); await eventually(async () => f.calls.length === 1);
  const sessionId = f.calls[0]!.sessionId;
  f.calls[0]!.finish('Recovered the original preparation');
  await eventually(async () => (await f.runtime.getTasks(sessionId))[0]?.status === 'completed');
  await f.collaboration.scheduler.tick(); await f.collaboration.scheduler.tick();
  expect(f.calls).toHaveLength(1); expect(f.client.send).toHaveBeenCalledOnce();
  expect(await f.repos.collaboration.getAction(scope, outer.id)).toMatchObject({ status: 'succeeded' });
});

it.each(['sending', 'unknown'] as const)('does not rebuild a missing child for a historical %s outer action', async status => {
  const f = await fixture(); await f.create(`historical-missing-${status}`);
  let input!: Parameters<NonNullable<typeof f.collaboration.scheduler.options.executeAgent>>[0];
  const execute = f.collaboration.scheduler.options.executeAgent!;
  f.collaboration.scheduler.options.executeAgent = async value => { input = value; throw new Error('leave preparation unclaimed'); };
  f.advance(); await f.collaboration.scheduler.tick();
  // Fault injection models an older ledger record whose dispatch history is not proven.
  let outer = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')!;
  outer = await f.repos.collaboration.updateAction(scope, outer.id, { expectedRevision: outer.revision, status: 'sending' }, input.writerFence());
  if (status === 'unknown') outer = await f.repos.collaboration.updateAction(scope, outer.id, { expectedRevision: outer.revision, status }, input.writerFence());
  f.collaboration.scheduler.options.executeAgent = execute;
  const config = vi.spyOn(f.collaboration.background.options, 'resolveConfig');
  f.advance(61_000);
  const successor = new ScheduleExecutor({ ...f.collaboration.scheduler.options, holderId: 'successor' });
  try { await successor.tick(); await successor.tick(); } finally { await successor.close(); }
  expect(config).not.toHaveBeenCalled(); config.mockRestore();
  expect(f.calls).toHaveLength(0); expect(f.client.send).not.toHaveBeenCalled();
  expect((await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')).toBeUndefined();
  expect(await f.repos.collaboration.getAction(scope, outer.id)).toMatchObject({ status: 'unknown' });
});

it.each(['sending', 'unknown'] as const)('resumes the exact child intent from a %s outer action before any Runtime session was started', async status => {
  const f = await fixture(); await f.collaboration.service.createMandate(scope, 'ou_alice', { id: `claimed-child-intent-${status}`, goal: 'Check', mode: 'agent', prompt: 'Frozen preparation',
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  const config = vi.spyOn(f.collaboration.background.options, 'resolveConfig');
  const start = vi.spyOn(f.runtime, 'startBackgroundSession').mockRejectedValueOnce(new Error('crash before session creation'));
  const repository = f.collaboration.background.options.repositories.collaboration;
  const update = repository.updateAction.bind(repository);
  const outcome = vi.spyOn(repository, 'updateAction').mockImplementation(async (...args) => {
    if (status === 'sending' && args[1].startsWith('collaboration_agent_') && args[2].status === 'unknown') throw new Error('crash before persisting outer outcome');
    return update(...args);
  });
  f.advance(600_000);
  if (status === 'sending') await expect(f.collaboration.scheduler.tick()).rejects.toThrow('crash before persisting outer outcome');
  else await f.collaboration.scheduler.tick();
  const child = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')!;
  const outer = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_agent')!;
  expect(child.status).toBe('intent'); expect(outer.status).toBe(status);
  expect(f.calls).toHaveLength(0); expect(await f.runtime.getSession(child.id)).toBeUndefined();
  f.advance(61_000);
  const successor = new ScheduleExecutor({ ...f.collaboration.scheduler.options, holderId: 'successor' });
  try {
    await successor.tick(); await eventually(async () => f.calls.length === 1);
    expect(config).toHaveBeenCalledOnce();
    expect((await f.repos.collaboration.getAction(scope, child.id))?.payload).toEqual(child.payload);
    expect((await f.runtime.getTasks(child.id)).map(task => task.id)).toEqual([child.payload.taskId]);
    f.calls[0]!.finish('Recovered known unsubmitted admission');
    await eventually(async () => (await f.runtime.getTasks(child.id))[0]?.status === 'completed');
    await successor.tick(); await successor.tick();
    expect(f.calls).toHaveLength(1); expect(f.client.send).toHaveBeenCalledOnce();
  } finally { start.mockRestore(); config.mockRestore(); outcome.mockRestore(); await successor.close(); }
});

it.each(['sending', 'unknown'] as const)('does not resubmit a %s child without durable Runtime acceptance', async status => {
  const f = await fixture(); await f.create(`uncertain-child-${status}`);
  const repository = f.collaboration.background.options.repositories.collaboration;
  const update = repository.updateAction.bind(repository);
  const outcome = vi.spyOn(repository, 'updateAction').mockImplementation(async (...args) => {
    if (status === 'sending' && args[1].startsWith('ses_collab_') && args[2].status === 'unknown') throw new Error('crash before persisting dispatch outcome');
    return update(...args);
  });
  const dispatch = vi.spyOn(f.runtime, 'dispatchRequest').mockRejectedValue(new Error('dispatch acceptance unknown'));
  f.advance(); await f.collaboration.scheduler.tick();
  const child = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')!;
  expect(child.status).toBe(status);
  expect(f.repos.execution.getAcceptedTask(String(child.payload.taskId))).toBeUndefined();
  f.advance(61_000);
  const successor = new ScheduleExecutor({ ...f.collaboration.scheduler.options, holderId: 'successor' });
  try {
    await successor.tick(); await successor.tick();
    expect(dispatch).toHaveBeenCalledOnce(); expect(f.calls).toHaveLength(0); expect(f.client.send).not.toHaveBeenCalled();
    expect(await f.repos.collaboration.getAction(scope, child.id)).toEqual(child);
  } finally { await successor.close(); dispatch.mockRestore(); outcome.mockRestore(); }
});

async function uncertainScheduleDelivery(options: { responseLost?: boolean; thread?: boolean; sending?: boolean } = {}) {
  const f = await fixture();
  const { mandate } = await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'receipt-recovery', goal: 'Notify', mode: 'notify', prompt: 'Frozen notification',
    ...(options.thread ? { delivery: { mode: 'thread', chatRef: scope.chatId, rootMessageRef: 'om_root', continuation: 'same_thread' } } : {}),
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  const repository = f.collaboration.service.repositories.collaboration, update = repository.updateAction.bind(repository);
  const outcome = vi.spyOn(repository, 'updateAction').mockImplementation(async (...args) => {
    if (args[1].startsWith('collaboration_delivery_') && (args[2].status === 'succeeded' || options.sending && args[2].status === 'unknown')) throw new Error('crash before outer delivery settlement');
    return update(...args);
  });
  if (options.responseLost) f.client.send.mockRejectedValueOnce(new Error('provider response lost'));
  f.advance(600_000);
  try {
    if (options.sending) await expect(f.collaboration.scheduler.tick()).rejects.toThrow('crash before outer delivery settlement');
    else await f.collaboration.scheduler.tick();
  } finally { outcome.mockRestore(); }
  const action = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'schedule_delivery')!;
  expect(action.status).toBe(options.sending ? 'sending' : 'unknown');
  const sent = (options.thread ? f.client.reply : f.client.send).mock.calls[0]![0] as { idempotencyKey: string };
  const key = `lark.delivery.${sent.idempotencyKey}.message`;
  // A new integration constructs the real reconciliation callback after losing its process state.
  await f.collaboration.scheduler.close(); f.advance(61_000);
  const restored = createCollaborationIntegration({ repositories: f.repos, runtime: f.runtime, groups: f.groups, workspaceRoot: '.', client: () => f.client as any });
  restored.scheduler.options.now = f.collaboration.scheduler.options.now;
  restored.service.options.now = f.collaboration.service.options.now;
  cleanups.push(() => restored.close());
  return { ...f, mandate, action, key, restored };
}

it.each([[true, 0], [false, 1]])('群协作委托的产出投到话题：话题静音=%s 时发出 %i 条，这一次都按正常结束记', async (muted, sent) => {
  const f = await fixture();
  if (muted) await setTopicMute(f.repos.config, scope.appId, scope.chatId, ['om_root'], { muted: true, by: 'ou_alice', at: new Date().toISOString() });
  const { mandate } = await f.collaboration.service.createMandate(scope, 'ou_alice', { id: 'muted-topic', goal: 'Notify', mode: 'notify', prompt: 'Frozen notification',
    delivery: { mode: 'thread', chatRef: scope.chatId, rootMessageRef: 'om_root', continuation: 'same_thread' },
    trigger: { kind: 'interval', everySeconds: 600, anchorAt: f.collaboration.scheduler.options.now!().toISOString() }, timezone: 'UTC' });
  f.advance(600_000);
  await f.collaboration.scheduler.tick(); await f.collaboration.scheduler.tick();
  expect(f.client.reply).toHaveBeenCalledTimes(sent);
  expect(f.client.send).not.toHaveBeenCalled();
  expect(await f.repos.scheduleOccurrences.listByDefinition(mandate.scheduleDefinitionId)).toMatchObject([{ state: 'settled' }]);
});

it.each([false, true])('recovers a durable bound result receipt through a fresh integration without sending twice (thread=%s)', async thread => {
  const f = await uncertainScheduleDelivery({ thread, sending: true });
  const saved = JSON.parse((await f.repos.config.get(f.key))!);
  expect(saved).toMatchObject({ messageId: thread ? 'om_card_reply' : 'om_result', chatId: scope.chatId });
  expect(JSON.parse(saved.identity)).toMatchObject({ scope, actionId: f.action.id, inputDigest: f.action.inputDigest, scheduleId: f.mandate.scheduleDefinitionId,
    occurrenceId: (await f.repos.scheduleOccurrences.listByDefinition(f.mandate.scheduleDefinitionId))[0]!.id, delivery: f.action.payload.delivery });
  await f.restored.scheduler.tick(); await f.restored.scheduler.tick();
  expect(await f.repos.collaboration.getAction(scope, f.action.id)).toMatchObject({ status: 'succeeded', receipt: saved.messageId });
  expect((await f.repos.scheduleOccurrences.listByDefinition(f.mandate.scheduleDefinitionId))[0]).toMatchObject({ state: 'settled' });
  expect(f.client.send).toHaveBeenCalledTimes(thread ? 0 : 1); expect(f.client.reply).toHaveBeenCalledTimes(thread ? 1 : 0);
  expect(f.client.listMessages).not.toHaveBeenCalled(); expect(f.client.listChatMessages).not.toHaveBeenCalled();
});

it.each(['missing', 'malformed', 'occurrenceId', 'inputDigest', 'delivery', 'scope', 'actionId', 'scheduleId', 'messageChat'] as const)('keeps a %s delivery receipt unknown without sending again', async mismatch => {
  const f = await uncertainScheduleDelivery();
  const saved = JSON.parse((await f.repos.config.get(f.key))!);
  if (mismatch === 'missing') await f.repos.config.set(f.key, '');
  else if (mismatch === 'malformed') await f.repos.config.set(f.key, '{');
  else {
    const identity = JSON.parse(saved.identity);
    if (mismatch === 'messageChat') saved.chatId = 'oc_other';
    else {
      identity[mismatch] = mismatch === 'delivery' ? { ...identity.delivery, rootMessageRef: 'om_other' }
        : mismatch === 'scope' ? { ...scope, appId: 'cli_other' } : 'wrong_identity';
      saved.identity = canonicalExecutionJson(identity);
    }
    await f.repos.config.set(f.key, JSON.stringify(saved));
  }
  await f.restored.scheduler.tick(); await f.restored.scheduler.tick();
  expect(await f.repos.collaboration.getAction(scope, f.action.id)).toMatchObject({ status: 'unknown' });
  expect((await f.repos.scheduleOccurrences.listByDefinition(f.mandate.scheduleDefinitionId))[0]).toMatchObject({ state: 'unknown' });
  expect(f.client.send).toHaveBeenCalledOnce(); expect(f.client.reply).not.toHaveBeenCalled();
  expect(f.client.listMessages).not.toHaveBeenCalled(); expect(f.client.listChatMessages).not.toHaveBeenCalled();
});

it('keeps a lost provider response unknown through a fresh integration', async () => {
  const f = await uncertainScheduleDelivery({ responseLost: true });
  expect(await f.repos.config.get(f.key)).toBeUndefined();
  await f.restored.scheduler.tick(); await f.restored.scheduler.tick();
  expect(await f.repos.collaboration.getAction(scope, f.action.id)).toMatchObject({ status: 'unknown' });
  expect(f.client.send).toHaveBeenCalledOnce();
});

it('does not use a durable receipt to bypass revoked delivery authorization', async () => {
  const f = await uncertainScheduleDelivery();
  const allowed = vi.spyOn(f.groups, 'authorize').mockResolvedValue(undefined);
  try {
    await f.restored.scheduler.tick(); await f.restored.scheduler.tick();
    expect(await f.repos.collaboration.getAction(scope, f.action.id)).toMatchObject({ status: 'unknown' });
    expect(f.client.send).toHaveBeenCalledOnce();
  } finally { allowed.mockRestore(); }
  await f.restored.scheduler.tick();
  expect(await f.repos.collaboration.getAction(scope, f.action.id)).toMatchObject({ status: 'succeeded' });
  expect(f.client.send).toHaveBeenCalledOnce();
});

it.each([false, true])('observes the settlement sample with historical boundary missing=%s', async historical => {
  const f = await fixture();
  await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  await eventually(async () => f.calls.length === 1);
  const call = f.calls[0]!;
  call.finish(sampleOutput);
  await eventually(async () => (await f.runtime.getTasks(call.sessionId))[0]?.status === 'completed');
  const taskId = (await f.runtime.getTasks(call.sessionId))[0]!.id;
  const expected = settlementSample(f.repos.execution, f.database, taskId, historical);
  const execute = vi.spyOn(f.collaboration.background, 'execute');
  await f.collaboration.scheduler.tick();
  await expect(execute.mock.results[0]!.value).resolves.toEqual(historical
    ? { status: 'unknown', receipt: taskId, error: 'legacy_output_unresolved' }
    : { status: 'completed', receipt: taskId, text: expected.output.text });
  const action = await f.repos.collaboration.getAction(scope, call.sessionId);
  expect(action?.status).toBe(historical ? 'unknown' : 'succeeded');
  expect(action?.receipt).toBe(taskId);
  expect(action?.error).toBe(historical ? 'legacy_output_unresolved' : undefined);
});

it('finishes a running background task with no attempt as unknown', async () => {
  const f = await fixture();
  f.runtime.setQueueHeld(true);
  await f.create(); f.advance(); await f.collaboration.scheduler.tick();
  const action = (await f.repos.collaboration.listActions(scope)).find(item => item.kind === 'agent_execution')!;
  const taskId = String(action.payload.taskId);
  expect(f.repos.execution.getTaskExecutionState(taskId)).toMatchObject({ task: { status: 'queued' }, attempts: [] });
  const db = new Database(f.database);
  try { db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(taskId); }
  finally { db.close(); }
  const execute = vi.spyOn(f.collaboration.background, 'execute');
  await f.collaboration.scheduler.tick();
  const error = '后台任务记录不一致，需要核对。';
  await expect(execute.mock.results[0]!.value).resolves.toEqual({ status: 'unknown', error });
  expect(await f.repos.collaboration.getAction(scope, action.id)).toMatchObject({ status: 'unknown', receipt: taskId, error });
  expect(f.calls).toHaveLength(0);
});
