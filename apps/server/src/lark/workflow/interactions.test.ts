import { setTopicMute } from '../session/topic-mute.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { permissionOperation, readTaskReport, writeTaskReport } from '@dutydeck/shared';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { RelayAskBroker, type RelayAskChoice } from '@dutydeck/relay';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { WorkspaceApprovals } from '../../workspace/approvals.js';
import { buildLarkCard, larkCardRequestBody, larkCardSafeLimits } from '../cards/layout.js';
import { createLarkCardService, LarkServiceError } from '../api/client.js';
import { defaultHighRiskPattern, larkBotsConfigKey } from '../../bots/config.js';
import { LarkWorkflowInteractions, countCardComponents } from './interactions.js';
import { larkPermissionTimeoutReason } from './permission-policy.js';
import type { LarkInteraction, LarkInteractionContext } from './types.js';
import type { LarkCardService } from '../api/client.js';
import type { AgentEvent, PermissionRequestData, TaskRecord } from '@dutydeck/shared';
import type { LarkMessageEvent, LarkRuntime } from '../listener/listener.js';

const larkMessage = (overrides: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: 'om_trigger',
  chatId: 'oc_chat',
  chatType: 'group',
  messageType: 'text',
  content: '{"text":"开始"}',
  mentions: [],
  ...overrides
});

const context = (overrides: Partial<LarkInteractionContext> = {}): LarkInteractionContext => ({
  appId: 'app_one',
  sessionId: 'ses_one',
  taskId: 'task_one',
  turn: 1,
  event: larkMessage(),
  ...overrides
});

const agentEvent = (type: AgentEvent['type'], data: unknown, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id: 'event_one',
  sessionId: 'ses_one',
  sequence: 1,
  type,
  timestamp: new Date().toISOString(),
  data,
  ...overrides
});

const runningTask = (overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'task_one',
  sessionId: 'ses_one',
  prompt: '执行任务',
  status: 'running',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides
});

const interaction = (overrides: Partial<LarkInteraction> = {}): LarkInteraction => ({
  ...context(),
  id: 'interaction_one',
  boot: 'old_boot',
  kind: 'ask',
  nativeId: 'native_one',
  question: '继续吗？',
  state: 'pending',
  cardId: 'card_one',
  updatedAt: new Date().toISOString(),
  ...overrides
});

type ResponseInput = Parameters<LarkWorkflowInteractions['respond']>[0];
const responseInput = (record: LarkInteraction, overrides: Partial<ResponseInput> = {}): ResponseInput => ({
  appId: record.appId,
  chatId: record.event.chatId,
  actorId: 'user_one',
  requestId: record.id,
  action: 'answer',
  answer: '可以',
  cardId: record.cardId,
  generation: record.boot,
  callback: true,
  ...overrides
});

const openDatabase = async (options: { file?: boolean } = {}) => {
  // 临时目录始终保留：部分用例把它作为会话工作区做 realpath 断言，finally 也统一 rm 它。
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-lark-workflow-'));
  // 默认每用例独立内存库（独立连接即独立库），省掉文件库建库/模板复制与删目录的磁盘开销；
  // 只有需要关闭连接后用同一文件名重开、模拟跨进程重启的用例显式传 { file: true }。
  const filename = options.file ? join(directory, 'state.db') : ':memory:';
  return { directory, filename, repositories: createRepositories(filename) };
};

const makeService = () => {
  let cardNumber = 0;
  const reply = vi.fn(async () => ({ messageId: `om_card_${++cardNumber}` }));
  return { reply, service: { reply, update: vi.fn(async () => ({})), uploadFile: vi.fn(async () => 'file_full'), replyFile: vi.fn(async () => ({ messageId: 'om_full' })) } as unknown as LarkCardService };
};

const makeRuntime = (tasks: TaskRecord[], permissions: PermissionRequestData[], resolvePermission = vi.fn(async () => undefined)) => {
  const getTasks = vi.fn(async () => tasks);
  const getPendingPermissions = vi.fn(async () => permissions);
  const runtime = { getTasks, getPendingPermissions, resolvePermission } as unknown as LarkRuntime;
  return { runtime, getTasks, getPendingPermissions, resolvePermission };
};

const persistInteraction = async (config: { set(key: string, value: string): Promise<void> }, record: LarkInteraction) => {
  await config.set(`lark.interaction.${record.appId}.${record.id}`, JSON.stringify(record));
};

const legacyResult = (ctx: LarkInteractionContext, overrides: Partial<LarkInteraction> = {}): LarkInteraction => ({
  ...interaction({ ...ctx, kind: 'result', nativeId: ctx.taskId, question: '结果验收', boot: 'legacy_boot', ...overrides }),
  id: createHash('sha256').update([ctx.appId, ctx.sessionId, ctx.taskId, ctx.turn, 'result', ctx.taskId, ''].join('\0')).digest('hex').slice(0, 24)
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

describe('过期的普通提问被引用回复', () => {
  // 现行提问（带 requestId）超时、这一轮已结束：授权必然不过，只有发起人引用旧卡的文字回复提前拿到过期说明。
  const setup = async (overrides: Partial<LarkInteraction> = {}, status = 'expired', bot: Record<string, unknown> = {}) => {
    const { directory, repositories } = await openDatabase();
    await repositories.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'app_one', appSecret: 'test-secret', ...bot }]));
    const record = interaction({ state: 'expired', event: larkMessage({ senderOpenId: 'ou_owner' }), ...overrides });
    await persistInteraction(repositories.config, record);
    const { runtime } = makeRuntime([runningTask({ status: 'completed' })], []);
    const { service } = makeService();
    const broker = { get: () => ({ mode: 'return-answer', status }) } as unknown as RelayAskBroker;
    const authorize = vi.fn(async () => false);
    const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, broker, authorize);
    const quote = (actorId: string, patch: Partial<ResponseInput> = {}) =>
      workflow.respond(responseInput(record, { actorId, callback: false, cardId: undefined, generation: undefined, answer: '方案 A', ...patch }));
    return { record, authorize, quote, close: async () => { workflow.close(); repositories.close(); await rm(directory, { recursive: true, force: true }); } };
  };
  const timedOut = '超时没等到回答，这个提问已失效，Agent 没有收到答案。要补充答案，请在本话题 @机器人 发新消息，Agent 会收到你的补充。发送 /status 查看任务状态。';

  it('发起人收到过期说明，消息仍被拦下；别人与卡片回调照旧走授权', async () => {
    const h = await setup();
    try {
      await expect(h.quote('ou_owner')).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED', message: expect.stringContaining(timedOut) });
      expect(h.authorize).not.toHaveBeenCalled();
      await expect(h.quote('ou_other')).rejects.toMatchObject({ code: 'LARK_INTERACTION_DENIED', message: '当前账号无权操作此任务。' });
      await expect(h.quote('ou_owner', { callback: true, cardId: h.record.cardId, generation: h.record.boot }))
        .rejects.toMatchObject({ code: 'LARK_INTERACTION_DENIED', message: '当前账号无权操作此任务。' });
    } finally { await h.close(); }
  });

  it('不是到了截止时间（任务结束、会话停止等）时按中性说法，同样指向发新消息', async () => {
    const h = await setup({}, 'cancelled');
    try {
      const error = await h.quote('ou_owner').catch(error => error);
      expect(error).toMatchObject({ code: 'LARK_INTERACTION_EXPIRED', message: expect.stringContaining('此请求已失效，不再接受回答。发送 /status 查看任务状态；还要补充的话，请在本话题 @机器人 发新消息。') });
      expect(error.message).not.toContain('没等到回答');
    } finally { await h.close(); }
  });

  it('ADHD 提问不受影响', async () => {
    const h = await setup({ adhdMode: true });
    try {
      await expect(h.quote('ou_owner')).rejects.toMatchObject({ code: 'LARK_INTERACTION_DENIED', message: '当前账号无权操作此任务。' });
    } finally { await h.close(); }
  });

  it('私聊里不写 @机器人', async () => {
    const h = await setup({ event: larkMessage({ senderOpenId: 'ou_owner', chatType: 'p2p' }) });
    try {
      await expect(h.quote('ou_owner')).rejects.toMatchObject({ message: expect.stringContaining('超时没等到回答，这个提问已失效，Agent 没有收到答案。要补充答案，请直接发新消息，Agent 会收到你的补充。发送 /status 查看任务状态。') });
    } finally { await h.close(); }
  });

  // 私聊按话题分会话时顶层新消息会开新会话，Agent 收不到补充，所以指向原话题。
  it.each([
    ['提问卡在话题里', { threadId: 'omt_topic' }, {}],
    ['设为每条顶层消息一个话题', {}, { p2pMode: 'thread' }]
  ] as const)('私聊里%s时写「在本话题里发新消息」', async (_case, event, bot) => {
    const h = await setup({ event: larkMessage({ senderOpenId: 'ou_owner', chatType: 'p2p', ...event }) }, 'expired', bot);
    try {
      await expect(h.quote('ou_owner')).rejects.toMatchObject({ message: expect.stringContaining('要补充答案，请在本话题里发新消息，Agent 会收到你的补充。') });
    } finally { await h.close(); }
  });
});

