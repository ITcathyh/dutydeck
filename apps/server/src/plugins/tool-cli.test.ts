import { afterEach, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { pluginToolGrantSchema } from '@dutydeck/shared';
import { createCliProgram } from '../cli-program.js';
import { registerBusinessToolCli } from './tool-cli.js';
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it('CLI forwards only tool input and stable call ID with session and turn capabilities', async () => {
  vi.stubEnv('dutydeck_relay_url', 'http://127.0.0.1:9000/api/relay'); vi.stubEnv('dutydeck_relay_token', 'session');
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ status: 'succeeded' }) })); vi.stubGlobal('fetch', fetcher); vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const program = new Command(); registerBusinessToolCli(program);
  await program.parseAsync(['tool', 'call', 'tickets/close', '--turn', 'attempt', '--call-id', 'stable', '--json', '{"ticket":"T1"}'], { from: 'user' });
  expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:9000/api/plugin-tools/call', { method: 'POST', headers: { authorization: 'Bearer session', 'x-dutydeck-tool-turn': 'attempt', 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'tickets/close', input: { ticket: 'T1' }, callId: 'stable' }) });
});
it('CLI requires trusted session context', async () => {
  vi.stubEnv('dutydeck_relay_url', ''); vi.stubEnv('dutydeck_relay_token', '');
  const program = new Command(); registerBusinessToolCli(program);
  await expect(program.parseAsync(['tool', 'list', '--turn', 'attempt'], { from: 'user' })).rejects.toThrow('PLUGIN_TOOL_CONTEXT_REQUIRED');
});

it.each([
  [['list'], 'list'],
  [['list', '--summary'], 'summary'],
  [['describe', 'tickets/close'], 'describe?tool=tickets%2Fclose'],
  [['manual', 'tickets/close', 'guide'], 'manual?tool=tickets%2Fclose&id=guide']
])('discovers or directly reads with one authorized request: %j', async (args, endpoint) => {
  vi.stubEnv('dutydeck_relay_url', 'http://127.0.0.1:9000/api/relay'); vi.stubEnv('dutydeck_relay_token', 'session');
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ tools: [] }) })); vi.stubGlobal('fetch', fetcher); vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const program = new Command(); registerBusinessToolCli(program);
  await program.parseAsync(['tool', ...args, '--turn', 'attempt'], { from: 'user' });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith(`http://127.0.0.1:9000/api/plugin-tools/${endpoint}`, expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ authorization: 'Bearer session', 'x-dutydeck-tool-turn': 'attempt' }) }));
});

it('explains and manages internal group member grants through the owner API', async () => {
  const { createRepositories } = await import('@dutydeck/storage');
  const { PluginToolGrants } = await import('./tool-grants.js');
  const { registerPluginBusinessToolRoutes } = await import('./tool-routes.js');
  const local = await import('../cli/local-runtime-request.js');
  const app = (await import('fastify')).default();
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  try {
    registerPluginBusinessToolRoutes(app, { grants: new PluginToolGrants(repos.config), service: {} as never, origin: '', authorize: async () => true });
    const request = vi.spyOn(local, 'executeLocalRuntimeRequest').mockImplementation(async ({ method, endpoint, body }) =>
      (await app.inject({ method: method as 'GET' | 'PUT' | 'DELETE', url: endpoint, payload: body as object })).json());
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const run = async (...args: string[]) => {
      await createCliProgram('0').parseAsync(['tool-grant', ...args], { from: 'user' });
      return JSON.parse(String(output.mock.calls.at(-1)![0]));
    };
    const database = '/path/to/dutydeck.db', url = 'http://127.0.0.1:4310';
    for (const lang of ['zh', 'en']) {
      const doc = readFileSync(`docs/${lang}/plugins.md`, 'utf8');
      const json = doc.match(/^dutydeck tool-grant set --database \/path\/to\/dutydeck.db --json '(.+group-ticket-read.+)'$/m)![1]!;
      const grant = JSON.parse(json);
      expect(await run('set', '--database', database, '--json', json)).toEqual({ ...grant, enabled: true });
      expect(await run('list', '--database', database)).toEqual([{ ...grant, enabled: true }]);
      expect(await run('revoke', grant.id, '--database', database)).toMatchObject({ enabled: false });
    }
    await run('list', '--url', url, '--database', database);
    expect(request.mock.calls.map(([o]) => [o.method, o.database])).toEqual(
      ['PUT', 'GET', 'DELETE', 'PUT', 'GET', 'DELETE', 'GET'].map(method => [method, database]));
    expect(request.mock.calls.at(-1)![0].url).toBe(url);
  } finally { await app.close(); repos.close(); }
});

it('explains binding overrides, restart redelivery and revocation in help and both guides', () => {
  const commands = createCliProgram('0').commands.find(cmd => cmd.name() === 'tool-grant')!.commands;
  const help = (name: string) => commands.find(cmd => cmd.name() === name)!.helpInformation().replace(/\s+/g, ' ');
  for (const name of ['list', 'set']) {
    expect(help(name)).toContain('lark_group_members');
    expect(help(name)).toMatch(/human.*allowedBots/);
    expect(help(name)).toMatch(/group.s plugin binding.*disabled/i);
    expect(help(name)).toMatch(/restart.*original message.*original requester/i);
    expect(help(name)).toMatch(/lark_users.*every human.*DM.*excludes bots and automated tasks/);
  }
  expect(help('revoke')).toMatch(/blocks future calls.*submitted writes may still complete/i);
  const zh = readFileSync('docs/zh/plugins.md', 'utf8'), en = readFileSync('docs/en/plugins.md', 'utf8');
  for (const lang of ['zh', 'en']) {
    const guide = readFileSync(`docs/${lang}/plugins.md`, 'utf8');
    expect(guide).toContain('id="group-tool-grants"');
    const users = JSON.parse(guide.match(/^dutydeck tool-grant set --database \/path\/to\/dutydeck.db --json '(.+lark_users.+)'$/m)![1]!);
    expect(pluginToolGrantSchema.parse(users)).toEqual({ ...users, enabled: true });
    expect(guide).toContain('allowedBots');
    for (const page of ['cli', 'lark']) expect(readFileSync(`docs/${lang}/${page}.md`, 'utf8')).toContain('plugins.md#group-tool-grants');
  }
  expect(zh).toMatch(/停用该群的插件绑定/);
  expect(zh).toMatch(/重启.*重投原消息.*原发起人/);
  expect(zh).toMatch(/阻止后续调用.*已提交的写入仍可能完成/);
  expect(en).toMatch(/group.s plugin binding.*disabled/i);
  expect(en).toMatch(/restart.*original message.*original requester/i);
  expect(en).toMatch(/blocks future calls.*submitted writes may still complete/i);
});
