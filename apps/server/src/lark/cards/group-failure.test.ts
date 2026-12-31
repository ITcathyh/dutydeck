// 每个会往群里发失败、恢复、受阻提示的入口都喂一条假报错，断言群里看不到其中的路径、会话编号和令牌；
// 私聊仍给详情。要靠整套协调器才能走到的入口，用例写在各自的测试文件里，搜 leakedRaw 可以找全。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, VerificationResponse, WorkItem } from '@dutydeck/shared';
import { createRepositories, type RepositoryBundle } from '@dutydeck/storage';
import { leakedRaw, rawFailure, rawFailures } from '../../platform/group-reason.test-helpers.js';
import type { NodeChatView } from '../../nodes/chat-tasks.js';
import { larkBotsConfigKey } from '../../bots/config.js';
import { larkIdentityPermissionHelp } from '../api/client.js';
import { describeLarkTaskRecovery, larkUnknownTaskMarkdown } from '../coordinator/task-recovery.js';
import { larkReplayUnsafeReason } from '../coordinator/turn-redispatch.js';
import { larkFallbackNoteForChat } from '../session/agent-fallback.js';
import { deliverLarkSessionNotice } from '../session/notice.js';
import { LarkWorkbench, workItemElements } from '../workflow/workbench.js';
import { LarkConfirmCards } from './confirm-cards.js';
import { nodeTaskCardInput } from './node-task-card.js';
import { renderLarkProcessElements, renderLarkRecordExport, renderLarkResultElements } from './renderer.js';
import { executeScheduleCommand } from './schedule-command.js';
import { renderLarkVerificationElement } from './verification-element.js';

const opened: RepositoryBundle[] = [];
afterEach(() => { for (const repos of opened.splice(0)) repos.close(); });
const open = async (config: object = {}) => {
  const repos = createRepositories(':memory:'); opened.push(repos);
  await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_a', appSecret: 'fixture', workspace: '/tmp', defaultAgentId: 'mock', listening: true, fullTrustConfirmed: true, ...config }]));
  return repos;
};
const errorEvent = (data: Record<string, unknown>): AgentEvent => ({ id: 'e', sessionId: 's', sequence: 1, timestamp: '2026-12-24T00:00:00Z', type: 'error', data });

