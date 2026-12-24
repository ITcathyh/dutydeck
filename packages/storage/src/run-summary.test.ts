import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, TaskRecord } from '@dutydeck/shared';
import { createRepositories } from './index.js';

type Repos = ReturnType<typeof createRepositories>;
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
let repos: Repos, sequence = 0;
afterEach(() => repos.close?.());

function setup() { repos = createRepositories(':memory:'); sequence = 0; return repos; }
async function task(id: string, status: TaskRecord['status'], second: number, sessionId = 's') {
  await repos.tasks.save({ id, sessionId, prompt: `prompt ${id}`, status, createdAt: at(second), updatedAt: at(second) });
}
async function event(type: AgentEvent['type'], data: unknown, taskId?: string, sessionId = 's') {
  sequence++;
  await repos.events.append({ id: `e${sequence}`, sessionId, sequence, type, timestamp: at(sequence), data, ...(taskId ? { taskId } : {}) });
  return sequence;
}
const text = (value: string, taskId: string, extra: object = {}) => event('text', { text: value, ...extra }, taskId);
const done = (taskId: string, outcome = 'completed') => event('completed', { outcome }, taskId);
const summary = async (sessionId = 's') => (await repos.tasks.listRunSummaries!()).find(item => item.sessionId === sessionId)!;

describe('listRunSummaries: latest final answer', () => {
  it('reads only the answer after the last tool call or thought, joined across chunks', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'prompt t1' }, 't1');
    await text('我先看一下代码。', 't1');
    await event('tool_call', { id: 'c', name: 'read' }, 't1');
    await event('tool_result', { id: 'c', status: 'completed' }, 't1');
    await event('thinking', { text: 'hmm' }, 't1');
    await text('超时已经', 't1');
    await event('raw_terminal', { text: 'repaint' }, 't1');
    await text('改成 30 秒。\n\n细节如下。', 't1');
    const receipt = await done('t1');
    const value = await summary();
    expect(value.answerLine).toBe('超时已经改成 30 秒。');
    expect(value.result).toEqual({ taskId: 't1', sequence: receipt, at: at(receipt) });
  });

  it('has no result when the turn ends without a final answer', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'prompt t1' }, 't1');
    await text('我要运行测试。', 't1');
    await event('tool_call', { id: 'c', name: 'run' }, 't1');
    await done('t1');
    const value = await summary();
    expect(value.answerLine).toBeUndefined();
    expect(value.result).toBeUndefined();
  });

  it('never presents an earlier answer as the conclusion of a later failed, interrupted or running turn', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1'); await text('第一轮结论。', 't1'); const first = await done('t1');
    await task('t2', 'running', 10);
    await event('text', { role: 'user', text: 'two' }, 't2'); await text('过程中', 't2');
    let value = await summary();
    expect(value.answerLine).toBeUndefined();
    // 未读仍然指向上一次还没看过的结果
    expect(value.result?.sequence).toBe(first);
    await done('t2', 'failed'); await task('t2', 'failed', 20);
    value = await summary();
    expect(value.answerLine).toBeUndefined();
    expect(value.result?.sequence).toBe(first);
    await task('t2', 'interrupted', 30);
    expect((await summary()).answerLine).toBeUndefined();
  });

  it('hides the earlier answer when a later turn failed without leaving any receipt', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1'); await text('第一轮结论。', 't1'); const receipt = await done('t1');
    await repos.tasks.save({ id: 't2', sessionId: 's', prompt: 'two', status: 'failed', createdAt: at(50), updatedAt: at(60) });
    const value = await summary();
    expect(value.answerLine).toBeUndefined();
    expect(value.result?.sequence).toBe(receipt);
  });

  it('shows the retried turn after a failure', async () => {
    setup(); await task('t1', 'failed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1'); await done('t1', 'failed');
    expect((await summary()).result).toBeUndefined();
    await task('t2', 'completed', 10);
    await event('text', { role: 'user', text: 'retry' }, 't2'); await text('重试后成功了。', 't2'); await done('t2');
    expect((await summary()).answerLine).toBe('重试后成功了。');
  });

  it('ignores background follow-up text and keeps queued tasks from hiding the answer', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1'); await text('本轮结论。', 't1');
    await text('后台任务的回答。', 't1', { origin: 'background_followup' });
    const receipt = await done('t1');
    await task('t2', 'queued', 10);
    const value = await summary();
    expect(value.answerLine).toBe('本轮结论。');
    expect(value.result?.sequence).toBe(receipt);
  });

  it('takes only what the model said after a retryable error in the same turn', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1');
    await text('初步判定这次发布已经失败。', 't1');
    await event('error', { message: 'overloaded', retryable: true }, 't1');
    await text('重试后已发布成功。', 't1'); await done('t1');
    expect((await summary()).answerLine).toBe('重试后已发布成功。');
  });

  it.each(['发布已经成功。', `发布已经成功。\n${'长输出 '.repeat(12_000)}`])('shows only the operator confirmation for a manually completed turn, not the unconfirmed text before the disconnect (%#)', async unconfirmed => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1');
    await text(unconfirmed, 't1');
    await text('操作人人工标为已完成。执行结果没有经系统确认。', 't1', { role: 'assistant', recovery: { decisionId: 'd1' } });
    await done('t1');
    expect((await summary()).answerLine).toBe('操作人人工标为已完成。执行结果没有经系统确认。');
  });

  it('counts an image-only answer as a new result without an excerpt', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1');
    await text('', 't1', { parts: [{ type: 'image', uri: 'file:///tmp/chart.png', mimeType: 'image/png' }] });
    const receipt = await done('t1');
    const value = await summary();
    expect(value.result).toEqual({ taskId: 't1', sequence: receipt, at: at(receipt) });
    expect(value.answerLine).toBeUndefined();
  });

  it('redacts credentials before picking the line', async () => {
    setup(); await task('t1', 'completed', 0);
    await event('text', { role: 'user', text: 'one' }, 't1');
    await text('token=abcdefghijklmnop 已写入配置。', 't1'); await done('t1');
    expect((await summary()).answerLine).not.toContain('abcdefghijklmnop');
  });
});

