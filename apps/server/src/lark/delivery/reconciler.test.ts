import { describe, expect, it, vi } from 'vitest';
import { externalResultWithheldReason } from '../../bots/group-facts.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unknownTaskRuntime } from '../../tasks/resolution.test-helpers.js';
import { TestLarkCoordinator } from '../coordinator/test-fixture.js';
import { notifyLarkTaskRecovery } from '../coordinator/task-recovery.js';
import type { ChannelMapping, TaskRecord } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { PersistedLarkCardTask } from '../coordinator/coordinator.js';
import { larkResultDeliveryIssues, performLarkCardReconcile } from './reconciler.js';
import { createLarkCardService, LarkServiceError } from '../api/client.js';
import type { LarkCardInput } from '../api/client.js';
import { buildLarkCard } from '../cards/layout.js';
import { COMPLETION_REACTION_EMOJI, FAILURE_REACTION_EMOJI } from '../../bots/reaction-records.js';

const config: StoredLarkConfig = {
  appId: 'cli_test', appSecret: 'secret', workspace: '/workspace', defaultAgentId: 'codex',
  fullTrustConfirmed: true, listening: true, preInjectPrompt: '',
  groupToolsEnabled: false, groupToolsAllowSend: false,
  pushIntervalMs: 1_000, hideTraceOnComplete: false,
  allowedUsers: [], allowedEmails: [], highRiskAllowedUsers: [], highRiskAllowedEmails: [],
  highRiskPattern: 'rm\\b', riskControlMode: 'off'
};

const createMapping = (id: string, externalId: string, sessionId: string, task: Partial<PersistedLarkCardTask>): ChannelMapping => {
  const startedAt = Date.now() - 5_000;
  const persisted: PersistedLarkCardTask = {
    app_id: 'cli_test',
    chat_id: 'oc_test_chat',
    card_message_id: `om_card_${externalId}`,
    task_name: `Task ${externalId}`,
    prompt: `Prompt ${externalId}`,
    state: 'running',
    started_at: startedAt,
    ...task
  };
  return {
    id,
    channel: 'lark-card:cli_test',
    externalId,
    sessionId,
    createdAt: new Date(startedAt).toISOString(),
    extra: JSON.stringify(persisted)
  };
};

const createMemoryChannelMappingRepo = (initialMappings: ChannelMapping[] = []) => {
  const mappings = initialMappings.map(m => ({ ...m }));
  return {
    mappings,
    list: vi.fn(async () => mappings.map(m => ({ ...m }))),
    get: vi.fn(async (channel: string, externalId: string) => mappings.find(m => m.channel === channel && m.externalId === externalId)),
    save: vi.fn(async (saved: ChannelMapping) => {
      const idx = mappings.findIndex(m => m.id === saved.id);
      if (idx >= 0) mappings[idx] = { ...saved };
      else mappings.push({ ...saved });
    }),
    compareAndSetExtra: vi.fn(async (id: string, expectedExtra: string | null | undefined, extra: string) => {
      const row = mappings.find(m => m.id === id);
      if (!row) return false;
      const current = row.extra ?? null;
      const expected = expectedExtra ?? null;
      if (current === expected) {
        row.extra = extra;
        return true;
      }
      return false;
    })
  };
};

