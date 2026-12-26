import type Database from 'better-sqlite3';
import type { ChannelMapping, Conclusion, ConclusionKey, ConclusionRepository } from '@dutydeck/shared';
import { cachedStatement } from './statement-cache.js';

/** v58：历史结论、关联键、全文索引和待整理表。结果卡变化时触发器只登记映射编号，不解析内容；任务或会话删除时直接清掉它的结论、关联键和索引。 */
export function createConclusionSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE lark_conclusions (
      id INTEGER PRIMARY KEY,
      mapping_id TEXT NOT NULL UNIQUE,
      app_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      task_id TEXT,
      thread_id TEXT,
      requester_id TEXT,
      started_at INTEGER NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      keys_pending INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX lark_conclusions_chat ON lark_conclusions(app_id, chat_id);
    CREATE INDEX lark_conclusions_session ON lark_conclusions(session_id);
    CREATE INDEX lark_conclusions_task ON lark_conclusions(task_id);
    CREATE INDEX lark_conclusions_keys_pending ON lark_conclusions(id) WHERE keys_pending=1;
    CREATE TABLE lark_conclusion_keys (
      conclusion_id INTEGER NOT NULL REFERENCES lark_conclusions(id) ON DELETE CASCADE,
      pack_id TEXT NOT NULL,
      match_key TEXT NOT NULL,
      fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
      PRIMARY KEY (conclusion_id, pack_id)
    );
    CREATE INDEX lark_conclusion_keys_match ON lark_conclusion_keys(pack_id, match_key);
    CREATE VIRTUAL TABLE lark_conclusions_fts USING fts5(title, summary, content='', contentless_delete=1, tokenize='unicode61');
    CREATE TABLE lark_conclusion_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, mapping_id TEXT NOT NULL UNIQUE);
    CREATE TRIGGER lark_conclusion_delete AFTER DELETE ON lark_conclusions BEGIN DELETE FROM lark_conclusions_fts WHERE rowid=OLD.id; END;
  `);
  const tableExists = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  if (tableExists('tasks')) db.exec('CREATE TRIGGER lark_conclusion_task_delete AFTER DELETE ON tasks BEGIN DELETE FROM lark_conclusions WHERE task_id=OLD.id; END');
  if (tableExists('sessions')) db.exec('CREATE TRIGGER lark_conclusion_session_delete AFTER DELETE ON sessions BEGIN DELETE FROM lark_conclusions WHERE session_id=OLD.id; END');
  if (!tableExists('channel_mappings')) return;
  const enqueue = (row: 'NEW' | 'OLD') => `BEGIN
      DELETE FROM lark_conclusion_queue WHERE mapping_id=${row}.id;
      INSERT INTO lark_conclusion_queue(mapping_id) VALUES (${row}.id);
    END`;
  const isCard = (row: 'NEW' | 'OLD') => `substr(${row}.channel,1,10)='lark-card:'`;
  db.exec(`
    CREATE TRIGGER lark_conclusion_mapping_insert AFTER INSERT ON channel_mappings WHEN ${isCard('NEW')} ${enqueue('NEW')};
    CREATE TRIGGER lark_conclusion_mapping_update AFTER UPDATE ON channel_mappings WHEN ${isCard('NEW')} ${enqueue('NEW')};
    CREATE TRIGGER lark_conclusion_mapping_delete AFTER DELETE ON channel_mappings WHEN ${isCard('OLD')} ${enqueue('OLD')};
    INSERT INTO lark_conclusion_queue(mapping_id) SELECT id FROM channel_mappings WHERE substr(channel,1,10)='lark-card:' ORDER BY rowid;
  `);
}

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const runs = (text: string) => text.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])\p{L})+/gu) ?? [];
const pairs = (chars: string[]) => chars.slice(1).map((char, index) => chars[index]! + char);

/**
 * SQLite 自带的分词不会切中文：unicode61 把整段当一个词，trigram 查不到两个字的词。
 * 所以中文先切成相邻两字再交给 unicode61，末尾单字也存一份，单字查询用前缀匹配。
 */
export function conclusionTokens(text: string): string[] {
  return runs(text).flatMap(run => cjk.test(run) ? [...pairs([...run]), [...run].at(-1)!] : [run]);
}
/** 一条结论写进全文索引的两列；索引不存原文，重建时也用它。 */
export const conclusionIndexColumns = ({ title, summary }: { title: string; summary: string }): [string, string] => [conclusionTokens(title).join(' '), conclusionTokens(summary).join(' ')];
type QueryToken = { text: string; prefix: boolean };
export function queryTokens(query: string, limit = 64): QueryToken[] {
  const tokens = runs(query).flatMap(run => {
    const chars = [...run];
    if (!cjk.test(run)) return [{ text: run, prefix: chars.length > 2 }];
    return chars.length === 1 ? [{ text: run, prefix: true }] : pairs(chars).map(text => ({ text, prefix: false }));
  });
  return [...new Map(tokens.map(token => [token.text, token])).values()].slice(0, limit);
}

export const ftsMatch = (tokens: QueryToken[]) => tokens.map(token => `"${token.text}"${token.prefix ? '*' : ''}`).join(' OR ');
export function matchedQueryTokens(tokens: QueryToken[], content: string) {
  const words = conclusionTokens(content), exact = new Set(words);
  return tokens.filter(token => exact.has(token.text) || token.prefix && words.some(word => word.startsWith(token.text)));
}

type Row = { appId: string; chatId: string; sessionId: string; messageId: string; taskId: string | null; threadId: string | null; requesterId: string | null; startedAt: number; title: string; summary: string };
const columns = `c.app_id AS appId, c.chat_id AS chatId, c.session_id AS sessionId, c.message_id AS messageId, c.task_id AS taskId, c.thread_id AS threadId,
  c.requester_id AS requesterId, c.started_at AS startedAt, c.title, c.summary`;
/** 映射、会话、任务都还在，且映射没有还没整理的改动。 */
const present = `EXISTS (SELECT 1 FROM channel_mappings m WHERE m.id=c.mapping_id) AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=c.session_id)
  AND (c.task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=c.task_id)) AND NOT EXISTS (SELECT 1 FROM lark_conclusion_queue q WHERE q.mapping_id=c.mapping_id)`;
const conclusion = ({ taskId, threadId, requesterId, ...row }: Row): Conclusion => ({ ...row, ...(taskId ? { taskId } : {}), ...(threadId ? { threadId } : {}), ...(requesterId ? { requesterId } : {}) });

export function createConclusionRepository(db: Database.Database): ConclusionRepository {
  const insertKeys = (id: number | bigint, keys: ConclusionKey[]) => {
    for (const key of keys) cachedStatement(db, 'INSERT INTO lark_conclusion_keys(conclusion_id,pack_id,match_key,fields_json) VALUES (?,?,?,?)').run(id, key.packId, key.match, JSON.stringify(key.fields));
  };
  return {
    pending(limit) {
      const rows = cachedStatement(db, `SELECT q.seq, q.mapping_id AS mappingId, m.id, m.channel, m.external_id AS externalId, m.session_id AS sessionId, m.extra, m.created_at AS createdAt
        FROM lark_conclusion_queue q LEFT JOIN channel_mappings m ON m.id=q.mapping_id ORDER BY q.seq LIMIT ?`).all(limit) as Array<{ seq: number; mappingId: string; id: string | null } & Omit<ChannelMapping, 'id'>>;
      return rows.map(({ seq, mappingId, id, ...mapping }) => ({ seq, mappingId, ...(id ? { mapping: { id, ...mapping } } : {}) }));
    },
    settle({ seq, mappingId }, value, keys = [], keysPending = false) {
      db.transaction(() => {
        cachedStatement(db, 'DELETE FROM lark_conclusions WHERE mapping_id=?').run(mappingId);
        // 任务或会话删了、结果卡还在的，不再写回来。
        if (value && cachedStatement(db, 'SELECT EXISTS (SELECT 1 FROM sessions WHERE id=?) AND (? IS NULL OR EXISTS (SELECT 1 FROM tasks WHERE id=?))').pluck().get(value.sessionId, value.taskId ?? null, value.taskId ?? null)) {
          const id = cachedStatement(db, `INSERT INTO lark_conclusions(mapping_id,app_id,chat_id,session_id,message_id,task_id,thread_id,requester_id,started_at,title,summary,keys_pending)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(mappingId, value.appId, value.chatId, value.sessionId, value.messageId, value.taskId ?? null, value.threadId ?? null,
            value.requesterId ?? null, value.startedAt, value.title, value.summary, Number(keysPending)).lastInsertRowid;
          cachedStatement(db, 'INSERT INTO lark_conclusions_fts(rowid,title,summary) VALUES (?,?,?)').run(id, ...conclusionIndexColumns(value));
          insertKeys(id, keys);
        }
        cachedStatement(db, 'DELETE FROM lark_conclusion_queue WHERE seq=?').run(seq);
      }).immediate();
    },
    keysPending(limit) {
      return cachedStatement(db, `SELECT m.id, m.channel, m.external_id AS externalId, m.session_id AS sessionId, m.extra, m.created_at AS createdAt
        FROM lark_conclusions c JOIN channel_mappings m ON m.id=c.mapping_id WHERE c.keys_pending=1 AND ${present} ORDER BY RANDOM() LIMIT ?`).all(limit) as ChannelMapping[];
    },
    saveKeys(mappingId, keys) {
      db.transaction(() => {
        const id = cachedStatement(db, `SELECT c.id FROM lark_conclusions c WHERE c.mapping_id=? AND ${present}`).pluck().get(mappingId) as number | undefined;
        if (id === undefined) return;
        cachedStatement(db, 'DELETE FROM lark_conclusion_keys WHERE conclusion_id=?').run(id);
        insertKeys(id, keys);
        cachedStatement(db, 'UPDATE lark_conclusions SET keys_pending=0 WHERE id=?').run(id);
      }).immediate();
    },
    chats(appId) {
      return cachedStatement(db, 'SELECT DISTINCT chat_id FROM lark_conclusions WHERE app_id=?').pluck().all(appId) as string[];
    },
    search({ appId, chatIds, query, perChat }) {
      const tokens = queryTokens(query);
      if (!tokens.length || !chatIds.length) return [];
      const rows = cachedStatement(db, `WITH hits AS MATERIALIZED (SELECT rowid AS id, bm25(lark_conclusions_fts, 3.0, 1.0) AS score FROM lark_conclusions_fts WHERE lark_conclusions_fts MATCH ?),
        visible AS MATERIALIZED (SELECT c.id, h.score, ROW_NUMBER() OVER (PARTITION BY c.chat_id ORDER BY h.score, c.started_at DESC) AS place
          FROM hits h JOIN lark_conclusions c ON c.id=h.id WHERE c.app_id=? AND c.chat_id IN (SELECT value FROM json_each(?)) AND ${present})
        SELECT ${columns} FROM visible v JOIN lark_conclusions c ON c.id=v.id WHERE v.place<=? ORDER BY v.score, c.started_at DESC LIMIT 600`)
        .all(ftsMatch(tokens), appId, JSON.stringify(chatIds), perChat * 3) as Row[];
      // 只碰巧含一个常用词的不算命中：至少一半的查询词要出现。
      const taken = new Map<string, number>();
      return rows.filter(row => {
        const found = matchedQueryTokens(tokens, `${row.title}\n${row.summary}`).length;
        const count = taken.get(row.chatId) ?? 0;
        if (found * 2 < tokens.length || count >= perChat) return false;
        taken.set(row.chatId, count + 1);
        return true;
      }).map(conclusion);
    },
    correlated({ appId, chatIds, packId, match, before, limit }) {
      if (!chatIds.length) return [];
      const rows = cachedStatement(db, `SELECT ${columns}, k.fields_json AS fields FROM lark_conclusion_keys k JOIN lark_conclusions c ON c.id=k.conclusion_id
        WHERE k.pack_id=? AND k.match_key=? AND c.app_id=? AND c.chat_id IN (SELECT value FROM json_each(?)) AND c.started_at<? AND ${present}
        ORDER BY c.started_at DESC LIMIT ?`).all(packId, match, appId, JSON.stringify(chatIds), before, limit) as Array<Row & { fields: string }>;
      return rows.map(({ fields, ...row }) => ({ ...conclusion(row), fields: JSON.parse(fields) as ConclusionKey['fields'] }));
    }
  };
}
