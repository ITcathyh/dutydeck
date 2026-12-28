import type Database from 'better-sqlite3';
import { RuntimeError, teamMemoryStatuses, type TeamMemoryActor, type TeamMemoryChatQueue, type TeamMemoryCloseReason, type TeamMemoryDigest, type TeamMemoryFailure, type TeamMemoryItem, type TeamMemoryKind, type TeamMemoryMessage, type TeamMemoryOperation, type TeamMemoryQueueSelect, type TeamMemoryRepository, type TeamMemoryRunState, type TeamMemorySource, type TeamMemoryStatus } from '@dutydeck/shared';
import { conclusionTokens, ftsMatch, matchedQueryTokens, queryTokens } from './conclusions.js';
import { cachedStatement } from './statement-cache.js';

/** v59：团队记忆的待整理消息、条目、来源、冲突、全文索引、整理进度、丢弃记录和每周确认卡。旧代码不读写这些表。 */
export function createTeamMemorySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE team_memory_messages (
      id INTEGER PRIMARY KEY,
      app_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender_id TEXT,
      text TEXT NOT NULL,
      topic TEXT NOT NULL,
      thread_id TEXT,
      sent_at INTEGER NOT NULL,
      queued_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processed','recalled','dropped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      failing_since INTEGER,
      failed_at INTEGER,
      UNIQUE (app_id, message_id)
    );
    CREATE INDEX team_memory_messages_chat ON team_memory_messages(app_id, chat_id, state, sent_at);
    CREATE TABLE team_memory_items (
      id INTEGER PRIMARY KEY,
      app_id TEXT NOT NULL,
      number INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('fact','change','rule')),
      status TEXT NOT NULL CHECK (status IN ('active','pending','disputed','ended','removed')),
      content TEXT NOT NULL,
      content_key TEXT NOT NULL,
      until_date TEXT,
      until_text TEXT,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      replaces INTEGER,
      replaced_by INTEGER,
      confirmed_by TEXT,
      confirmed_name TEXT,
      confirmed_at INTEGER,
      closed_by TEXT,
      closed_name TEXT,
      closed_at INTEGER,
      close_reason TEXT,
      close_note TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      UNIQUE (app_id, number)
    );
    CREATE INDEX team_memory_items_status ON team_memory_items(app_id, status, last_seen_at);
    CREATE INDEX team_memory_items_key ON team_memory_items(app_id, content_key);
    CREATE TABLE team_memory_sources (
      item_id INTEGER NOT NULL REFERENCES team_memory_items(id) ON DELETE CASCADE,
      app_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      chat_name TEXT,
      sender_id TEXT,
      sender_name TEXT,
      quote TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      question INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (item_id, message_id)
    );
    CREATE INDEX team_memory_sources_message ON team_memory_sources(app_id, message_id);
    CREATE TABLE team_memory_conflicts (
      item_id INTEGER NOT NULL REFERENCES team_memory_items(id) ON DELETE CASCADE,
      other_id INTEGER NOT NULL REFERENCES team_memory_items(id) ON DELETE CASCADE,
      app_id TEXT NOT NULL,
      PRIMARY KEY (item_id, other_id)
    );
    CREATE VIRTUAL TABLE team_memory_fts USING fts5(content, content='', contentless_delete=1, tokenize='unicode61');
    CREATE TABLE team_memory_runs (
      app_id TEXT PRIMARY KEY,
      organized_through INTEGER,
      last_run_at INTEGER,
      last_error TEXT,
      last_error_at INTEGER
    );
    CREATE TABLE team_memory_failures (
      id INTEGER PRIMARY KEY,
      app_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      messages INTEGER NOT NULL,
      chats INTEGER NOT NULL,
      error TEXT NOT NULL
    );
    CREATE TABLE team_memory_digests (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      week TEXT NOT NULL,
      value_json TEXT NOT NULL CHECK (json_valid(value_json)),
      created_at INTEGER NOT NULL
    );
  `);
}

const dayMs = 24 * 60 * 60_000;
/** 前文只用几天内的；编号留得更久，回填时同一条不会再进。 */
const contextDays = 7, messageDays = 90;
const quoteLimit = 300;
const live = "('active','pending','disputed')";
/** 判断是不是同一句话：只忽略汉字旁边的空格、句末标点和大小写。句子中间的标点都留着，「1.5 秒」和「15 秒」、「3、5 号」和「35 号」不是一回事。 */
const contentKey = (content: string) => content.trim().replace(/\s+/gu, ' ').replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, '').replace(/[，。；、！,.;!\s]+$/u, '').toLowerCase();
/** 条目写进全文索引的一列；索引不存原文，按机器人拆库时也用它重建。 */
export const teamMemoryIndexColumn = (content: string) => conclusionTokens(content).join(' ');

type ItemRow = { id: number; app_id: string; number: number; kind: TeamMemoryKind; status: TeamMemoryStatus; content: string; until_date: string | null; until_text: string | null; first_seen_at: number; last_seen_at: number;
  replaces: number | null; replaced_by: number | null; confirmed_by: string | null; confirmed_name: string | null; confirmed_at: number | null; closed_by: string | null; closed_name: string | null; closed_at: number | null;
  close_reason: TeamMemoryCloseReason | null; close_note: string | null; revision: number; created_at: number };
type MessageRow = { app_id: string; chat_id: string; message_id: string; sender_id: string | null; text: string; topic: string; thread_id: string | null; sent_at: number };
const message = (row: MessageRow): TeamMemoryMessage => ({ appId: row.app_id, chatId: row.chat_id, messageId: row.message_id, ...(row.sender_id ? { senderId: row.sender_id } : {}), text: row.text, topic: row.topic, ...(row.thread_id ? { threadId: row.thread_id } : {}), sentAt: row.sent_at });
const actorOf = (id: string | null, name: string | null): TeamMemoryActor | undefined => id ? { id, ...(name ? { name } : {}) } : undefined;
const messageColumns = 'app_id,chat_id,message_id,sender_id,text,topic,thread_id,sent_at';
const eligible = "state='pending' AND queued_at<=@queuedBefore AND COALESCE(failed_at,0)<@failedBefore";
const bounds = ({ queuedBefore = Number.MAX_SAFE_INTEGER, failedBefore = Number.MAX_SAFE_INTEGER }: TeamMemoryQueueSelect) => ({ queuedBefore, failedBefore });

export function createTeamMemoryRepository(db: Database.Database): TeamMemoryRepository {
  const sql = (text: string) => cachedStatement(db, text);
  const transact = <T>(work: () => T): T => db.transaction(work).immediate();

  const sources = (id: number): TeamMemorySource[] => (sql('SELECT chat_id,chat_name,message_id,sender_id,sender_name,quote,sent_at,question FROM team_memory_sources WHERE item_id=? ORDER BY sent_at,message_id').all(id) as Array<{ chat_id: string; chat_name: string | null; message_id: string; sender_id: string | null; sender_name: string | null; quote: string; sent_at: number; question: number }>)
    .map(row => ({ chatId: row.chat_id, ...(row.chat_name ? { chatName: row.chat_name } : {}), messageId: row.message_id, ...(row.sender_id ? { senderId: row.sender_id } : {}), ...(row.sender_name && row.sender_name !== row.sender_id ? { senderName: row.sender_name } : {}), quote: row.quote, sentAt: row.sent_at, ...(row.question ? { question: true as const } : {}) }));
  const conflictIds = (id: number) => sql('SELECT other_id FROM team_memory_conflicts WHERE item_id=?').pluck().all(id) as number[];
  const byId = (id: number) => sql('SELECT * FROM team_memory_items WHERE id=?').get(id) as ItemRow;
  const byNumber = (appId: string, number: number) => sql('SELECT * FROM team_memory_items WHERE app_id=? AND number=?').get(appId, number) as ItemRow | undefined;
  const item = (row: ItemRow): TeamMemoryItem => {
    const confirmedBy = actorOf(row.confirmed_by, row.confirmed_name), closedBy = actorOf(row.closed_by, row.closed_name);
    return { appId: row.app_id, number: row.number, kind: row.kind, status: row.status, content: row.content, ...(row.until_date ? { until: row.until_date } : {}), ...(row.until_text ? { untilText: row.until_text } : {}),
      firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, sources: sources(row.id), conflicts: conflictIds(row.id).map(id => byId(id).number).sort((a, b) => a - b),
      ...(row.replaces ? { replaces: row.replaces } : {}), ...(row.replaced_by ? { replacedBy: row.replaced_by } : {}), ...(confirmedBy ? { confirmedBy } : {}), ...(row.confirmed_at ? { confirmedAt: row.confirmed_at } : {}),
      ...(closedBy ? { closedBy } : {}), ...(row.closed_at ? { closedAt: row.closed_at } : {}), ...(row.close_reason ? { closeReason: row.close_reason } : {}), ...(row.close_note ? { closeNote: row.close_note } : {}),
      revision: row.revision, createdAt: row.created_at };
  };

  /** 没有争议时该是什么状态：约定要管理员确认过才能用。 */
  const settled = (row: ItemRow): TeamMemoryStatus => row.kind === 'rule' && !row.confirmed_at ? 'pending' : 'active';
  /** 一条不再算数后，和它冲突的条目如果没有别的冲突就恢复。 */
  function release(id: number) {
    const others = conflictIds(id);
    sql('DELETE FROM team_memory_conflicts WHERE item_id=? OR other_id=?').run(id, id);
    for (const other of others) {
      const row = byId(other);
      if (row.status === 'disputed' && !conflictIds(other).length) sql('UPDATE team_memory_items SET status=?,revision=revision+1 WHERE id=?').run(settled(row), other);
    }
  }
  const isLive = (row: ItemRow | undefined): row is ItemRow => Boolean(row && ['active', 'pending', 'disputed'].includes(row.status));
  function close(row: ItemRow, status: 'ended' | 'removed', reason: TeamMemoryCloseReason, now: number, options: { actor?: TeamMemoryActor; note?: string; replacedBy?: number } = {}) {
    sql('UPDATE team_memory_items SET status=?,close_reason=?,closed_at=?,closed_by=?,closed_name=?,close_note=?,replaced_by=?,revision=revision+1 WHERE id=?')
      .run(status, reason, now, options.actor?.id ?? null, options.actor?.name ?? null, options.note ?? null, options.replacedBy ?? null, row.id);
    release(row.id);
  }
  function erase(id: number) {
    sql("UPDATE team_memory_items SET content='',content_key='',until_text=NULL WHERE id=?").run(id);
    sql('DELETE FROM team_memory_fts WHERE rowid=?').run(id);
  }
  /** 重新算数：清掉关闭记录。 */
  const reopen = (row: ItemRow) => sql('UPDATE team_memory_items SET status=?,close_reason=NULL,closed_at=NULL,closed_by=NULL,closed_name=NULL,close_note=NULL,replaced_by=NULL,revision=revision+1 WHERE id=?').run(settled(row), row.id);

  interface Labels { names: Record<string, string>; chatNames: Record<string, string>; questions: string[] }
  function addSources(id: number, rows: MessageRow[], { names, chatNames, questions }: Labels) {
    const insert = sql('INSERT OR IGNORE INTO team_memory_sources(item_id,app_id,message_id,chat_id,chat_name,sender_id,sender_name,quote,sent_at,question) VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const row of rows) insert.run(id, row.app_id, row.message_id, row.chat_id, chatNames[row.chat_id] ?? null, row.sender_id, row.sender_id ? names[row.sender_id] ?? null : null, row.text.length > quoteLimit ? `${row.text.slice(0, quoteLimit - 1)}…` : row.text, row.sent_at, Number(questions.includes(row.message_id)));
    sql('UPDATE team_memory_items SET last_seen_at=MAX(last_seen_at,?) WHERE id=?').run(Math.max(...rows.map(row => row.sent_at)), id);
  }
  /** 互相矛盾的几条两两都记成冲突：给人看的是一整组，选定一条时整组一起处理，撤回其中一条时其余的仍算冲突。 */
  function link(ids: number[], appId: string) {
    const group = [...new Set(ids.flatMap(id => [id, ...conflictIds(id)]))], insert = sql('INSERT OR IGNORE INTO team_memory_conflicts(item_id,other_id,app_id) VALUES (?,?,?)');
    for (const a of group) for (const b of group) if (a !== b) insert.run(a, b, appId);
    sql("UPDATE team_memory_items SET status='disputed',revision=revision+1 WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(group));
  }
  /** 话一样，但截止日期或结束条件不同。 */
  const deadlineChanged = (row: ItemRow, { kind, until, untilText }: TeamMemoryOperation) => row.kind === 'change' && kind === 'change'
    && ((until ?? null) !== row.until_date || untilText !== undefined && contentKey(untilText) !== contentKey(row.until_text ?? ''));

  /** 写入一条结果。返回新增或更新的编号；不该写的返回 undefined。 */
  function apply(appId: string, operation: TeamMemoryOperation, rows: MessageRow[], labels: Labels, now: number): { added?: number; updated?: number } | undefined {
    const { op } = operation, found = operation.target === undefined ? undefined : byNumber(appId, operation.target), target = isLive(found) ? found : undefined;
    const refresh = (row: ItemRow) => { addSources(row.id, rows, labels); sql('UPDATE team_memory_items SET revision=revision+1 WHERE id=?').run(row.id); return { updated: row.number }; };
    // 各群分批整理，也能回填，先处理的不一定先说：比条目最近一次被提到还早的话，不能结束或替换它。
    const saidAt = Math.max(...rows.map(row => row.sent_at)), outOfDate = (row: ItemRow) => saidAt < row.last_seen_at;
    if (op === 'same') return target && refresh(target);
    if (op === 'end') {
      // 群里一句话只能结束临时变化；事实和约定由管理员处理。
      if (target?.kind !== 'change' || outOfDate(target)) return undefined;
      const last = rows.at(-1)!, name = last.sender_id && labels.names[last.sender_id], actor = last.sender_id ? { id: last.sender_id, ...(name ? { name } : {}) } : undefined;
      close(target, 'ended', 'reported', now, { ...(actor ? { actor } : {}) });
      return { updated: target.number };
    }
    const sameWords = sql('SELECT * FROM team_memory_items WHERE app_id=? AND content_key=?').all(appId, contentKey(operation.content!)) as ItemRow[], alive = sameWords.filter(isLive);
    // 同样的话、同样的期限已经有一条在用，就当作又被提到；期限变了的算新说法，替换原来那条。
    const twin = alive.find(row => !deadlineChanged(row, operation)), extended = twin ? undefined : alive[0];
    // 被人否决过的不再记回来，除非之后有人明确说情况又变成了这样。
    if (!twin && sameWords.some(row => row.status === 'removed' && ['rejected', 'conflict', 'disputed'].includes(row.close_reason!) && !deadlineChanged(row, operation) && !(op === 'replace' && saidAt > row.closed_at!))) return undefined;
    const olds = [target, extended].filter((row, index, all): row is ItemRow => Boolean(row) && row!.id !== twin?.id && all.findIndex(other => other?.id === row!.id) === index);
    if (op !== 'conflict' && olds.some(outOfDate)) return undefined;
    // 替换约定的只能是约定：否则群里一句话就能绕过管理员确认。
    const rule = op === 'replace' ? olds.find(row => row.kind === 'rule') : undefined, kind = twin?.kind ?? (rule ? 'rule' : operation.kind!);
    const { id, number } = twin ?? insert(appId, kind, operation, rows, rule, now);
    if (twin) refresh(twin); else addSources(id, rows, labels);
    // 旧说法本来就有争议的，不替管理员决定，新说法一起列进去。
    const contested = olds.filter(row => op === 'conflict' || row.status === 'disputed');
    if (contested.length) link([id, ...contested.map(row => row.id)], appId);
    // 新约定确认之前，旧的继续用；临时变化过后还要回到原来的事实，也不结束它。
    for (const old of olds) if (!contested.includes(old) && kind !== 'rule' && old.kind !== 'rule' && !(old.kind === 'fact' && kind === 'change')) close(old, 'ended', 'replaced', now, { replacedBy: number });
    return twin ? { updated: number } : { added: number };
  }
  function insert(appId: string, kind: TeamMemoryKind, operation: TeamMemoryOperation, rows: MessageRow[], replaces: ItemRow | undefined, now: number) {
    const content = operation.content!, number = sql('SELECT COALESCE(MAX(number),0)+1 FROM team_memory_items WHERE app_id=?').pluck().get(appId) as number;
    const id = Number(sql('INSERT INTO team_memory_items(app_id,number,kind,status,content,content_key,until_date,until_text,first_seen_at,last_seen_at,replaces,created_at) VALUES (?,?,?,?,?,?,?,?,?,0,?,?)')
      .run(appId, number, kind, kind === 'rule' ? 'pending' : 'active', content, contentKey(content), operation.until ?? null, operation.untilText ?? null, Math.min(...rows.map(row => row.sent_at)), replaces?.number ?? null, now).lastInsertRowid);
    sql('INSERT INTO team_memory_fts(rowid,content) VALUES (?,?)').run(id, teamMemoryIndexColumn(content));
    return { id, number };
  }

  const pendingRows = (appId: string, ids: string[]) => sql('SELECT *, state FROM team_memory_messages WHERE app_id=? AND message_id IN (SELECT value FROM json_each(?))').all(appId, JSON.stringify(ids)) as Array<MessageRow & { state: string; failing_since: number | null }>;
  const finish = (appId: string, ids: string[]) => sql("UPDATE team_memory_messages SET state='processed' WHERE app_id=? AND state='pending' AND message_id IN (SELECT value FROM json_each(?))").run(appId, JSON.stringify(ids));
  /** 丢掉这些还没整理的消息，留下一条记录。 */
  function abandon(appId: string, rows: MessageRow[], error: string, now: number): number {
    if (!rows.length) return 0;
    sql("UPDATE team_memory_messages SET state='dropped',text='' WHERE app_id=? AND message_id IN (SELECT value FROM json_each(?))").run(appId, JSON.stringify(rows.map(row => row.message_id)));
    sql('INSERT INTO team_memory_failures(app_id,at,messages,chats,error) VALUES (?,?,?,?,?)').run(appId, now, rows.length, new Set(rows.map(row => row.chat_id)).size, error);
    return rows.length;
  }

  return {
    enqueue(messages, now, dryRun = false) {
      const known = sql('SELECT 1 FROM team_memory_messages WHERE app_id=? AND message_id=?');
      if (dryRun) return messages.filter(entry => !known.get(entry.appId, entry.messageId)).length;
      const insert = sql(`INSERT OR IGNORE INTO team_memory_messages(${messageColumns},queued_at) VALUES (?,?,?,?,?,?,?,?,?)`);
      return transact(() => messages.reduce((count, entry) => count + insert.run(entry.appId, entry.chatId, entry.messageId, entry.senderId ?? null, entry.text, entry.topic, entry.threadId ?? null, entry.sentAt, now).changes, 0));
    },
    chats(appId, select = {}) {
      const rows = sql(`SELECT chat_id AS chatId, COUNT(*) FILTER (WHERE ${eligible}) AS pending, COUNT(*) FILTER (WHERE ${eligible} AND attempts>0) AS failing,
          COALESCE(MAX(attempts) FILTER (WHERE ${eligible}),0) AS attempts, MIN(sent_at) FILTER (WHERE ${eligible}) AS oldestSentAt
        FROM team_memory_messages WHERE app_id=@appId AND (state='pending' OR text<>'') GROUP BY chat_id ORDER BY oldestSentAt IS NULL, oldestSentAt`).all({ appId, ...bounds(select) }) as Array<Record<string, unknown>>;
      return rows.map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as unknown as TeamMemoryChatQueue);
    },
    pending(appId, chatId, select, limit) {
      return (sql(`SELECT ${messageColumns} FROM team_memory_messages WHERE app_id=@appId AND chat_id=@chatId AND ${eligible} ORDER BY sent_at,id LIMIT @limit`).all({ appId, chatId, limit, ...bounds(select) }) as MessageRow[]).map(message);
    },
    intact(appId, messageIds) {
      return sql("SELECT message_id FROM team_memory_messages WHERE app_id=? AND text<>'' AND message_id IN (SELECT value FROM json_each(?))").pluck().all(appId, JSON.stringify(messageIds)) as string[];
    },
    context(appId, chatId, topics, limit) {
      const rows = sql(`SELECT ${messageColumns} FROM team_memory_messages WHERE app_id=? AND chat_id=? AND state='processed' AND text<>''
        ORDER BY topic IN (SELECT value FROM json_each(?)) DESC, sent_at DESC LIMIT ?`).all(appId, chatId, JSON.stringify(topics), limit) as MessageRow[];
      return rows.map(message).sort((a, b) => a.sentAt - b.sentAt);
    },
    recent(appId, since, limit) {
      return (sql(`SELECT ${messageColumns} FROM team_memory_messages WHERE app_id=? AND sent_at>=? AND text<>'' ORDER BY sent_at DESC LIMIT ?`).all(appId, since, limit) as MessageRow[]).map(message);
    },
    discard(appId, chatId) {
      transact(() => {
        // 删掉而不是标记：重新开启后还能回填。
        sql("DELETE FROM team_memory_messages WHERE app_id=? AND chat_id=? AND state='pending'").run(appId, chatId);
        sql("UPDATE team_memory_messages SET text='' WHERE app_id=? AND chat_id=? AND text<>''").run(appId, chatId);
      });
    },
    recall(appId, messageId, now) {
      transact(() => {
        sql("UPDATE team_memory_messages SET state='recalled',text='' WHERE app_id=? AND message_id=?").run(appId, messageId);
        const ids = sql('SELECT item_id FROM team_memory_sources WHERE app_id=? AND message_id=?').pluck().all(appId, messageId) as number[];
        sql('DELETE FROM team_memory_sources WHERE app_id=? AND message_id=?').run(appId, messageId);
        for (const id of ids) {
          const row = byId(id), { last, stated } = sql('SELECT MAX(sent_at) AS last, COUNT(*) FILTER (WHERE question=0) AS stated FROM team_memory_sources WHERE item_id=?').get(id) as { last: number; stated: number };
          if (stated) { sql('UPDATE team_memory_items SET last_seen_at=?,revision=revision+1 WHERE id=?').run(last, id); continue; }
          // 只剩提问的，等于没人说过这句话了。
          sql('DELETE FROM team_memory_sources WHERE item_id=?').run(id);
          const live: boolean = isLive(row);
          if (row.status !== 'removed') close(row, 'removed', 'recalled', now);
          erase(id);
          // 还在用的这条撤回了，被它替换掉的旧说法恢复；它自己已经又被替换过的，旧说法改记到最新那条名下。
          for (const old of sql("SELECT * FROM team_memory_items WHERE app_id=? AND replaced_by=? AND status='ended' AND close_reason='replaced'").all(appId, row.number) as ItemRow[]) {
            if (live) reopen(old);
            else if (row.close_reason === 'replaced') sql('UPDATE team_memory_items SET replaced_by=? WHERE id=?').run(row.replaced_by, old.id);
          }
        }
      });
    },
    commit({ appId, messageIds, questions = [], operations, names, chatNames, now }) {
      return transact(() => {
        const rows = pendingRows(appId, messageIds);
        if (rows.some(row => row.state === 'processed' || row.state === 'dropped') || !rows.length) return undefined;
        const usable = new Map(rows.filter(row => row.state === 'pending').map(row => [row.message_id, row]));
        const result = { added: [] as number[], updated: [] as number[], skipped: 0 };
        for (const operation of operations) {
          const found = operation.sources.flatMap(id => usable.get(id) ?? []).sort((a, b) => a.sent_at - b.sent_at);
          const applied = found.length ? apply(appId, operation, found, { names, chatNames, questions }, now) : undefined;
          if (applied?.added) result.added.push(applied.added); else if (applied?.updated) result.updated.push(applied.updated); else result.skipped++;
        }
        finish(appId, messageIds);
        sql('INSERT INTO team_memory_runs(app_id,last_run_at) VALUES (?,?) ON CONFLICT(app_id) DO UPDATE SET last_run_at=excluded.last_run_at').run(appId, now);
        return result;
      });
    },
    failed({ appId, messageIds, error, dropBefore, now }) {
      return transact(() => {
        sql(`UPDATE team_memory_messages SET failed_at=@now,attempts=attempts+1,failing_since=COALESCE(failing_since,@now)
          WHERE app_id=@appId AND state='pending' AND message_id IN (SELECT value FROM json_each(@ids))`).run({ appId, now, ids: JSON.stringify(messageIds) });
        sql('INSERT INTO team_memory_runs(app_id,last_error,last_error_at) VALUES (?,?,?) ON CONFLICT(app_id) DO UPDATE SET last_error=excluded.last_error,last_error_at=excluded.last_error_at').run(appId, error, now);
        return abandon(appId, pendingRows(appId, messageIds).filter(row => row.state === 'pending' && row.failing_since! <= dropBefore), error, now);
      });
    },
    skip(appId, messageIds) {
      sql("UPDATE team_memory_messages SET state='processed',text='' WHERE app_id=? AND state='pending' AND message_id IN (SELECT value FROM json_each(?))").run(appId, JSON.stringify(messageIds));
    },
    postpone(appId) { sql("UPDATE team_memory_messages SET failing_since=NULL WHERE app_id=? AND state='pending' AND failing_since IS NOT NULL").run(appId); },
    drop({ appId, chatIds, queuedBefore, error, now }) {
      const due = sql(`SELECT ${messageColumns} FROM team_memory_messages WHERE app_id=? AND state='pending' AND queued_at<=? AND chat_id IN (SELECT value FROM json_each(?))`);
      if (!chatIds.length) return 0;
      return transact(() => abandon(appId, due.all(appId, queuedBefore, JSON.stringify(chatIds)) as MessageRow[], error, now));
    },
    failures(appId, limit) {
      return sql('SELECT id,at,messages,chats,error FROM team_memory_failures WHERE app_id=? ORDER BY id DESC LIMIT ?').all(appId, limit) as TeamMemoryFailure[];
    },
    organized(appId, through) {
      // 还有失败过的消息留着时，保留最近一次的错误给人看。
      sql(`INSERT INTO team_memory_runs(app_id,organized_through) VALUES (@appId,@through) ON CONFLICT(app_id) DO UPDATE SET organized_through=MAX(COALESCE(organized_through,0),@through)`).run({ appId, through });
      sql(`UPDATE team_memory_runs SET last_error=NULL,last_error_at=NULL WHERE app_id=? AND NOT EXISTS (SELECT 1 FROM team_memory_messages m WHERE m.app_id=team_memory_runs.app_id AND m.state='pending' AND m.attempts>0)`).run(appId);
    },
    runState(appId) {
      const row = sql('SELECT organized_through AS organizedThrough,last_run_at AS lastRunAt,last_error AS lastError,last_error_at AS lastErrorAt FROM team_memory_runs WHERE app_id=?').get(appId) as Record<string, unknown> | undefined;
      return Object.fromEntries(Object.entries(row ?? {}).filter(([, value]) => value !== null)) as TeamMemoryRunState;
    },
    prune(now) {
      transact(() => {
        sql("UPDATE team_memory_messages SET text='' WHERE state='processed' AND text<>'' AND sent_at<?").run(now - contextDays * dayMs);
        sql("DELETE FROM team_memory_messages WHERE state<>'pending' AND queued_at<? AND sent_at<?").run(now - messageDays * dayMs, now - messageDays * dayMs);
        sql('DELETE FROM team_memory_failures WHERE at<?').run(now - messageDays * dayMs);
        sql('DELETE FROM team_memory_digests WHERE created_at<?').run(now - messageDays * dayMs);
      });
    },

    get(appId, number) { const row = byNumber(appId, number); return row && item(row); },
    list({ appId, statuses, kind, query, limit, offset = 0 }) {
      const where = `FROM team_memory_items WHERE app_id=@appId AND (@statuses IS NULL OR status IN (SELECT value FROM json_each(@statuses))) AND (@kind IS NULL OR kind=@kind) AND (@query IS NULL OR instr(lower(content),@query)>0 OR '#'||number=@query)`;
      const values = { appId, statuses: statuses ? JSON.stringify(statuses) : null, kind: kind ?? null, query: query?.trim().toLowerCase() || null };
      return { total: sql(`SELECT COUNT(*) ${where}`).pluck().get(values) as number, items: (sql(`SELECT * ${where} ORDER BY number DESC LIMIT @limit OFFSET @offset`).all({ ...values, limit, offset }) as ItemRow[]).map(item) };
    },
    counts(appId) {
      const found = Object.fromEntries((sql('SELECT status, COUNT(*) AS count FROM team_memory_items WHERE app_id=? GROUP BY status').all(appId) as Array<{ status: string; count: number }>).map(row => [row.status, row.count]));
      return Object.fromEntries(teamMemoryStatuses.map(status => [status, found[status] ?? 0])) as Record<TeamMemoryStatus, number>;
    },
    changes(appId, since) {
      return sql("SELECT COUNT(*) FILTER (WHERE created_at>=@since) AS added, COUNT(*) FILTER (WHERE status='ended' AND closed_at>=@since) AS ended FROM team_memory_items WHERE app_id=@appId").get({ appId, since }) as { added: number; ended: number };
    },
    search(appId, query, limit) {
      const tokens = queryTokens(query, 200);
      if (!tokens.length) return [];
      const rows = sql(`SELECT i.* FROM team_memory_fts f JOIN team_memory_items i ON i.id=f.rowid WHERE team_memory_fts MATCH ? AND i.app_id=? AND i.status IN ${live} ORDER BY bm25(team_memory_fts), i.last_seen_at DESC LIMIT ?`)
        .all(ftsMatch(tokens), appId, limit) as ItemRow[];
      return rows.map(row => ({ item: item(row), matched: matchedQueryTokens(tokens, row.content).map(token => token.text) }));
    },
    expire(appId, { today, staleBefore, now }) {
      const due = `SELECT * FROM team_memory_items WHERE app_id=? AND kind='change' AND status IN ${live} AND (until_date<? OR until_date IS NULL AND last_seen_at<?)`;
      if (!sql(due).get(appId, today, staleBefore)) return [];
      return transact(() => (sql(due).all(appId, today, staleBefore) as ItemRow[]).map(row => { close(row, 'ended', row.until_date ? 'expired' : 'stale', now); return row.number; }));
    },
    act({ appId, number, action, expected = {}, actor, note, today, now }) {
      return transact(() => {
        const row = byNumber(appId, number);
        if (!row) throw new RuntimeError('TEAM_MEMORY_NOT_FOUND', `没有 #${number} 这一条。`, 404);
        for (const [key, revision] of Object.entries(expected)) {
          if (byNumber(appId, Number(key))?.revision !== revision) throw new RuntimeError('TEAM_MEMORY_CHANGED', `#${key} 刚刚被改过，请看过最新内容再操作。`, 409);
        }
        const options = { actor, ...(note ? { note } : {}) };
        if (action === 'delete') {
          if (row.status !== 'removed' || row.close_reason !== 'deleted') close(row, 'removed', 'deleted', now, options);
          sql('DELETE FROM team_memory_sources WHERE item_id=?').run(row.id);
          erase(row.id);
          return item(byId(row.id));
        }
        if (action === 'confirm') {
          if (!row.content || !sources(row.id).length) throw new RuntimeError('TEAM_MEMORY_EMPTY', `#${number} 的原话已经撤回或删除，不能再用。`, 409);
          if (row.kind === 'change' && row.until_date && row.until_date < today) throw new RuntimeError('TEAM_MEMORY_EXPIRED', `#${number} 已经过了截止日期 ${row.until_date}。`, 409);
          for (const other of conflictIds(row.id)) close(byId(other), 'removed', 'conflict', now, { ...options, replacedBy: number });
          // 管理员确认也算又被提到一次，不会因为太久没人说马上又结束。
          sql('UPDATE team_memory_items SET confirmed_at=?,confirmed_by=?,confirmed_name=?,last_seen_at=MAX(last_seen_at,?) WHERE id=?').run(now, actor.id, actor.name ?? null, now, row.id);
          reopen(byId(row.id));
          const old = row.replaces ? byNumber(appId, row.replaces) : undefined;
          if (isLive(old)) close(old, 'ended', 'replaced', now, { actor, replacedBy: number });
          return item(byId(row.id));
        }
        if (!isLive(row)) throw new RuntimeError('TEAM_MEMORY_CLOSED', `#${number} 已经不在使用了。`, 409);
        if (action === 'drop') for (const other of conflictIds(row.id)) close(byId(other), 'removed', 'rejected', now, options);
        if (action === 'end') close(row, 'ended', 'closed', now, options);
        else close(row, 'removed', action === 'dispute' ? 'disputed' : 'rejected', now, options);
        return item(byId(row.id));
      });
    },

    digest(id) { const value = sql('SELECT value_json FROM team_memory_digests WHERE id=?').pluck().get(id) as string | undefined; return value === undefined ? undefined : JSON.parse(value) as TeamMemoryDigest; },
    saveDigest(digest, now) {
      sql('INSERT OR IGNORE INTO team_memory_digests(id,app_id,week,value_json,created_at) VALUES (?,?,?,?,?)').run(digest.id, digest.appId, digest.week, JSON.stringify(digest), now);
      return JSON.parse(sql('SELECT value_json FROM team_memory_digests WHERE id=?').pluck().get(digest.id) as string) as TeamMemoryDigest;
    },
    digestSent(id, messageId) { sql("UPDATE team_memory_digests SET value_json=json_set(value_json,'$.messageId',?) WHERE id=?").run(messageId, id); },
    digestConflicts(id, conflicts) { sql("UPDATE team_memory_digests SET value_json=json_set(value_json,'$.conflicts',json(?)) WHERE id=?").run(JSON.stringify(conflicts), id); },
    digestWeekDone(appId, week) { return Boolean(sql('SELECT 1 FROM team_memory_digests WHERE id=?').get(`week:${appId}:${week}`)); },
    finishDigestWeek(appId, week, now) { sql("INSERT OR IGNORE INTO team_memory_digests(id,app_id,week,value_json,created_at) VALUES (?,?,?,'{}',?)").run(`week:${appId}:${week}`, appId, week, now); }
  };
}
