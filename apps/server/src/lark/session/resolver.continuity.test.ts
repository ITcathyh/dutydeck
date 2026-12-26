import { defaultDriverProviders } from '../../driver-providers.js';
import { createTestLarkStorage } from '../coordinator/test-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig, ChannelMapping, Session } from '@dutydeck/shared';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { LarkMessageCoordinator, type LarkGroup, type PersistedLarkCardTask } from '../coordinator/coordinator.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { findLarkThreadContinuation, larkSessionConfigKey, larkSessionHistoryBroken, resolveLarkSession, takeLarkNewSessionNote } from './resolver.js';

const config: StoredLarkConfig = {
  appId: 'cli_test', appSecret: 'secret', workspace: '/workspace', defaultAgentId: 'codex', fullTrustConfirmed: true, listening: true,
  preInjectPrompt: '', groupToolsEnabled: false, groupToolsAllowSend: false,
  pushIntervalMs: 1_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], highRiskAllowedUsers: [], highRiskAllowedEmails: [],
  highRiskPattern: 'rm\\b', riskControlMode: 'off'
};
const userSource = 'cli_test:oc_group:group:user:ou_alice';
const session = (overrides: Partial<Session> = {}): Session => ({
  id: 'ses_old', agentId: 'codex', state: 'idle', cwd: '/workspace', permissionMode: 'full-trust', protocol: 'acp',
  source: 'lark', sourceId: userSource, runId: 'run_old', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides
});
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const runtimeWith = (sessions: Session[]) => {
  const fresh = session({ id: 'ses_new', runId: 'run_new' });
  return {
    fresh,
    runtime: {
      listSessions: vi.fn(async () => sessions),
      getSession: vi.fn(async (id: string) => sessions.find(item => item.id === id)),
      getTasks: vi.fn(async () => []),
      stop: vi.fn(async (id: string) => { const item = sessions.find(entry => entry.id === id); if (item) item.state = 'stopped'; }),
      start: vi.fn(async () => fresh)
    }
  };
};

