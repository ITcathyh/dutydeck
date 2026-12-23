import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { LocalFileSecretProvider } from '@dutydeck/secret-provider';
import { approvalRulesSchema, roleProfileSchema, RuntimeError, type CredentialProvider, type OperationContent } from '@dutydeck/shared';
import { matchOperationRules, possibleOperationRules, roleBoundaryReason } from '@dutydeck/shared/role-boundary';
import { createRepositories } from '@dutydeck/storage';
import { redactTraceText } from '../platform/secret-redaction.js';
import { credentialConfigDigest, CredentialGrants, credentialGrantId } from './credential-grants.js';
import type { CredentialAuthority } from './credential-identity.js';
import { CredentialProviderRegistry } from './credential-registry.js';
import { PluginCredentialService, type HostedCredentialResult, type IssuedCredential } from './credential-service.js';
import { credentialUseSummary, recentCredentialUses, taskCredentialUses } from './credential-uses.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });
const person = (name: string) => ({ appId: 'cli_app', openId: `ou_${name}` });
const later = () => Date.now() + 60_000;

async function harness(provider: Partial<CredentialProvider> = {}, options: { identity?: 'bot' | 'requester' | 'read_bot_write_requester'; timeoutMs?: number; commandTimeoutMs?: number; webUrl?: boolean; policy?: any; boundary?: { profiles?: any[]; rules?: any[] } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'credential-service-')); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' }); cleanup.push(() => repos.close());
  const grants = new CredentialGrants(repos.config, new LocalFileSecretProvider(join(dir, 'secrets'), { createDirectory: true }));
  const registry = new CredentialProviderRegistry();
  let serial = 0;
  const release = vi.fn(async () => undefined), revokeAuthorization = vi.fn(async () => undefined);
  const issue = vi.fn(async (input: any) => ({ status: 'issued' as const, env: { DOCS_TOKEN: input.identity !== 'requester' ? `token-${input.identity}-shared` : `token-${input.grant.owner}-${++serial}-value` }, expiresAt: later() }));
  registry.add([{ id: 'docs/api', plugin: 'docs', scope: 'global', declaration: { displayName: '文档系统', description: '示例', identity: options.identity ?? 'read_bot_write_requester', identityConfig: 'identity_mode', env: ['DOCS_TOKEN', 'DOCS_URL'],
      operations: { read: { label: '读取', kind: 'read' }, create: { label: '新增', kind: 'write' }, update: { label: '修改', kind: 'write' }, delete: { label: '删除', kind: 'restricted' } } },
    provider: { id: 'api', resolveCommand: async ({ args }: any) => args[0] === 'docs' ? { operation: args[1], resources: args[2].split('+'), command: [process.execPath, '-e', args[3] ?? 'console.log(process.env.DOCS_TOKEN)'] } : undefined, issue, release, revokeAuthorization, beginAuthorization: async () => ({ url: 'https://docs.example' }), completeAuthorization: async () => ({ grant: {} }), ...provider } as CredentialProvider }]);
  let enabled = true;
  let now = Date.now(), access = true;
  const barred = new Set<string>(), openTasks = new Set<string>();
  const saved = { botAppId: 'cli_app', revision: 1, config: { endpoint: 'https://a.example', client_id: 'one' } as Record<string, unknown>, credentials: options.policy ? { api: options.policy } : undefined };
  const binding = { plugin: 'docs', bindingId: 'binding-1', get revision() { return saved.revision; }, get config() { return saved.config; }, getSecret: async () => undefined } as any;
  const invalidTurns = new Set<string>();
  const authorities: Record<string, Omit<CredentialAuthority, 'assertCurrent'>> = {};
  const turnFor = (name: string, requester = true, chatType: 'group' | 'p2p' = 'group') => {
    authorities[name] = { turn: { sessionId: 's', runId: 'r', taskId: `task-${name}`, attemptId: `attempt-${name}`, botAppId: 'cli_app', chatId: 'oc_chat', chatType, workspaceRoot: '/w' },
      ...(requester ? { requester: person(name) } : { refusal: '这一轮是定时或自动触发的，没有可核实的请求人。' }) };
    return name;
  };
  const turns = { resolve: async (_token?: string, name = '') => {
    const found = authorities[name];
    const check = async () => { if (!found || invalidTurns.has(name)) throw new RuntimeError('CREDENTIAL_TURN_EXPIRED', '这一轮已经结束，不能再取外部凭据。', 403); };
    await check();
    return { ...found!, assertCurrent: check };
  } };
  const notify = vi.fn(async (_requester: unknown, _text: string) => undefined), warnings: unknown[] = [];
  /** 真实的匹配规则；确认结果由测试决定。 */
  const boundary = { profiles: (options.boundary?.profiles ?? []).map(item => roleProfileSchema.parse(item)), rules: approvalRulesSchema.parse(options.boundary?.rules ?? []) };
  const approve = vi.fn(async (_operation: OperationContent): Promise<string | undefined> => '「删除」需要指定的人确认：已请 First 确认。');
  const readBoundary = vi.fn(async () => options.boundary && {
    denied: ({ name }: { name: string }) => roleBoundaryReason({ profiles: boundary.profiles }, { tool_name: name, tool_input: {} }, { root: '/' }) || undefined,
    needsApproval: (operation: OperationContent) => [...matchOperationRules(boundary.rules, operation), ...possibleOperationRules(boundary.rules, operation)].length > 0, approve });
  const service = new PluginCredentialService({ boundary: readBoundary, host: { credentialProviders: registry, resolveBinding: async () => enabled ? { ...binding } : undefined, bindings: { get: () => saved } } as any,
    config: repos.config, turns, grants, notify, log: { warn: (...args) => { warnings.push(args); } }, timeoutMs: options.timeoutMs ?? 5_000, commandTimeoutMs: options.commandTimeoutMs, now: () => now++, canUseBot: async (_target, openId) => access && !barred.has(openId), taskOpen: taskId => openTasks.has(taskId), useLimit: 3, personName: async ({ openId }) => openId === 'ou_alice' ? 'Alice' : undefined,
    identity: { redirectUri: async () => { if (options.webUrl === false) throw new Error('no web url'); return 'https://desk.example/api/credential-authorizations/login/callback'; } } as any });
  const configDigest = () => credentialConfigDigest({ identityConfig: 'identity_mode' }, saved);
  const authorize = (name: string, account?: string) => grants.save({ provider: 'docs/api', displayName: '文档系统', bindingId: 'binding-1', configDigest: configDigest(), ...(account ? { account } : {}) }, person(name), { owner: name, refresh: `refresh-${name}-secret` });
  const run = async (name: string, access: 'read' | 'write' = 'write') => await service.issue('t', name, { provider: 'docs/api', access }) as IssuedCredential;
  /** 由宿主执行：操作、资源（多个用 + 连接）、可选的脚本。 */
  const act = async (name: string, ...args: string[]) => (await service.issue('t', name, { provider: 'docs/api', access: 'read', hosted: true, command: ['docs', ...args] }) as HostedCredentialResult).hosted;
  return { approve, readBoundary, boundary, configDigest, repos, grants, service, issue, release, revokeAuthorization, notify, warnings, turnFor, invalidTurns, barred, openTasks, authorities, saved, act, setAccess: (value: boolean) => { access = value; }, advance: (ms: number) => { now += ms; }, authorize, run, disable: () => { enabled = false; },
    finish: (name: string, id: string, code = 0) => service.finish('t', name, id, code), uses: () => recentCredentialUses(repos.config) };
}

