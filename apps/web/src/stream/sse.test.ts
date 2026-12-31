import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockEvent, Session } from '../api';
import { Backoff, SessionStream, applyStatusEvent, nextBackoffDelay, type StreamStatus } from './sse';
import { MockEventSource } from './mock-event-source';

const makeEvent = (sequence: number, type = 'text', data: unknown = {}): DockEvent => ({ id: `e${sequence}`, sequence, type, timestamp: '', data });
const makeSession = (overrides: Partial<Session> = {}): Session => ({ id: 's1', agentId: 'a1', state: 'idle', cwd: '/tmp', runId: 'r1', createdAt: '', updatedAt: '', ...overrides });

describe('nextBackoffDelay', () => {
  it('按 1000 * 2^attempt 增长并封顶 5000', () => {
    expect(nextBackoffDelay(0)).toBe(1000);
    expect(nextBackoffDelay(1)).toBe(2000);
    expect(nextBackoffDelay(2)).toBe(4000);
    expect(nextBackoffDelay(3)).toBe(5000);
    expect(nextBackoffDelay(6)).toBe(5000);
  });

  it('支持自定义 base / max', () => {
    expect(nextBackoffDelay(2, 500, 5000)).toBe(2000);
    expect(nextBackoffDelay(10, 500, 5000)).toBe(5000);
  });
});

describe('Backoff', () => {
  it('next 序列递增、attempt 同步增长、reset 归零', () => {
    const backoff = new Backoff();
    expect(backoff.attempt).toBe(0);
    expect(backoff.next()).toBe(1000);
    expect(backoff.attempt).toBe(1);
    expect(backoff.next()).toBe(2000);
    expect(backoff.next()).toBe(4000);
    expect(backoff.attempt).toBe(3);
    backoff.reset();
    expect(backoff.attempt).toBe(0);
    expect(backoff.next()).toBe(1000);
  });

  it('支持自定义 base / max 并封顶', () => {
    const backoff = new Backoff(500, 5000);
    expect(backoff.next()).toBe(500);
    expect(backoff.next()).toBe(1000);
    expect(backoff.next()).toBe(2000);
    expect(backoff.next()).toBe(4000);
    expect(backoff.next()).toBe(5000);
  });
});

describe('applyStatusEvent', () => {
  it('合法 state → 更新 state，保留其它字段', () => {
    const result = applyStatusEvent(makeSession({ model: 'gpt-x' }), makeEvent(1, 'status', { state: 'thinking' }));
    expect(result.state).toBe('thinking');
    expect(result.model).toBe('gpt-x');
  });

  it('model 为 string → 覆盖', () => {
    const result = applyStatusEvent(makeSession({ model: 'gpt-x' }), makeEvent(1, 'status', { state: 'idle', model: 'gpt-y' }));
    expect(result.model).toBe('gpt-y');
  });

  it('status 事件同步推进 updatedAt，供工作区最近活动排序', () => {
    const status = { ...makeEvent(1, 'status', { state: 'thinking' }), timestamp: '2026-08-30T08:00:00.000Z' };
    expect(applyStatusEvent(makeSession({ updatedAt: 'old' }), status).updatedAt).toBe(status.timestamp);
  });

  it('model 为非 string → 不覆盖', () => {
    const result = applyStatusEvent(makeSession({ model: 'gpt-x' }), makeEvent(1, 'status', { state: 'idle', model: 42 }));
    expect(result.model).toBe('gpt-x');
  });

  it('reasoningEffort 为 string → 覆盖', () => {
    const result = applyStatusEvent(makeSession(), makeEvent(1, 'status', { state: 'idle', reasoningEffort: 'high' }));
    expect(result.reasoningEffort).toBe('high');
  });

  it('非 status 事件 → 原样返回（同一引用）', () => {
    const original = makeSession();
    expect(applyStatusEvent(original, makeEvent(1, 'text', { state: 'thinking' }))).toBe(original);
  });

  it('不认识的 state → 原样返回（同一引用）', () => {
    const original = makeSession();
    expect(applyStatusEvent(original, makeEvent(1, 'status', { state: 'bogus' }))).toBe(original);
  });

  it.each(['constructor', 'toString', '__proto__'])('忽略原型属性 state %s', state => {
    const original = makeSession();
    expect(applyStatusEvent(original, makeEvent(1, 'status', { state }))).toBe(original);
  });
});

