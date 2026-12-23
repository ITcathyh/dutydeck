import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTodos, resource, toFollowup, writable } from './todos.mjs';

const cli = fileURLToPath(new URL('./todos-cli.mjs', import.meta.url));
const fileOf = binding => {
  const file = String(binding.config.file ?? '');
  if (!isAbsolute(file)) throw new Error('TODOS_FILE_REQUIRED');
  return file;
};

/** `todos create --data <json>` or `todos update --id <id> --data <json>`; anything else is refused. */
function resolveTodosCommand(args) {
  const [name, operation, ...rest] = args;
  const names = { create: ['--data'], update: ['--id', '--data'] };
  if (name !== 'todos' || !Object.hasOwn(names, operation) || rest.length !== names[operation].length * 2 || names[operation].some((option, index) => rest[index * 2] !== option)) return undefined;
  const id = operation === 'update' ? rest[1] : undefined;
  let data;
  try { data = JSON.parse(rest.at(-1)); } catch { return undefined; }
  if (id === '' || !data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !writable.includes(key))) return undefined;
  // Rebuilt from what was understood; the original arguments are never passed on.
  // The flag is only needed before Node 22.13, where node:sqlite is not enabled by default.
  return { operation, resources: [resource], command: [process.execPath, '--experimental-sqlite', '--no-warnings', cli, operation, JSON.stringify({ ...(id ? { id } : {}), data })] };
}

export default function register(api) {
  api.registerCredentialProvider({
    id: 'todos',
    async resolveCommand({ args }) { return resolveTodosCommand(args); },
    async issue({ binding }) { return { status: 'issued', env: { TODOS_FILE: fileOf(binding) } }; }
  });

  api.registerFollowupProvider({
    id: 'todos',
    displayName: '示例团队待办',
    async list({ binding, closedSince }) {
      const { items, priorities } = await readTodos(fileOf(binding));
      // Items raised for a signal are always returned, however old, so the same signal is never raised twice.
      const recent = items.filter(item => item.status === 'open' || item.signalKeys?.length || !item.closedAt || Date.parse(item.closedAt) >= Date.parse(closedSince));
      return { items: recent.map(toFollowup), complete: true, ...(priorities ? { priorities } : {}) };
    },
    async get({ binding, id }) {
      const item = (await readTodos(fileOf(binding))).items.find(candidate => candidate.id === id);
      return item && toFollowup(item);
    },
    async signals({ binding, since }) {
      const { signals = [] } = await readTodos(fileOf(binding));
      return { signals: signals.flatMap(({ key, title, url, conclusion, occurrences }) => {
        const recent = occurrences.filter(at => Date.parse(at) >= Date.parse(since)).sort();
        if (!recent.length) return [];
        return [{ key, title, count: recent.length, days: new Set(recent.map(at => at.slice(0, 10))).size, lastAt: recent.at(-1), ...(url ? { url } : {}), ...(conclusion ? { conclusion } : {}) }];
      }) };
    },
    write: {
      credentialProvider: 'todos',
      recordsRequester: true,
      command(change) {
        // Owners are always written here, so a claim cannot lose its owner.
        const { kind, id, ownerRequired: _ownerRequired, ...data } = change;
        return kind === 'create' ? ['todos', 'create', '--data', JSON.stringify(data)] : ['todos', 'update', '--id', id, '--data', JSON.stringify(data)];
      },
      created: output => JSON.parse(output)
    }
  });
}
