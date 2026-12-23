/** The command the host runs: `todos-cli.mjs <create|update> <json>`, with TODOS_FILE in its environment. */
import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { readTodos, versionOf } from './todos.mjs';

const [operation, text] = process.argv.slice(2), { id, data } = JSON.parse(text), file = process.env.TODOS_FILE;
const fail = message => { console.error(message); process.exitCode = 1; };

// One writer at a time. The operating system releases this lock when the process ends, even if it was killed, so it is never left behind.
const lock = new DatabaseSync(`${file}.lock.sqlite`);
lock.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
try {
  const todos = await readTodos(file), now = new Date().toISOString();
  const { expectedVersion, note, signalKey, dedupeKey, ...fields } = data;
  let item;
  if (operation === 'create') {
    // The same click never adds a second item.
    item = todos.items.find(candidate => dedupeKey && candidate.dedupeKey === dedupeKey);
    if (!item) todos.items.push(item = { id: `todo_${randomUUID().slice(0, 8)}`, status: 'open', ...fields, ...(signalKey ? { signalKeys: [signalKey] } : {}), ...(dedupeKey ? { dedupeKey } : {}), createdAt: now, updatedAt: now });
  } else {
    item = todos.items.find(candidate => candidate.id === id);
    if (!item) fail('The todo no longer exists');
    else if (expectedVersion && versionOf(item) !== expectedVersion) { fail('The todo changed in the meantime'); item = undefined; }
    else {
      const { requestedBy: _requestedBy, ...changed } = fields;
      Object.assign(item, changed, { updatedAt: now }, note ? { description: [item.description, note].filter(Boolean).join('\n') } : {});
      if (changed.status === 'open') delete item.closedAt; else if (changed.status) item.closedAt = now;
    }
  }
  if (item) {
    const next = `${file}.${process.pid}.tmp`;
    await writeFile(next, `${JSON.stringify(todos, null, 2)}\n`);
    await rename(next, file);
    console.log(JSON.stringify({ id: item.id, ...(item.url ? { url: item.url } : {}) }));
  }
} finally { lock.close(); }
