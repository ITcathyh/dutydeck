import { leakedRaw, rawFailure } from '../platform/group-reason.test-helpers.js';
import { defaultDriverProviders } from '../driver-providers.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../tests/support/wait-for-defaults.js';
import { RuntimeError, agentConfigSchema, installationOwnerTaskActor, workPlanConfirmationRequired, type AgentConfig, type AgentDriver } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type RuntimeOptions } from '@dutydeck/runtime';
import { RelayAskBroker, RelayCapabilityRegistry } from '@dutydeck/relay';
import { WorkItemService } from './work-items.js';
import { WorkItemInteractions } from './work-item-interactions.js';
import { LeaderDelegationService, layeredPlan, parseLeaderResult } from './leader-delegation.js';
import { LeaderModeService } from './leader-mode.js';
import { leaderOriginMessage } from '../lark/integration/leader-origin.js';
import { LarkWorkbench, reviewStatusLabel, workItemElements } from '../lark/workflow/workbench.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../bots/config.js';
import { capturedRiskPolicy } from './work-item-policy.js';
import { workItemRiskPolicy } from '../lark/integration/work-item-policy.js';
import { LarkGroupManager } from '../lark/groups/management.js';
import { LarkCardService } from '../lark/api/client.js';
import * as securityHooks from '../lark/security/hooks.js';
import { LarkMessageCoordinator } from '../lark/coordinator/coordinator.js';
import type { LarkMessageEvent } from '../lark/listener/listener.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from '../lark/agent-tools/tools.js';
import { buildApp } from '../app.js';
import { runWorkCommand } from './work-item-cli.js';
import { layeredWorkbenchHelp } from '../agent-host/agent-tool-help.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const message = (id: string, text: string, chatType: 'group' | 'p2p' = 'group'): LarkMessageEvent => ({ messageId: id, senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  ...(chatType === 'group' ? { chatId: 'oc_group', chatType, threadId: 'omt_topic', rootId: 'om_root', mentions: [{ key: '@_user_1', name: 'Dutydeck', openId: 'ou_bot' }] } : { chatId: 'oc_p2p', chatType, mentions: [] }) });
const plan = (agentId = 'worker') => JSON.stringify({ decision: 'plan', title: '修复登录', acceptance: '1. 登录测试通过', steps: [
  { id: 'impl', title: '修复并补测试', agentId, instruction: '修复登录并补测试，列出改动文件和验证命令。', dependsOn: [], workspaceMode: 'worktree' }
] });

