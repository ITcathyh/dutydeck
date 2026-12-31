// 派活账本：主服务的队列和远端的去重记录直接对接，时钟由用例推进，只有远端执行任务是桩。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConfigRepository, NodeDispatchInput, TaskStatus } from '@dutydeck/shared';
import { NodeDispatchQueue } from './dispatches.js';
import { ResponseTooLarge, type NodeHub } from './hub.js';
import { NodeDispatchLedger } from './node-dispatches.js';
import type { NodeRegistry } from './registry.js';

const DAY = 24 * 60 * 60_000, nodeId = 'node-00000001', log = { warn: () => {} };
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-01-01T00:00:00.000Z') }); });
afterEach(() => { vi.useRealTimers(); });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const input = (id: string, prompt = 'fix it'): NodeDispatchInput => ({ id, agentId: 'fake', prompt, cwd: '/code' });
const memory = () => { const values = new Map<string, string>(); return { values, get: async (key: string) => values.get(key), set: async (key: string, value: string) => { values.set(key, value); } } satisfies ConfigRepository & { values: Map<string, string> }; };

/** 一台远端机器：库和执行过的任务一直都在，link 是它当前接入的身份。 */
function machine(config = memory()) {
  const tasks: Array<{ id: string; sessionId: string; key: string; prompt: string; status: TaskStatus }> = [];
  const state = { link: 'node-00000001', sessions: 0, forgotten: false };
  const ledger = new NodeDispatchLedger(config, {
    createSession: async () => ({ id: `s${++state.sessions}`, workspaceMode: 'shared' }) as any,
    send: async (sessionId, prompt, key) => {
      let task = tasks.find(item => item.sessionId === sessionId && item.key === key);
      if (!task) tasks.push(task = { id: `t${tasks.length + 1}`, sessionId, key, prompt, status: 'running' });
      return task.id;
    },
    taskStatus: async (_sessionId, taskId) => state.forgotten ? undefined : tasks.find(task => task.id === taskId)?.status
  }, () => state.link);
  return { config, tasks, state, ledger };
}
async function mainService(remote: ReturnType<typeof machine>, config = memory()) {
  const lookup = { status: 200, json: undefined as unknown }, lookups: string[] = [];
  const hub = { isOnline: () => true, dispatch: async (_id: string, body: any) => remote.ledger.dispatch(structuredClone(body)),
    request: async (_id: string, _method: string, path: string) => { lookups.push(path); return { status: lookup.status, json: lookup.json ?? remote.tasks.filter(task => path.includes(`/${task.sessionId}/`)) }; } };
  const queue = await NodeDispatchQueue.load(config, { find: (id: string) => ({ id, name: 'laptop' }) } as unknown as NodeRegistry, hub as unknown as NodeHub, log);
  /** 一次心跳：问还没结束的，按回答更新。 */
  const sync = async () => { const asked = queue.unsettled(nodeId); await queue.synced(nodeId, await remote.ledger.outcomes(asked), asked); return asked; };
  return { config, queue, hub, sync, lookup, lookups, submit: (value: NodeDispatchInput) => queue.create(nodeId, value, false) };
}

it('never runs a dispatch id again after its details were cleaned up, and still says how it ended', async () => {
  const remote = machine(), main = await mainService(remote);
  expect(await main.submit(input('dispatch-1', 'secret goal'))).toMatchObject({ state: 'accepted', taskId: 't1' });
  remote.tasks[0]!.status = 'completed';
  await main.sync();
  later(31 * DAY);
  await main.submit(input('dispatch-2'));
  expect(main.queue.list().map(item => item.id)).toEqual(['dispatch-2']);
  expect([...main.config.values.values()].join('\n')).not.toContain('secret goal');
  expect(await main.submit(input('dispatch-1', 'secret goal'))).toMatchObject({ id: 'dispatch-1', state: 'accepted', sessionId: 's1', taskId: 't1', taskStatus: 'completed' });
  await expect(main.submit(input('dispatch-1', 'another goal'))).rejects.toMatchObject({ code: 'NODE_DISPATCH_CONFLICT' });
  expect(remote.tasks.map(task => task.key)).toEqual(['dispatch-1', 'dispatch-2']);
  // 归档的任务早就发出去了，不能说成已取消。
  await expect(main.queue.cancel('dispatch-1')).rejects.toMatchObject({ code: 'NODE_DISPATCH_ALREADY_SENT' });
  // 主服务换过库时，由那台机器自己认出旧编号。
  const rebuilt = await mainService(remote);
  expect(await rebuilt.submit(input('dispatch-1', 'secret goal'))).toMatchObject({ taskId: 't1', taskStatus: 'completed' });
  expect(remote.tasks).toHaveLength(2);
});

it('still learns how a task ended when it ran for longer than the records are kept', async () => {
  const remote = machine(), main = await mainService(remote);
  await main.submit(input('dispatch-1'));
  later(31 * DAY);
  await main.submit(input('dispatch-2'));
  remote.tasks[0]!.status = 'completed';
  await main.sync();
  expect(main.queue.get('dispatch-1')).toMatchObject({ taskStatus: 'completed' });
});

