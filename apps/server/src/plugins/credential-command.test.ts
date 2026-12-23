import { expect, it } from 'vitest';
// @ts-expect-error 示例插件是纯 JS
import { resolveDocsCommand } from '../../../../examples/plugins/requester-docs/command.mjs';

const target = ['--table', 'tbl_a'], data = ['--data', '{"title":"x"}'];
const create = (...args: string[]) => ['docs', 'records', 'create', ...args];

it('understands each supported command and rebuilds it from what was understood', () => {
  const cases = [
    [['docs', 'records', 'list', ...target], 'read', { table: 'tbl_a' }],
    [create(...target, ...data), 'create', { table: 'tbl_a', data: { title: 'x' } }],
    [create('--data={"title":"--table tbl_b; rm"}', '--table=tbl_a'), 'create', { table: 'tbl_a', data: { title: '--table tbl_b; rm' } }],
    [['docs', 'records', 'delete', ...target, '--record', 'rec_1'], 'delete', { table: 'tbl_a', record: 'rec_1' }],
    [['docs', 'tables', 'alter', ...target, ...data], 'schema', { table: 'tbl_a', data: { title: 'x' } }]
  ] as const;
  for (const [args, operation, request] of cases) {
    const resolved = resolveDocsCommand(args);
    expect(resolved).toMatchObject({ operation, resources: ['tbl_a'] });
    expect(resolved.command.slice(0, 1)).toEqual([process.execPath]);
    expect(resolved.command[2]).toBe(operation); expect(JSON.parse(resolved.command[3])).toEqual(request);
  }
});

it.each<[string, string[]]>([
  ['a repeated option', create(...target, '--table', 'tbl_b', ...data)],
  ['a repeated option in mixed forms', create('--table=tbl_a', '--table', 'tbl_b', ...data)],
  ['a repeated option in the other order', create('--table', 'tbl_a', ...data, '--table=tbl_b')],
  ['an unknown option', create(...target, ...data, '--base', 'tbl_b')],
  ['an option of another command', create(...target, ...data, '--record', 'rec_1')],
  ['an option in different case', create('--Table', 'tbl_b', ...target, ...data)],
  ['a single dash option', create('-t', 'tbl_b', ...target, ...data)],
  ['a missing value that swallows the next option', create('--data', '--table', 'tbl_a')],
  ['an empty value', create('--table=', ...data)],
  ['an extra word', create(...target, ...data, 'tbl_b')],
  ['an end-of-options marker', create(...target, ...data, '--', '--table', 'tbl_b')],
  ['an option before the command', ['docs', '--table', 'tbl_b', 'records', 'create', ...target, ...data]],
  ['an environment assignment', ['DOCS_TABLE=tbl_b', ...create(...target, ...data)]],
  ['the env wrapper', ['env', 'DOCS_TABLE=tbl_b', ...create(...target, ...data)]],
  ['an unexpanded variable', create('--table', '$TABLE', ...data)],
  ['a shell', ['sh', '-c', 'docs records create --table tbl_a']],
  ['another path to the program', ['./docs', 'records', 'create', ...target, ...data]],
  ['a second command after a separator', create(...target, ...data, ';', 'docs', 'records', 'delete')],
  ['a second command inside the id', create('--table', 'tbl_a;docs', ...data)],
  ['a second command on a new line', create('--table', 'tbl_a\ntbl_b', ...data)],
  ['two ids in one value', create('--table', 'tbl_a,tbl_b', ...data)],
  ['a wildcard', create('--table', 'tbl_*', ...data)],
  ['a link', create('--table', 'https://docs.example/t/tbl_a', ...data)],
  ['a short link', create('--table', 'docs.example/s/AbC', ...data)],
  ['an id in different case', create('--table', 'TBL_a', ...data)],
  ['a path in the id', create('--table', 'tbl_a/../tbl_b', ...data)],
  ['a path in the record', ['docs', 'records', 'update', ...target, '--record', '../../tbl_b/records/rec_1', ...data]],
  ['another resource in the payload', create(...target, '--data', '{"table":"tbl_b","title":"x"}')],
  ['another resource under a similar name', create(...target, '--data', '{"tableId":"tbl_b"}')],
  ['another resource in a nested payload', create(...target, '--data', '{"title":{"table":"tbl_b"}}')],
  ['several payloads', create(...target, '--data', '[{"title":"x"},{"table":"tbl_b"}]')],
  ['a prototype key', create(...target, '--data', '{"__proto__":{"table":"tbl_b"}}')],
  ['a payload file', create(...target, '--data', '@/tmp/data.json')],
  ['a payload from standard input', create(...target, '--data', '-')],
  ['a number too long to keep exactly', create(...target, '--data', '{"id":9007199254740993}')],
  ['a negative number too long to keep exactly', create(...target, '--data', '{"id":-9007199254740993}')],
  ['a number that is not finite', create(...target, '--data', '{"amount":1e400}')],
  ['an empty payload', create(...target, '--data', '{}')],
  ['an inherited command name', ['docs', 'constructor', '', ...target]],
  ['nothing', []]
])('refuses %s', (_name, args) => { expect(resolveDocsCommand(args)).toBeUndefined(); });

it('settles duplicate JSON keys before the command runs', () => {
  const { command } = resolveDocsCommand(create(...target, '--data', '{"title":"a","title":"b"}'));
  expect(command[3]).toBe('{"table":"tbl_a","data":{"title":"b"}}');
});

it('passes on ordinary numbers and long ids written as strings unchanged', () => {
  const data = { count: 9007199254740991, price: -12.5, id: '9007199254740993', done: false, note: null };
  expect(JSON.parse(resolveDocsCommand(create(...target, '--data', JSON.stringify(data))).command[3]).data).toEqual(data);
});
