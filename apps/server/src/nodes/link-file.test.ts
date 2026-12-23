import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { allowedPath, assertTransportAllowed, mainEndpoint, nodeLinkFile, readNodeLink, resolveAllowedDirectories, writeNodeLink, type NodeLinkConfig } from './link-file.js';
import { createKeyPair } from './protocol.js';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'dd-node-link-'))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const config = (): NodeLinkConfig => ({ version: 1, url: 'https://main.example.com/', nodeId: 'node-00000001', name: 'laptop', privateKey: createKeyPair().privateKey, mainPublicKey: createKeyPair().publicKey, allowInsecure: false, directories: [root], allow: [] });

it('stores the credential beside the database, readable only by its owner', () => {
  const file = nodeLinkFile(join(root, 'dutydeck.db'));
  expect(readNodeLink(file)).toBeUndefined();
  const saved = config();
  writeNodeLink(file, saved);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readNodeLink(file)).toEqual(saved);
  chmodSync(file, 0o644);
  expect(() => readNodeLink(file)).toThrow('chmod 600');
});

it('gives each database in a directory its own credential, however the database is reached', () => {
  const first = join(root, 'a.db'), second = join(root, 'b.db'), alias = join(root, 'alias.db');
  writeFileSync(second, '');
  symlinkSync(second, alias);
  writeNodeLink(nodeLinkFile(first), config());
  expect(readNodeLink(nodeLinkFile(second))).toBeUndefined();
  expect(nodeLinkFile(alias)).toBe(nodeLinkFile(second));
});

it('keeps the credential in the same place when the linked database is created later', () => {
  const real = join(root, 'data', 'real.db'), alias = join(root, 'alias.db'), second = join(root, 'second.db');
  mkdirSync(join(root, 'data'));
  symlinkSync('data/real.db', alias);
  symlinkSync(alias, second);
  const before = [nodeLinkFile(alias), nodeLinkFile(second), nodeLinkFile(real)];
  writeFileSync(real, '');
  expect(before).toEqual(Array(3).fill(nodeLinkFile(real)));
  expect(nodeLinkFile(alias)).toBe(nodeLinkFile(real));
});

it('refuses a credential file that is a symbolic link', () => {
  const target = join(root, 'elsewhere.json'), file = join(root, 'node-link.json');
  writeNodeLink(target, config());
  symlinkSync(target, file);
  expect(() => readNodeLink(file)).toThrow();
});

it('judges directories by their real path', async () => {
  const allowed = join(root, 'code'), secret = join(root, 'secret');
  mkdirSync(join(allowed, 'app'), { recursive: true });
  mkdirSync(secret);
  mkdirSync(join(root, 'code-private'));
  symlinkSync(secret, join(allowed, 'escape'));
  symlinkSync(join(allowed, 'app'), join(root, 'shortcut'));
  const policy = { directories: await resolveAllowedDirectories([allowed]) };
  expect(await allowedPath(allowed, policy)).toBe(allowed);
  expect(await allowedPath(join(allowed, 'app'), policy)).toBe(join(allowed, 'app'));
  expect(await allowedPath(join(root, 'shortcut'), policy)).toBe(join(allowed, 'app'));
  expect(await allowedPath(join(allowed, 'deleted', 'worktree'), policy)).toBe(join(allowed, 'deleted', 'worktree'));
  for (const path of [join(allowed, 'escape'), join(allowed, 'escape', 'missing'), `${allowed}/../secret`, `${allowed}/missing/../../secret`, join(root, 'code-private'), secret, '/', 'code', `${allowed}\0`]) {
    expect(await allowedPath(path, policy), path).toBeUndefined();
  }
  await expect(resolveAllowedDirectories([join(root, 'missing')])).rejects.toMatchObject({ code: 'NODE_DIRECTORY_INVALID' });
});

it('stops matching a directory that is later replaced by a link', async () => {
  const allowed = join(root, 'code'), outside = join(root, 'outside');
  mkdirSync(allowed);
  mkdirSync(outside);
  const policy = { directories: await resolveAllowedDirectories([allowed]) };
  rmSync(allowed, { recursive: true });
  symlinkSync(outside, allowed);
  expect(await allowedPath(allowed, policy)).toBeUndefined();
});

it('requires https away from this computer unless plain http is explicitly allowed', () => {
  for (const url of ['https://main.example.com', 'http://127.0.0.1:4310', 'http://localhost:4310', 'http://[::1]:4310']) expect(() => assertTransportAllowed(new URL(url), false)).not.toThrow();
  expect(() => assertTransportAllowed(new URL('http://main.example.com'), false)).toThrow('--insecure-http');
  expect(() => assertTransportAllowed(new URL('http://main.example.com'), true)).not.toThrow();
  for (const url of ['ftp://main.example.com', 'https://user:pass@main.example.com', 'https://main.example.com/?token=x']) expect(() => assertTransportAllowed(new URL(url), true)).toThrow();
  expect(mainEndpoint('https://main.example.com/dutydeck', '/api/node-link/join').href).toBe('https://main.example.com/dutydeck/api/node-link/join');
});