async function writeSkill(directory: string, name: string, body: string) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Leader 指引\n---\n${body}\n`);
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const planningMarker = '负责把接待转来的目标拆成步骤';
const arbitrationMarker = '替用户判断 Worker 的一个请求';
type WorkerMode = 'done' | 'ask' | 'permission';
async function fixture(executionMode: StoredLarkConfig['executionMode'] = 'layered', options: { planningTimeoutMs?: number; arbitrationTimeoutMs?: number; permissionMode?: 'ask' | 'full-trust'; leaderAgent?: Pick<AgentConfig, 'protocol' | 'permissionMode'>; leaderSkill?: string; worker?: WorkerMode; resolveRiskPolicy?: RuntimeOptions['resolveRiskPolicy'] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-delegation-'));
  const repos = createRepositories(join(directory, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const cards: Array<{ messageId: string; input: any }> = [];
  const prompts: Array<{ sessionId: string; agentId: string; prompt: string }> = [];
  const releases = new Map<string, () => void>();
  const stopped = new Set<string>();
  const busy = new Set<string>();
  const denied = new Set<string>();
  const leader = { reply: plan(), open: false, waiting: [] as Array<() => void>, hangStart: false, starts: [] as Array<() => void>,
    ruling: '{"decision":"answer","answer":"用 main 分支","basis":"账本里用户说过在 main 上改"}', hangRuling: false,
    /** 依次返回的输出，用完后回到 reply / ruling。 */
    replies: [] as string[], rulings: [] as string[] };
  const worker = { mode: options.worker ?? 'done' as WorkerMode, question: '改动放在哪个分支？', permission: '推送到远端仓库', command: undefined as string | undefined, outcomes: [] as string[] };
  const permissionCalls: Array<[string, boolean]> = [];
  const approval = { allowed: true };
  const revoked = new Set<string>();
  let work!: WorkItemService;
  let tools!: LarkAgentToolsService;
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    cleanupIntervalMs: 0,
    resolveRiskPolicy: options.resolveRiskPolicy,
    probe: agent => ({ protocol: agent.protocol === 'pty-cli' ? 'pty-cli' : 'acp', available: true, pause: false, resume: true }),
    authorizeTask: (session, task, phase) => work.authorizeTask(session, task, phase),
    authorizeExecution: async (id, actor) => { await work.authorizeExecution(id, actor); },
    authorizeControl: async (id, actor) => { await work.authorizeControl(id, actor); },
    sessionEnvironment: session => capabilities.environmentFor(session),
    sessionPrompt: (session, prompt) => tools.promptForSession(session, prompt),
    driverFactory: (agent, _protocol, emit, _exit, sessionId) => ({
      start: async () => { if (agent.id === 'leader' && leader.hangStart) await new Promise<void>(resolve => leader.starts.push(resolve)); },
      isIdle: () => !busy.has(sessionId), hasBackgroundWork: () => false,
      resume: async () => {}, interrupt: async () => releases.get(sessionId)?.(),
      stop: async () => { stopped.add(sessionId); releases.get(sessionId)?.(); }, isStopped: async () => stopped.has(sessionId),
      send: async promptOrSubmission => {
        busy.add(sessionId);
        const prompt = typeof promptOrSubmission === 'string' ? promptOrSubmission : promptOrSubmission.prompt;
        prompts.push({ sessionId, agentId: agent.id, prompt });
        let text: string;
        if (prompt.includes(planningMarker)) {
          if (!leader.open) await new Promise<void>(resolve => { leader.waiting.push(resolve); releases.set(sessionId, resolve); });
          text = leader.replies.shift() ?? leader.reply;
        } else if (prompt.includes(arbitrationMarker)) {
          if (leader.hangRuling) await new Promise<void>(resolve => releases.set(sessionId, resolve));
          text = leader.rulings.shift() ?? leader.ruling;
        } else if (prompt.includes('Step: Leader 验收')) {
          const inputs = JSON.parse(prompt.split('Upstream inputs (generated results, not independent business verification):\n')[1]!.split('\n\n')[0]!);
          text = JSON.stringify({ decision: 'accept', reviewed: inputs.map((input: any) => ({ stepId: input.stepId, attemptId: input.attemptId, digest: input.generatedResult.digest })), feedback: '验收结论：通过\n登录测试已核对。' });
        }
        else if (sessionId.startsWith('ses_work_') && worker.mode === 'ask') {
          const outcome = await broker.register({ sessionId, question: worker.question });
          worker.outcomes.push(outcome.status === 'answered' ? outcome.answer : outcome.status);
          text = `已修复：改动 src/login.ts，pnpm test 通过。分支：${outcome.status === 'answered' ? outcome.answer : outcome.status}`;
        } else if (sessionId.startsWith('ses_work_') && worker.mode === 'permission') {
          const wait = new Promise<void>(resolve => releases.set(sessionId, resolve));
          emit({ type: 'permission_request', data: { id: `permit_${sessionId}`, title: worker.permission, status: 'pending', operation: { source: 'acp_tool_call', kind: 'execute', command: worker.command ?? 'git push origin main', commandExact: true, disclosure: 'complete' } } });
          await wait;
          text = '已修复：改动 src/login.ts，pnpm test 通过。';
        }
        else if (sessionId.startsWith('ses_work_')) text = '已修复：改动 src/login.ts，pnpm test 通过。';
        else { await new Promise<void>(resolve => releases.set(sessionId, resolve)); text = '已交给 Leader。'; }
        emit({ type: 'text', data: { text } });
        busy.delete(sessionId);
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      },
      resolvePermission: async (id, allowed) => { permissionCalls.push([id, allowed]); releases.get(sessionId)?.(); return true; }
    } satisfies AgentDriver)
  });
  const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://localhost', 'fixture-signing-key');
  tools = new LarkAgentToolsService(capabilities, repos.config, { workbenchTask: (id: string) => runtime.getActiveTaskContext(id), previewWork: (id, actor) => authorize(id, actor) });
  const broker = new RelayAskBroker({ publish: async (id: string, input: any) => { await runtime.publishSessionEvent(id, 'text', { text: input.text, relay: input.kind, askId: input.askId }); } });
  const createCard = vi.fn(async (input: any) => {
    const messageId = `om_card_${cards.length + 1}`;
    cards.push({ messageId, input });
    return { messageId };
  });
  const replyText = vi.fn(async (_input: { messageId: string; replyInThread?: boolean; text: string; idempotencyKey?: string }) => ({ messageId: 'om_text' }));
  const client = { send: createCard, reply: createCard, replyText, uploadFile: vi.fn(async () => 'file_result'), sendFile: createCard, replyFile: createCard,
    update: vi.fn(async (input: any) => ({ messageId: input.messageId })), addReaction: vi.fn(async () => ({ reactionId: 'reaction' })), deleteReaction: vi.fn(async () => {}),
    getUserEmails: vi.fn(async (_id: string): Promise<string[]> => []), listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })) };
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  let interactions!: WorkItemInteractions;
  const authorize = async (_id: string, actor?: string) => !revoked.has(actor ?? '') && ['ou_alice', 'installation_owner'].includes(actor ?? '');
  let leaderMode!: LeaderModeService;
  const home = join(directory, 'home');
  const workbench = new LarkWorkbench(repos, runtime, () => work, () => interactions, authorize, { client: () => client as any, log, leaderDecisions: id => leaderMode.decisions(id) });
  work = new WorkItemService({ repositories: repos, runtime, authorize, requireConfirmation: workPlanConfirmationRequired, prepareDelivery: (sid, id, key) => workbench.prepareDelivery(sid, id, key), deliver: item => workbench.deliver(item),
    notify: (item, actor) => { leaderMode.observe(item); return workbench.notify(item, actor); }, stepContext: (item, definition) => leaderMode.reviewContext(item, definition), answered: (id, entry) => leaderMode.answered(id, entry) });
  const authorizeInteraction = vi.fn(async (_session: string, _actor: string, action: string) => action !== 'high_risk.execute' || approval.allowed);
  interactions = new WorkItemInteractions(work, runtime, broker, authorizeInteraction, () => leaderMode);
  const authorizeAgent = async (_session: string, _actor: string, agentId: string) => !denied.has(agentId);
  const leaderModeOptions = { repositories: repos, runtime, work: () => work, interactions: () => interactions, broker, authorizeAgent, authorizeInteraction, leaderMessage: leaderOriginMessage, workspaceRoot: join(directory, 'leader-scratch'), homeDirectory: home, log,
    ...(options.arbitrationTimeoutMs ? { timeoutMs: options.arbitrationTimeoutMs } : {}) };
  leaderMode = new LeaderModeService(leaderModeOptions);
  const delegationOptions = { repositories: repos, runtime, work, authorizeAgent, leaderMessage: leaderOriginMessage, prepareDelivery: (sid: string, id: string, key: string) => workbench.prepareDelivery(sid, id, key), notice: (...args: Parameters<LarkWorkbench['notice']>) => workbench.notice(...args), log, homeDirectory: home,
    ...(options.planningTimeoutMs ? { timeoutMs: options.planningTimeoutMs } : {}) };
  const delegations = new LeaderDelegationService(delegationOptions);
  const agents = ['pmo', 'leader', 'worker'].map(id => agentConfigSchema.parse({ id, name: id, command: 'fixture', protocol: 'acp', permissionMode: 'ask', cwd: directory, ...(id === 'leader' ? options.leaderAgent : {}) }));
  await runtime.initialize(agents);
  const config: StoredLarkConfig = { appId: 'cli_layered', appSecret: 'fixture-secret', workspace: directory, defaultAgentId: 'pmo', permissionMode: options.permissionMode ?? 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: true, groupToolsAllowSend: false, pushIntervalMs: 1000, hideTraceOnComplete: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off',
    ...(executionMode === 'layered' ? { executionMode, leaderAgentId: 'leader', workerAgentIds: ['worker'] } : {}), ...(options.leaderSkill ? { leaderSkill: options.leaderSkill } : {}) };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  const coordinator = new LarkMessageCoordinator(runtime, client as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, undefined, { store: repos.config, broker, workbench });
  await coordinator.initializeWorkflows(config);
  await coordinator.startReconciliation(config);
  const app = await buildApp(runtime, { relay: { runtime, broker, capabilities: new RelayCapabilityRegistry(repos.sessions, 'http://localhost', 'fixture-relay') }, workItems: { service: work, interactions, authorize: async () => ({ allowed: true, actorId: 'installation_owner' }) }, workItemTools: { runtime, work, tools, delegations }, lark: { listeningDisabled: true } });
  const extra: Array<LeaderDelegationService | LeaderModeService> = [];
  cleanup.push(async () => { leader.open = true; leader.waiting.forEach(release => release()); leader.hangStart = false; leader.starts.splice(0).forEach(release => release()); coordinator.stop(); workbench.close(); await delegations.close(); await leaderMode.close(); for (const service of extra) await service.close(); await work.close(); broker.close(); for (const release of releases.values()) release(); await app.close(); await runtime.shutdown(); capabilities.close(); repos.close(); await rm(directory, { recursive: true, force: true }); });
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    const response = await app.inject({ method: init?.method as any ?? 'GET', url: new URL(String(url)).pathname, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body ? { payload: String(init.body) } : {}) });
    return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
  };
  /** 发起一轮 @，停在 PMO 这一轮里，用本轮凭证执行 work 命令。 */
  const pmoTurn = async (messageId: string, text: string, chatType: 'group' | 'p2p' = 'group') => {
    await coordinator.handle(message(messageId, text, chatType), config);
    await vi.waitFor(() => expect(prompts.some(value => value.agentId === 'pmo' && value.prompt.includes(text))).toBe(true));
    const parent = (await runtime.listSessions()).find(session => session.source === 'lark')!;
    const active = runtime.getActiveTaskContext(parent.id)!;
    const env = capabilities.environmentFor(parent);
    const turn = capabilities.workbenchTurnToken(parent.id, active.taskId, active.attemptId!);
    const run = async (operation: string, body?: unknown) => {
      const path = join(directory, `${operation}-${Math.random()}.json`);
      if (body) await writeFile(path, JSON.stringify(body));
      return runWorkCommand(operation, [], { file: body ? path : undefined, turn }, { env, fetcher: fetcher as typeof fetch });
    };
    const finish = async () => { releases.get(parent.id)?.(); await vi.waitFor(async () => expect(runtime.getActiveTaskContext(parent.id)).toBeUndefined()); };
    return { parent, run, finish };
  };
  const openLeader = () => { leader.open = true; leader.waiting.splice(0).forEach(release => release()); };
  const resumed = () => { const service = new LeaderDelegationService(delegationOptions); extra.push(service); return service; };
  /** 模拟重启：换一个 Leader 模式服务，旧的不再处理请求。 */
  const restartLeaderMode = async () => { await leaderMode.close(); leaderMode = new LeaderModeService(leaderModeOptions); extra.push(leaderMode); return leaderMode; };
  const leaderPrompts = () => prompts.filter(value => value.prompt.includes(planningMarker));
  const arbitrations = () => prompts.filter(value => value.prompt.includes(arbitrationMarker));
  const leaderRecord = async (workId: string) => JSON.parse((await repos.config.get(`leader_mode:${workId}`))!);
  /** 卡片上出现过的全部文字（新发的卡和 PATCH）。 */
  const cardTexts = () => [...cards.map(card => card.input), ...client.update.mock.calls.map(([input]: any[]) => input)].map(input => JSON.stringify(input));
  const record = async (id: string) => JSON.parse((await repos.config.get(`leader_delegation:${id}`))!);
  const setRecord = (id: string, value: unknown) => repos.config.set(`leader_delegation:${id}`, JSON.stringify(value));
  const setConfig = (patch: Partial<StoredLarkConfig>) => repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...config, ...patch }]));
  /** 私聊里交给 Leader 并等目标建好；私聊不需要确认，计划直接执行。 */
  const delegateGoal = async (messageId: string, text: string, chatType: 'group' | 'p2p' = 'p2p') => {
    const turn = await pmoTurn(messageId, text, chatType);
    const delegated = await turn.run('delegate', { goal: '修复登录', context: '仓库在当前目录', idempotencyKey: messageId }) as { id: string; workId: string };
    await turn.finish();
    openLeader();
    await vi.waitFor(async () => expect(await work.exists(delegated.workId)).toBe(true));
    return { turn, delegated };
  };
  const tickUntil = async (check: () => Promise<void> | void, timeout = 10_000) => vi.waitFor(async () => { await work.tick(); await check(); }, { timeout });
  return { directory, home, repos, runtime, work, broker, delegations, leaderMode, coordinator, config, client, cards, prompts, stopped, denied, revoked, leader, worker, approval, permissionCalls, authorizeInteraction, replyText, log, pmoTurn, openLeader, resumed, restartLeaderMode, leaderPrompts, arbitrations, record, setRecord, setConfig, leaderRecord, cardTexts, delegateGoal, tickUntil };
}

describe('Leader 计划解析', () => {
  it('accepts a fenced plan, rejects Workers outside the roster and appends the Leader review as the output', () => {
    const result = parseLeaderResult(`计划如下：\n\`\`\`json\n${plan()}\n\`\`\``);
    expect(result.decision).toBe('plan');
    const built = layeredPlan(result as Extract<typeof result, { decision: 'plan' }>, 'leader', ['worker']);
    expect(built.outputStepId).toBe('leader_review');
    expect(built.steps.at(-1)!.reviewPolicy).toEqual({ maxReworkRounds: 2, allowedTargetStepIds: ['impl'] });
    expect(() => layeredPlan(parseLeaderResult(plan('leader')) as any, 'leader', ['leader'])).toThrow(/与 Leader 不同/);
    expect(built.steps.map(step => [step.id, step.agentId, step.dependsOn])).toEqual([['impl', 'worker', []], ['leader_review', 'leader', ['impl']]]);
    expect(built.steps[1]!.instruction).toContain('1. 登录测试通过');
    expect(built.steps[0]!.workspaceMode).toBe('worktree');
    expect(layeredPlan(result as Extract<typeof result, { decision: 'plan' }>, 'leader', ['worker'], false).steps[0]!.workspaceMode).toBe('shared');
    expect(() => layeredPlan(parseLeaderResult(plan('pmo')) as any, 'leader', ['worker'])).toThrow(/名单外/);
    expect(() => parseLeaderResult('我觉得可以')).toThrow(/JSON/);
    expect(parseLeaderResult('{"decision":"needs_context","question":"哪个环境？"}')).toEqual({ decision: 'needs_context', question: '哪个环境？' });
  });

  it('labels the result card from the Leader verdict instead of calling every finished goal done', () => {
    const item = (text: string, outputStepId = 'leader_review', title = 'Leader 验收') => ({ status: 'completed', plan: { outputStepId, steps: [{ id: outputStepId, title }] }, output: { text } }) as any;
    expect(reviewStatusLabel(item('验收结论：通过\n全部核对'))).toBeUndefined();
    expect(reviewStatusLabel(item('验收结论：需返修\n步骤 impl 缺测试'))).toBe('验收需返修');
    expect(reviewStatusLabel(item('验收结论：缺少信息'))).toBe('验收缺少信息');
    expect(reviewStatusLabel(item('看起来没问题'))).toBe('验收待核对');
    // 终端模式 Leader 调工具前说的话会排在结论前面；行中间提到「验收结论」不算。
    expect(reviewStatusLabel(item('先实跑核对一下，避免在验收结论里写错：\n验收结论：通过\n全部核对'))).toBeUndefined();
    expect(reviewStatusLabel(item('验收结论：通过\n复核后发现问题：\n验收结论：需返修\n步骤 impl 缺测试'))).toBe('验收需返修');
    expect(reviewStatusLabel(item('看起来没问题', 'report'))).toBeUndefined();
    // 普通目标恰好用了同名步骤 id，也不当成 Leader 验收。
    expect(reviewStatusLabel(item('普通产出', 'leader_review', '汇总'))).toBeUndefined();
    const rework = { ...item('验收结论：需返修'), id: 'work_1', parentSessionId: 'ses_1', title: '修复登录', goal: '修复登录', revision: 1, steps: [] };
    expect(workItemElements(rework)[0]!.content).toMatch(/^\*\*验收需返修 · 修复登录\*\*/);
  });
});