it('gives two people asking at the same time their own credentials, every time freshly issued', async () => {
  const h = await harness();
  for (const name of ['alice', 'bob']) { h.turnFor(name); await h.authorize(name); }
  const names = Array.from({ length: 20 }, (_, index) => index % 2 ? 'alice' : 'bob');
  const results = await Promise.all(names.map(name => h.run(name)));
  results.forEach((result, index) => expect(result.env.DOCS_TOKEN).toMatch(new RegExp(`^token-${names[index]}-\\d+-value$`)));
  expect(new Set(results.map(result => result.env.DOCS_TOKEN)).size).toBe(20);
  for (const [input] of h.issue.mock.calls) expect(input.requester.openId).toBe(`ou_${input.grant.owner}`);
});

it('stops a provider that hands one person\'s credential to another', async () => {
  let cached: string | undefined;
  const h = await harness({ issue: async input => ({ status: 'issued', env: { DOCS_TOKEN: cached ??= `token-${(input as any).grant.owner}-cached` }, expiresAt: later() }) });
  for (const name of ['alice', 'bob']) { h.turnFor(name); await h.authorize(name); }
  await h.run('alice');
  await expect(h.run('bob')).rejects.toMatchObject({ code: 'CREDENTIAL_PROVIDER_FAILED' });
  expect((await h.run('alice')).env.DOCS_TOKEN).toBe('token-alice-cached');
});

it('gives nothing out when the turn changes hands or stops while the provider is answering', async () => {
  let answer!: () => void; const waiting = new Promise<void>(done => { answer = done; });
  const h = await harness({ issue: async () => { await waiting; return { status: 'issued', env: { DOCS_TOKEN: 'token-alice-late' }, expiresAt: later() }; } });
  h.turnFor('alice'); await h.authorize('alice');
  const pending = h.run('alice'); const rejected = expect(pending).rejects.toMatchObject({ code: 'CREDENTIAL_TURN_EXPIRED' });
  await new Promise(done => setTimeout(done, 20));
  h.invalidTurns.add('alice'); answer(); await rejected;
  expect(h.release).toHaveBeenCalledWith(expect.objectContaining({ env: { DOCS_TOKEN: 'token-alice-late' } }));
  expect((await h.uses())[0]).toMatchObject({ result: 'refused', code: 'CREDENTIAL_TURN_EXPIRED' });
});