describe('performLarkCardReconcile 异常边界与可靠性', () => {
  it.each([false, true])('已送达中断卡后从后台重跑，只向原话题交付新执行的答案一次（重启 %s）', async restart => {
    const h = await unknownTaskRuntime({ source: 'lark', sourceId: 'cli_test:oc_test_chat:group' });
    const owner = { kind: 'installation_owner', id: 'installation_owner' } as const;
    const bot = { ...config, silentProgress: true };
    const service = { update: vi.fn(), send: vi.fn(), reply: vi.fn(async (card: any) => ({ messageId: 'om_' + card.state })),
      addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: 'reaction' })), deleteReaction: vi.fn() };
    const create = () => new TestLarkCoordinator(h.runtime, service as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      undefined, undefined, undefined, h.repos.channelMappings, undefined, undefined, undefined, { store: h.repos.config });
    let coordinator = create();
    try {
      const decision = async () => {
        const { runId, tasks, resourceChecks } = await h.runtime.inspectExecutionRecovery(h.session.id, owner);
        const { attemptId, revision } = tasks[0]!.attempt!;
        return { runId, taskId: h.task.id, attemptId, expectedRevision: revision, resourceChecks, evidenceRefs: ['operator:reviewed'] };
      };
      await h.runtime.confirmExecutionRecovery(h.session.id, { ...await decision(), decisionId: 'stop', action: 'confirm_result', outcome: 'interrupted' }, owner);
      const mapping = createMapping('mapping', 'om_request', h.session.id, { runtime_task_id: h.task.id, state: 'reconcile_required',
        turn: 1, chat_type: 'group', reply_message_id: 'om_request', reply_in_thread: true, card_message_id: undefined });
      await h.repos.channelMappings.save(mapping);
      await coordinator.initializeWorkflows(bot);
      await coordinator.startReconciliation(bot, 50);
      expect(service.reply).toHaveBeenCalledTimes(1);
      expect(service.reply.mock.calls[0]![0]).toMatchObject({ state: 'interrupted', messageId: 'om_request' });
      if (restart) coordinator.stop();
      await h.runtime.confirmExecutionRecovery(h.session.id, { ...await decision(), decisionId: 'retry', action: 'retry', allowDuplicateEffects: true }, owner);
      await vi.waitFor(async () => expect(await h.status()).toBe('completed'));
      if (restart) {
        coordinator = create();
        await coordinator.initializeWorkflows(bot);
        await coordinator.startReconciliation(bot, 50);
      }
      await vi.waitFor(() => expect(service.reply).toHaveBeenCalledTimes(2));
      await coordinator.startReconciliation(bot, 50);
      expect(service.reply).toHaveBeenCalledTimes(2);
      const result = service.reply.mock.calls[1]![0];
      expect(result).toMatchObject({ state: 'completed', messageId: 'om_request', replyInThread: true });
      expect(result.idempotencyKey).not.toBe(service.reply.mock.calls[0]![0].idempotencyKey);
      expect(JSON.stringify(result.elements)).toContain('done original');
      expect(JSON.stringify(result.elements)).not.toContain('original result unavailable');
      const saved = await h.repos.channelMappings.get(mapping.channel, mapping.externalId);
      expect(JSON.parse(saved!.extra!)).toMatchObject({ state: 'completed', final_delivery_state: 'delivered', final_message_id: 'om_completed' });
      expect(service.deleteReaction).toHaveBeenCalledWith('om_request', 'reaction');
      expect(service.addReaction).toHaveBeenLastCalledWith('om_request', COMPLETION_REACTION_EMOJI);
      expect(h.prompts).toEqual(['original', 'original']);
      expect(service.send).not.toHaveBeenCalled();
    } finally { coordinator.stop(); await h.close(); }
  });

  it.each(['current', 'replaced', 'empty', 'expired'])('已送达的重跑空卡只补同一次执行的真实答复，原地更新且不重发（%s）', async mode => {
    const cardMappings = createMemoryChannelMappingRepo([createMapping('map', 'om_request', 'session', {
      runtime_task_id: 'task', state: 'completed', retry_attempt_id: 'second', progress_frozen: true,
      final_message_id: 'om_result', final_delivery_state: 'delivered', final_card_input: { cardKind: 'result', taskId: 'om_request', sessionId: 'session' },
      final_elements: [{ element_id: 'result_missing' }, { element_id: 'group_mention' }]
    })]);
    const now = new Date(mode === 'expired' ? 0 : Date.now()).toISOString();
    let attemptId = 'second';
    const runtime = {
      getTaskManualRetry: () => ({ attemptId, createdAt: now, status: 'completed', updatedAt: now }),
      getTask: async () => ({ id: 'task', currentAttemptId: attemptId, status: 'completed', updatedAt: now }),
      getEvents: async () => {
        if (mode === 'replaced') attemptId = 'third';
        return ['first', 'second'].flatMap(id => [
          { attemptId: id, type: 'text', data: { role: 'user', taskId: 'task', text: '原请求' } },
          ...mode === 'empty' && id === 'second' ? [] : [{ attemptId: id, type: 'text', data: { text: id + ' answer' } }],
          { attemptId: id, type: 'task', data: { task: { id: 'task', status: 'completed' } } }
        ]);
      }
    };
    const service = { send: vi.fn(), reply: vi.fn(), update: vi.fn() };
    const reconcile = () => performLarkCardReconcile({ runtime: runtime as any, service: service as any, cardMappings,
      config, channel: 'lark-card:cli_test', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    await reconcile();
    await reconcile();
    expect(service.send).not.toHaveBeenCalled();
    expect(service.reply).not.toHaveBeenCalled();
    expect(service.update).toHaveBeenCalledTimes(mode === 'current' ? 1 : 0);
    if (mode === 'current') {
      const elements = [{ element_id: 'final_output', content: 'second answer' }, { element_id: 'group_mention' }];
      expect(service.update.mock.calls[0]![0]).toMatchObject({ messageId: 'om_result', elements });
      expect(JSON.parse(cardMappings.mappings[0]!.extra!)).toMatchObject({ final_message_id: 'om_result', final_elements: elements });
    }
  });

  describe('旧重跑空卡补正文前核对外部群', () => {
    const blankRetry = (externalDenied: () => Promise<boolean>) => {
      const cardMappings = createMemoryChannelMappingRepo([createMapping('map', 'om_request', 'session', {
        runtime_task_id: 'task', state: 'completed', retry_attempt_id: 'second', progress_frozen: true, chat_type: 'group',
        final_message_id: 'om_result', final_delivery_state: 'delivered', final_card_input: { cardKind: 'result', taskId: 'om_request', sessionId: 'session' },
        final_elements: [{ element_id: 'result_missing' }]
      })]);
      const now = new Date().toISOString();
      const getEvents = vi.fn(async () => [{ attemptId: 'second', type: 'text', data: { role: 'user', taskId: 'task', text: '原请求' } },
        { attemptId: 'second', type: 'text', data: { text: '机密正文' } }, { attemptId: 'second', type: 'task', data: { task: { id: 'task', status: 'completed' } } }]);
      const runtime = { getTaskManualRetry: () => ({ attemptId: 'second', createdAt: now, status: 'completed', updatedAt: now }),
        getTask: async () => ({ id: 'task', currentAttemptId: 'second', status: 'completed', updatedAt: now }), getEvents };
      // 与真实客户端一样，写平台前先过 beforeSend。
      const written: any[] = [];
      const service = { send: vi.fn(), reply: vi.fn(), update: vi.fn(async (input: any) => { await input.beforeSend?.(); written.push(input); return { messageId: input.messageId }; }) };
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      return { service, written, getEvents, log, saved: () => JSON.parse(cardMappings.mappings[0]!.extra!), reconcile: () => performLarkCardReconcile({ runtime: runtime as any, service: service as any, cardMappings,
        config, channel: 'lark-card:cli_test', log, externalDenied }) };
    };

    it.each([['补之前就不许响应', [true]], ['准备好、写平台前一刻才不许响应', [false, true]]])('%s：正文不进群，记为已处理；再对账和重新放行都不补', async (_name, answers) => {
      let denied = true;
      const queue = [...answers];
      const h = blankRetry(async () => queue.shift() ?? denied);
      expect(await h.reconcile()).toBe(0);
      expect(h.written).toEqual([]);
      expect(h.saved()).toMatchObject({ retry_output_withheld: 'second', final_delivery_state: 'delivered', final_elements: [{ element_id: 'result_missing' }] });
      const reads = h.getEvents.mock.calls.length;
      expect(await h.reconcile()).toBe(0);
      denied = false;
      expect(await h.reconcile()).toBe(0);
      expect(h.getEvents).toHaveBeenCalledTimes(reads);
      expect(h.written).toEqual([]);
      expect(h.service.send).not.toHaveBeenCalled(); expect(h.service.reply).not.toHaveBeenCalled();
    });

    it('内部群、身份未知或查询失败（都返回不拦）：照常补一次正文', async () => {
      const h = blankRetry(async () => false);
      for (let round = 0; round < 2; round++) expect(await h.reconcile()).toBe(0);
      expect(h.written).toHaveLength(1);
      expect(h.written[0]).toMatchObject({ messageId: 'om_result', elements: [{ element_id: 'final_output', content: '机密正文' }] });
      expect(h.saved()).not.toHaveProperty('retry_output_withheld');
    });
  });

  it.each(['missing', 'stale', 'replaced'])('重跑记录缺失、过期或已被更新的重跑取代时不补发（%s）', async reason => {
    const cardMappings = createMemoryChannelMappingRepo([createMapping('map', 'om_request', 'session', {
      runtime_task_id: 'task', state: 'interrupted', progress_frozen: true, final_message_id: 'om_old', final_delivery_state: 'delivered'
    })]);
    const now = new Date().toISOString();
    let attemptId = 'second';
    const runtime = {
      getTaskManualRetry: () => reason === 'missing' ? undefined : { attemptId, createdAt: now, status: 'completed',
        updatedAt: reason === 'stale' ? new Date(0).toISOString() : now },
      getTask: async () => ({ id: 'task', currentAttemptId: attemptId, status: 'completed', updatedAt: now }),
      getEvents: async () => { attemptId = 'third'; return []; }
    };
    const service = { send: vi.fn(), reply: vi.fn(), update: vi.fn() };
    const pending = await performLarkCardReconcile({ runtime: runtime as any, service: service as any, cardMappings,
      config, channel: 'lark-card:cli_test', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    expect(pending).toBe(reason === 'replaced' ? 1 : 0);
    expect(service.send).not.toHaveBeenCalled();
    expect(service.reply).not.toHaveBeenCalled();
    expect(service.update).not.toHaveBeenCalled();
  });

  it('第一条已交付结果回调抛错，后续需要补偿的健康条目仍被处理', async () => {
    const startedAt = Date.now() - 5_000;
    const mapping1 = createMapping('map-1', 'msg-1', 'ses-1', {
      state: 'completed',
      final_delivery_state: 'delivered',
      final_message_id: 'om_final_1',
      progress_frozen: false
    });

    const runtimeTask2: TaskRecord = {
      id: 'task-2',
      sessionId: 'ses-2',
      prompt: 'Prompt msg-2',
      status: 'completed',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };
    const mapping2 = createMapping('map-2', 'msg-2', 'ses-2', {
      runtime_task_id: runtimeTask2.id,
      state: 'running',
      progress_frozen: false
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping1, mapping2]);

    const runtime = {
      getTasks: vi.fn(async (sessionId: string) => sessionId === 'ses-2' ? [runtimeTask2] : []),
      getEvents: vi.fn(async () => [{ id: 1, type: 'text', data: { text: '结果内容 2' } }])
    };

    const service = {
      update: vi.fn(async () => ({ messageId: 'om_card_msg-2' })),
      send: vi.fn(async () => ({ messageId: 'om_final_2', elements: [] }))
    };

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    };

    const resultElements = vi.fn(async (mapping: ChannelMapping, _saved: PersistedLarkCardTask, cardId: string) => {
      if (mapping.id === 'map-1') {
        throw new Error('workflow store CAS conflict on mapping 1');
      }
      return [];
    });

    const unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test',
      resultElements
    });

    // 第一条失败计入 unresolved，且记录了 session 与 mapping 标识
    expect(unresolved).toBeGreaterThanOrEqual(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'ses-1',
        externalId: 'msg-1',
        error: expect.any(Error)
      }),
      expect.stringMatching(/对账单条卡片映射处理异常|已交付卡片结果回调处理失败/)
    );

    // 第二条健康条目正常完成补偿，过程卡被更新，独立结果消息被发送
    expect(service.update).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'om_card_msg-2',
        state: 'completed',
        readOnly: true,
        cardKind: 'process'
      })
    );
    expect(service.send).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'completed',
        readOnly: true,
        cardKind: 'result'
      })
    );

    // 第二条 mapping 的持久化状态已更新为 delivered
    const savedMapping2 = JSON.parse(cardMappings.mappings[1]!.extra);
    expect(savedMapping2).toMatchObject({
      final_delivery_state: 'delivered',
      final_message_id: 'om_final_2',
      state: 'completed',
      progress_frozen: true
    });
  });

  it.each(['list', 'single'] as const)('单条 mapping 查询异常不饿死后续健康条目 (%s)', async lookup => {
    const startedAt = Date.now() - 5_000;
    const runtimeTask1: TaskRecord = {
      id: 'task-1',
      sessionId: 'ses-1',
      prompt: 'Prompt msg-1',
      status: 'completed',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };
    const mapping1 = createMapping('map-1', 'msg-1', 'ses-1', {
      runtime_task_id: runtimeTask1.id,
      state: 'running'
    });

    const runtimeTask2: TaskRecord = {
      id: 'task-2',
      sessionId: 'ses-2',
      prompt: 'Prompt msg-2',
      status: 'completed',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };
    const mapping2 = createMapping('map-2', 'msg-2', 'ses-2', {
      runtime_task_id: runtimeTask2.id,
      state: 'running'
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping1, mapping2]);

    const lookupTask = (sessionId: string) => {
      if (sessionId === 'ses-1') throw new Error('runtime task database locked');
      return runtimeTask2;
    };
    const getTask = vi.fn(async (sessionId: string, taskId: string) => {
      const task = lookupTask(sessionId);
      return task.id === taskId ? task : undefined;
    });
    const runtime = {
      ...(lookup === 'single' ? { getTask } : {}),
      getTasks: vi.fn(async (sessionId: string) => [lookupTask(sessionId)]),
      getEvents: vi.fn(async () => [{ id: 1, type: 'text', data: { text: '结果内容 2' } }])
    };

    const service = {
      update: vi.fn(async () => ({ messageId: 'om_card_msg-2' })),
      send: vi.fn(async () => ({ messageId: 'om_final_2', elements: [] }))
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(unresolved).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'ses-1',
        externalId: 'msg-1'
      }),
      expect.stringContaining('读取待补偿飞书任务失败')
    );

    if (lookup === 'single') {
      expect(getTask.mock.calls).toEqual([['ses-1', 'task-1'], ['ses-2', 'task-2']]);
      expect(runtime.getTasks).not.toHaveBeenCalled();
    } else {
      expect(runtime.getTasks.mock.calls).toEqual([['ses-1'], ['ses-2']]);
    }
    // 第二条正常补偿
    expect(service.send).toHaveBeenCalledTimes(1);
    const savedMapping2 = JSON.parse(cardMappings.mappings[1]!.extra);
    expect(savedMapping2.final_delivery_state).toBe('delivered');
  });

  it('单条 mapping save 异常不饿死后续健康条目', async () => {
    const startedAt = Date.now() - 5_000;
    const runtimeTask1: TaskRecord = {
      id: 'task-1', sessionId: 'ses-1', prompt: 'Prompt msg-1', status: 'completed',
      createdAt: new Date(startedAt).toISOString(), updatedAt: new Date().toISOString()
    };
    const mapping1 = createMapping('map-1', 'msg-1', 'ses-1', {
      runtime_task_id: runtimeTask1.id, state: 'running'
    });

    const runtimeTask2: TaskRecord = {
      id: 'task-2', sessionId: 'ses-2', prompt: 'Prompt msg-2', status: 'completed',
      createdAt: new Date(startedAt).toISOString(), updatedAt: new Date().toISOString()
    };
    const mapping2 = createMapping('map-2', 'msg-2', 'ses-2', {
      runtime_task_id: runtimeTask2.id, state: 'running'
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping1, mapping2]);
    const origCas = cardMappings.compareAndSetExtra;
    cardMappings.compareAndSetExtra = vi.fn(async (id: string, expectedExtra: string | null | undefined, extra: string) => {
      if (id === 'map-1') {
        throw new Error('SQLite disk I/O error on map-1');
      }
      return origCas(id, expectedExtra, extra);
    });

    const runtime = {
      getTasks: vi.fn(async (sessionId: string) => sessionId === 'ses-1' ? [runtimeTask1] : [runtimeTask2]),
      getEvents: vi.fn(async () => [{ id: 1, type: 'text', data: { text: '结果内容' } }])
    };

    const service = {
      update: vi.fn(async () => ({ messageId: 'om_card' })),
      send: vi.fn(async () => ({ messageId: 'om_final', elements: [] }))
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(unresolved).toBeGreaterThanOrEqual(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'ses-1',
        externalId: 'msg-1'
      }),
      expect.stringMatching(/保存卡片映射对账状态失败|对账单条卡片映射处理/)
    );

    // 第二条成功保存
    const savedMapping2 = JSON.parse(cardMappings.mappings[1]!.extra);
    expect(savedMapping2.final_delivery_state).toBe('delivered');
    expect(savedMapping2.final_message_id).toBe('om_final');
  });

  it('顶层 list 整体不可用仍应抛出错误', async () => {
    const cardMappings = {
      list: vi.fn(async () => {
        throw new Error('Database connection lost');
      }),
      get: vi.fn(),
      save: vi.fn(),
      compareAndSetExtra: vi.fn()
    };

    const runtime = {
      getTasks: vi.fn(async () => []),
      getEvents: vi.fn(async () => [])
    };

    const service = { update: vi.fn(), send: vi.fn() };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    })).rejects.toThrow('Database connection lost');
  });

  it('成功路径不会重复交付（已冻结且已送达的条目无额外 API 调用）', async () => {
    const mapping = createMapping('map-done', 'msg-done', 'ses-done', {
      state: 'completed',
      final_delivery_state: 'delivered',
      final_message_id: 'om_already_delivered',
      progress_frozen: true
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping]);

    const runtime = {
      getTasks: vi.fn(async () => []),
      getEvents: vi.fn(async () => [])
    };

    const service = { update: vi.fn(), send: vi.fn() };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(unresolved).toBe(0);
    expect(service.update).not.toHaveBeenCalled();
    expect(service.send).not.toHaveBeenCalled();
    expect(cardMappings.save).not.toHaveBeenCalled();
    expect(cardMappings.compareAndSetExtra).not.toHaveBeenCalled();
  });

  it('结果发送成功但 resultElements 失败时持久化 final_message_id，下一轮对账重试回调且不重复发送结果消息', async () => {
    const startedAt = Date.now() - 5_000;
    const runtimeTask: TaskRecord = {
      id: 'task-retry',
      sessionId: 'ses-retry',
      prompt: 'Prompt retry',
      status: 'completed',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };
    const mapping = createMapping('map-retry', 'msg-retry', 'ses-retry', {
      runtime_task_id: runtimeTask.id,
      state: 'running',
      progress_frozen: false
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping]);

    const runtime = {
      getTasks: vi.fn(async () => [runtimeTask]),
      getEvents: vi.fn(async () => [{ id: 1, type: 'text', data: { text: '完成内容' } }])
    };

    const service = {
      update: vi.fn(async () => ({ messageId: 'om_card_msg-retry' })),
      send: vi.fn(async () => ({ messageId: 'om_final_retry', elements: [] }))
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    let firstFinalMessageAttempt = true;
    let callbackAttempts = 0;
    const resultElements = vi.fn(async (_m: ChannelMapping, _saved: PersistedLarkCardTask, cardId: string) => {
      callbackAttempts++;
      // 首次对账阶段，当给 finalMessageId 调用时抛出异常
      if (cardId === 'om_final_retry' && firstFinalMessageAttempt) {
        firstFinalMessageAttempt = false;
        throw new Error('database lock during workflow result callback');
      }
      return [];
    });

    // 第一轮对账：结果消息发送成功，但结果回调失败
    const round1Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test',
      resultElements
    });

    // 回调失败应计入 unresolved
    expect(round1Unresolved).toBe(1);
    expect(service.send).toHaveBeenCalledTimes(1);

    // 但 mapping 中已持久化 final_message_id 与 delivered 状态，保障不重复发送
    const persistedAfterRound1 = JSON.parse(cardMappings.mappings[0]!.extra);
    expect(persistedAfterRound1.final_delivery_state).toBe('delivered');
    expect(persistedAfterRound1.final_message_id).toBe('om_final_retry');

    // 第二轮对账（补偿重试）：进入 alreadyDelivered 分支，重试回调
    const round2Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test',
      resultElements
    });

    // 结果消息没有重复发送（仍为 1 次）
    expect(service.send).toHaveBeenCalledTimes(1);

    // 第二轮对账完全收敛
    expect(round2Unresolved).toBe(0);
    expect(callbackAttempts).toBeGreaterThanOrEqual(2);
  });

  it('连续两轮对账遇到 230031 错误只 PATCH 一次并持久冻结，不再重复重试', async () => {
    let patchCalls = 0;
    const mapping = createMapping('map-expired', 'msg-expired', 'ses-expired', {
      state: 'completed',
      final_delivery_state: 'delivered',
      final_message_id: 'om_result_delivered',
      progress_frozen: false
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping]);

    const runtime = {
      getTasks: vi.fn(async () => []),
      getEvents: vi.fn(async () => [])
    };

    const { LarkServiceError } = await import('../api/client.js');
    const service = {
      update: vi.fn(async () => {
        patchCalls++;
        throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message update expired', 502, { upstreamCode: 230031 });
      }),
      send: vi.fn()
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    // 第一轮对账：PATCH 返回 230031，应识别为 permanent 不可更新，就地持久冻结
    const round1Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(round1Unresolved).toBe(0);
    expect(patchCalls).toBe(1);
    expect(cardMappings.compareAndSetExtra).toHaveBeenCalledTimes(1);
    const persistedAfterRound1 = JSON.parse(cardMappings.mappings[0]!.extra);
    expect(persistedAfterRound1.progress_frozen).toBe(true);

    // 第二轮对账：已持久冻结，不得再次 PATCH
    const round2Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(round2Unresolved).toBe(0);
    expect(patchCalls).toBe(1); // 断言只 PATCH 一次
  });

  it('OpenAPI 230011 冻结过程卡，100 轮与重开 SQLite 均不更新，原请求仍收到独立结果', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-withdrawn-card-'));
    const path = join(cwd, 'state.db');
    let repos = createRepositories(path);
    try {
      const mapping = createMapping('map-withdrawn', 'om_request', 'session', { runtime_task_id: 'task', state: 'running', turn: 1,
        chat_type: 'group', reply_message_id: 'om_request', last_successful_elements: [{ tag: 'markdown', element_id: 'agent_handoffs', content: '旧交接' }] });
      await repos.channelMappings.save(mapping);
      await repos.config.set('lark.delivery.handoff.cli_test.task.operation', JSON.stringify({ operation: 'operation', targetApp: 'peer', targetName: 'Helper', messageId: 'om_handoff',
        scope: { app_id: config.appId, session_id: mapping.sessionId, runtime_task_id: 'task', chat_id: 'oc_test_chat', turn: 1, origin_message_id: mapping.externalId, attempt_id: 'attempt' } }));
      const task: TaskRecord = { id: 'task', sessionId: mapping.sessionId, prompt: '请求', status: 'running', currentAttemptId: 'attempt', createdAt: mapping.createdAt, updatedAt: mapping.createdAt };
      const runtime = { getTask: async () => task, getEvents: async () => [
        { type: 'text', data: { role: 'user', taskId: 'task', text: '请求' } },
        { id: 'answer', type: 'text', data: { text: '独立结果' } }
      ] };
      const patches: number[] = [];
      const results: Array<string | undefined> = [];
      const service = () => createLarkCardService({ LARK_APP_ID: config.appId, LARK_APP_SECRET: 'fake', LARK_API_RETRY_MAX_ATTEMPTS: '0' }, async (url, init) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 'fake', expire: 7200 });
        if (pathname.endsWith('/images')) return Response.json({ code: 0, data: { image_key: 'img_fake' } });
        if (pathname === '/open-apis/im/v1/messages/om_card_om_request' && init?.method === 'PATCH') {
          const code = patches.length === 0 ? 230020 : 230011;
          patches.push(code);
          return Response.json({ code }, { status: 400 });
        }
        if (pathname === '/open-apis/im/v1/messages/om_request/reply') {
          results.push(JSON.parse(String(init?.body)).content);
          return Response.json({ code: 0, data: { message_id: 'om_result' } });
        }
        if (pathname.endsWith('/reactions')) return Response.json({ code: 0, data: { reaction_id: 'reaction' } });
        throw new Error(`Unexpected OpenAPI request ${init?.method} ${pathname}`);
      });
      let client = service();
      const reconcile = () => performLarkCardReconcile({ runtime: runtime as any, service: client,
        cardMappings: repos.channelMappings, deliveryStore: repos.config, config, channel: mapping.channel,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
      const saved = async () => JSON.parse((await repos.channelMappings.get(mapping.channel, mapping.externalId))!.extra!);
      expect(await reconcile()).toBe(1);
      expect(patches).toEqual([230020]);
      expect(await saved()).not.toHaveProperty('progress_unupdatable');
      expect(await reconcile()).toBe(1);
      expect(await saved()).toMatchObject({ state: 'running', progress_frozen: true, progress_unupdatable: true });
      expect(task.status).toBe('running');
      for (let i = 0; i < 100; i++) expect(await reconcile()).toBe(1);

      repos.close();
      repos = createRepositories(path);
      client = service();
      expect(await reconcile()).toBe(1);
      expect(results).toHaveLength(0);
      task.status = 'completed';
      expect(await reconcile()).toBe(0);
      expect(await reconcile()).toBe(0);
      expect(await saved()).toMatchObject({ state: 'completed', final_message_id: 'om_result', final_delivery_state: 'delivered', progress_unupdatable: true });
      expect(task.status).toBe('completed');
      expect(results).toEqual([expect.stringContaining('独立结果')]);
      expect(patches).toEqual([230020, 230011]);
    } finally { repos.close(); await rm(cwd, { recursive: true, force: true }); }
  });

  it('运行态连续多轮：running 首次 230031 -> 落库 freeze -> 下轮 running 不 PATCH -> runtime completed 只交付一次独立 result、随后不重发', async () => {
    let patchCalls = 0;
    let sendCalls = 0;
    const startedAt = Date.now() - 5_000;
    let runtimeTask: TaskRecord = {
      id: 'task-run-multi',
      sessionId: 'ses-run-multi',
      prompt: 'Prompt run-multi',
      status: 'running',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };

    const mapping = createMapping('map-run-multi', 'msg-run-multi', 'ses-run-multi', {
      runtime_task_id: runtimeTask.id,
      state: 'running',
      progress_frozen: false
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping]);

    const runtime = {
      getTasks: vi.fn(async () => [runtimeTask]),
      getEvents: vi.fn(async () => [{ id: 1, type: 'text', data: { text: '完成结果' } }])
    };

    const { LarkServiceError } = await import('../api/client.js');
    const service = {
      update: vi.fn(async () => {
        patchCalls++;
        throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message update expired', 502, { upstreamCode: 230031 });
      }),
      send: vi.fn(async () => {
        sendCalls++;
        return { messageId: 'om_final_result' };
      })
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    // 轮次 1：runtimeTask 为 running，PATCH 过程卡返回 230031 -> 应当落库 freeze，且 unresolved=1 保持继续轮询
    const round1 = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });
    expect(round1).toBe(1);
    expect(patchCalls).toBe(1);
    expect(sendCalls).toBe(0);
    expect(JSON.parse(cardMappings.mappings[0]!.extra).progress_frozen).toBe(true);

    // 轮次 2：runtimeTask 仍为 running -> 不再 PATCH 过程卡，保持 unresolved=1 轮询
    const round2 = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });
    expect(round2).toBe(1);
    expect(patchCalls).toBe(1); // 未再发起 PATCH！
    expect(sendCalls).toBe(0);

    // 轮次 3：runtimeTask 变为 completed -> 终态对账：过程卡因为 progress_frozen 不再 PATCH，直接交付独立结果
    runtimeTask = { ...runtimeTask, status: 'completed', updatedAt: new Date().toISOString() };
    const round3 = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });
    expect(round3).toBe(0);
    expect(patchCalls).toBe(1); // 过程卡仍未被 PATCH
    expect(sendCalls).toBe(1); // 独立结果卡发送 1 次
    const extraAfterComplete = JSON.parse(cardMappings.mappings[0]!.extra);
    expect(extraAfterComplete.final_delivery_state).toBe('delivered');
    expect(extraAfterComplete.final_message_id).toBe('om_final_result');
    expect(extraAfterComplete.progress_frozen).toBe(true);

    // 轮次 4：后续例行对账 -> 过程卡不 PATCH，结果卡不重发，彻底收敛
    const round4 = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });
    expect(round4).toBe(0);
    expect(patchCalls).toBe(1);
    expect(sendCalls).toBe(1);
  });

  it('初始 mapping 已有 progress_frozen 但 runtime 仍 running 的重启入口：跳过过程卡 PATCH 但保持 unresolved 轮询', async () => {
    let patchCalls = 0;
    const startedAt = Date.now() - 5_000;
    const runtimeTask: TaskRecord = {
      id: 'task-frozen-running',
      sessionId: 'ses-frozen-running',
      prompt: 'Prompt frozen-running',
      status: 'running',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };

    const mapping = createMapping('map-frozen-running', 'msg-frozen-running', 'ses-frozen-running', {
      runtime_task_id: runtimeTask.id,
      state: 'running',
      progress_frozen: true // 初始已冻结
    });

    const cardMappings = createMemoryChannelMappingRepo([mapping]);

    const runtime = {
      getTasks: vi.fn(async () => [runtimeTask]),
      getEvents: vi.fn(async () => [])
    };

    const service = {
      update: vi.fn(async () => {
        patchCalls++;
        return { messageId: 'om_card' };
      }),
      send: vi.fn()
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(unresolved).toBe(1); // 保持轮询状态，不全局跳过任务
    expect(patchCalls).toBe(0); // 过程卡绝不被 PATCH！
    expect(service.send).not.toHaveBeenCalled();
  });

  it('非终态对账写回冻结前做 CAS 与轮次检查：外部并发已修改时放弃写入旧 mapping', async () => {
    const startedAt = Date.now() - 5_000;
    let runtimeTask: TaskRecord = {
      id: 'task-cas',
      sessionId: 'ses-cas',
      prompt: 'Prompt cas',
      status: 'running',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };

    const mapping = createMapping('map-cas', 'msg-cas', 'ses-cas', {
      runtime_task_id: runtimeTask.id,
      state: 'running',
      turn: 1,
      card_message_id: 'om_card_turn1',
      progress_frozen: false
    });

    // 模拟在 I/O 执行期间，新一轮 turn 已将 mapping 覆盖为 turn 2
    const currentNewTurnMapping: ChannelMapping = {
      ...mapping,
      extra: JSON.stringify({
        ...JSON.parse(mapping.extra),
        turn: 2,
        card_message_id: 'om_card_turn2',
        progress_frozen: false
      })
    };

    const cardMappings = createMemoryChannelMappingRepo([mapping]);

    const runtime = {
      getTasks: vi.fn(async () => [runtimeTask]),
      getEvents: vi.fn(async () => [])
    };

    const { LarkServiceError } = await import('../api/client.js');
    const service = {
      update: vi.fn(async () => {
        // 模拟在 PATCH 执行期间，外部并发将存储中的 mapping 更新为 turn 2
        cardMappings.mappings[0] = { ...currentNewTurnMapping };
        throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message update expired', 502, { upstreamCode: 230031 });
      }),
      send: vi.fn(async () => ({ messageId: 'om_final_cas' }))
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    // 第一轮对账：PATCH 返回 230031，但写回前 CAS 发现已被修改为 turn 2
    const round1Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    // 关键校验：因为存储中 extra 已经变更为 turn 2 / 新卡，旧的 230031 绝不能覆盖保存 mapping
    expect(cardMappings.mappings[0]!.extra).toBe(currentNewTurnMapping.extra);
    // 关键校验：即使 CAS 冲突放弃写回，仍保留 unresolved=1 保持对账轮询，绝不能提前停掉
    expect(round1Unresolved).toBe(1);

    // 完整生命周期闭环：下一轮 runtimeTask 变为 completed，基于当前最新 mapping 能够正常交付独立结果并收敛
    runtimeTask = { ...runtimeTask, status: 'completed', updatedAt: new Date().toISOString() };
    runtime.getTasks = vi.fn(async () => [runtimeTask]);
    runtime.getEvents = vi.fn(async () => [{ id: 1, type: 'text', data: { text: 'CAS 任务完成输出' } }]);
    service.update = vi.fn(async () => ({ messageId: 'om_card_turn2' }));

    const round2Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(round2Unresolved).toBe(0);
    expect(service.send).toHaveBeenCalledTimes(1);
    const finalExtra = JSON.parse(cardMappings.mappings[0]!.extra);
    expect(finalExtra).toMatchObject({
      turn: 2,
      final_delivery_state: 'delivered',
      final_message_id: 'om_final_cas',
      state: 'completed'
    });
  });

  it('非终态对账 PATCH 成功但写回时发现 CAS 变化：放弃写入但不漏掉 unresolved=1，后续终态正常交付', async () => {
    const startedAt = Date.now() - 5_000;
    let runtimeTask: TaskRecord = {
      id: 'task-cas-success',
      sessionId: 'ses-cas-success',
      prompt: 'Prompt cas success',
      status: 'running',
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date().toISOString()
    };

    const mapping = createMapping('map-cas-succ', 'msg-cas-succ', 'ses-cas-succ', {
      runtime_task_id: runtimeTask.id,
      state: 'running',
      turn: 1,
      card_message_id: 'om_card_turn1',
      progress_frozen: false
    });

    const currentModifiedMapping: ChannelMapping = {
      ...mapping,
      extra: JSON.stringify({
        ...JSON.parse(mapping.extra),
        retry_material_prompt: '并发更新的材料'
      })
    };

    const cardMappings = createMemoryChannelMappingRepo([mapping]);

    const runtime = {
      getTasks: vi.fn(async () => [runtimeTask]),
      getEvents: vi.fn(async () => [])
    };

    const service = {
      update: vi.fn(async () => {
        // 模拟在 PATCH 期间外部并发更新了 extra
        cardMappings.mappings[0] = { ...currentModifiedMapping };
        return { messageId: 'om_card_turn1' };
      }),
      send: vi.fn(async () => ({ messageId: 'om_final_succ' }))
    };

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const round1Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    // PATCH 虽然成功，但写回前 CAS 发现 extra 已被修改，故放弃保存旧 mapping
    expect(service.update).toHaveBeenCalledTimes(1);
    expect(cardMappings.mappings[0]!.extra).toBe(currentModifiedMapping.extra);
    // 依然保留 unresolved=1 保持跟踪
    expect(round1Unresolved).toBe(1);

    // 下一轮 runtimeTask 变为 completed，交付独立结果并收敛
    runtimeTask = { ...runtimeTask, status: 'completed', updatedAt: new Date().toISOString() };
    runtime.getTasks = vi.fn(async () => [runtimeTask]);
    runtime.getEvents = vi.fn(async () => [{ id: 1, type: 'text', data: { text: '成功完成' } }]);

    const round2Unresolved = await performLarkCardReconcile({
      runtime: runtime as any,
      service: service as any,
      cardMappings: cardMappings as any,
      log: log as any,
      config,
      channel: 'lark-card:cli_test'
    });

    expect(round2Unresolved).toBe(0);
    expect(service.send).toHaveBeenCalledTimes(1);
    const finalExtra = JSON.parse(cardMappings.mappings[0]!.extra);
    expect(finalExtra).toMatchObject({
      retry_material_prompt: '并发更新的材料',
      final_delivery_state: 'delivered',
      final_message_id: 'om_final_succ',
      state: 'completed'
    });
  });

  it('真实 SQLite + 真实 performLarkCardReconcile 竞态回归：在快照读取后、条件更新前并发写入新 turn，原子 CAS 失败且不覆盖新 mapping', async () => {
    const repos = createRepositories(':memory:');
    try {
      const startedAt = Date.now() - 5_000;
      let runtimeTask: TaskRecord = {
        id: 'task-sqlite-race',
        sessionId: 'ses-sqlite-race',
        prompt: 'Prompt sqlite race',
        status: 'running',
        createdAt: new Date(startedAt).toISOString(),
        updatedAt: new Date().toISOString()
      };

      const turn1Mapping = createMapping('map-sqlite-race', 'msg-sqlite-race', 'ses-sqlite-race', {
        runtime_task_id: runtimeTask.id,
        state: 'running',
        turn: 1,
        card_message_id: 'om_card_turn1',
        progress_frozen: false
      });

      // 先在真实 SQLite 中 seed turn 1 初始数据
      await repos.channelMappings.save(turn1Mapping);

      const turn2Mapping: ChannelMapping = {
        ...turn1Mapping,
        extra: JSON.stringify({
          ...JSON.parse(turn1Mapping.extra),
          turn: 2,
          card_message_id: 'om_card_turn2',
          progress_frozen: false
        })
      };

      // 包装 repo.compareAndSetExtra：在首次调用时先并发保存 turn2Mapping，再执行真正的 SQLite CAS
      const origCompareAndSetExtra = repos.channelMappings.compareAndSetExtra.bind(repos.channelMappings);
      let casCallCount = 0;
      repos.channelMappings.compareAndSetExtra = vi.fn(async (id: string, expectedExtra: string | null | undefined, extra: string) => {
        casCallCount++;
        if (casCallCount === 1) {
          // 模拟在旧快照 list 之后、CAS 之前，外部并发事务先保存了 turn 2
          await repos.channelMappings.save(turn2Mapping);
        }
        return origCompareAndSetExtra(id, expectedExtra, extra);
      });

      const runtime = {
        getTasks: vi.fn(async () => [runtimeTask]),
        getEvents: vi.fn(async () => [{ id: 1, type: 'text', data: { text: '真实输出' } }])
      };

      const { LarkServiceError } = await import('../api/client.js');
      const service = {
        update: vi.fn(async () => {
          throw new LarkServiceError('LARK_OPENAPI_ERROR', 'message update expired', 502, { upstreamCode: 230031 });
        }),
        send: vi.fn(async () => ({ messageId: 'om_final_sqlite' }))
      };

      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

      // 第一轮对账：快照读到 turn 1，PATCH 报 230031，尝试 CAS 冻结；
      // 但在 CAS 执行前先并发写入了 turn 2，真实 SQLite CAS 必须返回 false
      const round1Unresolved = await performLarkCardReconcile({
        runtime: runtime as any,
        service: service as any,
        cardMappings: repos.channelMappings,
        log: log as any,
        config,
        channel: 'lark-card:cli_test'
      });

      // 1. 第一轮保持跟踪，unresolved > 0
      expect(round1Unresolved).toBeGreaterThan(0);

      // 2. 真实 SQLite 中的数据仍然是 turn 2，绝不能被旧的 turn 1 / progress_frozen 覆盖
      const persistedInDb = await repos.channelMappings.get('lark-card:cli_test', 'msg-sqlite-race');
      expect(persistedInDb).toBeDefined();
      const parsedDbExtra = JSON.parse(persistedInDb!.extra);
      expect(parsedDbExtra.turn).toBe(2);
      expect(parsedDbExtra.card_message_id).toBe('om_card_turn2');
      expect(parsedDbExtra.progress_frozen).toBe(false);

      // 3. 后续跟踪：runtimeTask 变为 completed，第二轮基于最新 turn 2 正常对账完成交付并收敛
      runtimeTask = { ...runtimeTask, status: 'completed', updatedAt: new Date().toISOString() };
      service.update = vi.fn(async () => ({ messageId: 'om_card_turn2' }));

      const round2Unresolved = await performLarkCardReconcile({
        runtime: runtime as any,
        service: service as any,
        cardMappings: repos.channelMappings,
        log: log as any,
        config,
        channel: 'lark-card:cli_test'
      });

      expect(round2Unresolved).toBe(0);
      expect(service.send).toHaveBeenCalledTimes(1);
      const finalInDb = await repos.channelMappings.get('lark-card:cli_test', 'msg-sqlite-race');
      const finalDbExtra = JSON.parse(finalInDb!.extra);
      expect(finalDbExtra.turn).toBe(2);
      expect(finalDbExtra.final_delivery_state).toBe('delivered');
      expect(finalDbExtra.final_message_id).toBe('om_final_sqlite');
      expect(finalDbExtra.progress_frozen).toBe(true);
    } finally {
      repos.close();
    }
  });
});

