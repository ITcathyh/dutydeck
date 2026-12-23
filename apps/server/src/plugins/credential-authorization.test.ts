import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { LocalFileSecretProvider } from '@dutydeck/secret-provider';
import type { CredentialProvider } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { CredentialAuthorizations } from './credential-authorization.js';
import { CredentialDelegations } from './credential-delegations.js';
import { CredentialGrants, credentialGrantId, credentialConfigDigest } from './credential-grants.js';
import { registerPluginCredentialRoutes } from './credential-routes.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });
const base = 'https://desk.example';
const alice = { appId: 'cli_app', openId: 'ou_alice' }, bob = { appId: 'cli_app', openId: 'ou_bob' };

async function harness(provider: Partial<CredentialProvider> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'credential-authorization-')); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' }); cleanup.push(() => repos.close());
  const grants = new CredentialGrants(repos.config, new LocalFileSecretProvider(join(dir, 'secrets'), { createDirectory: true }));
  let now = Date.now();
  const completeAuthorization = vi.fn(async (input: any) => ({ grant: { code: input.params.code, pending: input.pending ?? null }, account: 'a@docs.example' }));
  const entry = { id: 'docs/api', plugin: 'docs', scope: 'global', declaration: { displayName: '文档系统', description: '示例', identity: 'requester' as const, env: ['DOCS_TOKEN'] },
    provider: { id: 'api', issue: async () => ({ status: 'authorization_required' }), beginAuthorization: async ({ state }: any) => ({ url: `https://docs.example/authorize?state=${state}`, pending: { verifier: `pkce-${state}` } }), completeAuthorization, ...provider } as CredentialProvider };
  const links: Array<{ to: string; token: string }> = [];
  const config: Record<string, unknown> = { endpoint: 'https://a.example' };
  const delegations = new CredentialDelegations(repos.config, grants, () => now, async () => credentialConfigDigest(entry.declaration, { config }));
  const make = () => new CredentialAuthorizations({ grants, delegations, now: () => now, binding: async () => ({ bindingId: 'b', config: { ...config } }) as any, call: async (_entry, _stage, work) => work(new AbortController().signal),
    notify: async (requester, text) => { links.push({ to: requester.openId, token: /credential-authorizations\/([A-Za-z0-9_-]{43})/.exec(text)![1]! }); },
    identity: { redirectUri: async () => `${base}/api/credential-authorizations/login/callback`, authorize: (_app: string, _redirect: string, state: string) => state, exchange: async (_app: string, _redirect: string, code: string) => ({ tenant: 'cli_app', subject: `ou_${code}` }) } as any });
  const authorizations = make();
  const request = async (who = alice) => { await authorizations.request(entry, 'b', credentialGrantId('docs/api', 'b', who), { botAppId: 'cli_app' }, who); return links.filter(link => link.to === who.openId).at(-1)!.token; };
  const providerState = async (token: string, nonce: string, login: string) => new URL((await authorizations.finishLogin(await authorizations.startLogin(token, nonce), nonce, login) as { location: string }).location).searchParams.get('state')!;
  return { config, delegations, authorizations, make, grants, links, request, providerState, completeAuthorization, advance: (ms: number) => { now += ms; } };
}
const invalid = { code: 'CREDENTIAL_AUTHORIZATION_INVALID' };

