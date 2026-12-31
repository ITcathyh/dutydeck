import { describe, expect, it, vi } from 'vitest';
import '../../../tests/support/wait-for-defaults.js';
import {
  RelayAskBroker,
  RelayCapabilityRegistry,
  RelayError,
  RelayService,
  loadOrCreateRelaySigningSecret,
  relayAskMaxChoices,
  relayCommandEnvKey,
  relaySigningSecretConfigKey,
  relayTokenEnvKey,
  relayUrlEnvKey,
  type RelayEventPublisher,
  type RelaySessionSnapshot
} from './index.js';

const liveSession = (id: string): RelaySessionSnapshot => ({ id, state: 'idle' });

function sessionLookup(sessions: Record<string, RelaySessionSnapshot | undefined>) {
  return { async get(id: string) { return sessions[id]; } };
}

function recordingPublisher() {
  const published: Array<{ sessionId: string; kind: string; text: string; askId?: string }> = [];
  const publisher: RelayEventPublisher = {
    async publish(sessionId, input) { published.push({ sessionId, ...input }); }
  };
  return { published, publisher };
}

const bearer = (token: string) => `Bearer ${token}`;

describe('relay capability', () => {
  it('mints a token that decodes back to its own session and rejects other sessions', async () => {
    const sessions = sessionLookup({ ses_a: liveSession('ses_a'), ses_b: liveSession('ses_b') });
    const registry = new RelayCapabilityRegistry(sessions, 'http://127.0.0.1:4310', 'secret');

    const tokenA = registry.tokenFor('ses_a');
    expect((await registry.resolve(tokenA)).sessionId).toBe('ses_a');

    // 关键回归：拿 A 的 token 去操作 B 必须被拒，否则一个会话能冒充另一个
    await expect(registry.resolve(tokenA, 'ses_b')).rejects.toMatchObject({ code: 'RELAY_UNAUTHORIZED', statusCode: 401 });
    // 反过来 B 的 token 解出的也只能是 B，绝不能是调用方自报的 A
    expect((await registry.resolve(registry.tokenFor('ses_b'), 'ses_b')).sessionId).toBe('ses_b');
  });

  it('rejects a missing token, a forged signature, and a tampered session id', async () => {
    const sessions = sessionLookup({ ses_a: liveSession('ses_a'), ses_evil: liveSession('ses_evil') });
    const registry = new RelayCapabilityRegistry(sessions, 'http://127.0.0.1:4310', 'secret');

    await expect(registry.resolve(undefined)).rejects.toMatchObject({ code: 'RELAY_CONTEXT_REQUIRED', statusCode: 401 });
    await expect(registry.resolve('   ')).rejects.toMatchObject({ code: 'RELAY_CONTEXT_REQUIRED' });
    await expect(registry.resolve('garbage')).rejects.toMatchObject({ code: 'RELAY_UNAUTHORIZED' });

    // 换掉 payload 段但保留别人的签名段：签名必须重算失败
    const [, , digest] = registry.tokenFor('ses_a').split('.');
    const forged = `v1.${Buffer.from('ses_evil', 'utf8').toString('base64url')}.${digest}`;
    await expect(registry.resolve(forged)).rejects.toMatchObject({ code: 'RELAY_UNAUTHORIZED' });

    // 另一个 secret 签出来的 token 不能在本实例通过
    const other = new RelayCapabilityRegistry(sessions, 'http://127.0.0.1:4310', 'other-secret');
    await expect(registry.resolve(other.tokenFor('ses_a'))).rejects.toMatchObject({ code: 'RELAY_UNAUTHORIZED' });
  });

  it('rejects tokens for sessions that ended, were archived, or never existed', async () => {
    const sessions = sessionLookup({
      ses_stopped: { id: 'ses_stopped', state: 'stopped' },
      ses_failed: { id: 'ses_failed', state: 'failed' },
      ses_archived: { id: 'ses_archived', state: 'idle', archivedAt: new Date().toISOString() }
    });
    const registry = new RelayCapabilityRegistry(sessions, 'http://127.0.0.1:4310', 'secret');
    for (const id of ['ses_stopped', 'ses_failed', 'ses_archived', 'ses_missing']) {
      await expect(registry.resolve(registry.tokenFor(id))).rejects.toMatchObject({ code: 'RELAY_SESSION_ENDED', statusCode: 401 });
    }
  });

  it('injects relay env for ANY session — the M3 gap versus lark group tools', () => {
    const registry = new RelayCapabilityRegistry(sessionLookup({}), 'http://127.0.0.1:4310/', 'secret', "'node' '/abs/cli.js'");
    const env = registry.environmentFor('ses_web');
    // 该会话没有任何飞书绑定，仍然拿到完整回传凭证
    expect(env[relayUrlEnvKey]).toBe('http://127.0.0.1:4310/api/relay');
    expect(env[relayTokenEnvKey]).toBe(registry.tokenFor('ses_web'));
    expect(env[relayCommandEnvKey]).toBe("'node' '/abs/cli.js'");
    // 键名必须是小写 snake_case（ACPX 持久化键名约束）
    for (const key of Object.keys(env)) expect(key).toBe(key.toLowerCase());
  });

  it('is deterministic across restarts so a long-lived child keeps working', async () => {
    const store = new Map<string, string>();
    const fakeStore = {
      async get(key: string) { return store.get(key); },
      async set(key: string, value: string) { store.set(key, value); }
    };
    const first = await loadOrCreateRelaySigningSecret(fakeStore);
    const second = await loadOrCreateRelaySigningSecret(fakeStore);
    expect(second).toBe(first);
    expect(store.get(relaySigningSecretConfigKey)).toBe(first);

    // 同一 secret 重建 registry（模拟 daemon 重启）后，旧 token 仍然有效
    const sessions = sessionLookup({ ses_a: liveSession('ses_a') });
    const before = new RelayCapabilityRegistry(sessions, 'http://x', first).tokenFor('ses_a');
    const after = new RelayCapabilityRegistry(sessions, 'http://x', second);
    expect((await after.resolve(before)).sessionId).toBe('ses_a');
  });
});