describe.each(rawFailures)('假报错不进群：%s', raw => {
  it.each([undefined, 'START_FAILED', 'PROMPT_NOT_WRITTEN', 'EACCES', 'claude_api_max_output_tokens', 'CLI_PROGRAM_STATUS_ERROR', 'AGENT_IDLE_TIMEOUT', 'SOMETHING_NEW'])('任务失败：结果卡、过程卡和导出的记录（错误码 %s）', code => {
    const events = [errorEvent({ message: raw, ...(code ? { code } : {}) }), errorEvent({ message: `中断任务失败：${raw}` }), errorEvent({ message: `取消排队任务失败：${raw}` })];
    expect(leakedRaw(renderLarkResultElements(events, { state: 'failed', chatType: 'group' }))).toEqual([]);
    expect(leakedRaw(renderLarkProcessElements(events, {}, false, 'group'))).toEqual([]);
    expect(leakedRaw(renderLarkRecordExport(events, 'group'))).toEqual([]);
    expect(leakedRaw(renderLarkRecordExport(events, 'p2p'))).toContain('/srv/private');
  });

  it('验证没能执行、验证没通过', () => {
    const latest: VerificationResponse = { id: 'v1', sessionId: 's1', command: 'pnpm test', status: 'failed', startedAt: '2026-12-24T00:00:00Z', output: '', outputTruncated: false, stale: false, error: raw } as VerificationResponse;
    for (const input of [{ auto: { phase: 'infrastructure' as const, error: raw } }, { latest }]) {
      const render = (chatType?: string) => renderLarkVerificationElement({ command: 'pnpm test', chatType, ...input as object })!;
      expect(leakedRaw(render('group'))).toEqual([]);
      expect(leakedRaw(render())).toEqual([]);
      expect(render('group').content).toContain('验证未通过');
      expect(leakedRaw(render('p2p'))).toContain('/srv/private');
    }
  });

  it('工作项：步骤失败、目标失败、Leader 没能代判、多方案对比的说明和清理结果', () => {
    const item = {
      id: 'work_1', parentSessionId: 's1', title: '标题', goal: '目标', revision: 1, status: 'failed', error: raw,
      plan: { title: '计划', outputStepId: 'impl', steps: [{ id: 'impl', title: '实现', kind: 'agent', agentId: 'worker', instruction: '做', dependsOn: [] }] },
      steps: [{ id: 'impl', status: 'failed', attempts: [{ id: 'a1', number: 1, status: 'failed', createdAt: '', updatedAt: '', error: raw }] }],
      delivery: { status: 'not_requested', attempts: 0 }, createdAt: '', updatedAt: ''
    } as WorkItem;
    const compared = { ...item, compare: { baselineCommit: 'c', uncommittedFiles: 0, results: { impl: { outcome: 'failed', verification: 'unknown', note: raw } }, cleanup: [{ stepId: 'impl', removed: false, path: '/srv/private/tree', reason: raw }] } } as WorkItem;
    const request = { stepId: 'impl', requestId: 'r1', taskId: 't1', kind: 'question', text: '选哪个分支？', leader: { reason: raw } } as never;
    for (const [value, requests] of [[item, []], [compared, []], [{ ...item, status: 'waiting' }, [request]]] as Array<[WorkItem, never[]]>) {
      expect(leakedRaw(workItemElements(value, requests))).toEqual([]);
      expect(leakedRaw(workItemElements(value, requests, { privateChat: true }))).toContain('/srv/private');
    }
  });

  it('完整披露失败时不渲染批准按钮，但保留拒绝入口', () => {
    const task = {
      id: 'n_permission', kind: 'dispatch', state: 'accepted', title: '执行受控操作', nodeId: 'node1', nodeName: '构建机', requesterId: 'ou_a', cwd: '/srv/private', directories: ['/srv/private'],
      waits: [{ kind: 'permission', id: 'wait_1', title: '运行命令', operation: { source: 'acp_tool_call', kind: 'execute', cwd: '/srv/private', command: 'rm -rf /srv/private', commandExact: true, disclosure: 'hidden' }, approvable: false }],
      card: {}, createdAt: '', updatedAt: '', place: { appId: 'cli_a', chatId: 'oc_group', chatType: 'group', scopeId: 'chat', messageId: 'om_a' }
    };
    const card = nodeTaskCardInput({ online: true, machines: [{ id: 'node1', info: { allow: ['approvals'] } }], task } as unknown as NodeChatView, undefined, 1000);
    const json = JSON.stringify(card);
    expect(json).not.toContain('node_approve');
    expect(json).toContain('node_reject');
    expect(json).toContain('操作或范围没有完整展示，不能在这里批准。');
  });

  it('派给其他机器的任务：失败原因和操作没成功的说明', () => {
    const view = (chatType: string, patch: object) => ({ online: true, machines: [], task: {
      id: 'n1', kind: 'dispatch', state: 'failed', title: '跑测试', nodeId: 'node1', nodeName: '构建机', requesterId: 'ou_a', waits: [], card: {}, createdAt: '', updatedAt: '',
      place: { appId: 'cli_a', chatId: 'oc_a', chatType, scopeId: 'chat', messageId: 'om_a' }, ...patch } }) as unknown as NodeChatView;
    for (const patch of [{ error: raw }, { note: raw }]) {
      expect(leakedRaw(nodeTaskCardInput(view('group', patch), undefined, 1000))).toEqual([]);
      expect(leakedRaw(nodeTaskCardInput(view('p2p', patch), undefined, 1000))).toContain('/srv/private');
    }
  });

  it('排队受阻、结果未知、能不能重做的说明，换 Agent 的说明', async () => {
    for (const status of ['queued', 'reconcile_required', 'legacy_unresolved']) {
      const runtime = { getTaskRecovery: async () => ({ status, blockers: [{ code: raw, message: raw, detail: raw, taskId: raw }] }) } as any;
      for (const options of [{}, { relaunch: true, continueInPlace: true }]) expect(leakedRaw(await describeLarkTaskRecovery(runtime, 's1', 't1', status, undefined, options))).toEqual([]);
    }
    const command = '/srv/private/app/run.sh --session ses_1a2b3c4d5e6f';
    const unsafe = larkReplayUnsafeReason([{ ...errorEvent({ id: 'c1', name: 'Bash', input: { command } }), type: 'tool_call' }]);
    // 只写命令名，不写它的路径和参数。
    expect(leakedRaw(unsafe ?? '').filter(item => item !== 'run.sh')).toEqual([]);
    expect(leakedRaw(larkUnknownTaskMarkdown({ taskId: 't1', status: 'reconcile_required', actionable: true, target: raw, kind: 'attempt', submission: 'intent_recorded', reasonCode: raw } as never, { safe: false }))).toEqual([]);
    for (const note of [`兜底 Agent spare 启动失败：${raw}`, `Agent mock 不可用，已切换到兜底 Agent spare（${raw}）。使用新会话`, raw]) {
      expect(leakedRaw(larkFallbackNoteForChat(note, 'group'))).toEqual([]);
      expect(leakedRaw(larkFallbackNoteForChat(note, 'p2p'))).toContain('/srv/private');
    }
  });

  it('查不到发送人身份', () => {
    expect(leakedRaw(larkIdentityPermissionHelp(new Error(raw), 'cli_a', 'group'))).toEqual([]);
    expect(leakedRaw(larkIdentityPermissionHelp(new Error(raw), 'cli_a', 'p2p'))).toContain('/srv/private');
  });

  it('/schedule 列表里的停用原因和没查成的原因', async () => {
    const schedule = { id: 'sch1', name: '巡检', prompt: '看一下', enabled: false, timezone: 'UTC', disabledReason: raw, trigger: { kind: 'at', at: '2026-12-24T00:00:00Z' },
      wait: { description: '等构建', until: '2026-12-25T00:00:00Z', onTimeout: 'notify', maxFires: 1, state: 'stopped', checkError: raw } };
    const list = (chatType: string) => executeScheduleCommand({ listBySession: async () => ({ schedules: [schedule] }) } as any, undefined, 's1', '',
      { senderOpenId: 'ou_a', chatType } as any, { allowedUsers: [] } as any);
    expect(leakedRaw(await list('group'))).toEqual([]);
    expect(await list('group')).toContain('停用原因：计划不能继续执行，请联系管理员查看。');
    expect(leakedRaw(await list('p2p'))).toContain('/srv/private');
  });

  it('确认卡点了之后没有改成', async () => {
    const repos = await open();
    const update = vi.fn(async (_input: unknown) => ({ messageId: 'om_card' })), create = async () => ({ messageId: 'om_card' });
    const cards = new LarkConfirmCards({ repository: repos.collaboration, readConfig: async () => ({ appId: 'cli_a', listening: true }) as any, serviceFor: () => ({ reply: create, send: create, update }) as any });
    cards.register('demo', { authorize: async () => true, apply: async () => { throw new Error(raw); } });
    const fail = async (chatId: string, directTo?: string) => {
      const scope = { appId: 'cli_a', chatId };
      const record = await cards.request({ kind: 'demo', scope, requesterId: 'ou_a', replyTo: { messageId: 'om_1' }, title: '确认', summary: '改成按需', payload: {}, ...(directTo ? { directTo } : {}) });
      await cards.handle('cli_a', { dutydeck_confirm: 'confirm', confirm_id: record!.id, chat_id: chatId }, 'ou_a', { messageId: 'om_card', chatId: directTo ? 'oc_direct' : chatId });
      return update.mock.lastCall![0];
    };
    expect(leakedRaw(await fail('oc_group'))).toEqual([]);
    expect(JSON.stringify(update.mock.lastCall)).toContain('没有改成：');
    expect(leakedRaw(await fail('direct:ou_a', 'ou_a'))).toContain('/srv/private');
  });
});