it('gives nothing out when the person revokes while the provider is answering', async () => {
  let answer!: () => void; const waiting = new Promise<void>(done => { answer = done; });
  const h = await harness({ issue: async () => { await waiting; return { status: 'issued', env: { DOCS_TOKEN: 'token-alice-late' }, expiresAt: later(), grant: { owner: 'alice', refresh: 'rotated-after-revoke' } }; } });
  h.turnFor('alice'); const record = await h.authorize('alice');
  const rejected = expect(h.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_REVOKED' });
  await new Promise(done => setTimeout(done, 20));
  await h.service.revokeById(record.id); answer(); await rejected;
  // 迟到的轮换不会让已撤销的授权复活。
  expect(await h.grants.load(record.id)).toBeUndefined();
});

it('uses the bot account without a requester and refuses the personal identity without falling back', async () => {
  const h = await harness();
  h.turnFor('schedule', false); await h.authorize('alice');
  expect((await h.run('schedule', 'read')).env).toEqual({ DOCS_TOKEN: 'token-bot-shared' });
  await expect(h.run('schedule', 'write')).rejects.toMatchObject({ code: 'CREDENTIAL_REQUESTER_REQUIRED', message: expect.stringContaining('定时或自动触发') });
  await expect(h.service.revokeOwn('t', 'schedule', 'docs/api')).rejects.toMatchObject({ code: 'CREDENTIAL_REQUESTER_REQUIRED' });
  expect(h.issue).toHaveBeenCalledTimes(1); expect(h.notify).not.toHaveBeenCalled();
});

it('chooses the identity from the configured mode', async () => {
  for (const [identity, read, write] of [['bot', 'bot', 'bot'], ['requester', 'requester', 'requester'], ['read_bot_write_requester', 'bot', 'requester']] as const) {
    const h = await harness({}, { identity }); h.turnFor('alice'); await h.authorize('alice');
    await h.run('alice', 'read'); await h.run('alice', 'write');
    expect(h.issue.mock.calls.map(([input]) => input.identity)).toEqual([read, write]);
  }
});

it('asks for authorization privately once, and reports why when it cannot', async () => {
  const h = await harness(); h.turnFor('alice');
  const refused = await Promise.all([1, 2, 3].map(() => h.run('alice').catch(error => error)));
  for (const error of refused) { expect(error.code).toBe('CREDENTIAL_AUTHORIZATION_REQUIRED'); expect(error.message).not.toContain('http'); }
  expect(h.notify).toHaveBeenCalledTimes(1);
  expect(h.notify.mock.calls[0]).toEqual([person('alice'), expect.stringContaining('https://desk.example/credential-authorizations/'), expect.any(String)]);
  expect(h.issue).not.toHaveBeenCalled();
  const noUrl = await harness({}, { webUrl: false }); noUrl.turnFor('alice');
  await expect(noUrl.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_WEB_URL_REQUIRED' });
  const blocked = await harness(); blocked.turnFor('alice'); blocked.notify.mockRejectedValueOnce(new Error('not a friend'));
  await expect(blocked.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_NOTICE_FAILED' });
  await expect(blocked.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_AUTHORIZATION_REQUIRED' });
});

it('drops an authorization the external system no longer accepts and asks again', async () => {
  const h = await harness({ issue: async () => ({ status: 'authorization_required' }) });
  h.turnFor('alice'); const record = await h.authorize('alice');
  await expect(h.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_AUTHORIZATION_REQUIRED' });
  expect((await h.grants.get(record.id))?.status).toBe('revoked'); expect(h.notify).toHaveBeenCalledTimes(1);
});

it('refuses a slow provider and aborts the call', async () => {
  let aborted = false;
  const h = await harness({ issue: ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) }, { timeoutMs: 30 });
  h.turnFor('alice'); await h.authorize('alice');
  await expect(h.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_PROVIDER_FAILED', message: expect.stringContaining('限定时间') });
  expect(aborted).toBe(true);
  // 一次超时不挡住同一个人的下一次。
  await expect(h.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_PROVIDER_FAILED' });
});

it.each<[string, unknown]>([
  ['nothing', undefined], ['a string', 'token-alice-raw'], ['an unknown status', { status: 'ok', env: { DOCS_TOKEN: 'token-alice-raw' } }], ['no env', { status: 'issued', expiresAt: 1 }],
  ['an empty env', { status: 'issued', env: {} }], ['an undeclared variable', { status: 'issued', env: { DOCS_TOKEN: 'token-alice-raw', PATH: '/tmp/evil/bin' } }],
  ['an undeclared public variable', { status: 'issued', env: { DOCS_TOKEN: 'token-alice-raw' }, publicEnv: { NODE_OPTIONS: '--require x' } }],
  ['the secret as a public variable', { status: 'issued', env: { DOCS_TOKEN: 'token-alice-raw' }, publicEnv: { DOCS_TOKEN: 'x' } }],
  ['a value too short to redact', { status: 'issued', env: { DOCS_TOKEN: 'short' } }], ['a NUL byte', { status: 'issued', env: { DOCS_TOKEN: 'token\0alice-raw' } }], ['a number', { status: 'issued', env: { DOCS_TOKEN: 12345678 } }],
  ['no expiry', { status: 'issued', env: { DOCS_TOKEN: 'token-alice-raw' }, expiresAt: undefined }], ['a past expiry', { status: 'issued', env: { DOCS_TOKEN: 'token-alice-raw' }, expiresAt: 1 }],
  ['an endless expiry', { status: 'issued', env: { DOCS_TOKEN: 'token-alice-raw' }, expiresAt: Date.now() * 2 }], ['a null grant', { status: 'issued', env: { DOCS_TOKEN: 'token-alice-raw' }, grant: null }]
])('refuses a provider answering with %s and keeps its content out of errors, logs and audit', async (_name, answer) => {
  const h = await harness({ issue: async () => (answer && typeof answer === 'object' ? { expiresAt: later(), ...answer } : answer) as any });
  h.turnFor('alice'); await h.authorize('alice');
  const error = await h.run('alice').catch(caught => caught);
  expect(error).toMatchObject({ code: 'CREDENTIAL_PROVIDER_FAILED' });
  for (const text of [error.message, JSON.stringify(h.warnings), JSON.stringify(await h.uses())]) expect(text).not.toContain('token-alice');
});

it('never repeats what a provider threw', async () => {
  const h = await harness({ issue: async () => { throw new RuntimeError('CREDENTIAL_LEAK', 'Bearer token-alice-thrown', 500); } });
  h.turnFor('alice'); await h.authorize('alice');
  const error = await h.run('alice').catch(caught => caught);
  expect(error.code).toBe('CREDENTIAL_PROVIDER_FAILED');
  for (const text of [error.message, error.stack, String(error.cause), JSON.stringify(h.warnings), JSON.stringify(await h.uses())]) expect(text).not.toContain('token-alice-thrown');
});

it('ends each use with the command, the turn, a revocation or shutdown, and records who used what', async () => {
  const h = await harness();
  for (const name of ['alice', 'bob']) { h.turnFor(name); await h.authorize(name); }
  const ok = await h.run('alice'), failed = await h.run('alice'), open = await h.run('alice', 'read');
  // 别人的一轮、编号不对、重复回报都改不了记录。
  await h.finish('bob', ok.useId, 1); await h.finish('alice', 'missing', 1); expect(h.release).not.toHaveBeenCalled();
  await h.finish('alice', ok.useId); await h.finish('alice', failed.useId, 7); await h.finish('alice', ok.useId, 9);
  expect(h.release).toHaveBeenCalledTimes(2);
  await h.service.taskSettled('task-alice'); expect(h.release).toHaveBeenCalledTimes(3);
  const revoked = await h.run('bob');
  expect(await h.service.revokeOwn('t', 'bob', 'docs/api')).toEqual({ revoked: 1 });
  expect(h.release).toHaveBeenCalledTimes(4); expect(h.revokeAuthorization).toHaveBeenCalledWith(expect.objectContaining({ requester: person('bob'), grant: expect.objectContaining({ owner: 'bob' }) }));
  await expect(h.run('bob')).rejects.toMatchObject({ code: 'CREDENTIAL_AUTHORIZATION_REQUIRED' });
  // Bob 撤销不影响 Alice。
  const last = await h.run('alice'); await h.service.close(); expect(h.release).toHaveBeenCalledTimes(5);

  const uses = Object.fromEntries((await h.uses()).map(use => [use.id, use]));
  expect(uses[ok.useId]).toEqual({ id: ok.useId, provider: 'docs/api', displayName: '文档系统', identity: 'requester', access: 'write', requesterOpenId: 'ou_alice', appId: 'cli_app', chatId: 'oc_chat',
    sessionId: 's', taskId: 'task-alice', attemptId: 'attempt-alice', result: 'succeeded', exitCode: 0, startedAt: expect.any(String), finishedAt: expect.any(String) });
  expect(uses[failed.useId]).toMatchObject({ result: 'failed', exitCode: 7 });
  expect([open, revoked, last].map(item => uses[item.useId]!.result)).toEqual(['unreported', 'unreported', 'unreported']);
  expect(JSON.stringify(uses)).not.toMatch(/token-|refresh-/);
  expect(credentialUseSummary(await taskCredentialUses(h.repos.config, 'task-alice'))).toBe('外部系统身份：文档系统用请求人本人（含写入）；文档系统用机器人账号（只读）');
  expect(credentialUseSummary((await h.uses()).filter(use => use.result === 'refused'))).toBeUndefined();
  // 签发过的凭据即使被别处记下来，写入事件和日志前也会抹掉。
  expect(redactTraceText(`echo ${ok.env.DOCS_TOKEN}`)).toBe('echo [REDACTED]');
});

it('refuses a disabled or unknown system before asking the provider', async () => {
  const h = await harness(); h.turnFor('alice'); await h.authorize('alice');
  await expect(h.service.issue('t', 'alice', { provider: 'docs/none', access: 'read' })).rejects.toMatchObject({ code: 'CREDENTIAL_PROVIDER_NOT_FOUND' });
  h.disable();
  await expect(h.run('alice', 'read')).rejects.toMatchObject({ code: 'CREDENTIAL_PROVIDER_DISABLED' });
  expect(h.issue).not.toHaveBeenCalled();
});

it('shows people only their own authorization, and the external account only in private chat', async () => {
  const h = await harness(); h.turnFor('alice'); h.turnFor('bob');
  await h.grants.save({ provider: 'docs/api', displayName: '文档系统', bindingId: 'binding-1', configDigest: h.configDigest(), account: 'alice@docs.example' }, person('alice'), { owner: 'alice' });
  expect((await h.service.list('t', 'alice')).providers).toEqual([expect.objectContaining({ id: 'docs/api', read: 'bot', write: 'requester', authorized: true })]);
  expect(JSON.stringify(await h.service.list('t', 'alice'))).not.toContain('alice@');
  expect((await h.service.list('t', 'bob')).providers[0]!.authorized).toBe(false);
  h.turnFor('alice', true, 'p2p');
  expect((await h.service.list('t', 'alice')).providers[0]!.account).toBe('alice@docs.example');
  expect(new Set([credentialGrantId('docs/api', 'b', person('alice')), credentialGrantId('docs/api', 'b', person('bob')), credentialGrantId('docs/api', 'c', person('alice')), credentialGrantId('docs/api', 'b', { appId: 'cli_b', openId: 'ou_alice' })]).size).toBe(4);
});

const preset = (extra: Record<string, unknown> = {}, operations: Record<string, string> = { read: 'bot', create: 'owner', update: 'owner' }) => ({ operations, owner: { enabled: true, openId: 'ou_owner', resources: ['tbl_a', 'tbl_b'], allowAutomated: false, ...extra } });
const code = (work: Promise<unknown>) => work.then(() => 'ok', error => error.code);

it('runs an operation inside the preset as the machine owner and records both people', async () => {
  const h = await harness({ issue: async input => input.identity === 'owner' ? { status: 'issued', env: { DOCS_TOKEN: 'token-owner-local' }, publicEnv: { DOCS_URL: 'https://docs.example' } } : { status: 'issued', env: { DOCS_TOKEN: 'token-bot-shared' } } }, { policy: preset() });
  h.turnFor('alice');
  expect(await h.act('alice', 'create', 'tbl_a+tbl_b', 'console.log(process.env.DOCS_TOKEN, process.env.DOCS_URL, process.cwd()); console.error(process.env.DOCS_TOKEN); process.exitCode = 3')).toEqual({ exitCode: 3, stdout: '[REDACTED] https://docs.example /\n', stderr: '[REDACTED]\n',
    info: { requester: { openId: 'ou_alice', name: 'Alice' }, identity: 'owner', actingAs: { openId: 'ou_owner' }, operation: '新增', resources: ['tbl_a', 'tbl_b'] } });
  expect((await h.uses())[0]).toMatchObject({ requesterOpenId: 'ou_alice', requesterName: 'Alice', identity: 'owner', actingAs: { openId: 'ou_owner' }, access: 'write', result: 'failed', exitCode: 3 });
  expect(credentialUseSummary(await h.uses())).toBe('外部系统身份：应 Alice 的要求，用 ou_owner 的身份访问文档系统（新增）');
  expect(h.notify).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledTimes(1);
});

it('works when the command reads the owner login from the machine itself, without the Agent or daemon environment', async () => {
  const h = await harness({ issue: async () => ({ status: 'issued', env: {} }) }, { policy: preset() }); h.turnFor('alice');
  vi.stubEnv('DUTYDECK_DATABASE_URL', 'x'); vi.stubEnv('SOME_DAEMON_SECRET', 'y'); cleanup.push(() => { vi.unstubAllEnvs(); });
  const names = JSON.parse((await h.act('alice', 'create', 'tbl_a', 'console.log(JSON.stringify(Object.keys(process.env)))')).stdout);
  expect(names).toContain('PATH'); expect(names).not.toContain('SOME_DAEMON_SECRET'); expect(names).not.toContain('DUTYDECK_DATABASE_URL');
});

it('refuses anything outside the preset before asking for a credential', async () => {
  const h = await harness({}, { policy: preset({ chats: ['oc_chat'] }) }); h.turnFor('alice'); h.turnFor('schedule', false);
  expect(await code(h.act('alice', 'create', 'tbl_c'))).toBe('CREDENTIAL_RESOURCE_DENIED');
  expect(await code(h.act('alice', 'create', 'tbl_a+tbl_c'))).toBe('CREDENTIAL_RESOURCE_DENIED');
  expect(await code(h.act('alice', 'delete', 'tbl_a'))).toBe('CREDENTIAL_OPERATION_DENIED');
  expect(await code(h.service.issue('t', 'alice', { provider: 'docs/api', access: 'write', command: ['sh', '-c', 'docs'] }))).toBe('CREDENTIAL_COMMAND_UNRECOGNIZED');
  expect(await code(h.run('alice'))).toBe('CREDENTIAL_COMMAND_UNRECOGNIZED');
  expect(await code(h.act('schedule', 'create', 'tbl_a'))).toBe('CREDENTIAL_REQUESTER_REQUIRED');
  h.authorities.alice!.turn.chatId = 'oc_other'; expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_CHAT_DENIED');
  expect(h.issue).not.toHaveBeenCalled(); expect(h.notify).not.toHaveBeenCalled();
});

it.each<[string, unknown]>([
  ['an undeclared operation', { operation: 'drop', resources: ['tbl_a'], command: ['/bin/true'] }], ['an inherited operation name', { operation: 'constructor', resources: ['tbl_a'], command: ['/bin/true'] }],
  ['no resource', { operation: 'create', resources: [], command: ['/bin/true'] }], ['a wildcard', { operation: 'create', resources: ['tbl_*'], command: ['/bin/true'] }], ['a link', { operation: 'create', resources: ['https://docs.example/tbl_a'], command: ['/bin/true'] }],
  ['a relative program', { operation: 'create', resources: ['tbl_a'], command: ['docs'] }], ['a NUL byte', { operation: 'create', resources: ['tbl_a'], command: ['/bin/true', 'a\0b'] }], ['no command', { operation: 'create', resources: ['tbl_a'] }]
])('refuses a provider that resolves a command to %s', async (_name, answer) => {
  const h = await harness({ resolveCommand: async () => answer as any }, { policy: preset({}, { create: 'owner' }) }); h.turnFor('alice');
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_PROVIDER_FAILED'); expect(h.issue).not.toHaveBeenCalled();
});

it('opens scheduled and bot-started turns only when allowed, never turns that failed verification', async () => {
  const h = await harness({}, { policy: preset({ allowAutomated: true }) }); h.turnFor('unverified', false); h.turnFor('schedule', false); h.authorities.schedule!.automated = true;
  expect(await code(h.act('unverified', 'create', 'tbl_a'))).toBe('CREDENTIAL_REQUESTER_REQUIRED');
  expect((await h.act('schedule', 'create', 'tbl_a')).info).toMatchObject({ requester: '自动触发，没有请求人', actingAs: { openId: 'ou_owner' } });
  expect(credentialUseSummary(await h.uses())).toContain('应 自动触发的任务 的要求，用 ou_owner 的身份');
  h.saved.credentials!.api.owner.allowAutomated = false; expect(await code(h.act('schedule', 'create', 'tbl_a'))).toBe('CREDENTIAL_REQUESTER_REQUIRED');
});

it('never falls through to another identity when the configured one fails', async () => {
  const identities: string[] = [];
  const h = await harness({ issue: async input => { identities.push(input.identity); return { status: 'authorization_required' }; } }, { policy: preset({}, { read: 'bot', create: 'owner', update: 'requester' }) });
  h.turnFor('alice'); await h.authorize('alice');
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_IDENTITY_LOGIN_EXPIRED');
  expect(await code(h.act('alice', 'update', 'tbl_a'))).toBe('CREDENTIAL_AUTHORIZATION_REQUIRED');
  expect(await code(h.act('alice', 'read', 'tbl_a'))).toBe('CREDENTIAL_PROVIDER_FAILED');
  expect(identities).toEqual(['owner', 'requester', 'bot']);
});

it('tells the owner privately once when the login expires, even with parallel attempts, and again only after it recovered', async () => {
  let valid = false;
  const h = await harness({ issue: async () => valid ? { status: 'issued', env: {} } : { status: 'authorization_required' } }, { policy: preset() }); h.turnFor('alice');
  await Promise.all([1, 2, 3].map(() => code(h.act('alice', 'create', 'tbl_a'))));
  expect(h.notify).toHaveBeenCalledTimes(1); expect(h.notify.mock.calls[0]![0]).toEqual({ appId: 'cli_app', openId: 'ou_owner' });
  valid = true; expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('ok');
  valid = false; await code(h.act('alice', 'create', 'tbl_a')); expect(h.notify).toHaveBeenCalledTimes(2);
});

it('refuses when the configuration changes while the provider answers, and right after the owner disables it', async () => {
  let answer!: () => void; const waiting = new Promise<void>(done => { answer = done; });
  const h = await harness({ issue: async () => { await waiting; return { status: 'issued', env: {} }; } }, { policy: preset() }); h.turnFor('alice');
  const pending = code(h.act('alice', 'create', 'tbl_a')); await new Promise(done => setTimeout(done, 20));
  h.saved.revision = 2; h.saved.credentials!.api.owner.enabled = false; answer();
  expect(await pending).toBe('CREDENTIAL_PROVIDER_DISABLED');
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_DELEGATION_DISABLED');
});

it('stops a running command with its turn or its time limit and says the result is unknown', async () => {
  const h = await harness({}, { policy: preset() }); h.turnFor('alice');
  const pending = code(h.act('alice', 'create', 'tbl_a', 'setInterval(() => {}, 1000)'));
  await vi.waitFor(async () => expect((await h.uses())[0]?.result).toBe('issued')); await new Promise(done => setTimeout(done, 200));
  await h.service.taskSettled('task-alice'); expect(await pending).toBe('CREDENTIAL_COMMAND_STOPPED');
  const slow = await harness({}, { policy: preset(), commandTimeoutMs: 300 }); slow.turnFor('alice');
  expect(await slow.act('alice', 'create', 'tbl_a', 'setInterval(() => {}, 1000)')).toMatchObject({ exitCode: 124, info: { warning: expect.stringContaining('结果未知') } });
});

const delegated = { operations: { create: 'delegate', update: 'delegate', delete: 'delegate' } };
const scope = (extra: Record<string, unknown> = {}) => ({ provider: 'docs/api', displayName: '文档系统', bindingId: 'binding-1', appId: 'cli_app', resources: ['tbl_a'], operations: [{ id: 'create', label: '新增', restricted: false }], days: 30, allowAutomated: false, chatId: 'oc_chat', chatType: 'group' as const, ...extra });

it('writes as the person who confirmed, within that scope and time only', async () => {
  const h = await harness({}, { policy: delegated }); h.turnFor('alice'); await h.authorize('bob');
  const day = 24 * 60 * 60_000;
  const item = await h.service.delegations.confirm(scope(), person('bob'));
  expect((await h.act('alice', 'create', 'tbl_a')).info).toMatchObject({ requester: { openId: 'ou_alice' }, identity: 'delegate', actingAs: { openId: 'ou_bob' } });
  expect(h.issue.mock.calls[0]![0]).toMatchObject({ identity: 'requester', requester: person('bob'), grant: { owner: 'bob' } });
  for (const [operation, resource] of [['update', 'tbl_a'], ['create', 'tbl_b'], ['create', 'tbl_a+tbl_b'], ['delete', 'tbl_a']] as const) expect(await code(h.act('alice', operation, resource)), `${operation} ${resource}`).toBe('CREDENTIAL_DELEGATION_REQUIRED');
  // 换了绑定、失去机器人使用权、外部授权没了，都不能再用。
  h.setAccess(false); expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_DELEGATOR_UNAVAILABLE'); h.setAccess(true);
  // 到期前只提醒本人一次；到期后说明原因；续期后恢复。
  await h.service.remindExpiring(); expect(h.notify).not.toHaveBeenCalled();
  h.advance(28 * day); await h.service.remindExpiring(); await h.service.remindExpiring();
  expect(h.notify.mock.calls.map(call => call[0])).toEqual([person('bob')]);
  h.advance(3 * day); expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_DELEGATION_EXPIRED');
  expect((await h.service.delegations.confirm(scope(), person('bob'))).id).toBe(item.id); expect(await h.service.delegations.list()).toHaveLength(1);
  expect(await code(h.act('alice', 'create', 'tbl_a'))).not.toBe('CREDENTIAL_DELEGATION_EXPIRED');
  await expect(h.service.delegations.confirm(scope({ resources: ['tbl_a', 'tbl_z'] }), person('alice'))).rejects.toMatchObject({ code: 'CREDENTIAL_DELEGATION_CONFLICT' });
});

it('ends a delegation with the person\'s own authorization or by an administrator, also while it is being used', async () => {
  let answer!: () => void; const waiting = new Promise<void>(done => { answer = done; });
  const h = await harness({ issue: async () => { await waiting; return { status: 'issued', env: { DOCS_TOKEN: 'token-bob-late-0001' }, expiresAt: later() }; } }, { policy: delegated });
  h.turnFor('alice'); h.turnFor('bob'); await h.authorize('bob'); const { id } = await h.service.delegations.confirm(scope(), person('bob'));
  const pending = code(h.act('alice', 'create', 'tbl_a')); await new Promise(done => setTimeout(done, 20));
  expect(await h.service.revokeById(id)).toEqual({ revoked: 1 }); answer(); expect(await pending).toBe('CREDENTIAL_REVOKED');
  await h.service.delegations.confirm(scope(), person('bob'));
  expect(await h.service.revokeOwn('t', 'bob', 'docs/api')).toEqual({ revoked: 1, delegationsRevoked: 1 });
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_DELEGATION_REQUIRED');
});

it('lets people offer only their own identity, for operations opened by the administrator, with high-risk ones named apart', async () => {
  const h = await harness({}, { policy: { ...delegated, operations: { ...delegated.operations, read: 'bot' } } }); h.turnFor('bob'); h.turnFor('schedule', false);
  const ask = (name: string, input: Record<string, unknown> = {}) => code(h.service.requestDelegation('t', name, { provider: 'docs/api', resources: ['tbl_a'], days: 30, allowAutomated: false, ...input }));
  expect(await ask('schedule')).toBe('CREDENTIAL_REQUESTER_REQUIRED');
  for (const bad of [{ operations: ['read'] }, { operations: ['delete'] }, { operations: ['drop'] }, { resources: ['tbl_*'] }, { resources: ['https://docs.example/a'] }, { chats: ['somewhere'] }]) expect(await ask('bob', bad), JSON.stringify(bad)).toBe('CREDENTIAL_DELEGATION_INVALID');
  expect(h.notify).not.toHaveBeenCalled();
  expect(await ask('bob', { restricted: ['delete'], chats: ['current'] })).toBe('ok');
  expect(h.notify.mock.calls[0]![0]).toEqual(person('bob')); expect(h.notify.mock.calls[0]![1]).toContain('操作：新增、修改\n高危操作：删除\n');
  expect(await h.service.delegations.list()).toEqual([]);
});

it('survives a command that cannot be started, including oversized arguments from the Agent', async () => {
  const h = await harness({}, { policy: preset() }); h.turnFor('alice');
  expect(await code(h.act('alice', 'create', 'tbl_a', 'x'.repeat(300_000)))).toBe('CREDENTIAL_COMMAND_FAILED');
  expect((await h.uses())[0]).toMatchObject({ result: 'failed' }); expect(h.release).toHaveBeenCalledTimes(1);
  expect((await h.act('alice', 'create', 'tbl_a')).exitCode).toBe(0);
});

/** 甲的一轮里并入了别人的插话：请求人本人的身份不可用，其余信息照实给出。 */
const interject = (h: Awaited<ReturnType<typeof harness>>, mixed: Record<string, unknown>) => { const { requester: _requester, ...rest } = h.authorities.alice!; h.authorities.alice = { ...rest, refusal: '这一轮并入了其他人的插话。', mixed: { requester: person('alice'), contributors: [person('bob'), person('carol')], unverified: false, ...mixed } }; };

it('keeps writing as the machine owner when others add to the turn, and names everybody involved', async () => {
  const h = await harness({}, { policy: preset({}, { read: 'bot', create: 'owner', update: 'requester' }) }); h.turnFor('alice'); await h.authorize('alice'); interject(h, {});
  expect((await h.act('alice', 'create', 'tbl_a')).info).toEqual({ requester: { openId: 'ou_alice', name: 'Alice' }, contributors: [{ openId: 'ou_bob' }, { openId: 'ou_carol' }], identity: 'owner', actingAs: { openId: 'ou_owner' }, operation: '新增', resources: ['tbl_a'] });
  expect((await h.uses())[0]).toMatchObject({ requesterOpenId: 'ou_alice', contributors: [{ openId: 'ou_bob' }, { openId: 'ou_carol' }], actingAs: { openId: 'ou_owner' }, result: 'succeeded' });
  expect(credentialUseSummary(await h.uses())).toBe('外部系统身份：应 Alice 的要求（ou_bob、ou_carol 中途补充），用 ou_owner 的身份访问文档系统（新增）');
  expect(await h.service.list('t', 'alice')).toMatchObject({ askedBy: { requester: { openId: 'ou_alice' }, contributors: [{ openId: 'ou_bob' }, { openId: 'ou_carol' }] }, requester: { unavailable: expect.any(String) } });
  // 范围照样收紧，请求人本人的身份照样不能用。
  expect(await code(h.act('alice', 'create', 'tbl_z'))).toBe('CREDENTIAL_RESOURCE_DENIED');
  expect(await code(h.act('alice', 'update', 'tbl_a'))).toBe('CREDENTIAL_REQUESTER_REQUIRED');
  expect(h.notify).not.toHaveBeenCalled();
});

it('refuses the machine owner identity when somebody who added to the turn cannot be verified or may not use the bot', async () => {
  const h = await harness({}, { policy: preset({ allowAutomated: true }) }); h.turnFor('alice'); interject(h, { unverified: true });
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_CONTRIBUTOR_DENIED');
  interject(h, {}); h.barred.add('ou_carol'); expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_CONTRIBUTOR_DENIED'); h.barred.clear();
  interject(h, { requester: undefined }); expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_REQUESTER_REQUIRED');
  expect(h.issue).not.toHaveBeenCalled();
  // 定时任务里有人补充：仍按「是否允许自动触发」判断。
  interject(h, { requester: undefined, automated: true }); expect((await h.act('alice', 'create', 'tbl_a')).info).toMatchObject({ requester: '自动触发，没有请求人', contributors: [{ openId: 'ou_bob' }, { openId: 'ou_carol' }] });
  h.saved.credentials!.api.owner.allowAutomated = false; expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_REQUESTER_REQUIRED');
});

it('keeps a personal delegation closed once others add to the turn', async () => {
  const h = await harness({}, { policy: delegated }); h.turnFor('alice'); await h.authorize('bob'); await h.service.delegations.confirm(scope(), person('bob')); interject(h, {});
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_REQUESTER_REQUIRED');
});

it('needs no Web address, redirect registration or secret directory to write as the machine owner', async () => {
  const h = await harness({ issue: async () => ({ status: 'issued', env: {} }) }, { policy: preset(), webUrl: false }); h.turnFor('alice');
  vi.spyOn(h.grants, 'load').mockRejectedValue(new Error('no secret directory')); vi.spyOn(h.grants, 'save').mockRejectedValue(new Error('nothing may be stored'));
  expect((await h.act('alice', 'create', 'tbl_a')).exitCode).toBe(0);
});

it('keeps a fixed number of finished audit records and never touches those still in use', async () => {
  const h = await harness({}, { identity: 'bot' });
  for (const name of ['old', 'open', 'crashed', 'busy']) { h.turnFor(name); h.advance(1); const { useId } = await h.run(name); if (name === 'old') await h.finish('old', useId); }
  h.openTasks.add('task-open');
  // 模拟服务异常退出：记录还是「已签发」，但进程里已经没有这次使用。
  (h.service as any).live = new Map([...(h.service as any).live].filter(([, live]: any) => live.use.taskId === 'task-busy'));
  h.turnFor('alice'); for (let index = 0; index < 3; index++) { h.advance(1); await h.finish('alice', (await h.run('alice')).useId); }
  expect(await h.service.pruneUses()).toBe(2);
  expect((await h.uses()).map(use => [use.taskId, use.result])).toEqual([['task-alice', 'succeeded'], ['task-alice', 'succeeded'], ['task-alice', 'succeeded'], ['task-busy', 'issued'], ['task-open', 'issued']]);
  // 任务结束后才轮到它：先补上结局，再按条数清理。
  h.openTasks.clear(); expect(await h.service.pruneUses()).toBe(1);
  expect((await h.uses()).map(use => use.taskId)).toEqual(['task-alice', 'task-alice', 'task-alice', 'task-busy']);
  await h.service.close(); expect((await h.uses()).at(-1)).toMatchObject({ taskId: 'task-busy', result: 'unreported' });
});

const deleteRule = { id: 'delete', category: { id: 'delete', name: '删除' }, approvers: { users: [{ openId: 'ou_first', name: 'First' }] } };
const guarded = { operations: { read: 'bot', create: 'owner', delete: 'owner' }, owner: { enabled: true, openId: 'ou_owner', resources: ['tbl_a', 'tbl_b'] } };

it('asks for confirmation after resolving the operation and before obtaining a credential, with everything the approver needs', async () => {
  const h = await harness({}, { policy: guarded, boundary: { rules: [deleteRule] } }); h.turnFor('alice');
  await expect(h.act('alice', 'delete', 'tbl_a+tbl_b', "it's")).rejects.toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED', message: '「删除」需要指定的人确认：已请 First 确认。' });
  expect(h.issue).not.toHaveBeenCalled();
  const command = String.raw`docs delete tbl_a+tbl_b 'it'\''s'`;
  expect(h.approve.mock.calls).toEqual([[{ kind: 'tool', name: 'credential:docs/api/delete', category: 'delete', cwd: '', text: `credential run docs/api --hosted -- ${command}`,
    external: { systemId: 'docs/api', system: '文档系统', operation: { id: 'delete', label: '删除' }, resources: ['tbl_a', 'tbl_b'], identity: { kind: 'owner', openId: 'ou_owner', label: '机器主人（ou_owner）' },
      command, declared: ['read', 'create', 'update', 'delete'] }, target: { bindingId: 'binding-1', bindingRevision: 1, resources: ['tbl_a', 'tbl_b'] } }, expect.any(String)]]);
  expect((await h.uses())[0]).toMatchObject({ result: 'refused', code: 'CREDENTIAL_APPROVAL_REQUIRED', operation: { id: 'delete' } });
  h.approve.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined); // 签发前后各核对一次
  expect(await h.act('alice', 'delete', 'tbl_a')).toMatchObject({ exitCode: 0 });
  // 没有命中规则的操作不多一步：不问确认人，照常写成功。
  h.approve.mockClear();
  expect(await h.act('alice', 'create', 'tbl_a')).toMatchObject({ exitCode: 0, info: { identity: 'owner' } });
  expect(h.approve).not.toHaveBeenCalled(); expect(h.notify).not.toHaveBeenCalled();
});

it('never bothers an approver with something that cannot be done, and rechecks the preset after approval', async () => {
  const h = await harness({}, { policy: guarded, boundary: { rules: [deleteRule] } }); h.turnFor('alice'); h.approve.mockResolvedValue(undefined);
  await expect(h.act('alice', 'delete', 'tbl_other')).rejects.toMatchObject({ code: 'CREDENTIAL_RESOURCE_DENIED' });
  await expect(h.act('alice', 'update', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_OPERATION_DENIED' });
  // 等确认期间预设被停用：批准不能让它再执行，也不会用掉这次批准。
  h.saved.credentials = { api: { ...guarded, owner: { ...guarded.owner, enabled: false } } }; h.saved.revision++;
  await expect(h.act('alice', 'delete', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_DELEGATION_DISABLED' });
  expect(h.approve).not.toHaveBeenCalled();
  h.saved.credentials = { api: guarded }; h.saved.revision++;
  // 就在核对批准的那一刻配置变了，也不执行。
  h.approve.mockImplementationOnce(async () => { h.saved.revision++; return undefined; });
  await expect(h.act('alice', 'delete', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_PROVIDER_DISABLED' });
  expect((await h.uses()).every(use => use.result === 'refused')).toBe(true);
  // 本人还没授权时先请本人授权，不请确认人。
  const personal = await harness({}, { policy: { operations: { delete: 'requester' } }, boundary: { rules: [deleteRule] } }); personal.turnFor('alice');
  await expect(personal.act('alice', 'delete', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_AUTHORIZATION_REQUIRED' });
  expect(personal.approve).not.toHaveBeenCalled();
  await personal.authorize('alice');
  await expect(personal.act('alice', 'delete', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED' });
  expect(personal.approve.mock.calls[0]![0].external!.identity).toEqual({ kind: 'requester', openId: 'ou_alice', label: '请求人本人（Alice）' });
});

it('leaves the people who added to the turn to the approval step, and asks nothing when no rule applies', async () => {
  // 插话的人能不能确认、核实不了时要不要发卡，由确认服务统一判断，见 lark/coordinator/category-approvals.test.ts。
  const bot = await harness({}, { policy: { operations: { read: 'bot', delete: 'bot' } }, boundary: { rules: [deleteRule] } }); bot.turnFor('alice', false);
  bot.authorities.alice!.mixed = { requester: person('alice'), contributors: [], unverified: true };
  expect(await bot.act('alice', 'read', 'tbl_a')).toMatchObject({ exitCode: 0 });
  expect(bot.approve).not.toHaveBeenCalled();
  await expect(bot.act('alice', 'delete', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED' });
  expect(bot.approve).toHaveBeenCalledOnce();
  // 用机器主人的身份时，插话的人照旧要先核实。
  const owner = await harness({}, { policy: guarded, boundary: { rules: [deleteRule] } }); owner.turnFor('alice', false);
  owner.authorities.alice!.mixed = { requester: person('alice'), contributors: [], unverified: true };
  await expect(owner.act('alice', 'delete', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_CONTRIBUTOR_DENIED' });
  expect(owner.approve).not.toHaveBeenCalled();
});

it('judges a command the Agent runs itself by its resolved operation, then by command rules, and asks when neither is known', async () => {
  const byCommand = { id: 'publish', category: { id: 'publish', name: '发布' }, commands: ['deployctl publish'], approvers: { roles: ['bot_admin'] } };
  const h = await harness({}, { identity: 'bot', boundary: { rules: [deleteRule, byCommand] } }); h.turnFor('alice');
  const run = (command: string[], access: 'read' | 'write' = 'write') => h.service.issue('t', 'alice', { provider: 'docs/api', access, command, cwd: '/work/repo' });
  expect(await run(['docs', 'create', 'tbl_a'])).toMatchObject({ env: { DOCS_TOKEN: expect.any(String) } });
  expect(h.approve).not.toHaveBeenCalled(); h.issue.mockClear();
  for (const command of [['docs', 'delete', 'tbl_a'], ['deployctl', 'publish'], ['sh', '-c', 'deployctl publish'], ['sh', '-c', 'docs create tbl_a'], ['docs', 'nonsense', 'tbl_a']]) {
    await expect(run(command), command.join(' ')).rejects.toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED' });
  }
  expect(h.issue).not.toHaveBeenCalled();
  expect(h.approve.mock.calls.map(([operation]) => [operation.category, operation.external!.resources, operation.text, operation.cwd])).toEqual([
    ['delete', ['tbl_a'], 'credential run docs/api --write -- docs delete tbl_a', '/work/repo'], [undefined, [], 'credential run docs/api --write -- deployctl publish', '/work/repo'],
    [undefined, [], "credential run docs/api --write -- sh -c 'deployctl publish'", '/work/repo'], [undefined, [], "credential run docs/api --write -- sh -c 'docs create tbl_a'", '/work/repo'],
    [undefined, [], 'credential run docs/api --write -- docs nonsense tbl_a', '/work/repo']]);
  // Agent 自称只读不算数；没有报出命令时不发凭据。
  await expect(run(['sh', '-c', 'x'], 'read')).rejects.toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED' });
  await expect(run([])).rejects.toMatchObject({ code: 'CREDENTIAL_COMMAND_UNRECOGNIZED' });
  h.approve.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined); // 签发前后各核对一次
  expect(await run(['docs', 'delete', 'tbl_a'])).toMatchObject({ env: { DOCS_TOKEN: expect.any(String) } });
});

it('refuses external systems and operations the role profile does not list, before asking anybody', async () => {
  const profile = (...namedTools: string[]) => ({ id: 'p', name: '记录助手', namedTools });
  const listed = await harness({}, { policy: guarded, boundary: { profiles: [profile('credential:docs/api/create')], rules: [deleteRule] } }); listed.turnFor('alice');
  expect(await listed.act('alice', 'create', 'tbl_a')).toMatchObject({ exitCode: 0 });
  listed.issue.mockClear();
  for (const operation of ['read', 'delete']) await expect(listed.act('alice', operation, 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_BOUNDARY_DENIED', message: expect.stringContaining(`工具 credential:docs/api/${operation} 不在允许范围内`) });
  expect(listed.issue).not.toHaveBeenCalled(); expect(listed.approve).not.toHaveBeenCalled();
  // 没放行的系统不会先去打扰请求人授权；解析不出操作时要放开整个系统才行。
  const personal = await harness({}, { identity: 'requester', boundary: { profiles: [profile('credential:docs/api/read')] } }); personal.turnFor('alice');
  for (const command of [['docs', 'create', 'tbl_a'], ['sh', '-c', 'docs read tbl_a']]) await expect(personal.service.issue('t', 'alice', { provider: 'docs/api', access: 'write', command })).rejects.toMatchObject({ code: 'CREDENTIAL_BOUNDARY_DENIED' });
  expect(personal.notify).not.toHaveBeenCalled();
  // 群里再绑一份只会更严；档案读不出来时拒绝并说明。
  const both = await harness({}, { policy: guarded, boundary: { profiles: [profile('credential:docs/api/*'), { ...profile('credential:docs/api/read'), id: 'q', name: '本群' }] } }); both.turnFor('alice');
  expect(await both.act('alice', 'read', 'tbl_a')).toMatchObject({ exitCode: 0 });
  await expect(both.act('alice', 'create', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_BOUNDARY_DENIED', message: expect.stringContaining('本群') });
  both.readBoundary.mockRejectedValueOnce(new RuntimeError('ROLE_PROFILE_MISSING', '绑定的权限档案「p」不存在，已停止执行。', 409));
  await expect(both.act('alice', 'read', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_BOUNDARY_DENIED', message: expect.stringContaining('已停止执行') });
});

it('never sends an authorization to a system the administrator switched to afterwards', async () => {
  const h = await harness(); h.turnFor('alice'); const first = await h.authorize('alice');
  // 只改用谁的身份、谁能用和资源范围，不用重新授权。
  h.saved.config = { ...h.saved.config, identity_mode: 'requester' }; h.saved.revision++;
  expect((await h.run('alice')).env.DOCS_TOKEN).toMatch(/^token-alice-/);
  h.issue.mockClear();
  h.saved.config = { ...h.saved.config, endpoint: 'https://b.example' }; h.saved.revision++;
  expect((await h.service.list('t', 'alice')).providers[0]!.authorized).toBe(false);
  await expect(h.run('alice')).rejects.toMatchObject({ code: 'CREDENTIAL_AUTHORIZATION_REQUIRED' });
  expect(h.notify).toHaveBeenCalledTimes(1);
  expect((await h.grants.get(first.id))!.status).toBe('revoked'); expect(await h.grants.load(first.id)).toBeUndefined();
  // 用之前先撤销也一样：旧令牌只在本地删除。
  await h.authorize('alice'); h.saved.config = { ...h.saved.config, client_id: 'two' }; h.saved.revision++;
  expect(await h.service.revokeById(first.id)).toEqual({ revoked: 1 });
  expect(await h.grants.load(first.id)).toBeUndefined();
  expect(h.issue).not.toHaveBeenCalled(); expect(h.revokeAuthorization).not.toHaveBeenCalled();
  // 按新配置重新授权后照常使用，撤销时通知的也是签发它的系统。
  await h.authorize('alice'); await h.run('alice'); await h.service.revokeById(first.id);
  expect(h.revokeAuthorization).toHaveBeenCalledOnce();
});

it('asks for the login before the approver when the system was switched, and keeps an authorization issued for the newer configuration', async () => {
  const h = await harness({}, { policy: { operations: { delete: 'requester' } }, boundary: { rules: [deleteRule] } }); h.turnFor('alice'); const { id } = await h.authorize('alice');
  h.saved.config = { endpoint: 'https://b.example' }; h.saved.revision++;
  await expect(h.act('alice', 'delete', 'tbl_a')).rejects.toMatchObject({ code: 'CREDENTIAL_AUTHORIZATION_REQUIRED' });
  expect(h.approve).not.toHaveBeenCalled();
  // 这一轮手里还是旧配置时，本人刚按新配置授权过：拒绝这一次，但不删新授权。
  await h.authorize('alice');
  const load = h.grants.load.bind(h.grants);
  vi.spyOn(h.grants, 'load').mockImplementationOnce(async grantId => { h.saved.config = { endpoint: 'https://c.example' }; h.saved.revision++; await h.authorize('alice'); return load(grantId); });
  await h.service.issue('t', 'alice', { provider: 'docs/api', access: 'read', hosted: true, command: ['docs', 'delete', 'tbl_a'] }).catch(() => undefined);
  expect((await h.grants.get(id))!.status).toBe('active');
});

it.each<[string, (h: Awaited<ReturnType<typeof harness>>, id: string) => Promise<unknown>]>([
  ['an administrator withdraws it', async (h, id) => { expect(await h.service.revokeById(id)).toEqual({ revoked: 1, delegationsRevoked: 1 }); }],
  ['the external system no longer accepts it', async h => { h.issue.mockResolvedValueOnce({ status: 'authorization_required' } as never); expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_IDENTITY_LOGIN_EXPIRED'); }],
  ['the external system changed', async h => { h.saved.config = { endpoint: 'https://b.example' }; h.saved.revision++; expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_IDENTITY_LOGIN_EXPIRED'); }],
  ['the person signs in with another account', async h => { await h.authorize('bob', 'second@docs.example'); expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_DELEGATION_REQUIRED'); }]
])('stops writing as somebody once their authorization ends because %s, also after they sign in again', async (_name, end) => {
  const h = await harness({}, { policy: { operations: { create: 'delegate', update: 'owner' }, owner: preset().owner } }); h.turnFor('alice');
  const { id } = await h.authorize('bob', 'first@docs.example'); await h.service.delegations.confirm(scope(), person('bob'));
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('ok');
  await end(h, id); await h.authorize('bob', 'second@docs.example'); h.issue.mockClear();
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('CREDENTIAL_DELEGATION_REQUIRED');
  expect(h.issue).not.toHaveBeenCalled(); expect(await h.service.delegations.list()).toEqual([]);
  // 机器主人的预设不靠个人授权，照常写入，不需要确认。
  expect((await h.act('alice', 'update', 'tbl_a')).info).toMatchObject({ identity: 'owner' });
  await h.service.delegations.confirm(scope(), person('bob')); expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('ok');
});

it.each<[string, (h: Awaited<ReturnType<typeof harness>>, id: string) => Promise<unknown>]>([
  ['withdrawn', (h, id) => h.grants.revoke(id)],
  ['replaced by another account', h => h.authorize('bob', 'second@docs.example')],
  ['issued for a system the administrator replaced', async h => { h.saved.config = { endpoint: 'https://b.example' }; h.saved.revision++; }]
])('lets somebody else take over a resource when the service stopped right after the authorization behind the old one was %s', async (_name, end) => {
  const h = await harness({}, { policy: delegated }); h.turnFor('alice'); h.turnFor('carol');
  const { id } = await h.authorize('bob', 'first@docs.example'); await h.service.delegations.confirm(scope(), person('bob'));
  await h.authorize('carol'); const taken = () => code(h.service.requestDelegation('t', 'carol', { provider: 'docs/api', resources: ['tbl_a'], days: 30, allowAutomated: false }));
  expect(await taken()).toBe('CREDENTIAL_DELEGATION_CONFLICT');
  // 只有授权本身落了库，还没来得及停用由它派生的代写。
  await end(h, id);
  expect(await taken()).toBe('ok');
  await h.authorize('carol'); await h.service.delegations.confirm(scope(), person('carol')); h.issue.mockClear();
  expect((await h.act('alice', 'create', 'tbl_a')).info).toMatchObject({ actingAs: { openId: 'ou_carol' } });
  expect(h.issue.mock.calls.every(([input]) => (input as { requester?: { openId: string } }).requester?.openId === 'ou_carol')).toBe(true);
});

it('neither lists nor reminds about a delegation for a system the administrator replaced', async () => {
  const h = await harness({}, { policy: delegated }); h.turnFor('alice'); h.turnFor('bob');
  await h.authorize('bob'); await h.service.delegations.confirm(scope(), person('bob'));
  const listed = async () => (await h.service.overview()).delegations.map(item => item.openId);
  const resources = async () => (await h.service.list('t', 'alice')).providers[0]!.delegatedResources;
  expect(await listed()).toEqual(['ou_bob']); expect(await resources()).toEqual(['tbl_a']);
  h.saved.config = { endpoint: 'https://b.example' }; h.saved.revision++;
  expect(await listed()).toEqual([]); expect(await resources()).toEqual([]); expect((await h.service.list('t', 'bob')).myDelegations).toBeUndefined();
  await h.authorize('carol'); await h.service.delegations.confirm(scope(), person('carol'));
  expect(await listed()).toEqual(['ou_carol']);
  h.advance(28 * 24 * 60 * 60_000); await h.service.remindExpiring();
  expect(h.notify.mock.calls.map(call => call[0])).toEqual([person('carol')]);
  // 提供方停用时读不到配置，管理员仍看得到、撤得掉。
  h.disable(); expect(await listed()).toContain('ou_carol');
});

it('keeps a delegation when the person signs in again with the same account', async () => {
  const h = await harness({}, { policy: delegated }); h.turnFor('alice'); await h.authorize('bob', 'bob@docs.example'); await h.service.delegations.confirm(scope(), person('bob'));
  await h.authorize('bob', 'bob@docs.example');
  expect(await code(h.act('alice', 'create', 'tbl_a'))).toBe('ok');
  // 没有给出账号名就认不出是不是同一个账号，按换了处理。
  await h.authorize('bob'); expect(await code(h.act('alice', 'create', 'tbl_a'))).not.toBe('ok');
});

it.each<[string, 'hosted' | 'agent']>([['run by the host', 'hosted'], ['handed to the Agent', 'agent']])('checks the profile and rules again after the provider answered, for a command %s', async (_name, kind) => {
  for (const [tighten, expected] of [
    [(h: any) => { h.boundary.profiles = [roleProfileSchema.parse({ id: 'p', name: '只读', namedTools: ['credential:docs/api/read'] })]; }, 'CREDENTIAL_BOUNDARY_DENIED'],
    [(h: any) => { h.boundary.rules = approvalRulesSchema.parse([deleteRule]); }, 'CREDENTIAL_APPROVAL_REQUIRED']] as const) {
    let answer!: () => void; const waiting = new Promise<void>(done => { answer = done; });
    const issue = vi.fn(async () => { await waiting; return { status: 'issued' as const, env: { DOCS_TOKEN: 'token-owner-late' } }; });
    const h = await harness({ issue }, { identity: 'bot', ...(kind === 'hosted' ? { policy: guarded } : {}), boundary: {} }); h.turnFor('alice');
    const pending = code(h.service.issue('t', 'alice', { provider: 'docs/api', access: 'write', command: ['docs', 'delete', 'tbl_a'], ...(kind === 'hosted' ? { hosted: true } : {}) }));
    await vi.waitFor(() => expect(issue).toHaveBeenCalled());
    tighten(h); answer();
    expect(await pending).toBe(expected);
    expect(h.release).toHaveBeenCalledOnce(); expect((await h.uses())[0]).toMatchObject({ result: 'refused', code: expected });
  }
});

it('rechecks one approved execution under the same number, and a new one under another', async () => {
  const h = await harness({}, { policy: guarded, boundary: { rules: [deleteRule] } }); h.turnFor('alice'); h.approve.mockResolvedValue(undefined);
  for (let index = 0; index < 2; index++) expect(await h.act('alice', 'delete', 'tbl_a')).toMatchObject({ exitCode: 0 });
  const numbers = h.approve.mock.calls.map(call => (call as unknown[])[1]);
  expect(numbers).toHaveLength(4); expect(numbers[0]).toBe(numbers[1]); expect(numbers[2]).toBe(numbers[3]); expect(numbers[0]).not.toBe(numbers[2]);
});
