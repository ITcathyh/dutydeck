import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** The only resource there is: one binding points at one file. */
export const resource = 'todos';
/** What a command may set. Everything else in an item stays as it is. */
export const writable = ['title', 'description', 'status', 'owner', 'dueDate', 'priority', 'signalKey', 'note', 'requestedBy', 'dedupeKey', 'expectedVersion'];

export async function readTodos(file) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(data.items)) throw new Error('TODOS_FILE_INVALID');
  return data;
}
/** Changes with every edit, including edits made by hand. */
export const versionOf = item => createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 16);

export function toFollowup(item) {
  const { id, title, status, url, owner, dueDate, priority, updatedAt, closedAt, signalKeys, conclusion } = item;
  // Fields that are missing in the file stay missing: never fill in a guess.
  return Object.fromEntries(Object.entries({ id, title, status, url, owner, dueDate, priority, updatedAt, closedAt, signalKeys, conclusion, version: versionOf(item) }).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}
