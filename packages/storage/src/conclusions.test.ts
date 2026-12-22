import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Conclusion } from '@dutydeck/shared';
import { conclusionTokens } from './conclusions.js';
import { createRepositories } from './index.js';
import { FRESH_SCHEMA_TEMPLATE_ENV, migrations, runMigrations, withMigrationTransaction } from './migrations.js';

const directories: string[] = [];
const databases: Array<{ close(): void }> = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/** 同一个库开两个连接：仓储走正式接口，raw 用来摆会话、任务和映射。 */
function open() {
  const directory = mkdtempSync(join(tmpdir(), 'dutydeck-conclusions-')); directories.push(directory);
  const file = join(directory, 'state.db');
  const repos = createRepositories(file); const raw = new Database(file);
  databases.push(repos, raw);
  const at = '2026-12-01T00:00:00.000Z';
  const session = (id: string) => raw.prepare("INSERT OR IGNORE INTO sessions(id,agent_id,state,cwd,run_id,created_at,updated_at) VALUES (?,'a','idle','/tmp','r',?,?)").run(id, at, at);
  const mapping = (id: string, extra = '{}') => repos.channelMappings.save({ id: `lark:${id}`, channel: 'lark-card:cli_a', externalId: id, sessionId: 'ses_1', extra, createdAt: at });
  const settleAll = (value?: (messageId: string) => Partial<Conclusion> | undefined, keys?: Parameters<typeof repos.conclusions.settle>[2]) => {
    for (const entry of repos.conclusions.pending(1000)) {
      const patch = entry.mapping && value?.(entry.mapping.externalId);
      repos.conclusions.settle(entry, patch && { appId: 'cli_a', chatId: 'oc_a', sessionId: 'ses_1', messageId: entry.mapping!.externalId, startedAt: 1, title: '', summary: '', ...patch }, keys);
    }
  };
  const find = (query: string, chatIds = ['oc_a'], appId = 'cli_a') => repos.conclusions.search({ appId, chatIds, query, perChat: 5 }).map(item => item.messageId);
  session('ses_1');
  return { repos, raw, mapping, settleAll, find };
}

describe('中文分词', () => {
  it('中文切成相邻两字，英文和数字按词，全角先转半角', () => {
    expect(conclusionTokens('支付超时 E5021，ＯＫ')).toEqual(['支付', '付超', '超时', '时', 'e5021', 'ok']);
  });
  it.each([
    ['超时', ['om_pay']], ['连接池', ['om_pay']], ['支付 超时', ['om_pay']], ['误报', ['om_db']], ['泄', ['om_mem']], ['e5021', ['om_cert']], ['证书过期', ['om_cert']],
    ['gate', ['om_cert']], ['磁盘写满', []], ['"超时" OR *', ['om_pay']], ['！？', []]
  ])('查「%s」得到 %j', async (query, expected) => {
    const h = open();
    const docs: Record<string, string> = { om_pay: '支付回调超时，下游连接池打满，扩容后恢复', om_mem: '订单服务内存泄漏，已回滚', om_cert: 'payment-gateway 报 E5021，证书过期', om_db: '主从延迟告警是误报' };
    for (const id of Object.keys(docs)) await h.mapping(id);
    h.settleAll(id => ({ summary: docs[id]! }));
    expect(h.find(query)).toEqual(expected);
  });
});

describe('结论随结果卡映射变化', () => {
  it('映射一改就先查不到旧结论，整理后才出现新的；整理期间又改时登记保留', async () => {
    const h = open();
    await h.mapping('om_1'); h.settleAll(() => ({ summary: '第一版结论' }));
    expect(h.find('第一版')).toEqual(['om_1']);
    await h.mapping('om_1', '{"v":2}');
    expect(h.find('第一版')).toEqual([]);
    const [entry] = h.repos.conclusions.pending(10);
    await h.repos.channelMappings.compareAndSetExtra('lark:om_1', '{"v":2}', '{"v":3}');
    h.repos.conclusions.settle(entry!, { appId: 'cli_a', chatId: 'oc_a', sessionId: 'ses_1', messageId: 'om_1', startedAt: 1, title: '', summary: '第二版结论' });
    expect(h.find('第二版')).toEqual([]);
    h.settleAll(() => ({ summary: '第三版结论' }));
    expect([h.find('第三版'), h.find('第二版'), h.repos.conclusions.pending(10)]).toEqual([['om_1'], [], []]);
    await h.mapping('om_1', '{"v":4}'); h.settleAll(() => undefined);
    expect(h.find('第三版')).toEqual([]);
    expect(h.raw.prepare('SELECT COUNT(*) FROM lark_conclusions').pluck().get()).toBe(0);
  });

  it.each([['映射', "DELETE FROM channel_mappings WHERE id='lark:om_1'"], ['会话', "DELETE FROM sessions WHERE id='ses_1'"], ['任务', "DELETE FROM tasks WHERE id='task_1'"]])('%s删除后立即查不到', async (_name, statement) => {
    const h = open();
    h.raw.prepare("INSERT INTO tasks(id,session_id,prompt,status,created_at,updated_at) VALUES ('task_1','ses_1','p','completed','x','x')").run();
    await h.mapping('om_1'); h.settleAll(() => ({ summary: '结论内容', taskId: 'task_1' }), [{ packId: 'alarm', match: 'k', fields: { title: 'k' } }]);
    const correlated = () => h.repos.conclusions.correlated({ appId: 'cli_a', chatIds: ['oc_a'], packId: 'alarm', match: 'k', before: 10, limit: 5 }).length;
    expect([h.find('结论内容').length, correlated()]).toEqual([1, 1]);
    h.raw.exec(statement);
    expect([h.find('结论内容').length, correlated()]).toEqual([0, 0]);
  });

  it('只在给定的机器人和群里查；关联键要相同且更早', async () => {
    const h = open();
    const chats: Record<string, Partial<Conclusion>> = { om_a: { chatId: 'oc_a', startedAt: 5 }, om_b: { chatId: 'oc_b', startedAt: 7 }, om_other: { appId: 'cli_b', chatId: 'oc_a', startedAt: 6 } };
    for (const id of Object.keys(chats)) await h.mapping(id);
    h.settleAll(id => ({ summary: '同样的结论', ...chats[id] }), [{ packId: 'alarm', match: 'k', fields: { title: 'k' } }]);
    expect(h.find('同样的结论')).toEqual(['om_a']);
    expect(h.find('同样的结论', ['oc_a', 'oc_b']).sort()).toEqual(['om_a', 'om_b']);
    expect(h.find('同样的结论', ['oc_a'], 'cli_b')).toEqual(['om_other']);
    expect(h.find('同样的结论', [])).toEqual([]);
    expect(h.repos.conclusions.chats('cli_a').sort()).toEqual(['oc_a', 'oc_b']);
    const correlated = (match: string, before: number) => h.repos.conclusions.correlated({ appId: 'cli_a', chatIds: ['oc_a', 'oc_b'], packId: 'alarm', match, before, limit: 5 }).map(item => item.messageId);
    expect([correlated('k', 10), correlated('k', 7), correlated('x', 10)]).toEqual([['om_b', 'om_a'], ['om_a'], []]);
  });
});