describe('persistent Lark workflow interactions', () => {
  it('shows supplied tool facts and one-request scope in the permission card', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_facts', title: '运行检查', status: 'pending', operation: permissionOperation('acp_tool_call', 'execute', { cwd: '/work/project', path: '/work/project/config.ts', command: 'pnpm test --token=synthetic-secret' }, []) }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context({ taskName: '运行回归检查' }), agentEvent('permission_request', permissions[0]));
      const card = JSON.stringify(reply.mock.calls);
      expect(card).toContain('来源：执行端工具请求');
      expect(card).toContain('目录：/work/project');
      expect(card).toContain('资源：/work/project/config.ts');
      expect(card).toContain('pnpm test --token=[REDACTED]');
      expect(card).not.toContain('synthetic-secret');
      expect(card).toContain('本次选择只处理这一条请求');
      expect(card).toContain('允许本次');
      const sent = reply.mock.calls[0]![0] as any;
      expect(sent.taskName).toBe('运行回归检查');
      const ids = sent.elements.map((element: any) => element.element_id);
      expect(ids.indexOf('workflow_approve')).toBeLessThan(ids.indexOf('workflow_deadline'));
      const record = (await workflow.list('app_one'))[0]!;
      await workflow.respond(responseInput(record, { action: 'approve' }));
      expect(service.update).toHaveBeenLastCalledWith(expect.objectContaining({
        messageId: record.cardId, taskName: '运行回归检查', readOnly: true, statusLabel: '已允许'
      }));
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('长权限审批仍只展示脱敏命令，绝不走问答全文附件', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_long', title: '执行受控命令', status: 'pending',
        operation: { source: 'acp_tool_call', command: `${'echo x;'.repeat(2000)} --token=synthetic-secret` } }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]));
      expect(JSON.stringify(reply.mock.calls)).not.toContain('synthetic-secret');
      expect(service.uploadFile).not.toHaveBeenCalled();
      expect(service.replyFile).not.toHaveBeenCalled();
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('超长命令权限卡仍带引用回落脚注，组装后的整卡不超 180 元素 / 24KiB 安全预算', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_long_hint', title: '执行受控命令', status: 'pending',
        operation: { source: 'acp_tool_call', command: `${'echo x;'.repeat(2000)} --token=synthetic-secret` } }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      // 发起人能批准：飞书里没人能批准的卡不给引用回复脚注。
      await workflow.observe(context({ event: larkMessage({ senderOpenId: 'ou_alice' }) }), agentEvent('permission_request', permissions[0]));
      expect(JSON.stringify(reply.mock.calls)).not.toContain('synthetic-secret');
      expect(service.uploadFile).not.toHaveBeenCalled();
      expect(service.replyFile).not.toHaveBeenCalled();
      const cardInput = reply.mock.calls[0]![0] as any;
      const elementsJson = JSON.stringify(cardInput.elements);
      expect(elementsJson).toContain('按钮无响应时');
      expect(elementsJson).not.toContain('/approve');
      expect(elementsJson).not.toContain('workflow_approve');
      expect(elementsJson).toContain('/reject');
      // 与 lark/api/client.ts 的 LARK_CARD_BUDGET_EXCEEDED 闸门同口径：buildLarkCard 后按信封 + 二次序列化计字节。
      const card = buildLarkCard(cardInput);
      const requestBytes = Buffer.byteLength(JSON.stringify({ msg_type: 'interactive', content: JSON.stringify(card) }), 'utf8');
      expect(requestBytes).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
      expect(countCardComponents(card)).toBeLessThanOrEqual(larkCardSafeLimits.components);
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('审批卡顶部写一句要做什么，ACP 与终端模式 hook 来源都展示工具事实，关闭卡也保留', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [
        { id: 'perm_edit', title: 'Edit files', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'src/a.ts', resourceCount: 3 } },
        { id: 'perm_hook', title: 'Bash', status: 'pending', operation: { source: 'claude_permission_hook', kind: 'execute', cwd: '/work/project', command: 'pnpm test --token=synthetic-secret' } }
      ];
      const { runtime, resolvePermission } = makeRuntime([runningTask()], permissions);
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]));
      await workflow.observe(context(), agentEvent('permission_request', permissions[1], { id: 'event_two', sequence: 2 }));
      const [edit, hook] = reply.mock.calls.map(call => (call as unknown as [Record<string, any>])[0]);
      expect(edit!.elements[0]).toEqual({ tag: 'div', text: { tag: 'plain_text', content: '修改文件：src/a.ts 等 3 个' } });
      expect(hook!.elements[0]).toEqual({ tag: 'div', text: { tag: 'plain_text', content: '执行命令：pnpm test --token=[REDACTED]' } });
      expect(JSON.stringify(hook)).toContain('来源：执行端工具请求');
      expect(JSON.stringify(hook)).toContain('目录：/work/project');
      expect(JSON.stringify(hook)).not.toContain('synthetic-secret');
      const record = (await workflow.list('app_one')).find(item => item.nativeId === 'perm_hook')!;
      expect(record.intent).toBe('执行命令：pnpm test --token=[REDACTED]');
      await workflow.respond(responseInput(record, { action: 'reject' }));
      expect(resolvePermission).toHaveBeenCalledWith('ses_one', 'perm_hook', false);
      const closed = vi.mocked(service.update).mock.calls.at(-1)![0] as Record<string, any>;
      expect(closed.elements[0]).toEqual({ tag: 'div', text: { tag: 'plain_text', content: '执行命令：pnpm test --token=[REDACTED]' } });
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('审批卡带「拒绝并说明」表单，提交的原因交给执行端，终态卡只显示脱敏摘要，重复提交按已处理拒绝', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_reason', title: '删除目录', status: 'pending' }];
      const { runtime, resolvePermission } = makeRuntime([runningTask()], permissions);
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]));
      const sent = reply.mock.calls[0]![0] as any;
      const form = sent.elements.find((element: any) => element.element_id === 'workflow_reject_form');
      expect(form.tag).toBe('form');
      expect(form.elements[0]).toMatchObject({ tag: 'input', name: 'reason' });
      const record = (await workflow.list('app_one'))[0]!;
      expect(form.elements[1]).toMatchObject({ form_action_type: 'submit', behaviors: [{ type: 'callback', value: { dutydeck_workflow: 'reject', request_id: record.id, generation: record.boot } }] });
      // 原有「拒绝」按钮保持一键。
      expect(sent.elements.find((element: any) => element.element_id === 'workflow_reject')).toMatchObject({ tag: 'button' });

      await expect(workflow.respond(responseInput(record, { action: 'reject', reason: '  不要动 prod\u0007 目录，改用 /tmp，token=abc123xyz <at id=all></at>  ' }))).resolves.toContain('已接受拒绝');
      expect(resolvePermission).toHaveBeenCalledWith('ses_one', 'perm_reason', false, '不要动 prod 目录，改用 /tmp，token=abc123xyz <at id=all></at>');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'rejected', rejectReason: expect.stringContaining('token=[REDACTED]') });
      const closed = JSON.stringify(vi.mocked(service.update).mock.calls.at(-1)![0]);
      expect(closed).toContain('已拒绝');
      expect(closed).toContain('原因：不要动 prod 目录，改用 /tmp，token=[REDACTED]');
      expect(closed).not.toContain('abc123xyz');
      expect(closed).not.toContain('<at id=all>');
      // 已裁决后再点：与普通拒绝一样返回已处理，不再调用执行端。
      await expect(workflow.respond(responseInput(record, { action: 'reject', reason: '再说一次' }))).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      expect(resolvePermission).toHaveBeenCalledOnce();
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('拒绝说明为空白时等同普通拒绝，超长时在提交前拒绝且审批仍可处理', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_blank', title: '写入配置', status: 'pending' }];
      const { runtime, resolvePermission } = makeRuntime([runningTask()], permissions);
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]));
      const record = (await workflow.list('app_one'))[0]!;
      await expect(workflow.respond(responseInput(record, { action: 'reject', reason: '长'.repeat(1001) }))).rejects.toMatchObject({ code: 'LARK_REASON_TOO_LONG' });
      // 伪造回调：1 个字素但超过 64 KB 字节上限。
      await expect(workflow.respond(responseInput(record, { action: 'reject', reason: `e${'\u0301'.repeat(40000)}` }))).rejects.toMatchObject({ code: 'LARK_REASON_TOO_LONG' });
      expect(resolvePermission).not.toHaveBeenCalled();
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'pending' });
      await workflow.respond(responseInput(record, { action: 'reject', reason: ' \n ' }));
      expect(resolvePermission).toHaveBeenCalledWith('ses_one', 'perm_blank', false);
      expect((await workflow.get('app_one', record.id))?.rejectReason).toBeUndefined();
      expect(JSON.stringify(vi.mocked(service.update).mock.calls.at(-1)![0])).not.toContain('原因：');
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('拒绝说明沿用普通拒绝的授权策略（run.interrupt），不要求更高权限', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_authz', title: '写入配置', status: 'pending' }];
      const { runtime, resolvePermission } = makeRuntime([runningTask()], permissions);
      const { service } = makeService();
      const authorize = vi.fn(async () => true);
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, authorize);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]));
      const record = (await workflow.list('app_one'))[0]!;
      await workflow.respond(responseInput(record, { action: 'reject', reason: '不要这样做' }));
      expect(authorize).toHaveBeenCalledWith(expect.anything(), 'user_one', 'run.interrupt');
      expect(resolvePermission).toHaveBeenCalledWith('ses_one', 'perm_authz', false, '不要这样做');
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('retries an undelivered live permission with the same UUID and excludes concurrent deliveries', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_delivery', title: '确认写入', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const { service, reply } = makeService();
      reply.mockRejectedValueOnce(new Error('temporary card delivery failure'));
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      const emitted = agentEvent('permission_request', permissions[0]);
      await expect(workflow.observe(context(), emitted)).rejects.toThrow('temporary card delivery failure');
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'pending', nativeId: 'perm_delivery' });
      expect((await workflow.list('app_one'))[0]?.cardId).toBeUndefined();
      await workflow.observe(context(), emitted);
      expect(reply).toHaveBeenCalledOnce();
      clock.mockReturnValue(at + 5_001);
      const gate = deferred();
      reply.mockImplementationOnce(async () => { await gate.promise; return { messageId: 'om_retried' }; });
      const retry = workflow.observe(context(), emitted);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
      await workflow.observe(context(), emitted);
      gate.resolve(); await retry;
      expect(reply).toHaveBeenCalledTimes(2);
      expect((reply.mock.calls[0] as any)[0].idempotencyKey).toBe((reply.mock.calls[1] as any)[0].idempotencyKey);
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'pending', cardId: 'om_retried' });
      await expect(workflow.respond(responseInput((await workflow.list('app_one'))[0]!, { action: 'approve' }))).resolves.toContain('已接受');
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('rejects missing identity, wrong chat/card/boot/kind, revoked permissions, and ended tasks', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const tasks = [runningTask()];
      const permissions: PermissionRequestData[] = [{ id: 'perm_one', title: '执行命令', status: 'pending' }];
      const { runtime, resolvePermission } = makeRuntime(tasks, permissions);
      const { service } = makeService();
      const authorize = vi.fn(async () => true);
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, authorize);
      const ask = interaction({ id: 'ask_validation', nativeId: 'ask_native' });
      const permission = interaction({ id: 'permission_validation', kind: 'permission', nativeId: 'perm_one', question: '批准命令？', cardId: 'card_permission' });
      await persistInteraction(repositories.config, ask);
      await persistInteraction(repositories.config, permission);

      const validAsk = responseInput(ask);
      await expect(workflow.respond({ ...validAsk, actorId: undefined })).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      await expect(workflow.respond({ ...validAsk, chatId: 'oc_other_chat' })).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      await expect(workflow.respond({ ...validAsk, cardId: 'card_other' })).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      await expect(workflow.respond({ ...validAsk, generation: 'boot_other' })).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      await expect(workflow.respond({ ...validAsk, action: 'approve' })).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });

      tasks[0]!.status = 'completed';
      await expect(workflow.respond(validAsk)).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      expect((await workflow.list('app_one')).find(record => record.id === ask.id)?.state).toBe('expired');
      expect(service.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: ask.cardId, statusLabel: '已失效', readOnly: true }));

      tasks[0]!.status = 'running';
      permissions.splice(0);
      await expect(workflow.respond(responseInput(permission, { action: 'approve' })))
        .rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      expect(resolvePermission).not.toHaveBeenCalled();
      expect((await workflow.list('app_one')).find(record => record.id === permission.id)?.state).toBe('expired');
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('expires old-boot permission and ask interactions after a file reopen without resolving either', async () => {
    const { directory, filename, repositories } = await openDatabase({ file: true });
    let reopened = false;
    try {
      const firstBroker = new RelayAskBroker({ publish: async () => undefined }, createRelayAskStore(repositories.config));
      const waiting = firstBroker.register({ sessionId: 'ses_one', question: '旧问题？' });
      await vi.waitFor(() => expect(firstBroker.listPending()).toHaveLength(1));
      const ask = firstBroker.listPending()[0]!;
      const oldAsk = interaction({ id: 'old_ask_interaction', boot: 'boot_before_restart', nativeId: ask.id, cardId: 'card_old_ask' });
      const oldPermission = interaction({ id: 'old_permission_interaction', boot: 'boot_before_restart', kind: 'permission', nativeId: 'perm_old', cardId: 'card_old_permission' });
      await persistInteraction(repositories.config, oldAsk);
      await persistInteraction(repositories.config, oldPermission);
      firstBroker.close('old process stopped');
      await firstBroker.flush();
      await expect(waiting).resolves.toMatchObject({ status: 'cancelled' });
      repositories.close();
      reopened = true;

      const reopenedRepositories = createRepositories(filename);
      try {
        const secondBroker = new RelayAskBroker({ publish: async () => undefined }, createRelayAskStore(reopenedRepositories.config));
        await secondBroker.initialize();
        const tasks = [runningTask()];
        const permissions: PermissionRequestData[] = [{ id: 'perm_old', title: '旧权限', status: 'pending' }];
        const { runtime, resolvePermission } = makeRuntime(tasks, permissions);
        const { service } = makeService();
        const workflow = new LarkWorkflowInteractions(reopenedRepositories.config, runtime, service, secondBroker, async () => true);
        await workflow.initialize('app_one');
        const records = await workflow.list('app_one');
        expect(records).toHaveLength(2);
        expect(records.every(record => record.state === 'expired')).toBe(true);
        expect(resolvePermission).not.toHaveBeenCalled();
        await expect(secondBroker.answer(ask.id, '不应送达')).rejects.toMatchObject({ code: 'RELAY_ASK_SETTLED' });
        await secondBroker.flush();
      } finally {
        reopenedRepositories.close();
      }
    } finally {
      if (!reopened) repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('creates one card for duplicate ask events and answers it through the real broker store', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const tasks = [runningTask()];
      const { runtime } = makeRuntime(tasks, []);
      const { service, reply } = makeService();
      const broker = new RelayAskBroker({ publish: async () => undefined }, createRelayAskStore(repositories.config));
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, broker, async () => true);
      const waiting = broker.register({ sessionId: 'ses_one', question: '需要回答吗？' });
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const askId = broker.listPending()[0]!.id;
      const interactionContext = context({ event: larkMessage({ messageId: 'om_question' }) });
      const event = agentEvent('text', { relay: 'ask', askId });

      await workflow.observe(interactionContext, event);
      await workflow.observe(interactionContext, event);
      expect(reply).toHaveBeenCalledTimes(1);
      const records = await workflow.list('app_one');
      expect(records).toHaveLength(1);
      const record = records[0]!;
      expect(record.kind).toBe('ask');
      const response = await workflow.respond(responseInput(record, { action: 'answer', answer: '可以' }));
      expect(response).toBe('回答已送达原任务。');
      await expect(waiting).resolves.toMatchObject({ status: 'answered', answer: '可以' });
      expect(broker.get(askId)).toMatchObject({ status: 'answered', answer: '可以' });
      await broker.flush();
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('lets only one concurrent approval call the runtime resolver', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const tasks = [runningTask()];
      const permissions: PermissionRequestData[] = [{ id: 'perm_concurrent', title: '执行高风险命令', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }];
      const gate = deferred();
      const resolvePermission = vi.fn(async () => {
        await gate.promise;
        permissions[0]!.status = 'approved';
      });
      const { runtime } = makeRuntime(tasks, permissions, resolvePermission);
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      const ctx = context({ event: larkMessage({ messageId: 'om_permission' }) });
      await workflow.observe(ctx, agentEvent('permission_request', { id: 'perm_concurrent', title: '执行高风险命令', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }));
      const record = (await workflow.list('app_one'))[0]!;
      const first = workflow.respond(responseInput(record, { action: 'approve' }));
      const second = workflow.respond(responseInput(record, { action: 'approve' }));
      const outcomesPromise = Promise.allSettled([first, second]);
      await vi.waitFor(() => expect(resolvePermission).toHaveBeenCalledTimes(1));
      gate.resolve();
      const outcomes = await outcomesPromise;
      expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
      expect(resolvePermission).toHaveBeenCalledTimes(1);
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'approved', actorId: 'user_one' });
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not create result feedback for a new completed task', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const { runtime } = makeRuntime([runningTask({ status: 'completed' })], []);
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      const ctx = context({ event: larkMessage({ messageId: 'om_result' }) });
      expect(await workflow.result(ctx, 'om_result_card')).toEqual([]);
      expect(await workflow.result(ctx, 'om_result_card')).toEqual([]);
      expect(await workflow.list('app_one')).toEqual([]);
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('renders and consumes a persisted legacy result acceptance once without invoking the runtime', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const tasks = [runningTask({ status: 'completed' })];
      const permissions: PermissionRequestData[] = [];
      const { runtime, getTasks, resolvePermission } = makeRuntime(tasks, permissions);
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      const ctx = context({ event: larkMessage({ messageId: 'om_result' }) });
      await persistInteraction(repositories.config, legacyResult(ctx));
      const firstCard = await workflow.result(ctx, 'om_result_card');
      const secondCard = await workflow.result(ctx, 'om_result_card');
      expect(secondCard).toEqual(firstCard);
      const record = (await workflow.list('app_one'))[0]!;
      await writeTaskReport(repositories.config, { schemaVersion: 1, taskId: ctx.taskId, sessionId: ctx.sessionId, status: 'waiting', question: '今天发布吗？', reportedAt: new Date().toISOString() });
      const first = workflow.respond(responseInput(record, { action: 'accept', cardId: 'om_result_card' }));
      const second = workflow.respond(responseInput(record, { action: 'accept', cardId: 'om_result_card' }));
      const outcomes = await Promise.allSettled([first, second]);
      expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'accepted', actorId: 'user_one' });
      expect((await readTaskReport(repositories.config, ctx.taskId))?.clearedAt).toBeTruthy();
      expect(getTasks).not.toHaveBeenCalled();
      expect(resolvePermission).not.toHaveBeenCalled();
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('permission interaction retry after Runtime pre-consumption faults', () => {
  const retryAfterFault = async (message: string) => {
    const { directory, repositories } = await openDatabase();
    try {
      const tasks = [runningTask()];
      const permissions: PermissionRequestData[] = [{ id: 'perm_retry', title: '写入文件', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }];
      const resolvePermission = vi.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce(undefined);
      const { runtime } = makeRuntime(tasks, permissions, resolvePermission);
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]!));
      const record = (await workflow.list('app_one'))[0]!;
      await expect(workflow.respond(responseInput(record, { action: 'approve' }))).rejects.toThrow(message);
      const pending = (await workflow.list('app_one'))[0]!;
      expect(pending).toMatchObject({ id: record.id, state: 'pending' });
      expect((service.update as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.objectContaining({ messageId: record.cardId, statusLabel: '待审批' }));
      await expect(workflow.respond(responseInput(pending, { action: 'approve' }))).resolves.toBe('执行端已接受本次批准。');
      expect(resolvePermission).toHaveBeenCalledTimes(2);
      expect((await workflow.list('app_one'))[0]).toMatchObject({ id: record.id, state: 'approved' });
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  };

  it('keeps the card pending when Runtime intent persistence fails before driver consumption', async () => {
    await retryAfterFault('intent save unavailable');
  });

  it('keeps the card pending when the Runtime driver throws before consuming the permission', async () => {
    await retryAfterFault('driver transport unavailable');
  });

  it('expires a permission when the Runtime reports an unconsumed driver rejection', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_false', title: '拒绝', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }];
      const { runtime } = makeRuntime([runningTask()], permissions, vi.fn(async () => false));
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]!));
      const record = (await workflow.list('app_one'))[0]!;
      await expect(workflow.respond(responseInput(record, { action: 'approve' }))).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'expired' });
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('structured ask cards (P0-2)', () => {
  interface StructuredHarness {
    directory: string;
    repositories: ReturnType<typeof createRepositories>;
    service: LarkCardService;
    reply: ReturnType<typeof vi.fn>;
    broker: RelayAskBroker;
    workflow: LarkWorkflowInteractions;
    ask: (index: number, choices?: RelayAskChoice[], multiple?: boolean, question?: string)
      => Promise<{ waiting: Promise<unknown>; askId: string; ctx: LarkInteractionContext; event: AgentEvent }>;
    cleanup: () => Promise<void>;
    cardAt: (index: number) => Record<string, any>;
  }

  const setupHarness = async (serviceOverride?: LarkCardService): Promise<StructuredHarness> => {
    const { directory, repositories } = await openDatabase();
    const { runtime } = makeRuntime([runningTask()], []);
    const { service, reply } = serviceOverride ? { service: serviceOverride, reply: vi.spyOn(serviceOverride, 'reply') } : makeService();
    const broker = new RelayAskBroker({ publish: async () => undefined }, createRelayAskStore(repositories.config));
    const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, broker, async () => true);
    const ask: StructuredHarness['ask'] = async (index, choices, multiple = false, question = '怎么继续？') => {
      // 先前提问可能仍在 pending，也可能已被回答：按「出现新 id」等待本次登记完成，
      // 不能只看 pending 数量，否则会取到上一个 ask 的 id。
      const before = new Set(broker.listPending().map(item => item.id));
      const waiting = broker.register({
        sessionId: 'ses_one', question, timeoutMs: 60_000,
        ...(choices ? { choices } : {}), ...(multiple ? { multiple: true } : {})
      });
      let registerError: unknown;
      void waiting.catch(error => { registerError = error; });
      await vi.waitFor(() => {
        if (registerError) throw registerError;
        if (!broker.listPending().some(item => !before.has(item.id))) throw new Error('提问尚未登记');
      });
      const askId = broker.listPending().find(item => !before.has(item.id))!.id;
      const ctx = context({ event: larkMessage({ messageId: `om_structured_${index}` }) });
      return { waiting, askId, ctx, event: agentEvent('text', { relay: 'ask', askId }) };
    };
    return {
      directory, repositories, service, reply, broker, workflow, ask,
      cleanup: async () => { broker.close(); await broker.flush(); repositories.close(); await rm(directory, { recursive: true, force: true }); },
      cardAt: index => reply.mock.calls[index]![0] as Record<string, any>
    };
  };

  const findRecord = async (workflow: LarkWorkflowInteractions, askId: string) =>
    (await workflow.list('app_one')).find(record => record.nativeId === askId)!;

  // 真实 service + broker + workflow；只在 HTTP 边界替换飞书，不启动任何连接。
  const mockLark = () => {
    const cards: Array<Record<string, any>> = [];
    const files: Array<{ uuid: string; content: string; messageId: string }> = [];
    const uploads: string[] = [];
    const requests: string[] = [];
    let fail: 'upload' | 'file' | 'card' | undefined;
    let number = 0;
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      const json = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
      if (path.includes('/auth/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake-token', expire: 7200 }));
      if (path.endsWith('/files')) {
        if (fail === 'upload') return new Response(JSON.stringify({ code: 230001, msg: 'synthetic upload failure' }), { status: 400 });
        uploads.push(await ((init!.body as FormData).get('file') as Blob).text());
        return json({ file_key: 'file_full' });
      }
      if (init?.method === 'PATCH') { cards.push(JSON.parse(JSON.parse(String(init.body)).content)); return json({}); }
      if (path.endsWith('/reply')) {
        const body = JSON.parse(String(init!.body));
        if (body.msg_type === 'file') {
          files.push({ uuid: body.uuid, content: body.content, messageId: path });
          if (fail === 'file') return new Response(JSON.stringify({ code: 230001, msg: 'synthetic file failure' }), { status: 400 });
        } else {
          if (fail === 'card') return new Response(JSON.stringify({ code: 230001, msg: 'synthetic card failure' }), { status: 400 });
          requests.push(String(init!.body));
          cards.push(JSON.parse(body.content));
        }
        return json({ message_id: `om_wire_${++number}` });
      }
      throw new Error(`Unexpected fake Lark request: ${path}`);
    });
    const service = createLarkCardService({ LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'fake', LARK_API_MAX_RETRIES: '0' }, fetcher);
    return { service, cards, files, uploads, requests, fail: (value?: typeof fail) => { fail = value; } };
  };

  it.each(['token', '429'] as const)('ask 卡片在 %s 等待后再次检查 live waiter，拒绝失效写入', async phase => {
    let h: StructuredHarness;
    let writes = 0;
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const path = String(url);
      if (path.includes('/auth/')) {
        if (phase === 'token') { h.broker.cancelSession('ses_one'); await h.broker.flush(); }
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake', expire: 7200 }));
      }
      if (path.endsWith('/reply')) {
        writes++;
        if (phase === '429' && writes === 1) {
          h.broker.cancelSession('ses_one'); await h.broker.flush();
          return new Response(JSON.stringify({ code: 99991400, msg: 'synthetic throttle' }), { status: 429, headers: { 'retry-after': '0' } });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_stale_ask' } }));
      }
      throw new Error(`Unexpected fake request ${path}`);
    });
    const service = createLarkCardService({ LARK_APP_ID: `cli_ask_guard_${phase}`, LARK_APP_SECRET: 'fake',
      LARK_API_RETRY_MAX_ATTEMPTS: '1', LARK_API_RETRY_BASE_MS: '1', LARK_API_RETRY_MAX_MS: '1' }, fetcher);
    h = await setupHarness(service);
    try {
      const ask = await h.ask(0);
      const result = await h.workflow.observe(ask.ctx, ask.event).then(() => undefined, error => error);
      expect(writes).toBe(phase === 'token' ? 0 : 1);
      expect(result).toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
    } finally { service.close(); await h.cleanup(); }
  });

  it.each([false, true])('真实卡链按 UTF-8 预算保留 6000 边界、中文 emoji 与全部选项（structured=%s）', async structuredAskCards => {
    const wire = mockLark(); const h = await setupHarness(wire.service);
    try {
      for (const [index, question] of ['a'.repeat(5999) + '尾', 'a'.repeat(6000) + '尾😀', '中文😀'.repeat(1200) + '完整尾部'].entries()) {
        const ask = await h.ask(index, [{ label: '允许', value: 'yes' }, { label: '禁止', value: 'no' }], false, question);
        await h.workflow.observe(ask.ctx, ask.event, { structuredAskCards });
        expect(JSON.stringify(wire.cards.at(-1))).toContain(question);
        expect(JSON.stringify(wire.cards.at(-1))).toContain('禁止');
        expect(Buffer.byteLength(JSON.stringify(wire.cards.at(-1)), 'utf8')).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
        const record = await findRecord(h.workflow, ask.askId);
        await h.workflow.respond(responseInput(record, { answer: structuredAskCards ? 'yes' : '允许' }));
        expect(JSON.stringify(wire.cards.at(-1))).toContain(question);
        expect(JSON.stringify(wire.cards.at(-1))).toContain('禁止');
      }
      expect(wire.uploads).toEqual([]);
    } finally { wire.service.close(); await h.cleanup(); }
  });

  it('按整个请求的二次 JSON 转义预算降级，引号较多也不越过卡片安全预算', async () => {
    const wire = mockLark(); const h = await setupHarness(wire.service);
    try {
      const question = '"'.repeat(10_000) + '中文😀尾部';
      const ask = await h.ask(0, undefined, false, question);
      await h.workflow.observe(ask.ctx, ask.event);
      expect(wire.uploads).toEqual([question]);
      expect(JSON.stringify(wire.cards[0])).toContain('以下是节选');
      expect(Buffer.byteLength(wire.requests[0]!, 'utf8')).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
    } finally { wire.service.close(); await h.cleanup(); }
  });

  it('结构化选项过大而全文纯文本能放下时保留所有选项，不上传附件', async () => {
    const h = await setupHarness();
    try {
      const choices = Array.from({ length: 50 }, (_, index) => ({ label: `选项${index}${'x'.repeat(150)}` }));
      const ask = await h.ask(0, choices);
      await h.workflow.observe(ask.ctx, ask.event);
      const card = h.cardAt(0);
      expect(card.elements.some((element: any) => element.tag === 'button' || element.tag === 'form')).toBe(false);
      for (const choice of choices) expect(JSON.stringify(card.elements)).toContain(choice.label);
      expect(h.service.uploadFile).not.toHaveBeenCalled();
    } finally { await h.cleanup(); }
  });

  it('选项说明计入整卡预算，结构化控件放不下时文本回退仍保留全部说明', async () => {
    const h = await setupHarness();
    try {
      const choices = Array.from({ length: 50 }, (_, index) => ({
        label: `选项${index}`, description: `说明${index}:${'d'.repeat(400)}`
      }));
      const ask = await h.ask(0, choices);
      await h.workflow.observe(ask.ctx, ask.event);
      const card = h.cardAt(0);
      expect(card.elements.some((element: any) => element.tag === 'button' || element.tag === 'form')).toBe(false);
      for (const choice of choices) expect(JSON.stringify(card.elements)).toContain(choice.description);
      expect(h.service.uploadFile).not.toHaveBeenCalled();
    } finally { await h.cleanup(); }
  });

  it.each([false, true])('完整问题和长选项共同超预算时附全文，关闭卡保留同一节选（structured=%s）', async structuredAskCards => {
    const wire = mockLark(); const h = await setupHarness(wire.service);
    try {
      const question = '中文😀'.repeat(1600) + '问题末尾禁止部署';
      const choices = Array.from({ length: 50 }, (_, i) => ({
        label: `选项${i}${'长'.repeat(180)}结尾`, value: `choice_${i}`, description: `说明${i}${'详'.repeat(20)}`
      }));
      const ask = await h.ask(0, choices, false, question);
      await h.workflow.observe(ask.ctx, ask.event, { structuredAskCards });
      expect(wire.uploads).toHaveLength(1);
      expect(wire.uploads[0]).toContain(question);
      for (const choice of choices) {
        expect(wire.uploads[0]).toContain(choice.label);
        expect(wire.uploads[0]).toContain(choice.description);
      }
      expect(wire.files).toHaveLength(1);
      const record = await findRecord(h.workflow, ask.askId);
      expect(JSON.stringify(wire.cards[0])).toContain('以下是节选');
      expect(JSON.stringify(wire.cards[0])).toContain('全文附件');
      expect(Buffer.byteLength(JSON.stringify(wire.cards[0]), 'utf8')).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
      expect(countCardComponents(wire.cards[0])).toBeLessThanOrEqual(larkCardSafeLimits.components);
      await h.workflow.respond(responseInput(record, { answer: structuredAskCards ? 'choice_49' : '已阅读附件，选择第50项' }));
      for (const element of record.askContentElements!) expect(JSON.stringify(wire.cards.at(-1))).toContain(JSON.stringify(element).slice(1, -1));
      expect(wire.uploads).toHaveLength(1); expect(wire.files).toHaveLength(1);
    } finally { wire.service.close(); await h.cleanup(); }
  });

  it('持久确认按预算截断 50 条长说明，保留全文附件和全部可点选项', async () => {
    // 50 次确认是互相独立的场景（不同 task/message、各自点一项）。每轮用独立内存库与 workflow 实例，
    // 共享同一个飞书 service 替身以累计投递次数；否则单实例的 defer/收尾会反复 list 出全部含 50 条
    // 千字符说明的记录，形成 O(n²) 序列化，单用例在共享负载下逼近 15s 超时。
    const { service, reply } = makeService();
    const choices = Array.from({ length: 50 }, (_, index) => ({
      label: `选项${index}`, value: `choice_${index}`, description: `说明${index}:${'详'.repeat(1000)}`
    }));
    for (let clicked = 0; clicked < choices.length; clicked++) {
      const { directory, repositories } = await openDatabase();
      const workflow = new LarkWorkflowInteractions(repositories.config, makeRuntime([], []).runtime, service, undefined, async () => true, {
        confirmationAvailable: async () => true, onConfirmation: async () => undefined
      });
      try {
        const deferred = await workflow.defer(context({ taskId: `task_long_${clicked}`, event: larkMessage({ messageId: `om_long_${clicked}` }) }), {
          sessionId: 'ses_one', question: '请选择一项', choices
        }, { prompt: '原始请求', cwd: '/work', scopeId: 'scope' });
        let record = (await workflow.get('app_one', deferred.askId))!;
        expect(record).toMatchObject({ state: 'pending', cardId: expect.any(String), durable: { choices } });
        const cardInput = reply.mock.calls.at(-1)![0];
        expect(record.askPendingElements).toEqual(cardInput.elements);
        const card = buildLarkCard(cardInput);
        const buttons = card.body.elements.filter((element: any) => element.tag === 'button');
        expect(buttons).toHaveLength(50);
        expect(buttons.map((element: any) => element.behaviors[0].value.answer)).toEqual(choices.map(choice => choice.value));
        expect(JSON.stringify(card)).toContain('全文附件');
        expect(JSON.stringify(card)).not.toContain(choices[0]!.description);
        expect(Buffer.byteLength(JSON.stringify({ msg_type: 'interactive', content: JSON.stringify(card) }), 'utf8')).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
        expect(countCardComponents(card)).toBeLessThanOrEqual(larkCardSafeLimits.components);
        const upload = vi.mocked(service.uploadFile).mock.calls.at(-1)![0] as any;
        const fullText = Buffer.from(upload.data).toString('utf8');
        for (const choice of choices) {
          expect(fullText).toContain(choice.label);
          expect(fullText).toContain(choice.description);
        }
        if (clicked === 0) {
          const snapshot = record.askPendingElements;
          const uploads = vi.mocked(service.uploadFile).mock.calls.length;
          await persistInteraction(repositories.config, { ...record, cardId: undefined, deliveryRetryAt: 0 });
          await workflow.reconcile('app_one');
          record = (await workflow.get('app_one', record.id))!;
          expect(record.askPendingElements).toEqual(snapshot);
          expect(reply.mock.calls.at(-1)![0].elements).toEqual(snapshot);
          expect(service.uploadFile).toHaveBeenCalledTimes(uploads);
        }
        await workflow.respond(responseInput(record, { answer: choices[clicked]!.value }));
        expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'answered', durable: { selected: [choices[clicked]!.value] } });
      } finally {
        workflow.close();
        repositories.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
    expect(service.uploadFile).toHaveBeenCalledTimes(50);
    expect(service.replyFile).toHaveBeenCalledTimes(50);
  });

  it.each(['upload', 'file', 'card'] as const)('附件或卡片失败后同 UUID 重试，已成功上传/发送的腿不重复（%s）', async failure => {
    const wire = mockLark(); const h = await setupHarness(wire.service);
    const date = vi.spyOn(Date, 'now'); const initial = Date.now();
    try {
      const ask = await h.ask(0, undefined, false, '中文😀'.repeat(4000) + '不能遗漏');
      wire.fail(failure);
      await expect(h.workflow.observe(ask.ctx, ask.event)).rejects.toThrow();
      expect(wire.cards).toHaveLength(0); // 附件失败时绝不声称全文已提供。
      const uploads = wire.uploads.length, files = wire.files.length;
      wire.fail(); date.mockReturnValue(initial + 6_000);
      await h.workflow.observe(ask.ctx, ask.event);
      expect(wire.uploads).toHaveLength(uploads || 1);
      expect(wire.files).toHaveLength(failure === 'file' ? files + 1 : 1);
      expect(new Set(wire.files.map(file => file.uuid)).size).toBe(1);
      expect(JSON.stringify(wire.cards[0])).toContain('以下是节选');
      await h.workflow.observe(ask.ctx, ask.event);
      expect(wire.cards).toHaveLength(1);
    } finally { date.mockRestore(); wire.service.close(); await h.cleanup(); }
  });

  it('保留 6000 字符之后的问题条件并在回答后重绘', async () => {
    const h = await setupHarness();
    try {
      const question = 'a'.repeat(6000) + '尾部条件😀';
      const ask = await h.ask(0, undefined, false, question);
      await h.workflow.observe(ask.ctx, ask.event);
      expect(JSON.stringify(h.cardAt(0).elements)).toContain('尾部条件😀');
      const record = await findRecord(h.workflow, ask.askId);
      await h.workflow.respond(responseInput(record, { answer: '已阅读全文' }));
      expect(JSON.stringify(vi.mocked(h.service.update).mock.calls)).toContain('尾部条件😀');
    } finally { await h.cleanup(); }
  });

  it('开关关闭时保留文本卡，选项仍以可读文本显示', async () => {
    const h = await setupHarness();
    try {
      const plain = await h.ask(0);
      const withChoices = await h.ask(1, [{ label: '跑测试' }, { label: '直接合并' }]);
      await h.workflow.observe(plain.ctx, plain.event, { structuredAskCards: false });
      await h.workflow.observe(withChoices.ctx, withChoices.event, { structuredAskCards: false });
      const classic = [
        { tag: 'markdown', content: '怎么继续？' },
        { tag: 'markdown', content: '请引用本卡片回复你的答案。' }
      ];
      expect(h.cardAt(0).elements.filter((element: any) => !element.content?.startsWith('回答截止时间'))).toEqual(classic);
      expect(h.cardAt(1).elements.filter((element: any) => !element.content?.startsWith('回答截止时间'))).toEqual([...classic,
        { tag: 'div', text: { tag: 'plain_text', content: '可选项：\n1. 跑测试\n2. 直接合并' } }
      ]);
      for (const card of [h.cardAt(0), h.cardAt(1)]) {
        expect(JSON.stringify(card.elements)).not.toContain('form');
        expect(card.elements.some((element: any) => element.tag === 'button')).toBe(false);
        expect(card.webBaseUrl).toBeUndefined();
      }
      const records = await h.workflow.list('app_one');
      expect(records).toHaveLength(2);
      expect(records.every(record => record.structured === undefined && record.multiple === undefined)).toBe(true);
    } finally { await h.cleanup(); }
  });

  it('单选：每个选项一个回调按钮，点按经同一 CAS 把选项 value 送达 broker', async () => {
    const h = await setupHarness();
    try {
      const single = await h.ask(0, [{ label: '跑全部测试', value: 'test' }, { label: '直接合并' }]);
      await h.workflow.observe(single.ctx, single.event);
      const card = h.cardAt(0);
      const buttons = card.elements.filter((element: any) => element.tag === 'button');
      expect(buttons.map((button: any) => button.text.content)).toEqual(['跑全部测试', '直接合并']);
      expect(card.elements.filter((element: any) => element.element_id?.startsWith('workflow_answer_choice_'))
        .map((element: any) => element.element_id)).toEqual(['workflow_answer_choice_0', 'workflow_answer_choice_1']);
      const record = await findRecord(h.workflow, single.askId);
      expect(buttons[0]).toMatchObject({ behaviors: [{ value: { dutydeck_workflow: 'answer', request_id: record.id, generation: record.boot, answer: 'test' } }] });
      expect(buttons[1]).toMatchObject({ behaviors: [{ value: { answer: '直接合并' } }] });
      expect(JSON.stringify(card.elements)).toContain('引用本卡片');
      expect(record).toMatchObject({ structured: true });
      expect(record.multiple).toBeUndefined();

      // 伪造回调值先于 CAS 被拒，卡片保持 pending 可继续点按
      await expect(h.workflow.respond(responseInput(record, { answer: 'not-an-option' })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_CHOICE_INVALID' });
      expect((await findRecord(h.workflow, single.askId)).state).toBe('pending');

      // 合法点按走与审批相同的 generation CAS + broker.answer，一次性决议
      const response = await h.workflow.respond(responseInput(record, { answer: 'test' }));
      expect(response).toBe('回答已送达原任务。');
      await expect(single.waiting).resolves.toMatchObject({ status: 'answered', answer: 'test' });

      // 引用卡片回复是自由文本兜底，不经过选项校验（低版本客户端入口）
      const quoted = await h.ask(1, [{ label: '选项甲' }]);
      await h.workflow.observe(quoted.ctx, quoted.event, { structuredAskCards: true });
      const quotedRecord = await findRecord(h.workflow, quoted.askId);
      await h.workflow.respond(responseInput(quotedRecord, { callback: false, cardId: undefined, generation: undefined, answer: '我自己的答案' }));
      await expect(quoted.waiting).resolves.toMatchObject({ status: 'answered', answer: '我自己的答案' });
    } finally { await h.cleanup(); }
  });

  it('多选：原生表单收集所选值，提交时经 selected 一次性 CAS 合并送达', async () => {
    const h = await setupHarness();
    try {
      const choices = [{ label: '甲', value: 'a' }, { label: '乙', value: 'b' }, { label: '丙', value: 'c' }];
      const multiple = await h.ask(0, choices, true);
      await h.workflow.observe(multiple.ctx, multiple.event, { structuredAskCards: true });
      const form = h.cardAt(0).elements.find((element: any) => element.tag === 'form');
      expect(form).toBeDefined();
      const select = form.elements.find((element: any) => element.tag === 'multi_select_static');
      expect(select).toMatchObject({ name: 'answer' });
      expect(select.options).toStrictEqual([
        { text: { tag: 'plain_text', content: '甲' }, value: 'a' },
        { text: { tag: 'plain_text', content: '乙' }, value: 'b' },
        { text: { tag: 'plain_text', content: '丙' }, value: 'c' }
      ]);
      const submit = form.elements.find((element: any) => element.tag === 'button');
      expect(submit).toMatchObject({ form_action_type: 'submit', behaviors: [{ value: { dutydeck_workflow: 'answer', multiple: true } }] });
      // form 必须位于卡片 body 根层级（JSON 2.0 不允许嵌进其它组件）
      const assembled = buildLarkCard({ state: 'running', permissionMode: 'ask', elements: h.cardAt(0).elements });
      expect(assembled.body.elements.some((element: any) => element.tag === 'form')).toBe(true);

      const record = await findRecord(h.workflow, multiple.askId);
      expect(record).toMatchObject({ structured: true, multiple: true });
      await expect(h.workflow.respond(responseInput(record, { selected: [] })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_CHOICE_INVALID' });
      await expect(h.workflow.respond(responseInput(record, { selected: ['a', 'x'] })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_CHOICE_INVALID' });
      expect((await findRecord(h.workflow, multiple.askId)).state).toBe('pending');

      await h.workflow.respond(responseInput(record, { selected: ['c', 'a', 'a'] }));
      // 去重后按提交顺序合并成一条答案文本
      await expect(multiple.waiting).resolves.toMatchObject({ status: 'answered', answer: 'c、a' });
    } finally { await h.cleanup(); }
  });

  it.each([false, true])('选项说明按 plain_text 原样展示，空白说明省略且答案值不变（multiple=%s）', async multiple => {
    const h = await setupHarness();
    try {
      const description = '**加粗** [链接](https://example.com) <at id=ou_nobody></at> \\ 保留';
      const choices = [
        { label: '甲', value: 'a', description: `  ${description}  ` },
        { label: '乙', value: 'b', description: '   ' },
        { label: '丙', value: 'c' }
      ];
      const ask = await h.ask(0, choices, multiple);
      await h.workflow.observe(ask.ctx, ask.event, { structuredAskCards: true });
      expect(h.broker.get(ask.askId)?.choices).toStrictEqual([
        { label: '甲', value: 'a', description }, { label: '乙', value: 'b' }, { label: '丙', value: 'c' }
      ]);
      const elements = h.cardAt(0).elements;
      if (multiple) {
        const form = elements.find((element: any) => element.tag === 'form');
        const select = form.elements.find((element: any) => element.tag === 'multi_select_static');
        expect(select.options).toStrictEqual([
          { text: { tag: 'plain_text', content: '甲' }, value: 'a', description: { tag: 'plain_text', content: description } },
          { text: { tag: 'plain_text', content: '乙' }, value: 'b' },
          { text: { tag: 'plain_text', content: '丙' }, value: 'c' }
        ]);
      } else {
        const first = elements.findIndex((element: any) => element.element_id === 'workflow_answer_choice_0');
        expect(elements[first + 1]).toStrictEqual({ tag: 'div', element_id: 'workflow_answer_choice_description_0',
          text: { tag: 'plain_text', content: description } });
        expect(elements[first + 2]).toMatchObject({ element_id: 'workflow_answer_choice_1', behaviors: [{ value: { answer: 'b' } }] });
        expect(elements[first + 3]).toMatchObject({ element_id: 'workflow_answer_choice_2', behaviors: [{ value: { answer: 'c' } }] });
      }
    } finally { await h.cleanup(); }
  });

  it('单选：卡片在选项之外带「其他」表单，填写后以文字为答案，点选项仍直接提交', async () => {
    const h = await setupHarness();
    try {
      const single = await h.ask(0, [{ label: '跑全部测试', value: 'test' }, { label: '直接合并' }]);
      await h.workflow.observe(single.ctx, single.event, { structuredAskCards: true });
      const elements = h.cardAt(0).elements;
      // 选项按钮仍在卡片根层级，不被表单吞掉。
      expect(elements.filter((element: any) => element.tag === 'button').map((button: any) => button.text.content)).toEqual(['跑全部测试', '直接合并']);
      const form = elements.find((element: any) => element.element_id === 'workflow_other_form');
      expect(form.tag).toBe('form');
      expect(form.elements.find((element: any) => element.tag === 'input')).toMatchObject({ name: 'other', input_type: 'multiline_text', max_length: 1000 });
      const submit = form.elements.find((element: any) => element.tag === 'button');
      const record = await findRecord(h.workflow, single.askId);
      expect(submit).toMatchObject({ form_action_type: 'submit', behaviors: [{ value: { dutydeck_workflow: 'answer', request_id: record.id, generation: record.boot, other: true } }] });
      expect(JSON.stringify(elements)).toContain('或在「其他」里填写后提交');
      const assembled = buildLarkCard({ state: 'running', permissionMode: 'ask', elements });
      expect(assembled.body.elements.some((element: any) => element.element_id === 'workflow_other_form')).toBe(true);

      // 空文本不烧掉这张卡；纯空白同样不算。
      await expect(h.workflow.respond(responseInput(record, { answer: undefined, other: '  ' })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_EMPTY' });
      expect((await findRecord(h.workflow, single.askId)).state).toBe('pending');

      // 超过输入框上限的文本不被接受，卡片保持 pending。
      await expect(h.workflow.respond(responseInput(record, { answer: undefined, other: '长'.repeat(1001) })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_TOO_LONG' });
      expect((await findRecord(h.workflow, single.askId)).state).toBe('pending');
      // 计数按字素：一个组合 emoji 是 7 个码点、11 个 UTF-16 码元，仍只算 1 个字符。
      const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
      await expect(h.workflow.respond(responseInput(record, { answer: undefined, other: family.repeat(1001) })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_TOO_LONG' });
      expect((await findRecord(h.workflow, single.askId)).state).toBe('pending');
      // 伪造回调：1 个字素但超过 64 KB 字节上限。
      await expect(h.workflow.respond(responseInput(record, { answer: undefined, other: `e${'\u0301'.repeat(40000)}` })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_TOO_LONG' });
      expect((await findRecord(h.workflow, single.askId)).state).toBe('pending');

      // 文字原样作为答案，即使它碰巧等于某个选项的序号。
      await h.workflow.respond(responseInput(record, { answer: undefined, other: '  先跑 2 号用例  ' }));
      await expect(single.waiting).resolves.toMatchObject({ status: 'answered', answer: '先跑 2 号用例' });
    } finally { await h.cleanup(); }
  });

  it('「其他」文字按字素计数：输入框放行的 1000 个组合 emoji，服务端照常接受', async () => {
    const h = await setupHarness();
    try {
      const single = await h.ask(0, [{ label: '跑全部测试', value: 'test' }]);
      await h.workflow.observe(single.ctx, single.event, { structuredAskCards: true });
      const record = await findRecord(h.workflow, single.askId);
      const other = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'.repeat(1000);
      await h.workflow.respond(responseInput(record, { answer: undefined, other }));
      await expect(single.waiting).resolves.toMatchObject({ status: 'answered', answer: other });
    } finally { await h.cleanup(); }
  });

  it('多选：「其他」输入在同一表单里，选项与文字分行标明后一次提交，只填文字也可提交', async () => {
    const h = await setupHarness();
    try {
      const choices = [{ label: '甲', value: 'a' }, { label: '乙', value: 'b' }];
      const merged = await h.ask(0, choices, true);
      const textOnly = await h.ask(1, choices, true);
      await h.workflow.observe(merged.ctx, merged.event, { structuredAskCards: true });
      await h.workflow.observe(textOnly.ctx, textOnly.event, { structuredAskCards: true });
      const form = h.cardAt(0).elements.find((element: any) => element.tag === 'form');
      expect(form.elements.map((element: any) => element.tag)).toEqual(['multi_select_static', 'input', 'button']);
      expect(form.elements[1]).toMatchObject({ name: 'other' });

      const mergedRecord = await findRecord(h.workflow, merged.askId);
      await h.workflow.respond(responseInput(mergedRecord, { answer: undefined, selected: ['b', 'a'], other: '再加一条' }));
      await expect(merged.waiting).resolves.toMatchObject({ status: 'answered', answer: '所选项：b、a\n补充文字：再加一条' });

      const textRecord = await findRecord(h.workflow, textOnly.askId);
      await expect(h.workflow.respond(responseInput(textRecord, { answer: undefined, selected: [], other: '  ' })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_CHOICE_INVALID' });
      // 选项值仍须在选项集合内，「其他」不能替伪造值开后门。
      await expect(h.workflow.respond(responseInput(textRecord, { answer: undefined, selected: ['x'], other: '文字' })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_CHOICE_INVALID' });
      await h.workflow.respond(responseInput(textRecord, { answer: undefined, selected: [], other: '都不选，我要别的' }));
      await expect(textOnly.waiting).resolves.toMatchObject({ status: 'answered', answer: '都不选，我要别的' });
    } finally { await h.cleanup(); }
  });

  it('带「其他」输入放不下整卡预算时，退回只有选项的版本，选项按钮不丢', async () => {
    const h = await setupHarness();
    try {
      // 预算判定是私有方法：让含「其他」表单的整卡一律超限，其余照常，验证回落顺序。
      const original = (h.workflow as any).withinAskCardBudget.bind(h.workflow);
      (h.workflow as any).withinAskCardBudget = (elements: any[], webBaseUrl?: string) =>
        !JSON.stringify(elements).includes('workflow_answer_other') && original(elements, webBaseUrl);
      const single = await h.ask(0, [{ label: '甲' }, { label: '乙' }]);
      const multiple = await h.ask(1, [{ label: '甲' }, { label: '乙' }], true);
      await h.workflow.observe(single.ctx, single.event, { structuredAskCards: true });
      await h.workflow.observe(multiple.ctx, multiple.event, { structuredAskCards: true });
      for (const index of [0, 1]) {
        const text = JSON.stringify(h.cardAt(index).elements);
        expect(text).not.toContain('workflow_answer_other');
        expect(text).toContain('点选下方选项提交；也可引用本卡片直接回复你的答案。');
      }
      expect(h.cardAt(0).elements.filter((element: any) => element.tag === 'button')).toHaveLength(2);
      expect(h.cardAt(1).elements.some((element: any) => element.tag === 'form')).toBe(true);
    } finally { await h.cleanup(); }
  });

  it('ADHD 提问卡不加「其他」输入，带上 other 的回调也不被采纳', async () => {
    const h = await setupHarness();
    try {
      const single = await h.ask(0, [{ label: '确认' }]);
      await h.workflow.observe(single.ctx, single.event, { structuredAskCards: true, adhdMode: true });
      const card = h.cardAt(0);
      expect(JSON.stringify(card.elements)).not.toContain('workflow_other');
      expect(JSON.stringify(card.elements)).not.toContain('"tag":"input"');
      const record = await findRecord(h.workflow, single.askId);
      expect(record.adhdMode).toBe(true);
      await expect(h.workflow.respond(responseInput(record, { answer: undefined, other: '自由文本' })))
        .rejects.toMatchObject({ code: 'LARK_ANSWER_CHOICE_INVALID' });
      expect((await findRecord(h.workflow, single.askId)).state).toBe('pending');
      await h.workflow.respond(responseInput(record, { answer: '确认' }));
      await expect(single.waiting).resolves.toMatchObject({ status: 'answered', answer: '确认' });
    } finally { await h.cleanup(); }
  });

  it('自由文本：无选项 ask 在开关开启时渲染 input 表单（max_length 1000），文本回答照常决议', async () => {
    const h = await setupHarness();
    try {
      const free = await h.ask(0);
      await h.workflow.observe(free.ctx, free.event, { structuredAskCards: true });
      const form = h.cardAt(0).elements.find((element: any) => element.tag === 'form');
      expect(form).toBeDefined();
      expect(JSON.stringify(h.cardAt(0).elements)).toContain('在下方填写答案并点击提交');
      expect(JSON.stringify(h.cardAt(0).elements)).not.toContain('点选下方选项');
      expect(form.elements.find((element: any) => element.tag === 'input'))
        .toMatchObject({ name: 'answer', input_type: 'multiline_text', max_length: 1000 });
      expect(form.elements.find((element: any) => element.tag === 'multi_select_static')).toBeUndefined();
      const submit = form.elements.find((element: any) => element.tag === 'button');
      expect(submit).toMatchObject({ form_action_type: 'submit', behaviors: [{ value: { dutydeck_workflow: 'answer' } }] });
      const record = await findRecord(h.workflow, free.askId);
      expect(record.structured).toBeUndefined();
      await h.workflow.respond(responseInput(record, { answer: '先只跑 smoke 用例' }));
      await expect(free.waiting).resolves.toMatchObject({ status: 'answered', answer: '先只跑 smoke 用例' });
    } finally { await h.cleanup(); }
  });

  it('升级前持久化的旧 ask 记录（无 structured 标记）：即使以卡片回调提交任意文本，也按自由文本接受', async () => {
    const h = await setupHarness();
    try {
      // broker 侧带选项，但交互记录是旧版本持久化的（没有 structured/multiple）
      const legacy = await h.ask(0, [{ label: '选项甲', value: 'a' }]);
      const record: LarkInteraction = {
        appId: 'app_one', sessionId: 'ses_one', taskId: 'task_one', turn: 1, event: larkMessage(),
        id: 'interaction_legacy', boot: h.workflow.boot, kind: 'ask', nativeId: legacy.askId,
        question: '怎么继续？', state: 'pending', cardId: 'om_legacy_card', updatedAt: new Date().toISOString()
      };
      await persistInteraction(h.repositories.config, record);
      await h.workflow.respond(responseInput(record, { cardId: 'om_legacy_card', answer: '完全自由的文本' }));
      await expect(legacy.waiting).resolves.toMatchObject({ status: 'answered', answer: '完全自由的文本' });
    } finally { await h.cleanup(); }
  });

  it('CAS：重复回调只决议一次，第二击只拿到 stale，冻结只画一次', async () => {
    const h = await setupHarness();
    try {
      const single = await h.ask(0, [{ label: '跑全部测试', value: 'test', description: '先验证再合并' }, { label: '直接合并' }]);
      await h.workflow.observe(single.ctx, single.event, { structuredAskCards: true });
      expect(JSON.stringify(h.cardAt(0).elements)).toContain('先验证再合并');
      const record = await findRecord(h.workflow, single.askId);
      const outcomes = await Promise.allSettled([
        h.workflow.respond(responseInput(record, { answer: 'test' })),
        h.workflow.respond(responseInput(record, { answer: 'test' }))
      ]);
      expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
      expect((outcomes.find(outcome => outcome.status === 'rejected') as PromiseRejectedResult).reason)
        .toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      await expect(single.waiting).resolves.toMatchObject({ status: 'answered', answer: 'test' });
      expect(h.broker.get(single.askId)).toMatchObject({ status: 'answered' });
      // renderClosed 只画一次冻结卡，第二击不产生重复 PATCH
      expect(h.service.update).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(vi.mocked(h.service.update).mock.calls)).toContain('先验证再合并');
    } finally { await h.cleanup(); }
  });

  it('过期 generation 的回调只被拒绝，不触碰 broker，当前代点击仍正常决议', async () => {
    const h = await setupHarness();
    try {
      const single = await h.ask(0, [{ label: '跑全部测试', value: 'test' }]);
      await h.workflow.observe(single.ctx, single.event, { structuredAskCards: true });
      const record = await findRecord(h.workflow, single.askId);
      await expect(h.workflow.respond(responseInput(record, { generation: 'boot_other' })))
        .rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      expect(h.broker.get(single.askId)?.status).toBe('pending');
      expect(h.service.update).not.toHaveBeenCalled();
      await h.workflow.respond(responseInput(record, { answer: 'test' }));
      await expect(single.waiting).resolves.toMatchObject({ status: 'answered', answer: 'test' });
    } finally { await h.cleanup(); }
  });

  it('发送卡片期间超时收敛仍绑定消息并移除刚发出的按钮', async () => {
    const h = await setupHarness();
    let deliver!: (value: { messageId: string }) => void;
    try {
      h.reply.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
      const ask = await h.ask(0, [{ label: '继续', description: '保留当前上下文' }]);
      const sending = h.workflow.observe(ask.ctx, ask.event);
      await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(1));
      await h.workflow.expireTask(ask.ctx.appId, ask.ctx.taskId);
      deliver({ messageId: 'om_delayed_card' });
      await sending;
      expect(await findRecord(h.workflow, ask.askId)).toMatchObject({ state: 'expired', cardId: 'om_delayed_card' });
      expect(h.service.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_delayed_card', statusLabel: '已失效' }));
      expect(JSON.stringify(vi.mocked(h.service.update).mock.calls)).not.toContain('callback');
      expect(JSON.stringify(vi.mocked(h.service.update).mock.calls)).toContain('保留当前上下文');
    } finally { await h.cleanup(); }
  });

  it('取消后重绘仍保留选项说明', async () => {
    const h = await setupHarness();
    try {
      const ask = await h.ask(0, [{ label: '继续', description: '取消前可见的说明' }]);
      await h.workflow.observe(ask.ctx, ask.event);
      h.broker.cancelSession('ses_one', '测试取消');
      await expect(ask.waiting).resolves.toMatchObject({ status: 'cancelled' });
      await h.workflow.reconcile('app_one');
      expect(JSON.stringify(vi.mocked(h.service.update).mock.calls)).toContain('取消前可见的说明');
      expect(JSON.stringify(vi.mocked(h.service.update).mock.calls)).not.toContain('callback');
    } finally { await h.cleanup(); }
  });

  it.each([false, true])('选项集超预算回落文字且24KB/180内（multiple=%s）', async multiple => {
    const h = await setupHarness();
    try {
      // 50 个近 200 字选项（relay schema 上限）：每个选项在按钮里出现两次（文案 + 回调值），
      // 整卡约 30KB，触发字节预算回落。
      const choices: RelayAskChoice[] = Array.from({ length: 50 }, (_, index) =>
        ({ label: `选项${String(index).padStart(2, '0')}${'内'.repeat(195)}` }));
      const oversized = await h.ask(0, choices, multiple);
      await h.workflow.observe(oversized.ctx, oversized.event, { structuredAskCards: true });
      const card = h.cardAt(0);
      expect(card.elements.some((element: any) => element.tag === 'form')).toBe(false);
      expect(card.elements.some((element: any) => element.tag === 'button')).toBe(false);
      expect(card.elements).toContainEqual({ tag: 'markdown', content: '请引用本卡片回复你的答案。' });
      expect(JSON.stringify(card.elements)).toContain('可选项：');
      expect(JSON.stringify(card.elements)).toMatch(/还有 \d+ 个选项未展示/);
      // 回落卡真整卡试算必须达标，不能把超预算内容原样发给飞书
      const assembled = buildLarkCard({
        state: 'running', statusLabel: '待回答', awaitingHuman: true, readOnly: true,
        taskName: 'Agent 需要你的回答', permissionMode: 'ask', elements: card.elements
      });
      expect(Buffer.byteLength(JSON.stringify(assembled), 'utf8')).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
      expect(countCardComponents(assembled)).toBeLessThanOrEqual(larkCardSafeLimits.components);
    } finally { await h.cleanup(); }
  });

  it('群 @ 开启且选项超预算回落时：@ 元素保留、问题正文不被提示语下标错位覆盖', async () => {
    const h = await setupHarness();
    try {
      // 同预算体量（约 30KB）触发回落；同时开启群 @：元素序列变为 [group_mention, 问题正文, hint]。
      const choices: RelayAskChoice[] = Array.from({ length: 50 }, (_, index) =>
        ({ label: `选项${String(index).padStart(2, '0')}${'内'.repeat(195)}` }));
      const oversized = await h.ask(0, choices, false, '请选择发布范围');
      const groupCtx = context({ event: larkMessage({ messageId: 'om_group_ask', senderOpenId: 'ou_alice' }) });
      await h.workflow.observe(groupCtx, oversized.event, { structuredAskCards: true, groupMention: true });
      const card = h.cardAt(0);
      expect(card.elements[0]).toMatchObject({ tag: 'markdown', element_id: 'group_mention', content: '<at id=ou_alice></at>' });
      // 回落只能替换 hint 自身：严禁按固定下标写 elements[1]，否则群 @ 开启时覆盖的是问题正文。
      expect(card.elements[1]).toEqual({ tag: 'markdown', content: '请选择发布范围' });
      expect(card.elements.some((element: any) => element.tag === 'form')).toBe(false);
      expect(card.elements).toContainEqual({ tag: 'markdown', content: '请引用本卡片回复你的答案。' });
      expect(JSON.stringify(card.elements)).not.toContain('点选下方选项');
    } finally { await h.cleanup(); }
  });

  it('组件计数与 service.ts 同口径：带 tag 的对象递归计 1', () => {
    expect(countCardComponents([{ tag: 'a' }, { tag: 'b', children: [{ tag: 'c' }] }])).toBe(3);
    expect(countCardComponents(Array.from({ length: 181 }, () => ({ tag: 'markdown' })))).toBe(181);
  });

  it('webBaseUrl 仅在开关开启且地址合法时透传，未配置/非法/开关关闭均不渲染', async () => {
    const h = await setupHarness();
    try {
      const withChoices = await h.ask(0, [{ label: '选项甲' }]);
      await h.workflow.observe(withChoices.ctx, withChoices.event,
        { structuredAskCards: true, webBaseUrl: 'https://dutydeck.example.com' });
      expect(h.cardAt(0).webBaseUrl).toBe('https://dutydeck.example.com');

      const illegal = await h.ask(1, [{ label: '选项乙' }]);
      await h.workflow.observe(illegal.ctx, illegal.event,
        { structuredAskCards: true, webBaseUrl: 'javascript:alert(1)' });
      expect(h.cardAt(1).webBaseUrl).toBeUndefined();

      const flagOff = await h.ask(2, [{ label: '选项丙' }]);
      await h.workflow.observe(flagOff.ctx, flagOff.event,
        { structuredAskCards: false, webBaseUrl: 'https://dutydeck.example.com' });
      expect(h.cardAt(2).webBaseUrl).toBeUndefined();

      const trimmed = await h.ask(3);
      await h.workflow.observe(trimmed.ctx, trimmed.event,
        { structuredAskCards: true, webBaseUrl: '  https://x.example.com  ' });
      expect(h.cardAt(3).webBaseUrl).toBe('https://x.example.com');
    } finally { await h.cleanup(); }
  });
});

describe('过期卡持久修复与结果附件引用', () => {
  it('旧expired记录在重启修复失败后可重试，成功只更新一次且无按钮', async () => {
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    const { directory, repositories } = await openDatabase();
    try {
      const { runtime } = makeRuntime([], []);
      const { service } = makeService();
      const update = vi.mocked(service.update);
      update.mockRejectedValueOnce(new Error('temporary network error'));
      await persistInteraction(repositories.config, interaction({ state: 'expired', expiresAt: '2026-09-16T01:00:00.000Z' }));
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.initialize('app_one');
      await workflow.reconcile('app_one');
      expect(update).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(at + 5_000);
      await workflow.reconcile('app_one');
      await workflow.reconcile('app_one');
      expect(update).toHaveBeenCalledTimes(2);
      expect(update.mock.calls[1]![0]).toMatchObject({ statusLabel: '已失效', readOnly: true });
      expect(JSON.stringify(update.mock.calls[1])).toContain('2026/9/16 09:00:00（北京时间）');
      expect(JSON.stringify(update.mock.calls[1])).not.toContain('callback');
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('摘要和附件引用同一旧验收，鉴权与一次性决议不变，附件不能伪造主卡回调', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const { runtime, resolvePermission } = makeRuntime([], []);
      const { service } = makeService();
      const authorize = vi.fn(async (_record: LarkInteraction, actor: string) => actor === 'user_one');
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, authorize);
      const ctx = context();
      await persistInteraction(repositories.config, legacyResult(ctx));
      await Promise.all([workflow.result(ctx, 'om_summary', ['om_attachment']), workflow.result(ctx, 'om_summary', ['om_attachment'])]);
      await workflow.result(ctx, 'om_summary'); // refresh without attachment argument preserves its quoted entry
      const summary = await workflow.quoted(ctx.appId, larkMessage({ parentId: 'om_summary' }));
      const attached = await workflow.quoted(ctx.appId, larkMessage({ parentId: 'om_attachment' }));
      expect(summary?.id).toBeTruthy();
      expect(attached).toEqual(summary);
      expect(await workflow.quoted('app_two', larkMessage({ parentId: 'om_attachment' }))).toBeUndefined();
      expect(await workflow.quoted(ctx.appId, larkMessage({ parentId: 'om_attachment', chatId: 'oc_other' }))).toBeUndefined();
      await expect(workflow.respond(responseInput(summary!, { action: 'accept', actorId: 'other', callback: false }))).rejects.toMatchObject({ code: 'LARK_INTERACTION_DENIED' });
      await expect(workflow.respond(responseInput(summary!, { action: 'accept', cardId: 'om_attachment' }))).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      await workflow.respond(responseInput(attached!, { action: 'accept', callback: false }));
      await expect(workflow.respond(responseInput(summary!, { action: 'accept', callback: false }))).rejects.toMatchObject({ code: 'LARK_INTERACTION_EXPIRED' });
      expect(resolvePermission).not.toHaveBeenCalled();
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });
});

describe('conservative urgency in workflow interactions', () => {
  it('deduplicates overlapping persisted scans and restores the hourly limit in a fresh manager', async () => {
    const { directory, repositories } = await openDatabase();
    let release!: () => void;
    const response = new Promise<void>(resolve => { release = resolve; });
    let first: ReturnType<LarkWorkflowInteractions['checkAndUrgePending']> | undefined;
    try {
      const now = Date.now();
      const { runtime } = makeRuntime([], []);
      const { service } = makeService();
      const urgentApp = vi.fn().mockResolvedValue({ invalidUserIdList: [] }).mockImplementationOnce(async () => {
        await response;
        return { invalidUserIdList: [] };
      });
      service.urgentApp = urgentApp;
      const options = { urgent: { thresholdMs: 60_000, maxPerHourPerChat: 1 } };
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true, options);
      for (const id of ['urgent_one', 'urgent_two']) {
        await persistInteraction(repositories.config, interaction({
          id, cardId: `om_${id}`, cardCreatedAt: new Date(now - 120_000).toISOString(),
          event: larkMessage({ senderOpenId: 'ou_requester' })
        }));
      }
      const [snapshot, otherSnapshot] = await Promise.all([workflow.list('app_one'), workflow.list('app_one')]);
      expect(snapshot).toEqual(otherSnapshot);
      expect(snapshot[0]).not.toBe(otherSnapshot[0]);
      first = workflow.checkAndUrgePending('app_one', { now });
      await vi.waitFor(() => expect(urgentApp).toHaveBeenCalledOnce());
      const overlapping = await workflow.checkAndUrgePending('app_one', { now });
      expect(overlapping.urged).toEqual([]);
      expect(overlapping.skippedNotEligible).toHaveLength(1);
      expect(overlapping.skippedRateLimited).toHaveLength(1);
      expect(urgentApp).toHaveBeenCalledOnce();
      release();
      expect((await first).urged).toHaveLength(1);
      const persisted = await workflow.list('app_one');
      expect(persisted.filter(record => record.urgentAt === new Date(now).toISOString())).toHaveLength(1);

      const restarted = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true, options);
      const afterRestart = await restarted.checkAndUrgePending('app_one', { now: now + 60_000 });
      expect(afterRestart.urged).toEqual([]);
      expect(afterRestart.skippedRateLimited).toHaveLength(1);
      expect(urgentApp).toHaveBeenCalledOnce();
    } finally {
      release();
      await first;
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('is disabled by default and reconcile makes zero urgentApp calls', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_default_off', title: '执行受控操作', status: 'pending' }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const urgentApp = vi.fn().mockResolvedValue({ invalidUserIdList: [] });
      const service = { reply: vi.fn(async () => ({ messageId: 'om_card_off' })), update: vi.fn(async () => {}), urgentApp } as unknown as LarkCardService;
      // Default: no urgent option passed -> must be OFF by default
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);

      const ctx = context({ event: larkMessage({ senderOpenId: 'ou_requester' }) });
      await workflow.observe(ctx, agentEvent('permission_request', permissions[0]));

      // 15 minutes later (well past default 10min threshold)
      const fifteenMinLater = Date.now() + 15 * 60 * 1000;
      const viNow = vi.spyOn(Date, 'now').mockReturnValue(fifteenMinLater);
      try {
        // Reconcile must not make any urgentApp calls!
        await workflow.reconcile(ctx.appId);
        expect(urgentApp).not.toHaveBeenCalled();

        // checkAndUrgePending returns empty result and does not call urgentApp
        const result = await workflow.checkAndUrgePending(ctx.appId, { now: fifteenMinLater });
        expect(result.checked).toBe(0);
        expect(result.urged).toHaveLength(0);
        expect(urgentApp).not.toHaveBeenCalled();
      } finally {
        viNow.mockRestore();
      }
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('runs urgency in reconcile when explicitly enabled', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_enabled_on', title: '执行受控操作', status: 'pending' }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const urgentApp = vi.fn().mockResolvedValue({ invalidUserIdList: [] });
      const service = { reply: vi.fn(async () => ({ messageId: 'om_card_on' })), update: vi.fn(async () => {}), urgentApp } as unknown as LarkCardService;
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true, {
        urgent: true
      });

      const ctx = context({ event: larkMessage({ senderOpenId: 'ou_requester' }) });
      await workflow.observe(ctx, agentEvent('permission_request', permissions[0]));

      // 15 minutes later
      const fifteenMinLater = Date.now() + 15 * 60 * 1000;
      const viNow = vi.spyOn(Date, 'now').mockReturnValue(fifteenMinLater);
      try {
        await workflow.reconcile(ctx.appId);
        expect(urgentApp).toHaveBeenCalledTimes(1);
        expect(urgentApp).toHaveBeenCalledWith({
          messageId: 'om_card_on',
          userIdList: ['ou_requester'],
          userIdType: 'open_id'
        });
      } finally {
        viNow.mockRestore();
      }
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('urges pending cards that exceeded the 10-minute threshold when explicitly enabled and persists urgentAt', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_urgent', title: '执行受控操作', status: 'pending' }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const urgentApp = vi.fn().mockResolvedValue({ invalidUserIdList: [] });
      const service = { reply: vi.fn(async () => ({ messageId: 'om_card_perm' })), update: vi.fn(), urgentApp } as unknown as LarkCardService;
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true, {
        urgent: true
      });

      const ctx = context({ event: larkMessage({ senderOpenId: 'ou_requester' }) });
      await workflow.observe(ctx, agentEvent('permission_request', permissions[0]));

      // 5 minutes later: should not urge yet
      const fiveMinLater = Date.now() + 5 * 60 * 1000;
      const resultEarly = await workflow.checkAndUrgePending(ctx.appId, { now: fiveMinLater });
      expect(resultEarly.urged).toHaveLength(0);
      expect(urgentApp).not.toHaveBeenCalled();

      // 12 minutes later: should urge
      const twelveMinLater = Date.now() + 12 * 60 * 1000;
      const resultUrged = await workflow.checkAndUrgePending(ctx.appId, { now: twelveMinLater });
      expect(resultUrged.urged).toHaveLength(1);
      expect(urgentApp).toHaveBeenCalledWith({
        messageId: 'om_card_perm',
        userIdList: ['ou_requester'],
        userIdType: 'open_id'
      });

      // Subsequent check: already urged, should skip
      const resultDuplicate = await workflow.checkAndUrgePending(ctx.appId, { now: twelveMinLater + 60000 });
      expect(resultDuplicate.urged).toHaveLength(0);
      expect(urgentApp).toHaveBeenCalledTimes(1);

      // Verify persistent record has urgentAt set
      const records = await workflow.list(ctx.appId);
      expect(records[0]?.urgentAt).toBeDefined();
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('supports configuring custom thresholdMs and maxPerHourPerChat via options.urgent', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions: PermissionRequestData[] = [{ id: 'perm_custom', title: '执行受控操作', status: 'pending' }];
      const { runtime } = makeRuntime([runningTask()], permissions);
      const urgentApp = vi.fn().mockResolvedValue({ invalidUserIdList: [] });
      const service = { reply: vi.fn(async () => ({ messageId: 'om_card_custom' })), update: vi.fn(), urgentApp } as unknown as LarkCardService;

      // Custom 3-minute threshold
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true, {
        urgent: { thresholdMs: 3 * 60 * 1000, maxPerHourPerChat: 1 }
      });

      const ctx = context({ event: larkMessage({ senderOpenId: 'ou_requester' }) });
      await workflow.observe(ctx, agentEvent('permission_request', permissions[0]));

      // 4 minutes later: exceeds 3-minute custom threshold, so should urge
      const fourMinLater = Date.now() + 4 * 60 * 1000;
      const result = await workflow.checkAndUrgePending(ctx.appId, { now: fourMinLater });
      expect(result.urged).toHaveLength(1);
      expect(urgentApp).toHaveBeenCalledTimes(1);
    } finally {
      repositories.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});


describe('过期审批跟随权威恢复状态', () => {
  it('blocked and manually settled unknown requests show consistent cards and callback errors without approving', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const { runtime, resolvePermission } = makeRuntime([runningTask({ status: 'reconcile_required' })], []);
      const recovery = vi.fn(async () => ({ status: 'reconcile_required', blockers: [{ code: 'DRIVER_RESOURCE_UNSAFE' }], resolvedUnknown: false }));
      runtime.getTaskRecovery = recovery;
      const { service } = makeService();
      const record = interaction({ kind: 'permission', state: 'expired' });
      await persistInteraction(repositories.config, record);
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.initialize('app_one');
      expect(JSON.stringify(vi.mocked(service.update).mock.calls)).toContain('原任务已保留，可以请管理员核对');
      expect(JSON.stringify(vi.mocked(service.update).mock.calls)).not.toContain('重新提问');
      // 审批卡上没有转到新会话的按钮，正文也不提。
      expect(JSON.stringify(vi.mocked(service.update).mock.calls)).not.toContain('在新会话中');
      await expect(workflow.respond(responseInput(record, { action: 'approve' }))).rejects.toThrow('原任务已保留');
      recovery.mockResolvedValue({ status: 'reconcile_required', blockers: [], resolvedUnknown: true });
      await workflow.reconcile('app_one');
      expect(JSON.stringify(vi.mocked(service.update).mock.calls.at(-1))).toContain('可以直接发新消息继续');
      await expect(workflow.respond(responseInput(record, { action: 'approve' }))).rejects.toThrow('结果未确认');
      expect(resolvePermission).not.toHaveBeenCalled();
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });
});

describe('权限卡截止时间与自动拒绝', () => {
  const minute = 60_000;
  const hour = 60 * minute;
  const reason = '超过 24 小时未处理，已自动拒绝';
  const livePermissions = (id: string) => {
    const permissions: PermissionRequestData[] = [{ id, title: '写入配置', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }];
    const resolvePermission = vi.fn(async (_sessionId: string, permissionId: string) => {
      const index = permissions.findIndex(item => item.id === permissionId);
      if (index >= 0) permissions.splice(index, 1);
      return undefined;
    });
    return { permissions, ...makeRuntime([runningTask()], permissions, resolvePermission as any) };
  };
  const replies = (reply: ReturnType<typeof makeService>['reply']) => reply.mock.calls.map(call => (call as unknown as [Record<string, any>])[0]);

  it('权限卡末尾用 notation 脚注提示按钮无响应时可引用本卡回复 /approve 或 /reject', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const { permissions, runtime } = livePermissions('perm_fallback_hint');
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context({ event: larkMessage({ senderOpenId: 'ou_alice' }) }), agentEvent('permission_request', permissions[0]));
      const card = replies(reply)[0]!;
      const hintIndex = card.elements.findIndex((element: any) => typeof element.content === 'string' && element.content.includes('按钮无响应时'));
      expect(hintIndex).toBeGreaterThanOrEqual(0);
      const hint = card.elements[hintIndex] as Record<string, any>;
      expect(hint).toMatchObject({ tag: 'markdown', text_size: 'notation' });
      // 兜底行只是静态说明：不注册 element_id，不参与回调与元素顺序断言。
      expect(hint.element_id).toBeUndefined();
      expect(hint.content).toContain('/approve');
      expect(hint.content).toContain('/reject');
      const deadlineIndex = card.elements.findIndex((element: any) => element.element_id === 'workflow_deadline');
      expect(deadlineIndex).toBeGreaterThanOrEqual(0);
      expect(hintIndex).toBe(deadlineIndex + 1);
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('话题静音时审批卡照发，满 30 分钟不发提醒，24 小时上限不变', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.parse('2026-09-25T02:00:00.000Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const { permissions, runtime, resolvePermission } = livePermissions('perm_muted');
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      const event = larkMessage({ senderOpenId: 'ou_requester', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root' });
      await setTopicMute(repositories.config, 'app_one', event.chatId, ['om_root', 'omt_topic'], { muted: true, by: 'ou_requester', at: new Date(at).toISOString() });
      await workflow.observe(context({ event }), agentEvent('permission_request', permissions[0]));
      expect(reply).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(at + 31 * minute);
      await workflow.reconcile('app_one', 'task_one');
      expect(reply).toHaveBeenCalledTimes(1);
      expect(resolvePermission).not.toHaveBeenCalled();
      clock.mockReturnValue(at + 24 * hour);
      await workflow.reconcile('app_one', 'task_one');
      expect(resolvePermission).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('写入 24 小时上限，满 30 分钟提醒一次且继续等待，到 24 小时才带原因经 runtime 拒绝并把原卡改成已过期，不另发消息', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.parse('2026-09-25T02:00:00.000Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      expect(larkPermissionTimeoutReason).toBe(reason);
      const { permissions, runtime, resolvePermission } = livePermissions('perm_deadline');
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      // 提醒只发给能批准的人：夹具带上发起人，authorize 放行即发起人能批准。
      await workflow.observe(context({ event: larkMessage({ senderOpenId: 'ou_requester' }) }), agentEvent('permission_request', permissions[0]));
      let [record] = await workflow.list('app_one');
      expect(record!.expiresAt).toBe(new Date(at + 24 * hour).toISOString());
      expect(JSON.stringify(replies(reply)[0])).toContain('任务会一直等待审批：30 分钟无人处理会提醒一次，超过 24 小时未处理才自动拒绝（2026/9/26 10:00:00（北京时间））。');
      expect(JSON.stringify(replies(reply)[0])).not.toContain('到时仍未处理将自动拒绝');

      clock.mockReturnValue(at + 29 * minute);
      await workflow.reconcile('app_one', 'task_one');
      expect(reply).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(at + 30 * minute);
      await workflow.reconcile('app_one', 'task_one');
      await workflow.reconcile('app_one', 'task_one');
      expect(reply).toHaveBeenCalledTimes(2);
      expect(replies(reply)[1]).toMatchObject({ messageId: record!.cardId, idempotencyKey: `workflow_remind_${record!.id}` });
      const reminder = JSON.stringify(replies(reply)[1]);
      expect(reminder).toContain('这条审批已等待 30 分钟');
      expect(reminder).toContain('任务仍在等待，不会因为这次提醒被拒绝；超过 24 小时（2026/9/26 10:00:00（北京时间））仍未处理才自动拒绝。');
      expect((await workflow.list('app_one'))[0]!.remindedAt).toBe(new Date(at + 30 * minute).toISOString());
      expect(resolvePermission).not.toHaveBeenCalled();

      // 原先 30 分钟就拒绝；现在过了几个小时仍在等，也不再重复提醒。
      for (const elapsed of [31 * minute, 6 * hour, 24 * hour - 1_000]) {
        clock.mockReturnValue(at + elapsed);
        await workflow.reconcile('app_one', 'task_one');
      }
      expect(resolvePermission).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledTimes(2);
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'pending' });

      clock.mockReturnValue(at + 24 * hour);
      await workflow.reconcile('app_one', 'task_one');
      expect(resolvePermission).toHaveBeenCalledExactlyOnceWith('ses_one', 'perm_deadline', false, reason);
      [record] = await workflow.list('app_one');
      expect(record).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
      const closed = vi.mocked(service.update).mock.calls.at(-1)![0] as Record<string, any>;
      expect(closed).toMatchObject({ messageId: record!.cardId, statusLabel: '已过期' });
      expect(JSON.stringify(closed)).toContain('超时自动拒绝 · 10:00');
      expect(JSON.stringify(closed)).toContain('超过 24 小时未处理，这次操作没有执行，不再接受批准；需要的话请重新发起。');
      expect(JSON.stringify(closed)).not.toContain('允许本次');
      // 超时说明只原位改审批卡，不再另发一条消息。
      expect(reply).toHaveBeenCalledTimes(2);

      await workflow.reconcile('app_one', 'task_one');
      expect(reply).toHaveBeenCalledTimes(2);
      await expect(workflow.respond(responseInput(record!, { action: 'approve' }))).rejects.toThrow('超时自动拒绝');
      expect(resolvePermission).toHaveBeenCalledOnce();
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('截止后对账前的迟到批准按超时收尾，不会把批准送达执行端', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const { permissions, runtime, resolvePermission } = livePermissions('perm_late');
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]));
      const [record] = await workflow.list('app_one');
      clock.mockReturnValue(at + 24 * hour + 1_000);
      await expect(workflow.respond(responseInput(record!, { action: 'approve' }))).rejects.toThrow('超时自动拒绝');
      expect(resolvePermission).toHaveBeenCalledExactlyOnceWith('ses_one', 'perm_late', false, reason);
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('执行端暂时没接住拒绝时保持待审批，下一次对账再拒', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const { permissions, runtime, resolvePermission } = livePermissions('perm_retry');
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.observe(context(), agentEvent('permission_request', permissions[0]));
      clock.mockReturnValue(at + 24 * hour + minute);
      resolvePermission.mockRejectedValueOnce(Object.assign(new Error('intent write failed'), { code: 'EVENT_WRITE_FAILED' }));
      await workflow.reconcile('app_one', 'task_one');
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'pending' });
      expect((await workflow.list('app_one'))[0]!.timedOutAt).toBeUndefined();
      await workflow.reconcile('app_one', 'task_one');
      expect(resolvePermission).toHaveBeenCalledTimes(2);
      expect((await workflow.list('app_one'))[0]).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('协调器重建后沿用持久化的截止时间与提醒记录，不重新计时', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const { permissions, runtime, resolvePermission } = livePermissions('perm_restart');
      const first = makeService();
      const before = new LarkWorkflowInteractions(repositories.config, runtime, first.service, undefined, async () => true);
      await before.observe(context(), agentEvent('permission_request', permissions[0]));
      clock.mockReturnValue(at + 31 * minute);
      await before.reconcile('app_one', 'task_one');
      const [original] = await before.list('app_one');
      expect(original!.remindedAt).toBeDefined();
      expect(original!.expiresAt).toBe(new Date(at + 24 * hour).toISOString());

      clock.mockReturnValue(at + 2 * hour);
      const second = makeService();
      const after = new LarkWorkflowInteractions(repositories.config, runtime, second.service, undefined, async () => true);
      await after.initialize('app_one');
      expect((await after.list('app_one'))[0]).toMatchObject({ state: 'expired' });
      expect((await after.list('app_one'))[0]!.timedOutAt).toBeUndefined();
      expect(resolvePermission).not.toHaveBeenCalled();
      await after.observe(context(), agentEvent('permission_request', permissions[0]));
      const renewed = (await after.list('app_one')).find(item => item.boot === after.boot)!;
      expect(renewed).toMatchObject({ state: 'pending', expiresAt: original!.expiresAt, remindedAt: original!.remindedAt });
      await after.reconcile('app_one', 'task_one');
      expect(second.reply).toHaveBeenCalledOnce();

      clock.mockReturnValue(at + 24 * hour - minute);
      await after.reconcile('app_one', 'task_one');
      expect(second.reply).toHaveBeenCalledOnce();
      expect(resolvePermission).not.toHaveBeenCalled();
      clock.mockReturnValue(at + 24 * hour);
      await after.reconcile('app_one', 'task_one');
      expect(resolvePermission).toHaveBeenCalledExactlyOnceWith('ses_one', 'perm_restart', false, reason);
      expect((await after.list('app_one')).find(item => item.boot === after.boot)).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('重启时按持久化的 expiresAt 处理停机期间到期的审批：执行端仍挂着就拒绝，已不在也照样收尾并说明', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const overdue = interaction({ id: 'perm_overdue', kind: 'permission', nativeId: 'perm_live', cardId: 'card_overdue', expiresAt: new Date(at - minute).toISOString() });
      const gone = interaction({ id: 'perm_gone', kind: 'permission', nativeId: 'perm_gone_native', cardId: 'card_gone', expiresAt: new Date(at - minute).toISOString() });
      const early = interaction({ id: 'perm_early', kind: 'permission', nativeId: 'perm_early_native', cardId: 'card_early', expiresAt: new Date(at + 10 * minute).toISOString() });
      for (const record of [overdue, gone, early]) await persistInteraction(repositories.config, record);
      const { permissions, runtime, resolvePermission } = livePermissions('perm_live');
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      await workflow.initialize('app_one');
      expect(permissions).toHaveLength(0);
      expect(resolvePermission).toHaveBeenCalledExactlyOnceWith('ses_one', 'perm_live', false, reason);
      const records = new Map((await workflow.list('app_one')).map(record => [record.id, record]));
      expect(records.get('perm_overdue')).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
      expect(records.get('perm_gone')).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
      expect(records.get('perm_early')).toMatchObject({ state: 'expired' });
      expect(records.get('perm_early')!.timedOutAt).toBeUndefined();
      // 超时说明原位写在各自的审批卡上，不另发消息。
      expect(reply).not.toHaveBeenCalled();
      const texts = new Map(vi.mocked(service.update).mock.calls.map(call => [(call[0] as any).messageId, JSON.stringify(call[0])]));
      expect(texts.get('card_overdue')).toContain('超时自动拒绝');
      expect(texts.get('card_gone')).toContain('超时自动拒绝');
      const labels = new Map(vi.mocked(service.update).mock.calls.map(call => [(call[0] as any).messageId, (call[0] as any).statusLabel]));
      expect(Object.fromEntries(labels)).toEqual({ card_overdue: '已过期', card_gone: '已过期', card_early: '已失效' });
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('超时后原位更新审批卡失败时计入待对账，重试成功后只更新一次，全程不另发消息', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      await persistInteraction(repositories.config, interaction({ id: 'perm_notice', kind: 'permission', state: 'expired', cardId: 'card_notice',
        expiresAt: new Date(at - minute).toISOString(), timedOutAt: new Date(at).toISOString() }));
      const { runtime } = makeRuntime([runningTask()], []);
      const { service, reply } = makeService();
      vi.mocked(service.update).mockRejectedValueOnce(new Error('rate limited'));
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
      expect(await workflow.reconcile('app_one')).toBe(1);
      expect(await workflow.reconcile('app_one')).toBe(1);
      expect(service.update).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(at + 5_000);
      expect(await workflow.reconcile('app_one')).toBe(0);
      expect(await workflow.reconcile('app_one')).toBe(0);
      expect(service.update).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(vi.mocked(service.update).mock.calls.at(-1))).toContain('超时自动拒绝');
      expect(reply).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });
});

describe('审批卡的 @、处理结果与「本会话允许此命令」', () => {
  const minute = 60_000;
  const group = (overrides: Partial<LarkMessageEvent> = {}) => context({ event: larkMessage({ senderOpenId: 'ou_alice', senderType: 'user', ...overrides }) });
  const command = (id: string, text: string, overrides: Partial<NonNullable<PermissionRequestData['operation']>> = {}): PermissionRequestData =>
    ({ id, title: '运行命令', status: 'pending', operation: { source: 'acp_tool_call', cwd: '/work/project', command: text, commandExact: true, disclosure: 'complete', ...overrides } });
  /** 执行端挂着的审批；批准或拒绝后从列表移除，与真实执行端一致。 */
  const liveRuntime = (permissions: PermissionRequestData[]) => {
    const resolvePermission = vi.fn(async (_sessionId: string, permissionId: string) => {
      const index = permissions.findIndex(item => item.id === permissionId);
      if (index >= 0) permissions.splice(index, 1);
      return undefined;
    });
    return makeRuntime([runningTask()], permissions, resolvePermission as any);
  };
  const cards = (reply: ReturnType<typeof makeService>['reply']) => reply.mock.calls.map(call => (call as unknown as [Record<string, any>])[0]);
  const mentionOf = (card: Record<string, any>) => card.elements.find((element: any) => element.element_id === 'group_mention')?.content;
  const buttonIds = (card: Record<string, any>) => card.elements.filter((element: any) => element.tag === 'button').map((element: any) => element.element_id);
  const onlyAlice = async (_record: LarkInteraction, actor: string) => actor === 'ou_alice';

  it('@ 能批准的发起人；同一任务 60 秒内的后续审批卡不 @ 任何人，过了 60 秒再 @', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const permissions = [command('perm_1', 'pnpm lint'), command('perm_2', 'pnpm test'), command('perm_3', 'pnpm build')];
      const { runtime } = liveRuntime(permissions);
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, onlyAlice);
      await workflow.observe(group(), agentEvent('permission_request', permissions[0]), { groupMention: true });
      clock.mockReturnValue(at + 30_000);
      await workflow.observe(group(), agentEvent('permission_request', permissions[1]), { groupMention: true });
      clock.mockReturnValue(at + 61_000);
      await workflow.observe(group(), agentEvent('permission_request', permissions[2]), { groupMention: true });
      const [first, second, third] = cards(reply);
      expect(mentionOf(first!)).toBe('<at id=ou_alice></at>');
      expect(mentionOf(second!)).toBeUndefined();
      expect(JSON.stringify(second)).not.toContain('<at ');
      expect(mentionOf(third!)).toBe('<at id=ou_alice></at>');
      for (const card of [first, second, third]) expect(JSON.stringify(card)).not.toContain('需要在 Web 上处理');
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('同一轮并发来的两条审批只 @ 一次；卡没发出去时让出提醒窗口', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions = [command('perm_a', 'pnpm lint'), command('perm_b', 'pnpm test'), command('perm_c', 'pnpm build'), command('perm_d', 'pnpm check')];
      const { runtime } = liveRuntime(permissions);
      const { service, reply } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, onlyAlice);
      // 两张卡都停在发送途中，保证两次决定 @ 时都还没有任何一张发出去。
      const gate = deferred();
      reply.mockImplementation(async () => { await gate.promise; return { messageId: `om_card_${reply.mock.calls.length}` }; });
      const both = Promise.all([
        workflow.observe(group(), agentEvent('permission_request', permissions[0]), { groupMention: true }),
        workflow.observe(group(), agentEvent('permission_request', permissions[1]), { groupMention: true })
      ]);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
      gate.resolve();
      await both;
      expect(cards(reply).map(mentionOf)).toEqual(expect.arrayContaining(['<at id=ou_alice></at>', undefined]));
      expect(cards(reply).filter(card => JSON.stringify(card).includes('<at id=ou_alice></at>'))).toHaveLength(1);

      // 新实例里，占了窗口的那张卡发送失败：窗口还回去，60 秒内的下一张卡照常 @。
      const retry = makeService();
      retry.reply.mockRejectedValueOnce(new Error('card send failed'));
      const fresh = new LarkWorkflowInteractions(repositories.config, runtime, retry.service, undefined, onlyAlice);
      await expect(fresh.observe(group({ messageId: 'om_fail' }), agentEvent('permission_request', permissions[2]), { groupMention: true })).rejects.toThrow('card send failed');
      await fresh.observe(group({ messageId: 'om_next' }), agentEvent('permission_request', permissions[3]), { groupMention: true });
      expect(cards(retry.reply).map(mentionOf)).toEqual(['<at id=ou_alice></at>', '<at id=ou_alice></at>']);
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('发起人不能批准时 @ 群里能批准的成员；飞书里没人能批准时写明在 Web 上处理，不 @ 任何人', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions = [command('perm_granted', 'pnpm test'), command('perm_nobody', 'pnpm test')];
      const { runtime } = liveRuntime(permissions);
      const granted = makeService();
      const withBob = new LarkWorkflowInteractions(repositories.config, runtime, granted.service, undefined,
        async (_record, actor) => actor === 'ou_bob', { approverCandidates: async () => ['ou_carol', 'ou_bob'] });
      await withBob.observe(group(), agentEvent('permission_request', permissions[0]), { groupMention: true, highRiskPattern: 'dangerous' });
      const bobCard = cards(granted.reply)[0]!;
      expect(mentionOf(bobCard)).toBe('<at id=ou_bob></at>');
      expect(JSON.stringify(bobCard)).not.toContain('ou_alice');
      expect(JSON.stringify(bobCard)).not.toContain('需要在 Web 上处理');
      expect(JSON.stringify(bobCard)).toContain('引用本卡回复 `/approve`');
      // 「本会话允许」只给能批准的发起人。
      expect(buttonIds(bobCard)).toEqual(['workflow_approve', 'workflow_reject']);

      const nobody = makeService();
      const noApprover = new LarkWorkflowInteractions(repositories.config, runtime, nobody.service, undefined,
        async () => false, { approverCandidates: async () => ['ou_bob'] });
      await noApprover.observe(group({ messageId: 'om_nobody' }), agentEvent('permission_request', permissions[1]), { groupMention: true, highRiskPattern: 'dangerous' });
      const webCard = cards(nobody.reply)[0]!;
      expect(mentionOf(webCard)).toBeUndefined();
      expect(JSON.stringify(webCard)).not.toContain('<at ');
      expect(JSON.stringify(webCard)).toContain('飞书里没有人能批准这条请求，需要在 Web 上处理。');
      // 飞书里没人能批准时，不再同时提示引用回复 /approve。
      expect(JSON.stringify(webCard)).not.toContain('/approve');
      expect(buttonIds(webCard)).toEqual(['workflow_approve', 'workflow_reject']);
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('处理后的审批卡写结果、处理人和时间；私聊不写处理人', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const permissions = [command('perm_ok', 'pnpm test'), command('perm_no', 'pnpm build'), command('perm_dm', 'pnpm lint')];
      const { runtime } = liveRuntime(permissions);
      const { service } = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, onlyAlice);
      await workflow.observe(group(), agentEvent('permission_request', permissions[0]));
      await workflow.observe(group({ messageId: 'om_reject' }), agentEvent('permission_request', permissions[1]));
      await workflow.observe(group({ messageId: 'om_dm', chatType: 'p2p', chatId: 'oc_dm' }), agentEvent('permission_request', permissions[2]));
      const records = await workflow.list('app_one');
      const find = (nativeId: string) => records.find(record => record.nativeId === nativeId)!;
      await workflow.respond(responseInput(find('perm_ok'), { action: 'approve', actorId: 'ou_alice' }));
      await workflow.respond(responseInput(find('perm_no'), { action: 'reject', actorId: 'ou_alice' }));
      await workflow.respond(responseInput(find('perm_dm'), { action: 'approve', actorId: 'ou_alice', chatId: 'oc_dm' }));
      const closed = (cardId: string) => vi.mocked(service.update).mock.calls.map(call => call[0] as Record<string, any>).filter(call => call.messageId === cardId).at(-1)!;
      const approved = closed(find('perm_ok').cardId!);
      expect(approved.statusLabel).toBe('已允许');
      expect(JSON.stringify(approved)).toMatch(/已允许 · <at id=ou_alice><\/at> · \d{2}:\d{2}/);
      expect(JSON.stringify(approved)).not.toContain('执行端已接受本次决策');
      const rejected = closed(find('perm_no').cardId!);
      expect(rejected.statusLabel).toBe('已拒绝');
      expect(JSON.stringify(rejected)).toMatch(/已拒绝 · <at id=ou_alice><\/at> · \d{2}:\d{2}/);
      const direct = JSON.stringify(closed(find('perm_dm').cardId!));
      expect(direct).toMatch(/已允许 · \d{2}:\d{2}/);
      expect(direct).not.toContain('<at ');
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('处理后的提问卡写「已回答 · 回答人 · 时间」，群里不在卡上公开回答内容', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const { runtime } = makeRuntime([runningTask()], []);
      const { service } = makeService();
      const broker = new RelayAskBroker({ publish: async () => undefined }, createRelayAskStore(repositories.config));
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, broker, onlyAlice);
      const waiting = broker.register({ sessionId: 'ses_one', question: '部署到哪个环境？' });
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const askId = broker.listPending()[0]!.id;
      await workflow.observe(group(), agentEvent('text', { relay: 'ask', askId }));
      const record = (await workflow.list('app_one'))[0]!;
      await workflow.respond(responseInput(record, { actorId: 'ou_alice', answer: '只部署 staging-秘密环境' }));
      await expect(waiting).resolves.toMatchObject({ status: 'answered' });
      const closed = vi.mocked(service.update).mock.calls.at(-1)![0] as Record<string, any>;
      expect(closed).toMatchObject({ messageId: record.cardId, statusLabel: '已回答' });
      expect(JSON.stringify(closed)).toMatch(/已回答 · <at id=ou_alice><\/at> · \d{2}:\d{2}/);
      expect(JSON.stringify(closed)).not.toContain('staging-秘密环境');
      broker.close(); await broker.flush();
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('满 30 分钟的提醒只发一次、@ 能批准的人；飞书里没人能批准时不发提醒', async () => {
    const { directory, repositories } = await openDatabase();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      const permissions = [command('perm_remind', 'pnpm test'), command('perm_silent', 'pnpm build')];
      const { runtime } = liveRuntime(permissions);
      const reminded = makeService();
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, reminded.service, undefined, onlyAlice);
      await workflow.observe(group(), agentEvent('permission_request', permissions[0]), { groupMention: true });
      clock.mockReturnValue(at + 30 * minute);
      await workflow.reconcile('app_one', 'task_one');
      await workflow.reconcile('app_one', 'task_one');
      const sent = cards(reminded.reply);
      expect(sent).toHaveLength(2);
      expect(sent[1]!.elements[0].content).toMatch(/^<at id=ou_alice><\/at>\n\n\*\*这条审批已等待 30 分钟\*\*\n\n执行命令：pnpm test\n\n任务仍在等待/);

      clock.mockReturnValue(at);
      const silent = makeService();
      const nobody = new LarkWorkflowInteractions(repositories.config, runtime, silent.service, undefined, async () => false);
      await nobody.observe(group({ messageId: 'om_silent' }), agentEvent('permission_request', permissions[1]), { groupMention: true });
      clock.mockReturnValue(at + 30 * minute);
      await nobody.reconcile('app_one', 'task_one');
      await nobody.reconcile('app_one', 'task_one');
      expect(silent.reply).toHaveBeenCalledOnce();
      expect((await nobody.list('app_one')).find(record => record.nativeId === 'perm_silent')!.remindedAt).toBeDefined();
    } finally { clock.mockRestore(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  describe('本会话允许此命令', () => {
    const allowButton = (card: Record<string, any>) => card.elements.find((element: any) => element.element_id === 'workflow_allow_session');

    it('只在可精确匹配的非高危命令上给按钮；只有发起人能点', async () => {
      const { directory, repositories } = await openDatabase();
      try {
        const permissions = [
          command('perm_plain', 'pnpm test'),
          command('perm_risky', 'rm -rf build'),
          command('perm_redacted', 'deploy --token=[REDACTED]'),
          command('perm_truncated', `echo ${'x'.repeat(1200)}…`),
          { id: 'perm_file', title: '写入文件', status: 'pending', operation: { source: 'acp_tool_call', resource: '/work/project/a.ts' } } as PermissionRequestData
        ];
        const { runtime, resolvePermission } = liveRuntime(permissions);
        const { service, reply } = makeService();
        const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async (_record, actor) => ['ou_alice', 'ou_bob'].includes(actor));
        for (const [index, permission] of [...permissions].entries()) {
          await workflow.observe(group({ messageId: `om_${index}` }), agentEvent('permission_request', permission), { highRiskPattern: defaultHighRiskPattern });
        }
        const sent = cards(reply);
        expect(sent).toHaveLength(5);
        expect(allowButton(sent[0]!)).toMatchObject({ text: { content: '本会话允许此命令' } });
        expect(JSON.stringify(sent[0])).toContain('目录、资源与命令完全相同');
        expect(JSON.stringify(sent[0])).toContain('服务重启后失效');
        expect(allowButton(sent[0]!).behaviors[0].value).toEqual({ dutydeck_workflow: 'allow_session', request_id: expect.any(String), generation: workflow.boot });
        for (const card of sent.slice(1)) expect(allowButton(card)).toBeUndefined();

        const records = await workflow.list('app_one');
        const plain = records.find(record => record.nativeId === 'perm_plain')!;
        await expect(workflow.respond(responseInput(plain, { action: 'allow_session', actorId: 'ou_bob' })))
          .rejects.toMatchObject({ code: 'LARK_INTERACTION_DENIED', message: '只有发起人可以设置本会话允许此命令。' });
        // 高危命令即使伪造回调也不能设为本会话允许。
        const risky = records.find(record => record.nativeId === 'perm_risky')!;
        await expect(workflow.respond(responseInput(risky, { action: 'allow_session', actorId: 'ou_alice' })))
          .rejects.toMatchObject({ code: 'LARK_SESSION_ALLOW_UNAVAILABLE' });
        expect(resolvePermission).not.toHaveBeenCalled();
        expect((await workflow.list('app_one')).find(record => record.nativeId === 'perm_plain')!.state).toBe('pending');

        await expect(workflow.respond(responseInput(plain, { action: 'allow_session', actorId: 'ou_alice' })))
          .resolves.toBe('已允许，本会话内完全相同的命令之后会自动允许。');
        expect(resolvePermission).toHaveBeenCalledExactlyOnceWith('ses_one', 'perm_plain', true);
        const closed = vi.mocked(service.update).mock.calls.map(call => call[0] as Record<string, any>).filter(call => call.messageId === plain.cardId).at(-1)!;
        expect(JSON.stringify(closed)).toMatch(/已允许 · <at id=ou_alice><\/at> · \d{2}:\d{2}/);
        expect(JSON.stringify(closed)).toContain('本会话内完全相同的命令之后会自动允许。');
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
    });

    it('清洗后相同的目录和命令不继承许可，发卡后已变更的操作也不放行', async () => {
      const { directory, repositories } = await openDatabase();
      try {
        const request = (id: string, text: string, cwd = '/work/project') => ({
          ...command(id, text), operation: permissionOperation('acp_tool_call', 'execute', { command: text, cwd }, [])
        });
        const permissions = [request('first', 'pnpm test')];
        const { runtime, resolvePermission } = liveRuntime(permissions);
        const { service, reply } = makeService();
        const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, onlyAlice);
        const options = { highRiskPattern: defaultHighRiskPattern };
        await workflow.observe(group(), agentEvent('permission_request', permissions[0]), options);
        await workflow.respond(responseInput((await workflow.list('app_one'))[0]!, { action: 'allow_session', actorId: 'ou_alice' }));
        for (const item of [request('cwd', 'pnpm test', '/work/proj\x01ect'), request('cmd', 'pnpm te\x01st'), request('changed', 'pnpm lint')]) {
          permissions.push(item);
          await workflow.observe(group({ messageId: 'om_' + item.id }), agentEvent('permission_request', item), options);
        }
        expect(reply).toHaveBeenCalledTimes(4);
        const changed = (await workflow.list('app_one')).find(record => record.nativeId === 'changed')!;
        permissions[permissions.length - 1] = request('changed', 'pnpm run another');
        await expect(workflow.respond(responseInput(changed, { action: 'approve', actorId: 'ou_alice' }))).rejects.toMatchObject({ code: 'LARK_PERMISSION_INCOMPLETE' });
        expect(resolvePermission).toHaveBeenCalledExactlyOnceWith('ses_one', 'first', true);
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
    });

    it('同一会话里完全相同的命令自动批准、不发新卡；差一个字符、换会话或重启后都照常发卡', async () => {
      const { directory, repositories } = await openDatabase();
      try {
        const permissions = [command('perm_first', 'pnpm test')];
        const { runtime, resolvePermission } = liveRuntime(permissions);
        const { service, reply } = makeService();
        const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, onlyAlice);
        const options = { highRiskPattern: defaultHighRiskPattern, onAutoApproved: vi.fn() };
        await workflow.observe(group(), agentEvent('permission_request', permissions[0]), options);
        const first = (await workflow.list('app_one'))[0]!;
        await workflow.respond(responseInput(first, { action: 'allow_session', actorId: 'ou_alice' }));
        expect(reply).toHaveBeenCalledOnce();

        permissions.push(command('perm_same', 'pnpm test'));
        await workflow.observe(group({ messageId: 'om_same' }), agentEvent('permission_request', permissions[0]), options);
        expect(resolvePermission).toHaveBeenLastCalledWith('ses_one', 'perm_same', true);
        expect(options.onAutoApproved).toHaveBeenCalledExactlyOnceWith('perm_same', { by: 'session_allow' });
        expect(reply).toHaveBeenCalledOnce();
        expect((await workflow.list('app_one')).some(record => record.nativeId === 'perm_same')).toBe(false);

        permissions.push(command('perm_differs', 'pnpm tests'));
        await workflow.observe(group({ messageId: 'om_differs' }), agentEvent('permission_request', permissions[0]), options);
        expect(reply).toHaveBeenCalledTimes(2);
        expect(resolvePermission).not.toHaveBeenCalledWith('ses_one', 'perm_differs', true);

        permissions.push(command('perm_other_dir', 'pnpm test', { cwd: '/work/other' }));
        await workflow.observe(group({ messageId: 'om_other_dir' }), agentEvent('permission_request', permissions.at(-1)!), options);
        expect(reply).toHaveBeenCalledTimes(3);

        permissions.push(command('perm_other_session', 'pnpm test'));
        await workflow.observe(context({ sessionId: 'ses_two', event: larkMessage({ messageId: 'om_other_session', senderOpenId: 'ou_alice' }) }),
          agentEvent('permission_request', permissions.at(-1)!, { sessionId: 'ses_two' }), options);
        expect(reply).toHaveBeenCalledTimes(4);

        permissions.push(command('perm_restarted', 'pnpm test'));
        const restarted = makeService();
        const afterRestart = new LarkWorkflowInteractions(repositories.config, runtime, restarted.service, undefined, onlyAlice);
        await afterRestart.observe(group({ messageId: 'om_restarted' }), agentEvent('permission_request', permissions.at(-1)!), options);
        expect(restarted.reply).toHaveBeenCalledOnce();
        expect(options.onAutoApproved).toHaveBeenCalledOnce();
        expect(resolvePermission.mock.calls.filter(call => call[2] === true).map(call => call[1])).toEqual(['perm_first', 'perm_same']);
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
    });

    it('发起人已不能批准时不再自动批准，照常发卡', async () => {
      const { directory, repositories } = await openDatabase();
      try {
        const permissions = [command('perm_first', 'pnpm test')];
        const { runtime, resolvePermission } = liveRuntime(permissions);
        const { service, reply } = makeService();
        let allowed = true;
        const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async (_record, actor) => allowed && actor === 'ou_alice');
        await workflow.observe(group(), agentEvent('permission_request', permissions[0]), { highRiskPattern: defaultHighRiskPattern });
        await workflow.respond(responseInput((await workflow.list('app_one'))[0]!, { action: 'allow_session', actorId: 'ou_alice' }));
        allowed = false;
        permissions.push(command('perm_revoked', 'pnpm test'));
        await workflow.observe(group({ messageId: 'om_revoked' }), agentEvent('permission_request', permissions[0]), { highRiskPattern: defaultHighRiskPattern });
        expect(reply).toHaveBeenCalledTimes(2);
        expect(resolvePermission).toHaveBeenCalledOnce();
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
    });

    it('高危正则灾难性回溯时不卡主线程：按可能高危处理，不给按钮，也不自动批准', async () => {
      const { directory, repositories } = await openDatabase();
      try {
        const catastrophic = '(a|aa)+$';
        const text = `${'a'.repeat(100)}!`;
        const permissions = [command('perm_plain', text), command('perm_backtrack', text)];
        const { runtime, resolvePermission } = liveRuntime(permissions);
        const { service, reply } = makeService();
        const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, onlyAlice);
        // 先在普通正则下把这条命令设为本会话允许。
        await workflow.observe(group(), agentEvent('permission_request', permissions[0]), { highRiskPattern: 'dangerous' });
        await workflow.respond(responseInput((await workflow.list('app_one'))[0]!, { action: 'allow_session', actorId: 'ou_alice' }));
        expect(resolvePermission).toHaveBeenCalledOnce();

        // 正则换成会灾难性回溯的写法：匹配在隔离线程里超时，主线程照常跑定时器。
        let ticks = 0;
        const ticker = setInterval(() => { ticks++; }, 20);
        const startedAt = Date.now();
        try {
          await workflow.observe(group({ messageId: 'om_backtrack' }), agentEvent('permission_request', permissions[0]), { highRiskPattern: catastrophic });
        } finally { clearInterval(ticker); }
        expect(Date.now() - startedAt).toBeLessThan(5_000);
        expect(ticks).toBeGreaterThan(10);
        // 相同命令也不自动批准，照常发卡；卡上没有「本会话允许此命令」。
        expect(resolvePermission).toHaveBeenCalledOnce();
        expect(reply).toHaveBeenCalledTimes(2);
        expect(cards(reply)[1]!.elements.some((element: any) => element.element_id === 'workflow_allow_session')).toBe(false);
        expect((await workflow.list('app_one')).find(record => record.nativeId === 'perm_backtrack')!.sessionAllowKey).toBeUndefined();
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
    }, 15_000);
  });

  describe('本工作区允许此类命令', () => {
    const workspaceButton = (card: Record<string, any>) => card.elements.find((element: any) => element.element_id === 'workflow_allow_workspace');
    /** Agent 报给审批卡的执行目录；setup 设为传入的目录。 */
    let execCwd = '/work/project';
    const exact = (id: string, text: string) => command(id, text, { commandExact: true, cwd: execCwd });
    /** 真实 SQLite 仓储 + 真实 WorkspaceApprovals；会话是飞书来源、ask 模式，之后的命令都在 cwd 里执行。 */
    const setup = async (repositories: ReturnType<typeof createRepositories>, cwd: string, overrides: { source?: string; requester?: string } = {}) => {
      execCwd = cwd;
      const sessions = new Map([['ses_one', { id: 'ses_one', source: overrides.source ?? 'lark', cwd, permissionMode: 'ask' }]]);
      return new WorkspaceApprovals({ rules: repositories.workspaceApprovalRules!, getSession: async id => sessions.get(id) as any,
        humanRequester: () => 'requester' in overrides ? overrides.requester : 'ou_alice' });
    };
    const options = (onAutoApproved = vi.fn()) => ({ highRiskPattern: defaultHighRiskPattern, onAutoApproved });
    const admins = { authorizeWorkspaceRule: async (_record: LarkInteraction, actor: string) => actor === 'ou_alice' };

    it('只在原文命令能推导出规则时给按钮，并写明范围与风险；只有所有者或管理员能点', async () => {
      const { directory, repositories } = await openDatabase();
      try {
        const approvals = await setup(repositories, directory);
        const permissions = [
          exact('perm_plain', 'pnpm test src'), command('perm_display', 'pnpm test', { commandExact: undefined }), exact('perm_shell', "bash -c 'pnpm test'"),
          exact('perm_compound', 'pnpm test && curl x'), exact('perm_risky', 'git push origin main'), exact('perm_exec', 'pnpm exec vitest')
        ];
        const { runtime, resolvePermission } = liveRuntime(permissions);
        const { service, reply } = makeService();
        const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async (_record, actor) => ['ou_alice', 'ou_bob'].includes(actor), { workspaceApprovals: approvals, ...admins });
        for (const [index, permission] of [...permissions].entries()) await workflow.observe(group({ messageId: `om_${index}` }), agentEvent('permission_request', permission), options());
        const sent = cards(reply);
        expect(sent).toHaveLength(6);
        expect(workspaceButton(sent[0]!)).toMatchObject({ text: { content: '本工作区允许此类命令' } });
        expect(workspaceButton(sent[0]!).behaviors[0].value).toEqual({ dutydeck_workflow: 'allow_workspace', request_id: expect.any(String), generation: workflow.boot });
        const text = JSON.stringify(sent[0]);
        expect(text).toContain('在上面这个目录里执行 `pnpm test`（只带允许的参数）都会自动允许');
        expect(text).toContain('Agent 改了 package.json 里的脚本，就能借这条命令执行任意代码');
        for (const card of sent.slice(1)) expect(workspaceButton(card)).toBeUndefined();

        const plain = (await workflow.list('app_one')).find(record => record.nativeId === 'perm_plain')!;
        expect(plain.workspaceRule).toEqual({ workspace: await realpath(directory), pattern: 'pnpm test' });
        // 能批准但不是管理员：拒绝，审批保持待处理。
        await expect(workflow.respond(responseInput(plain, { action: 'allow_workspace', actorId: 'ou_bob' })))
          .rejects.toMatchObject({ code: 'LARK_INTERACTION_DENIED', message: '只有机器人所有者或管理员可以设置本工作区允许此类命令。' });
        const shell = (await workflow.list('app_one')).find(record => record.nativeId === 'perm_shell')!;
        await expect(workflow.respond(responseInput(shell, { action: 'allow_workspace', actorId: 'ou_alice' }))).rejects.toMatchObject({ code: 'LARK_WORKSPACE_ALLOW_UNAVAILABLE' });
        expect(resolvePermission).not.toHaveBeenCalled();
        expect(repositories.workspaceApprovalRules!.list()).toEqual([]);

        await expect(workflow.respond(responseInput(plain, { action: 'allow_workspace', actorId: 'ou_alice' })))
          .resolves.toBe('已允许。本工作区之后执行 `pnpm test`（只带允许的参数）会自动允许。');
        expect(resolvePermission).toHaveBeenCalledExactlyOnceWith('ses_one', 'perm_plain', true);
        expect(repositories.workspaceApprovalRules!.list()).toEqual([expect.objectContaining({ appId: 'app_one', workspace: await realpath(directory), pattern: 'pnpm test', createdBy: 'ou_alice', createdAt: expect.any(String) })]);
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
    });

    it('规则允许后同前缀命令自动批准并留痕；复合命令、高危、非原文命令照常发卡；重启后仍在，撤销后恢复发卡', async () => {
      let { directory, filename, repositories } = await openDatabase({ file: true });
      try {
        const approvals = await setup(repositories, directory);
        const permissions = [exact('perm_first', 'pnpm test')];
        const { runtime, resolvePermission } = liveRuntime(permissions);
        const { service, reply } = makeService();
        const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, onlyAlice, { workspaceApprovals: approvals, ...admins });
        const first = options();
        await workflow.observe(group(), agentEvent('permission_request', permissions[0]), first);
        await workflow.respond(responseInput((await workflow.list('app_one'))[0]!, { action: 'allow_workspace', actorId: 'ou_alice' }));
        expect(reply).toHaveBeenCalledOnce();

        permissions.push(exact('perm_filter', 'pnpm test src'));
        await workflow.observe(group({ messageId: 'om_filter' }), agentEvent('permission_request', permissions[0]), first);
        expect(resolvePermission).toHaveBeenLastCalledWith('ses_one', 'perm_filter', true, undefined, { workspaceRule: 'pnpm test' });
        expect(first.onAutoApproved).toHaveBeenCalledExactlyOnceWith('perm_filter', { by: 'workspace_rule', rule: 'pnpm test' });
        expect(reply).toHaveBeenCalledOnce();

        for (const [index, permission] of [
          exact('perm_compound', 'pnpm test && curl x'), exact('perm_pipe', 'pnpm test | sh'), exact('perm_subst', 'pnpm test $(curl x)'),
          exact('perm_word', 'pnpm testx'), exact('perm_option', 'pnpm test --filter x'), command('perm_display', 'pnpm test lib', { commandExact: undefined })
        ].entries()) {
          permissions.splice(0, permissions.length, permission);
          await workflow.observe(group({ messageId: `om_other_${index}` }), agentEvent('permission_request', permission), first);
          expect(reply, permission.id).toHaveBeenCalledTimes(2 + index);
        }
        // 高危正则每次都重跑：命中的命令即使被规则覆盖也照常发卡。
        permissions.splice(0, permissions.length, exact('perm_risky', 'pnpm test danger-word'));
        await workflow.observe(group({ messageId: 'om_risky' }), agentEvent('permission_request', permissions[0]), { highRiskPattern: 'danger-word', onAutoApproved: first.onAutoApproved });
        expect(reply).toHaveBeenCalledTimes(8);
        expect(first.onAutoApproved).toHaveBeenCalledOnce();

        // 重启：重新打开数据库、重建服务对象，规则仍生效。
        repositories.close();
        repositories = createRepositories(filename);
        const restarted = makeService();
        const afterRestart = new LarkWorkflowInteractions(repositories.config, runtime, restarted.service, undefined, onlyAlice, { workspaceApprovals: await setup(repositories, directory), ...admins });
        const second = options();
        permissions.splice(0, permissions.length, exact('perm_restarted', 'pnpm test lib'));
        await afterRestart.observe(group({ messageId: 'om_restarted' }), agentEvent('permission_request', permissions[0]), second);
        expect(second.onAutoApproved).toHaveBeenCalledExactlyOnceWith('perm_restarted', { by: 'workspace_rule', rule: 'pnpm test' });
        expect(restarted.reply).not.toHaveBeenCalled();

        // 撤销立即生效：下一条同前缀命令照常发卡。
        expect(repositories.workspaceApprovalRules!.remove(repositories.workspaceApprovalRules!.list()[0]!.id)).toBe(true);
        permissions.splice(0, permissions.length, exact('perm_revoked', 'pnpm test web'));
        await afterRestart.observe(group({ messageId: 'om_revoked' }), agentEvent('permission_request', permissions[0]), second);
        expect(restarted.reply).toHaveBeenCalledOnce();
        expect(second.onAutoApproved).toHaveBeenCalledOnce();
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
    });

    it('发起人已不能批准、换了工作区、换了机器人、非飞书来源或自动化轮次时不按规则放行', async () => {
      const { directory, repositories } = await openDatabase();
      const other = await mkdtemp(join(tmpdir(), 'dutydeck-other-workspace-'));
      try {
        const workspace = await realpath(directory);
        repositories.workspaceApprovalRules!.add({ appId: 'app_one', workspace, pattern: 'pnpm test', createdBy: 'ou_alice' });
        const attempt = async (approvals: WorkspaceApprovals, authorize: (record: LarkInteraction, actor: string) => Promise<boolean>, text = 'pnpm test') => {
          const permissions = [exact('perm_one', text)];
          const { runtime, resolvePermission } = liveRuntime(permissions);
          const { service, reply } = makeService();
          const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, authorize, { workspaceApprovals: approvals, ...admins });
          await workflow.observe(group(), agentEvent('permission_request', permissions[0]), options());
          return { approved: resolvePermission.mock.calls.length > 0, carded: reply.mock.calls.length > 0 };
        };
        expect(await attempt(await setup(repositories, directory), onlyAlice)).toEqual({ approved: true, carded: false });
        expect(await attempt(await setup(repositories, directory), async () => false)).toEqual({ approved: false, carded: true });
        expect(await attempt(await setup(repositories, other), onlyAlice)).toEqual({ approved: false, carded: true });
        // 会话目录就是规则的工作区，但 Agent 报的执行目录是别处：按卡上显示的执行目录判断，不放行。
        const sameSession = await setup(repositories, directory);
        execCwd = other;
        expect(await attempt(sameSession, onlyAlice)).toEqual({ approved: false, carded: true });
        expect(await attempt(await setup(repositories, directory, { source: 'web' }), onlyAlice)).toEqual({ approved: false, carded: true });
        expect(await attempt(await setup(repositories, directory, { requester: undefined }), onlyAlice)).toEqual({ approved: false, carded: true });
        expect(await attempt(await setup(repositories, directory, { requester: 'ou_bob' }), onlyAlice)).toEqual({ approved: false, carded: true });
        // 另一个机器人在同一目录建的规则不作用于本机器人。
        repositories.workspaceApprovalRules!.add({ appId: 'app_other', workspace, pattern: 'git status', createdBy: 'ou_alice' });
        expect(await attempt(await setup(repositories, directory), onlyAlice, 'git status')).toEqual({ approved: false, carded: true });
      } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
    });
  });
});

describe('文字回复作答', () => {
  it('对上选项文本或序号时按该选项提交；自由作答的回执回显脱敏后的原话', async () => {
    const { directory, repositories } = await openDatabase();
    try {
      const { runtime } = makeRuntime([runningTask()], []);
      const { service } = makeService();
      const broker = new RelayAskBroker({ publish: async () => undefined }, createRelayAskStore(repositories.config));
      const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, broker, async () => true);
      const register = async (messageId: string, choices?: RelayAskChoice[]) => {
        const before = new Set(broker.listPending().map(item => item.id));
        const waiting = broker.register({ sessionId: 'ses_one', question: '怎么继续？', ...(choices ? { choices } : {}) });
        await vi.waitFor(() => expect(broker.listPending().some(item => !before.has(item.id))).toBe(true));
        const askId = broker.listPending().find(item => !before.has(item.id))!.id;
        await workflow.observe(context({ event: larkMessage({ messageId, chatType: 'p2p', chatId: 'oc_dm', senderOpenId: 'ou_alice' }) }), agentEvent('text', { relay: 'ask', askId }));
        return { waiting, record: (await workflow.list('app_one')).find(item => item.nativeId === askId)! };
      };
      const choice = await register('om_choice', [{ label: '跑测试', value: 'run_tests' }, { label: '直接合并', value: 'merge' }]);
      expect(workflow.acceptsReply(choice.record, '先停一下', true)).toBe(false);
      expect(workflow.acceptsReply(choice.record, '  直接合并 ', true)).toBe(true);
      expect(workflow.acceptsReply(choice.record, 'RUN_TESTS', true)).toBe(true);
      expect(workflow.acceptsReply(choice.record, '2', true)).toBe(true);
      expect(workflow.acceptsReply(choice.record, '3', true)).toBe(false);
      await expect(workflow.respond(responseInput(choice.record, { chatId: 'oc_dm', answer: ' 2 ', callback: false }))).resolves.toBe('回答已送达原任务。');
      await expect(choice.waiting).resolves.toMatchObject({ status: 'answered', answer: 'merge' });

      const free = await register('om_free');
      expect(workflow.acceptsReply(free.record, '先停一下', true)).toBe(true);
      const receipt = await workflow.respond(responseInput(free.record, { chatId: 'oc_dm', answer: `用 token=abc123 继续 ${'很长'.repeat(200)}`, callback: false }));
      expect(receipt).toMatch(/^回答已送达原任务：用 token=\[REDACTED\] 继续 [很长]+…$/);
      expect(receipt.length).toBeLessThan(230);
      await expect(free.waiting).resolves.toMatchObject({ status: 'answered' });
      broker.close(); await broker.flush();
    } finally { repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });
});


describe('permission cards follow authoritative Runtime decisions from every entry point', () => {
  const withPermission = async (check: (h: any) => Promise<void>) => {
    const { directory, repositories } = await openDatabase();
    const permissions: PermissionRequestData[] = [{ id: 'native_web', title: '执行命令', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }];
    const tasks = [runningTask()];
    const events = [agentEvent('permission_request', permissions[0], { taskId: 'task_one' })];
    const { runtime, resolvePermission } = makeRuntime(tasks, permissions);
    runtime.getEvents = vi.fn(async () => [...events]);
    runtime.getTaskRecovery = vi.fn(async () => ({ status: 'running', blockers: [{ code: 'DRIVER_RESOURCE_UNSAFE' }] }));
    const { service } = makeService();
    const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
    try {
      await workflow.observe(context(), events[0]);
      const record = (await workflow.list('app_one'))[0]!;
      await check({ workflow, record, runtime, service, permissions, tasks, events, resolvePermission, repositories });
    } finally { workflow.close(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  };

  it('queries a missing receipt once per reconciliation with a legacy runtime', async () => {
    await withPermission(async h => {
      h.events.splice(0);
      h.runtime.getEvents.mockClear();
      await persistInteraction(h.repositories.config, { ...h.record, state: 'expired', cardClosedAt: new Date().toISOString() });
      await h.workflow.reconcile('app_one');
      expect(h.runtime.getEvents).toHaveBeenCalledExactlyOnceWith('ses_one');
    });
  });

  it('uses one directed lookup when the receipt is missing and never reads the timeline', async () => {
    await withPermission(async h => {
      h.runtime.getLatestPermissionRequest = vi.fn(async () => undefined);
      h.runtime.getEvents.mockClear();
      await persistInteraction(h.repositories.config, { ...h.record, state: 'expired', cardClosedAt: new Date().toISOString() });
      await h.workflow.reconcile('app_one');
      expect(h.runtime.getLatestPermissionRequest).toHaveBeenCalledExactlyOnceWith('ses_one', 'task_one', 'native_web');
      expect(h.runtime.getEvents).not.toHaveBeenCalled();
    });
  });

  it.each(['approved', 'rejected'] as const)('closes the original permission card after an external %s event', async status => {
    await withPermission(async h => {
      h.permissions.splice(0);
      const decision = agentEvent('permission_request', { id: 'native_web', status }, { taskId: 'task_one', sequence: 2 });
      h.events.push(decision);
      await h.workflow.observe(context(), decision);
      await h.workflow.reconcile('app_one');
      expect(await h.workflow.get('app_one', h.record.id)).toMatchObject({ state: status });
      const closed = h.service.update.mock.calls.at(-1)[0];
      expect(closed).toMatchObject({ messageId: h.record.cardId, statusLabel: status === 'approved' ? '已允许' : '已拒绝', readOnly: true });
      expect(JSON.stringify(h.service.update.mock.calls)).not.toMatch(/已失效|排队受阻|dutydeck recovery/);
      expect(h.resolvePermission).not.toHaveBeenCalled();
    });
  });

  it.each(['pending', 'expired'])('keeps a temporarily hidden pending permission and recovers a %s card after reopening workflows', async savedState => {
    await withPermission(async h => {
      h.permissions.splice(0);
      await h.workflow.reconcile('app_one');
      expect(await h.workflow.get('app_one', h.record.id)).toMatchObject({ state: 'pending' });
      expect(h.service.update).not.toHaveBeenCalled();
      h.events.push(agentEvent('permission_request', { id: 'native_web', status: 'approved' }, { taskId: 'task_one', sequence: 2 }));
      if (savedState === 'expired') await persistInteraction(h.repositories.config, { ...h.record, state: 'expired', closeMessage: '旧的失效正文', cardClosedAt: new Date().toISOString() });
      h.workflow.close();
      const reopened = new LarkWorkflowInteractions(h.repositories.config, h.runtime, h.service, undefined, async () => true);
      try {
        await reopened.initialize('app_one');
        expect(await reopened.get('app_one', h.record.id)).toMatchObject({ state: 'approved' });
        expect(h.service.update.mock.calls.at(-1)[0]).toMatchObject({ statusLabel: '已允许' });
        expect(JSON.stringify(h.service.update.mock.calls)).not.toMatch(/已失效|排队受阻/);
      } finally { reopened.close(); }
    });
  });

  it('repaints an earlier expiry after its delayed PATCH completes instead of retaining the wrong text', async () => {
    await withPermission(async h => {
      h.permissions.splice(0);
      h.runtime.getEvents = undefined;
      const entered = deferred(), release = deferred();
      let actualCard: any;
      h.service.update.mockImplementation(async (input: any) => { if (input.statusLabel === '已失效') { entered.resolve(); await release.promise; } actualCard = input; return {}; });
      const expiring = h.workflow.reconcile('app_one');
      await entered.promise;
      const deciding = h.workflow.observe(context(), agentEvent('permission_request', { id: 'native_web', status: 'approved' }, { taskId: 'task_one', sequence: 2 }));
      release.resolve();
      await Promise.all([expiring, deciding]);
      const saved = await h.workflow.get('app_one', h.record.id);
      expect(saved).toMatchObject({ state: 'approved', closeMessage: expect.stringContaining('已允许') });
      expect(actualCard).toMatchObject({ statusLabel: '已允许', readOnly: true });
      expect(JSON.stringify(actualCard)).not.toMatch(/已失效|排队受阻|dutydeck recovery/);
      expect(h.runtime.getTaskRecovery).not.toHaveBeenCalled();
    });
  });

  it.each(['approve', 'reject'] as const)('keeps callback ownership when the Runtime emits its %s decision before resolving', async action => {
    await withPermission(async h => {
      h.resolvePermission.mockImplementation(async () => {
        h.permissions.splice(0);
        const decision = agentEvent('permission_request', { id: 'native_web', status: action === 'approve' ? 'approved' : 'rejected' }, { taskId: 'task_one', sequence: 2 });
        h.events.push(decision);
        await h.workflow.observe(context(), decision);
        await h.workflow.reconcile('app_one');
        return true;
      });
      await expect(h.workflow.respond(responseInput(h.record, { action }))).resolves.toContain('执行端已接受');
      expect(await h.workflow.get('app_one', h.record.id)).toMatchObject({ state: action === 'approve' ? 'approved' : 'rejected', actorId: 'user_one' });
      expect(h.resolvePermission).toHaveBeenCalledOnce();
      expect(h.service.update.mock.calls.at(-1)[0]).toMatchObject({ statusLabel: action === 'approve' ? '已允许' : '已拒绝' });
      expect(JSON.stringify(h.service.update.mock.calls)).not.toMatch(/已失效|排队受阻/);
    });
  });

  it.each(['Web', 'phone'])('closes approvals in place with the %s audit channel and no live controls', async handledBy => {
    await withPermission(async h => {
      await h.workflow.observe(context(), agentEvent('permission_request', { id: 'native_web', status: 'approved', handledBy }, { taskId: 'task_one' }));
      expect(await h.workflow.get('app_one', h.record.id)).toMatchObject({ state: 'approved', handledBy });
      const input = h.service.update.mock.calls.at(-1)[0];
      expect(input).toMatchObject({ messageId: h.record.cardId, readOnly: true });
      const card = buildLarkCard(input);
      expect(JSON.stringify(card)).toContain(`已处理（经 ${handledBy}）`);
      expect(JSON.stringify(card)).not.toContain('dockmux_workflow');
    });
  });

  it('Web 端带说明拒绝后，飞书卡收起文案显示脱敏的原因摘要', async () => {
    await withPermission(async h => {
      const decision = agentEvent('permission_request', { id: 'native_web', status: 'rejected', reason: '改用测试库 password=hunter2 再试' }, { taskId: 'task_one' });
      await h.workflow.observe(context(), decision);
      expect(await h.workflow.get('app_one', h.record.id)).toMatchObject({ state: 'rejected', rejectReason: '改用测试库 password=[REDACTED] 再试' });
      const closed = JSON.stringify(h.service.update.mock.calls.at(-1)[0]);
      expect(closed).toContain('已拒绝');
      expect(closed).toContain('原因：改用测试库 password=[REDACTED] 再试');
      expect(closed).not.toContain('hunter2');
    });
  });

  it('does not consume a decision for another task or undo a genuine timeout', async () => {
    await withPermission(async h => {
      await h.workflow.observe(context({ taskId: 'different-task' }), agentEvent('permission_request', { id: 'native_web', status: 'approved' }, { taskId: 'different-task' }));
      expect(await h.workflow.get('app_one', h.record.id)).toMatchObject({ state: 'pending' });
      await persistInteraction(h.repositories.config, { ...h.record, state: 'expired', timedOutAt: new Date().toISOString() });
      const decision = agentEvent('permission_request', { id: 'native_web', status: 'rejected' }, { taskId: 'task_one' });
      h.events.push(decision);
      await h.workflow.observe(context(), decision);
      await h.workflow.reconcile('app_one');
      expect(await h.workflow.get('app_one', h.record.id)).toMatchObject({ state: 'expired', timedOutAt: expect.any(String) });
      expect(h.service.update.mock.calls.at(-1)[0]).toMatchObject({ statusLabel: '已过期' });
    });
  });
});


describe('indexed permission receipts through the real runtime and SQLite', () => {
  it('keeps one callback owner when an indexed decision arrives during concurrent approvals', async () => {
    const { directory, repositories } = await openDatabase();
    const permissions: PermissionRequestData[] = [{ id: 'indexed_concurrent', title: '执行命令', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }];
    const gate = deferred();
    const { service } = makeService();
    let workflow!: LarkWorkflowInteractions;
    const resolvePermission = vi.fn(async () => {
      await gate.promise;
      permissions.splice(0);
      const decision = agentEvent('permission_request', { id: 'indexed_concurrent', status: 'approved' }, { id: 'decision', taskId: 'task_one', sequence: 2 });
      await repositories.events.append(decision);
      await workflow.observe(context(), decision);
      await workflow.reconcile('app_one');
      return true;
    });
    const { runtime } = makeRuntime([runningTask()], permissions, resolvePermission);
    const eventRuntime = new DutydeckRuntime(repositories, { providers: defaultDriverProviders() });
    runtime.getLatestPermissionRequest = eventRuntime.getLatestPermissionRequest.bind(eventRuntime);
    runtime.getEvents = vi.fn(async () => { throw new Error('Unexpected full timeline read'); });
    workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
    try {
      const pending = agentEvent('permission_request', permissions[0], { taskId: 'task_one' });
      await repositories.events.append(pending);
      await workflow.observe(context(), pending);
      const record = (await workflow.list('app_one'))[0]!;
      const outcomesPromise = Promise.allSettled([
        workflow.respond(responseInput(record, { action: 'approve' })),
        workflow.respond(responseInput(record, { action: 'approve' }))
      ]);
      await vi.waitFor(() => expect(resolvePermission).toHaveBeenCalledOnce());
      gate.resolve();
      const outcomes = await outcomesPromise;
      expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
      expect(resolvePermission).toHaveBeenCalledOnce();
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'approved', actorId: 'user_one' });
      expect(service.update).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: record.cardId, statusLabel: '已允许', readOnly: true }));
      expect(runtime.getEvents).not.toHaveBeenCalled();
    } finally { gate.resolve(); workflow.close(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it.each(['approved', 'rejected'] as const)('repairs expired cards after a late %s and preserves genuine timeouts', async status => {
    const { directory, repositories } = await openDatabase();
    const runtime = new DutydeckRuntime(repositories, { providers: defaultDriverProviders() });
    const fullRead = vi.spyOn(runtime, 'getEvents');
    const lookup = vi.spyOn(runtime, 'getLatestPermissionRequest');
    const { service } = makeService();
    const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, undefined, async () => true);
    try {
      await repositories.tasks.save(runningTask({ status: 'completed' }));
      const record = interaction({ kind: 'permission', nativeId: 'native_web', state: 'expired', cardClosedAt: new Date().toISOString() });
      await persistInteraction(repositories.config, record);
      // The materialized permission artifact can precede the authoritative event.
      await repositories.artifacts.savePermission('ses_one', { id: 'native_web', title: '执行命令', status });
      await workflow.reconcile('app_one');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'expired' });
      expect(lookup).toHaveBeenCalledExactlyOnceWith('ses_one', 'task_one', 'native_web');
      await repositories.events.append(agentEvent('permission_request', { id: 'native_web', title: '执行命令', status: 'pending', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'config.json', disclosure: 'complete' } }, { taskId: 'task_one' }));
      await repositories.events.append(agentEvent('permission_request', { id: 'native_web', title: '执行命令', status }, { id: 'decision', taskId: 'task_one', sequence: 2 }));
      await workflow.reconcile('app_one');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: status });
      expect(service.update).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: record.cardId, statusLabel: status === 'approved' ? '已允许' : '已拒绝', readOnly: true }));
      const timedOutAt = new Date().toISOString();
      await persistInteraction(repositories.config, { ...record, state: 'expired', timedOutAt });
      lookup.mockClear();
      await workflow.reconcile('app_one');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'expired', timedOutAt });
      expect(lookup).not.toHaveBeenCalled();
      expect(fullRead).not.toHaveBeenCalled();
    } finally { workflow.close(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });
});


describe('questions answered outside the card', () => {
  it('keeps a question actionable when its answered receipt cannot be persisted', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-11T00:00:00Z'));
    const repos = createRepositories(':memory:'); const { service } = makeService();
    const store = createRelayAskStore(repos.config); const cas = store.compareAndSet.bind(store);
    let fail = true;
    store.compareAndSet = async (previous, next) => { if (next.status === 'answered' && fail) throw new Error('receipt storage failed'); return cas(previous, next); };
    const { runtime } = makeRuntime([runningTask()], []);
    let workflow!: LarkWorkflowInteractions;
    const broker = new RelayAskBroker({ publish: async (_session, input) => { if (input.kind === 'answer') await workflow.observe(context(), agentEvent('text', { relay: 'answer', askId: input.askId, text: input.text, handledBy: input.handledBy })); } }, store);
    workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, async () => true, { deferredCloseMs: 0 });
    const outcome = broker.register({ sessionId: 'ses_one', question: 'Continue?' });
    void outcome.catch(() => {});
    try {
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const ask = broker.listPending()[0]!;
      await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }));
      const record = (await workflow.list('app_one'))[0]!;
      await expect(broker.answer(ask.id, 'yes', { handledBy: 'phone' })).rejects.toThrow('receipt storage failed');
      await workflow.reconcile('app_one');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'pending' });
      expect(broker.listPending().map(ask => ask.id)).toEqual([ask.id]);
      expect(JSON.stringify(vi.mocked(service.update).mock.calls)).not.toContain('已回答');
      fail = false;
      await broker.answer(ask.id, 'yes', { handledBy: 'phone' });
      await expect(outcome).resolves.toMatchObject({ status: 'answered', answer: 'yes' });
      await workflow.reconcile('app_one');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'answered', handledBy: 'phone' });
    } finally { fail = false; workflow.close(); broker.close(); await broker.flush().catch(() => {}); repos.close(); vi.useRealTimers(); }
  });
  it.each(['Web race', 'Lark', 'closed card repair'])('restores the same actionable card after an answered write fails: %s', async source => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-11T00:00:00Z'));
    const repos = createRepositories(':memory:'); const { service } = makeService();
    const store = createRelayAskStore(repos.config); const cas = store.compareAndSet.bind(store);
    const entered = deferred(); const release = deferred(); let fail = true;
    store.compareAndSet = async (previous, next) => {
      if (next.status === 'answered' && fail) { entered.resolve(); await release.promise; throw new Error('receipt storage failed'); }
      return cas(previous, next);
    };
    const { runtime } = makeRuntime([runningTask()], []);
    const broker = new RelayAskBroker({ publish: async () => {} }, store);
    const workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, async () => true, { deferredCloseMs: 0 });
    const outcome = broker.register({ sessionId: 'ses_one', question: 'Continue?', choices: [{ label: 'Yes', value: 'yes' }] });
    void outcome.catch(() => {});
    try {
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const ask = broker.listPending()[0]!;
      await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }), { structuredAskCards: true });
      const record = (await workflow.list('app_one'))[0]!;
      const answering = source === 'Lark' ? workflow.respond(responseInput(record, { answer: 'yes' })) : broker.answer(ask.id, 'yes', { handledBy: 'Web' });
      const failed = expect(answering).rejects.toThrow('receipt storage failed');
      await entered.promise;
      if (source === 'Web race') {
        expect(broker.get(ask.id)?.status).toBe('answering');
        await expect(workflow.respond(responseInput(record, { answer: 'yes' }))).rejects.toMatchObject({ statusCode: 409 });
        expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'pending' });
        expect(service.update).not.toHaveBeenCalled();
      }
      release.resolve(); await failed;
      expect(broker.get(ask.id)?.status).toBe('pending');
      if (source === 'closed card repair') {
        await persistInteraction(repos.config, { ...(await workflow.get('app_one', record.id))!, state: 'expired', cardClosedAt: new Date().toISOString(), closeMessage: '已失效' });
      }
      await workflow.reconcile('app_one');
      const pending = (await workflow.get('app_one', record.id))!;
      expect(pending).toMatchObject({ state: 'pending', cardId: record.cardId });
      if (source === 'closed card repair') {
        const update = vi.mocked(service.update).mock.calls.at(-1)![0];
        expect(update).toMatchObject({ messageId: record.cardId, statusLabel: '待回答', elements: vi.mocked(service.reply).mock.calls[0]![0].elements });
        expect(JSON.stringify(buildLarkCard(update))).toContain('dutydeck_workflow');
      }
      fail = false;
      await expect(workflow.respond(responseInput(pending, { answer: 'yes' }))).resolves.toContain('回答已送达');
      await expect(outcome).resolves.toMatchObject({ status: 'answered', answer: 'yes' });
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'answered' });
      expect(vi.mocked(service.update).mock.calls.at(-1)![0].statusLabel).toBe('已回答');
    } finally { fail = false; release.resolve(); workflow.close(); broker.close(); await broker.flush().catch(() => {}); repos.close(); vi.useRealTimers(); }
  });
  it('keeps the card answered when Web answers during a delayed pending-card restoration', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-11T00:00:00Z'));
    const repos = createRepositories(':memory:'); const { service } = makeService();
    const entered = deferred(); const release = deferred();
    let rendered = ''; const delivered: string[] = [];
    vi.mocked(service.update).mockImplementation(async input => {
      if (input.statusLabel === '待回答') { entered.resolve(); await release.promise; }
      rendered = JSON.stringify(buildLarkCard(input));
      delivered.push(input.statusLabel!);
      return { messageId: input.messageId };
    });
    const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    const { runtime } = makeRuntime([runningTask()], []);
    const workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, async () => true, { deferredCloseMs: 0 });
    const outcome = broker.register({ sessionId: 'ses_one', question: 'Continue?', choices: [{ label: 'Yes', value: 'yes' }] });
    void outcome.catch(() => {});
    let restoring: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const ask = broker.listPending()[0]!;
      await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }), { structuredAskCards: true });
      const record = (await workflow.list('app_one'))[0]!;
      await persistInteraction(repos.config, { ...record, state: 'expired', cardClosedAt: new Date().toISOString(), closeMessage: '已失效' });
      restoring = workflow.reconcile('app_one').catch(error => error);
      await entered.promise;
      await broker.answer(ask.id, 'yes', { handledBy: 'Web' }); await outcome;
      await workflow.reconcile('app_one');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'answered' });
      release.resolve(); const restored = await restoring;
      expect(rendered).toContain('已回答');
      expect(restored).toBe(0);
      expect(rendered).not.toContain('dutydeck_workflow');
      expect(delivered).toEqual(['待回答', '已回答']);
      const settled = await workflow.get('app_one', record.id);
      expect(settled).toMatchObject({ state: 'answered', handledBy: 'Web', cardId: record.cardId });
      expect(settled?.cardClosedAt).toBeDefined();
      await workflow.reconcile('app_one'); await workflow.reconcile('app_one');
      expect(rendered).toContain('已回答');
      expect(rendered).not.toContain('dutydeck_workflow');
      expect(delivered).toEqual(['待回答', '已回答']);
    } finally { release.resolve(); await restoring; workflow.close(); broker.close(); await broker.flush().catch(() => {}); repos.close(); vi.useRealTimers(); }
  });
  it('retries a failed pending-card restoration while the broker is still pending', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-11T00:00:00Z'));
    const repos = createRepositories(':memory:'); const { service } = makeService();
    const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    const { runtime } = makeRuntime([runningTask()], []);
    const workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, async () => true, { deferredCloseMs: 0 });
    const outcome = broker.register({ sessionId: 'ses_one', question: 'Continue?', choices: [{ label: 'Yes', value: 'yes' }] });
    void outcome.catch(() => {});
    try {
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const ask = broker.listPending()[0]!;
      await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }), { structuredAskCards: true });
      const record = (await workflow.list('app_one'))[0]!;
      await persistInteraction(repos.config, { ...record, state: 'expired' });
      vi.mocked(service.update).mockRejectedValueOnce(new Error('provider unavailable'));
      await expect(workflow.reconcile('app_one')).rejects.toThrow('provider unavailable');
      expect(broker.get(ask.id)?.status).toBe('pending');
      await workflow.reconcile('app_one');
      expect(service.update).toHaveBeenCalledTimes(2);
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'pending', cardId: record.cardId });
      expect(JSON.stringify(buildLarkCard(vi.mocked(service.update).mock.calls.at(-1)![0]))).toContain('dutydeck_workflow');
    } finally { workflow.close(); broker.close(); await broker.flush().catch(() => {}); repos.close(); vi.useRealTimers(); }
  });
  it('does not redraw a pending card when its restoration CAS loses to an answered receipt', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-11T00:00:00Z'));
    const repos = createRepositories(':memory:'); const { service } = makeService();
    const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    const { runtime } = makeRuntime([runningTask()], []);
    const workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, async () => true, { deferredCloseMs: 0 });
    const outcome = broker.register({ sessionId: 'ses_one', question: 'Continue?' });
    void outcome.catch(() => {});
    try {
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const ask = broker.listPending()[0]!;
      await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }));
      const record = (await workflow.list('app_one'))[0]!;
      await persistInteraction(repos.config, { ...record, state: 'expired' });
      const cas = repos.config.compareAndSet!.bind(repos.config);
      vi.spyOn(repos.config, 'compareAndSet').mockImplementation(async (key, previous, next) => {
        if (key === `lark.interaction.app_one.${record.id}` && JSON.parse(previous!).state === 'expired' && JSON.parse(next).state === 'pending') {
          await broker.answer(ask.id, 'yes', { handledBy: 'Web' }); await outcome;
          await persistInteraction(repos.config, { ...record, state: 'answered', handledBy: 'Web' });
          return false;
        }
        return cas(key, previous, next);
      });
      await expect(workflow.reconcile('app_one')).resolves.toBe(0);
      expect(vi.mocked(service.update).mock.calls.map(([input]) => input.statusLabel)).toEqual(['已回答']);
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'answered' });
    } finally { workflow.close(); broker.close(); await broker.flush().catch(() => {}); repos.close(); vi.useRealTimers(); }
  });
  it.each(['Web', 'phone'])('closes the original card after %s answers, including reconciliation', async handledBy => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-11T00:00:00Z'));
    const repos = createRepositories(':memory:');
    const { service } = makeService();
    const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    const { runtime } = makeRuntime([runningTask()], []);
    const workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, async () => true, { deferredCloseMs: 0 });
    try {
      const outcome = broker.register({ sessionId: 'ses_one', question: 'Continue?', choices: [{ label: 'Yes', value: 'yes' }] });
      await vi.waitFor(() => expect(broker.listPending('ses_one')).toHaveLength(1));
      const ask = broker.listPending('ses_one')[0]!;
      await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }));
      const record = (await workflow.list('app_one'))[0]!;
      await broker.answer(ask.id, 'yes', { handledBy }); await outcome;
      if (handledBy === 'phone') await workflow.observe(context(), agentEvent('text', { relay: 'answer', askId: ask.id, text: 'yes', handledBy }));
      await workflow.reconcile('app_one');
      expect(await workflow.get('app_one', record.id)).toMatchObject({ state: 'answered', handledBy });
      const input = vi.mocked(service.update).mock.calls.at(-1)![0];
      expect(input.messageId).toBe(record.cardId);
      const card = JSON.stringify(buildLarkCard(input));
      expect(card).toContain(`已处理（经 ${handledBy}）`);
      expect(card).not.toContain('dockmux_workflow'); expect(card).not.toContain('已失效');
      await expect(broker.answer(ask.id, 'again')).rejects.toMatchObject({ code: 'RELAY_ASK_SETTLED' });
    } finally { workflow.close(); await broker.close(); repos.close(); vi.useRealTimers(); }
  });
});