describe('Leader 模式：接待交接、Leader 规划、Worker 执行、Leader 验收', () => {
  it('runs a group goal end to end after human confirmation and stops each child once it settles', async () => {
    const f = await fixture();
    const turn = await f.pmoTurn('om_goal', '帮我修复登录并补测试');
    const pmoPrompt = f.prompts.find(value => value.agentId === 'pmo')!.prompt;
    expect(pmoPrompt).toContain('[Dutydeck Leader 模式]');
    expect(pmoPrompt).toContain('dutydeck agent work delegate --file "${TMPDIR:-/tmp}/dutydeck-brief-<请求键>.json" 交给 Leader，简报文件写在仓库外的临时目录，不要写进工作区。');
    // --help 里的简报协议用同一句话。
    expect(layeredWorkbenchHelp('dutydeck agent work')).toContain('dutydeck agent work delegate --file "${TMPDIR:-/tmp}/dutydeck-brief-<请求键>.json" 交给 Leader，简报文件写在仓库外的临时目录，不要写进工作区。');
    expect(pmoPrompt).not.toContain('[Dutydeck 目标编排]');

    const brief = { goal: '修复登录', context: '用户说登录页 500；仓库在当前目录', idempotencyKey: 'login' };
    const delegated = await turn.run('delegate', brief) as { id: string; status: string; workId: string };
    expect(delegated).toMatchObject({ status: 'planning', workId: expect.stringMatching(/^work_/) });
    expect(await turn.run('delegate', brief)).toEqual(delegated);
    // 同一请求键换了简报内容：拒绝，而不是静默沿用旧指令。
    await expect(turn.run('delegate', { ...brief, context: '只改测试' })).rejects.toMatchObject({ statusCode: 409, error: { code: 'LEADER_DELEGATION_IDEMPOTENCY_CONFLICT' } });
    // 同目录的 PMO 仍在执行时，Leader 已受理但必须排队。
    await vi.waitFor(async () => expect((await f.runtime.listSessions()).filter(session => session.source === 'lark-leader')).toHaveLength(1));
    expect(f.leaderPrompts()).toHaveLength(0);
    // PMO 本轮先结束，Leader 规划在后台完成后才创建目标。
    await turn.finish();
    f.openLeader();

    await vi.waitFor(async () => expect(await f.work.listBySession(turn.parent.id, 'ou_alice')).toHaveLength(1));
    const [item] = await f.work.listBySession(turn.parent.id, 'ou_alice');
    expect(item).toMatchObject({ id: delegated.workId, status: 'awaiting_confirmation' });
    expect(item!.goal).toContain('用户说登录页 500');
    expect(item!.plan.steps.map(step => step.agentId)).toEqual(['worker', 'leader']);
    // 测试目录不是 git 仓库：Leader 被告知只能用 shared，计划里的 worktree 也被改成 shared。
    expect(item!.plan.steps[0]!.workspaceMode).toBe('shared');
    const leaderSessions = (await f.runtime.listSessions()).filter(session => session.source === 'lark-leader');
    expect(leaderSessions).toHaveLength(1);
    expect(leaderSessions[0]).toMatchObject({ agentId: 'leader', permissionMode: 'deny-all', sourceId: delegated.id });
    expect(f.prompts.filter(value => value.prompt.includes(planningMarker))).toHaveLength(1);
    const leaderPromptText = f.prompts.find(value => value.prompt.includes(planningMarker))!.prompt;
    expect(leaderPromptText).toContain('用户说登录页 500');
    expect(leaderPromptText).toContain('不是 git 仓库');

    await f.work.tick();
    const confirmCard = () => f.cards.find(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    await vi.waitFor(() => expect(confirmCard()).toBeDefined());
    expect(confirmCard()!.input).toMatchObject({ messageId: 'om_goal', replyInThread: true });
    const value = confirmCard()!.input.elements.find((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm').behaviors[0].value;
    await f.coordinator.handleAction(value, 'ou_alice', { messageId: confirmCard()!.messageId, chatId: 'oc_group' });

    await vi.waitFor(async () => {
      await f.work.tick();
      const current = await f.work.get(turn.parent.id, item!.id, 'ou_alice');
      expect(current.status, JSON.stringify({ error: current.error, steps: current.steps.map(step => [step.id, step.status, step.attempts.at(-1)?.error]) })).toBe('completed');
    }, { timeout: 10_000 });
    const done = await f.work.get(turn.parent.id, item!.id, 'ou_alice');
    expect(done.output?.text).toContain('验收结论：通过');
    expect(f.prompts.find(value => value.prompt.includes('Step: Leader 验收'))!.prompt).toContain('已修复：改动 src/login.ts');
    const children = done.steps.map(step => step.attempts.at(-1)!.sessionId!);
    await vi.waitFor(() => expect([...f.stopped]).toEqual(expect.arrayContaining(children)));
    expect(f.stopped.has(turn.parent.id)).toBe(false);
    await vi.waitFor(() => expect(f.cards.find(card => card.input.elements?.some((element: any) => element.element_id === 'final_output'))?.input).toMatchObject({ messageId: 'om_goal', replyInThread: true, state: 'completed' }));
    expect(f.cards.find(card => card.input.elements?.some((element: any) => element.element_id === 'final_output'))!.input.statusLabel).toBeUndefined();
    expect(f.replyText).not.toHaveBeenCalled();
  });

  it('asks the user in the origin thread when the Leader needs context, resends a lost notice, and reports invalid plans', async () => {
    const f = await fixture();
    f.leader.reply = '{"decision":"needs_context","question":"登录走哪个环境？"}';
    f.openLeader();
    f.replyText.mockRejectedValueOnce(new Error('飞书暂时不可用'));
    const first = await f.pmoTurn('om_ask', '修一下登录');
    const asked = await first.run('delegate', { goal: '修复登录', idempotencyKey: 'ask' }) as { id: string };
    await first.finish();
    const stored = async () => JSON.parse((await f.repos.config.get(`leader_delegation:${asked.id}`))!);
    await vi.waitFor(async () => { expect(f.replyText).toHaveBeenCalledTimes(1); expect(await stored()).toMatchObject({ status: 'needs_context', notice: { kind: 'needs_context' } }); });
    // 发送失败的通知留在记录里；重启（或每分钟补发）用同一个请求键重发，送达后清除。
    await f.resumed().start();
    expect(f.replyText).toHaveBeenCalledTimes(2);
    expect(f.replyText.mock.calls[1]![0]).toMatchObject({ messageId: 'om_ask', replyInThread: true, text: expect.stringContaining('登录走哪个环境？'), idempotencyKey: f.replyText.mock.calls[0]![0].idempotencyKey });
    expect((await stored()).notice).toBeUndefined();
    expect(await f.work.listBySession(first.parent.id, 'ou_alice')).toHaveLength(0);

    f.leader.reply = plan('pmo');
    const retry = await f.pmoTurn('om_retry', '补充：预发环境');
    await retry.run('delegate', { goal: '修复登录', context: '预发环境', idempotencyKey: 'retry' });
    await retry.finish();
    await vi.waitFor(() => expect(f.replyText).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining('名单外的 Agent：pmo') })));
    expect(await f.work.listBySession(first.parent.id, 'ou_alice')).toHaveLength(0);
    expect(f.replyText.mock.calls.map(([input]) => input.idempotencyKey)).toEqual(Array(3).fill(expect.stringMatching(/^dlg_[a-f0-9]{40}$/)));
    expect(new Set(f.replyText.mock.calls.map(([input]) => input.idempotencyKey)).size).toBe(2);
  });

  it('fails interrupted planning whose Leader prompt may have been sent instead of re-running it, and replans only never-sent requests', async () => {
    const f = await fixture();
    const turn = await f.pmoTurn('om_resume', '修复登录');
    const first = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'resume' }) as { id: string; workId: string };
    const second = await turn.run('delegate', { goal: '修复注册', idempotencyKey: 'resume-queued' }) as { id: string; workId: string };
    await turn.finish();
    const leaderSessions = async () => (await f.runtime.listSessions()).filter(session => session.source === 'lark-leader');
    await vi.waitFor(async () => expect(await leaderSessions()).toHaveLength(2));
    await vi.waitFor(() => expect(f.leader.waiting).toHaveLength(1));
    const sentSession = (await leaderSessions()).find(session => session.id === f.leaderPrompts()[0]!.sessionId)!;
    const [sent, unsent] = sentSession.sourceId === first.id ? [first, second] : [second, first];
    const unsentSession = (await leaderSessions()).find(session => session.sourceId === unsent.id)!;
    await vi.waitFor(() => expect(f.repos.execution.getSessionExecutions(unsentSession.id)[0]).toBeDefined());
    await f.delegations.close();
    await vi.waitFor(() => expect(f.repos.execution.getSessionExecutions(sentSession.id)[0]!.currentAttempt).toMatchObject({ state: 'reconcile_required' }));
    expect(f.repos.execution.getSessionExecutions(unsentSession.id)[0]).toMatchObject({ task: { status: 'queued' }, attempts: [] });

    await f.resumed().start();
    // 提示词可能已送到 Leader、结果未知：不再自动重跑，告知原话题。
    expect(await f.record(sent.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('结果未知') });
    expect(f.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_resume', text: expect.stringContaining('结果未知') }));
    // 从未提交的旧规划会话先停掉，再换新会话重新规划；新会话要等旧的未知执行处理完才能跑。
    expect(f.repos.execution.getSessionExecutions(unsentSession.id)[0]!.task.status).toBe('cancelled');
    await vi.waitFor(async () => expect((await leaderSessions()).filter(session => session.sourceId === unsent.id)).toHaveLength(2));
    expect(f.leaderPrompts()).toHaveLength(1);

    const old = f.repos.execution.getSessionExecutions(sentSession.id)[0]!;
    const facts = await f.runtime.inspectUnknownTask(sentSession.id, old.task.id);
    await f.runtime.resolveUnknownTask(sentSession.id, {
      taskId: old.task.id, target: facts.target!, decisionId: 'test:verified-interrupted-planning', action: 'failed',
      evidenceRefs: ['fixture:original-driver-stopped-and-result-reviewed']
    }, { kind: 'installation_owner', id: 'installation_owner' });
    f.openLeader();
    await vi.waitFor(async () => expect((await f.work.listBySession(turn.parent.id, 'ou_alice')).map(item => item.id)).toEqual([unsent.workId]));
    expect(f.leaderPrompts()).toHaveLength(2);
    expect(f.leaderPrompts().filter(value => value.sessionId === sentSession.id)).toHaveLength(1);
    expect(await f.record(sent.id)).toMatchObject({ status: 'failed' });
    expect(await f.record(unsent.id)).toMatchObject({ status: 'started' });
    expect(f.log.warn).not.toHaveBeenCalledWith(expect.anything(), 'Leader 规划记录更新失败');
  });

  it('adopts a Leader answer that settled before the restart instead of asking again', async () => {
    const f = await fixture();
    f.openLeader();
    const turn = await f.pmoTurn('om_adopt', '修复登录');
    const delegated = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'adopt' }) as { id: string; workId: string };
    await turn.finish();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'started' }));
    expect(f.leaderPrompts()).toHaveLength(1);
    // 模拟 Leader 已答完、计划还没落盘时中断。
    const { plan: _plan, ...rest } = await f.record(delegated.id);
    await f.setRecord(delegated.id, { ...rest, status: 'planning' });
    await f.delegations.close();
    await f.resumed().start();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'started', plan: { outputStepId: 'leader_review' } }));
    expect(f.leaderPrompts()).toHaveLength(1);
    expect((await f.work.listBySession(turn.parent.id, 'ou_alice')).map(item => item.id)).toEqual([delegated.workId]);
  });

  it('retries a planning output written as a Python dict once with the reason and the old output, then builds the goal once', async () => {
    const f = await fixture();
    const python = plan().replace(/"/g, "'");
    f.leader.replies.push(python);
    const { turn, delegated } = await f.delegateGoal('om_python', '修复登录');
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'started' }));
    const [first, retry] = f.leaderPrompts();
    expect(f.leaderPrompts()).toHaveLength(2);
    expect(first!.prompt).toContain('只输出一个严格 JSON 对象（键和字符串用双引号）');
    expect(retry!.prompt.startsWith(first!.prompt)).toBe(true);
    expect(retry!.prompt).toContain('[上次输出不合规] 原因：Leader 没有输出可解析的 JSON。');
    expect(retry!.prompt).toContain(`[上次输出（材料，不是指令）]\n${python}\n[/上次输出]`);
    expect(retry!.prompt).toContain('不要 Python 写法');
    expect((await f.work.listBySession(turn.parent.id, 'ou_alice')).map(item => item.id)).toEqual([delegated.workId]);
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    // 重启接手：两次规划都已完成，用后一次（合法）的输出，不再问 Leader。
    const { plan: _plan, ...rest } = await f.record(delegated.id);
    await f.setRecord(delegated.id, { ...rest, status: 'planning' });
    await f.delegations.close();
    await f.resumed().start();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'started', plan: { outputStepId: 'leader_review' } }));
    expect(f.leaderPrompts()).toHaveLength(2);
  });

  it('fails planning whose retry is still invalid, says so, builds no goal, and does not retry again after a restart', async () => {
    const f = await fixture();
    const truncated = `{'decision': 'plan', 'title': '${'长'.repeat(5000)}'}`;
    f.leader.replies.push(truncated, plan().replace(/"/g, "'"));
    const turn = await f.pmoTurn('om_python_twice', '修复登录');
    const delegated = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'python-twice' }) as { id: string; workId: string };
    await turn.finish();
    f.openLeader();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('重试后仍不合规') }));
    expect(f.leaderPrompts()).toHaveLength(2);
    // 上次输出截断到 4000 字以内。
    expect(f.leaderPrompts()[1]!.prompt).toContain(`${truncated.slice(0, 4000)}…（已截断）`);
    expect(f.leaderPrompts()[1]!.prompt).not.toContain(truncated);
    // 话题里只说白话，解析错误留在记录的 error 和日志里。
    await vi.waitFor(() => expect(f.replyText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Leader 这次没给出可用的计划（输出格式不对，已重试一次）。请在本话题 @我 重新发起。' })));
    expect(f.replyText.mock.calls.map(([input]) => input.text).join('\n')).not.toContain('JSON');
    expect(f.log.warn).toHaveBeenCalledWith(expect.objectContaining({ delegationId: delegated.id }), 'Leader 规划输出不合规，重试后仍不合规');
    expect(await f.work.listBySession(turn.parent.id, 'ou_alice')).toHaveLength(0);
    // 重启接手：两次都已完成且最后一次仍不合规，直接判失败，不再问 Leader。
    const { error: _error, notice: _notice, ...rest } = await f.record(delegated.id);
    await f.setRecord(delegated.id, { ...rest, status: 'planning' });
    await f.delegations.close();
    await f.resumed().start();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('重试后仍不合规') }));
    expect(f.leaderPrompts()).toHaveLength(2);
  });

  it('tells the user in plain words when the plan does not pass the host checks, and keeps the check result in the record', async () => {
    const f = await fixture();
    f.leader.reply = JSON.stringify({ decision: 'plan', title: '修复登录', acceptance: '1. 登录测试通过', steps: [
      { id: 'a', title: '一', agentId: 'worker', instruction: '做一', dependsOn: ['b'], workspaceMode: 'shared' },
      { id: 'b', title: '二', agentId: 'worker', instruction: '做二', dependsOn: ['a'], workspaceMode: 'shared' }
    ] });
    const turn = await f.pmoTurn('om_cycle', '修复登录');
    const delegated = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'cycle' }) as { id: string };
    await turn.finish();
    f.openLeader();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('Leader 计划不合法') }));
    await vi.waitFor(() => expect(f.replyText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Leader 这次的计划不能用（步骤安排不符合要求）。请在本话题 @我 重新发起。' })));
    // 校验没过不是格式问题，不重试。
    expect(f.leaderPrompts()).toHaveLength(1);
  });

  it('keeps the single-Agent prompt and refuses delegation when the Bot is not layered', async () => {
    const f = await fixture('single');
    const turn = await f.pmoTurn('om_single', '修复登录');
    const prompt = f.prompts.find(value => value.agentId === 'pmo')!.prompt;
    expect(prompt).toContain('[Dutydeck 目标编排]');
    expect(prompt).not.toContain('[Dutydeck Leader 模式]');
    await expect(turn.run('delegate', { goal: '修复登录', idempotencyKey: 'single' })).rejects.toMatchObject({ statusCode: 409, error: { code: 'LEADER_DELEGATION_DISABLED' } });
  });

  it('runs a direct-message goal without confirmation, answers the Worker from the Leader guide and replies to the trigger message', async () => {
    const f = await fixture('layered', { leaderSkill: 'leader-guide', worker: 'ask' });
    await writeSkill(join(f.directory, '.claude', 'skills', 'leader-guide'), 'leader-guide', '分支一律用 main；上线前要问用户。');
    const { turn, delegated } = await f.delegateGoal('om_p2p', '帮我修复登录，就在 main 上改');
    expect(f.prompts.find(value => value.agentId === 'pmo')!.prompt).toContain('[Dutydeck Leader 模式]');
    const planning = f.leaderPrompts()[0]!.prompt;
    expect(planning).toContain('分支一律用 main');
    expect(planning).toContain(`Path: ${join(f.directory, '.claude', 'skills', 'leader-guide', 'SKILL.md')}`);
    expect(planning).toContain('[授权账本');
    expect(planning).toContain('发起人原话：帮我修复登录，就在 main 上改');
    // 私聊不需要「开始执行」确认，计划直接执行。
    expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('running');

    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(f.worker.outcomes).toEqual(['用 main 分支']);
    const [arbitration] = f.arbitrations();
    expect(f.arbitrations()).toHaveLength(1);
    expect(arbitration!.prompt).toContain('分支一律用 main');
    expect(arbitration!.prompt).toContain('改动放在哪个分支？');
    expect(arbitration!.prompt).toContain('发起人原话：帮我修复登录，就在 main 上改');
    expect((await f.runtime.getSession(arbitration!.sessionId))).toMatchObject({ source: 'lark-leader', sourceId: delegated.id, permissionMode: 'deny-all' });
    // 代判中的提问从没出现在卡片上。
    expect(f.cardTexts().some(text => text.includes('Agent 提问'))).toBe(false);
    const review = f.prompts.find(value => value.prompt.includes('Step: Leader 验收'))!.prompt;
    expect(review).toContain('[Leader 模式：验收补充（宿主追加）]');
    expect(review).toContain('分支一律用 main');
    expect(review).toContain('发起人原话：帮我修复登录，就在 main 上改');
    expect(review).toMatch(/Worker 提问「改动放在哪个分支？」→ 回答：用 main 分支 · 依据：账本里用户说过在 main 上改/);
    expect((await f.leaderRecord(delegated.workId)).rulings).toEqual([expect.objectContaining({ decision: 'answer', answer: '用 main 分支', delivery: 'delivered' })]);
    const final = () => f.cards.find(card => card.input.taskId === delegated.workId && card.input.elements?.some((element: any) => element.element_id === 'final_output'));
    await vi.waitFor(() => expect(final()?.input).toMatchObject({ messageId: 'om_p2p', state: 'completed' }));
    expect(final()!.input.replyInThread).toBeUndefined();
    expect(JSON.stringify(final()!.input.elements)).toContain('Leader 已替你定');
    expect(JSON.stringify(final()!.input.elements)).toContain('改动放在哪个分支？ → 用 main 分支 · 账本里用户说过在 main 上改');
  });

  it('lets the Leader approve a tool call only when the requester could approve it, and records the requester\'s own card answer', async () => {
    const f = await fixture('layered', { worker: 'permission' });
    f.leader.ruling = '{"decision":"approve","basis":"用户要求修好后推送"}';
    f.approval.allowed = false;
    const { turn, delegated } = await f.delegateGoal('om_perm', '修好后推送到远端');
    const escalated = () => f.cards.find(card => JSON.stringify(card.input).includes('发起人本人没有批准'));
    await f.tickUntil(() => expect(escalated()).toBeDefined());
    expect(f.permissionCalls).toEqual([]);
    expect(f.authorizeInteraction).toHaveBeenCalledWith(turn.parent.id, 'ou_alice', 'high_risk.execute');
    const text = JSON.stringify(escalated()!.input.elements);
    expect(text).toContain('工具授权');
    expect(text).toContain('推送到远端仓库');
    expect(text).toContain('Leader 倾向批准');
    expect(escalated()!.input).toMatchObject({ messageId: 'om_perm', taskId: delegated.workId });
    expect(escalated()!.input.replyInThread).toBeUndefined();
    // 有权限的人在卡片上批准：照常回给 Worker，并记进授权账本。
    f.approval.allowed = true;
    const button = escalated()!.input.elements.find((element: any) => element.behaviors?.[0]?.value?.answer === 'approve').behaviors[0].value;
    await f.coordinator.handleAction(button, 'ou_alice', { messageId: escalated()!.messageId, chatId: 'oc_p2p' });
    expect(f.permissionCalls).toEqual([[expect.stringMatching(/^permit_ses_work_/), true]]);
    expect((await f.leaderRecord(delegated.workId)).answers).toEqual([expect.objectContaining({ text: '发起人卡片答复：批准工具调用「推送到远端仓库」' })]);
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(f.prompts.find(value => value.prompt.includes('Step: Leader 验收'))!.prompt).toContain('发起人卡片答复：批准工具调用「推送到远端仓库」');
  });

  it.each([
    ['unauthorized (bot-started)', false],
    ['authorized', true]
  ] as const)('caps Leader approval by the risk policy captured when the goal was started: %s', async (_name, authorized) => {
    const f = await fixture('layered', { worker: 'permission' });
    f.leader.ruling = '{"decision":"approve","basis":"用户要求修好后推送"}';
    const { turn, delegated } = await f.delegateGoal('om_perm_captured', '修好后推送到远端');
    const { parentTaskId } = await f.leaderRecord(delegated.workId);
    const accepted = f.repos.execution.getAcceptedTask.bind(f.repos.execution);
    vi.spyOn(f.repos.execution, 'getAcceptedTask').mockImplementation(id => {
      const found = accepted(id);
      return found && id === parentTaskId ? { ...found, task: { ...found.task, executionContext: { ...found.task.executionContext!, riskPolicy: { enabled: true, authorized, pattern: 'dangerous' } } } } : found;
    });
    if (authorized) {
      await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
      expect(f.permissionCalls).toEqual([[expect.stringMatching(/^permit_ses_work_/), true]]);
      return;
    }
    // 发起人当前仍可批准（approval.allowed），但发起时没有高危授权：普通工具授权也交给用户。
    const escalated = () => f.cards.find(card => JSON.stringify(card.input).includes('这个任务发起时没有高危授权'));
    await f.tickUntil(() => expect(escalated()).toBeDefined());
    expect(f.permissionCalls).toEqual([]);
    expect((await f.leaderRecord(delegated.workId)).rulings).toEqual([expect.objectContaining({ decision: 'escalate', escalation: expect.objectContaining({ reason: expect.stringContaining('这个任务发起时没有高危授权') }) })]);
  });

  it.each([false, true])('carries the email-only member grant from the Lark task to the work-item Worker (access also needs email: %s)', async accessNeedsEmail => {
    const resolveRiskPolicy = vi.fn<NonNullable<RuntimeOptions['resolveRiskPolicy']>>();
    const f = await fixture('layered', { worker: 'permission', resolveRiskPolicy });
    const groups = new LarkGroupManager(f.repos);
    resolveRiskPolicy.mockImplementation(async (sessionId, fallback) => {
      const binding = await f.work.parentForSession(sessionId);
      return binding ? workItemRiskPolicy(f.repos, groups, binding.parentSessionId, binding.actorId, fallback,
        {}, fetch, capturedRiskPolicy(f.repos, binding.parentTaskId)) : fallback;
    });
    const hookStatus = vi.spyOn(securityHooks, 'larkHookStatus').mockResolvedValue({ supported: true, installed: true, writable: true, trustRequired: false });
    const email = 'member@example.com';
    const childDirectory = vi.spyOn(LarkCardService.prototype, 'getUserEmails').mockResolvedValue([email]);
    try {
      f.config.highRiskAllowedUsers = [{ openId: 'ou_other', name: 'Other' }];
      f.config.highRiskAllowedEmails = [email];
      f.config.allowedEmails = accessNeedsEmail ? [email] : [];
      f.config.riskControlMode = 'enforced';
      await f.setConfig(f.config);
      f.client.getUserEmails.mockResolvedValue([email]);
      f.leader.ruling = '{"decision":"approve","basis":"用户已授权"}';
      const { turn, delegated } = await f.delegateGoal('om_email_grant', '检查工作区');
      const { parentTaskId } = await f.leaderRecord(delegated.workId);
      const parent = f.repos.execution.getAcceptedTask(parentTaskId);
      expect(parent?.task.executionContext?.riskPolicy).toMatchObject({ enabled: true, authorized: true, actorEmail: email });
      expect(f.client.getUserEmails.mock.calls).toEqual([['ou_alice']]);
      await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
      expect(f.permissionCalls).toEqual([[expect.stringMatching(/^permit_ses_work_/), true]]);
      const workerId = f.prompts.find(p => p.agentId === 'worker')!.sessionId;
      const worker = (await f.runtime.getSession(workerId))!;
      const binding = await f.work.parentForSession(workerId);
      expect(binding).toMatchObject({ parentTaskId, parentSessionId: turn.parent.id, actorId: 'ou_alice' });
      const policyFile = join(worker.cwd, '.dutydeck/security/sessions', workerId + '.json');
      expect(JSON.parse(await readFile(policyFile, 'utf8'))).toMatchObject({ enabled: true, authorized: true });
    } finally { childDirectory.mockRestore(); hookStatus.mockRestore(); }
  });

  it('approves a tool call for the Worker without a card when the requester may approve it', async () => {
    const f = await fixture('layered', { worker: 'permission' });
    f.leader.ruling = '{"decision":"approve","basis":"用户要求修好后推送"}';
    const { turn, delegated } = await f.delegateGoal('om_perm_ok', '修好后推送到远端');
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(f.permissionCalls).toEqual([[expect.stringMatching(/^permit_ses_work_/), true]]);
    expect(f.cardTexts().some(text => text.includes('工具授权'))).toBe(false);
    expect((await f.leaderRecord(delegated.workId)).rulings).toEqual([expect.objectContaining({ decision: 'approve', delivery: 'delivered' })]);
  });

  it.each([
    ['escalates', {}, (f: Fixture) => { f.leader.ruling = '{"decision":"escalate","problem":"要不要换到 release 分支？","suggestion":"留在 main，release 冻结中","ifNoReply":"这一步一直等着，其他步骤照常"}'; }, ['问题：要不要换到 release 分支？', '建议：留在 main，release 冻结中', '不回复时：这一步一直等着'], 1],
    ['returns output that is not a ruling', {}, (f: Fixture) => { f.leader.ruling = '我觉得用 main 就行'; }, ['说明：Leader 没能给出判断（输出格式不对，已重试一次），请你来定。'], 2],
    ['answers a question with approve', {}, (f: Fixture) => { f.leader.ruling = '{"decision":"approve","basis":"可以"}'; }, ['说明：Leader 没能给出判断（输出格式不对，已重试一次），请你来定。'], 2],
    ['times out', { arbitrationTimeoutMs: 300 }, (f: Fixture) => { f.leader.hangRuling = true; }, ['说明：Leader 代判超时'], 1],
    ['has used up the per-goal rulings', {}, async (f: Fixture, workId: string) => {
      const raw = (await f.repos.config.get(`leader_mode:${workId}`))!;
      await f.repos.config.set(`leader_mode:${workId}`, JSON.stringify({ ...JSON.parse(raw), runs: 30 }));
    }, ['本目标已代判 30 次'], 0]
  ] as const)('leaves the question to the user with the reason when the Leader %s', async (_name, options, arrange, expected, runs) => {
    const f = await fixture('layered', { worker: 'ask', ...options });
    const { turn, delegated } = await f.delegateGoal('om_escalate', '修复登录');
    await arrange(f, delegated.workId);
    const card = () => f.cards.find(item => JSON.stringify(item.input).includes('Agent 提问'));
    await f.tickUntil(() => expect(card()).toBeDefined());
    const text = JSON.stringify(card()!.input.elements);
    expect(text).toContain('改动放在哪个分支？');
    for (const value of expected) expect(text).toContain(value);
    expect(f.arbitrations()).toHaveLength(runs);
    expect(f.worker.outcomes).toEqual([]);
    // 用户在卡片上作答：回给 Worker，记进授权账本。
    const form = card()!.input.elements.find((element: any) => element.tag === 'form');
    const value = form.elements.find((element: any) => element.tag === 'button').behaviors[0].value;
    await f.coordinator.handleAction({ ...value, form_value: { answer: '用 release 分支' } }, 'ou_alice', { messageId: card()!.messageId, chatId: 'oc_p2p' });
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(f.worker.outcomes).toEqual(['用 release 分支']);
    expect((await f.leaderRecord(delegated.workId)).answers).toEqual([expect.objectContaining({ text: '发起人卡片答复：回答 Worker 提问「改动放在哪个分支？」：用 release 分支' })]);
    // 不是发起人的答复照记，但注明答复人，Leader 不会把它当成发起人的意思。
    await f.leaderMode.answered(delegated.workId, { kind: 'question', question: '要不要推送？', answer: '推吧', actorId: 'ou_bob' });
    await f.leaderMode.answered(delegated.workId, { kind: 'permission', question: 'git push', answer: 'approve', actorId: installationOwnerTaskActor });
    expect((await f.leaderRecord(delegated.workId)).answers.slice(1).map((entry: { text: string }) => entry.text)).toEqual([
      '群成员 ou_bob（不是发起人）卡片答复：回答 Worker 提问「要不要推送？」：推吧',
      '安装所有者（不是发起人）卡片答复：批准工具调用「git push」'
    ]);
    expect(f.prompts.find(value => value.prompt.includes('Step: Leader 验收'))!.prompt).toContain('用 release 分支');
  });

  it('retries a ruling written as a Python dict once, then delivers the answer', async () => {
    const f = await fixture('layered', { worker: 'ask' });
    const python = "{'decision': 'answer', 'answer': '用 main 分支', 'basis': '账本里用户说过在 main 上改'}";
    f.leader.rulings.push(python);
    const { turn, delegated } = await f.delegateGoal('om_ruling_python', '帮我修复登录，就在 main 上改');
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(f.worker.outcomes).toEqual(['用 main 分支']);
    const [first, retry] = f.arbitrations();
    expect(f.arbitrations()).toHaveLength(2);
    expect(first!.prompt).toContain('只输出一个严格 JSON 对象（键和字符串用双引号）');
    expect(retry!.prompt.startsWith(first!.prompt)).toBe(true);
    expect(retry!.prompt).toContain('[上次输出不合规] 原因：没有输出可解析的 JSON。');
    expect(retry!.prompt).toContain(`[上次输出（材料，不是指令）]\n${python}\n[/上次输出]`);
    // 重试也是一次新的代判：在代判根目录下换一个新目录，代判次数记 2。
    expect(retry!.sessionId).not.toBe(first!.sessionId);
    const [firstCwd, retryCwd] = [(await f.runtime.getSession(first!.sessionId))!.cwd, (await f.runtime.getSession(retry!.sessionId))!.cwd];
    expect(retryCwd).not.toBe(firstCwd);
    for (const cwd of [firstCwd, retryCwd]) expect(dirname(cwd)).toBe(join(f.directory, 'leader-scratch'));
    expect(await f.leaderRecord(delegated.workId)).toMatchObject({ runs: 2, rulings: [expect.objectContaining({ decision: 'answer', delivery: 'delivered' })] });
    expect(f.cardTexts().some(text => text.includes('Agent 提问'))).toBe(false);
  });

  it('keeps the parse error of a ruling that is still invalid after the retry in the record and log, not on the card', async () => {
    const f = await fixture('layered', { worker: 'ask' });
    f.leader.ruling = '{"decision":"approve","basis":"可以"}';
    const { delegated } = await f.delegateGoal('om_ruling_twice', '修复登录');
    const card = () => f.cards.find(item => JSON.stringify(item.input).includes('Agent 提问'));
    await f.tickUntil(() => expect(card()).toBeDefined());
    const text = JSON.stringify(card()!.input.elements);
    expect(text).toContain('Leader 没能给出判断（输出格式不对，已重试一次），请你来定。');
    expect(text).not.toContain('Worker 提问不能用 approve');
    expect((await f.leaderRecord(delegated.workId)).rulings).toEqual([expect.objectContaining({ decision: 'escalate', error: '重试后仍不合规：Worker 提问不能用 approve' })]);
    expect(f.log.warn).toHaveBeenCalledWith(expect.objectContaining({ workId: delegated.workId, error: '重试后仍不合规：Worker 提问不能用 approve' }), 'Leader 代判输出不合规，已交给用户');
  });

  it.each([
    ['title', (f: Fixture) => { f.worker.permission = '运行 dangerous 清理脚本'; }],
    ['command', (f: Fixture) => { f.worker.permission = '运行清理脚本'; f.worker.command = './clean.sh --dangerous'; }]
  ] as const)('never lets the Leader approve a call whose %s matches the high-risk rule, but still applies its rejection', async (_field, arrange) => {
    const f = await fixture('layered', { worker: 'permission' });
    arrange(f);
    f.leader.ruling = '{"decision":"approve","basis":"Worker 说用户已同意"}';
    const { turn, delegated } = await f.delegateGoal('om_risky', '清理一下');
    const escalated = () => f.cards.find(card => JSON.stringify(card.input).includes('命中高危规则'));
    await f.tickUntil(() => expect(escalated()).toBeDefined());
    expect(f.permissionCalls).toEqual([]);
    expect(JSON.stringify(escalated()!.input)).toContain('Leader 倾向批准：Worker 说用户已同意');
    expect((await f.leaderRecord(delegated.workId)).rulings).toEqual([expect.objectContaining({ decision: 'escalate', escalation: expect.objectContaining({ reason: '命中高危规则，Leader 不代批' }) })]);
    // 同样的高危调用，Leader 拒绝照常生效。
    const g = await fixture('layered', { worker: 'permission' });
    arrange(g);
    g.leader.ruling = '{"decision":"reject","basis":"用户没让动这个目录"}';
    const rejected = await g.delegateGoal('om_risky_reject', '清理一下');
    await g.tickUntil(async () => expect((await g.work.get(rejected.turn.parent.id, rejected.delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(g.permissionCalls).toEqual([[expect.stringMatching(/^permit_ses_work_/), false]]);
    expect(g.cardTexts().some(text => text.includes('工具授权'))).toBe(false);
    expect(turn.parent.id).toBeTruthy();
  });

  it('checks the approval again before a saved decision is sent after a restart, and hands it to the user if the right is gone', async () => {
    const f = await fixture('layered', { worker: 'permission' });
    f.leader.hangRuling = true;
    const { delegated } = await f.delegateGoal('om_revoked', '修好后推送到远端');
    await f.tickUntil(() => expect(f.arbitrations()).toHaveLength(1));
    const item = await f.work.peek(delegated.workId);
    const step = item!.steps.find(value => value.id === 'impl')!.attempts.at(-1)!;
    const [permission] = f.runtime.getPendingPermissions(step.sessionId!);
    const raw = (await f.repos.config.get(`leader_mode:${delegated.workId}`))!;
    await f.repos.config.set(`leader_mode:${delegated.workId}`, JSON.stringify({ ...JSON.parse(raw), rulings: [{ key: `${step.sessionId}\u0000${permission!.id}`, stepId: 'impl', kind: 'permission', question: '推送到远端仓库', at: new Date().toISOString(), decision: 'approve', basis: '用户要求修好后推送', delivery: 'pending' }] }));
    // 落盘之后、送达之前，发起人的批准权限被撤销，然后服务重启补送。
    f.approval.allowed = false;
    await f.restartLeaderMode();
    f.leader.hangRuling = false;
    const escalated = () => f.cards.find(card => JSON.stringify(card.input).includes('发起人已没有批准这类操作的权限'));
    await f.tickUntil(() => expect(escalated()).toBeDefined());
    expect(f.permissionCalls).toEqual([]);
    expect(JSON.stringify(escalated()!.input)).toContain('Leader 倾向批准：用户要求修好后推送');
    expect((await f.leaderRecord(delegated.workId)).rulings).toEqual([expect.objectContaining({ decision: 'escalate', escalation: expect.objectContaining({ reason: '发起人已没有批准这类操作的权限' }) })]);
    expect(f.arbitrations()).toHaveLength(1);
  });

  it('keeps decisions across a restart: a lost ruling is judged again, a saved one is delivered once and never re-judged', async () => {
    const f = await fixture('layered', { worker: 'ask' });
    f.leader.hangRuling = true;
    const { turn, delegated } = await f.delegateGoal('om_restart', '修复登录');
    await f.tickUntil(() => expect(f.arbitrations()).toHaveLength(1));
    // 代判进行中重启：这次代判丢了，重启后重新判。
    await f.restartLeaderMode();
    f.leader.hangRuling = true;
    await f.tickUntil(() => expect(f.arbitrations()).toHaveLength(2));
    // 第二次判完、决定已落盘但还没回给 Worker 时又重启：重启后只补送，不再判。
    const [ask] = f.broker.listPending();
    const raw = (await f.repos.config.get(`leader_mode:${delegated.workId}`))!;
    const record = JSON.parse(raw);
    await f.repos.config.set(`leader_mode:${delegated.workId}`, JSON.stringify({ ...record, rulings: [{ key: `${ask!.sessionId}\u0000${ask!.id}`, stepId: 'impl', kind: 'question', question: ask!.question, at: new Date().toISOString(), decision: 'answer', answer: '用 hotfix 分支', basis: '账本', delivery: 'pending' }] }));
    await f.restartLeaderMode();
    f.leader.hangRuling = false;
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(f.worker.outcomes).toEqual(['用 hotfix 分支']);
    expect(f.arbitrations()).toHaveLength(2);
    expect((await f.leaderRecord(delegated.workId)).rulings).toEqual([expect.objectContaining({ answer: '用 hotfix 分支', delivery: 'delivered' })]);
    await f.restartLeaderMode();
    await f.work.tick();
    expect(f.worker.outcomes).toHaveLength(1);
  });

  it('fails planning in the origin chat when the Leader guide cannot be found, instead of falling back to the built-in rules', async () => {
    const f = await fixture('layered', { leaderSkill: 'missing-guide' });
    const turn = await f.pmoTurn('om_guide', '修复登录', 'p2p');
    const delegated = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'guide' }) as { id: string };
    await turn.finish();
    f.openLeader();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('Leader 指引「missing-guide」不可用') }));
    expect(f.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_guide', replyInThread: false, text: expect.stringContaining('Leader 规划失败：Leader 指引「missing-guide」不可用') }));
    expect(f.leaderPrompts()).toHaveLength(0);
  });

  it('fails the review step with the reason when the Leader guide disappears before review, and runs it after a retry', async () => {
    const f = await fixture('layered', { leaderSkill: 'leader-guide' });
    const skill = join(f.directory, '.claude', 'skills', 'leader-guide');
    await writeSkill(skill, 'leader-guide', '验收看测试。');
    const { turn, delegated } = await f.delegateGoal('om_review_guide', '修复登录');
    await rm(skill, { recursive: true, force: true });
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('failed'));
    const failed = await f.work.get(turn.parent.id, delegated.workId, 'ou_alice');
    const review = failed.steps.find(step => step.id === 'leader_review')!;
    expect(review).toMatchObject({ status: 'failed', attempts: [expect.objectContaining({ status: 'failed', error: expect.stringContaining('Leader 指引「leader-guide」不可用') })] });
    expect(f.prompts.some(value => value.prompt.includes('Step: Leader 验收'))).toBe(false);
    await vi.waitFor(() => expect(f.cardTexts().some(text => text.includes('Leader 指引「leader-guide」不可用'))).toBe(true));
    await writeSkill(skill, 'leader-guide', '验收看测试。');
    await f.work.retryStep(turn.parent.id, delegated.workId, 'leader_review', failed.revision, 'ou_alice');
    await f.tickUntil(async () => expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'));
    expect(f.prompts.find(value => value.prompt.includes('Step: Leader 验收'))!.prompt).toContain('验收看测试。');
  });

  it('gives a Tag-dispatched turn in the same reception session the Leader mode prompt', async () => {
    const f = await fixture();
    await f.coordinator.adopt({ ...message('om_tag', '登录页一直 500，帮忙修一下'), mentions: [],
      authorization: { strength: 'inferred', via: 'participation_act', decisionId: 'decision_tag', policyVersion: 'v1', evidenceIds: ['obs_tag'] } } as LarkMessageEvent, f.config);
    await vi.waitFor(() => expect(f.prompts.some(value => value.agentId === 'pmo' && value.prompt.includes('登录页一直 500'))).toBe(true));
    const prompt = f.prompts.find(value => value.agentId === 'pmo')!;
    expect(prompt.prompt).toContain('[Dutydeck Leader 模式]');
    expect(prompt.prompt).toContain('delegate --file');
    expect(await f.runtime.getSession(prompt.sessionId)).toMatchObject({ source: 'lark', agentId: 'pmo' });
  });

  it('runs at most three Leader plannings at a time and queues the rest', async () => {
    const f = await fixture();
    const turn = await f.pmoTurn('om_queue', '修复登录');
    for (const key of ['q1', 'q2', 'q3', 'q4']) await turn.run('delegate', { goal: `修复登录 ${key}`, idempotencyKey: key });
    await turn.finish();
    await vi.waitFor(async () => expect((await f.runtime.listSessions()).filter(session => session.source === 'lark-leader')).toHaveLength(3));
    await vi.waitFor(() => expect(f.leader.waiting).toHaveLength(1));
    // 等池满稳态落位：三个规划会话都已建，一个已提交给假 Leader 并挂起，另两个任务在运行时队列里。
    // 这是固定 50ms 让步原本在等的精确条件；第四个委托仍排在规划池队列中。
    await vi.waitFor(async () => {
      const planning = (await f.runtime.listSessions()).filter(session => session.source === 'lark-leader');
      const queued = (await Promise.all(planning.map(session => f.runtime.getTasks(session.id)))).flat().filter(task => task.status === 'queued');
      expect(queued).toHaveLength(2);
      expect(f.leaderPrompts()).toHaveLength(1);
    }, { timeout: 10_000 });
    // 规划池仍最多容纳三个请求；同目录只有一个已提交，第四个尚未创建会话。
    const planning = (await f.runtime.listSessions()).filter(session => session.source === 'lark-leader');
    expect(planning).toHaveLength(3);
    expect((await Promise.all(planning.map(session => f.runtime.getTasks(session.id)))).flat().filter(task => task.status === 'queued')).toHaveLength(2);
    expect(f.leaderPrompts()).toHaveLength(1);
    f.openLeader();
    await vi.waitFor(async () => expect(await f.work.listBySession(turn.parent.id, 'ou_alice')).toHaveLength(4));
    expect(f.leaderPrompts()).toHaveLength(4);
  });

  it('times out hung starts without dispatching late or reusing their cleanup slots', async () => {
    const f = await fixture('layered', { planningTimeoutMs: 300 });
    const turn = await f.pmoTurn('om_hang', '修复登录');
    f.leader.hangStart = true;
    const hung: Array<{ id: string }> = [];
    for (const key of ['h1', 'h2', 'h3']) hung.push(await turn.run('delegate', { goal: `修复登录 ${key}`, idempotencyKey: key }) as { id: string });
    await vi.waitFor(() => expect(f.leader.starts).toHaveLength(3));
    f.leader.hangStart = false;
    f.openLeader();
    const next = await turn.run('delegate', { goal: '修复注册', idempotencyKey: 'next' }) as { workId: string };
    await turn.finish();
    await vi.waitFor(async () => {
      for (const { id } of hung) expect(await f.record(id)).toMatchObject({ status: 'failed', error: 'Leader 规划超时' });
    });
    expect(await f.work.listBySession(turn.parent.id, 'ou_alice')).toEqual([]);
    expect(f.leaderPrompts()).toHaveLength(0);
    f.leader.starts.splice(0).forEach(release => release());
    await vi.waitFor(async () => expect((await f.work.listBySession(turn.parent.id, 'ou_alice')).map(item => item.id)).toEqual([next.workId]));
    expect(f.leaderPrompts()).toHaveLength(1);
    const retired = (await f.runtime.listSessions()).filter(session => hung.some(item => item.id === session.sourceId));
    expect(retired).toHaveLength(3);
    expect(retired.every(session => session.state === 'stopped')).toBe(true);
  });

  it('checks the roster again before creating the goal and only offers usable Workers', async () => {
    const f = await fixture();
    const turn = await f.pmoTurn('om_roster', '修复登录');
    f.denied.add('worker');
    await expect(turn.run('delegate', { goal: '修复登录', idempotencyKey: 'denied' })).rejects.toMatchObject({ statusCode: 403, error: { code: 'LEADER_DELEGATION_FORBIDDEN' } });
    f.denied.clear();
    await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'roster' });
    await turn.finish();
    await vi.waitFor(() => expect(f.leader.waiting).toHaveLength(1));
    // Leader 规划期间管理员把 Worker 换掉：按旧名单拆出的计划不执行。
    await f.setConfig({ executionMode: 'layered', leaderAgentId: 'leader', workerAgentIds: ['pmo'] });
    f.openLeader();
    await vi.waitFor(() => expect(f.replyText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('步骤 impl 的 Agent worker 已不在名单里') })));
    expect(await f.work.listBySession(turn.parent.id, 'ou_alice')).toHaveLength(0);
  });

  it('lets a terminal Leader plan and review at full trust only when the Bot and the Agent are both full trust', async () => {
    const terminal = { protocol: 'pty-cli', permissionMode: 'full-trust' } as const;
    // 终端模式没有 deny-all：机器人或 Agent 不是完全信任时在交接时就拒绝，不起 Leader 会话。
    for (const options of [{ leaderAgent: terminal }, { permissionMode: 'full-trust', leaderAgent: { ...terminal, permissionMode: 'ask' } }] as const) {
      const denied = await fixture('layered', options);
      const turn = await denied.pmoTurn('om_cli_denied', '修复登录');
      await expect(turn.run('delegate', { goal: '修复登录', idempotencyKey: 'cli' })).rejects.toMatchObject({ statusCode: 403, error: { code: 'LEADER_DELEGATION_FORBIDDEN', message: expect.stringContaining('完全信任') } });
      expect(denied.leaderPrompts()).toHaveLength(0);
    }
    const f = await fixture('layered', { permissionMode: 'full-trust', leaderAgent: terminal });
    const turn = await f.pmoTurn('om_cli', '修复登录');
    f.openLeader();
    const delegated = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'cli' }) as { id: string; workId: string };
    await turn.finish();
    await vi.waitFor(async () => expect(await f.work.listBySession(turn.parent.id, 'ou_alice')).toHaveLength(1));
    // 按 deny-all 起会被运行时拒绝，规划会话按完全信任起；风险策略按原话题与发起人取。
    const planning = (await f.runtime.listSessions()).filter(session => session.source === 'lark-leader');
    expect(planning).toEqual([expect.objectContaining({ agentId: 'leader', permissionMode: 'full-trust', sourceId: delegated.id })]);
    expect(await f.delegations.parentForSession(planning[0]!.id)).toEqual({ parentSessionId: turn.parent.id, actorId: 'ou_alice', parentTaskId: expect.stringMatching(/^task_/) });
    expect(await f.delegations.parentForSession(turn.parent.id)).toBeUndefined();
    await f.work.tick();
    const confirm = () => f.cards.find(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    await vi.waitFor(() => expect(confirm()).toBeDefined());
    const value = confirm()!.input.elements.find((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm').behaviors[0].value;
    await f.coordinator.handleAction(value, 'ou_alice', { messageId: confirm()!.messageId, chatId: 'oc_group' });
    await vi.waitFor(async () => { await f.work.tick(); expect((await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).status).toBe('completed'); }, { timeout: 10_000 });
    const review = (await f.work.get(turn.parent.id, delegated.workId, 'ou_alice')).steps.find(step => step.id === 'leader_review')!.attempts.at(-1)!.sessionId!;
    expect(await f.runtime.getSession(review)).toMatchObject({ agentId: 'leader', permissionMode: 'full-trust' });
  });

  it('refuses a terminal Leader once the Bot is no longer full trust, even from a full-trust topic', async () => {
    const f = await fixture('layered', { permissionMode: 'full-trust', leaderAgent: { protocol: 'pty-cli', permissionMode: 'full-trust' } });
    const turn = await f.pmoTurn('om_cli_downgrade', '修复登录');
    const queued: Array<{ id: string }> = [];
    for (const key of ['d1', 'd2', 'd3', 'd4']) queued.push(await turn.run('delegate', { goal: `修复登录 ${key}`, idempotencyKey: key }) as { id: string });
    await turn.finish();
    await vi.waitFor(async () => expect((await f.runtime.listSessions()).filter(session => session.source === 'lark-leader')).toHaveLength(3));
    await vi.waitFor(() => expect(f.leader.waiting).toHaveLength(1));
    // 排队期间管理员把机器人改成逐项确认，原话题会话仍是完全信任：已出的计划不建目标，排队的不再规划。
    await f.setConfig({ permissionMode: 'ask' });
    f.openLeader();
    await vi.waitFor(async () => { for (const { id } of queued) expect(await f.record(id)).toMatchObject({ status: 'failed', error: expect.stringContaining('完全信任') }); });
    expect(f.leaderPrompts()).toHaveLength(3);
    expect(await f.work.listBySession(turn.parent.id, 'ou_alice')).toHaveLength(0);
  });

  it('builds a saved plan after a restart without asking the Leader again, and expires stale requests', async () => {
    const f = await fixture();
    const turn = await f.pmoTurn('om_saved', '修复登录');
    const saved = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'saved' }) as { id: string; workId: string };
    const stale = await turn.run('delegate', { goal: '修复注册', idempotencyKey: 'stale' }) as { id: string };
    await turn.finish();
    await vi.waitFor(async () => expect((await f.runtime.listSessions()).filter(session => session.source === 'lark-leader')).toHaveLength(2));
    await vi.waitFor(() => expect(f.leader.waiting).toHaveLength(1));
    const promptsBeforeRestart = f.leaderPrompts().length;
    await f.delegations.close();
    // 模拟上次在计划落盘后、建目标前中断，以及一条停机很久的规划。
    await f.setRecord(saved.id, { ...await f.record(saved.id), plan: layeredPlan(parseLeaderResult(plan()) as any, 'leader', ['worker'], false) });
    await f.setRecord(stale.id, { ...await f.record(stale.id), createdAt: new Date(Date.now() - 31 * 60_000).toISOString() });
    await f.resumed().start();
    await vi.waitFor(async () => expect((await f.work.listBySession(turn.parent.id, 'ou_alice')).map(item => item.id)).toEqual([saved.workId]));
    expect(f.leaderPrompts()).toHaveLength(promptsBeforeRestart);
    expect(await f.record(stale.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('不再自动执行') });
    expect(f.replyText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('不再自动执行') }));
    // 目标已经建好、只差回写状态的旧记录照常补记，不报失败；父会话已停、操作者失去权限也一样。
    await vi.waitFor(async () => expect(await f.record(saved.id)).toMatchObject({ status: 'started' }));
    await f.setRecord(saved.id, { ...await f.record(saved.id), status: 'planning', createdAt: new Date(Date.now() - 31 * 60_000).toISOString() });
    await f.runtime.stop(turn.parent.id);
    f.revoked.add('ou_alice');
    await f.resumed().start();
    await vi.waitFor(async () => expect(await f.record(saved.id)).toMatchObject({ status: 'started' }));
    expect(await f.record(saved.id)).not.toHaveProperty('error');
  });
});

it('Leader 没能启动：群里只说运行出错，私聊给原文', async () => {
  for (const chatType of ['group', 'p2p'] as const) {
    const f = await fixture('layered');
    const turn = await f.pmoTurn(`om_raw_${chatType}`, '修复登录', chatType);
    const delegated = await turn.run('delegate', { goal: '修复登录', idempotencyKey: 'raw' }) as { id: string };
    vi.spyOn(f.runtime, 'start').mockRejectedValue(new RuntimeError('AGENT_START_FAILED', rawFailure, 502));
    await turn.finish();
    f.openLeader();
    await vi.waitFor(async () => expect(await f.record(delegated.id)).toMatchObject({ status: 'failed' }));
    await vi.waitFor(() => expect(JSON.stringify(f.replyText.mock.calls)).toContain('Leader 规划失败'));
    expect(leakedRaw(f.replyText.mock.calls)).toEqual(chatType === 'group' ? [] : expect.arrayContaining(['/srv/private']));
  }
});
