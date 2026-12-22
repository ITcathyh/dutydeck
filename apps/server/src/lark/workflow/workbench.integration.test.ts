import { defaultDriverProviders } from '../../driver-providers.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { RuntimeError, agentConfigSchema, workPlanConfirmationRequired, workPlanSchema, type AgentDriver, type WorkItem, type WorkPlan } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { RelayAskBroker, RelayCapabilityRegistry } from '@dutydeck/relay';
import { WorkItemService, workPlanDigest } from '../../work/work-items.js';
import type { WorkItemRequest } from '../../work/work-item-interactions.js';
import { WorkItemInteractions } from '../../work/work-item-interactions.js';
import { LarkWorkbench, composeWorkPlan, consultWorkPlan, parseLarkConsultCommand, researchWorkPlan, resolveConsultAgents, workItemElements, workNoticeFingerprint } from './workbench.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { LarkMessageCoordinator } from '../coordinator/coordinator.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from '../agent-tools/tools.js';
import { buildApp } from '../../app.js';
import { runWorkCommand } from '../../work/work-item-cli.js';
import { SessionAutomationService } from '../../automation/session-automation.js';
import { executeScheduleCommand } from '../cards/schedule-command.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const exists = (path: string) => stat(path).then(() => true, () => false);
const message = (id: string, text: string, actor = 'ou_alice'): LarkMessageEvent => ({ messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: actor, senderType: 'user', messageType: 'text', content: JSON.stringify({ text }), mentions: [{ key: '@_user_1', name: 'Dutydeck', openId: 'ou_bot' }] });

async function fixture(mode: 'normal' | 'permission' | 'permissions' | 'held' | 'terminal' = 'normal') {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-workbench-'));
  // 共享夹具每用例独立内存库（唯一连接）；自动化服务与 HTTP 路由都复用同一 repos，无关库重开。
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const cards: Array<{ messageId: string; input: any }> = [];
  const prompts: Array<{ sessionId: string; prompt: string }> = [];
  const releases = new Map<string, () => void>();
  const busy = new Set<string>();
  const permissionCalls = vi.fn();
  const terminalWrites = vi.fn();
  const terminalScreen = { data: '\x1b[31mAllow tool? [y/n]\x1b[0m' };
  const approval = vi.fn(async () => true);
  let work!: WorkItemService;
  let tools!: LarkAgentToolsService;
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    cleanupIntervalMs: 0,
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    authorizeTask: (session, task, phase) => work.authorizeTask(session, task, phase),
    authorizeExecution: async (id, actor) => { await work.authorizeExecution(id, actor); },
    authorizeControl: async (id, actor) => { await work.authorizeControl(id, actor); },
    sessionEnvironment: session => capabilities.environmentFor(session),
    sessionPrompt: (session, prompt) => tools.promptForSession(session, prompt),
    driverFactory: (_config, _protocol, emit, _exit, sessionId) => ({
      start: async () => {}, resume: async () => {}, interrupt: async () => releases.get(sessionId)?.(), stop: async () => releases.get(sessionId)?.(), isStopped: async () => true,
      isIdle: () => !busy.has(sessionId), hasBackgroundWork: () => false,
      send: async promptOrSubmission => {
        busy.add(sessionId);
        const prompt = typeof promptOrSubmission === 'string' ? promptOrSubmission : promptOrSubmission.prompt;
        prompts.push({ sessionId, prompt });
        // 多份对比的尝试要在自己的独立目录里留下改动。
        if (prompt.includes('取舍说明')) await writeFile(join((await repos.sessions.get(sessionId))!.cwd, 'feature.txt'), `${sessionId}\n`);
        if (mode === 'held' || mode === 'permission' || mode === 'terminal') {
          const wait = new Promise<void>(resolve => releases.set(sessionId, resolve));
          if (mode === 'permission') emit({ type: 'permission_request', data: { id: `permit_${sessionId}`, title: '读取指定文件', status: 'pending', operation: { source: 'acp_tool_call', kind: 'read', resource: 'config.json', disclosure: 'complete' } } });
          await wait;
        }
        // 同一轮先后要两次工具授权，批准第一条后才出现第二条。
        if (mode === 'permissions') for (const [id, title] of [[`permit_${sessionId}`, '读取指定文件'], [`permit2_${sessionId}`, '写入第二个文件']]) {
          const wait = new Promise<void>(resolve => releases.set(sessionId, resolve));
          emit({ type: 'permission_request', data: { id, title, status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } } });
          await wait;
        }
        const text = prompt.includes('综合两个')
          ? '最终报告：两项证据一致。'
          : prompt.includes('独立调查（A）')
            ? 'Agent A 调查结果：方案 A 具备关键证据。'
            : prompt.includes('独立调查（B）')
              ? 'Agent B 调查结果：方案 B 存在替代方案。'
              : '独立结果及来源。';
        emit({ type: 'text', data: { text } });
        busy.delete(sessionId);
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      },
      createTerminalStream: () => ({ onData: (_data, snapshot) => snapshot?.({ data: terminalScreen.data, cols: 80, rows: 24 }), write: terminalWrites, resize: () => {}, dispose: () => {} }),
      resolvePermission: async (id, allowed) => { permissionCalls(id, allowed); releases.get(sessionId)?.(); return true; }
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
  const client = { send: createCard, reply: createCard, uploadFile: vi.fn(async () => 'file_result'), sendFile: createCard, replyFile: createCard,
    update: vi.fn(async (input: any) => ({ messageId: input.messageId })), addReaction: vi.fn(async () => ({ reactionId: 'reaction' })), deleteReaction: vi.fn(async () => {}),
    getUserEmails: vi.fn(async () => []), listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })) };
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  let interactions!: WorkItemInteractions;
  const authorize = async (_id: string, actor?: string) => ['ou_alice', 'ou_bob', 'installation_owner'].includes(actor ?? '');
  const workbench = new LarkWorkbench(repos, runtime, () => work, () => interactions, authorize, { client: () => client as any, log });
  work = new WorkItemService({ repositories: repos, runtime, authorize, requireConfirmation: workPlanConfirmationRequired, prepareDelivery: (sid, id, key) => workbench.prepareDelivery(sid, id, key), deliver: item => workbench.deliver(item), notify: (item, actor) => workbench.notify(item, actor) });
  interactions = new WorkItemInteractions(work, runtime, broker, approval);
  const agents = ['alpha', 'beta'].map(id => agentConfigSchema.parse({ id, name: id, command: 'fixture', protocol: 'acp', permissionMode: 'ask', cwd: directory }));
  await runtime.initialize(agents);
  const config: StoredLarkConfig = { appId: 'cli_workbench', appSecret: 'fixture-secret', workspace: directory, defaultAgentId: 'alpha', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: true, groupToolsAllowSend: false, pushIntervalMs: 1000, hideTraceOnComplete: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off' };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  const coordinator = new LarkMessageCoordinator(runtime, client as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, undefined, { store: repos.config, broker, workbench });
  await coordinator.initializeWorkflows(config);
  await coordinator.startReconciliation(config);
  const app = await buildApp(runtime, { relay: { runtime, broker, capabilities: new RelayCapabilityRegistry(repos.sessions, 'http://localhost', 'fixture-relay') }, workItems: { service: work, interactions, authorize: async () => ({ allowed: true, actorId: 'installation_owner' }) }, workItemTools: { runtime, work, tools }, lark: { listeningDisabled: true } });
  cleanup.push(async () => { coordinator.stop(); workbench.close(); await work.close(); broker.close(); for (const release of releases.values()) release(); await app.close(); await runtime.shutdown(); capabilities.close(); repos.close(); await rm(directory, { recursive: true, force: true }); });
  const parent = async () => (await runtime.listSessions()).find(session => session.source === 'lark')!;
  const item = async () => (await work.listBySession((await parent()).id, 'ou_alice'))[0]!;
  const childTasks = async () => (await Promise.all((await runtime.listSessions()).filter(session => session.source === 'work_item').map(session => runtime.getTasks(session.id)))).flat();
  const settle = async () => { await vi.waitFor(async () => { const children = (await runtime.listSessions()).filter(session => session.source === 'work_item'); const tasks = (await Promise.all(children.map(s => runtime.getTasks(s.id)))).flat(); expect(tasks.length).toBeGreaterThan(0); expect(tasks.every(t => ['completed','failed','cancelled','interrupted'].includes(t.status))).toBe(true); }); };
  return { directory, repos, runtime, work, broker, approval, terminalWrites, terminalScreen, tools, capabilities, interactions, workbench, coordinator, app, client, config, cards, prompts, permissionCalls, releases, parent, item, childTasks, settle };
}