it('binds every step to the link, the browser and the person', async () => {
  const h = await harness();
  const a = await h.request(alice), b = await h.request(bob);
  const login = await h.authorizations.startLogin(a, 'nonce-a');
  // 换浏览器、拿登录 state 冒充外部系统回调、没有 state 都不行；失败的尝试不消耗正确的 state。
  await expect(h.authorizations.finishLogin(login, 'nonce-b', 'alice')).rejects.toMatchObject(invalid);
  await expect(h.authorizations.finishProvider({ state: login, code: 'x' }, 'nonce-a')).rejects.toMatchObject(invalid);
  await expect(h.authorizations.finishProvider({ code: 'x' }, 'nonce-a')).rejects.toMatchObject(invalid);
  const state = new URL((await h.authorizations.finishLogin(login, 'nonce-a', 'alice') as { location: string }).location).searchParams.get('state')!;
  await expect(h.authorizations.finishLogin(login, 'nonce-a', 'alice')).rejects.toMatchObject(invalid);
  // Bob 用自己的链接、Alice 的账号登录：拒绝。
  await expect(h.providerState(b, 'nonce-b', 'alice')).rejects.toMatchObject(invalid);
  await h.authorizations.finishProvider({ state, code: 'code-a' }, 'nonce-a');
  expect(h.completeAuthorization).toHaveBeenCalledTimes(1);
  expect(h.completeAuthorization.mock.calls[0]![0]).toMatchObject({ requester: alice, params: { code: 'code-a' }, pending: { verifier: `pkce-${state}` } });
  expect(h.completeAuthorization.mock.calls[0]![0].params).not.toHaveProperty('state');
  await expect(h.authorizations.finishProvider({ state, code: 'code-a' }, 'nonce-a')).rejects.toMatchObject(invalid);
  expect(await h.grants.load(credentialGrantId('docs/api', 'b', alice))).toMatchObject({ grant: { code: 'code-a' }, record: { openId: 'ou_alice', account: 'a@docs.example' } });
  expect(await h.grants.active()).toHaveLength(1);
});

it('uses the latest click only', async () => {
  const h = await harness(); const token = await h.request();
  const first = await h.authorizations.startLogin(token, 'n1'); await h.authorizations.startLogin(token, 'n2');
  await expect(h.authorizations.finishLogin(first, 'n1', 'alice')).rejects.toMatchObject(invalid);
});

it('expires links and steps, forgets them on restart, and drops them when the person revokes', async () => {
  const h = await harness(); const token = await h.request();
  expect(h.make().describe(token), 'after a restart').toBeUndefined();
  const login = await h.authorizations.startLogin(token, 'n'); h.advance(11 * 60_000);
  await expect(h.authorizations.finishLogin(login, 'n', 'alice')).rejects.toMatchObject(invalid);
  await h.request(); expect(h.links).toHaveLength(1);
  h.advance(20 * 60_000); expect(h.authorizations.describe(token)).toBeUndefined();
  const next = await h.request(); expect(next).not.toBe(token);
  const state = await h.providerState(next, 'n', 'alice');
  h.authorizations.cancel('docs/api', alice);
  await expect(h.authorizations.finishProvider({ state, code: 'x' }, 'n')).rejects.toMatchObject(invalid);
  expect(await h.grants.active()).toEqual([]);
});

it('does not save an authorization revoked while the external system is answering', async () => {
  let finish!: () => void; const waiting = new Promise<void>(done => { finish = done; });
  const h = await harness({ completeAuthorization: async () => { await waiting; return { grant: { ok: true } }; } });
  const state = await h.providerState(await h.request(), 'n', 'alice');
  const rejected = expect(h.authorizations.finishProvider({ state, code: 'x' }, 'n')).rejects.toMatchObject(invalid);
  await new Promise(done => setTimeout(done, 10));
  h.authorizations.cancel('docs/api', alice); finish(); await rejected;
  expect(await h.grants.active()).toEqual([]);
});

it.each(['http://docs.example/authorize?state=STATE', 'javascript:alert(1)//?state=STATE', 'https://user:pw@docs.example/?state=STATE', 'https://docs.example/authorize', 'https://docs.example/?state=other', 'nonsense'])('refuses the authorization address %s', async url => {
  const h = await harness({ beginAuthorization: async ({ state }) => ({ url: url.replace('STATE', state) }) });
  await expect(h.providerState(await h.request(), 'n', 'alice')).rejects.toMatchObject(invalid);
});

