import { createRequire } from 'node:module';

interface DbRow { sessionId: string; messageId: string; text: string; timeCreated: number }

function openDb(dbPath: string) {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  return new DatabaseSync(dbPath);
}

/** OpenCode 1.x tables: part JOIN message, role inside the message blob. */
export function buildOpenCodeV1Db(dbPath: string, rows: DbRow[]): void {
  const db = openDb(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT,
        parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT,
        data TEXT, time_created INTEGER);
    `);
    const insSession = db.prepare('INSERT OR IGNORE INTO session (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)');
    const insMessage = db.prepare('INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)');
    const insPart = db.prepare('INSERT INTO part (id, message_id, session_id, data, time_created) VALUES (?, ?, ?, ?, ?)');
    for (const row of rows) {
      insSession.run(row.sessionId, '/repo', row.timeCreated, row.timeCreated);
      insMessage.run(row.messageId, row.sessionId, JSON.stringify({ role: 'user' }));
      insPart.run(`prt_${row.messageId}`, row.messageId, row.sessionId,
        JSON.stringify({ type: 'text', text: row.text }), row.timeCreated);
    }
  } finally {
    db.close();
  }
}

/** OpenCode 2.x tables: session_message types its own rows, text at $.text. */
export function buildOpenCodeV2Db(dbPath: string, rows: DbRow[]): void {
  const db = openDb(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT,
        parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT,
        data TEXT, time_created INTEGER);
    `);
    const insSession = db.prepare('INSERT OR IGNORE INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)');
    const insMessage = db.prepare('INSERT INTO session_message (id, session_id, type, data, time_created) VALUES (?, ?, ?, ?, ?)');
    for (const row of rows) {
      insSession.run(row.sessionId, '/repo', row.timeCreated, row.timeCreated);
      insMessage.run(row.messageId, row.sessionId, 'user',
        JSON.stringify({ text: row.text }), row.timeCreated);
    }
  } finally {
    db.close();
  }
}