describe('listRunSummaries: answer cache', () => {
  it('keeps serving every answer in the current result from the cache, however many sessions there are', async ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), 'run-summary-'));
    // afterEach still needs the database to release its access registration.
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, 'state.db');
    repos = createRepositories(file);
    const sql = new Database(file);
    try {
      const insertTask = sql.prepare("INSERT INTO tasks (id,session_id,prompt,status,created_at,updated_at) VALUES (?,?,'p','completed',?,?)");
      const insertEvent = sql.prepare('INSERT INTO events (id,session_id,sequence,type,timestamp,data,task_id) VALUES (?,?,?,?,?,?,?)');
      sql.transaction(() => {
        for (let index = 0; index < 20_001; index++) {
          const session = `s${index}`, id = `t${index}`;
          insertTask.run(id, session, at(0), at(0));
          insertEvent.run(`a${index}`, session, 1, 'text', at(1), '{"text":"第一次读到的答复。"}', id);
          insertEvent.run(`c${index}`, session, 2, 'completed', at(2), '{"outcome":"completed"}', id);
        }
      })();
      const lines = async () => new Set((await repos.tasks.listRunSummaries!()).map(item => item.answerLine));
      expect(await lines()).toEqual(new Set(['第一次读到的答复。']));
      // 已结算的答复不会变；这里改写正文只为看出第二次有没有重新读事件。
      sql.prepare("UPDATE events SET data=? WHERE type='text'").run('{"text":"重新读到的答复。"}');
      expect(await lines()).toEqual(new Set(['第一次读到的答复。']));
    } finally { sql.close(); }
  }, 60_000);
});

describe('listRunSummaries: pending Lark confirmation', () => {
  const ask = (id: string, overrides: object = {}) => JSON.stringify({ id, appId: 'cli_x', sessionId: 's', taskId: 't1', kind: 'ask', state: 'pending', question: '## 请选择\n\n要发布到哪个环境？', durable: { choices: [] }, expiresAt: new Date(Date.now() + 60_000).toISOString(), updatedAt: at(1), ...overrides });

  it('carries the question of a confirmation that is still waiting, also when the first turn stopped there', async () => {
    setup(); await task('t1', 'cancelled', 0);
    expect(await summary()).toBeUndefined();
    await repos.config.set('lark.interaction.cli_x.a', ask('a'));
    expect(await summary()).toMatchObject({ taskId: 't1', prompt: 'prompt t1', status: 'cancelled', queuedCount: 0, questionLine: '要发布到哪个环境？' });
    await task('t0', 'completed', 0);
    expect(await summary()).toMatchObject({ taskId: 't0', status: 'completed', questionLine: '要发布到哪个环境？' });
  });

  it('expires a confirmation without a deadline 24 hours after its card was sent', async () => {
    setup(); await task('t1', 'completed', 0);
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const legacy = (id: string, question: string, sent: string) => ask(id, { question, expiresAt: undefined, cardCreatedAt: sent, updatedAt: hoursAgo(0) });
    await repos.config.set('lark.interaction.cli_x.old', legacy('old', '两天前的问题？', hoursAgo(48)));
    await repos.config.set('lark.interaction.cli_x.live', ask('live', { question: '现在的问题？', cardCreatedAt: hoursAgo(1) }));
    expect((await summary()).questionLine).toBe('现在的问题？');
    await repos.config.set('lark.interaction.cli_x.recent', legacy('recent', '几小时前的旧记录？', hoursAgo(23)));
    expect((await summary()).questionLine).toBe('几小时前的旧记录？');
  });

  it('skips expired, answered and non-persisted asks and keeps the oldest of several', async () => {
    setup(); await task('t1', 'completed', 0);
    await repos.config.set('lark.interaction.cli_x.expired', ask('expired', { question: '过期的问题？', expiresAt: at(0) }));
    await repos.config.set('lark.interaction.cli_x.answered', ask('answered', { question: '已回答的问题？', state: 'answered' }));
    await repos.config.set('lark.interaction.cli_x.live', ask('live', { question: '旧进程的提问？', durable: undefined }));
    expect((await summary()).questionLine).toBeUndefined();
    await repos.config.set('lark.interaction.cli_x.late', ask('late', { question: '后问的问题？', updatedAt: at(9), cardCreatedAt: at(9) }));
    await repos.config.set('lark.interaction.cli_y.early', ask('early', { appId: 'cli_y', question: '先问的问题？', cardCreatedAt: at(2) }));
    expect((await summary()).questionLine).toBe('先问的问题？');
  });
});