it('serves the pages without side effects for previews and only starts from its own form', async () => {
  const h = await harness(); const token = await h.request();
  const app = Fastify(); cleanup.push(() => app.close());
  const warnings: unknown[] = [];
  registerPluginCredentialRoutes(app, { service: { authorizations: h.authorizations } as any, authorize: async () => true, log: { warn: (...args) => { warnings.push(args); } } });
  const start = vi.spyOn(h.authorizations, 'startLogin');
  const head = await app.inject({ method: 'HEAD', url: `/credential-authorizations/${token}` });
  expect(head.statusCode).toBe(200); expect(head.headers['set-cookie']).toBeUndefined();
  const shown = await app.inject(`/credential-authorizations/${token}`);
  expect(shown.headers).toMatchObject({ 'cache-control': 'no-store', 'content-security-policy': expect.stringContaining("frame-ancestors 'none'") });
  const setCookie = String(shown.headers['set-cookie']); expect(setCookie).toMatch(/HttpOnly; SameSite=Lax; Secure$/);
  const nonce = /name="nonce" value="([^"]+)"/.exec(shown.body)![1]!;
  const post = (headers: Record<string, string>, body = `nonce=${nonce}`) => app.inject({ method: 'POST', url: `/api/credential-authorizations/${token}/start`, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, payload: body });
  const cookie = setCookie.split(';')[0]!;
  for (const response of [await post({ cookie }), await post({ cookie, origin: 'https://evil.example' }), await post({ origin: base }), await post({ cookie, origin: base }, 'nonce=other'), await post({ cookie, origin: base }, '')]) expect(response.statusCode).toBe(403);
  expect(start).not.toHaveBeenCalled();
  expect((await post({ cookie, origin: base })).statusCode).toBe(303);
  const missing = await app.inject(`/credential-authorizations/${'x'.repeat(43)}`);
  expect(missing.statusCode).toBe(404); expect(missing.body).toContain('已失效');
  // 意料之外的错误不把原始内容带到页面上。
  vi.spyOn(h.authorizations, 'finishProvider').mockRejectedValue(new Error('secret-from-provider'));
  const failed = await app.inject({ url: '/api/credential-authorizations/provider/callback?state=a&code=b', headers: { cookie } });
  expect(failed.statusCode).toBe(503); expect(failed.body).not.toContain('secret-from-provider');
});

it('does not send a code to a system the administrator switched to in between, or save what it answered', async () => {
  const h = await harness(); const token = await h.request();
  const state = await h.providerState(token, 'n', 'alice'); h.config.endpoint = 'https://b.example';
  await expect(h.authorizations.finishProvider({ state, code: 'x' }, 'n')).rejects.toMatchObject(invalid);
  expect(h.completeAuthorization).not.toHaveBeenCalled(); expect(await h.grants.active()).toEqual([]);
  // 同一条链接重新走一遍，按新配置授权。
  const next = await h.providerState(token, 'n', 'alice');
  h.completeAuthorization.mockImplementationOnce(async () => { h.config.endpoint = 'https://c.example'; return { grant: { code: 'late', pending: null }, account: 'a@docs.example' }; });
  await expect(h.authorizations.finishProvider({ state: next, code: 'x' }, 'n')).rejects.toMatchObject(invalid);
  expect(await h.grants.active()).toEqual([]);
  await h.authorizations.finishProvider({ state: await h.providerState(token, 'n', 'alice'), code: 'x' }, 'n');
  expect(await h.grants.active()).toHaveLength(1);
});

it('ends what was allowed under the previous account when the person signs in with another one', async () => {
  const h = await harness();
  const finish = async (account: string) => { h.completeAuthorization.mockResolvedValueOnce({ grant: { code: account, pending: null }, account }); await h.authorizations.finishProvider({ state: await h.providerState(await h.request(), 'n', 'alice'), code: 'x' }, 'n'); };
  await finish('first@docs.example');
  await h.delegations.confirm({ provider: 'docs/api', displayName: '文档系统', bindingId: 'b', appId: 'cli_app', resources: ['tbl_a'], operations: [{ id: 'create', label: '新增', restricted: false }], days: 30, allowAutomated: false, chatId: 'oc_a', chatType: 'group' }, alice);
  await finish('first@docs.example'); expect(await h.delegations.list()).toHaveLength(1);
  await finish('second@docs.example'); expect(await h.delegations.list()).toEqual([]);
});