describe('relay send', () => {
  it('publishes into the session event stream under the token-derived session', async () => {
    const { published, publisher } = recordingPublisher();
    const sessions = sessionLookup({ ses_a: liveSession('ses_a') });
    const registry = new RelayCapabilityRegistry(sessions, 'http://x', 'secret');
    const service = new RelayService(registry, publisher, new RelayAskBroker(publisher));

    const result = await service.send(bearer(registry.tokenFor('ses_a')), 'ses_a', { text: '  进度过半  ' });
    expect(result).toMatchObject({ ok: true, sessionId: 'ses_a', delivered: true });
    expect(published).toEqual([{ sessionId: 'ses_a', kind: 'send', text: '进度过半' }]);
  });

  it('refuses empty text and text past the length cap, and never publishes them', async () => {
    const { published, publisher } = recordingPublisher();
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, new RelayAskBroker(publisher));
    const auth = bearer(registry.tokenFor('ses_a'));

    await expect(service.send(auth, 'ses_a', { text: '   ' })).rejects.toMatchObject({ code: 'RELAY_MESSAGE_REQUIRED', statusCode: 400 });
    await expect(service.send(auth, 'ses_a', { text: 'x'.repeat(32_001) })).rejects.toMatchObject({ statusCode: 413 });
    expect(published).toEqual([]);
  });

  it('does not publish when the caller is unauthorized', async () => {
    const { published, publisher } = recordingPublisher();
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a'), ses_b: liveSession('ses_b') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, new RelayAskBroker(publisher));

    await expect(service.send(undefined, 'ses_a', { text: 'hi' })).rejects.toBeInstanceOf(RelayError);
    await expect(service.send(bearer(registry.tokenFor('ses_b')), 'ses_a', { text: 'hi' })).rejects.toMatchObject({ code: 'RELAY_UNAUTHORIZED' });
    expect(published).toEqual([]);
  });
});

