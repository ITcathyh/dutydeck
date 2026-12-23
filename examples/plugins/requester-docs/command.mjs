import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./docs-cli.mjs', import.meta.url));
/** Every supported command, with exactly the options it takes. */
const commands = {
  'records list': { operation: 'read', options: ['table'] },
  'records create': { operation: 'create', options: ['table', 'data'] },
  'records update': { operation: 'update', options: ['table', 'record', 'data'] },
  'records delete': { operation: 'delete', options: ['table', 'record'] },
  'tables alter': { operation: 'schema', options: ['table', 'data'] }
};
const patterns = { table: /^tbl_[a-z0-9]{1,40}$/, record: /^rec_[a-z0-9]{1,40}$/ };
/** Field names that name a resource. Refused so that a payload can never point somewhere else. */
const targeting = /^(?:table|base|app|doc|record|resource|parent|target|link)s?(?:_?(?:id|token|url|ref))?$/i;

/** Whether a value reaches the docs system exactly as written. Rounding a long id or number would write something nobody confirmed; send those as strings. */
const exact = item => item === null || typeof item === 'string' || typeof item === 'boolean'
  || typeof item === 'number' && Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item));

/** A flat object of plain values, or undefined. */
function fields(text) {
  let value;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) return undefined;
  const plain = Object.entries(value).every(([key, item]) => !targeting.test(key.trim()) && key !== '__proto__' && exact(item));
  return plain ? value : undefined;
}

/**
 * Turns `docs <group> <action> --option value` into an operation, a table and a rebuilt command.
 * Anything unexpected returns undefined: unknown or repeated options, extra words, links instead of ids, nested payloads.
 */
export function resolveDocsCommand([name, group, action, ...rest]) {
  const key = `${group} ${action}`;
  const spec = name === 'docs' && Object.hasOwn(commands, key) ? commands[key] : undefined;
  if (!spec) return undefined;
  const values = {};
  for (let index = 0; index < rest.length; index++) {
    const match = /^--([a-z]+)(?:=([\s\S]*))?$/.exec(rest[index]);
    if (!match || !spec.options.includes(match[1]) || Object.hasOwn(values, match[1])) return undefined;
    const value = match[2] ?? rest[++index];
    if (!value || match[2] === undefined && value.startsWith('-')) return undefined;
    values[match[1]] = value;
  }
  if (spec.options.some(option => !Object.hasOwn(values, option))) return undefined;
  if (['table', 'record'].some(option => values[option] !== undefined && !patterns[option].test(values[option]))) return undefined;
  const data = values.data === undefined ? undefined : fields(values.data);
  if (values.data !== undefined && !data) return undefined;
  // Rebuilt from what was understood; the original arguments are never passed on.
  const request = { table: values.table, ...(values.record ? { record: values.record } : {}), ...(data ? { data } : {}) };
  return { operation: spec.operation, resources: [values.table], command: [process.execPath, cli, spec.operation, JSON.stringify(request)] };
}