it.each(['pending', 'resolving'] as const)('restores an ordinary persistent Ask card across boots without sending another card (%s)', async state => {
  const { directory, filename, repositories } = await openDatabase({ file: true });
  let repos = repositories;
  let broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
  let workflow: LarkWorkflowInteractions | undefined;
  try {
    const waiting = broker.register({ sessionId: 'ses_one', requestId: 'persistent-card', question: 'Continue?' });
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    const ask = broker.listPending()[0]!;
    const firstRuntime = makeRuntime([runningTask()], []).runtime;
    const firstService = makeService();
    const firstWorkflow = new LarkWorkflowInteractions(repos.config, firstRuntime, firstService.service, broker, async () => true);
    await firstWorkflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }));
    const old = { ...(await firstWorkflow.list('app_one'))[0]!, state };
    await persistInteraction(repos.config, old);
    firstWorkflow.close();
    broker.close(); await broker.flush(); await waiting; repos.close();
    repos = createRepositories(filename);
    broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    await broker.initialize();
    const { runtime } = makeRuntime([runningTask()], []);
    const { service, reply } = makeService();
    const authorize = vi.fn(async (_record: LarkInteraction, _actor: string, _action: string) => true);
    workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, authorize);
    await workflow.initialize('app_one');
    expect(await workflow.list('app_one')).toEqual([expect.objectContaining({ state: 'pending', boot: old.boot, cardId: old.cardId })]);
    await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }));
    expect(reply).not.toHaveBeenCalled();
    const reconnected = broker.wait('ses_one', 'persistent-card');
    await workflow.respond(responseInput(old));
    expect(await reconnected).toMatchObject({ status: 'answered', answer: '可以' });
    expect(authorize.mock.calls.some(call => call[2] === 'turn.append')).toBe(true);
    expect(reply).not.toHaveBeenCalled();
  } finally { workflow?.close(); broker.close(); await broker.flush(); repos.close(); await rm(directory, { recursive: true, force: true }); }
});