describe('resolveLarkSession 意外新建会话的首卡注记', () => {
  it.each([
    ['进程内绑定的会话 failed', () => [session({ state: 'failed' })], true, '已开新会话（原会话已异常结束）。'],
    ['重启后最近一条会话 failed', () => [session({ state: 'failed' })], false, '已开新会话（原会话已异常结束）。'],
    ['重启后最近一条会话被部署者停止', () => [session({ state: 'stopped' })], false, '已开新会话（原会话已被停止）。'],
    ['重启后旧会话还活着，但默认 Agent 已换', () => [session({ agentId: 'claude' })], false, '已开新会话（机器人配置已变更）。'],
    ['重启后旧会话的审批模式对不上', () => [session({ permissionMode: 'ask' })], false, '已开新会话（机器人配置已变更）。']
  ] as const)('%s', async (_name, sessions, bound, note) => {
    const { runtime, fresh } = runtimeWith(sessions());
    const group: LarkGroup = { tail: Promise.resolve(), ...(bound ? { sessionId: 'ses_old', sessionConfigKey: larkSessionConfigKey(config) } : {}) };
    await expect(resolveLarkSession(runtime as any, log, group, config, 'oc_group', 'group', 'user:ou_alice', createTestLarkStorage().cardMappings)).resolves.toBe(fresh);
    expect(takeLarkNewSessionNote(fresh)).toBe(note);
    // 取走即清：同一个 Session 对象不会让后续轮次再带一次。
    expect(takeLarkNewSessionNote(fresh)).toBeUndefined();
  });

  it('进程内绑定的会话因配置变更被停掉时写配置原因', async () => {
    const { runtime, fresh } = runtimeWith([session()]);
    const group: LarkGroup = { tail: Promise.resolve(), sessionId: 'ses_old', sessionConfigKey: larkSessionConfigKey({ ...config, defaultModel: 'old-model' }) };
    await expect(resolveLarkSession(runtime as any, log, group, config, 'oc_group', 'group', 'user:ou_alice', createTestLarkStorage().cardMappings)).resolves.toBe(fresh);
    expect(runtime.stop).toHaveBeenCalledWith('ses_old');
    expect(takeLarkNewSessionNote(fresh)).toBe('已开新会话（机器人配置已变更）。');
  });

  describe('上一轮的工具调用记录损坏', () => {
    const broken = 'API Error: 400 The tool call history in this request could not be encoded for this model.';
    it('只读取最近的任务，创建时间相同也按入库顺序识别最后一次失败和后续排队任务', async () => {
      const repos = createRepositories(':memory:');
      const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders() });
      const sessionId = 's', at = '2026-01-01T00:00:00.000Z';
      const save = (id: string, status: 'completed' | 'failed' | 'queued') => repos.tasks.save({
        id, sessionId, prompt: id, status, createdAt: at, updatedAt: at, executionContext: { agentPrompt: 'private' }
      });
      try {
        const full = vi.spyOn(repos.tasks, 'listBySession');
        expect(await larkSessionHistoryBroken(runtime, sessionId)).toBe(false);
        await save('z', 'completed');
        await save('a', 'failed');
        await repos.events.append({ id: 'q', sessionId, sequence: 1, timestamp: at, type: 'text', data: { role: 'user', taskId: 'a' } });
        await repos.events.append({ id: 'err', sessionId, sequence: 2, timestamp: at, type: 'error', data: { message: broken } });
        expect(await larkSessionHistoryBroken(runtime, sessionId)).toBe(true);
        expect(await runtime.getLatestTask(sessionId)).not.toHaveProperty('executionContext');
        await save('b', 'queued');
        expect(await larkSessionHistoryBroken(runtime, sessionId)).toBe(false);
        expect(full).not.toHaveBeenCalled();
        repos.tasks.listRecentBySession = undefined;
        expect(await runtime.getLatestTask(sessionId)).toStrictEqual((await runtime.getTasks(sessionId)).at(-1));
      } finally { repos.close(); }
    });

    const resolveAfter = async (bound: boolean, statuses: string[], message: string) => {
      const { runtime, fresh } = runtimeWith([session()]);
      const last = `task_${statuses.length}`;
      Object.assign(runtime, {
        getTasks: vi.fn(async () => statuses.map((status, index) => ({ id: `task_${index + 1}`, status }))),
        getRecentEvents: vi.fn(async () => [
          { type: 'text', data: { role: 'user', taskId: last } }, { type: 'error', data: { message, code: 'CLI_PROGRAM_STATUS_ERROR' } }
        ])
      });
      const group: LarkGroup = { tail: Promise.resolve(), ...(bound ? { sessionId: 'ses_old', sessionConfigKey: larkSessionConfigKey(config) } : {}) };
      const resolved = await resolveLarkSession(runtime as any, log, group, config, 'oc_group', 'group', 'user:ou_alice', createTestLarkStorage().cardMappings);
      return { runtime, fresh, resolved };
    };

    it.each([['进程内绑定', true], ['重启后', false]] as const)('%s：停掉原会话，换新并写明原因', async (_name, bound) => {
      const { runtime, fresh, resolved } = await resolveAfter(bound, ['completed', 'failed'], broken);
      expect(resolved).toBe(fresh);
      expect(runtime.stop).toHaveBeenCalledWith('ses_old');
      expect(takeLarkNewSessionNote(fresh)).toBe('已开新会话（原对话的工具调用记录损坏，之前聊过的内容没有带过来）。');
    });

    it.each([
      ['别的错误', ['failed'], 'API Error: 503 upstream'],
      ['之后又成功过', ['failed', 'completed'], broken],
      ['后面还有任务在排队', ['failed', 'queued'], broken]
    ] as const)('%s：继续用原会话', async (_name, statuses, message) => {
      for (const bound of [true, false]) {
        const { runtime, resolved } = await resolveAfter(bound, [...statuses], message);
        expect(resolved.id).toBe('ses_old');
        expect(runtime.stop).not.toHaveBeenCalled();
      }
    });
  });

  it.each([
    ['/new 结束的会话', { retiredSessionIds: new Set(['ses_old']) }, undefined],
    ['/new 带首轮参数', {}, { model: 'gpt-5.5' }],
    ['第一次在这个作用域说话', { empty: true }, undefined]
  ] as const)('%s 不写注记', async (_name, patch, launchOptions) => {
    const { runtime, fresh } = runtimeWith('empty' in patch ? [] : [session({ state: 'stopped' })]);
    const group: LarkGroup = { tail: Promise.resolve(), ...('retiredSessionIds' in patch ? { retiredSessionIds: patch.retiredSessionIds } : {}) };
    const mappings = { get: vi.fn(async () => undefined), list: vi.fn(async () => []), save: vi.fn(async () => {}), compareAndSetExtra: vi.fn() };
    await expect(resolveLarkSession(runtime as any, log, group, config, 'oc_group', 'group', 'user:ou_alice', mappings, launchOptions)).resolves.toBe(fresh);
    expect(takeLarkNewSessionNote(fresh)).toBeUndefined();
  });
});