it('asks about every unfinished task in turn when there are more than fit in one sync', async () => {
  const at = new Date().toISOString(), config = memory(), remote = machine();
  await config.set('nodes.dispatches', JSON.stringify({ version: 1, dispatches: Array.from({ length: 201 }, (_, index) => ({ id: `dispatch-${index}`, nodeId, agentId: 'fake', prompt: 'x', state: 'accepted', sessionId: 's1', taskId: `t${index}`, taskStatus: 'running', createdAt: at, updatedAt: at, fingerprint: 'f' })) }));
  const { queue } = await mainService(remote, config);
  const asked = [queue.unsettled(nodeId), queue.unsettled(nodeId)];
  expect(asked.map(ids => ids.length)).toEqual([200, 200]);
  expect(new Set(asked.flat()).size).toBe(201);
});

it('looks a task up by its session when the machine lost the dispatch record, and says unknown when that fails too', async () => {
  const remote = machine(), main = await mainService(remote);
  await main.submit(input('dispatch-1'));
  await main.submit(input('dispatch-2'));
  remote.config.values.clear();
  remote.tasks[0]!.status = 'completed';
  // 暂时查不到不下结论。
  main.lookup.status = 503;
  await main.sync();
  await vi.waitFor(() => expect(main.lookups).toHaveLength(2));
  expect(main.queue.list().map(item => item.state)).toEqual(['accepted', 'accepted']);
  main.lookup.status = 200;
  remote.tasks.splice(1);
  await vi.waitFor(async () => { await main.sync(); expect(main.queue.get('dispatch-1')).toMatchObject({ state: 'accepted', taskStatus: 'completed' }); expect(main.queue.get('dispatch-2')).toMatchObject({ state: 'unknown', error: expect.stringContaining('结果未知') }); });
});

it('stops asking when the task list is too long to read', async () => {
  const remote = machine(), main = await mainService(remote);
  await main.submit(input('dispatch-1'));
  remote.state.forgotten = true;
  main.hub.request = async () => { throw new ResponseTooLarge(); };
  await main.sync();
  await vi.waitFor(() => expect(main.queue.get('dispatch-1')).toMatchObject({ state: 'unknown' }));
});

it('keeps the last known state when the machine no longer has the session, instead of showing it as queued', async () => {
  const remote = machine(), main = await mainService(remote);
  await main.submit(input('dispatch-1'));
  remote.state.forgotten = true;
  main.lookup.status = 404;
  main.lookup.json = { error: { code: 'SESSION_NOT_FOUND', message: 'missing' } };
  await main.sync();
  await vi.waitFor(() => expect(main.queue.get('dispatch-1')).toMatchObject({ state: 'unknown', taskStatus: 'running' }));
});

it('queues concurrent retries under the original link and checks each request after a read failure', async () => {
  const remote = machine();
  vi.spyOn(remote.config, 'get').mockRejectedValueOnce(new Error('read failed'));
  const dispatch = (prompt: string) => remote.ledger.dispatch({ createdAt: new Date().toISOString(), input: input('same', prompt) });
  const failed = dispatch('first'), retry = dispatch('first'), duplicate = dispatch('first'), conflict = dispatch('different');
  remote.state.link = 'node-00000002';
  await expect(failed).rejects.toThrow('read failed');
  await expect(retry).resolves.toMatchObject({ state: 'accepted', taskId: 't1' });
  await expect(duplicate).resolves.toMatchObject({ state: 'accepted', taskId: 't1' });
  await expect(conflict).resolves.toMatchObject({ state: 'failed' });
  await expect(dispatch('first')).resolves.toMatchObject({ state: 'accepted', taskId: 't2' });
  expect(remote.state.sessions).toBe(2);
});

it('does not mistake a task from another main service for one it already ran', async () => {
  const remote = machine(), first = await mainService(remote);
  await first.submit(input('nightly-run'));
  remote.tasks[0]!.status = 'completed';
  remote.state.link = 'node-00000002';
  const second = await mainService(remote);
  expect(await second.submit(input('nightly-run'))).toMatchObject({ sessionId: 's2', taskId: 't2', taskStatus: 'running' });
  expect(remote.tasks).toHaveLength(2);
  // 同一次接入里重连仍然去重。
  expect(await (await mainService(remote)).submit(input('nightly-run'))).toMatchObject({ taskId: 't2' });
  expect(remote.tasks).toHaveLength(2);
});

it('refuses input that no machine would accept before recording it', async () => {
  const remote = machine(), main = await mainService(remote);
  await expect(main.submit({ ...input('dispatch-1'), cwd: `/${'a'.repeat(4096)}` })).rejects.toMatchObject({ code: 'NODE_DISPATCH_INVALID', message: expect.stringContaining('工作目录') });
  expect(main.queue.list()).toEqual([]);
});
