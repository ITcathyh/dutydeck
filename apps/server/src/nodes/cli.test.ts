import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { createCliProgram, type CliHandlers } from '../cli-program.js';
import { runNodeJoin, runNodeLeave, runNodeManage, runNodePermissions, runNodeStatus } from './cli.js';
import { databaseIdentity, nodeLinkFile, readNodeLink } from './link-file.js';
import { createJoinCode, createKeyPair, INSTALLATION_KEY } from './protocol.js';

let directory: string;
let database: string;
const main = createKeyPair();
const code = createJoinCode(main.publicKey).code;
const joined = (publicKey = main.publicKey) => vi.fn<typeof fetch>(async () => Response.json({ nodeId: 'node-1a2b3c4d', name: 'laptop', publicKey, protocol: 1 }));

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'dutydeck-node-cli-')));
  database = join(directory, 'dutydeck.db');
  mkdirSync(join(directory, 'code'));
  mkdirSync(join(directory, 'docs'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const join_ = (url: string, input: Parameters<typeof runNodeJoin>[1] = {}, fetcher = joined(), readCode = async () => code) =>
  runNodeJoin(url, { allowDir: [join(directory, 'code')], ...input }, { database, readCode, fetcher });

describe('node command line', () => {
  it('parses repeated directories and passes the positional arguments through', async () => {
    const node = vi.fn<NonNullable<CliHandlers['node']>>();
    const run = (...args: string[]) => createCliProgram('0.0.5', { node }).parseAsync(['node', 'dutydeck', 'node', ...args]);
    await run('join', 'https://main.example.com', '--allow-dir', '/a', '--allow-dir', '/b', '--allow', 'tasks', '--code-fd', '0');
    expect(node).toHaveBeenLastCalledWith('join', ['https://main.example.com'], expect.objectContaining({ allowDir: ['/a', '/b'], allow: 'tasks', codeFd: '0' }));
    await run('rename', 'node-1', '书房电脑');
    expect(node).toHaveBeenLastCalledWith('rename', ['node-1', '书房电脑'], expect.anything());
    await run('dispatch', 'node-1', '--agent', 'codex', '--prompt', 'Fix it', '--wait-online');
    expect(node).toHaveBeenLastCalledWith('dispatch', ['node-1'], expect.objectContaining({ agent: 'codex', prompt: 'Fix it', waitOnline: true }));
  });
});

describe('joining from the command line', () => {
  it('saves a read-only 0600 credential and never prints the private key', async () => {
    const fetcher = joined();
    const result = await join_('https://main.example.com', {}, fetcher);
    const file = nodeLinkFile(database);
    const saved = readNodeLink(file)!;
    expect(saved).toMatchObject({ directories: [join(directory, 'code')], allow: [], allowInsecure: false });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(result)).not.toContain(saved.privateKey);
    expect(String(fetcher.mock.calls[0]![1]!.body)).not.toContain(saved.privateKey);
  });

  it('refuses plain http to another machine before the code is read or sent', async () => {
    const fetcher = joined();
    const readCode = vi.fn(async () => code);
    await expect(join_('http://main.example.com', {}, fetcher, readCode)).rejects.toMatchObject({ code: 'NODE_INSECURE_URL' });
    await expect(join_('http://127.example.com', {}, fetcher, readCode)).rejects.toMatchObject({ code: 'NODE_INSECURE_URL' });
    expect(readCode).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await join_('http://main.example.com', { insecureHttp: true })).toMatchObject({ warning: expect.stringContaining('明文') });
    await runNodeLeave({}, database);
    expect(await join_('http://127.0.0.1:4310')).not.toHaveProperty('warning');
  });

  it('saves nothing when the answering service did not issue the code', async () => {
    await expect(join_('https://main.example.com', {}, joined(createKeyPair().publicKey))).rejects.toMatchObject({ code: 'NODE_MAIN_IDENTITY_MISMATCH' });
    expect(readNodeLink(nodeLinkFile(database))).toBeUndefined();
  });

  it('works with long database names, and checks that the credential can be written before the code is used', async () => {
    database = join(directory, `${'d'.repeat(227)}.db`);
    expect(await join_('https://main.example.com')).toMatchObject({ nodeId: 'node-1a2b3c4d' });
    const fetcher = joined(), readCode = vi.fn(async () => code);
    for (const path of [join(directory, `${'d'.repeat(247)}.db`), join(directory, 'missing', 'dutydeck.db')]) {
      database = path;
      await expect(join_('https://main.example.com', {}, fetcher, readCode)).rejects.toMatchObject({ code: 'NODE_CREDENTIAL_UNWRITABLE' });
    }
    expect(readCode).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('refuses to replace an existing connection, and checks the arguments', async () => {
    await expect(join_('https://main.example.com', { allowDir: [] })).rejects.toMatchObject({ code: 'NODE_ARGUMENT_INVALID' });
    await expect(join_('https://main.example.com', { allow: 'everything' })).rejects.toMatchObject({ code: 'NODE_ARGUMENT_INVALID' });
    await expect(join_('https://main.example.com', { allow: 'approvals' })).rejects.toMatchObject({ code: 'NODE_ARGUMENT_INVALID' });
    await join_('https://main.example.com');
    await expect(join_('https://main.example.com')).rejects.toMatchObject({ code: 'NODE_ALREADY_JOINED' });
  });
});

describe('managing this machine', () => {
  it('changes only what was given and can go back to read-only', async () => {
    await expect(runNodePermissions({}, database)).rejects.toMatchObject({ code: 'NODE_NOT_JOINED' });
    await join_('https://main.example.com', { allow: 'tasks,approvals' });
    expect(await runNodePermissions({ allowDir: [join(directory, 'docs')] }, database)).toEqual({ directories: [join(directory, 'docs')], allow: ['tasks', 'approvals'] });
    expect(await runNodePermissions({ allow: '' }, database)).toEqual({ directories: [join(directory, 'docs')], allow: [] });
    expect(readNodeLink(nodeLinkFile(database))).toMatchObject({ allow: [] });
  });

  it('reports the saved connection without the service, and forgets it on leave', async () => {
    expect(await runNodeStatus({}, database)).toEqual({ joined: false });
    await join_('https://main.example.com');
    const status = await runNodeStatus({ url: 'http://127.0.0.1:1', database }, database, { readToken: () => undefined, fetcher: async () => { throw new Error('refused'); } });
    expect(status).toMatchObject({ joined: true, name: 'laptop', state: 'service-unavailable' });
    expect(JSON.stringify(status)).not.toContain(readNodeLink(nodeLinkFile(database))!.privateKey);
    await runNodeLeave({}, database);
    expect(readNodeLink(nodeLinkFile(database))).toBeUndefined();
    await expect(runNodeLeave({}, database)).rejects.toMatchObject({ code: 'NODE_NOT_JOINED' });
  });

  it('changes only the named database when two instances share a directory', async () => {
    const other = join(directory, 'other.db');
    await join_('https://main.example.com', { allow: 'tasks' });
    await expect(runNodePermissions({ allow: 'tasks,approvals' }, other)).rejects.toMatchObject({ code: 'NODE_NOT_JOINED' });
    await expect(runNodeLeave({}, other)).rejects.toMatchObject({ code: 'NODE_NOT_JOINED' });
    expect(readNodeLink(nodeLinkFile(database))).toMatchObject({ allow: ['tasks'] });
  });
});

describe('naming the instance with --url', () => {
  const url = 'http://127.0.0.1:1';
  const create = async (path: string, installationId: string) => { const repositories = createRepositories(path); await repositories.config.set(INSTALLATION_KEY, installationId); repositories.close(); };
  /** 那个地址上的服务：回答它自己用的是哪个数据库。 */
  const serving = (path: string, installationId: string) => ({ readState: () => undefined, fetcher: (async () => Response.json({ nodes: [], dispatches: [], databaseIdentity: databaseIdentity(path, installationId) })) as typeof fetch });

  it('refuses to touch the credential unless that service uses this very database', async () => {
    const other = join(directory, 'other.db'), copy = join(directory, 'copy.db');
    await create(database, 'installation-a');
    await create(other, 'installation-b');
    copyFileSync(database, copy);
    await join_('https://main.example.com');
    const before = readNodeLink(nodeLinkFile(database));
    const silent = { readState: () => undefined, fetcher: (async () => { throw new Error('refused'); }) as typeof fetch };
    const older = { readState: () => undefined, fetcher: (async () => Response.json({ nodes: [], dispatches: [] })) as typeof fetch };
    for (const service of [serving(other, 'installation-b'), serving(copy, 'installation-a'), silent, older]) {
      await expect(runNodeLeave({ url, database }, database, service)).rejects.toMatchObject({ code: 'NODE_INSTANCE_UNVERIFIED' });
      await expect(runNodePermissions({ url, database, allow: 'tasks' }, database, service)).rejects.toMatchObject({ code: 'NODE_INSTANCE_UNVERIFIED' });
    }
    // 只写地址、没写数据库：不能拿当前环境里的库顶替。
    await expect(runNodeLeave({ url }, database, serving(database, 'installation-a'))).rejects.toMatchObject({ code: 'NODE_DATABASE_REQUIRED' });
    await expect(runNodePermissions({ url, allow: 'tasks' }, database, serving(database, 'installation-a'))).rejects.toMatchObject({ code: 'NODE_DATABASE_REQUIRED' });
    expect(readNodeLink(nodeLinkFile(database))).toEqual(before);
    expect(await runNodePermissions({ url, database, allow: 'tasks' }, database, serving(database, 'installation-a'))).toMatchObject({ allow: ['tasks'] });
    expect(await runNodeLeave({ url, database }, database, serving(database, 'installation-a'))).toMatchObject({ left: true });
    expect(existsSync(nodeLinkFile(database))).toBe(false);
  });

  it('treats an empty --url or --database as a mistake, not as "use the default instance"', async () => {
    await create(database, 'installation-a');
    await join_('https://main.example.com', { allow: 'tasks' });
    const before = readNodeLink(nodeLinkFile(database)), service = serving(database, 'installation-a'), readCode = vi.fn(async () => code);
    for (const target of [{ url: '' }, { url: '', database }, { url, database: '' }, { database: '' }, { url: ' ', database }]) {
      for (const run of [() => runNodeLeave(target, database, service), () => runNodePermissions({ ...target, allow: '' }, database, service), () => runNodeStatus(target, database, service),
        () => runNodeManage('revoke', ['node-1'], target, service), () => runNodeJoin('https://main.example.com', { ...target, allowDir: [directory] }, { database: join(directory, 'new.db'), readCode, runtime: service })]) {
        await expect(run()).rejects.toMatchObject({ code: 'NODE_ARGUMENT_INVALID' });
      }
    }
    expect(readCode).not.toHaveBeenCalled();
    expect(readNodeLink(nodeLinkFile(database))).toEqual(before);
  });

  it('accepts a relative --database that the command line has already resolved', async () => {
    await create(database, 'installation-a');
    await join_('https://main.example.com');
    expect(await runNodePermissions({ url, database: 'dutydeck.db', allow: 'tasks' }, database, serving(database, 'installation-a'))).toMatchObject({ allow: ['tasks'] });
  });

  it('checks the instance before the join code is read', async () => {
    const readCode = vi.fn(async () => code);
    await create(database, 'installation-a');
    await expect(runNodeJoin('https://main.example.com', { url, database, allowDir: [join(directory, 'code')] }, { database, readCode, fetcher: joined(), runtime: serving(database, 'installation-b') })).rejects.toMatchObject({ code: 'NODE_INSTANCE_UNVERIFIED' });
    expect(readCode).not.toHaveBeenCalled();
    expect(existsSync(nodeLinkFile(database))).toBe(false);
  });
});

describe('dispatching from the command line', () => {
  const target = { url: 'http://127.0.0.1:1', agent: 'codex', prompt: 'Fix it' };

  it('gives the id to retry with when the answer is lost', async () => {
    let sent = '';
    const fetcher: typeof fetch = async (_url, init) => { sent = JSON.parse(String(init!.body)).id; throw new Error('socket closed'); };
    const error = await runNodeManage('dispatch', ['node-1'], { ...target, database }, { readToken: () => undefined, fetcher }).catch(cause => cause);
    expect(error).toMatchObject({ code: 'NODE_DISPATCH_UNCONFIRMED' });
    expect(error.message).toContain(`--key ${sent}`);
  });

  it('does not report success without a usable receipt, and keeps the id to retry with', async () => {
    const receipts: Array<(id: string) => Response> = [() => new Response('{"id":"dis', { status: 202 }), () => Response.json({}, { status: 202 }), () => Response.json({ id: 'another-id', state: 'accepted' }, { status: 202 }),
      id => Response.json({ id, state: 'done' }, { status: 202 }), () => new Response('Bad Gateway', { status: 502 })];
    for (const receipt of receipts) {
      let sent = '';
      const fetcher: typeof fetch = async (_url, init) => { sent = JSON.parse(String(init!.body)).id; return receipt(sent); };
      const error = await runNodeManage('dispatch', ['node-1'], { ...target, database }, { readToken: () => undefined, fetcher }).catch(cause => cause);
      expect(error).toMatchObject({ code: 'NODE_DISPATCH_UNCONFIRMED' });
      expect(error.message).toContain(`--key ${sent}`);
    }
    const fetcher: typeof fetch = async () => Response.json({ error: { code: 'NODE_OFFLINE', message: 'offline' } }, { status: 409 });
    await expect(runNodeManage('dispatch', ['node-1'], { ...target, database }, { readToken: () => undefined, fetcher })).rejects.toMatchObject({ code: 'NODE_OFFLINE' });
  });

  it('checks the task before contacting the service', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(runNodeManage('dispatch', ['node-1'], { ...target, prompt: '', database }, { fetcher })).rejects.toMatchObject({ code: 'NODE_ARGUMENT_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