describe('亮屏指纹与卡片元素（纯函数）', () => {
  const baseItem = (status: WorkItem['status'], stepStatus: WorkItem['steps'][number]['status']): WorkItem => ({
    id: 'work_1', parentSessionId: 'ses_1', title: '研究目标', goal: '比较两个方案', revision: 2, status,
    plan: { title: '研究目标', outputStepId: 'alpha', steps: [
      { id: 'alpha', title: '独立研究', kind: 'agent', agentId: 'alpha', instruction: '独立完成研究', dependsOn: [] }
    ] },
    steps: [{ id: 'alpha', status: stepStatus, attempts: [] }],
    createdAt: '2026-09-13T00:00:00Z', updatedAt: '2026-09-13T00:00:00Z',
    delivery: { status: 'not_requested', attempts: 0 }
  });
  const question = (text: string): WorkItemRequest[] =>
    [{ stepId: 'alpha', sessionId: 'ses_child', taskId: 'task_1', requestId: 'req_1', kind: 'question', text }];

  it('keeps a host path off a summary card and leaves only rejection for that permission', () => {
    const item = baseItem('waiting', 'running');
    const request: WorkItemRequest = { stepId: 'alpha', sessionId: 'ses_child', taskId: 'task_1', requestId: 'perm', kind: 'permission', text: '读取文件',
      operation: { source: 'acp_tool_call', kind: 'read', resource: '/home/example/file.txt', disclosure: 'complete' } };
    const card = JSON.stringify(workItemElements(item, [request]));
    expect(card).not.toContain('/home/example');
    expect(card).not.toContain('批准本次调用');
    expect(card).toContain('拒绝本次调用');
  });

  it('keeps card form and button names within the Lark limit of 100 characters, unique per request', () => {
    const id = `work_${'a'.repeat(64)}`;
    const item = { ...baseItem('waiting', 'running'), id };
    const request = (requestId: string): WorkItemRequest => ({ stepId: 'alpha', sessionId: 'ses_child', taskId: 'task_1', requestId, kind: 'question', text: '问题' });
    const forms = workItemElements(item, [request(`turn_${'b'.repeat(64)}`), request(`turn_${'c'.repeat(64)}`)]).filter(element => element.tag === 'form');
    expect(forms).toHaveLength(2);
    expect(new Set(forms.map(form => form.name)).size).toBe(2);
    for (const form of forms) for (const name of [form.name, ...form.elements.map((element: any) => element.name)]) expect(name.length).toBeLessThanOrEqual(100);
    // 路由字段仍在按钮 value 里，不依赖表单名。
    expect(forms[0]!.elements.find((element: any) => element.tag === 'button').behaviors[0].value).toMatchObject({ work_id: id, step_id: 'alpha', request_id: `turn_${'b'.repeat(64)}` });
  });

  it('N2 回归②：焦点态不变（含 running→completed）指纹一致，错误文案变化也不换指纹', () => {
    expect(workNoticeFingerprint(baseItem('completed', 'completed'))).toBe(workNoticeFingerprint(baseItem('running', 'running')));
    expect(workNoticeFingerprint(baseItem('running', 'pending'))).toBe(workNoticeFingerprint(baseItem('running', 'running')));
    expect(workNoticeFingerprint(baseItem('waiting', 'running'), question('问题 A')))
      .toBe(workNoticeFingerprint(baseItem('waiting', 'running'), question('问题 A 的文案完全改写但 requestId 不变')));
  });

  it('N2 回归①的判定基础：waiting / blocked / failed 或新待决请求出现必换指纹', () => {
    const running = workNoticeFingerprint(baseItem('running', 'running'));
    expect(workNoticeFingerprint(baseItem('waiting', 'waiting'))).not.toBe(running);
    expect(workNoticeFingerprint(baseItem('failed', 'failed'))).not.toBe(running);
    expect(workNoticeFingerprint(baseItem('running', 'running'), question('新问题'))).not.toBe(running);
    const requests = question('同一问题');
    const replaced: WorkItemRequest[] = [{ ...requests[0]!, requestId: 'req_2' }];
    expect(workNoticeFingerprint(baseItem('waiting', 'running'), replaced)).not.toBe(workNoticeFingerprint(baseItem('waiting', 'running'), requests));
  });

  it('待确认卡只列计划：分工、依赖、工作区与开始执行/取消计划，不出现执行期入口', () => {
    const preview: WorkItem = { ...baseItem('awaiting_confirmation', 'pending'),
      plan: { title: '两步编排', outputStepId: 'report', steps: [
        { id: 'alpha', title: '独立研究', kind: 'agent', agentId: 'alpha', instruction: '独立完成研究', dependsOn: [], workspaceMode: 'worktree' },
        { id: 'report', title: '汇总并交付', kind: 'agent', agentId: 'beta', instruction: '综合上游成果', dependsOn: ['alpha'] }
      ] },
      steps: [{ id: 'alpha', status: 'pending', attempts: [] }, { id: 'report', status: 'pending', attempts: [] }] };
    const elements = workItemElements(preview, [], { agentNames: { alpha: '调研专家' } });
    const rendered = JSON.stringify(elements);
    expect(rendered).toContain('调研专家（alpha）');
    expect(rendered).toContain('独立 worktree');
    expect(rendered).toContain('依赖：独立研究');
    const operations = elements.flatMap(element => element.behaviors?.map((behavior: any) => behavior.value.dutydeck_work_item) ?? []);
    expect(operations).toEqual(['confirm', 'cancel', 'show']);
    expect(rendered).not.toContain('/work answer');
    expect(rendered).toContain(`/work confirm work_1 ${workPlanDigest(preview.plan).slice(0, 12)}`);
    // 未改过的待确认计划指纹不变；Agent 改过（版本号递增）后按计划摘要换指纹，重新推确认卡。
    expect(workNoticeFingerprint(preview)).toBe(workNoticeFingerprint({ ...preview, plan: { ...preview.plan, title: '别的标题' } }));
    const edited = { ...preview, planVersion: 2 };
    expect(workNoticeFingerprint(edited)).not.toBe(workNoticeFingerprint(preview));
    expect(workNoticeFingerprint({ ...edited, plan: { ...edited.plan, title: '又改了' } })).not.toBe(workNoticeFingerprint(edited));
  });

  it('待确认的计划修订按内容摘要换指纹推新卡，卡面列影响与确认/放弃并照常列出执行中的步骤；生效后标出计划版本', () => {
    const running = baseItem('running', 'running');
    const nextPlan = { ...running.plan, steps: [{ ...running.plan.steps[0]!, instruction: '扩大调研范围' }] };
    const digest = 'c0ffee12'.repeat(8);
    const pending: WorkItem = { ...running, pendingRevision: { version: 2, plan: nextPlan, requestedAt: '2026-11-05T00:00:00Z', source: 'agent', reason: '用户追加了范围',
      impact: { keep: [], rerun: ['alpha'], stop: ['alpha'], remove: [], add: [] }, confirmationReasons: ['本目标要求人工确认计划'], digest } };
    expect(workNoticeFingerprint(pending)).not.toBe(workNoticeFingerprint({ ...pending, pendingRevision: undefined }));
    // 同一版本号下 Agent 换了修订内容：摘要变了，指纹也必须变，才会推出新卡。
    expect(workNoticeFingerprint({ ...pending, pendingRevision: { ...pending.pendingRevision!, digest: 'beef'.repeat(16) } })).not.toBe(workNoticeFingerprint(pending));
    const elements = workItemElements(pending);
    const rendered = JSON.stringify(elements);
    expect(rendered).toContain('计划修订（v2 · 摘要 c0ffee12c0ff）');
    expect(rendered).toContain('先停止：独立研究');
    expect(rendered).toContain('扩大调研范围');
    expect(rendered).toContain(`/work confirm work_1 c0ffee12c0ff`);
    expect(rendered).toContain('执行中 · 独立研究');
    const buttons = elements.flatMap(element => element.behaviors?.map((behavior: any) => behavior.value) ?? []);
    expect(buttons.map((value: any) => value.dutydeck_work_item)).toEqual(['confirm', 'discard', 'show', 'cancel']);
    expect(buttons.slice(0, 2).map((value: any) => value.revision_digest)).toEqual([digest, digest]);
    expect(JSON.stringify(workItemElements({ ...pending, pendingRevision: { ...pending.pendingRevision!, impact: { ...pending.pendingRevision!.impact, discard: ['alpha'] } } }))).toContain('作废已完成结果：独立研究');
    // 阻塞时确认必然失败：只给放弃，不给确认，也不给文字确认命令。
    const blocked = workItemElements({ ...pending, status: 'blocked', steps: [{ id: 'alpha', status: 'blocked', attempts: [] }] });
    const blockedButtons = blocked.flatMap(element => element.behaviors?.map((behavior: any) => behavior.value.dutydeck_work_item) ?? []);
    expect(blockedButtons).toEqual(['discard', 'show', 'cancel']);
    expect(JSON.stringify(blocked)).toContain('处理前不能确认这次修订');
    expect(JSON.stringify(blocked)).not.toContain('/work confirm');
    expect(JSON.stringify(workItemElements({ ...running, planVersion: 2 }))).toContain('计划已修订（v2）');
    expect(JSON.stringify(workItemElements(running))).not.toContain('计划已修订');
  });

  it('S5：agent 有显示名时展示「名称（agentId）」，名称缺失或与 id 相同则只显示 agentId', () => {
    const item = baseItem('running', 'running');
    const named = JSON.stringify(workItemElements(item, [], { agentNames: { alpha: '调研专家' } }));
    expect(named).toContain('调研专家（alpha）');
    const fallback = JSON.stringify(workItemElements(item));
    expect(fallback).toContain(' · alpha');
    expect(fallback).not.toContain('（alpha）');
    const sameName = JSON.stringify(workItemElements(item, [], { agentNames: { alpha: 'alpha' } }));
    expect(sameName).not.toContain('（alpha）');
  });
});