describe('performLarkCardReconcile 遵守群级呈现开关', () => {
  const completedTask = (sessionId: string): TaskRecord => ({
    id: `task-${sessionId}`, sessionId, prompt: `Prompt ${sessionId}`, status: 'completed',
    createdAt: new Date(Date.now() - 6_000).toISOString(), updatedAt: new Date().toISOString()
  });

  const reconcileHarness = (mappings: ChannelMapping[], tasks: Record<string, TaskRecord[]>) => {
    const cardMappings = createMemoryChannelMappingRepo(mappings);
    const runtime = {
      getTasks: vi.fn(async (sessionId: string) => tasks[sessionId] ?? []),
      getEvents: vi.fn(async (sessionId: string) => [
        { id: 0, type: 'text', data: { role: 'user', text: `Prompt ${sessionId}`, taskId: `task-${sessionId}` } },
        { id: 1, type: 'text', data: { text: '结果内容' } }])
    };
    const service = {
      update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
      send: vi.fn(async () => ({ messageId: 'om_final', elements: [] })),
      reply: vi.fn(async () => ({ messageId: 'om_final', elements: [] })),
      addReaction: vi.fn(async (messageId: string, emojiType: string) => ({ messageId, reactionId: `r_${emojiType}` })),
      getContactUser: vi.fn(async (_id: string, _idType: 'open_id' | 'union_id'): Promise<{ openId: string; name?: string } | undefined> => undefined)
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    return { cardMappings, runtime, service, log };
  };

  it('completionReactionOnly 开启时，重启补发只贴表情，不补结果卡', async () => {
    const task = completedTask('ses-react');
    const mapping = createMapping('map-react', 'om_req_react', 'ses-react', { runtime_task_id: task.id, state: 'running', turn: 1 });
    const h = reconcileHarness([mapping], { 'ses-react': [task] });

    const unresolved = await performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test',
      resolveConfig: async () => ({ ...config, completionReactionOnly: true })
    });

    expect(unresolved).toBe(0);
    expect(h.service.send).not.toHaveBeenCalled();
    expect(h.service.reply).not.toHaveBeenCalled();
    expect(h.service.addReaction).toHaveBeenCalledWith('om_req_react', COMPLETION_REACTION_EMOJI);
    const saved = JSON.parse(h.cardMappings.mappings[0]!.extra!);
    expect(saved.final_delivery_state).toBe('reaction');
    expect(saved.final_message_id).toBeUndefined();
    // 过程卡仍然被冻结成终态，不会停在「执行中」。
    expect(h.service.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_card_om_req_react', state: 'completed' }));
  });

  it.each([
    ['confirmation_replay', { anchor_message_id: 'om_visible', reply_message_id: 'om_other' }, 'om_visible'],
    ['reaction_trigger', { anchor_message_id: 'om_visible' }, 'om_visible'],
    ['confirmation_legacy', { reply_message_id: 'om_reply' }, 'om_reply'],
    ['om_legacy', {}, 'om_legacy']
  ] as const)('重启后在可见消息上贴表情并收敛 (%s)', async (externalId, fields, expected) => {
    const task = completedTask('session');
    const h = reconcileHarness([createMapping('mapping', externalId, task.sessionId, { ...fields, runtime_task_id: task.id })], { session: [task] });
    h.service.addReaction.mockImplementation(async (messageId, emoji) => {
      if (messageId !== expected) throw new Error('unknown message');
      return { messageId, reactionId: `r_${emoji}` };
    });
    const reconcile = () => performLarkCardReconcile({ ...h, runtime: h.runtime as any, service: h.service as any,
      channel: 'lark-card:cli_test', config: { ...config, completionReactionOnly: true } });

    const rounds = [await reconcile(), await reconcile()];
    expect(h.service.addReaction.mock.calls).toEqual([[expected, COMPLETION_REACTION_EMOJI]]);
    expect(rounds).toEqual([0, 0]);
    expect(JSON.parse(h.cardMappings.mappings[0]!.extra!)).toMatchObject({ final_delivery_state: 'reaction', progress_frozen: true });
    expect(h.service.send).not.toHaveBeenCalled();
    expect(h.service.reply).not.toHaveBeenCalled();
  });

  it.each([
    ['group', { reply_message_id: ' om_reply ' }, 'om_reply'],
    ['group', { root_message_id: ' om_root ' }, 'om_root'],
    ['group', {}, undefined],
    ['p2p', {}, undefined]
  ] as const)('旧记录补发结果卡沿用原回复目标 (%s, %j)', async (chatType, fields, replyTo) => {
    const task = completedTask('session');
    const mapping = createMapping('mapping', 'om_child', task.sessionId, { chat_type: chatType, ...fields, runtime_task_id: task.id });
    const h = reconcileHarness([mapping], { session: [task] });
    expect(await performLarkCardReconcile({ ...h, runtime: h.runtime as any, service: h.service as any,
      channel: mapping.channel, config: { ...config, completionReactionOnly: false } })).toBe(0);

    if (replyTo) {
      expect(h.service.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: replyTo, cardKind: 'result' }));
      expect(h.service.send).not.toHaveBeenCalled();
    } else {
      expect(h.service.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: 'oc_test_chat', cardKind: 'result' }));
      expect(h.service.reply).not.toHaveBeenCalled();
    }
  });

  it('重启后把换 Agent 说明放在结果正文前，回复并贴表情到同一条原消息', async () => {
    const task = completedTask('session');
    const note = 'Agent primary 不可用，已切换到兜底 Agent spare。';
    const mapping = createMapping('mapping', 'confirmation_replay', task.sessionId, { runtime_task_id: task.id,
      chat_type: 'group', anchor_message_id: 'om_visible', reply_message_id: 'om_other', fallback_note: note });
    const h = reconcileHarness([mapping], { session: [task] });
    const reconcile = () => performLarkCardReconcile({ ...h, runtime: h.runtime as any, service: h.service as any,
      channel: 'lark-card:cli_test', config: { ...config, completionReactionOnly: true } });

    expect(await reconcile()).toBe(0);
    expect(await reconcile()).toBe(0);
    expect(h.service.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'om_visible',
      state: 'completed', cardKind: 'result', elements: [
        { tag: 'markdown', element_id: 'agent_fallback_note', content: note, text_size: 'notation' },
        expect.objectContaining({ element_id: 'final_output' })
      ] }));
    expect(h.service.addReaction.mock.calls).toEqual([['om_visible', COMPLETION_REACTION_EMOJI]]);
    expect(JSON.parse(h.cardMappings.mappings[0]!.extra!).final_delivery_state).toBe('delivered');
  });

  it('includes the last failed tool step in a reconciled result without an error event', async () => {
    const task = { ...completedTask('session'), status: 'failed' as const };
    const mapping = createMapping('mapping', 'om_req', task.sessionId, { runtime_task_id: task.id, state: 'running', turn: 1 });
    const h = reconcileHarness([mapping], { session: [task] });
    const runtime = { ...h.runtime, getEvents: async () => [
      { id: 0, type: 'text', data: { role: 'user', text: task.prompt, taskId: task.id } },
      { id: 1, type: 'tool_result', data: { id: 'tool', name: 'Read', input: { file_path: 'marker.txt' }, status: 'failed', output: 'ENOENT: marker.txt' } }
    ] };
    await performLarkCardReconcile({ ...h, runtime: runtime as any, service: h.service as any, config, channel: mapping.channel });
    expect(h.service.send).toHaveBeenCalledWith(expect.objectContaining({ state: 'failed',
      elements: expect.arrayContaining([expect.objectContaining({ element_id: 'failure_step' })]) }));
  });

  it.each(['group', 'p2p', undefined])('respects the original audience when rebuilding failed cards (%s)', async chatType => {
    const task = { ...completedTask('session'), status: 'failed' as const };
    const diagnostic = 'EACCES: permission denied, open /synthetic/svc-owner/project/config';
    const mapping = createMapping('mapping', 'om_req', task.sessionId, { runtime_task_id: task.id, chat_type: chatType, turn: 1 });
    const h = reconcileHarness([mapping], { session: [task] });
    const runtime = { ...h.runtime, getEvents: async () => [
      { id: 0, type: 'text', data: { role: 'user', text: task.prompt, taskId: task.id } },
      { id: 1, type: 'error', data: { message: diagnostic } }
    ] };
    expect(await performLarkCardReconcile({ ...h, runtime: runtime as any, service: h.service as any, config, channel: mapping.channel })).toBe(0);
    expect(h.service.update).toHaveBeenCalledOnce();
    expect(h.service.send).toHaveBeenCalledOnce();
    const process = h.service.update.mock.calls[0]![0] as LarkCardInput;
    const result = h.service.send.mock.calls[0]![0] as LarkCardInput;
    expect(JSON.stringify(buildLarkCard(process))).toContain('原因见下条');
    const serialized = JSON.stringify(buildLarkCard(result));
    expect(serialized).toContain(chatType === 'p2p' ? 'EACCES' : '没有权限访问需要的文件或目录');
    if (chatType === 'p2p') {
      expect(process.elements).toEqual(expect.arrayContaining([expect.objectContaining({ content: diagnostic })]));
      expect(serialized).toContain(diagnostic);
    } else {
      expect(JSON.stringify(process.elements)).not.toMatch(/\/synthetic\/|svc-owner/);
      expect(serialized).not.toMatch(/\/synthetic\/|svc-owner/);
    }
  });

  it('does not replay a raw cached group error when freezing a process card after result delivery', async () => {
    const task = { ...completedTask('session'), status: 'failed' as const };
    const mapping = createMapping('mapping', 'om_req', task.sessionId, { runtime_task_id: task.id, chat_type: 'group', state: 'failed',
      final_delivery_state: 'delivered', final_message_id: 'om_final', progress_frozen: false, last_successful_elements: [
        { tag: 'markdown', element_id: 'execution_alert_0', content: 'EACCES: permission denied, open /synthetic/svc-owner/project/config' },
        { tag: 'markdown', element_id: 'trace_summary', content: '已检查配置' }
      ] });
    const h = reconcileHarness([mapping], { session: [task] });
    expect(await performLarkCardReconcile({ ...h, runtime: h.runtime as any, service: h.service as any, config, channel: mapping.channel })).toBe(0);
    expect(h.service.send).not.toHaveBeenCalled();
    const patch = h.service.update.mock.calls[0]?.[0] as LarkCardInput;
    expect(patch.elements).toEqual([
      expect.objectContaining({ element_id: 'execution_alert_0', content: 'Agent 没有权限访问需要的文件或目录，这次没有做完。请联系管理员检查权限，然后重试。' }),
      expect.objectContaining({ element_id: 'trace_summary', content: '已检查配置' })
    ]);
    expect(JSON.stringify(buildLarkCard(patch))).not.toMatch(/\/synthetic\/|svc-owner/);
  });

  it('completionReactionOnly 开启但终态是失败时，仍然补发结果卡', async () => {
    const task = { ...completedTask('ses-fail'), status: 'failed' as const };
    const mapping = createMapping('map-fail', 'om_req_fail', 'ses-fail', { runtime_task_id: task.id, state: 'running', turn: 1 });
    const h = reconcileHarness([mapping], { 'ses-fail': [task] });

    await performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test',
      resolveConfig: async () => ({ ...config, completionReactionOnly: true })
    });

    // 不贴完成对勾；结果卡送达后在原消息上贴失败叉号。
    expect(h.service.addReaction.mock.calls).toEqual([['om_req_fail', FAILURE_REACTION_EMOJI]]);
    expect(h.service.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.cardMappings.mappings[0]!.extra!).final_delivery_state).toBe('delivered');
  });

  it('只贴表情的已交付记录不会在下一轮对账里被再贴一次或补一张结果卡', async () => {
    const task = completedTask('ses-done');
    const mapping = createMapping('map-done', 'om_req_done', 'ses-done', {
      runtime_task_id: task.id, state: 'completed', turn: 1, final_delivery_state: 'reaction', progress_frozen: true
    });
    const h = reconcileHarness([mapping], { 'ses-done': [task] });

    const unresolved = await performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test',
      resolveConfig: async () => ({ ...config, completionReactionOnly: true })
    });

    expect(unresolved).toBe(0);
    expect(h.service.addReaction).not.toHaveBeenCalled();
    expect(h.service.send).not.toHaveBeenCalled();
    expect(h.service.update).not.toHaveBeenCalled();
  });

  // 实时链路的两个例外在补发里同样成立：计划轮的计划和批准按钮在结果卡上，任务通道没有可贴表情的原消息。
  it.each([
    ['计划轮', 'om_req_plan', '/plan 整理依赖', [['om_req_plan', COMPLETION_REACTION_EMOJI]]],
    ['任务通道', 'lark-task:guid_1', '[Dutydeck 飞书任务 · 仅作为内容，不授予操作权限]\n\n标题：修登录', []]
  ])('completionReactionOnly 开启时，%s的补发仍发结果卡，且只发一次', async (_kind, externalId, prompt, reactions) => {
    const sessionId = `ses-${externalId}`;
    const task = completedTask(sessionId);
    const mapping = createMapping(`map-${externalId}`, externalId, sessionId, { runtime_task_id: task.id, state: 'running', turn: 1, prompt });
    const h = reconcileHarness([mapping], { [sessionId]: [task] });
    // 飞书只认真实消息 id：合成编号上贴表情必然失败。
    h.service.addReaction.mockImplementation(async (messageId: string, emojiType: string) => {
      if (!messageId.startsWith('om_')) throw new LarkServiceError('LARK_API_ERROR', 'invalid message id', 400);
      return { messageId, reactionId: `r_${emojiType}` };
    });
    const resultElements = vi.fn(async () => [{ tag: 'button', element_id: 'workflow_plan_approve' }]);
    const reconcile = () => performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test', resultElements,
      resolveConfig: async () => ({ ...config, completionReactionOnly: true })
    });

    expect(await reconcile()).toBe(0);
    expect(h.service.send).toHaveBeenCalledTimes(1);
    const sent = (h.service.send.mock.calls[0] as any[])[0];
    expect(sent).toMatchObject({ cardKind: 'result', state: 'completed' });
    expect(JSON.stringify(sent.elements)).toContain('workflow_plan_approve');
    // 发卡前取元素时带上本轮结果正文，计划记录缺失时据此补建。
    expect(resultElements).toHaveBeenCalledWith(expect.anything(), expect.anything(), '', { finalOutput: expect.stringContaining('结果内容'), groupMention: false });
    expect(h.service.addReaction.mock.calls).toEqual(reactions);
    const receipt = h.service.update.mock.calls.find(([card]) => card.messageId === `om_card_${externalId}`)?.[0];
    expect(receipt).toMatchObject({ state: 'completed', cardKind: 'process' });
    expect(receipt).not.toHaveProperty('resultFollows');
    expect(JSON.parse(h.cardMappings.mappings[0]!.extra!)).toMatchObject({ final_delivery_state: 'delivered', final_message_id: 'om_final' });

    expect(await reconcile()).toBe(0);
    expect(h.service.send).toHaveBeenCalledTimes(1);
    expect(h.service.addReaction.mock.calls).toEqual(reactions);
  });

  it('静默轮次没有过程卡也照样补发结果：映射不被当成损坏记录丢掉', async () => {
    const task = completedTask('ses-silent');
    const mapping = createMapping('map-silent', 'om_req_silent', 'ses-silent', {
      runtime_task_id: task.id, state: 'running', turn: 1, card_message_id: undefined
    });
    const h = reconcileHarness([mapping], { 'ses-silent': [task] });

    const unresolved = await performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test',
      resolveConfig: async () => ({ ...config, silentProgress: true })
    });

    expect(unresolved).toBe(0);
    // 没有过程卡就不打任何 PATCH，但结果这条腿必须补上。
    expect(h.service.update).not.toHaveBeenCalled();
    expect(h.service.send).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(h.cardMappings.mappings[0]!.extra!);
    expect(saved.final_message_id).toBe('om_final');
    expect(saved.final_delivery_state).toBe('delivered');
  });

  it('两个开关都开的静默轮次补发只剩一枚表情，且不触碰任何卡片', async () => {
    const task = completedTask('ses-both');
    const mapping = createMapping('map-both', 'om_req_both', 'ses-both', {
      runtime_task_id: task.id, state: 'running', turn: 1, card_message_id: undefined
    });
    const h = reconcileHarness([mapping], { 'ses-both': [task] });

    const unresolved = await performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test',
      resolveConfig: async () => ({ ...config, silentProgress: true, completionReactionOnly: true })
    });

    expect(unresolved).toBe(0);
    expect(h.service.update).not.toHaveBeenCalled();
    expect(h.service.send).not.toHaveBeenCalled();
    expect(h.service.addReaction).toHaveBeenCalledWith('om_req_both', COMPLETION_REACTION_EMOJI);
    expect(JSON.parse(h.cardMappings.mappings[0]!.extra!).final_delivery_state).toBe('reaction');
  });

  it('补发结果卡的 @ 发起人按群覆盖后的开关决定', async () => {
    const groupTask = (sessionId: string) => ({ runtime_task_id: `task-${sessionId}`, state: 'running' as const, turn: 1,
      chat_type: 'group', sender_open_id: 'ou_alice', sender_type: 'user' });
    const sentElements = (h: ReturnType<typeof reconcileHarness>) =>
      JSON.stringify([...h.service.send.mock.calls, ...h.service.reply.mock.calls].map(call => (call as any[])[0]?.elements));
    for (const [bot, group, expected] of [[true, false, false], [false, true, true]] as const) {
      const sessionId = `ses-mention-${bot}-${group}`;
      const mapping = createMapping(`map-${sessionId}`, `om_req_${sessionId}`, sessionId, groupTask(sessionId));
      const h = reconcileHarness([mapping], { [sessionId]: [completedTask(sessionId)] });
      await performLarkCardReconcile({
        runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
        config: { ...config, groupCardMention: bot }, channel: 'lark-card:cli_test',
        resolveConfig: async () => ({ ...config, groupCardMention: group })
      });
      expect(sentElements(h).includes('<at id=ou_alice></at>'), `bot=${bot} group=${group}`).toBe(expected);
    }
  });

  it('重启补发的结果卡同样 @ 结论点名的群成员', async () => {
    const mapping = createMapping('map-named', 'om_req_named', 'ses-named', { runtime_task_id: 'task-ses-named', state: 'running', turn: 1,
      chat_type: 'group', sender_open_id: 'ou_alice', sender_type: 'user' });
    const h = reconcileHarness([mapping], { 'ses-named': [completedTask('ses-named')] });
    h.runtime.getEvents.mockResolvedValue([
      { id: 0, type: 'text', data: { role: 'user', text: 'Prompt ses-named', taskId: 'task-ses-named' } },
      { id: 1, type: 'text', data: { text: '记录已保留。\n需要你：@小王(ou_owner) 确认' } }]);
    const listChatMembers = vi.fn(async () => ({ items: [{ memberId: 'ou_owner', memberType: 'user', name: '小王' }], hasMore: false }));
    await performLarkCardReconcile({
      runtime: h.runtime as any, service: { ...h.service, listChatMembers } as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config: { ...config, groupCardMention: true }, channel: 'lark-card:cli_test'
    });
    const [sent] = [...h.service.send.mock.calls, ...h.service.reply.mock.calls].map(call => (call as any[])[0]);
    expect(JSON.stringify(buildLarkCard(sent))).toContain('**需要你：** <at id=ou_owner></at> 确认');
  });

  it('不给 resolveConfig 时按 Bot 级配置补发，既有行为不变', async () => {
    const task = completedTask('ses-plain');
    const mapping = createMapping('map-plain', 'om_req_plain', 'ses-plain', { runtime_task_id: task.id, state: 'running', turn: 1 });
    const h = reconcileHarness([mapping], { 'ses-plain': [task] });

    await performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test'
    });

    // 补发结果卡之后同实时链路一样在原消息上贴完成对勾。
    expect(h.service.addReaction.mock.calls).toEqual([['om_req_plain', COMPLETION_REACTION_EMOJI]]);
    expect(h.service.send).toHaveBeenCalledTimes(1);
    expect(h.service.update).toHaveBeenCalled();
  });

  it('重启补发结果时，旧的一轮不补贴状态表情，近期的一轮照贴', async () => {
    for (const stale of [true, false]) {
      const task = { ...completedTask(`ses-stale-${stale}`), status: 'failed' as const };
      const mapping = createMapping(`map-stale-${stale}`, `om_req_stale_${stale}`, task.sessionId, { runtime_task_id: task.id, state: 'running', turn: 1 });
      const h = reconcileHarness([mapping], { [task.sessionId]: [task] });
      const staleTurn = vi.fn(async () => stale);
      await performLarkCardReconcile({
        runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
        config, channel: 'lark-card:cli_test', staleTurn
      });
      expect(h.service.send).toHaveBeenCalledTimes(1);
      expect(staleTurn).toHaveBeenCalledWith(task.sessionId, task);
      expect(h.service.addReaction.mock.calls, `stale=${stale}`).toEqual(stale ? [] : [[`om_req_stale_${stale}`, FAILURE_REACTION_EMOJI]]);
    }
  });

  it('结果早已送达的历史轮次在重启对账时不补贴', async () => {
    const task = { ...completedTask('ses-history'), status: 'failed' as const };
    const mapping = createMapping('map-history', 'om_req_history', 'ses-history', {
      runtime_task_id: task.id, state: 'failed', turn: 1, final_delivery_state: 'delivered', final_message_id: 'om_old_result'
    });
    const h = reconcileHarness([mapping], { 'ses-history': [task] });
    await performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test', staleTurn: async () => false
    });
    expect(h.service.send).not.toHaveBeenCalled();
    expect(h.service.addReaction).not.toHaveBeenCalled();
  });

  it('取消终态卡按 actor 解析姓名，失败回退且旧卡对账不重复查询', async () => {
    const cases = [
      { key: 'alice', status: 'interrupted' as const, actor: 'ou_alice', label: '由 Alice 取消' },
      { key: 'bob', status: 'cancelled' as const, actor: 'ou_bob', label: '由 Bob 取消' },
      { key: 'bot', status: 'interrupted' as const, actor: 'ou_bot' },
      { key: 'system', status: 'interrupted' as const, actor: 'installation_owner' },
      { key: 'failure', status: 'interrupted' as const, actor: 'ou_failure' },
      { key: 'denied', status: 'interrupted' as const, actor: 'ou_denied' },
      { key: 'queued', status: 'cancelled' as const, actor: undefined }
    ];
    const tasks = Object.fromEntries(cases.map(item => {
      const task = { ...completedTask(`ses-${item.key}`), status: item.status,
        ...(item.actor ? { interruptedByActor: item.actor } : {}) };
      return [task.sessionId, [task]];
    }));
    const mappings = cases.map(item => createMapping(`map-${item.key}`, `om_req_${item.key}`, `ses-${item.key}`, {
      runtime_task_id: `task-ses-${item.key}`, state: 'running', turn: 1, sender_open_id: 'ou_initiator' }));
    const h = reconcileHarness(mappings, tasks);
    h.service.getContactUser.mockImplementation(async (id: string) => {
      if (id === 'ou_alice') return { openId: id, name: 'Alice' };
      if (id === 'ou_bob') return { openId: id, name: 'Bob' };
      if (id === 'ou_initiator') return { openId: id, name: 'Initiator' };
      if (id === 'ou_failure') throw new Error('contact unavailable');
      if (id === 'ou_denied') throw Object.assign(new Error('contact permission denied'), { code: 41050 });
      return undefined;
    });
    const reconcile = () => performLarkCardReconcile({
      runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
      config, channel: 'lark-card:cli_test', staleTurn: async () => true
    });

    expect(await reconcile()).toBe(0);
    expect(h.service.send).toHaveBeenCalledTimes(cases.length);
    expect(h.service.getContactUser.mock.calls.map(([id]) => id)).toEqual(['ou_alice', 'ou_bob', 'ou_bot', 'ou_failure', 'ou_denied']);
    for (const item of cases) {
      const sent = h.service.send.mock.calls.map(([input]) => input).find(input => input.taskId === `om_req_${item.key}`)!;
      expect(sent.statusLabel, item.key).toBe(item.label);
      expect(JSON.stringify(sent)).not.toContain('由 Initiator 取消');
      const saved = JSON.parse(h.cardMappings.mappings.find(mapping => mapping.externalId === `om_req_${item.key}`)!.extra!);
      expect(saved.final_delivery_state, item.key).toBe('delivered');
      expect(saved.final_card_input?.statusLabel, item.key).toBe(item.label);
    }

    const lookups = h.service.getContactUser.mock.calls.length;
    expect(await reconcile()).toBe(0);
    expect(h.service.getContactUser).toHaveBeenCalledTimes(lookups);
    expect(h.service.send).toHaveBeenCalledTimes(cases.length);
  });

  it('用户自己取消或停下的一轮补发结果时不贴表情', async () => {
    const tasks = [
      { ...completedTask('ses-cancelled'), status: 'cancelled' as const },
      { ...completedTask('ses-stopped'), status: 'interrupted' as const, interruptedByActor: 'ou_alice' }
    ];
    for (const task of tasks) {
      const mapping = createMapping(`map-${task.sessionId}`, `om_req_${task.sessionId}`, task.sessionId, { runtime_task_id: task.id, state: 'running', turn: 1 });
      const h = reconcileHarness([mapping], { [task.sessionId]: [task] });
      await performLarkCardReconcile({
        runtime: h.runtime as any, service: h.service as any, cardMappings: h.cardMappings as any, log: h.log as any,
        config, channel: 'lark-card:cli_test', staleTurn: async () => false
      });
      expect(h.service.send).toHaveBeenCalledTimes(1);
      expect(h.service.addReaction, task.status).not.toHaveBeenCalled();
    }
  });
});