it('restores option descriptions in a persistent structured Ask card across boots', async () => {
  const { directory, filename, repositories } = await openDatabase({ file: true });
  let repos = repositories;
  let broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
  let workflow: LarkWorkflowInteractions | undefined;
  try {
    const waiting = broker.register({ sessionId: 'ses_one', requestId: 'persistent-description-card', question: 'Continue?',
      choices: [{ label: 'Continue', value: 'continue', description: 'Keep the current context' }] });
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    const ask = broker.listPending()[0]!;
    const firstRuntime = makeRuntime([runningTask()], []).runtime;
    const firstService = makeService();
    const firstWorkflow = new LarkWorkflowInteractions(repos.config, firstRuntime, firstService.service, broker, async () => true);
    await firstWorkflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }));
    expect(JSON.stringify(firstService.reply.mock.calls)).toContain('Keep the current context');
    const old = (await firstWorkflow.list('app_one'))[0]!;
    firstWorkflow.close();
    broker.close(); await broker.flush(); await waiting; repos.close();
    repos = createRepositories(filename);
    broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    await broker.initialize();
    expect(broker.get(ask.id)?.choices).toStrictEqual([{ label: 'Continue', value: 'continue', description: 'Keep the current context' }]);
    const { runtime } = makeRuntime([runningTask()], []);
    const { service, reply } = makeService();
    const authorize = vi.fn(async (_record: LarkInteraction, _actor: string, _action: string) => true);
    workflow = new LarkWorkflowInteractions(repos.config, runtime, service, broker, authorize);
    await workflow.initialize('app_one');
    expect(await workflow.list('app_one')).toEqual([expect.objectContaining({ state: 'pending', boot: old.boot, cardId: old.cardId })]);
    await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: ask.id }));
    expect(reply).not.toHaveBeenCalled();
    const reconnected = broker.wait('ses_one', 'persistent-description-card');
    await workflow.respond(responseInput(old, { answer: 'continue' }));
    expect(await reconnected).toMatchObject({ status: 'answered', answer: 'continue' });
    expect(JSON.stringify(service.update.mock.calls)).toContain('Keep the current context');
    expect(JSON.stringify(service.update.mock.calls)).not.toContain('dutydeck_workflow');
    expect(authorize.mock.calls.some(call => call[2] === 'turn.append')).toBe(true);
    expect(reply).not.toHaveBeenCalled();
  } finally { workflow?.close(); broker.close(); await broker.flush(); repos.close(); await rm(directory, { recursive: true, force: true }); }
});