describe('relay ask', () => {
  it.each([
    ['requiredContract', { question: 'q', requiredContract: 'approval' }, 'RELAY_INVALID_ASK'],
    ['approvers', { question: 'q', approvers: ['owner'] }, 'RELAY_INVALID_ASK'],
    ['null body', null, 'RELAY_INVALID_ASK'],
    ['array body', [], 'RELAY_INVALID_ASK'],
    ['string body', 'q', 'RELAY_INVALID_ASK'],
    ['number body', 123, 'RELAY_INVALID_ASK'],
    ['undefined body', undefined, 'RELAY_INVALID_ASK'],
    ['number question', { question: 123 }, 'RELAY_QUESTION_REQUIRED'],
    ['null question', { question: null }, 'RELAY_QUESTION_REQUIRED'],
    ['object question', { question: {} }, 'RELAY_QUESTION_REQUIRED'],
    ['string multiple', { question: 'q', multiple: 'true' }, 'RELAY_INVALID_MULTIPLE'],
    ['number multiple', { question: 'q', multiple: 1 }, 'RELAY_INVALID_MULTIPLE'],
    ['null multiple', { question: 'q', multiple: null }, 'RELAY_INVALID_MULTIPLE'],
    ['string timeout', { question: 'q', timeoutMs: '1000' }, 'RELAY_INVALID_TIMEOUT'],
    ['null timeout', { question: 'q', timeoutMs: null }, 'RELAY_INVALID_TIMEOUT'],
    ['boolean timeout', { question: 'q', timeoutMs: true }, 'RELAY_INVALID_TIMEOUT']
  ])('rejects %s before registering or publishing', async (_name, input, code) => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, broker);
    const outcome = service.ask(bearer(registry.tokenFor('ses_a')), 'ses_a', input as any).then(
      value => ({ value }), error => ({ error })
    );
    // Let the real async capability resolution and broker registration run.
    await new Promise(resolve => setImmediate(resolve));
    try {
      expect(broker.listPending()).toEqual([]);
      expect(published).toEqual([]);
      expect(await outcome).toMatchObject({ error: { code, statusCode: 400 } });
    } finally {
      broker.close();
      await outcome;
    }
  });

  it('authenticates invalid ask bodies before validation', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a'), ses_b: liveSession('ses_b') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, broker);
    await expect(service.ask(undefined, 'ses_a', null as any)).rejects.toMatchObject({ code: 'RELAY_CONTEXT_REQUIRED', statusCode: 401 });
    await expect(service.ask(bearer(registry.tokenFor('ses_b')), 'ses_a', { question: 'q', approvers: [] } as any)).rejects.toMatchObject({ code: 'RELAY_UNAUTHORIZED', statusCode: 401 });
    expect(broker.listPending()).toEqual([]);
    expect(published).toEqual([]);
  });

  it('retains choices normalization for null, empty, and numeric values in single-choice asks', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, broker);
    const pending = service.ask(bearer(registry.tokenFor('ses_a')), 'ses_a', {
      question: '  选一个  ', multiple: false, timeoutMs: 1_000,
      choices: [{ label: ' a ', value: null }, { label: 'b', value: '' }, { label: 'c', value: 123 }]
    } as any);
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    const record = broker.listPending()[0]!;
    expect(record.question).toBe('选一个');
    expect(record.choices).toEqual([{ label: 'a' }, { label: 'b' }, { label: 'c', value: '123' }]);
    expect(JSON.stringify(record.choices)).toBe('[{"label":"a"},{"label":"b"},{"label":"c","value":"123"}]');
    expect(record.multiple).toBeUndefined();
    expect(published[0]).toMatchObject({ choices: record.choices });
    await service.answer('ses_a', record.id, { answer: '123' });
    await expect(pending).resolves.toMatchObject({ status: 'answered', answer: '123' });
  });

  it('normalizes optional descriptions, treats blank ones as omitted, and bounds their length', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const description = '说'.repeat(1_000);
    const pending = broker.register({ sessionId: 'ses_a', question: '选一个', timeoutMs: 60_000, choices: [
      { label: '甲', description: `  ${description}  ` },
      { label: '乙', description: '   ' },
      { label: '丙', description: null },
      { label: '丁' }
    ] as any });
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    const record = broker.listPending()[0]!;
    expect(record.choices).toStrictEqual([
      { label: '甲', description }, { label: '乙' }, { label: '丙' }, { label: '丁' }
    ]);
    expect(published[0]).toMatchObject({ choices: record.choices });
    broker.cancelSession('ses_a');
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('rejects descriptions over 1000 characters', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const pending = broker.register({ sessionId: 'ses_a', question: 'q', timeoutMs: 60_000,
      choices: [{ label: 'x', description: 'y'.repeat(1_001) }] as any });
    const outcome = pending.then(value => ({ value }), error => ({ error }));
    await new Promise(resolve => setImmediate(resolve));
    broker.close();
    expect(await outcome).toMatchObject({ error: { code: 'RELAY_INVALID_CHOICES', statusCode: 400 } });
    expect(broker.listPending()).toHaveLength(0);
    expect(published).toEqual([]);
  });

  it('retains the question length and timeout limits at the service boundary', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, broker);
    const auth = bearer(registry.tokenFor('ses_a'));
    await expect(service.ask(auth, 'ses_a', { question: 'x'.repeat(32_001) })).rejects.toMatchObject({ code: 'RELAY_QUESTION_REQUIRED', statusCode: 413 });
    for (const timeoutMs of [0, 999, 3_600_001, 1.5, NaN, Infinity]) {
      await expect(service.ask(auth, 'ses_a', { question: 'q', timeoutMs })).rejects.toMatchObject({ code: 'RELAY_INVALID_TIMEOUT', statusCode: 400 });
    }
    expect(broker.listPending()).toEqual([]);
    expect(published).toEqual([]);
  });

  it('blocks until answered and returns the answer', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, broker);

    const pending = service.ask(bearer(registry.tokenFor('ses_a')), 'ses_a', { question: '要发布吗？' });
    let settled = false;
    void pending.then(() => { settled = true; });

    // 问题必须先进事件流，用户才看得见
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    expect(published[0]).toMatchObject({ sessionId: 'ses_a', kind: 'ask', text: '要发布吗？' });
    // 关键：此刻仍未 resolve —— 这就是「阻塞」
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    const askId = broker.listPending('ses_a')[0]!.id;
    await service.answer('ses_a', askId, { answer: '  发布  ' });
    await expect(pending).resolves.toMatchObject({ status: 'answered', answer: '发布', askId });
    // 回答也进事件流，用户在时间线里看得到自己答了什么
    expect(published[1]).toMatchObject({ sessionId: 'ses_a', kind: 'answer', text: '发布', askId });
    expect(broker.listPending('ses_a')).toHaveLength(0);
  });

  it('expires after the timeout instead of hanging forever', async () => {
    const { publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    vi.useFakeTimers();
    try {
      const pending = broker.register({ sessionId: 'ses_a', question: '在吗？', timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(999);
      expect(broker.listPending('ses_a')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      expect(outcome).toMatchObject({ status: 'expired' });
      expect(broker.listPending('ses_a')).toHaveLength(0);
      expect(broker.get(outcome.askId)).toMatchObject({ status: 'expired' });
    } finally { vi.useRealTimers(); }
  });

  it('wakes blocked asks when the session ends — never leaves the child hanging', async () => {
    const { publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const first = broker.register({ sessionId: 'ses_a', question: 'q1', timeoutMs: 60_000 });
    const second = broker.register({ sessionId: 'ses_a', question: 'q2', timeoutMs: 60_000 });
    const other = broker.register({ sessionId: 'ses_b', question: 'q3', timeoutMs: 60_000 });
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(3));

    broker.cancelSession('ses_a', '会话已停止');

    expect(await first).toMatchObject({ status: 'cancelled', reason: '会话已停止' });
    expect(await second).toMatchObject({ status: 'cancelled' });
    // 别的会话的提问不受影响
    expect(broker.listPending('ses_b')).toHaveLength(1);
    broker.close();
    expect(await other).toMatchObject({ status: 'cancelled' });
  });

  it('wakes blocked asks on shutdown', async () => {
    const { publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const pending = broker.register({ sessionId: 'ses_a', question: 'q', timeoutMs: 60_000 });
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    broker.close('Dutydeck 服务已关闭');
    expect(await pending).toMatchObject({ status: 'cancelled', reason: 'Dutydeck 服务已关闭' });
  });

  it('does not register the ask when publishing the question fails', async () => {
    const broker = new RelayAskBroker({
      async publish() { throw new Error('stream down'); }
    });
    await expect(broker.register({ sessionId: 'ses_a', question: 'q', timeoutMs: 60_000 })).rejects.toThrow('stream down');
    // 否则子进程会阻塞在一个用户根本看不见的问题上
    expect(broker.listPending('ses_a')).toHaveLength(0);
  });

  it('rejects answering an unknown, already-settled, or cross-session ask', async () => {
    const { publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const pending = broker.register({ sessionId: 'ses_a', question: 'q', timeoutMs: 60_000 });
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    const askId = broker.listPending('ses_a')[0]!.id;

    await expect(broker.answer('ask_missing', 'x')).rejects.toMatchObject({ code: 'RELAY_ASK_NOT_FOUND', statusCode: 404 });
    // 另一个会话不能替本会话回答
    await expect(broker.answer(askId, 'x', { sessionId: 'ses_b' })).rejects.toMatchObject({ code: 'RELAY_ASK_NOT_FOUND' });
    await expect(broker.answer(askId, '   ')).rejects.toMatchObject({ code: 'RELAY_ANSWER_REQUIRED', statusCode: 400 });

    await broker.answer(askId, '好');
    await pending;
    // 重复回答必须报 409，而不是静默成功
    await expect(broker.answer(askId, '再答一次')).rejects.toMatchObject({ code: 'RELAY_ASK_SETTLED', statusCode: 409 });
  });

  it('validates the timeout range and the question', async () => {
    const { publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    await expect(broker.register({ sessionId: 'ses_a', question: '  ' })).rejects.toMatchObject({ code: 'RELAY_QUESTION_REQUIRED' });
    for (const timeoutMs of [0, -1, 999, 3_600_001, 1.5]) {
      await expect(broker.register({ sessionId: 'ses_a', question: 'q', timeoutMs })).rejects.toMatchObject({ code: 'RELAY_INVALID_TIMEOUT' });
    }
  });

  it('passes normalized choices and multiple through the record, the ask event, and the terminal record', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, broker);

    const pending = service.ask(bearer(registry.tokenFor('ses_a')), 'ses_a', {
      question: '选哪个？', multiple: true,
      choices: [{ label: '  选项甲  ' }, { label: '选项乙', value: '  b  ' }, { label: '选项丙', value: '' }]
    });
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    const record = broker.listPending('ses_a')[0]!;
    expect(record.choices).toEqual([{ label: '选项甲' }, { label: '选项乙', value: 'b' }, { label: '选项丙' }]);
    expect(record.multiple).toBe(true);
    // ask 事件同步携带选项，消费方无需回查即可渲染结构化卡片
    expect(published[0]).toMatchObject({
      sessionId: 'ses_a', kind: 'ask', text: '选哪个？', multiple: true,
      choices: [{ label: '选项甲' }, { label: '选项乙', value: 'b' }, { label: '选项丙' }]
    });

    const askId = record.id;
    await service.answer('ses_a', askId, { answer: 'b' });
    await expect(pending).resolves.toMatchObject({ status: 'answered', answer: 'b', askId });
    // 终态历史记录保留选项，重启/对账后仍可辨认这是结构化提问
    expect(broker.get(askId)).toMatchObject({ status: 'answered', multiple: true, choices: record.choices });
  });

  it('omits choice keys for plain asks and ignores multiple without choices', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const pending = broker.register({ sessionId: 'ses_a', question: 'q', timeoutMs: 60_000, multiple: true });
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    expect(broker.listPending()[0]?.choices).toBeUndefined();
    expect(broker.listPending()[0]?.multiple).toBeUndefined();
    expect(published[0]).not.toHaveProperty('choices');
    expect(published[0]).not.toHaveProperty('multiple');
    broker.cancelSession('ses_a');
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('rejects choices:null at the service layer instead of silently dropping it', async () => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    const registry = new RelayCapabilityRegistry(sessionLookup({ ses_a: liveSession('ses_a') }), 'http://x', 'secret');
    const service = new RelayService(registry, publisher, broker);
    await expect(service.ask(bearer(registry.tokenFor('ses_a')), 'ses_a', { question: 'q', choices: null as unknown as any[] }))
      .rejects.toMatchObject({ code: 'RELAY_INVALID_CHOICES', statusCode: 400 });
    expect(broker.listPending()).toHaveLength(0);
    expect(published).toEqual([]);
  });

  it.each([
    ['空数组', []],
    ['超过上限', Array.from({ length: relayAskMaxChoices + 1 }, () => ({ label: 'x' }))],
    ['不是数组', 'nope'],
    ['元素不是对象', ['x']],
    ['label 为空白', [{ label: '  ' }]],
    ['label 超长', [{ label: 'x'.repeat(201) }]],
    ['value 超长', [{ label: 'x', value: 'y'.repeat(201) }]],
    ['label 重复', [{ label: 'x' }, { label: 'x' }]],
    ['空白 value 回退到重复的 label', [{ label: 'x', value: '  ' }, { label: 'y', value: 'x' }]],
    ['value 与另一项 label 相同', [{ label: 'x' }, { label: 'y', value: 'x' }]]
  ])('rejects malformed choices: %s', async (_name, choices) => {
    const { published, publisher } = recordingPublisher();
    const broker = new RelayAskBroker(publisher);
    await expect(broker.register({ sessionId: 'ses_a', question: 'q', timeoutMs: 60_000, choices: choices as any }))
      .rejects.toMatchObject({ code: 'RELAY_INVALID_CHOICES', statusCode: 400 });
    expect(broker.listPending()).toHaveLength(0);
    expect(published).toEqual([]);
  });
});
