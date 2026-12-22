import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCliProgram, type CliHandlers } from '../cli-program.js';
import { runNodeJoin, runNodeLeave, runNodeManage, runNodePermissions, runNodeStatus } from './cli.js';
import { nodeLinkFile, readNodeLink } from './link-file.js';
import { createJoinCode, createKeyPair } from './protocol.js';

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
    runNodeLeave(database);
    expect(await join_('http://127.0.0.1:4310')).not.toHaveProperty('warning');
  });

  it('saves nothing when the answering service did not issue the code', async () => {
    await expect(join_('https://main.example.com', {}, joined(createKeyPair().publicKey))).rejects.toMatchObject({ code: 'NODE_MAIN_IDENTITY_MISMATCH' });
    expect(readNodeLink(nodeLinkFile(database))).toBeUndefined();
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
    runNodeLeave(database);
    expect(readNodeLink(nodeLinkFile(database))).toBeUndefined();
    expect(() => runNodeLeave(database)).toThrow(expect.objectContaining({ code: 'NODE_NOT_JOINED' }));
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

  it('checks the task before contacting the service', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(runNodeManage('dispatch', ['node-1'], { ...target, prompt: '', database }, { fetcher })).rejects.toMatchObject({ code: 'NODE_ARGUMENT_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