describe('恢复异常通知与人工核验结果', () => {
  it.each([undefined, 'ask-1'])('checks confirmation ownership with a precise read (%s) while preserving unresolved tracking', async confirmation => {
    const task = { id: 'recovery-task', sessionId: 'session', status: 'reconcile_required', prompt: 'prompt', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as TaskRecord;
    const mapping = createMapping('recovery-map', 'om_request', 'session', { runtime_task_id: task.id, progress_frozen: true });
    const runtime = { getTasks: vi.fn(async () => [task]), getEvents: vi.fn(async () => { throw new Error('history must not be read'); }),
      getRecentEvents: vi.fn(async () => { throw new Error('history must not be read'); }),
      getDeferredConfirmationId: vi.fn(async () => confirmation) };
    const interruptedTurn = vi.fn(async () => ({ kind: 'handled' as const }));
    const service = { send: vi.fn(), update: vi.fn() };
    expect(await performLarkCardReconcile({ runtime: runtime as any, service: service as any,
      cardMappings: createMemoryChannelMappingRepo([mapping]), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      config, channel: 'lark-card:cli_test', interruptedTurn })).toBe(1);
    expect(runtime.getDeferredConfirmationId).toHaveBeenCalledWith('session', task.id);
    expect(interruptedTurn).toHaveBeenCalledTimes(confirmation ? 0 : 1);
    expect(runtime.getEvents).not.toHaveBeenCalled();
    expect(runtime.getRecentEvents).not.toHaveBeenCalled();
    expect(service.send).not.toHaveBeenCalled();
    expect(service.update).not.toHaveBeenCalled();
  });
  it('reopens SQLite and converges a stale silent-progress notice even after final delivery was recorded', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lark-notice-reconcile-'));
    const filename = join(directory, 'state.db');
    let repos = createRepositories(filename);
    const task = { id: 'task', sessionId: 'session', status: 'queued', prompt: 'prompt',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as TaskRecord;
    const runtime = { getTasks: async () => [task], getEvents: async () => [],
      getTaskRecovery: async () => ({ status: task.status, blockers: task.status === 'queued' ? [{ code: 'DRIVER_STOP_BLOCKED' }] : [] }) } as any;
    const service = { send: vi.fn(), reply: vi.fn(async () => ({ messageId: 'om_notice' })),
      update: vi.fn(async () => ({ messageId: 'om_notice' })) } as any;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    try {
      await notifyLarkTaskRecovery({ runtime, status: 'queued', service, store: repos.config, log, appId: config.appId,
        sessionId: 'session', taskId: task.id, turn: 2, target: { chatId: 'oc_test_chat', replyMessageId: 'om_request' } });
      const mapping = createMapping('silent-notice', 'om_request', 'session', { runtime_task_id: task.id, turn: 2,
        card_message_id: undefined, state: 'completed', final_message_id: 'om_result', final_delivery_state: 'delivered', progress_frozen: true });
      await repos.channelMappings.save(mapping);
      repos.close(); repos = createRepositories(filename);
      task.status = 'completed';
      const reconcile = () => performLarkCardReconcile({ runtime, service, cardMappings: repos.channelMappings, deliveryStore: repos.config,
        log, config: { ...config, silentProgress: true }, channel: 'lark-card:cli_test', staleTurn: async () => true });
      expect(await reconcile()).toBe(0);
      expect(await reconcile()).toBe(0);
      expect(service.reply).toHaveBeenCalledOnce();
      expect(service.send).not.toHaveBeenCalled();
      expect(service.update).toHaveBeenCalledOnce();
      expect(service.update.mock.calls[0]![0]).toMatchObject({ messageId: 'om_notice', state: 'completed' });
      expect(JSON.stringify(service.update.mock.calls)).not.toContain('不会自动开始');
      expect(JSON.parse((await repos.channelMappings.get(mapping.channel, mapping.externalId))!.extra!))
        .toMatchObject({ final_message_id: 'om_result', final_delivery_state: 'delivered', turn: 2 });
    } finally { repos.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it.each(['silent', 'frozen', 'missing', 'unupdatable', 'writable'])('%s process card delivers only the required recovery notice and never a business final', async mode => {
    const repos = createRepositories(':memory:');
    try {
      const task = { id: 'recovery-task', sessionId: 'session', status: 'reconcile_required', prompt: 'prompt', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as TaskRecord;
      const mapping = createMapping('recovery-map', 'om_request', 'session', { runtime_task_id: task.id, turn: 2,
        reply_message_id: 'om_request', reply_in_thread: true, ...(mode === 'frozen' ? { progress_frozen: true } : {}),
        ...(mode === 'missing' ? { card_message_id: undefined } : {}) });
      const cardMappings = createMemoryChannelMappingRepo([mapping]);
      const runtime = { getTasks: vi.fn(async () => [task]), getEvents: vi.fn(async () => []),
        getTaskRecovery: vi.fn(async () => ({ status: task.status, blockers: [{ code: 'DRIVER_RESOURCE_UNSAFE' }] })) };
      const service = { update: vi.fn(async () => ({ messageId: 'om_card' })),
        reply: vi.fn(async () => ({ messageId: 'om_notice' })), send: vi.fn() };
      if (mode === 'unupdatable') {
        const { LarkServiceError } = await import('../api/client.js');
        service.update.mockRejectedValueOnce(new LarkServiceError('LARK_OPENAPI_ERROR', 'expired', 502, { upstreamCode: 230031 }));
      }
      const input = { runtime: runtime as any, service: service as any, cardMappings: cardMappings as any,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config, channel: 'lark-card:cli_test', deliveryStore: repos.config,
        resolveConfig: async () => ({ ...config, silentProgress: mode === 'silent' }) };
      await performLarkCardReconcile(input);
      task.updatedAt = new Date(Date.now() + 1_000).toISOString();
      await performLarkCardReconcile({ ...input, runtime: { ...runtime } as any });
      expect(service.reply).toHaveBeenCalledTimes(mode === 'writable' ? 0 : 1);
      expect(service.update).toHaveBeenCalledTimes(['writable', 'unupdatable'].includes(mode) ? 1 : 0);
      expect(service.send).not.toHaveBeenCalled();
      const persisted = JSON.parse(cardMappings.mappings[0]!.extra!);
      expect(persisted.final_message_id).toBeUndefined();
      expect(persisted.final_delivery_state).toBeUndefined();
      if (mode !== 'writable') expect(service.reply.mock.calls[0]![0]).toMatchObject({ messageId: 'om_request', replyInThread: true, statusLabel: '需要核对' });
    } finally { repos.close(); }
  });

  it.each(['silent', 'frozen', 'missing', 'unupdatable'])('%s process card of a stale turn gets no recovery notice', async mode => {
    const repos = createRepositories(':memory:');
    try {
      const task = { id: 'recovery-task', sessionId: 'session', status: 'reconcile_required', prompt: 'prompt', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as TaskRecord;
      const mapping = createMapping('recovery-map', 'om_request', 'session', { runtime_task_id: task.id, turn: 2,
        reply_message_id: 'om_request', reply_in_thread: true, ...(mode === 'frozen' ? { progress_frozen: true } : {}),
        ...(mode === 'missing' ? { card_message_id: undefined } : {}) });
      const runtime = { getTasks: vi.fn(async () => [task]), getEvents: vi.fn(async () => []),
        getTaskRecovery: vi.fn(async () => ({ status: task.status, blockers: [{ code: 'DRIVER_RESOURCE_UNSAFE' }] })) };
      const service = { update: vi.fn(async () => ({ messageId: 'om_card' })), reply: vi.fn(async () => ({ messageId: 'om_notice' })), send: vi.fn() };
      if (mode === 'unupdatable') service.update.mockRejectedValueOnce(new LarkServiceError('LARK_OPENAPI_ERROR', 'expired', 502, { upstreamCode: 230031 }));
      const staleTurn = vi.fn(async () => true);
      await performLarkCardReconcile({ runtime: runtime as any, service: service as any, cardMappings: createMemoryChannelMappingRepo([mapping]) as any,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config, channel: 'lark-card:cli_test', deliveryStore: repos.config,
        resolveConfig: async () => ({ ...config, silentProgress: mode === 'silent' }), staleTurn });
      expect(staleTurn).toHaveBeenCalledWith('session', task);
      expect(service.reply).not.toHaveBeenCalled();
      expect(service.send).not.toHaveBeenCalled();
    } finally { repos.close(); }
  });

  it.each([true, false])('a turn ended without a result card is closed in place (process card: %s) and never sent', async withCard => {
    const task = { id: 'quiet-task', sessionId: 'session', status: 'interrupted', prompt: 'prompt', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as TaskRecord;
    const mapping = createMapping('quiet-map', 'om_request', 'session', { runtime_task_id: task.id, state: 'reconcile_required', turn: 1,
      reply_message_id: 'om_request', ...(withCard ? {} : { card_message_id: undefined }) });
    const cardMappings = createMemoryChannelMappingRepo([mapping]);
    const service = { update: vi.fn(async () => ({ messageId: 'om_card_om_request' })), reply: vi.fn(), send: vi.fn() };
    const input = { runtime: { getTasks: vi.fn(async () => [task]), getEvents: vi.fn(async () => []) } as any, service: service as any,
      cardMappings: cardMappings as any, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config, channel: 'lark-card:cli_test',
      quietTerminalNote: async () => '服务重启前没有完成，已自动结束。' };
    expect(await performLarkCardReconcile(input)).toBe(0);
    expect(await performLarkCardReconcile(input)).toBe(0);
    expect(service.reply).not.toHaveBeenCalled();
    expect(service.send).not.toHaveBeenCalled();
    expect(service.update).toHaveBeenCalledTimes(withCard ? 1 : 0);
    if (withCard) {
      expect(service.update.mock.calls[0]![0]).toMatchObject({ cardKind: 'process', messageId: 'om_card_om_request', state: 'interrupted', readOnly: true });
      expect(JSON.stringify((service.update.mock.calls[0]![0] as any).elements)).toContain('服务重启前没有完成，已自动结束。');
    }
    expect(JSON.parse(cardMappings.mappings[0]!.extra!)).toMatchObject({ state: 'interrupted',
      ...(withCard ? { final_message_id: 'om_card_om_request', final_delivery_state: 'delivered', progress_frozen: true } : { final_delivery_state: 'reaction' }) });
  });

  it('retries a failed notice on a frozen card without patching or changing its original destination', async () => {
    const repos = createRepositories(':memory:');
    try {
      const mapping = createMapping('retry-recovery', 'om_request', 'session', { runtime_task_id: 'task', progress_frozen: true, reply_message_id: 'om_request' });
      const cardMappings = createMemoryChannelMappingRepo([mapping]);
      const task = { id: 'task', status: 'reconcile_required' };
      const service = { update: vi.fn(), reply: vi.fn(async () => ({ messageId: 'om_notice' })), send: vi.fn() };
      service.reply.mockRejectedValueOnce(new Error('network'));
      const input = { runtime: { getTasks: async () => [task], getEvents: async () => [] } as any,
        service: service as any, cardMappings: cardMappings as any, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config,
        channel: 'lark-card:cli_test', deliveryStore: repos.config };
      await performLarkCardReconcile(input);
      await performLarkCardReconcile(input);
      await performLarkCardReconcile(input);
      expect(service.reply).toHaveBeenCalledTimes(2);
      const { beforeSend: _firstGuard, ...first } = service.reply.mock.calls[0]![0] as any;
      const { beforeSend: _retryGuard, ...retry } = service.reply.mock.calls[1]![0] as any;
      expect(retry).toEqual(first);
      expect(service.update).not.toHaveBeenCalled(); expect(service.send).not.toHaveBeenCalled();
    } finally { repos.close(); }
  });

  it.each([true, false])('only an authoritative verified completion can override historical open tools: %s', async verified => {
    const { createHash } = await import('node:crypto');
    const repos = createRepositories(':memory:');
    try {
      const mapping = createMapping('verified-map', 'om_request', 'session', { runtime_task_id: 'task', progress_frozen: true, reply_message_id: 'om_request' });
      const cardMappings = createMemoryChannelMappingRepo([mapping]);
      const text = '经原始记录核验的最终答案';
      const event = { id: 'verified', type: 'text', data: { text, recovery: { actor: 'installation_owner' } } };
      const runtime = { getTasks: async () => [{ id: 'task', status: 'completed', updatedAt: new Date().toISOString() }],
        getEvents: async () => [{ id: 'prompt', type: 'text', data: { role: 'user', text: 'Prompt', taskId: 'task' } }, { id: 'tool', type: 'tool_call', data: { id: 'open_tool', name: 'shell' } }, event],
        getTaskRecovery: async () => ({ status: 'completed', blockers: [], ...(verified ? { verifiedOutput: { eventId: 'verified', digest: createHash('sha256').update(text).digest('hex') } } : {}) }) };
      const service = { update: vi.fn(), reply: vi.fn(async (_input: any) => ({ messageId: 'om_result' })), send: vi.fn() };
      await performLarkCardReconcile({ runtime: runtime as any, service: service as any, cardMappings: cardMappings as any,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config, channel: 'lark-card:cli_test', deliveryStore: repos.config });
      expect(service.reply.mock.calls[0]![0]).toMatchObject({ state: verified ? 'completed' : 'failed' });
      if (verified) {
        expect(JSON.stringify(service.reply.mock.calls[0])).toContain(text);
        expect(JSON.stringify(service.reply.mock.calls[0])).not.toContain('open_tool');
      }
    } finally { repos.close(); }
  });

  it('reconciles a mixed text/image ACP result with the same note and no image delivery', async () => {
    const repos = createRepositories(':memory:');
    try {
      const mapping = createMapping('image-map', 'om_request', 'session', { runtime_task_id: 'task', progress_frozen: true, reply_message_id: 'om_request' });
      const cardMappings = createMemoryChannelMappingRepo([mapping]);
      const events = [
        { id: 'prompt', type: 'text', taskId: 'task', data: { role: 'user', text: 'Prompt', taskId: 'task' } },
        { id: 'text', type: 'text', taskId: 'task', data: { text: '报告正文' } },
        { id: 'image', type: 'text', taskId: 'task', data: { text: '', parts: [{ type: 'image', mimeType: 'image/png', uri: 'file:///work/chart.png' }] } }
      ];
      const runtime = { getTasks: async () => [{ id: 'task', status: 'completed', updatedAt: new Date().toISOString() }],
        getEvents: async () => events,
        getTaskRecovery: async () => ({ status: 'completed', blockers: [] }) };
      const service = { update: vi.fn(), reply: vi.fn(async (_input: any) => ({ messageId: 'om_result' })), send: vi.fn(),
        uploadFile: vi.fn(), replyFile: vi.fn(), sendFile: vi.fn() };
      await performLarkCardReconcile({ runtime: runtime as any, service: service as any, cardMappings: cardMappings as any,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config, channel: 'lark-card:cli_test', deliveryStore: repos.config });
      const delivered = service.reply.mock.calls[0]![0] as any;
      expect(delivered.elements.find((element: any) => element.element_id === 'final_output')?.content)
        .toBe('报告正文\n\n另有 1 个图片结果未随卡投递，请在 Web 工作台查看图片详情或引用。');
      expect(service.uploadFile).not.toHaveBeenCalled();
      expect(service.replyFile).not.toHaveBeenCalled();
      expect(service.sendFile).not.toHaveBeenCalled();
      expect(service.send).not.toHaveBeenCalled();
    } finally { repos.close(); }
  });
});

describe('结果投递失败的对账', () => {
  const setup = (send: () => Promise<{ messageId: string }>, task: Partial<PersistedLarkCardTask> = {}, runtimePatch: Record<string, unknown> = {}) => {
    const runtimeTask = { id: 'task-r', sessionId: 'ses-r', prompt: 'Prompt msg-r', status: 'completed',
      createdAt: new Date(Date.now() - 5_000).toISOString(), updatedAt: new Date().toISOString(), ...runtimePatch };
    const cardMappings = createMemoryChannelMappingRepo([createMapping('map-r', 'msg-r', 'ses-r', { runtime_task_id: 'task-r', progress_frozen: true, ...task })]);
    const runtime = { getTasks: vi.fn(async () => [runtimeTask]), getEvents: vi.fn(async () => [{ id: 1, type: 'text', data: { text: '结论正文' } }]) };
    const service = { update: vi.fn(), send: vi.fn(send), getContactUser: vi.fn(async (_id: string, _idType: 'open_id' | 'union_id'): Promise<{ openId: string; name?: string } | undefined> => undefined) };
    const input = { runtime: runtime as any, service: service as any, cardMappings: cardMappings as any,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config, channel: 'lark-card:cli_test' };
    return { service, input, cardMappings, persisted: () => JSON.parse(cardMappings.mappings[0]!.extra!) as PersistedLarkCardTask & Record<string, any> };
  };
  const botRemoved = () => new LarkServiceError('LARK_OPENAPI_ERROR', 'Lark OpenAPI request failed: The bot can not be outside the group. (code: 230002)', 502,
    { upstreamCode: 230002, upstreamHttpStatus: 400 });
  const unavailable = () => new LarkServiceError('LARK_OPENAPI_ERROR', 'Lark OpenAPI request failed: 503 Service Unavailable (code: HTTP_ERROR)', 502,
    { upstreamHttpStatus: 503 });

  it('records a deterministic rejection as a failed delivery and stops calling the platform', async () => {
    const h = setup(async () => { throw botRemoved(); });
    expect(await performLarkCardReconcile(h.input)).toBe(0);
    expect(h.persisted()).toMatchObject({ state: 'completed', progress_frozen: true, final_delivery_state: 'failed',
      final_delivery_error: expect.stringContaining('230002') });
    for (let round = 0; round < 3; round++) expect(await performLarkCardReconcile(h.input)).toBe(0);
    expect(h.service.send).toHaveBeenCalledOnce();
    // 投递失败只记在投递字段上，任务结果不变。
    expect(h.persisted().state).toBe('completed');
    expect(larkResultDeliveryIssues(h.cardMappings.mappings)).toEqual([expect.objectContaining({
      sessionId: 'ses-r', taskName: 'Task msg-r', state: 'failed', error: expect.stringContaining('230002') })]);
  });

  it('群已是不许响应的外部群：不发结果，私信一次后收口；过程卡收尾也不带正文', async () => {
    const h = setup(async () => ({ messageId: 'om_final' }), { progress_frozen: false, card_message_id: 'om_process' });
    h.service.update.mockResolvedValue({ messageId: 'om_process' });
    const notifyWithheld = vi.fn(async () => {});
    const input = { ...h.input, externalDenied: async () => true, notifyWithheld };
    for (let round = 0; round < 3; round++) expect(await performLarkCardReconcile(input)).toBe(0);
    expect(h.service.send).not.toHaveBeenCalled();
    expect(notifyWithheld).toHaveBeenCalledOnce();
    expect(h.persisted()).toMatchObject({ state: 'completed', final_delivery_state: 'failed', final_delivery_error: externalResultWithheldReason });
    expect(JSON.stringify(h.service.update.mock.calls)).not.toContain('结论正文');
  });

  it('私信暂时发不出去时按投递退避重试，一小时后停止，始终不改发进群里', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const h = setup(async () => ({ messageId: 'om_final' }));
      const notifyWithheld = vi.fn(async () => { throw unavailable(); });
      const input = { ...h.input, externalDenied: async () => true, notifyWithheld };
      expect(await performLarkCardReconcile(input)).toBe(1);
      expect(h.persisted()).toMatchObject({ final_delivery_attempts: 1, final_delivery_error: expect.stringContaining('503') });
      // 退避期内不再试。
      expect(await performLarkCardReconcile(input)).toBe(1);
      expect(notifyWithheld).toHaveBeenCalledOnce();
      vi.setSystemTime(h.persisted().final_delivery_retry_at! + 1);
      expect(await performLarkCardReconcile(input)).toBe(1);
      expect(notifyWithheld).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 61 * 60_000);
      expect(await performLarkCardReconcile(input)).toBe(0);
      expect(h.persisted()).toMatchObject({ final_delivery_state: 'failed' });
      expect(await performLarkCardReconcile(input)).toBe(0);
      expect(h.service.send).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each([[true, 0], [false, 1]])('结果早已送达、过程卡还没收尾：外部群不许响应=%s 时改群里的过程卡 %i 次', async (denied, updates) => {
    const h = setup(async () => ({ messageId: 'om_final' }), { state: 'completed', final_delivery_state: 'delivered', final_message_id: 'om_final', progress_frozen: false, card_message_id: 'om_process' });
    h.service.update.mockResolvedValue({ messageId: 'om_process' });
    for (let round = 0; round < 2; round++) expect(await performLarkCardReconcile({ ...h.input, externalDenied: async () => denied })).toBe(0);
    expect(h.service.update).toHaveBeenCalledTimes(updates);
  });

  it('不是被拒的外部群时照常补发，只发一次', async () => {
    const h = setup(async () => ({ messageId: 'om_final' }));
    const input = { ...h.input, externalDenied: async () => false, notifyWithheld: vi.fn(async () => {}) };
    for (let round = 0; round < 2; round++) expect(await performLarkCardReconcile(input)).toBe(0);
    expect(h.service.send).toHaveBeenCalledOnce();
    expect(input.notifyWithheld).not.toHaveBeenCalled();
  });

  it('backs a transient failure off per mapping, then clears the retry state once delivered', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let failing = true;
      const h = setup(async () => { if (failing) throw unavailable(); return { messageId: 'om_final' }; });
      expect(await performLarkCardReconcile(h.input)).toBe(1);
      const first = h.persisted();
      expect(first).toMatchObject({ final_delivery_attempts: 1, final_delivery_error: expect.stringContaining('503'), final_delivery_first_failed_at: Date.now() });
      expect(first.final_delivery_state).toBeUndefined();
      const firstDelay = first.final_delivery_retry_at! - Date.now();
      expect(firstDelay).toBeGreaterThan(0);
      // 退避期内：仍算未解决（对账循环继续），但不再打平台。
      expect(await performLarkCardReconcile(h.input)).toBe(1);
      expect(h.service.send).toHaveBeenCalledOnce();
      vi.setSystemTime(first.final_delivery_retry_at! + 1);
      expect(await performLarkCardReconcile(h.input)).toBe(1);
      expect(h.service.send).toHaveBeenCalledTimes(2);
      const second = h.persisted();
      expect(second.final_delivery_attempts).toBe(2);
      expect(second.final_delivery_first_failed_at).toBe(first.final_delivery_first_failed_at);
      expect(second.final_delivery_retry_at! - Date.now()).toBeGreaterThan(firstDelay);
      expect(larkResultDeliveryIssues(h.cardMappings.mappings)).toEqual([expect.objectContaining({ state: 'retrying', attempts: 2 })]);
      failing = false;
      vi.setSystemTime(second.final_delivery_retry_at! + 1);
      expect(await performLarkCardReconcile(h.input)).toBe(0);
      const delivered = h.persisted();
      expect(delivered).toMatchObject({ final_delivery_state: 'delivered', final_message_id: 'om_final' });
      for (const key of ['final_delivery_attempts', 'final_delivery_retry_at', 'final_delivery_error', 'final_delivery_first_failed_at']) expect(delivered).not.toHaveProperty(key);
      expect(larkResultDeliveryIssues(h.cardMappings.mappings)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('取消人解析结果在瞬时发送失败重试间冻结（解析成功=%s）', async resolved => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let failing = true;
      const h = setup(async () => { if (failing) throw unavailable(); return { messageId: 'om_final' }; }, {},
        { status: 'interrupted', interruptedByActor: 'ou_bob' });
      h.service.getContactUser.mockImplementation(async () => {
        if (!resolved) throw Object.assign(new Error('contact permission denied'), { code: 41050 });
        return { openId: 'ou_bob', name: 'Bob' };
      });
      expect(await performLarkCardReconcile(h.input)).toBe(1);
      expect(h.service.getContactUser).toHaveBeenCalledOnce();
      const first = h.persisted();
      expect(first.final_card_input?.statusLabel).toBe(resolved ? '由 Bob 取消' : undefined);
      failing = false;
      vi.setSystemTime(first.final_delivery_retry_at! + 1);
      expect(await performLarkCardReconcile(h.input)).toBe(0);
      expect(h.service.getContactUser).toHaveBeenCalledOnce();
      expect(h.service.send).toHaveBeenCalledTimes(2);
      expect(h.service.send.mock.calls.at(-1)![0].statusLabel).toBe(resolved ? '由 Bob 取消' : undefined);
    } finally { vi.useRealTimers(); }
  });

  it('stops retrying once transient failures outlast the one-hour UUID dedupe window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const h = setup(async () => { throw unavailable(); });
      const firstFailedAt = Date.now();
      expect(await performLarkCardReconcile(h.input)).toBe(1);
      // 59 分钟时仍在窗口内，照常按退避重试。
      vi.setSystemTime(firstFailedAt + 59 * 60_000);
      expect(await performLarkCardReconcile(h.input)).toBe(1);
      expect(h.service.send).toHaveBeenCalledTimes(2);
      expect(h.persisted()).toMatchObject({ final_delivery_attempts: 2, final_delivery_first_failed_at: firstFailedAt });
      expect(h.persisted().final_delivery_state).toBeUndefined();
      // 过了 1 小时：不再打平台，停在失败终态，任务结果不变。
      vi.setSystemTime(firstFailedAt + 60 * 60_000 + 1);
      expect(await performLarkCardReconcile(h.input)).toBe(0);
      expect(h.service.send).toHaveBeenCalledTimes(2);
      const failed = h.persisted();
      expect(failed).toMatchObject({ state: 'completed', final_delivery_state: 'failed',
        final_delivery_error: '自动重试超过 1 小时仍未确认送达，已停止自动重试；结果可能已送达，也可能没有' });
      for (const key of ['final_delivery_attempts', 'final_delivery_retry_at', 'final_delivery_first_failed_at']) expect(failed).not.toHaveProperty(key);
      expect(larkResultDeliveryIssues(h.cardMappings.mappings)).toEqual([expect.objectContaining({ state: 'failed', error: failed.final_delivery_error })]);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect(await performLarkCardReconcile(h.input)).toBe(0);
      expect(h.service.send).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('caps the per-mapping backoff', async () => {
    const h = setup(async () => { throw unavailable(); }, { final_delivery_attempts: 30, final_delivery_retry_at: Date.now() - 1 } as any);
    expect(await performLarkCardReconcile(h.input)).toBe(1);
    expect(h.persisted().final_delivery_attempts).toBe(31);
    expect(h.persisted().final_delivery_retry_at! - Date.now()).toBeLessThanOrEqual(5 * 60_000);
  });
});


describe('Agent badge reconciliation', () => {
  it('uses the actual session Agent when reconciling a weighted session', async () => {
    const mapping = createMapping('map-weighted', 'msg-weighted', 'ses-weighted', { runtime_task_id: 'task-weighted', state: 'running' });
    const service = { update: vi.fn(async () => ({ messageId: 'om_card' })), send: vi.fn(async (_input: any) => ({ messageId: 'om_result' })) };
    await performLarkCardReconcile({ config: { ...config, showAgentName: true, defaultAgentWeights: [{ agentId: 'ccflash', weight: 100 }] }, channel: mapping.channel, cardMappings: createMemoryChannelMappingRepo([mapping]),
      runtime: { getSession: async () => ({ agentId: 'ccflash' }), listAgents: async () => [{ id: 'codex', name: 'Codex' }, { id: 'ccflash', name: 'CCFlash' }], getTasks: async () => [{ id: 'task-weighted', sessionId: mapping.sessionId, prompt: 'task', status: 'completed', createdAt: mapping.createdAt, updatedAt: mapping.createdAt }], getEvents: async () => [{ id: 'event', type: 'text', data: { text: '完成' } }] } as any,
      service: service as any, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    expect(service.send).toHaveBeenCalledWith(expect.objectContaining({ showAgentName: true, agentName: 'CCFlash' }));
    expect(service.update).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'CCFlash' }));
  });

  it.each([false, true])('restores badge preference %s on a recovered result', async showAgentName => {
    const mapping = createMapping('map-badge', 'msg-badge', 'ses-badge', { runtime_task_id: 'task-badge', state: 'running' });
    const cardMappings = createMemoryChannelMappingRepo([mapping]);
    const service = { update: vi.fn(async () => ({ messageId: 'om_card_msg-badge' })), send: vi.fn(async (_input: any) => ({ messageId: 'om_result' })) };
    await performLarkCardReconcile({ config: { ...config, showAgentName }, channel: mapping.channel, cardMappings,
      runtime: { listAgents: async () => [{ id: 'codex', name: 'CCFlash (Claude Code / CPA)' }], getTasks: async () => [{ id: 'task-badge', sessionId: 'ses-badge', prompt: 'task', status: 'completed', createdAt: mapping.createdAt, updatedAt: mapping.createdAt }], getEvents: async () => [{ id: 'event', type: 'text', data: { text: '完成' } }] } as any,
      service: service as any, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
    expect(service.send).toHaveBeenCalledOnce();
    expect(service.send.mock.calls[0]![0]).toMatchObject({ showAgentName, agentName: 'CCFlash (Claude Code / CPA)' });
  });
});

describe('已结算的结果未知卡收敛与按需扫描', () => {
  const unknownTask = (id: string, status = 'reconcile_required') => ({ id, sessionId: 'session', status, prompt: 'prompt',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }) as TaskRecord;
  const quietLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  it.each([true, false])('a settled unknown card converges after one repaint (process card frozen: %s)', async frozen => {
    const task = unknownTask('unknown-task');
    const mapping = createMapping('unknown-map', 'om_unknown', 'session', { runtime_task_id: task.id, state: 'reconcile_required', ...(frozen ? { progress_frozen: true } : {}) });
    const recovery = { status: 'reconcile_required', blockers: [] as Array<{ code: string }>, resolvedUnknown: true };
    const runtime = { getTasks: vi.fn(async () => [task]), getEvents: vi.fn(async () => []), getTaskRecovery: vi.fn(async () => recovery) };
    const service = { send: vi.fn(), reply: vi.fn(), update: vi.fn(async () => ({ messageId: 'om_card_om_unknown' })) };
    const input = { runtime: runtime as any, service: service as any, cardMappings: createMemoryChannelMappingRepo([mapping]) as any,
      log: quietLog(), config, channel: 'lark-card:cli_test' };
    expect(await performLarkCardReconcile(input)).toBe(0);
    expect(await performLarkCardReconcile(input)).toBe(0);
    expect(service.update).toHaveBeenCalledTimes(frozen ? 0 : 1);
    if (!frozen) expect(service.update.mock.calls[0]![0]).toMatchObject({ statusLabel: '已核对，结果未确认' });
    expect(service.send).not.toHaveBeenCalled();
    recovery.resolvedUnknown = false;
    expect(await performLarkCardReconcile(input)).toBeGreaterThan(0);
  });

  it('keeps a settled unknown card pending while its repaint fails transiently', async () => {
    const task = unknownTask('unknown-task');
    const mapping = createMapping('unknown-map', 'om_unknown', 'session', { runtime_task_id: task.id, state: 'reconcile_required' });
    const runtime = { getTasks: vi.fn(async () => [task]), getEvents: vi.fn(async () => []),
      getTaskRecovery: vi.fn(async () => ({ status: 'reconcile_required', blockers: [], resolvedUnknown: true })) };
    const service = { send: vi.fn(), update: vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({ messageId: 'om_card_om_unknown' }) };
    const input = { runtime: runtime as any, service: service as any, cardMappings: createMemoryChannelMappingRepo([mapping]) as any,
      log: quietLog(), config, channel: 'lark-card:cli_test' };
    expect(await performLarkCardReconcile(input)).toBe(1);
    expect(await performLarkCardReconcile(input)).toBe(0);
  });

  it('reads only the listed mappings and reports which stayed pending and whether they wait on a live task', async () => {
    const done = createMapping('done-map', 'om_done', 'session', { state: 'completed', final_delivery_state: 'delivered', final_message_id: 'om_final', progress_frozen: true });
    const stuck = createMapping('stuck-map', 'om_stuck', 'session', { runtime_task_id: 'stuck', state: 'reconcile_required', progress_frozen: true });
    const queued = createMapping('queued-map', 'om_queued', 'session', { runtime_task_id: 'queued', state: 'queued', progress_frozen: true });
    const tasks = [unknownTask('stuck'), unknownTask('queued', 'queued')];
    const runtime = { getTasks: vi.fn(async () => tasks), getEvents: vi.fn(async () => []),
      getTaskRecovery: vi.fn(async (_sessionId: string, id: string) => ({ status: id === 'queued' ? 'queued' : 'reconcile_required', blockers: [], resolvedUnknown: false })) };
    const repo = createMemoryChannelMappingRepo([done, stuck, queued]);
    const input = { runtime: runtime as any, service: { send: vi.fn(), update: vi.fn(), reply: vi.fn() } as any, cardMappings: repo as any,
      log: quietLog(), config, channel: 'lark-card:cli_test' };
    const pending = new Map<string, boolean>();
    expect(await performLarkCardReconcile({ ...input, pending })).toBeGreaterThan(0);
    expect([...pending]).toEqual([['om_stuck', false], ['om_queued', true]]);
    repo.list.mockClear(); repo.get.mockClear();
    const next = new Map<string, boolean>();
    expect(await performLarkCardReconcile({ ...input, only: new Set(['om_stuck', 'om_gone']), pending: next })).toBeGreaterThan(0);
    expect(repo.list).not.toHaveBeenCalled();
    expect(repo.get.mock.calls.slice(0, 2)).toEqual([['lark-card:cli_test', 'om_stuck'], ['lark-card:cli_test', 'om_gone']]);
    expect([...next]).toEqual([['om_stuck', false]]);
  });
});

it.each(['exact', 'missing', 'legacy'] as const)('only uses the exact task ID to resolve same-prompt tasks, case %s', async mode => {
  const startedAt = Date.now() - 3_600_000;
  const original: TaskRecord = { id: 'original', sessionId: 'audit-session', prompt: '同一句请求',
    status: 'running', createdAt: new Date(startedAt).toISOString(), updatedAt: new Date(startedAt).toISOString() };
  const later = { ...original, id: 'later', createdAt: new Date(startedAt + 1_800_000).toISOString() };
  const mapping = createMapping('audit', 'original-message', original.sessionId, {
    ...(mode !== 'legacy' ? { runtime_task_id: original.id } : {}),
    prompt: original.prompt, turn: 1, started_at: startedAt, progress_frozen: true
  });
  const cardMappings = createMemoryChannelMappingRepo([mapping]);
  const runtime = { getTasks: async () => mode === 'missing' ? [later] : [original, later], getEvents: async () => [] };
  const warn = vi.fn();
  const input = { runtime: runtime as any, service: {} as any, cardMappings, config, channel: mapping.channel,
    log: { info: vi.fn(), warn, error: vi.fn() }, missingTaskWarnings: new Set<string>() };
  await performLarkCardReconcile(input);
  if (mode !== 'exact') {
    expect(await performLarkCardReconcile(input)).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
  }
  expect(JSON.parse(cardMappings.mappings[0]!.extra!).runtime_task_id).toBe(mode === 'legacy' ? undefined : original.id);
});