describe('SessionStream', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('EventSource', MockEventSource);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const makeStream = (overrides: { getAfter?: () => number; onEvent?: (event: DockEvent) => void } = {}) => {
    const statuses: StreamStatus[] = [];
    const events: DockEvent[] = [];
    const stream = new SessionStream({
      sessionId: 's1',
      getAfter: overrides.getAfter ?? (() => 7),
      onEvent: overrides.onEvent ?? (event => events.push(event)),
      onStatus: status => statuses.push(status)
    });
    return { stream, statuses, events };
  };

  it('首次连接 URL 含 after，onopen 后状态变 open 并收到事件', () => {
    const { stream, statuses, events } = makeStream();
    stream.start();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].url).toBe('/api/sessions/s1/stream?after=7');
    MockEventSource.instances[0].open();
    expect(statuses).toEqual(['open']);
    MockEventSource.instances[0].emit('text', JSON.stringify(makeEvent(8)));
    expect(events).toEqual([makeEvent(8)]);
    stream.close();
  });

  it('忽略无法解析的帧', () => {
    const { stream, events } = makeStream();
    stream.start();
    MockEventSource.instances[0].emit('text', 'not-json');
    MockEventSource.instances[0].emit('text', '');
    expect(events).toHaveLength(0);
    stream.close();
  });

  it('接收业务 error 和紧随其后的输出，不触发断线重连', () => {
    const { stream, statuses, events } = makeStream();
    stream.start();
    const source = MockEventSource.instances[0]!;
    source.open();
    const frames = [makeEvent(8), makeEvent(9, 'error', { message: '执行失败' }), makeEvent(10)];
    source.emit('text', frames[0]!);
    source.onerror?.(new MessageEvent('error', { data: JSON.stringify(frames[1]) }));
    source.emit('error', frames[1]!);
    source.emit('text', frames[2]!);
    expect(events).toEqual(frames);
    expect(statuses).toEqual(['open']);
    expect(source.closed).toBe(false);
    stream.close();
  });

  it('onerror 后状态 reconnecting，退避 1000ms 后重连', () => {
    const { stream, statuses } = makeStream();
    stream.start();
    const first = MockEventSource.instances[0];
    first.fail();
    expect(first.closed).toBe(true);
    expect(statuses).toEqual(['reconnecting']);
    expect(MockEventSource.instances).toHaveLength(1);
    vi.advanceTimersByTime(999);
    expect(MockEventSource.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(MockEventSource.instances).toHaveLength(2);
    expect(MockEventSource.instances[1].url).toBe('/api/sessions/s1/stream?after=7');
    stream.close();
  });

  it('连续断线退避递增（1000 → 2000 → 4000），重连成功后 reset', () => {
    const { stream } = makeStream();
    stream.start();
    MockEventSource.instances[0].fail();
    vi.advanceTimersByTime(1000);
    expect(MockEventSource.instances).toHaveLength(2);
    MockEventSource.instances[1].fail();
    vi.advanceTimersByTime(1999);
    expect(MockEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(MockEventSource.instances).toHaveLength(3);
    MockEventSource.instances[2].fail();
    vi.advanceTimersByTime(4000);
    expect(MockEventSource.instances).toHaveLength(4);
    // 重连成功 → 退避归零，下一次断线仍从 1000ms 起
    MockEventSource.instances[3].open();
    MockEventSource.instances[3].fail();
    vi.advanceTimersByTime(1000);
    expect(MockEventSource.instances).toHaveLength(5);
    stream.close();
  });

  it('重连时重新计算 after', () => {
    let after = 7;
    const { stream } = makeStream({ getAfter: () => after });
    stream.start();
    after = 42;
    MockEventSource.instances[0].fail();
    vi.advanceTimersByTime(1000);
    expect(MockEventSource.instances[1].url).toBe('/api/sessions/s1/stream?after=42');
    stream.close();
  });

  it('close 后不再重连', () => {
    const { stream } = makeStream();
    stream.start();
    MockEventSource.instances[0].fail();
    stream.close();
    vi.advanceTimersByTime(60_000);
    expect(MockEventSource.instances).toHaveLength(1);
  });
});