describe('Feishu workbench with real Runtime, SQLite and HTTP routes', () => {
  it('/work compare：确认卡写明份数、Agent 和用量，只有发起人能开始、挑选和应用', async () => {
    const f = await fixture();
    const git = (...args: string[]) => promisify(execFile)('git', ['-C', f.directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
    await git('init');
    await writeFile(join(f.directory, 'seed.txt'), 'baseline\n');
    await git('add', 'seed.txt');
    await git('commit', '-m', 'fixture');
    // 群里的普通成员没有终端权限，自己写验证命令会被拒绝。
    await f.coordinator.handle(message('om_verify', '/work compare --verify \'true\' -- 加功能'), f.config);
    await vi.waitFor(() => expect(JSON.stringify(f.cards.at(-1)!.input)).toContain('没有让服务端执行自定义验证命令的权限'));
    expect(await f.work.listBySession((await f.parent()).id, 'ou_alice')).toHaveLength(0);

    await f.coordinator.handle(message('om_compare', '/work compare --agents alpha,beta -- 加功能'), f.config);
    const item = await f.item();
    expect(item).toMatchObject({ status: 'awaiting_confirmation', goal: '加功能' });
    const cardWith = (operation: string) => f.cards.findLast(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === operation));
    const buttonValue = (card: { input: any }, operation: string, mode?: string) => card.input.elements
      .map((element: any) => element.behaviors?.[0]?.value).find((value: any) => value?.dutydeck_work_item === operation && (!mode || value.mode === mode));
    await vi.waitFor(() => expect(cardWith('confirm')).toBeDefined());
    const preview = cardWith('confirm')!;
    const text = JSON.stringify(preview.input.elements);
    for (const expected of ['2 份独立尝试', '尝试 1：alpha', '尝试 2：beta', '大约是只做一次的 2 倍', '端口、数据库', '没有验证命令']) expect(text).toContain(expected);
    expect(preview.input).toMatchObject({ statusLabel: '待确认', awaitingHuman: true });
    await f.work.tick();
    expect(f.prompts).toHaveLength(0);
    const click = (card: { messageId: string }, value: any, actor: string) => f.coordinator.handleAction(value, actor, { messageId: card.messageId, chatId: 'oc_group' });
    expect((await click(preview, buttonValue(preview, 'confirm'), 'ou_bob')).type).toBe('error');
    expect((await click(preview, buttonValue(preview, 'confirm'), 'ou_alice')).type).toBe('success');

    await vi.waitFor(async () => { await f.work.tick(); expect((await f.item()).status).toBe('waiting'); }, { timeout: 30_000 });
    await vi.waitFor(async () => { await f.work.tick(); expect(cardWith('choose')).toBeDefined(); }, { timeout: 10_000 });
    const result = cardWith('choose')!;
    expect(result.input).toMatchObject({ statusLabel: '待你挑选', awaitingHuman: true });
    const table = JSON.stringify(result.input.elements);
    for (const expected of ['尝试 1 · alpha', '尝试 2 · beta', '1 个文件 +1 −0', '用量：未知', '没有验证命令，只按改动最小来推荐']) expect(table).toContain(expected);
    expect(await exists(join(f.directory, 'feature.txt'))).toBe(false);

    expect((await click(result, buttonValue(result, 'choose', 'apply'), 'ou_bob')).type).toBe('error');
    expect(await exists(join(f.directory, 'feature.txt'))).toBe(false);
    expect((await click(result, buttonValue(result, 'choose', 'apply'), 'ou_alice')).type).toBe('success');
    expect(await exists(join(f.directory, 'feature.txt'))).toBe(true);
    expect((await f.item()).status).toBe('completed');
    await vi.waitFor(async () => { await f.work.tick(); expect(cardWith('cleanup')).toBeDefined(); });

    await f.coordinator.handle(message('om_cleanup', `/work cleanup ${item.id}`), f.config);
    expect((await f.item()).compare!.cleanup).toEqual([expect.objectContaining({ stepId: 'attempt_2', removed: false })]);
    expect(JSON.stringify(f.cards.at(-1)!.input)).toContain('清理结果');
  });

  it('starts one goal from Feishu, runs two independent Agents, joins and delivers to the originating topic', async () => {
    const f = await fixture();
    await f.coordinator.handle(message('om_goal', '/work research 比较两个方案'), f.config);
    expect((await f.item()).plan.steps).toHaveLength(3);
    // 人手输入的固定模板不过闸门：本人即发起人，直接开跑。
    expect((await f.item()).status).toBe('running');
    // 三步共用工作区，同一目录同时只准备一步：两个独立步骤逐轮各开始一步，汇总等两步都完成后才开始。
    await f.work.tick(); await f.settle();
    expect(f.prompts).toHaveLength(1);
    expect((await f.item()).steps.map(step => step.attempts.length)).toEqual([1, 0, 0]);
    await f.work.tick(); await f.settle();
    expect(f.prompts).toHaveLength(2);
    expect(new Set(f.prompts.map(value => value.sessionId)).size).toBe(2);
    expect((await f.item()).steps.map(step => step.attempts.length)).toEqual([1, 1, 0]);
    await f.work.tick(); await f.settle(); await f.work.tick();
    const item = await f.item();
    expect(item.status).toBe('completed');
    expect(f.prompts).toHaveLength(3);
    expect(f.prompts[2]!.prompt).toContain('独立结果及来源。');
    await vi.waitFor(() => expect(f.cards.some(card => card.input.elements?.some((value: any) => value.element_id === 'final_output'))).toBe(true));
    const result = f.cards.find(card => card.input.elements?.some((value: any) => value.element_id === 'final_output'))!;
    expect(result.input).toMatchObject({ messageId: 'om_goal', replyInThread: true, state: 'completed' });
    expect(result.input.elements.find((value: any) => value.element_id === 'final_output').content).toBe('最终报告：两项证据一致。');
    await f.work.tick(); expect(f.prompts).toHaveLength(3);
    await f.coordinator.handle(message('om_goal', '/work research 比较两个方案'), f.config);
    expect(await f.work.listBySession((await f.parent()).id, 'ou_alice')).toHaveLength(1);
    const saved = await f.app.inject({ method: 'POST', url: `/api/sessions/${item.parentSessionId}/work-items/${item.id}/template`, payload: { name: '每周对比' } });
    expect(saved.statusCode).toBe(200);
    const template = saved.json();
    expect(template.version).toBe(1);
    const run = await f.app.inject({ method: 'POST', url: `/api/sessions/${item.parentSessionId}/work-templates/${template.id}/run`, payload: { version: 1, goal: '比较新的材料', idempotencyKey: 'next' } });
    expect(run.statusCode).toBe(200); expect(run.json().plan).toEqual(item.plan);
  });

  it('群聊里 Agent 提交的计划先进待确认：确认前不派发任何步骤，只有目标发起人能确认', async () => {
    const f = await fixture('held');
    await f.coordinator.handle(message('om_gate', '为这个目标安排独立研究'), f.config);
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    const parent = await f.parent();
    const active = f.runtime.getActiveTaskContext(parent.id)!;
    const env = f.capabilities.environmentFor(parent);
    const turn = f.capabilities.workbenchTurnToken(parent.id, active.taskId, active.attemptId!);
    expect(f.prompts[0]!.prompt).toContain('awaiting_confirmation');
    expect(f.prompts[0]!.prompt).toContain('不能代用户确认、回答等待或批准权限');
    const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
      const response = await f.app.inject({ method: init?.method as any ?? 'GET', url: new URL(String(url)).pathname, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body ? { payload: String(init.body) } : {}) });
      return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
    };
    const path = join(f.directory, 'plan.json');
    await writeFile(path, JSON.stringify({ goal: '独立目标', plan: researchWorkPlan(['alpha', 'beta']), idempotencyKey: 'gated' }));
    const created = await runWorkCommand('create', [], { file: path, turn }, { env, fetcher: fetcher as typeof fetch }) as unknown as WorkItem;
    expect(created.status).toBe('awaiting_confirmation');

    // 闸门核心：确认前 tick 多轮也不得起任何子 Session、不得下发任何 prompt。
    await f.work.tick(); await f.work.tick(); await f.work.tick();
    expect((await f.runtime.listSessions()).filter(session => session.source === 'work_item')).toHaveLength(0);
    expect(f.prompts).toHaveLength(1);
    expect((await f.work.get(parent.id, created.id, 'ou_alice')).steps.every(step => !step.attempts.length)).toBe(true);

    const confirmCard = () => f.cards.find(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    await vi.waitFor(() => expect(confirmCard()).toBeDefined());
    const card = confirmCard()!;
    const value = card.input.elements.find((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm').behaviors[0].value;
    expect((await f.coordinator.handleAction(value, 'ou_bob', { messageId: card.messageId, chatId: 'oc_group' })).type).toBe('error');
    expect((await f.work.get(parent.id, created.id, 'ou_alice')).status).toBe('awaiting_confirmation');
    expect(f.prompts).toHaveLength(1);

    expect((await f.coordinator.handleAction(value, 'ou_alice', { messageId: card.messageId, chatId: 'oc_group' })).type).toBe('success');
    expect((await f.work.get(parent.id, created.id, 'ou_alice')).status).toBe('running');
    await f.work.tick();
    expect(f.prompts).toHaveLength(1);
    // 父任务仍占着同一工作区：确认后的步骤先不准备，父任务结束后由下一轮调度开始第一步。
    expect(await f.childTasks()).toHaveLength(0);
    expect((await f.work.get(parent.id, created.id, 'ou_alice')).steps.every(step => step.status === 'pending' && !step.attempts.length)).toBe(true);
    f.releases.get(parent.id)!();
    await vi.waitFor(() => expect(f.runtime.getActiveTaskContext(parent.id)).toBeUndefined());
    await f.work.tick();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
    expect((await f.childTasks()).map(task => task.sessionId)).toEqual([f.prompts[1]!.sessionId]);
  });

  it('/work 列表里目标标题的卡片标签被中和', async () => {
    const f = await fixture();
    await f.coordinator.handle(message('om_plan_tag', '/work plan <at id=all></at>调研；核查'), f.config);
    expect((await f.item()).title).toContain('<at id=all>');
    await f.workbench.command((await f.parent()).id, '', message('om_list_tag', ''), f.config);
    const listing = JSON.stringify(f.cards.at(-1)!.input);
    expect(listing).toContain('Dutydeck 工作台');
    expect(listing).not.toMatch(/<\s*\/?\s*at\b/iu);
  });

  it('人可以自己起一次编排：/work plan 拼出计划、先出一张待确认卡，确认后才执行', async () => {
    const f = await fixture();
    await f.coordinator.handle(message('om_plan', '/work plan 调研可行方案；核查风险与反例'), f.config);
    const item = await f.item();
    expect(item.status).toBe('awaiting_confirmation');
    expect(item.plan.steps.map(step => step.id)).toEqual(['step1', 'step2', 'report']);
    expect(item.plan.steps[2]!.dependsOn).toEqual(['step1', 'step2']);
    await f.work.tick(); await f.work.tick();
    expect(f.prompts).toHaveLength(0);
    const preview = () => f.cards.filter(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    const confirmCards = preview();
    expect(confirmCards).toHaveLength(1);
    // 卡头必须说「待确认」并按等待人的样式渲染，不能顶着「执行中」和转圈图标。
    expect(confirmCards[0]!.input).toMatchObject({ statusLabel: '待确认', awaitingHuman: true });
    // 重放同一条命令（同一 messageId → 同一目标）不得再推一张一样的卡。
    await f.workbench.command(item.parentSessionId, 'plan 调研可行方案；核查风险与反例', message('om_plan', ''), f.config);
    expect(preview()).toHaveLength(1);
    const value = confirmCards[0]!.input.elements.find((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm').behaviors[0].value;
    expect((await f.coordinator.handleAction(value, 'ou_alice', { messageId: confirmCards[0]!.messageId, chatId: 'oc_group' })).type).toBe('success');
    // 两个分头步骤共用工作区：确认后逐轮各开始一步。
    await f.work.tick(); await f.settle();
    expect(f.prompts).toHaveLength(1);
    await f.work.tick(); await f.settle();
    expect(f.prompts).toHaveLength(2);
    expect(new Set(f.prompts.map(value => value.sessionId)).size).toBe(2);
    await expect(f.workbench.command(item.parentSessionId, `plan 只有一步`, message('om_plan_bad', ''), f.config)).rejects.toMatchObject({ code: 'WORK_ITEM_PLAN_STEPS_REQUIRED' });
    // 超长分段要给出可读报错，而不是把 zod 的校验 JSON 贴到卡上。
    await expect(f.workbench.command(item.parentSessionId, `plan ${'很'.repeat(30_001)}；第二步`, message('om_plan_long', ''), f.config)).rejects.toMatchObject({ code: 'WORK_ITEM_PLAN_STEP_TOO_LONG' });
  });

  it('私聊待我处理能定位本人原工作项卡，但不能在看板上确认', async () => {
    const f = await fixture('held');
    await f.coordinator.handle(message('om_work_plan', '/work plan 调研方案；核查风险'), f.config);
    const work = await f.item();
    const original = f.cards.find(card => card.input.elements?.some((element: any) =>
      element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'))!;
    expect(work.status).toBe('awaiting_confirmation');
    const getMessageLink = vi.fn(async (id: string) => `https://applink.feishu.cn/example/${id}`);
    Object.assign(f.client, {
      listChatMembers: async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false }),
      getMessage: async (id: string) => ({
        messageId: id, chatId: 'oc_group', threadId: 'omt_topic', messageType: 'interactive',
        sender: { type: 'app', id: f.config.appId }, deleted: false
      }),
      getMessageLink
    });
    await f.coordinator.handle({
      ...message('om_work_dashboard', '/tasks'), chatId: 'oc_private', chatType: 'p2p',
      threadId: undefined, rootId: undefined, mentions: []
    }, f.config);
    const card = f.cards.find(card => card.input.taskId === 'om_work_dashboard')!;
    const source = { messageId: card.messageId, chatId: 'oc_private' };
    const view = { dutydeck_task_dashboard: 'page', view: 'pending', page: 1 };
    expect((await f.coordinator.handleAction(view, 'ou_alice', source)).type).toBe('success');
    await vi.waitFor(() => expect(JSON.stringify(f.client.update.mock.calls.at(-1)?.[0].elements)).toContain('工作项待确认'));
    const pending = f.client.update.mock.calls.at(-1)![0].elements;
    const origin = pending.flatMap((element: any) => element.behaviors ?? [])
      .find((behavior: any) => behavior.value?.dutydeck_task_dashboard === 'open')?.value;
    expect(origin).toBeDefined();
    expect(JSON.stringify(pending)).toContain('工作项待确认');
    expect(JSON.stringify(pending)).not.toContain('dutydeck_work_item');
    expect((await f.coordinator.handleAction(origin, 'ou_alice', source)).type).toBe('success');
    await vi.waitFor(() => expect(getMessageLink).toHaveBeenCalledTimes(1));
    expect(getMessageLink).toHaveBeenCalledExactlyOnceWith(original.messageId);
    await vi.waitFor(() => expect(JSON.stringify(f.client.update.mock.calls.at(-1)?.[0].elements)).toContain('[打开原请求卡片]'));
    expect((await f.item()).status).toBe('awaiting_confirmation');
    expect(f.prompts).toHaveLength(0);
  });

  it('待确认修订：目标照常执行，卡片按内容摘要推送，文字确认必须带当前摘要，旧卡按钮在内容被替换后失效', async () => {
    const f = await fixture('held');
    await f.coordinator.handle(message('om_plan', '/work plan 调研可行方案；核查风险与反例'), f.config);
    const parent = (await f.parent()).id;
    let item = await f.item();
    item = await f.work.confirm(parent, item.id, item.revision, 'ou_alice');
    await f.work.tick();
    await vi.waitFor(async () => expect((await f.item()).steps.some(step => step.status === 'running')).toBe(true));
    item = await f.item();
    const revisedPlan = (instruction: string) => ({ ...item.plan, steps: item.plan.steps.map(step => step.id === 'report' ? { ...step, instruction } : step) });
    item = await f.work.revise(parent, item.id, { expectedRevision: item.revision, plan: revisedPlan('汇总时附上反例清单'), reason: '用户要求反例' }, 'ou_alice', 'agent');
    expect(item.status).toBe('running');
    const first = item.pendingRevision!;
    const revisionCards = () => f.cards.filter(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.revision_digest));
    await f.work.tick();
    await vi.waitFor(() => expect(revisionCards()).toHaveLength(1));
    const button = (card: { input: any }) => card.input.elements.find((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm' && element.behaviors[0].value.revision_digest).behaviors[0].value;
    expect(button(revisionCards()[0]!).revision_digest).toBe(first.digest);
    // 文字确认不带摘要、摘要对不上或不足 12 位：拒绝，计划不变；报错不回显当前摘要，只让人去看最新卡片。
    const bare = await f.workbench.command(parent, `confirm ${item.id}`, message('om_confirm_bare', ''), f.config).then(() => undefined, (error: RuntimeError) => error);
    expect(bare).toMatchObject({ code: 'WORK_ITEM_REVISION_CONFIRM_MISMATCH', message: expect.stringContaining('用卡片上的命令确认') });
    expect(bare!.message).not.toContain(first.digest.slice(0, 8));
    await expect(f.workbench.command(parent, `confirm ${item.id} 000000000000`, message('om_confirm_wrong', ''), f.config)).rejects.toMatchObject({ code: 'WORK_ITEM_REVISION_CONFIRM_MISMATCH' });
    await expect(f.workbench.command(parent, `confirm ${item.id} ${first.digest.slice(0, 8)}`, message('om_confirm_short', ''), f.config)).rejects.toMatchObject({ code: 'WORK_ITEM_REVISION_CONFIRM_MISMATCH' });
    // Agent 用同一版本号替换修订内容：摘要变化，推出新卡。
    item = await f.work.revise(parent, item.id, { expectedRevision: (await f.item()).revision, plan: revisedPlan('汇总时只列已核实的反例'), reason: '用户要求反例' }, 'ou_alice', 'agent');
    const second = item.pendingRevision!;
    expect(second.version).toBe(first.version);
    expect(second.digest).not.toBe(first.digest);
    await f.work.tick();
    await vi.waitFor(() => expect(revisionCards()).toHaveLength(2));
    // 旧卡按钮绑定旧摘要：点击只刷新，不确认替换后的内容；旧摘要的文字确认同样被拒。
    const stale = await f.coordinator.handleAction(button(revisionCards()[0]!), 'ou_alice', { messageId: revisionCards()[0]!.messageId, chatId: 'oc_group' });
    expect(stale.type).toBe('success');
    expect((await f.item()).pendingRevision?.digest).toBe(second.digest);
    await expect(f.workbench.command(parent, `confirm ${item.id} ${first.digest.slice(0, 12)}`, message('om_confirm_old', ''), f.config)).rejects.toMatchObject({ code: 'WORK_ITEM_REVISION_CONFIRM_MISMATCH' });
    expect((await f.item()).planVersion).toBe(1);
    // 卡片给 12 位，更长的前缀同样接受。
    await f.workbench.command(parent, `confirm ${item.id} ${second.digest.slice(0, 20)}`, message('om_confirm_ok', ''), f.config);
    const confirmed = await f.item();
    expect(confirmed).toMatchObject({ planVersion: 2, status: 'running' });
    expect(confirmed.pendingRevision).toBeUndefined();
    expect(confirmed.plan.steps.find(step => step.id === 'report')!.instruction).toBe('汇总时只列已核实的反例');
    for (const release of f.releases.values()) release();
  });

  it('首次确认的文字命令要带计划摘要；Agent 改了未确认的计划后重新推确认卡，旧摘要失效', async () => {
    const f = await fixture();
    await f.coordinator.handle(message('om_plan', '/work plan 调研可行方案；核查风险与反例'), f.config);
    const parent = (await f.parent()).id;
    let item = await f.item();
    const confirmCards = () => f.cards.filter(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    expect(confirmCards()).toHaveLength(1);
    const seen = workPlanDigest(item.plan).slice(0, 12);
    expect(JSON.stringify(confirmCards()[0]!.input.elements)).toContain(`/work confirm ${item.id} ${seen}`);
    await expect(f.workbench.command(parent, `confirm ${item.id}`, message('om_confirm_bare', ''), f.config)).rejects.toMatchObject({ code: 'WORK_ITEM_REVISION_CONFIRM_MISMATCH' });
    item = await f.work.revise(parent, item.id, { expectedRevision: item.revision, plan: { ...item.plan, steps: item.plan.steps.map(step => step.id === 'step1' ? { ...step, instruction: 'Agent 改过的调研范围' } : step) } }, 'ou_alice', 'agent');
    expect(item).toMatchObject({ status: 'awaiting_confirmation', planVersion: 2 });
    await f.work.tick();
    await vi.waitFor(() => expect(confirmCards()).toHaveLength(2));
    expect(JSON.stringify(confirmCards()[1]!.input.elements)).toContain('Agent 改过的调研范围');
    await expect(f.workbench.command(parent, `confirm ${item.id} ${seen}`, message('om_confirm_old', ''), f.config)).rejects.toMatchObject({ code: 'WORK_ITEM_REVISION_CONFIRM_MISMATCH' });
    expect((await f.item()).status).toBe('awaiting_confirmation');
    await f.workbench.command(parent, `confirm ${item.id} ${workPlanDigest(item.plan).slice(0, 12)}`, message('om_confirm_new', ''), f.config);
    expect(await f.item()).toMatchObject({ status: 'running', planVersion: 2 });
  });

  it('待确认卡只出一张：通知侧与命令侧抢同一条剧集键，抢到的才发', async () => {
    const f = await fixture();
    const confirmCards = () => f.cards.filter(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    await f.coordinator.handle(message('om_plan', '/work plan 调研可行方案；核查风险'), f.config);
    const parent = (await f.parent()).id;
    expect(confirmCards()).toHaveLength(1);
    await f.workbench.recordOrigin(parent, 'om_race', message('om_race', '/work plan 另起一个；再核查'), f.config);
    const item = await f.work.create(parent, { goal: '另起一个；再核查', plan: composeWorkPlan(['另起一个', '再核查'], ['alpha', 'beta']), idempotencyKey: 'om_race' }, 'ou_alice', true);
    expect(item.status).toBe('awaiting_confirmation');
    // 1 秒心跳与命令侧并发落在同一条剧集上：两侧都必须用 CAS 抢键，群里只能出现一张卡。
    await Promise.all([f.workbench.notify(item, 'ou_alice'), f.workbench.notify(item, 'ou_alice')]);
    expect(confirmCards()).toHaveLength(2);
  });

  it('发送失败不把待确认闸门静默丢掉：退避到期后补发一张，已发出的不再重发', async () => {
    const f = await fixture();
    const confirmCards = () => f.cards.filter(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    await f.coordinator.handle(message('om_plan', '/work plan 调研可行方案；核查风险'), f.config);
    const parent = (await f.parent()).id;
    const before = confirmCards().length;
    await f.workbench.recordOrigin(parent, 'om_retry', message('om_retry', '/work plan 补发用例；再核查'), f.config);
    const item = await f.work.create(parent, { goal: '补发用例；再核查', plan: composeWorkPlan(['补发用例', '再核查'], ['alpha', 'beta']), idempotencyKey: 'om_retry' }, 'ou_alice', true);
    const key = `workbench.notice.${item.id}.${workNoticeFingerprint(item, [])}`;

    // 一次瞬时发送失败：回复和它的兜底发送都打不通。
    const [reply, send] = [f.client.reply, f.client.send];
    f.client.reply = vi.fn(async () => { throw new Error('feishu unavailable'); }) as any;
    f.client.send = vi.fn(async () => { throw new Error('feishu unavailable'); }) as any;
    await expect(f.workbench.notify(item, 'ou_alice')).rejects.toThrow();
    Object.assign(f.client, { reply, send });
    expect(confirmCards()).toHaveLength(before);

    // 键被置回可重试，并且带退避：1 秒心跳不会把一次失败放大成每秒一次的飞书请求。
    const failed = await f.repos.config.get(key);
    expect(failed).toMatch(/^failed:1:\d+$/);
    expect(Number(failed!.split(':')[2])).toBeGreaterThan(Date.now() + 1_000);

    // 退避未到期时重入只原位 PATCH，不补卡。
    await f.workbench.notify(item, 'ou_alice');
    expect(confirmCards()).toHaveLength(before);

    // 退避到期后的下一轮心跳把这张待确认卡补出来——闸门不会因为一次失败就消失。
    await f.repos.config.set(key, 'failed:1:0');
    await f.workbench.notify(item, 'ou_alice');
    expect(confirmCards()).toHaveLength(before + 1);

    // 已经发出去的卡是终态，后续心跳只 PATCH，不会再发一遍。
    expect(await f.repos.config.get(key)).toBe('sent');
    await f.workbench.notify(item, 'ou_alice');
    await f.workbench.notify(item, 'ou_alice');
    expect(confirmCards()).toHaveLength(before + 1);
  });

  it('命令侧与通知侧共用同一把锁：/work plan 发送失败后由心跳补发，不重复也不丢', async () => {
    const f = await fixture();
    const confirmCards = () => f.cards.filter(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    await f.coordinator.handle(message('om_plan', '/work plan 调研可行方案；核查风险'), f.config);
    const parent = (await f.parent()).id;
    const before = confirmCards().length;

    const [reply, send] = [f.client.reply, f.client.send];
    f.client.reply = vi.fn(async () => { throw new Error('feishu unavailable'); }) as any;
    f.client.send = vi.fn(async () => { throw new Error('feishu unavailable'); }) as any;
    await expect(f.workbench.command(parent, 'plan 命令侧补发；再核查', message('om_plan_fail', ''), f.config)).rejects.toThrow();
    Object.assign(f.client, { reply, send });
    expect(confirmCards()).toHaveLength(before);

    const item = (await f.work.listBySession(parent, 'ou_alice')).find(value => value.title.startsWith('命令侧补发'))!;
    // 计划已落库停在待确认，卡却没发出去——命令侧必须把键置回可重试，否则闸门就此静默消失。
    expect(item.status).toBe('awaiting_confirmation');
    const key = `workbench.notice.${item.id}.${workNoticeFingerprint(item, [])}`;
    expect(await f.repos.config.get(key)).toMatch(/^failed:1:\d+$/);

    await f.repos.config.set(key, 'failed:1:0');
    await f.workbench.notify(item, 'ou_alice');
    expect(confirmCards()).toHaveLength(before + 1);
    // 补发之后命令重放也不会再推一张：两侧看的是同一把锁的同一个终态。
    await f.workbench.command(parent, 'plan 命令侧补发；再核查', message('om_plan_fail', ''), f.config);
    expect(confirmCards()).toHaveLength(before + 1);
  });

  it('持有者发送耗时超过租约时仍只留下一张待确认卡：两条路径用同一个幂等键', async () => {
    const f = await fixture();
    const confirmCards = () => f.cards.filter(card => card.input.elements?.some((element: any) => element.behaviors?.[0]?.value?.dutydeck_work_item === 'confirm'));
    await f.coordinator.handle(message('om_plan', '/work plan 调研可行方案；核查风险'), f.config);
    const parent = (await f.parent()).id;
    const before = confirmCards().length;

    // 飞书按 uuid 收拢重复发送：同一个幂等键只产生一条消息。
    const byIdempotencyKey = new Map<string, { messageId: string }>();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let firstSend = true;
    const deliver = async (input: any) => {
      // 第一次发送撞上频控退避，耗时超过租约。
      if (firstSend) { firstSend = false; await held; }
      const existing = byIdempotencyKey.get(input.idempotencyKey);
      if (existing) return existing;
      const result = { messageId: `om_dedup_${byIdempotencyKey.size + 1}` };
      byIdempotencyKey.set(input.idempotencyKey, result);
      f.cards.push({ messageId: result.messageId, input });
      return result;
    };
    Object.assign(f.client, { reply: vi.fn(deliver), send: vi.fn(deliver) });

    const running = f.workbench.command(parent, 'plan 长发送；再核查', message('om_hold', ''), f.config);
    const item = await vi.waitFor(async () => {
      const found = (await f.work.listBySession(parent, 'ou_alice')).find(value => value.title.startsWith('长发送'));
      expect(found).toBeDefined();
      return found!;
    });
    const key = `workbench.notice.${item.id}.${workNoticeFingerprint(item, [])}`;
    await vi.waitFor(async () => expect(await f.repos.config.get(key)).toMatch(/^sending:1:\d+$/));

    // 租约到期，但持有者还卡在发送里：心跳这一侧会合法地抢到锁，再发一次。
    await f.repos.config.set(key, 'sending:1:0');
    await f.workbench.notify(item, 'ou_alice');
    release();
    await running;

    // 两次发送用的是同一个幂等键，飞书把第二次收拢掉，群里仍然只有一张。
    expect(confirmCards()).toHaveLength(before + 1);
    expect(byIdempotencyKey.size).toBe(1);
  });

  it('HTTP 也能确认待确认的计划，确认前 REST 层不会启动任何步骤', async () => {
    const f = await fixture();
    await f.coordinator.handle(message('om_rest', '/work plan 先调研；再核查'), f.config);
    const parent = await f.parent();
    const item = await f.item();
    expect(item.status).toBe('awaiting_confirmation');
    const stale = await f.app.inject({ method: 'POST', url: `/api/sessions/${parent.id}/work-items/${item.id}/confirm`, payload: { expectedRevision: item.revision + 3 } });
    expect(stale.statusCode).toBe(409);
    await f.work.tick(); expect(f.prompts).toHaveLength(0);
    const confirmed = await f.app.inject({ method: 'POST', url: `/api/sessions/${parent.id}/work-items/${item.id}/confirm`, payload: { expectedRevision: item.revision } });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().status).toBe('running');
  });

  it('sends native permission requests to the main topic and rejects copied cards, wrong owners and duplicate decisions', async () => {
    const f = await fixture('permission');
    await f.coordinator.handle(message('om_goal', '/work research 比较'), f.config);
    await f.work.tick();
    await vi.waitFor(async () => expect((await f.interactions.list((await f.parent()).id, (await f.item()).id, 'ou_alice')).length).toBe(1));
    // 同目录的第二步不预先排队：第一步等审批期间只有它一个子任务。
    expect((await f.childTasks()).map(task => task.status)).toEqual(['running']);
    expect((await f.item()).steps[1]!.attempts).toHaveLength(0);
    expect(f.prompts).toHaveLength(1);
    await f.work.tick();
    await vi.waitFor(() => expect(f.cards.some(card => card.input.elements?.some((value: any) => value.behaviors?.[0]?.value?.answer === 'approve'))).toBe(true));
    const card = f.cards.find(card => card.input.elements?.some((value: any) => value.behaviors?.[0]?.value?.answer === 'approve'))!;
    expect(card, 'pending child permission must proactively appear in the original topic').toBeDefined();
    const action = card.input.elements.find((value: any) => value.behaviors?.[0]?.value?.answer === 'approve').behaviors[0].value;
    expect((await f.coordinator.handleAction(action, 'ou_alice', { messageId: card.messageId, chatId: 'oc_other' })).type).toBe('error');
    expect((await f.coordinator.handleAction(action, 'ou_bob', { messageId: card.messageId, chatId: 'oc_group' })).type).toBe('error');
    expect(f.permissionCalls).not.toHaveBeenCalled();
    expect((await f.coordinator.handleAction(action, 'ou_alice', { messageId: card.messageId, chatId: 'oc_group' })).type).toBe('success');
    expect(f.permissionCalls).toHaveBeenCalledTimes(1);
    // 批准后第一步跑完，下一轮调度才开始第二步。
    await vi.waitFor(async () => expect((await f.childTasks()).map(task => task.status)).toEqual(['completed']));
    await f.work.tick();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
    // 旧版卡片只刷新；使用当前卡片版本重放旧请求，仍须在权限层拒绝重复决定。
    const refreshed = await f.repos.channelMappings.get(`lark-work-card:${f.config.appId}`, card.messageId);
    const replay = { ...action, revision: JSON.parse(refreshed!.extra!).revision };
    expect((await f.coordinator.handleAction(replay, 'ou_alice', { messageId: card.messageId, chatId: 'oc_group' })).type).toBe('error');
    expect(f.permissionCalls).toHaveBeenCalledTimes(1);
    const item = await f.item();
    await vi.waitFor(async () => expect((await f.interactions.list(item.parentSessionId, item.id, 'ou_alice')).map(request => request.sessionId)).toEqual([f.prompts[1]!.sessionId]));
  });

  const approveCards = (f: Awaited<ReturnType<typeof fixture>>) => f.cards.filter(card => card.input.elements?.some((value: any) => value.behaviors?.[0]?.value?.answer === 'approve'));
  const approveFirst = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await f.coordinator.handle(message('om_goal', '/work research 比较'), f.config);
    await f.work.tick();
    const item = await f.item();
    await vi.waitFor(async () => expect((await f.interactions.list(item.parentSessionId, item.id, 'ou_alice')).length).toBe(1));
    await f.work.tick();
    await vi.waitFor(() => expect(approveCards(f)).toHaveLength(1));
    const request = (await f.interactions.list(item.parentSessionId, item.id, 'ou_alice'))[0]!;
    const card = approveCards(f)[0]!;
    // 走真实的按钮回调：回调会在后台原位刷新被点的卡，等它刷完再继续。
    const action = card.input.elements.find((value: any) => value.behaviors?.[0]?.value?.answer === 'approve').behaviors[0].value;
    const updates = f.client.update.mock.calls.length;
    expect((await f.coordinator.handleAction(action, 'ou_alice', { messageId: card.messageId, chatId: 'oc_group' })).type).toBe('success');
    await vi.waitFor(() => expect(f.client.update.mock.calls.slice(updates).some(([input]: any[]) => input.messageId === card.messageId)).toBe(true));
    return { item, request, card };
  };
  const nextRequest = async (f: Awaited<ReturnType<typeof fixture>>, item: WorkItem, previous: WorkItemRequest) => {
    let next!: WorkItemRequest;
    await vi.waitFor(async () => {
      next = (await f.interactions.list(item.parentSessionId, item.id, 'ou_alice'))[0]!;
      expect(next?.requestId).toBeDefined();
      expect(next.requestId).not.toBe(previous.requestId);
    });
    return next;
  };
  const idle = (f: Awaited<ReturnType<typeof fixture>>) => vi.waitFor(() => expect((f.work as any).effects.size).toBe(0));

  it('updates the same card in place when a step asks for another tool approval', async () => {
    const f = await fixture('permissions');
    const { item, request, card } = await approveFirst(f);
    const next = await nextRequest(f, item, request);
    expect(next.stepId).toBe(request.stepId);
    await f.work.tick(); await idle(f);
    expect(approveCards(f)).toHaveLength(1);
    const patch = f.client.update.mock.calls.map(([input]: any[]) => input).filter((input: any) => input.messageId === card.messageId).at(-1);
    expect(JSON.stringify(patch)).toContain('写入第二个文件');
    expect(JSON.stringify(patch)).toContain(next.requestId);
    // 交付卡不带授权，这条记录随之删掉，完成的目标不会一直留在内存里。
    await f.workbench.deliver(await f.item());
    expect((f.workbench as any).permissionCards.has(item.id)).toBe(false);
  });

  it('still posts the first approval card after a failed send even if a heartbeat updated an older card meanwhile', async () => {
    const f = await fixture('permission');
    await f.coordinator.handle(message('om_goal', '/work research 比较'), f.config);
    await f.work.tick();
    const item = await f.item();
    await vi.waitFor(async () => expect((await f.interactions.list(item.parentSessionId, item.id, 'ou_alice')).length).toBe(1));
    const current = await f.item();
    const key = `workbench.notice.${item.id}.${workNoticeFingerprint(current, await f.interactions.list(item.parentSessionId, item.id, 'ou_alice'))}`;
    expect(approveCards(f)).toHaveLength(0);

    const [reply, send] = [f.client.reply, f.client.send];
    f.client.reply = vi.fn(async () => { throw new Error('feishu unavailable'); }) as any;
    f.client.send = vi.fn(async () => { throw new Error('feishu unavailable'); }) as any;
    await expect(f.workbench.notify(current, 'ou_alice')).rejects.toThrow();
    Object.assign(f.client, { reply, send });
    expect(await f.repos.config.get(key)).toMatch(/^failed:1:\d+$/);

    // 退避期间的心跳只原位更新目标原来那张卡，把授权按钮画上去，不推新卡。
    const updates = f.client.update.mock.calls.length;
    await f.workbench.notify(current, 'ou_alice');
    expect(f.client.update.mock.calls.length).toBeGreaterThan(updates);
    expect(approveCards(f)).toHaveLength(0);

    // 退避到期：这条授权还没推送过，要补推一张新卡提醒，不能算成只更新了旧卡。
    await f.repos.config.set(key, 'failed:1:0');
    await f.workbench.notify(current, 'ou_alice');
    expect(approveCards(f)).toHaveLength(1);
    expect(await f.repos.config.get(key)).toBe('sent');
  });

  it('posts a new card for the next tool approval when the first card can no longer be updated', async () => {
    const f = await fixture('permissions');
    const { item, request, card } = await approveFirst(f);
    (f.workbench as any).unupdatableCards.add(card.messageId);
    await nextRequest(f, item, request);
    await f.work.tick();
    await vi.waitFor(() => expect(approveCards(f)).toHaveLength(2));
    expect(JSON.stringify(approveCards(f)[1]!.input)).toContain('写入第二个文件');
  });

  it('still posts a new card for a tool approval from another step and for a question', async () => {
    const f = await fixture('permission');
    const { item, request } = await approveFirst(f);
    await vi.waitFor(async () => expect((await f.childTasks()).map(task => task.status)).toEqual(['completed']));
    await f.work.tick();
    const next = await nextRequest(f, item, request);
    expect(next.stepId).not.toBe(request.stepId);
    await f.work.tick();
    await vi.waitFor(() => expect(approveCards(f)).toHaveLength(2));
    // 同一步骤在授权之外又来一条提问：仍单独推一张卡。
    void f.broker.register({ sessionId: next.sessionId, question: '用哪个文件？' }).catch(() => undefined);
    await f.work.tick();
    await vi.waitFor(() => expect(f.cards.filter(card => JSON.stringify(card.input).includes('用哪个文件？'))).toHaveLength(1));
    expect(approveCards(f)).toHaveLength(3);
  });

  it('rechecks approval permission after a native request has already arrived', async () => {
    const f = await fixture('permission');
    await f.coordinator.handle(message('om_goal', '/work research 比较'), f.config);
    await f.work.tick();
    const item = await f.item();
    await vi.waitFor(async () => expect((await f.interactions.list(item.parentSessionId, item.id, 'ou_alice')).length).toBe(1));
    expect((await f.childTasks()).map(task => task.status)).toEqual(['running']);
    expect((await f.item()).steps[1]!.attempts).toHaveLength(0);
    const request = (await f.interactions.list(item.parentSessionId, item.id, 'ou_alice'))[0]!;
    f.approval.mockResolvedValue(false);
    const { sessionId: _session, text: _text, operation: _operation, ...input } = request;
    await expect(f.interactions.respond(item.parentSessionId, item.id, { ...input, answer: 'approve' }, 'ou_alice')).rejects.toMatchObject({ statusCode: 403 });
    expect(f.permissionCalls).not.toHaveBeenCalled();
    await f.interactions.respond(item.parentSessionId, item.id, { ...input, answer: 'reject' }, 'ou_alice');
    expect(f.permissionCalls).toHaveBeenCalledWith(`permit_${request.sessionId}`, false);
    await vi.waitFor(async () => expect((await f.childTasks()).map(task => task.status)).toEqual(['completed']));
    await f.work.tick();
    await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
    await vi.waitFor(async () => expect((await f.interactions.list(item.parentSessionId, item.id, 'ou_alice')).map(next => next.sessionId)).toEqual([f.prompts[1]!.sessionId]));
  });

  it('keeps legacy relay answers closed for managed children and rejects answers after cancellation', async () => {
    const f = await fixture('held');
    await f.coordinator.handle(message('om_goal', '/work research 比较'), f.config);
    await f.work.tick();
    const item = await f.item();
    const attempt = item.steps[0]!.attempts[0]!;
    const pending = f.broker.register({ sessionId: attempt.sessionId!, question: '继续吗？' });
    await vi.waitFor(() => expect(f.broker.listPending(attempt.sessionId!)).toHaveLength(1));
    const request = (await f.interactions.list(item.parentSessionId, item.id, 'ou_alice'))[0]!;
    const url = `/api/relay/sessions/${attempt.sessionId}/asks`;
    expect((await f.app.inject({ method: 'GET', url })).statusCode).toBe(403);
    expect((await f.app.inject({ method: 'POST', url: `${url}/${request.requestId}/answer`, payload: { answer: 'yes' } })).statusCode).toBe(403);
    expect(f.broker.listPending(attempt.sessionId!)).toHaveLength(1);
    await f.work.cancel(item.parentSessionId, item.id, item.revision, 'ou_alice');
    const { sessionId: _session, text: _text, operation: _operation, ...input } = request;
    await expect(f.interactions.respond(item.parentSessionId, item.id, { ...input, answer: 'yes' }, 'ou_alice')).rejects.toMatchObject({ statusCode: 409 });
    f.broker.close(); await pending;
  });

  it('shows a terminal in Feishu and accepts only human input for the current active task', async () => {
    const f = await fixture('terminal');
    await f.coordinator.handle(message('om_goal', '/work research 比较'), f.config);
    await f.work.tick();
    const item = await f.item();
    f.approval.mockResolvedValue(false);
    await expect(f.interactions.terminal(item.parentSessionId, item.id, 'research', 'ou_alice')).rejects.toMatchObject({ statusCode: 403 });
    f.approval.mockResolvedValue(true);
    const view = await f.interactions.terminal(item.parentSessionId, item.id, 'research', 'ou_alice');
    expect(view.screen).toBe('Allow tool? [y/n]');
    await f.workbench.command(item.parentSessionId, `terminal ${item.id} research`, message('om_terminal', ''), f.config);
    expect(JSON.stringify(f.cards.at(-1))).toContain(`/work input ${item.id} research ${view.taskId}`);
    const secret = 'sk-' + 'x'.repeat(32);
    f.terminalScreen.data = `export OPENAI_API_KEY=${secret}\n<at id=all></at> **bold** \`\`\` tail`;
    await f.workbench.command(item.parentSessionId, `terminal ${item.id} research`, message('om_terminal_secret', ''), f.config);
    const screenCard = JSON.stringify(f.cards.at(-1));
    expect(screenCard).not.toContain(secret);
    expect(screenCard).toContain('[REDACTED]');
    expect(screenCard).toContain('```text');
    expect(screenCard).not.toMatch(/<\s*\/?\s*at\b/iu);
    expect(screenCard).toContain(`/work input ${item.id} research ${view.taskId}`);
    await expect(f.interactions.terminalInput(item.parentSessionId, item.id, { stepId: 'research', taskId: 'old', text: 'y' }, 'ou_alice')).rejects.toMatchObject({ statusCode: 409 });
    f.approval.mockResolvedValue(false);
    await expect(f.interactions.terminalInput(item.parentSessionId, item.id, { stepId: 'research', taskId: view.taskId, text: 'y' }, 'ou_alice')).rejects.toMatchObject({ statusCode: 403 });
    expect(f.terminalWrites).not.toHaveBeenCalled();
    f.approval.mockResolvedValue(true);
    await f.workbench.command(item.parentSessionId, `input ${item.id} research ${view.taskId} y`, message('om_input', ''), f.config);
    expect(f.terminalWrites).toHaveBeenCalledWith('y\r');
    await f.work.cancel(item.parentSessionId, item.id, item.revision, 'ou_alice');
    await expect(f.interactions.terminalInput(item.parentSessionId, item.id, { stepId: 'research', taskId: view.taskId, key: 'enter' }, 'ou_alice')).rejects.toMatchObject({ statusCode: 409 });
    expect(f.terminalWrites).toHaveBeenCalledTimes(1);
  });

  it('does not persist a late Feishu response after the workbench is closed', async () => {
    const f = await fixture();
    await f.coordinator.handle(message('om_goal', '/work research 比较'), f.config);
    const item = await f.item();
    let release!: (value: { messageId: string }) => void;
    f.client.reply.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const delivery = f.workbench.deliver(item);
    const rejection = expect(delivery).rejects.toMatchObject({ code: 'WORKBENCH_CLOSED' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    f.workbench.close();
    const save = vi.spyOn(f.repos.channelMappings, 'save');
    const set = vi.spyOn(f.repos.config, 'set');
    release({ messageId: 'om_late' });
    await rejection;
    expect(save).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
  });

  it('requires both the scoped session credential and the current instruction credential for natural-language tool use', async () => {
    const f = await fixture('held');
    await f.coordinator.handle(message('om_parent', '为这个目标安排独立研究'), f.config);
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    const parent = await f.parent();
    const active = f.runtime.getActiveTaskContext(parent.id)!;
    // The first card is durable before dispatch; the receipt can lag the CLI tool call.
    for (const mapping of await f.repos.channelMappings.list(`lark-card:${f.config.appId}`)) {
      const saved = JSON.parse(mapping.extra!); delete saved.runtime_task_id;
      await f.repos.channelMappings.save({ ...mapping, extra: JSON.stringify(saved) });
    }
    const env = f.capabilities.environmentFor(parent);
    const turn = f.capabilities.workbenchTurnToken(parent.id, active.taskId, active.attemptId!);
    expect(f.prompts[0]!.prompt).toContain('dutydeck agent work');
    expect(f.prompts[0]!.prompt).toContain(turn);
    const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
      const response = await f.app.inject({ method: init?.method as any ?? 'GET', url: new URL(String(url)).pathname, headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body ? { payload: String(init.body) } : {}) });
      return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
    };
    const path = join(f.directory, 'plan.json');
    await writeFile(path, JSON.stringify({ goal: '独立目标', plan: researchWorkPlan(['alpha', 'beta']), idempotencyKey: 'delegation' }));
    await expect(runWorkCommand('create', [], { file: path, turn: 'old-turn' }, { env, fetcher: fetcher as typeof fetch })).rejects.toMatchObject({ statusCode: 403 });
    const created = await runWorkCommand('create', [], { file: path, turn }, { env, fetcher: fetcher as typeof fetch });
    expect(created).toMatchObject({ status: 'awaiting_confirmation', parentSessionId: parent.id });
    expect(await runWorkCommand('create', [], { file: path, turn }, { env, fetcher: fetcher as typeof fetch })).toMatchObject({ id: created.id });
    // 缺少本轮凭证不能隐式借用当前操作者；没有会话凭证仍被拒。
    const current = await f.app.inject({ method: 'POST', url: '/api/lark/agent-tools/work-items', headers: { authorization: `Bearer ${env.dutydeck_group_tools_token}` }, payload: { goal: 'x', plan: researchWorkPlan(['alpha']), idempotencyKey: 'no-turn' } });
    expect(current.statusCode).toBe(403);
    expect(current.json().error.code).toBe('WORK_ITEM_TURN_EXPIRED');
    const unauthorized = await f.app.inject({ method: 'POST', url: '/api/lark/agent-tools/work-items', payload: { goal: 'x', plan: researchWorkPlan(['alpha']), idempotencyKey: 'no-token' } });
    expect(unauthorized.statusCode).toBe(401);
    f.releases.get(parent.id)!();
    await vi.waitFor(() => expect(f.runtime.getActiveTaskContext(parent.id)).toBeUndefined());
    await expect(runWorkCommand('list', [], { turn }, { env, fetcher: fetcher as typeof fetch })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('prepareDelivery rejects on wrong namespace, wrong App, wrong turn, or missing legacy source when runtime_task_id is missing', async () => {
    const f = await fixture('held');
    await f.coordinator.handle(message('om_delivery_narrow', '测试交付来源绑定的窄拒绝'), f.config);
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    const parent = await f.parent();

    const cards = await f.repos.channelMappings.list(`lark-card:${f.config.appId}`);
    const cardMapping = cards.find(c => c.sessionId === parent.id)!;
    const originalExtra = JSON.parse(cardMapping.extra!);

    // 1. 模拟回执尚未落库（删掉 runtime_task_id）
    // 1a. 错 turn: saved.turn 设为 9999
    await f.repos.channelMappings.save({ ...cardMapping, extra: JSON.stringify({ ...originalExtra, runtime_task_id: undefined, turn: 9999 }) });
    await expect(f.workbench.prepareDelivery(parent.id, 'work_wrong_turn', 'key_wrong_turn')).rejects.toMatchObject({
      code: 'WORK_ITEM_ORIGIN_MISSING'
    });

    // 1b. 错 App: saved.app_id 设为 'cli_other_app'
    await f.repos.channelMappings.save({ ...cardMapping, extra: JSON.stringify({ ...originalExtra, runtime_task_id: undefined, app_id: 'cli_other_app' }) });
    await expect(f.workbench.prepareDelivery(parent.id, 'work_wrong_app', 'key_wrong_app')).rejects.toMatchObject({
      code: 'WORK_ITEM_ORIGIN_MISSING'
    });

    // 1c. 错 namespace: 当前任务接受记录不是 'runtime'
    const getAccepted = f.repos.execution.getAcceptedTask.bind(f.repos.execution);
    const spy = vi.spyOn(f.repos.execution, 'getAcceptedTask').mockImplementation((tid: string) => {
      const real = getAccepted(tid);
      if (!real) return undefined;
      return { ...real, request: real.request ? { ...real.request, namespace: 'work_item' as any } : undefined };
    });
    await f.repos.channelMappings.save({ ...cardMapping, extra: JSON.stringify({ ...originalExtra, runtime_task_id: undefined }) });
    await expect(f.workbench.prepareDelivery(parent.id, 'work_wrong_ns', 'key_wrong_ns')).rejects.toMatchObject({
      code: 'WORK_ITEM_ORIGIN_MISSING'
    });
    spy.mockRestore();

    // 1d. legacy 缺来源：getAcceptedTask 抛 EXECUTION_AUTHORITY_LEGACY
    const legacySpy = vi.spyOn(f.repos.execution, 'getAcceptedTask').mockImplementation(() => {
      throw new RuntimeError('EXECUTION_AUTHORITY_LEGACY', 'Legacy execution authority', 409);
    });
    await expect(f.workbench.prepareDelivery(parent.id, 'work_legacy_missing', 'key_legacy_missing')).rejects.toMatchObject({
      code: 'WORK_ITEM_ORIGIN_MISSING'
    });
    legacySpy.mockRestore();

    // 恢复原卡片映射并放行
    await f.repos.channelMappings.save({ ...cardMapping, extra: JSON.stringify(originalExtra) });
    f.releases.get(parent.id)!();
  });

  it('retains a failed delivery without running Agents again and accepts only the correct wait owner', async () => {
    const f = await fixture();
    await f.coordinator.handle(message('om_home', '/work research 开始'), f.config);
    const parent = await f.parent();
    const first = await f.item();
    await f.work.cancel(parent.id, first.id, first.revision, 'ou_alice');
    const plan: WorkPlan = { title: '需补充资料', outputStepId: 'report', steps: [
      { id: 'input', title: '选择资料', kind: 'wait', instruction: '请提供资料链接', dependsOn: [] },
      { id: 'report', title: '汇总', kind: 'agent', agentId: 'alpha', instruction: '综合两个来源', dependsOn: ['input'] }
    ] };
    await f.workbench.recordOrigin(parent.id, 'waiting', message('om_wait', ''), f.config);
    let waiting = await f.work.create(parent.id, { goal: '根据资料总结', plan, idempotencyKey: 'waiting' }, 'ou_alice', false);
    await f.work.tick(); waiting = await f.work.get(parent.id, waiting.id, 'ou_alice');
    expect(waiting.status).toBe('waiting');
    await expect(f.work.answer(parent.id, waiting.id, 'input', '秘密资料', waiting.revision, 'ou_bob')).rejects.toMatchObject({ code: 'WORK_ITEM_FORBIDDEN' });
    await f.coordinator.handle(message('om_answer', `/work answer ${waiting.id} input https://example.com/source`), f.config);
    await f.work.tick(); await f.settle();
    // 结果不明的失败不再回退为会话内新发，一次投递只调一次 reply（reply 与 send 是同一个 mock）。
    f.client.reply.mockRejectedValueOnce(new Error('transport failure'));
    await f.work.tick();
    await vi.waitFor(async () => expect((await f.work.get(parent.id, waiting.id, 'ou_alice')).delivery.status).toBe('error'));
    const count = f.prompts.length;
    // 同一实例里的真实发送失败按 1 分钟退避后再发。
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      await f.work.tick();
      await vi.waitFor(async () => expect((await f.work.get(parent.id, waiting.id, 'ou_alice')).delivery.status).toBe('delivered'));
    } finally { vi.useRealTimers(); }
    expect(f.prompts).toHaveLength(count);
    expect((await f.work.get(parent.id, waiting.id, 'ou_alice')).output?.text).toBeTruthy();
  });

  // 构造一个含 wait 步骤、首个 tick 后停在 waiting 并已亮屏推卡的目标。
  async function startWaitingWork(f: Awaited<ReturnType<typeof fixture>>) {
    await f.coordinator.handle(message('om_goal', '/work research 开始'), f.config);
    const parentId = (await f.parent()).id;
    const first = (await f.work.listBySession(parentId, 'ou_alice'))[0]!;
    await f.work.cancel(parentId, first.id, first.revision, 'ou_alice');
    const plan: WorkPlan = { title: '需补充资料', outputStepId: 'report', steps: [
      { id: 'input', title: '选择资料', kind: 'wait', instruction: '请提供资料链接', dependsOn: [] },
      { id: 'report', title: '汇总', kind: 'agent', agentId: 'alpha', instruction: '综合两个来源', dependsOn: ['input'] }
    ] };
    await f.workbench.recordOrigin(parentId, 'waiting', message('om_wait', ''), f.config);
    const created = await f.work.create(parentId, { goal: '根据资料总结', plan, idempotencyKey: 'waiting' }, 'ou_alice', false);
    await f.work.tick();
    await vi.waitFor(() => expect(f.cards.some(card => JSON.stringify(card.input).includes('/work answer'))).toBe(true));
    const card = f.cards.find(card => JSON.stringify(card.input).includes('/work answer'))!;
    return { parentId, workId: created.id, card };
  }

  const findButton = (card: { input: any }, operation: string) =>
    card.input.elements.find((element: any) => element.tag === 'button' && element.behaviors?.[0]?.value?.dutydeck_work_item === operation).behaviors[0].value;

  it('N2：wait 步骤出现必推新卡；同一焦点剧集重复 notify 只原位 PATCH 不推新卡', async () => {
    const f = await fixture();
    const { workId, card } = await startWaitingWork(f);
    expect(card.input.elements.some((element: any) => element.tag === 'form' && String(element.name).startsWith('work_answer_'))).toBe(true);
    const mapping = await f.repos.channelMappings.get(`lark-work-card:${f.config.appId}`, card.messageId);
    expect(JSON.parse(mapping!.extra!)).toMatchObject({ workId, chatId: 'oc_group', messageId: card.messageId });
    const answerCards = () => f.cards.filter(candidate => JSON.stringify(candidate.input).includes('/work answer'));
    expect(answerCards()).toHaveLength(1);
    // 第二个 tick 焦点态仍为 waiting：指纹相同，只能 PATCH 已发出的卡。
    await f.work.tick();
    await vi.waitFor(() => expect(f.client.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: card.messageId })));
    expect(answerCards()).toHaveLength(1);
  });

  it('心跳反复 notify：卡面没变不再 PATCH，临时失败后不每秒重试、隔 5 分钟再试', async () => {
    const f = await fixture();
    const { card } = await startWaitingWork(f);
    const { LarkServiceError } = await import('../api/client.js');
    f.client.update.mockImplementation(async () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'rate limited', 502, { upstreamCode: 230020 }); });
    const patches = () => f.client.update.mock.calls.filter(([input]: any[]) => input.messageId === card.messageId).length;
    const idle = () => vi.waitFor(() => expect((f.work as any).effects.size).toBe(0));
    await f.work.tick();
    await vi.waitFor(() => expect(patches()).toBe(1));
    for (let index = 0; index < 3; index++) { await f.work.tick(); await idle(); }
    expect(patches()).toBe(1);
    // 隔 5 分钟再试一次：临时失败能自己恢复。
    vi.setSystemTime(Date.now() + 301_000);
    try { await f.work.tick(); await idle(); } finally { vi.useRealTimers(); }
    expect(patches()).toBe(2);
  });

  it('心跳反复 notify：卡已画好且目标与待决请求都没变时跳过整轮，目标变化后重画，结束后清掉心跳记录', async () => {
    const f = await fixture();
    const { parentId, workId, card } = await startWaitingWork(f);
    const patches = () => f.client.update.mock.calls.filter(([input]: any[]) => input.messageId === card.messageId).length;
    const idle = () => vi.waitFor(() => expect((f.work as any).effects.size).toBe(0));
    await f.work.tick();
    await vi.waitFor(() => expect(patches()).toBe(1));
    await idle();
    const renders = vi.spyOn(f.workbench as any, 'cardInput');
    // 授权会去飞书查群成员：已处理完的心跳不该每秒走一遍。
    const authorizations = vi.spyOn(f.workbench as any, 'authorize');
    for (let index = 0; index < 3; index++) { await f.work.tick(); await idle(); }
    expect(renders).not.toHaveBeenCalled();
    expect(authorizations).not.toHaveBeenCalled();
    expect(patches()).toBe(1);
    // 目标记录换了 revision（这里改标题）：下一轮心跳重新渲染并 PATCH。
    const key = `work_item:${workId}`;
    const stored = JSON.parse((await f.repos.config.get(key))!);
    stored.item.revision++;
    stored.item.title = '需补充资料（已改名）';
    await f.repos.config.set(key, JSON.stringify(stored));
    await f.work.tick(); await idle();
    expect(renders).toHaveBeenCalled();
    expect(patches()).toBe(2);
    expect(JSON.stringify(f.client.update.mock.calls.at(-1))).toContain('需补充资料（已改名）');
    expect((f.workbench as any).patchedContent.has(workId)).toBe(true);
    expect((f.workbench as any).settledNotices.has(workId)).toBe(true);
    // 目标结束：两份心跳记录都删掉，不随目标数量一直增长。
    const current = await f.work.get(parentId, workId, 'ou_alice');
    const cancelled = await f.work.cancel(parentId, workId, current.revision, 'ou_alice');
    await f.workbench.notify(cancelled, 'ou_alice');
    expect((f.workbench as any).patchedContent.has(workId)).toBe(false);
    expect((f.workbench as any).settledNotices.has(workId)).toBe(false);
  });

  it('心跳 PATCH 遇到永久不可更新错误（230031）：只试一次，之后不再 PATCH 也不发新卡', async () => {
    const f = await fixture();
    const { card } = await startWaitingWork(f);
    const { LarkServiceError } = await import('../api/client.js');
    f.client.update.mockImplementation(async () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message update expired', 502, { upstreamCode: 230031 }); });
    const patches = () => f.client.update.mock.calls.filter(([input]: any[]) => input.messageId === card.messageId).length;
    const idle = () => vi.waitFor(() => expect((f.work as any).effects.size).toBe(0));
    const sent = f.cards.length;
    await f.work.tick();
    await vi.waitFor(() => expect(patches()).toBe(1));
    // 跨过 5 分钟重试间隔多次：永久错误不该再被重试。
    for (let index = 0; index < 3; index++) {
      vi.setSystemTime(Date.now() + (index + 1) * 301_000);
      try { await f.work.tick(); await idle(); } finally { vi.useRealTimers(); }
    }
    expect(patches()).toBe(1);
    expect(f.cards).toHaveLength(sent);
  });

  it('按钮回调 PATCH 过的卡，下一次心跳按当前内容再画一次', async () => {
    const f = await fixture();
    const { card } = await startWaitingWork(f);
    const patches = () => f.client.update.mock.calls.filter(([input]: any[]) => input.messageId === card.messageId).length;
    const idle = () => vi.waitFor(() => expect((f.work as any).effects.size).toBe(0));
    await f.work.tick();
    await vi.waitFor(() => expect(patches()).toBe(1));
    await f.work.tick(); await idle();
    expect(patches()).toBe(1);
    await f.coordinator.handleAction({ ...findButton(card, 'show') }, 'ou_alice', { messageId: card.messageId, chatId: 'oc_group' });
    await vi.waitFor(() => expect(patches()).toBe(2));
    await vi.waitFor(async () => { await f.work.tick(); await idle(); expect(patches()).toBe(3); });
    await f.work.tick(); await idle();
    expect(patches()).toBe(3);
  });

  it('P0-3：表单回调一次性 CAS 推进 waiting 步骤；listener 未合入 form_value 时 fail-closed', async () => {
    const f = await fixture();
    const { parentId, workId, card } = await startWaitingWork(f);
    const form = card.input.elements.find((element: any) => element.tag === 'form' && String(element.name).startsWith('work_answer_'));
    const value = form.elements.find((element: any) => element.form_action_type === 'submit').behaviors[0].value;
    const context = { messageId: card.messageId, chatId: 'oc_group' };
    const missing = await f.coordinator.handleAction({ ...value }, 'ou_alice', context);
    expect(missing).toMatchObject({ type: 'error' });
    expect(String(missing.content)).toContain('请填写回答内容');
    expect((await f.work.listBySession(parentId, 'ou_alice')).find(item => item.id === workId)!.status).toBe('waiting');
    const result = await f.coordinator.handleAction({ ...value, form_value: { answer: '  https://example.com/data  ' } }, 'ou_alice', context);
    expect(result).toMatchObject({ type: 'success' });
    const updated = (await f.work.listBySession(parentId, 'ou_alice')).find(item => item.id === workId)!;
    expect(updated.steps.find(step => step.id === 'input')?.answer).toBe('https://example.com/data');
    expect(updated.steps.find(step => step.id === 'input')?.status).not.toBe('waiting');
    await vi.waitFor(() => expect(f.client.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: card.messageId })));
  });

  it('P0-3：回调先回 toast 再整卡 PATCH 被点消息，并把新 revision 写回 mapping', async () => {
    const f = await fixture();
    const { card } = await startWaitingWork(f);
    const cancel = findButton(card, 'cancel');
    const result = await f.coordinator.handleAction({ ...cancel }, 'ou_alice', { messageId: card.messageId, chatId: 'oc_group' });
    expect(result).toMatchObject({ type: 'success', content: '目标状态已更新' });
    expect(f.client.update).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      const mapping = await f.repos.channelMappings.get(`lark-work-card:${f.config.appId}`, card.messageId);
      expect(JSON.parse(mapping!.extra!).revision).toBeGreaterThan(cancel.revision);
    });
    expect(f.client.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: card.messageId }));
  });

  it('P0-3：被点消息 PATCH 失败时回退发送新卡，并为新卡登记 mapping', async () => {
    const f = await fixture();
    const { parentId, workId, card } = await startWaitingWork(f);
    f.client.update.mockImplementation(async (input: any) => {
      if (input.messageId === card.messageId) throw new Error('message too old');
      return { messageId: input.messageId };
    });
    const cancel = findButton(card, 'cancel');
    const before = f.cards.length;
    const result = await f.coordinator.handleAction({ ...cancel }, 'ou_alice', { messageId: card.messageId, chatId: 'oc_group' });
    expect(result).toMatchObject({ type: 'success' });
    await vi.waitFor(async () => {
      const mappings = (await f.repos.channelMappings.list(`lark-work-card:${f.config.appId}`))
        .filter(mapping => mapping.sessionId === parentId).map(mapping => ({ externalId: mapping.externalId, extra: JSON.parse(mapping.extra!) }));
      expect(mappings.some(mapping => mapping.externalId !== card.messageId && mapping.extra.workId === workId)).toBe(true);
    });
    expect(f.cards.length).toBeGreaterThan(before);
  });

  it('creates a disabled Feishu schedule once and enables/disables it using the existing executor', async () => {
    const f = await fixture();
    const parent = await f.runtime.start({ agentId: 'alpha', cwd: f.directory, source: 'lark', sourceId: `${f.config.appId}:oc_group:group:thread:omt_topic`, permissionMode: 'ask' });
    const automation = new SessionAutomationService({ repositories: f.repos, runtime: f.runtime, authorize: async (_sid, actor) => actor === 'ou_alice' });
    cleanup.push(() => automation.close());
    const event = message('om_schedule', '/schedule every 60 汇总目标');
    await executeScheduleCommand(automation, f.repos.config, parent.id, 'every 60 汇总目标', event, f.config);
    await executeScheduleCommand(automation, f.repos.config, parent.id, 'every 60 汇总目标', event, f.config);
    const schedules = (await automation.listBySession(parent.id, 'ou_alice')).schedules;
    expect(schedules).toHaveLength(1); expect(schedules[0]!.enabled).toBe(false);
    expect(JSON.parse((await f.repos.config.get(`automation.delivery-target.${schedules[0]!.id}`))!)).toMatchObject({ replyMessageId: 'om_schedule', replyInThread: true });
    await executeScheduleCommand(automation, f.repos.config, parent.id, `enable ${schedules[0]!.id}`, event, f.config);
    expect((await automation.listBySession(parent.id, 'ou_alice')).schedules[0]!.enabled).toBe(true);
    await executeScheduleCommand(automation, f.repos.config, parent.id, `disable ${schedules[0]!.id}`, event, f.config);
    expect((await automation.listBySession(parent.id, 'ou_alice')).schedules[0]!.enabled).toBe(false);
    expect(f.prompts).toHaveLength(0);
  });

  describe('/work consult 多 Agent 会诊', () => {
    describe('命令解析与参数校验', () => {
      it('解析不带 --agents 的问题', () => {
        expect(parseLarkConsultCommand('比较两个方案')).toEqual({ goal: '比较两个方案' });
        expect(parseLarkConsultCommand('-- 比较两个方案')).toEqual({ goal: '比较两个方案' });
        expect(parseLarkConsultCommand('  -- 比较两个方案  ')).toEqual({ goal: '比较两个方案' });
      });

      it('解析带 --agents 的问题', () => {
        expect(parseLarkConsultCommand('--agents alpha,beta -- 比较两个方案')).toEqual({
          goal: '比较两个方案',
          agents: ['alpha', 'beta']
        });
        expect(parseLarkConsultCommand('--agents "alpha, beta" -- 比较两个方案')).toEqual({
          goal: '比较两个方案',
          agents: ['alpha', 'beta']
        });
        expect(parseLarkConsultCommand('--agents \'alpha,beta\' -- 比较两个方案')).toEqual({
          goal: '比较两个方案',
          agents: ['alpha', 'beta']
        });
      });

      it('缺少问题时抛出 WORK_ITEM_GOAL_REQUIRED 错误', () => {
        expect(() => parseLarkConsultCommand('')).toThrowError(expect.objectContaining({ code: 'WORK_ITEM_GOAL_REQUIRED' }));
        expect(() => parseLarkConsultCommand('   ')).toThrowError(expect.objectContaining({ code: 'WORK_ITEM_GOAL_REQUIRED' }));
        expect(() => parseLarkConsultCommand('--agents alpha,beta --')).toThrowError(expect.objectContaining({ code: 'WORK_ITEM_GOAL_REQUIRED' }));
        expect(() => parseLarkConsultCommand('--agents alpha,beta --   ')).toThrowError(expect.objectContaining({ code: 'WORK_ITEM_GOAL_REQUIRED' }));
        expect(() => parseLarkConsultCommand('--')).toThrowError(expect.objectContaining({ code: 'WORK_ITEM_GOAL_REQUIRED' }));
      });

      it('两个 Agent 相同抛出 WORK_ITEM_CONSULT_AGENTS_DUPLICATE 错误', () => {
        expect(() => parseLarkConsultCommand('--agents alpha,alpha -- 比较两个方案')).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_CONSULT_AGENTS_DUPLICATE' })
        );
      });

      it('未知 Agent 时抛出 WORK_ITEM_AGENT_NOT_FOUND 错误', () => {
        expect(() => parseLarkConsultCommand('--agents alpha,unknownAgent -- 比较两个方案', ['alpha', 'beta'])).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_AGENT_NOT_FOUND' })
        );
      });

      it('选项格式非法或缺少分隔符时抛出错误', () => {
        expect(() => parseLarkConsultCommand('--unknown foo -- 比较两个方案')).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_CONSULT_USAGE' })
        );
        expect(() => parseLarkConsultCommand('--agents alpha -- 比较两个方案')).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_CONSULT_AGENTS_INVALID' })
        );
        expect(() => parseLarkConsultCommand('--agents alpha,beta 缺少分隔符')).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_CONSULT_USAGE' })
        );
      });
    });

    describe('生成的计划结构', () => {
      it('生成 a、b 无前置依赖且 merge 依赖两者的三步计划，且符合 workPlanSchema', () => {
        const plan = consultWorkPlan(['alpha', 'beta']);
        expect(plan.title).toBe('多 Agent 会诊');
        expect(plan.outputStepId).toBe('merge');
        expect(plan.steps).toHaveLength(3);

        const [stepA, stepB, stepMerge] = plan.steps;
        expect(stepA).toMatchObject({
          id: 'a',
          kind: 'agent',
          agentId: 'alpha',
          dependsOn: []
        });
        expect(stepA!.instruction).toContain('只阅读和分析');
        expect(stepB).toMatchObject({
          id: 'b',
          kind: 'agent',
          agentId: 'beta',
          dependsOn: []
        });
        expect(stepB!.instruction).toContain('只阅读和分析');
        expect(stepMerge).toMatchObject({
          id: 'merge',
          kind: 'agent',
          agentId: 'alpha',
          dependsOn: ['a', 'b']
        });

        // 验证 merge 指令的固定四部分结构
        expect(stepMerge!.instruction).toContain('一句话结论');
        expect(stepMerge!.instruction).toContain('一致点');
        expect(stepMerge!.instruction).toContain('分歧点');
        expect(stepMerge!.instruction).toContain('建议下一步');

        // 验证 Zod schema
        expect(() => workPlanSchema.parse(plan)).not.toThrow();
      });

      it('参数不合法时抛出错误', () => {
        expect(() => consultWorkPlan(['alpha', 'alpha'])).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_CONSULT_AGENTS_DUPLICATE' })
        );
        expect(() => consultWorkPlan(['alpha', ''] as any)).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_CONSULT_AGENTS_REQUIRED' })
        );
      });
    });

    describe('默认 Agent 与 B 的选择', () => {
      it('A 为默认 Agent，B 为列表中第一个与 A 不同的可用 Agent（按列表顺序确定）', () => {
        const res1 = resolveConsultAgents(undefined, ['alpha', 'beta', 'gamma'], 'alpha');
        expect(res1.chosen).toEqual(['alpha', 'beta']);

        // 即使 runtime 列表中 alpha 不在第一个，A 依然是默认 Agent，B 是列表中第一个非 A 的可用 Agent
        const res2 = resolveConsultAgents(undefined, ['gamma', 'alpha', 'beta'], 'alpha');
        expect(res2.chosen).toEqual(['alpha', 'gamma']);

        // runtime 列表中 beta 为默认 Agent 时，A 为 beta，B 为列表中第一个非 beta 的可用 Agent
        const res3 = resolveConsultAgents(undefined, ['alpha', 'beta', 'gamma'], 'beta');
        expect(res3.chosen).toEqual(['beta', 'alpha']);
      });

      it('显式指定 --agents 时校验两个 Agent 是否存在、可用且不相同', () => {
        const res = resolveConsultAgents(['beta', 'gamma'], ['alpha', 'beta', 'gamma'], 'alpha');
        expect(res.chosen).toEqual(['beta', 'gamma']);

        expect(() => resolveConsultAgents(['beta', 'beta'], ['alpha', 'beta'], 'alpha')).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_CONSULT_AGENTS_DUPLICATE' })
        );
        expect(() => resolveConsultAgents(['beta', 'unknown'], ['alpha', 'beta'], 'alpha')).toThrowError(
          expect.objectContaining({ code: 'WORK_ITEM_AGENT_NOT_FOUND' })
        );
      });

      it('可用 Agent 不足两个时不建计划，返回不可用原因', () => {
        const res1 = resolveConsultAgents(undefined, ['alpha'], 'alpha');
        expect(res1.chosen).toBeUndefined();
        expect(res1.unavailableReason).toContain('不足两个');

        const res2 = resolveConsultAgents(['alpha', 'beta'], ['alpha'], 'alpha');
        expect(res2.chosen).toBeUndefined();
        expect(res2.unavailableReason).toContain('不足两个');

        const res3 = resolveConsultAgents(undefined, [], undefined);
        expect(res3.chosen).toBeUndefined();
        expect(res3.unavailableReason).toContain('不足两个');
      });
    });

    it('从飞书接收 /work consult，人手发起直接进入 running，同目录两 Agent 串行独立调查，最终只交付 merge 输出', async () => {
      const f = await fixture('held');
      await f.coordinator.handle(message('om_consult', '/work consult 调查两个方案的分歧'), f.config);

      const item = await f.item();
      expect(item.plan.steps).toHaveLength(3);
      expect(item.plan.outputStepId).toBe('merge');
      expect(item.plan.steps.map(s => s.id)).toEqual(['a', 'b', 'merge']);
      expect(item.plan.steps[0]!.agentId).toBe('alpha');
      expect(item.plan.steps[1]!.agentId).toBe('beta');
      expect(item.plan.steps[2]!.agentId).toBe('alpha');
      expect(item.plan.steps[2]!.dependsOn).toEqual(['a', 'b']);

      // 人手发起无需确认闸门，直接开跑
      expect(item.status).toBe('running');

      // 两份独立调查共享目录：a 未结束时 b 不准备，merge 也不能提前提交。
      await f.work.tick();
      await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
      expect((await f.childTasks()).map(task => task.status)).toEqual(['running']);
      expect((await f.item()).steps.map(step => step.attempts.length)).toEqual([1, 0, 0]);
      await f.work.tick();
      expect(f.prompts).toHaveLength(1);
      f.releases.get(f.prompts[0]!.sessionId)!();
      await vi.waitFor(async () => expect((await f.runtime.getTasks(f.prompts[0]!.sessionId))[0]!.status).toBe('completed'));
      await f.work.tick();
      await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
      expect(new Set(f.prompts.map(p => p.sessionId)).size).toBe(2);
      expect((await f.runtime.getTasks(f.prompts[0]!.sessionId))[0]!.status).toBe('completed');
      f.releases.get(f.prompts[1]!.sessionId)!();
      await f.settle();

      // 两份结果都落库后才推进 merge。
      await f.work.tick();
      await vi.waitFor(() => expect(f.prompts).toHaveLength(3));
      f.releases.get(f.prompts[2]!.sessionId)!();
      await f.settle();
      await f.work.tick();

      const completedItem = await f.item();
      expect(completedItem.status).toBe('completed');
      expect(f.prompts).toHaveLength(3);

      const promptA = f.prompts.find(p => p.prompt.includes('独立调查（A）'))!;
      const promptB = f.prompts.find(p => p.prompt.includes('独立调查（B）'))!;
      const promptMerge = f.prompts.find(p => p.prompt.includes('合并会诊结论'))!;
      expect(promptA).toBeDefined();
      expect(promptB).toBeDefined();
      expect(promptMerge).toBeDefined();

      // a、b 两步的 prompt 含只读约束
      expect(promptA.prompt).toContain('只阅读和分析');
      expect(promptB.prompt).toContain('只阅读和分析');

      // b 步的 prompt 不含 a 的输出
      expect(promptB.prompt).not.toContain('Agent A 调查结果：方案 A 具备关键证据。');
      expect(promptA.prompt).not.toContain('Agent B 调查结果：方案 B 存在替代方案。');

      // merge 步的 prompt 同时包含两份输出
      expect(promptMerge.prompt).toContain('Agent A 调查结果：方案 A 具备关键证据。');
      expect(promptMerge.prompt).toContain('Agent B 调查结果：方案 B 存在替代方案。');

      // 验证交付到话题的卡片中，只有 merge 的最终输出（final_output）
      await vi.waitFor(() => expect(f.cards.some(card => card.input.elements?.some((el: any) => el.element_id === 'final_output'))).toBe(true));
      const resultCard = f.cards.find(card => card.input.elements?.some((el: any) => el.element_id === 'final_output'))!;
      expect(resultCard.input).toMatchObject({ messageId: 'om_consult', replyInThread: true, state: 'completed' });
      expect(resultCard.input.elements.find((el: any) => el.element_id === 'final_output').content).toBe('最终报告：两项证据一致。');

      // 确认 a 和 b 的独立输出只在步骤记录里，没有推送到话题的 final_output
      const stepA = completedItem.steps.find(s => s.id === 'a');
      const stepB = completedItem.steps.find(s => s.id === 'b');
      expect(stepA?.attempts.at(-1)?.output?.text).toBe('Agent A 调查结果：方案 A 具备关键证据。');
      expect(stepB?.attempts.at(-1)?.output?.text).toBe('Agent B 调查结果：方案 B 存在替代方案。');
    });

    it('显式指定 --agents 时，按用户指定的 Agent 分配执行', async () => {
      const f = await fixture();
      await f.coordinator.handle(message('om_consult_agents', '/work consult --agents beta,alpha -- 调查特定性能瓶颈'), f.config);

      const item = await f.item();
      expect(item.plan.steps[0]!.agentId).toBe('beta');
      expect(item.plan.steps[1]!.agentId).toBe('alpha');
      expect(item.plan.steps[2]!.agentId).toBe('beta');
      expect(item.status).toBe('running');
    });

    it('可用 Agent 不足两个时，不建计划并回复可用 Agent 列表和用法', async () => {
      const f = await fixture();
      // 让 runtime 只剩下一个可用 agent
      vi.spyOn(f.runtime, 'listAgents').mockResolvedValue([
        agentConfigSchema.parse({ id: 'alpha', name: 'alpha', command: 'fixture', protocol: 'acp', permissionMode: 'ask', cwd: f.directory })
      ]);

      await f.coordinator.handle(message('om_consult_few', '/work consult 调查单 Agent 场景'), f.config);
      expect(await f.work.listBySession((await f.parent()).id, 'ou_alice')).toHaveLength(0);

      // 检查向话题回复了错误提示文案
      const reply = f.cards.find(card => card.input.taskName === 'Dutydeck 工作台');
      expect(reply).toBeDefined();
      const content = reply!.input.elements.find((el: any) => el.element_id === 'final_output').content;
      expect(content).toContain('不足两个');
      expect(content).toContain('/work consult');
    });

    it('通过 workbench.command 执行时，非法输入会抛出对应 RuntimeError', async () => {
      const f = await fixture();
      const parent = (await f.runtime.start({ agentId: 'alpha', cwd: f.directory, source: 'lark', sourceId: `${f.config.appId}:oc_group:group:thread:omt_topic`, permissionMode: 'ask' })).id;

      // 缺少问题
      await expect(f.workbench.command(parent, 'consult', message('om_bad1', ''), f.config))
        .rejects.toMatchObject({ code: 'WORK_ITEM_GOAL_REQUIRED' });

      // 两个 Agent 相同
      await expect(f.workbench.command(parent, 'consult --agents alpha,alpha -- 调查问题', message('om_bad2', ''), f.config))
        .rejects.toMatchObject({ code: 'WORK_ITEM_CONSULT_AGENTS_DUPLICATE' });

      // 未知 Agent
      await expect(f.workbench.command(parent, 'consult --agents alpha,unknownAgent -- 调查问题', message('om_bad3', ''), f.config))
        .rejects.toMatchObject({ code: 'WORK_ITEM_AGENT_NOT_FOUND' });
    });
  });
});
