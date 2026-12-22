import { describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { TestLarkCoordinator } from './test-fixture.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkInteraction } from '../workflow/types.js';

const bot = (patch: Partial<StoredLarkConfig> = {}) => ({ appId: 'cli_rules', appSecret: 'fake-secret', listening: true, allowedUsers: [], allowedEmails: [], allowedBots: [], highRiskAllowedUsers: [], highRiskAllowedEmails: [], ...patch });
const record = { appId: 'cli_rules', sessionId: 'ses_one', taskId: 'task_one', turn: 1, event: { chatId: 'oc_group', chatType: 'group', messageId: 'om_1', senderOpenId: 'ou_alice' } } as unknown as LarkInteraction;

/** 谁能建工作区审批规则：接入群管理的 Bot 只认机器人级管理员；非托管 Bot 只认非空访问白名单。 */
describe('coordinator authorizeWorkspaceRule', () => {
  const coordinator = async (config: Record<string, unknown>, managed?: { botAdmin: (actor: string) => boolean; groupAdmin?: (actor: string) => boolean }) => {
    const repos = createRepositories(':memory:');
    await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    const authorize = vi.fn(async (_appId: string, _chatId: string, actor: string, action: string) => managed ? { allowed: managed.groupAdmin?.(actor) ?? false, action } : undefined);
    const botAdmin = vi.fn(async (_appId: string, actor: string) => managed ? managed.botAdmin(actor) : undefined);
    const service = { getUserEmails: vi.fn(async () => [] as string[]) };
    const instance = new TestLarkCoordinator({} as any, service as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any, Math.random, 'ou_bot', undefined, repos.channelMappings,
      async () => 'group', undefined, { externalStatus: async () => ({ state: 'internal', denied: false }), authorize, botAdmin, highRiskOpenIds: async () => [] } as any, { store: repos.config });
    return { check: (actor: string) => instance.parts.core.authorizeWorkspaceRule(record, actor), authorize, botAdmin, close: () => { instance.stop(); repos.close(); } };
  };

  it('on a managed bot accepts only bot-level admins, never group-level admins (finding 6)', async () => {
    const h = await coordinator(bot(), { botAdmin: actor => actor === 'ou_alice', groupAdmin: actor => actor === 'ou_carol' });
    try {
      expect(await h.check('ou_alice')).toBe(true);
      // 只在卡片所在群是管理员的人不能建对整个机器人生效的规则。
      expect(await h.check('ou_carol')).toBe(false);
      expect(await h.check('ou_bob')).toBe(false);
      expect(h.botAdmin).toHaveBeenCalledWith('cli_rules', 'ou_carol');
      expect(h.authorize).not.toHaveBeenCalled();
    } finally { h.close(); }
  });

  it('on an unmanaged bot allows only members of a non-empty access whitelist', async () => {
    const open = await coordinator(bot());
    try { expect(await open.check('ou_alice')).toBe(false); } finally { open.close(); }
    const listed = await coordinator(bot({ allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] }));
    try {
      expect(await listed.check('ou_alice')).toBe(true);
      expect(await listed.check('ou_bob')).toBe(false);
    } finally { listed.close(); }
    const stopped = await coordinator(bot({ listening: false, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] }));
    try { expect(await stopped.check('ou_alice')).toBe(false); } finally { stopped.close(); }
  });
});

/** 自动批准的来源单独写进事件：工作区规则不复用「本会话允许」的标志（finding 32）。 */
describe('coordinator auto-approval annotations', () => {
  it('records which mechanism approved the request without sharing the session-allow flag', () => {
    const repos = createRepositories(':memory:');
    const instance = new TestLarkCoordinator({} as any, {} as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any, Math.random, 'ou_bot', undefined, repos.channelMappings,
      async () => 'group', undefined, undefined, { store: repos.config });
    try {
      const task = { id: 'task_one', group: { tail: Promise.resolve() }, turn: 1, epoch: 0, scopeId: 'group', prompt: '', resources: [], state: 'running' as const, sessionId: 'ses_one', events: [] as any[], config: bot() as StoredLarkConfig, event: record.event };
      const options = instance.parts.core.workflowObserveOptions(task);
      options.onAutoApproved('perm_rule', { by: 'workspace_rule', rule: 'pnpm test' });
      options.onAutoApproved('perm_session', { by: 'session_allow' });
      expect(task.events.map(event => [event.id, event.data])).toEqual([
        ['auto_approved_perm_rule', { id: 'perm_rule', autoApprovedBy: 'workspace_rule', workspaceRule: 'pnpm test' }],
        ['auto_approved_perm_session', { id: 'perm_session', autoApprovedBy: 'session_allow', sessionAllowed: true }]
      ]);
    } finally { instance.stop(); repos.close(); }
  });
});