it('升级已有数据：历史结果卡进入待整理表，外键完整，旧代码写入的映射也会登记，重复打开不变', () => {
  const template = process.env[FRESH_SCHEMA_TEMPLATE_ENV]; delete process.env[FRESH_SCHEMA_TEMPLATE_ENV];
  const db = new Database(':memory:'); databases.push(db);
  try {
    const cut = migrations.findIndex(item => item.name === 'lark_conclusions');
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, name TEXT)');
    withMigrationTransaction(db, () => { for (const migration of migrations.slice(0, cut)) { migration.up(db); } });
    const save = db.prepare("INSERT INTO channel_mappings(id,channel,external_id,session_id,extra,created_at) VALUES (?,?,?,'ses_1','{}','x')");
    save.run('lark:om_old', 'lark-card:cli_a', 'om_old'); save.run('lark:other', 'lark-topic:cli_a', 'other');
    withMigrationTransaction(db, () => migrations[cut]!.up(db));
    const queue = () => db.prepare('SELECT mapping_id FROM lark_conclusion_queue ORDER BY seq').pluck().all();
    expect(queue()).toEqual(['lark:om_old']);
    save.run('lark:om_new', 'lark-card:cli_a', 'om_new'); save.run('lark:topic', 'lark-topic:cli_a', 'topic');
    expect(queue()).toEqual(['lark:om_old', 'lark:om_new']);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    const fresh = new Database(':memory:'); databases.push(fresh);
    runMigrations(fresh); runMigrations(fresh);
    expect(fresh.prepare("SELECT COUNT(*) FROM schema_migrations WHERE name='lark_conclusions' AND compatible_reader_version<version").pluck().get()).toBe(1);
  } finally { if (template !== undefined) process.env[FRESH_SCHEMA_TEMPLATE_ENV] = template; }
});

it('一万条结论、三百个群、关键词几乎全部命中时，查询耗时有上限', async () => {
  const h = open();
  const words = ['支付', '回调', '超时', '服务', '订单', '内存', '泄漏', '回滚', '连接池', '扩容', '告警', '误报', '数据库', '延迟', '证书', '网关', '日志', '恢复', '配置', '发布'];
  let seed = 7; const next = (size: number) => { seed = (seed * 48271) % 2147483647; return seed % size; };
  const text = (size: number) => Array.from({ length: size }, () => words[next(words.length)]).join('');
  h.raw.transaction(() => {
    const mapping = h.raw.prepare("INSERT INTO channel_mappings(id,channel,external_id,session_id,extra,created_at) VALUES (?,'lark-card:cli_a',?,'ses_1','{}','x')");
    const row = h.raw.prepare("INSERT INTO lark_conclusions(id,mapping_id,app_id,chat_id,session_id,message_id,started_at,title,summary) VALUES (?,?,'cli_a',?,'ses_1',?,?,?,?)");
    const index = h.raw.prepare('INSERT INTO lark_conclusions_fts(rowid,title,summary) VALUES (?,?,?)');
    for (let id = 1; id <= 10_000; id++) {
      const title = text(4), summary = `${text(30)} svc${id}`;
      mapping.run(`m${id}`, `om_${id}`); row.run(id, `m${id}`, `oc_${next(300)}`, `om_${id}`, id, title, summary);
      index.run(id, conclusionTokens(title).join(' '), conclusionTokens(summary).join(' '));
    }
    h.raw.exec('DELETE FROM lark_conclusion_queue');
  })();
  const chats = Array.from({ length: 300 }, (_, index) => `oc_${index}`);
  const timings: Record<string, number> = {};
  for (const query of ['支付超时', '支付 回调 超时 连接池 扩容', 'svc4242', '服务']) {
    const started = performance.now();
    expect(h.find(query, chats).length).toBeGreaterThan(0);
    timings[query] = Math.round(performance.now() - started);
  }
  expect(Math.max(...Object.values(timings))).toBeLessThan(3_000);
}, 60_000);