it('does not send another persistent Ask card after a platform response is lost and the workflow restarts', async () => {
  const { directory, filename, repositories } = await openDatabase({ file: true });
  let repos = repositories;
  let broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
  let workflow: LarkWorkflowInteractions | undefined;
  try {
    const waiting = broker.register({ sessionId: 'ses_one', requestId: 'unknown-card', question: 'Continue?' });
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    const id = broker.listPending()[0]!.id;
    const { runtime } = makeRuntime([runningTask()], []);
    const first = makeService();
    first.reply.mockRejectedValueOnce(new Error('platform response lost'));
    workflow = new LarkWorkflowInteractions(repos.config, runtime, first.service, broker, async () => true);
    await expect(workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: id }))).rejects.toThrow('platform response lost');
    expect(first.reply).toHaveBeenCalledTimes(1);
    expect((await workflow.list('app_one'))[0]).toMatchObject({ relayDeliveryStartedAt: expect.any(String), state: 'pending' });
    workflow.close(); broker.close(); await broker.flush(); await waiting; repos.close();
    repos = createRepositories(filename); broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    await broker.initialize();
    const next = makeService();
    workflow = new LarkWorkflowInteractions(repos.config, runtime, next.service, broker, async () => true);
    await workflow.initialize('app_one');
    await workflow.observe(context(), agentEvent('text', { relay: 'ask', askId: id }));
    expect(next.reply).not.toHaveBeenCalled();
    expect(await broker.result('ses_one', 'unknown-card')).toMatchObject({ status: 'pending' });
    expect(await workflow.list('app_one')).toHaveLength(1);
  } finally { workflow?.close(); broker.close(); await broker.flush(); repos.close(); await rm(directory, { recursive: true, force: true }); }
});