/** 逐项审批的权限卡命中类别规则时，批准（含本会话、本工作区允许）只认这一类的确认人；没命中时照旧。 */
describe('permission cards for a guarded category', () => {
  it('lets only the category approvers approve, whatever the ordinary role says', async () => {
    const repos = createRepositories(':memory:');
    const approvalRules = [{ id: 'publish', category: { id: 'publish', name: '发布' }, commands: ['npm publish'], tools: ['mcp__records__delete'], approvers: { users: [{ openId: 'ou_owner', name: 'Owner' }, { openId: 'ou_alice', name: 'Alice' }], roles: [] } }];
    await repos.config.set(larkBotsConfigKey, JSON.stringify([bot({ approvalRules } as never)]));
    let request: any = { id: 'perm', title: 'Bash', operation: { command: 'npm publish --tag next' } };
    // 真实收件记录 + 按账本写法给出的任务；steering 是并入 task_one 的插话。
    const steering: any[] = [], senders: Record<string, string> = { task_one: 'ou_alice', task_bob: 'ou_owner', task_bot: 'ou_robot' };
    for (const [taskId, openId] of Object.entries(senders)) await repos.config.set(`lark.inbox.cli_rules.om_${taskId}`, JSON.stringify({ appId: 'cli_rules', event: { senderOpenId: openId, senderType: taskId === 'task_bot' ? 'app' : 'user' } }));
    const runtime = { getPendingPermissions: async () => [request], getTask: async () => ({ id: 'task_one', status: 'running' }), getSessionExecutions: () => steering,
      getAcceptedTask: (id: string) => senders[id] && { task: { id, sessionId: 'ses_one' }, request: { namespace: 'runtime', key: `lark:cli_rules:om_${id}:1`, actor: { kind: 'channel', appId: 'cli_rules', id: senders[id] } } } };
    const authorize = vi.fn(async (_appId: string, _chatId: string, actor: string, action: string) => ({ allowed: actor === 'ou_admin', action }));
    const instance = new TestLarkCoordinator(runtime as any, { getUserEmails: async () => [] } as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any, Math.random, 'ou_bot', undefined,
      { get: async () => ({ sessionId: 'ses_one', extra: JSON.stringify({ app_id: 'cli_rules', chat_id: 'oc_group', runtime_task_id: 'task_one', turn: 1, sender_open_id: 'ou_alice', task_name: 'Bot', prompt: '', state: 'running', started_at: 1 }) }) } as any,
      async () => 'group', undefined, { authorize, approverOpenIds: async () => [], highRiskOpenIds: async () => ['ou_admin'] } as any, { store: repos.config });
    try {
      const card = { ...record, kind: 'permission', nativeId: 'perm' } as LarkInteraction;
      const approve = (actor: string) => instance.parts.core.authorizeInteraction(card, actor, 'high_risk.execute');
      expect(await approve('ou_owner')).toBe(true);
      for (const actor of ['ou_admin', 'ou_alice', 'ou_other']) expect(await approve(actor), actor).toBe(false);
      for (const title of ['mcp__records__delete', 'Run npm publish now']) {
        request = { id: 'perm', title };
        expect(await approve('ou_admin'), title).toBe(false);
        expect(await approve('ou_owner'), title).toBe(true);
      }
      const added = (taskId: string) => steering.push({ steering: { taskId, state: 'delivered', target: { taskId: 'task_one', attemptId: 'attempt' } } });
      // 中途插话的人和发起人一样，不能批准自己提出的操作；有核实不了的插话时谁都不能批准，拒绝不受影响。
      added('task_bob'); expect(await approve('ou_owner')).toBe(false);
      steering.length = 0; added('task_bot'); expect(await approve('ou_owner')).toBe(false);
      request = { id: 'perm', title: 'Bash', operation: { command: 'npm test' } };
      expect(await approve('ou_admin')).toBe(true);
      expect(await approve('ou_owner')).toBe(false);
    } finally { instance.stop(); repos.close(); }
  });
});