it('确认卡显示截止时间和操作范围，目标漂移、无权限与过期点击都不执行', async () => {
  const repos = await open();
  const now = Date.parse('2026-12-31T00:00:00.000Z');
  const reply = vi.fn(async (_input: any) => ({ messageId: 'om_confirm' }));
  const update = vi.fn(async (_input: any) => ({ messageId: 'om_confirm' }));
  const cards = new LarkConfirmCards({ repository: repos.collaboration, readConfig: async () => ({ appId: 'cli_a', listening: true }) as any,
    serviceFor: () => ({ reply, update }) as any, now: () => new Date(now), ttlMs: 3_600_000 });
  const apply = vi.fn(async () => '已改成');
  cards.register('demo', { requesterOnly: true, authorize: async () => true, apply });
  const record = await cards.request({ kind: 'demo', scope: { appId: 'cli_a', chatId: 'oc_group' }, requesterId: 'ou_a', replyTo: { messageId: 'om_source' }, title: '确认', summary: '改成按需', payload: {} });
  expect(record).toBeDefined();
  expect(JSON.stringify(reply.mock.calls[0])).toContain('截止：2026-12-31 09:00（北京时间）');
  expect(JSON.stringify(reply.mock.calls[0])).toContain('操作人：仅发起人');
  expect(await cards.handle('cli_a', { dutydeck_confirm: 'confirm', confirm_id: record!.id, chat_id: 'oc_other' }, 'ou_a', { messageId: 'om_confirm', chatId: 'oc_other' }))
    .toMatchObject({ type: 'warning', content: '这张确认卡已失效。' });
  expect(apply).not.toHaveBeenCalled();
  cards.register('demo', { requesterOnly: true, authorize: async () => '没有权限', apply });
  expect(await cards.handle('cli_a', { dutydeck_confirm: 'confirm', confirm_id: record!.id, chat_id: 'oc_group' }, 'ou_b', { messageId: 'om_confirm', chatId: 'oc_group' }))
    .toMatchObject({ type: 'warning', content: '只有发起人能操作这张确认卡。' });
  cards.register('demo', { requesterOnly: true, authorize: async () => true, apply });
  const expired = new LarkConfirmCards({ repository: repos.collaboration, readConfig: async () => ({ appId: 'cli_a', listening: true }) as any,
    serviceFor: () => ({ reply, update }) as any, now: () => new Date(now + 3_600_001), ttlMs: 3_600_000 });
  expired.register('demo', { requesterOnly: true, authorize: async () => true, apply });
  const toast = await expired.handle('cli_a', { dutydeck_confirm: 'confirm', confirm_id: record!.id, chat_id: 'oc_group' }, 'ou_a', { messageId: 'om_confirm', chatId: 'oc_group' });
  expect(toast).toMatchObject({ type: 'warning', content: '这张确认卡已过期，没有改动。' });
  expect(apply).not.toHaveBeenCalled();
  expect(JSON.stringify(update.mock.calls.at(-1))).toContain('已过期');
  expect(JSON.stringify(update.mock.calls.at(-1))).not.toContain('confirm_actions');
});