describe('findLarkThreadContinuation', () => {
  const rootTask = (patch: Partial<PersistedLarkCardTask> = {}): PersistedLarkCardTask => ({
    app_id: 'cli_test', chat_id: 'oc_group', chat_type: 'group', sender_open_id: 'ou_alice', scope_id: 'user:ou_alice',
    task_name: '整理方案', prompt: '整理方案', state: 'completed', started_at: 1, ...patch
  });
  const cardRow = (externalId: string, extra: PersistedLarkCardTask, sessionId = 'ses_old'): ChannelMapping => ({
    id: `lark-card:cli_test:${externalId}`, channel: 'lark-card:cli_test', externalId, sessionId, extra: JSON.stringify(extra), createdAt: '2026-01-01T00:00:00.000Z'
  });
  const mappingsWith = (rows: ChannelMapping[]) => ({
    get: vi.fn(async (channel: string, externalId: string) => rows.find(row => row.channel === channel && row.externalId === externalId)),
    list: vi.fn(async (channel: string) => rows.filter(row => row.channel === channel)),
    save: vi.fn(async () => {}), compareAndSetExtra: vi.fn()
  });
  const reply = (patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
    messageId: 'om_reply', chatId: 'oc_group', chatType: 'group', messageType: 'text', content: '{"text":"继续"}',
    senderOpenId: 'ou_alice', mentions: [], rootId: 'om_task', threadId: 'omt_task', ...patch
  });
  const find = (sessions: Session[], rows: ChannelMapping[], event = reply(), patch: Partial<StoredLarkConfig> = {}) =>
    findLarkThreadContinuation(runtimeWith(sessions).runtime as any, { ...config, ...patch }, event, `thread:${event.rootId}`, mappingsWith(rows));

  it('发起人在自己顶层任务的话题里回复时返回那条任务的会话', async () => {
    await expect(find([session()], [cardRow('om_task', rootTask())])).resolves.toMatchObject({ id: 'ses_old' });
  });

  it('uses one session list and reads the mapped session again after looking up the launch binding', async () => {
    const root = session();
    const { runtime } = runtimeWith([root]);
    const mappings = mappingsWith([cardRow('om_task', rootTask())]);
    const continuation = () => findLarkThreadContinuation(runtime, config, reply(), 'thread:om_task', mappings);
    await expect(continuation()).resolves.toBe(root);
    expect(runtime.listSessions).toHaveBeenCalledTimes(1);
    expect(runtime.getSession).toHaveBeenCalledExactlyOnceWith(root.id);

    const getMapping = mappings.get.getMockImplementation()!;
    mappings.get.mockImplementation(async (channel, id) => {
      if (channel === 'lark-launch:cli_test') root.archivedAt = '2026-01-02T00:00:00.000Z';
      return getMapping(channel, id);
    });
    await expect(continuation()).resolves.toBeUndefined();
  });

  it.each([
    ['别人先在话题里说话', [session()], [cardRow('om_task', rootTask())], reply({ senderOpenId: 'ou_bob' }), {}],
    ['根消息没有任务卡', [session()], [], reply(), {}],
    ['根消息的会话映射为空', [session()], [cardRow('om_task', rootTask(), '')], reply(), {}],
    ['根消息本身是话题里的任务', [session()], [cardRow('om_task', rootTask({ thread_id: 'omt_other', scope_id: 'thread:om_other' }))], reply(), {}],
    ['根任务不是按发送人作用域', [session()], [cardRow('om_task', rootTask({ scope_id: 'chat:oc_group' }))], reply(), {}],
    ['话题已有自己的会话', [session(), session({ id: 'ses_thread', sourceId: 'cli_test:oc_group:group:thread:om_task' })], [cardRow('om_task', rootTask())], reply(), {}],
    ['原会话已结束', [session({ state: 'failed' })], [cardRow('om_task', rootTask())], reply(), {}],
    ['机器人换了默认 Agent', [session({ agentId: 'claude' })], [cardRow('om_task', rootTask())], reply(), {}],
    ['审批模式对不上', [session({ permissionMode: 'ask' })], [cardRow('om_task', rootTask())], reply(), {}],
    ['托管群', [session()], [cardRow('om_task', rootTask())], reply(), { managedGroup: true }],
    ['只有 root_id 的引用气泡', [session()], [cardRow('om_task', rootTask())], reply({ threadId: undefined }), {}]
  ] as const)('%s 时不续接', async (_name, sessions, rows, event, patch) => {
    await expect(find([...sessions], [...rows], event, patch)).resolves.toBeUndefined();
  });

  it('发起人续接过的话题里，别人的消息也进这个会话', async () => {
    const rows = [cardRow('om_task', rootTask()), cardRow('om_follow', rootTask({ thread_id: 'omt_task', scope_id: 'thread:om_task' }))];
    await expect(find([session()], rows, reply({ senderOpenId: 'ou_bob' }))).resolves.toMatchObject({ id: 'ses_old' });
  });
});