describe('持久提问发卡失败后能不能再发', () => {
  const circuitOpen = () => new LarkServiceError('LARK_CIRCUIT_OPEN', '熔断中', 503);
  const failures: Array<[string, () => Error, boolean]> = [
    ['熔断中，请求没有发出', circuitOpen, true],
    ['超时，结果未知', () => new LarkServiceError('LARK_NETWORK_ERROR', 'no response', 502), false],
    ['平台 5xx，结果未知', () => new LarkServiceError('LARK_OPENAPI_ERROR', 'unavailable', 502, { upstreamHttpStatus: 503 }), false],
    ['发送前核对时提问已失效', () => new LarkServiceError('LARK_INTERACTION_STALE', 'stale', 409), false]
  ];
  it.each(failures.flatMap(([name, error, again]) => [false, true].map(restart => ({ name, error, again, restart }))))('$name（重启=$restart）：再发=$again', async ({ error, again, restart }) => {
    const { directory, filename, repositories } = await openDatabase({ file: true });
    let repos = repositories;
    let broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    let workflow: LarkWorkflowInteractions | undefined;
    const now = vi.spyOn(Date, 'now');
    try {
      const waiting = broker.register({ sessionId: 'ses_one', requestId: 'retry-card', question: 'Continue?' });
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const id = broker.listPending()[0]!.id;
      const { runtime } = makeRuntime([runningTask()], []);
      const { service, reply } = makeService();
      const boot = () => new LarkWorkflowInteractions(repos.config, runtime, service, broker, async () => true);
      const observe = () => workflow!.observe(context(), agentEvent('text', { relay: 'ask', askId: id }));
      reply.mockRejectedValueOnce(error());
      workflow = boot();
      await expect(observe()).rejects.toThrow(error().message);
      expect(reply).toHaveBeenCalledTimes(1);
      if (restart) {
        workflow.close(); broker.close(); await broker.flush(); await waiting; repos.close();
        repos = createRepositories(filename); broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
        await broker.initialize();
        workflow = boot();
        await workflow.initialize('app_one');
      } else {
        // 进程内失败后先歇 5 秒，这期间的心跳不发。
        await observe();
        expect(reply).toHaveBeenCalledTimes(1);
        const later = Date.now() + 6_000;
        now.mockImplementation(() => later);
      }
      await observe();
      await observe();
      expect(reply).toHaveBeenCalledTimes(again ? 2 : 1);
      expect(new Set(reply.mock.calls.map(([input]) => input.idempotencyKey)).size).toBe(1);
      const records = await workflow.list('app_one');
      expect(records).toHaveLength(1);
      if (again) expect(records[0]).toMatchObject({ state: 'pending', cardId: expect.any(String) });
      else expect(records[0]!.cardId).toBeUndefined();
      expect(await broker.result('ses_one', 'retry-card')).toMatchObject({ status: 'pending' });
    } finally { now.mockRestore(); workflow?.close(); broker.close(); await broker.flush(); repos.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('第一次请求结果未知、退避期间同一应用熔断（真实客户端）：不当成没发出，不再发第二张', async () => {
    const { repositories, directory } = await openDatabase();
    const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repositories.config));
    const now = vi.spyOn(Date, 'now');
    let workflow: LarkWorkflowInteractions | undefined;
    try {
      void broker.register({ sessionId: 'ses_one', requestId: 'mid-retry', question: 'Continue?' });
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const id = broker.listPending()[0]!.id;
      const sends: string[] = [];
      const client = createLarkCardService({ LARK_APP_ID: 'cli_mid_retry', LARK_APP_SECRET: 'fake', LARK_API_RETRY_MAX_ATTEMPTS: '1', LARK_API_RETRY_BASE_MS: '300' }, async url => {
        const path = new URL(String(url)).pathname;
        if (path.includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 'fake', expire: 7200 });
        if (path.endsWith('/reply')) sends.push(path);
        return Response.json({ code: 1 }, { status: 503 });
      });
      workflow = new LarkWorkflowInteractions(repositories.config, makeRuntime([runningTask()], []).runtime, client, broker, async () => true);
      const observe = () => workflow!.observe(context(), agentEvent('text', { relay: 'ask', askId: id }));
      const first = observe().catch(error => error);
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      for (let i = 0; i < 8; i++) await client.listChatMembers({ chatId: 'oc_other' }).catch(() => undefined);
      expect((await client.listChatMembers({ chatId: 'oc_other' }).catch(error => error)).code).toBe('LARK_CIRCUIT_OPEN');
      expect((await first).code).toBe('LARK_OPENAPI_ERROR');
      expect((await workflow.list('app_one'))[0]).toMatchObject({ relayDeliveryStartedAt: expect.any(String) });
      const later = Date.now() + 60_000;
      now.mockImplementation(() => later);
      const sent = sends.length;
      await observe();
      expect(sends).toHaveLength(sent);
    } finally { now.mockRestore(); workflow?.close(); broker.close(); await broker.flush(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it('全文附件已送达、卡片因熔断没有发出：重试只补卡片，不再传一次附件', async () => {
    const { repositories, directory } = await openDatabase();
    const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repositories.config));
    const now = vi.spyOn(Date, 'now');
    let workflow: LarkWorkflowInteractions | undefined;
    try {
      void broker.register({ sessionId: 'ses_one', requestId: 'long-card', question: '长'.repeat(40_000) });
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const id = broker.listPending()[0]!.id;
      const { service, reply } = makeService();
      vi.mocked(service.replyFile).mockResolvedValue({ messageId: 'om_full', chatId: 'oc_chat' });
      reply.mockRejectedValueOnce(circuitOpen());
      workflow = new LarkWorkflowInteractions(repositories.config, makeRuntime([runningTask()], []).runtime, service, broker, async () => true);
      const observe = () => workflow!.observe(context(), agentEvent('text', { relay: 'ask', askId: id }));
      await expect(observe()).rejects.toThrow('熔断中');
      const later = Date.now() + 6_000;
      now.mockImplementation(() => later);
      await observe();
      expect(reply).toHaveBeenCalledTimes(2);
      expect(service.replyFile).toHaveBeenCalledTimes(1);
    } finally { now.mockRestore(); workflow?.close(); broker.close(); await broker.flush(); repositories.close(); await rm(directory, { recursive: true, force: true }); }
  });
});

describe('diff questions', () => {
  const short = '--- a/notes.md\n+++ b/notes.md\n@@ -1 +1 @@\n-old\n+<at id=all></at> new\n';
  const long = short.replace('new', '文'.repeat(12000) + 'tail');
  const setup = async (diff = short, choices: RelayAskChoice[] = [{ label: '更新', value: 'apply' }, { label: '取消', value: 'cancel' }]) => {
    const { repositories, directory } = await openDatabase();
    const publisher = { publish: vi.fn(async () => undefined) };
    const broker = new RelayAskBroker(publisher, createRelayAskStore(repositories.config));
    const defer = vi.fn(async () => undefined);
    broker.addDeferredHandler(defer);
    const input = { sessionId: 'ses_one', requestId: 'review', question: '更新 <at id=all></at>？', diff, choices };
    const waiting = broker.register(input);
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    const ask = broker.listPending()[0]!;
    const { runtime } = makeRuntime([runningTask()], []);
    const { reply, service } = makeService();
    reply.mockResolvedValue({ messageId: 'om_original', chatId: 'oc_chat' });
    vi.mocked(service.replyFile).mockResolvedValue({ messageId: 'om_full', chatId: 'oc_chat' });
    const authorize = vi.fn(async () => true);
    const workflow = new LarkWorkflowInteractions(repositories.config, runtime, service, broker, authorize);
    const observe = () => workflow.observe(context({ event: larkMessage({ threadId: 'omt_thread', senderOpenId: 'user_one' }) }),
      agentEvent('text', { relay: 'ask', askId: ask.id }), { adhdMode: true });
    return { workflow, observe, broker, input, waiting, defer, ask, reply, service, authorize, publisher, repositories, runtime,
      record: async () => (await workflow.list('app_one'))[0]!,
      close: async () => { workflow.close(); broker.close(); await broker.flush(); await waiting; repositories.close(); await rm(directory, { recursive: true, force: true }); } };
  };

  it('renders literal complete text inline, checks card identity, authorizes the responder and resolves only once', async () => {
    const h = await setup();
    try {
      expect(h.defer).not.toHaveBeenCalled();
      await h.observe();
      expect(h.service.uploadFile).not.toHaveBeenCalled();
      const record = await h.record();
      const details = record.askPendingElements!.find(element => element.element_id === 'workflow_diff_details');
      expect(details).toMatchObject({ tag: 'div', text: { tag: 'plain_text', content: expect.stringContaining(short) } });
      const sent = JSON.parse(larkCardRequestBody(vi.mocked(h.service.reply).mock.calls[0]![0], { msg_type: 'interactive' }).content);
      expect(sent.body.elements).toContainEqual(details);
      expect(sent.body.elements).toContainEqual(expect.objectContaining({ element_id: 'workflow_answer_choice_0' }));
      expect(JSON.stringify(details)).toContain('notes.md');
      expect(JSON.stringify(details)).toContain('+1 −1');
      expect(JSON.stringify(h.publisher.publish.mock.calls)).not.toContain('notes.md');
      expect(h.workflow.acceptsReply(record, '更新', true)).toBe(false);
      await expect(h.broker.answer(h.ask.id, 'apply')).rejects.toMatchObject({ code: 'RELAY_DIFF_REVIEW_REQUIRED' });
      for (const patch of [{ callback: false, cardId: undefined }, { cardId: 'forward' }, { answer: 'invalid' }, { other: 'apply' }])
        await expect(h.workflow.respond(responseInput(record, { answer: 'apply', ...patch }))).rejects.toBeTruthy();
      h.authorize.mockResolvedValue(false);
      await expect(h.workflow.respond(responseInput(record, { answer: 'apply' }))).rejects.toMatchObject({ code: 'LARK_INTERACTION_DENIED' });
      h.authorize.mockResolvedValue(true);
      await h.workflow.respond(responseInput(record, { answer: 'apply' }));
      await expect(h.waiting).resolves.toMatchObject({ answer: 'apply', status: 'answered' });
      await expect(h.workflow.respond(responseInput(record, { answer: 'apply' }))).rejects.toBeTruthy();
    } finally { await h.close(); }
  });

  it('maps a quoted number by visible position even when the hidden values are swapped', async () => {
    const h = await setup(short, [{ label: '采用', value: '2' }, { label: '保留', value: '1' }]);
    try {
      await h.observe();
      const record = await h.record();
      const results = await Promise.allSettled([1, 2].map(() =>
        h.workflow.respond(responseInput(record, { callback: false, answer: '2' }))));
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      await expect(h.waiting).resolves.toMatchObject({ answer: '1', status: 'answered' });
      expect(await h.record()).toMatchObject({ state: 'answered', answerLabel: '保留' });
    } finally { await h.close(); }
  });

  it('rejects hidden values and conflicts between a visible label and another position', async () => {
    const h = await setup(short, [{ label: '2', value: 'apply' }, { label: '保留', value: 'keep' }]);
    try {
      await h.observe();
      const record = await h.record();
      for (const answer of ['2', 'apply', 'keep']) {
        await expect(h.workflow.respond(responseInput(record, { callback: false, answer }))).rejects.toMatchObject({ code: 'LARK_ANSWER_CHOICE_INVALID' });
      }
      expect(h.broker.get(h.ask.id)?.status).toBe('pending');
      await h.workflow.respond(responseInput(record, { callback: false, answer: '保留' }));
      await expect(h.waiting).resolves.toMatchObject({ answer: 'keep', status: 'answered' });
    } finally { await h.close(); }
  });

  it('escapes option mentions in the sent close card and when repainting an old cached receipt', async () => {
    const label = '采用 <at id=all></at> [说明](https://example.org)';
    const h = await setup(short, [{ label, value: 'apply' }, { label: '取消', value: 'cancel' }]);
    const update = vi.mocked(h.service.update);
    const assertClosed = () => {
      const sent = JSON.parse(larkCardRequestBody(update.mock.calls.at(-1)![0], { msg_type: 'interactive' }).content);
      expect(JSON.stringify(sent)).not.toContain('<at id=all>');
      expect(JSON.stringify(sent)).toContain('已采用 &lt;at id=all&gt;');
      expect(JSON.stringify(sent)).not.toContain('[说明](');
    };
    try {
      await h.observe();
      await h.workflow.respond(responseInput(await h.record(), { answer: 'apply' }));
      await expect(h.waiting).resolves.toMatchObject({ answer: 'apply', status: 'answered' });
      assertClosed();
      update.mockClear();
      await persistInteraction(h.repositories.config, { ...await h.record(), cardClosedAt: undefined, closeRetryAt: undefined, closeMessage: '已' + label });
      const fresh = new LarkWorkflowInteractions(h.repositories.config, h.runtime, h.service, h.broker, h.authorize);
      try { await fresh.reconcile('app_one'); assertClosed(); } finally { fresh.close(); }
    } finally { await h.close(); }
  });

  it('rechecks requester authority on recovery and immediately before PATCH', async () => {
    const h = await setup();
    const update = vi.mocked(h.service.update);
    try {
      await h.observe();
      h.broker.setContinuationChecker(async () => 'unknown');
      await h.workflow.reconcile('app_one');
      expect((await h.record()).state).toBe('expired');
      expect(JSON.stringify(update.mock.calls)).not.toContain('notes.md');
      update.mockClear();
      h.broker.setContinuationChecker(async () => 'available');
      h.authorize.mockResolvedValue(false);
      await h.workflow.reconcile('app_one');
      expect(update).not.toHaveBeenCalled();
      expect((await h.record()).state).toBe('expired');

      h.authorize.mockResolvedValue(true);
      const sent: string[] = [];
      let revoke = true;
      update.mockImplementation(async input => {
        if (revoke) h.authorize.mockResolvedValue(false);
        await input.beforeSend?.();
        sent.push(JSON.stringify(input.elements));
        return {};
      });
      await h.workflow.reconcile('app_one');
      expect(update).toHaveBeenCalled();
      expect(sent.join('')).not.toContain('notes.md');
      expect((await h.record()).state).toBe('expired');
      revoke = false;
      h.authorize.mockResolvedValue(true);
      await h.workflow.reconcile('app_one');
      expect(sent.join('')).toContain('notes.md');
      expect((await h.record()).state).toBe('pending');
    } finally { await h.close(); }
  });

  it('confirms the full attachment at the same anchor before showing choices and accepting a quoted option', async () => {
    const h = await setup(long);
    try {
      await h.observe();
      expect(h.service.replyFile).toHaveBeenCalledBefore(h.service.reply);
      expect(h.service.replyFile).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_trigger', replyInThread: true }));
      expect(h.service.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_trigger', replyInThread: true }));
      expect(Buffer.from(vi.mocked(h.service.uploadFile).mock.calls[0]![0].data).toString()).toContain(long);
      const record = await h.record();
      expect(JSON.stringify(record.askPendingElements)).toContain('全文附件');
      expect(JSON.stringify(record.askPendingElements)).not.toContain('文tail');
      await h.workflow.respond(responseInput(record, { answer: '更新', callback: false }));
      await expect(h.waiting).resolves.toMatchObject({ answer: 'apply', status: 'answered' });
    } finally { await h.close(); }
  });

  it.each(['unknown', 'different chat', 'revoked', 'expired'])('never accepts a selection after %s delivery', async failure => {
    const h = await setup(long);
    try {
      vi.mocked(h.service.replyFile).mockImplementation(async () => {
        if (failure === 'unknown') throw new Error('timeout');
        if (failure === 'revoked') h.authorize.mockResolvedValue(false);
        if (failure === 'expired') { await h.broker.cancelSession('ses_one'); await h.broker.flush(); }
        return { messageId: 'om_full', chatId: failure === 'different chat' ? 'oc_other' : 'oc_chat' };
      });
      await h.observe().catch(() => undefined);
      await h.observe().catch(() => undefined);
      expect(h.service.replyFile).toHaveBeenCalledOnce();
      expect(h.service.reply).not.toHaveBeenCalled();
      const record = await h.record();
      expect(record.cardId).toBeUndefined();
      await expect(h.workflow.respond(responseInput(record, { callback: false, answer: '更新' }))).rejects.toBeTruthy();
      await expect(h.broker.answer(h.ask.id, 'apply')).rejects.toBeTruthy();
    } finally { await h.close(); }
  });

  it('rejects same-id mutations and invalidates only the explicitly superseded card', async () => {
    const h = await setup();
    try {
      await h.observe();
      const record = await h.record();
      await expect(h.broker.register({ ...h.input, diff: long })).rejects.toMatchObject({ code: 'RELAY_ASK_CONFLICT' });
      const independent = h.broker.register({ ...h.input, requestId: 'independent', diff: long });
      await vi.waitFor(() => expect(h.broker.listPending()).toHaveLength(2));
      const replacement = h.broker.register({ ...h.input, requestId: 'review-v2', supersedes: h.input.requestId, diff: long });
      await expect(h.waiting).resolves.toMatchObject({ status: 'cancelled' });
      expect(h.broker.listPending().map(ask => ask.requestId).sort()).toEqual(['independent', 'review-v2']);
      await expect(h.workflow.respond(responseInput(record, { answer: 'apply' }))).rejects.toBeTruthy();
      h.broker.close(); await Promise.all([independent, replacement]);
    } finally { await h.close(); }
  });
});