it('Leader 规划失败的文字提醒：群里用不带原始报错的说法，私聊用原文', async () => {
  const repos = await open(), replyText = vi.fn(async (_input: { text: string }) => ({ messageId: 'om_sent' }));
  await repos.config.set('workbench.target.work_1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_group', replyMessageId: 'om_root', replyInThread: true }));
  for (const [chatType, leaked] of [['group', []], ['p2p', ['/srv/private']]] as const) {
    const runtime = { getSession: async () => ({ id: 's1', sourceId: `cli_a:oc_group:${chatType}:thread:om_root` }) };
    const workbench = new LarkWorkbench(repos, runtime as any, (() => ({})) as any, (() => ({})) as any, async () => true, { client: () => ({ replyText }) as any, log: { info: vi.fn(), warn: vi.fn() } } as any);
    await workbench.notice('work_1', `Leader 规划失败：${rawFailure}`, `k_${chatType}`, 'ou_a', { sessionId: 's1', text: 'Leader 规划失败：运行出错' });
    expect(leakedRaw(replyText.mock.lastCall![0].text)).toEqual(leaked.length ? expect.arrayContaining([...leaked]) : []);
  }
});

it('排队受阻的提醒不带挡住它的会话编号和管理命令', async () => {
  const repos = await open(), sendText = vi.fn(async (_input: unknown) => ({ messageId: 'om_sent' }));
  const session = { id: 's1', source: 'lark', sourceId: 'cli_a:oc_group:group', cwd: '/tmp' };
  await deliverLarkSessionNotice(repos, () => ({ sendText, replyText: sendText }) as any, session as any,
    { id: 'n1', kind: 'workspace_blocked', taskId: 't1', message: `- 会话 ses_1a2b3c4d5e6f：${rawFailure}`, sessionIds: ['s1'] } as any, { warn: vi.fn() });
  expect(sendText).toHaveBeenCalledOnce();
  expect(leakedRaw(sendText.mock.calls)).toEqual([]);
});