describe('resolveLarkSession restored launch validation', () => {
  it('starts with the validated options returned by the recovery guard', async () => {
    const { runtime, fresh } = runtimeWith([]);
    const mappings = { get: vi.fn(async () => undefined), list: vi.fn(async () => []), save: vi.fn(async () => {}), compareAndSetExtra: vi.fn() };
    const beforeStart = vi.fn(async () => ({ cwd: '/canonical/workspace', model: 'validated-model' }));
    await expect(resolveLarkSession(runtime as any, log, { tail: Promise.resolve() }, config, 'oc_group', 'group', 'user:ou_alice', mappings,
      { cwd: '/saved/workspace', model: 'saved-model' }, beforeStart)).resolves.toBe(fresh);
    expect(beforeStart).toHaveBeenCalledOnce();
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/canonical/workspace', model: 'validated-model' }));
  });
});

describe('重启后按配置的工作区续接会话', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  const message = (messageId: string): LarkMessageEvent => ({
    messageId, chatId: 'oc_group', chatType: 'group', senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text',
    content: JSON.stringify({ text: '@_user_1 继续' }), mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }]
  });

  it.each([
    ['规范路径', (root: string) => join(root, 'repo')],
    ['符号链接路径', (root: string) => join(root, 'link')],
    ['末尾带 / 的路径', (root: string) => `${join(root, 'repo')}/`],
    ['含 .. 的路径', (root: string) => `${join(root, 'repo')}/sub/..`]
  ] as const)('工作区配成%s时，重建 coordinator 后复用同一个会话', async (_name, workspaceOf) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dutydeck-lark-workspace-')));
    const repo = join(root, 'repo');
    await mkdir(join(repo, 'sub'), { recursive: true });
    await symlink(repo, join(root, 'link'));
    execFileSync('git', ['init', '-q', repo]);
    const repos = createRepositories(join(root, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(),
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_config, _protocol, emit) => ({
        start: async () => {}, resume: async () => {}, stop: async () => {}, isStopped: async () => true, interrupt: async () => {},
        send: async () => { emit({ type: 'text', data: { text: '已完成' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } }); },
        resolvePermission: async () => true
      })
    });
    const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd: repo, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    await runtime.initialize([agent]);
    const config: StoredLarkConfig = { appId: 'cli_workspace', appSecret: 'fake-secret', workspace: workspaceOf(root), defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
      fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1000, hideTraceOnComplete: false,
      allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off' };
    await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    let nextCard = 0;
    const createCard = async (_input: any) => ({ messageId: `om_card_${++nextCard}` });
    const service = {
      send: vi.fn(createCard), reply: vi.fn(createCard), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
      uploadFile: vi.fn(async () => 'file_1'),
      update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
      addReaction: vi.fn(async (messageId: string) => ({ reactionId: `reaction_${messageId}` })),
      deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => []),
      listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false })),
      listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })),
      getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '{"text":""}', sender: { type: 'user' }, mentions: [] })),
      getMessageItems: vi.fn(async () => []),
      downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array(), contentType: 'text/plain' })),
      readDocument: vi.fn(async (url: string) => ({ url, title: '', text: '' }))
    };
    const coordinators: LarkMessageCoordinator[] = [];
    cleanups.push(async () => { for (const item of coordinators) item.stop(); await runtime.shutdown(); repos.close(); await rm(root, { recursive: true, force: true }); });
    /** 新建 coordinator 等于服务重启：内存里的 group 绑定全部丢失，只剩持久化数据。 */
    const restart = async () => {
      const coordinator = new LarkMessageCoordinator(runtime, service as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, undefined, { store: repos.config });
      coordinators.push(coordinator);
      await coordinator.initializeWorkflows(config);
      return coordinator;
    };
    const delivered = (taskId: string) => vi.waitFor(async () => {
      const mapping = (await repos.channelMappings.list(`lark-card:${config.appId}`)).find(item => item.externalId === taskId);
      expect(JSON.parse(mapping?.extra ?? '{}').final_delivery_state).toBe('delivered');
      return mapping!.sessionId;
    }, { timeout: 5_000 });

    await (await restart()).handle(message('om_first'), config);
    const first = await delivered('om_first');
    await (await restart()).handle(message('om_after_restart'), config);
    expect(await delivered('om_after_restart')).toBe(first);
    expect((await runtime.listSessions()).filter(session => session.source === 'lark')).toHaveLength(1);
  });
});
