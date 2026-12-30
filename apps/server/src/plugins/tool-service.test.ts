import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../tests/support/wait-for-defaults.js';
import { createRepositories } from '@dutydeck/storage';
import { RuntimeError, type PluginAction, type PluginToolBinding, type PluginToolIdentity } from '@dutydeck/shared';
import { PluginBusinessToolRegistry } from './business-tools.js';
import { PluginBusinessToolService } from './tool-service.js';
import { PluginToolLedger } from './tool-ledger.js';
import { PluginToolGrants } from './tool-grants.js';
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); vi.useRealTimers(); });
const alice: PluginToolIdentity = { sessionId: 'session', runId: 'run', taskId: 'task', attemptId: 'attempt', actor: { kind: 'channel', appId: 'app', id: 'alice' }, channel: 'lark', botAppId: 'app', chatId: 'chat', cwd: '/worktree', workspaceRoot: '/project' };
const schema = { type: 'object' as const, properties: { ticket: { type: 'string' as const } }, required: ['ticket'], additionalProperties: false as const };
async function harness() {
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' }); cleanups.push(() => repos.close());
  const registry = new PluginBusinessToolRegistry();
  const execute = vi.fn(async () => ({ receipt: 'closed' }));
  const reconcile = vi.fn(async () => ({ status: 'succeeded' as const, receipt: 'confirmed' }));
  const definition: PluginAction = { name: 'close', description: 'Close', version: '1', inputSchema: schema, resource: input => `ticket:${(input as any).ticket}`, execute, reconcile };
  registry.register('tickets', 'bot:app', '1.0', 'action', definition);
  const binding: PluginToolBinding = { plugin: 'tickets', bindingId: 'binding', revision: 1, config: {}, getSecret: async () => undefined };
  const host = { businessTools: registry, resolveBinding: vi.fn(async () => binding as PluginToolBinding | undefined) };
  const grants = new PluginToolGrants(repos.config);
  const grant = { id: 'alice', toolId: 'tickets/close', bindingId: 'binding', actor: alice.actor, effects: ['write' as const], resources: ['ticket:T-1'], operations: ['invoke' as const, 'reconcile' as const] };
  await grants.set(grant);
  let identity = structuredClone(alice);
  const assertCurrent = vi.fn(async () => {});
  const authorities = { resolve: async () => ({ identity, assertCurrent }) };
  const ledger = new PluginToolLedger(repos.config);
  const service = new PluginBusinessToolService(host, grants, ledger, authorities, 25);
  return { repos, host, grants, grant, registry, ledger, service, execute, reconcile, binding, definition, assertCurrent, authorities, setIdentity: (value: PluginToolIdentity) => { identity = value; } };
}
describe('public business tools', () => {
  it('authorizes exact actor/tool/binding/effect/resource and rejects caller-supplied identity', async () => {
    const h = await harness();
    await expect(h.service.call('tickets/close', { ticket: 'T-2' }, 'call')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    await expect(h.service.call('tickets/close', { ticket: 'T-1', actor: 'bob' }, 'call')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_INVALID_INPUT' });
    await h.grants.set({ ...h.grant, effects: ['read'] });
    await expect(h.service.call('tickets/close', { ticket: 'T-1' }, 'call')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    expect(h.execute).not.toHaveBeenCalled();
  });
  it('uses stable host namespace, rejects changed inputs, and does not reexecute across service restart', async () => {
    const h = await harness();
    const first = await h.service.call('tickets/close', { ticket: 'T-1' }, 'call') as any;
    expect(first.status).toBe('succeeded');
    const restarted = new PluginBusinessToolService(h.host, h.grants, new PluginToolLedger(h.repos.config), h.authorities);
    expect(await restarted.call('tickets/close', { ticket: 'T-1' }, 'call')).toEqual(first);
    await h.grants.set({ ...h.grant, resources: ['*'] });
    await expect(restarted.call('tickets/close', { ticket: 'T-2' }, 'call')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_CALL_CONFLICT' });
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(await h.ledger.get(first.actionId)).toMatchObject({ plugin: 'tickets', handlerVersion: '1', bindingRevision: 1, original: alice });
    expect(h.host.resolveBinding).toHaveBeenCalledWith('tickets', expect.objectContaining({ cwd: '/project' }));
  });
  it('keeps one invocation when a Bot binding is replaced by a group binding', async () => {
    const h = await harness(); h.execute.mockRejectedValue(new Error('response lost'));
    const original = await h.service.call('tickets/close', { ticket: 'T-1' }, 'stable-call') as any;
    expect(original.status).toBe('unknown');
    h.binding.bindingId = 'group-binding';
    await h.grants.set({ ...h.grant, id: 'group-allow', bindingId: 'group-binding' });
    await expect(h.service.call('tickets/close', { ticket: 'T-1' }, 'stable-call')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_CALL_CONFLICT' });
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect((await h.ledger.get(original.actionId))?.bindingId).toBe('binding');
  });
  it.each(['PLUGIN_UNAVAILABLE', 'PLUGIN_DISABLED', 'PLUGIN_BINDING_DISABLED'])('lists available tools when another package is unavailable: %s', async code => {
    const h = await harness();
    h.registry.register('off', 'global', '1', 'action', h.definition);
    h.host.resolveBinding.mockImplementation(async (plugin?: string) => { if (plugin === 'off') throw new RuntimeError(code, 'disabled', 403); return h.binding; });
    expect((await h.service.list()).tools.map(tool => tool.id)).toEqual(['tickets/close']);
    h.host.resolveBinding.mockRejectedValue(new Error('broken storage'));
    await expect(h.service.list()).rejects.toThrow('broken storage');
  });
  it('concurrent duplicate calls execute once', async () => {
    const h = await harness(); let release!: () => void;
    h.execute.mockImplementation(async () => { await new Promise<void>(r => { release = r; }); return { receipt: 'closed' }; });
    const first = h.service.call('tickets/close', { ticket: 'T-1' }, 'call');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const second = await h.service.call('tickets/close', { ticket: 'T-1' }, 'call') as any;
    expect(['sending', 'unknown']).toContain(second.status); release(); await first;
    expect(h.execute).toHaveBeenCalledTimes(1);
  });
  it('does not execute after losing the durable sender claim race', async () => {
    const h = await harness();
    const originalClaim = h.ledger.claimExecution.bind(h.ledger);
    const releases: Array<() => void> = [];
    let claims = 0;
    vi.spyOn(h.ledger, 'claimExecution').mockImplementation(async (action, owner) => {
      const index = claims++;
      await new Promise<void>(resolve => { releases[index] = resolve; });
      return originalClaim(action, owner);
    });
    const second = new PluginBusinessToolService(h.host, h.grants, h.ledger, h.authorities, 25);
    const firstRun = h.service.call('tickets/close', { ticket: 'T-1' }, 'race-call');
    const secondRun = second.call('tickets/close', { ticket: 'T-1' }, 'race-call');
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[0]!();
    const first = await firstRun;
    releases[1]!();
    const duplicate = await secondRun;
    expect(h.execute).toHaveBeenCalledOnce();
    expect(first.status).toBe('succeeded');
    expect(duplicate.status).toBe('succeeded');
  });
  it('unknown requires explicit reconciliation and original plus current permissions', async () => {
    const h = await harness(); h.execute.mockRejectedValue(new Error('PRIVATE_ERROR_CANARY'));
    const action = await h.service.call('tickets/close', { ticket: 'T-1' }, 'call') as any;
    expect(action.status).toBe('unknown'); expect(JSON.stringify(action)).not.toContain('CANARY');
    await h.service.call('tickets/close', { ticket: 'T-1' }, 'call'); expect(h.execute).toHaveBeenCalledTimes(1); expect(h.reconcile).not.toHaveBeenCalled();
    const bob = { ...alice, actor: { kind: 'channel' as const, appId: 'app', id: 'bob' } }; h.setIdentity(bob);
    await expect(h.service.reconcile(action.actionId)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    await h.grants.set({ ...h.grant, id: 'bob', actor: bob.actor, operations: ['reconcile'] });
    await h.grants.revoke('alice');
    await expect(h.service.reconcile(action.actionId)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    await h.grants.set(h.grant);
    expect(await h.service.reconcile(action.actionId)).toMatchObject({ status: 'succeeded' });
    expect(h.reconcile).toHaveBeenCalledWith(expect.objectContaining({ identity: bob, original: expect.objectContaining({ original: alice }) }));
  });
  it('reconciles and retrieves a receipt saved before the identity included a topic root', async () => {
    const h = await harness();
    h.execute.mockRejectedValueOnce(new Error('response lost'));
    const call = () => h.service.call('tickets/close', { ticket: 'T-1' }, 'legacy');
    const original = await call();
    if (!('actionId' in original)) throw new Error('Missing action ID');
    expect(original.status).toBe('unknown');
    const current = { ...alice, rootMessageId: 'om_root' };
    h.setIdentity(current);
    expect(await call()).toEqual(original);
    const confirmed = await h.service.reconcile(original.actionId);
    expect(confirmed).toMatchObject({ status: 'succeeded', receipt: 'confirmed' });
    expect(h.reconcile).toHaveBeenCalledWith(expect.objectContaining({ identity: current, original: expect.objectContaining({ original: alice }) }));
    expect(await call()).toEqual(confirmed);
    expect((await h.ledger.get(original.actionId))!.original).not.toHaveProperty('rootMessageId');
    expect(h.execute).toHaveBeenCalledOnce();
  });
  it('reconciles a crashed unsent intent without executing it', async () => {
    const h = await harness();
    const pending = await h.ledger.begin({ id: 'pt_unsent', plugin: 'tickets', tool: 'close', handlerVersion: '1', bindingId: 'binding', bindingRevision: 1, scopeKey: 'lark:app:chat', original: alice, input: { ticket: 'T-1' }, inputDigest: 'digest', resource: 'ticket:T-1' });
    expect(await h.service.reconcile(pending.action.id)).toMatchObject({ status: 'suppressed', error: 'PLUGIN_TOOL_NOT_SENT' });
    expect(h.execute).not.toHaveBeenCalled(); expect(h.reconcile).not.toHaveBeenCalled();
  });
  it('refuses incompatible handler or binding after restart', async () => {
    const h = await harness(); h.execute.mockRejectedValue(new Error());
    const action = await h.service.call('tickets/close', { ticket: 'T-1' }, 'call') as any;
    h.definition.version = '2';
    await expect(h.service.reconcile(action.actionId)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_INCOMPATIBLE_ACTION' });
    h.definition.version = '1'; h.binding.revision = 2;
    await expect(h.service.reconcile(action.actionId)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_INCOMPATIBLE_ACTION' });
    expect(h.reconcile).not.toHaveBeenCalled();
  });
  it('checks disabled binding, current task and revocation before executing', async () => {
    const h = await harness(); h.host.resolveBinding.mockResolvedValue(undefined);
    await expect(h.service.call('tickets/close', { ticket: 'T-1' }, 'call')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BINDING_REQUIRED' });
    h.host.resolveBinding.mockResolvedValue(h.binding); h.assertCurrent.mockRejectedValue(new Error('expired'));
    await expect(h.service.call('tickets/close', { ticket: 'T-1' }, 'call')).rejects.toThrow('expired');
    expect(h.execute).not.toHaveBeenCalled();
  });
  it('timeout aborts plugin signal and late completion cannot change unknown to success', async () => {
    const h = await harness(); let signal!: AbortSignal; let release!: (value: { receipt: string }) => void;
    h.execute.mockImplementation((...args: any[]) => { signal = args[1].signal; return new Promise(r => { release = r; }); });
    const action = await h.service.call('tickets/close', { ticket: 'T-1' }, 'call') as any;
    expect(signal.aborted).toBe(true); expect(action.status).toBe('unknown');
    await expect(h.service.reconcile(action.actionId)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_ACTION_BUSY' });
    release({ receipt: 'late' }); await Promise.resolve();
    expect((await h.ledger.get(action.actionId))?.status).toBe('unknown');
  });
  it('uses the durable reconciliation lease across service instances', async () => {
    const h = await harness(); h.execute.mockRejectedValue(new Error('response lost'));
    const action = await h.service.call('tickets/close', { ticket: 'T-1' }, 'lease-call') as any;
    let release!: () => void;
    h.reconcile.mockImplementation(async () => { await new Promise<void>(resolve => { release = resolve; }); return { status: 'succeeded' as const, receipt: 'confirmed' }; });
    const second = new PluginBusinessToolService(h.host, h.grants, new PluginToolLedger(h.repos.config), h.authorities, 25);
    const firstRun = h.service.reconcile(action.actionId);
    const secondRun = second.reconcile(action.actionId);
    const resultsPromise = Promise.allSettled([firstRun, secondRun]);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    const results = await resultsPromise;
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: expect.objectContaining({ code: 'PLUGIN_TOOL_ACTION_BUSY' }) });
    expect(h.reconcile).toHaveBeenCalledOnce();
  });
  it('query schema is serialized and outputs are JSON-bounded; private export registry is not exposed', async () => {
    const h = await harness();
    h.registry.register('tickets', 'global', '1', 'query', { ...h.definition, name: 'get', execute: async () => ({ title: 'hello' }) });
    await h.grants.set({ ...h.grant, id: 'get', toolId: 'tickets/get', effects: ['read'] });
    expect(await h.service.call('tickets/get', { ticket: 'T-1' }, 'query')).toEqual({ output: { title: 'hello' } });
    expect((await h.service.list()).tools.find(t => t.id === 'tickets/get')?.inputSchema).toEqual(schema);
    await expect(h.service.call('private-export/export-report', {}, 'export')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_NOT_FOUND' });
  });
});

it('summarizes only granted tools and describes a known ID without listing the registry', async () => {
  const h = await harness();
  h.registry.register('hidden', 'global', '1', 'action', h.definition);
  const summary = await h.service.summary();
  expect(summary.tools).toEqual([{ id: 'tickets/close', description: 'Close', effect: 'write', version: '1' }]);
  const list = vi.spyOn(h.registry, 'list');
  const described = await h.service.describe('tickets/close');
  expect(described).toMatchObject({ tool: { id: 'tickets/close', inputSchema: schema, packageVersion: '1.0', manuals: [] }, truncated: false, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(list).not.toHaveBeenCalled();
  await expect(h.service.describe('hidden/close')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  await h.grants.revoke('alice');
  expect((await h.service.summary()).tools).toEqual([]);
  await expect(h.service.describe('tickets/close')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
});

it('measures complex 50-tool schemas and keeps the original two-tool list in one request', async () => {
  const h = await harness();
  const complex = { type: 'object' as const, properties: Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`field${index}`, { type: 'string' as const, description: `Parameter ${index}: ${'Detailed purpose. '.repeat(8)}`, maxLength: 1000 }])), additionalProperties: false as const };
  for (let index = 0; index < 49; index++) {
    h.registry.register('tickets', 'global', '1.0', 'action', { ...h.definition, name: `action${index}`, inputSchema: complex });
    await h.grants.set({ ...h.grant, id: `grant${index}`, toolId: `tickets/action${index}` });
  }
  const full = await h.service.list(); const summary = await h.service.summary();
  const fullChars = JSON.stringify(full).length; const summaryChars = JSON.stringify(summary).length;
  expect(full.tools).toHaveLength(50); expect(summary.tools).toHaveLength(50);
  expect(summaryChars).toBeLessThan(fullChars / 4);
  console.info(`catalog benchmark synthetic: 50 tools full=${fullChars} chars summary=${summaryChars} chars`);
  const small = await harness(); small.registry.register('tickets', 'global', '1.0', 'action', { ...small.definition, name: 'second' }); await small.grants.set({ ...small.grant, id: 'second', toolId: 'tickets/second' });
  expect((await small.service.list()).tools.map(tool => tool.inputSchema)).toEqual([schema, schema]);
});

it('reads only optional logical manuals, rechecks grants and binding versions, and never executes the action', async () => {
  const { mkdtemp, writeFile, rm, symlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'dutydeck-manual-'));
  try {
    const h = await harness();
    await writeFile(join(root, 'guide.md'), 'Long optional guide');
    let artifact = { root, version: '1.0', manuals: { close: { guide: { description: 'Optional guide', path: 'guide.md', maxBytes: 1024 } } } };
    Object.assign(h.host, { toolManuals: () => artifact });
    const description = await h.service.describe('tickets/close');
    expect(description.tool.manuals).toEqual([{ id: 'guide', description: 'Optional guide', maxBytes: 1024 }]);
    expect(JSON.stringify(description)).not.toContain('guide.md');
    expect(await h.service.manual('tickets/close', 'guide')).toMatchObject({ text: 'Long optional guide', version: '1', packageVersion: '1.0', truncated: false, bytes: 19, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(h.execute).not.toHaveBeenCalled(); expect(await h.repos.config.list?.('plugin.tools.action.')).toEqual([]);
    await expect(h.service.manual('tickets/close', '../guide.md')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_MANUAL_NOT_FOUND' });
    await writeFile(join(root, 'guide.md'), 'x'.repeat(1025));
    await expect(h.service.manual('tickets/close', 'guide')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_MANUAL_INVALID' });
    await rm(join(root, 'guide.md')); await symlink('/etc/passwd', join(root, 'guide.md'));
    await expect(h.service.manual('tickets/close', 'guide')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_MANUAL_INVALID' });
    await rm(join(root, 'guide.md')); await writeFile(join(root, 'guide.md'), 'guide');
    h.assertCurrent.mockClear();
    h.assertCurrent.mockImplementation(async () => { if (h.assertCurrent.mock.calls.length === 3) await h.grants.revoke('alice'); });
    await expect(h.service.manual('tickets/close', 'guide')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    await h.grants.set(h.grant); h.assertCurrent.mockReset();
    h.assertCurrent.mockImplementation(async () => { if (h.assertCurrent.mock.calls.length === 3) artifact = { ...artifact, version: '2.0' }; });
    await expect(h.service.manual('tickets/close', 'guide')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BINDING_CHANGED' });
    h.host.resolveBinding.mockRejectedValue(new RuntimeError('PLUGIN_DISABLED', 'disabled', 403));
    await expect(h.service.manual('tickets/close', 'guide')).rejects.toMatchObject({ code: 'PLUGIN_DISABLED' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

describe('role boundary around plugin tools', () => {
  it('blocks actions and queries before execution, passing the exact input, call and declared category', async () => {
    const h = await harness();
    h.registry.register('records', 'bot:app', '1.0', 'action', { ...h.definition, name: 'purge', operationCategory: 'delete-records' });
    const lookup = vi.fn(async () => ({ found: true }));
    h.registry.register('lookup', 'bot:app', '1.0', 'query', { name: 'find', description: 'Find', version: '1', inputSchema: schema, resource: input => `ticket:${(input as any).ticket}`, execute: lookup });
    await h.grants.set({ ...h.grant, id: 'purge', toolId: 'records/purge' });
    await h.grants.set({ ...h.grant, id: 'find', toolId: 'lookup/find', effects: ['read'] });
    const check = vi.fn(async (_identity: unknown, call: { tool: string }) => call.tool === 'tickets/close' ? undefined : '不在权限档案里');
    const service = new PluginBusinessToolService(h.host, h.grants, h.ledger, h.authorities, 25, undefined, { check });
    for (const tool of ['records/purge', 'lookup/find']) {
      await expect(service.call(tool, { ticket: 'T-1' }, `call-${tool.length}`, undefined, 'turn')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BOUNDARY_DENIED', message: '不在权限档案里', statusCode: 403 });
    }
    expect(h.execute).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled();
    expect(check).toHaveBeenNthCalledWith(1, alice, { tool: 'records/purge', description: 'Close', input: '{"ticket":"T-1"}', callId: 'call-13', category: 'delete-records', target: { bindingId: 'binding', bindingRevision: 1, resources: ['ticket:T-1'] } }, 'turn');
    expect(check.mock.calls[1]![1]).not.toHaveProperty('category');
    expect(await service.call('tickets/close', { ticket: 'T-1' }, 'call')).toMatchObject({ status: 'succeeded' });
  });

  it('runs a denied call once it is approved, and returns its receipt later without asking again', async () => {
    const h = await harness();
    let approved = false;
    const check = vi.fn(async () => approved ? undefined : '等人确认');
    const service = new PluginBusinessToolService(h.host, h.grants, h.ledger, h.authorities, 25, undefined, { check });
    await expect(service.call('tickets/close', { ticket: 'T-1' }, 'call')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BOUNDARY_DENIED' });
    approved = true;
    const receipt = await service.call('tickets/close', { ticket: 'T-1' }, 'call');
    expect(receipt).toMatchObject({ status: 'succeeded' });
    approved = false;
    expect(await service.call('tickets/close', { ticket: 'T-1' }, 'call')).toEqual(receipt);
    expect(h.execute).toHaveBeenCalledOnce(); expect(check).toHaveBeenCalledTimes(2);
  });

  it('turns one approval into one real query, however often the same call id is repeated', async () => {
    const h = await harness();
    const lookup = vi.fn(async () => ({ found: lookup.mock.calls.length }));
    h.registry.register('lookup', 'bot:app', '1.0', 'query', { name: 'find', description: 'Find', version: '1', inputSchema: schema, resource: input => `ticket:${(input as any).ticket}`, execute: lookup });
    await h.grants.set({ ...h.grant, id: 'find', toolId: 'lookup/find', effects: ['read'] });
    // 和确认服务一样：一次批准认第一个执行编号，同一编号可以重复核对，换了编号就是第二次。
    let released: string | undefined;
    const check = vi.fn(async (_identity: unknown, call: { callId: string }) => (released ??= call.callId) === call.callId ? undefined : '等人确认');
    const service = new PluginBusinessToolService(h.host, h.grants, h.ledger, h.authorities, 25, undefined, { check });
    const results = await Promise.allSettled([1, 2, 3].map(() => service.call('lookup/find', { ticket: 'T-1' }, 'call')));
    expect(results.filter(item => item.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: { output: { found: 1 } } }]);
    await expect(service.call('lookup/find', { ticket: 'T-1' }, released!)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BOUNDARY_DENIED' });
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('rejects a malformed operation category when the tool registers', async () => {
    const h = await harness();
    expect(() => h.registry.register('bad', 'global', '1', 'action', { ...h.definition, operationCategory: 'Delete Records' })).toThrow('PLUGIN_TOOL_INVALID');
  });
});

it('keeps the legacy list personal and replaces a grant by ID across both scopes', async () => {
  const h = await harness();
  const grants = new PluginToolGrants(h.repos.config, async () => true);
  const member = { ...h.grant, id: 'members', actor: { kind: 'lark_group_members', appId: 'app' } };
  const oldList = async () => (await h.repos.config.list!('plugin.tools.grant.')).map(row => JSON.parse(row.value));
  const bob = { ...alice, actor: { kind: 'channel' as const, appId: 'app', id: 'bob' } };
  const allowed = () => grants.permits(bob, member.toolId, member.bindingId, 'write', 'invoke', 'ticket:T-1');
  await grants.set(member);
  expect(await oldList()).toEqual([{ ...h.grant, enabled: true }]);
  expect(await grants.list()).toHaveLength(2);
  expect(await allowed()).toBe(true);
  await grants.revoke(member.id);
  expect(await allowed()).toBe(false);
  expect(await oldList()).toEqual([{ ...h.grant, enabled: true }]);
  await grants.set({ ...member, id: h.grant.id });
  expect(await oldList()).toEqual([{ ...h.grant, enabled: false }]);
  expect(await allowed()).toBe(true);
  await grants.set(h.grant);
  expect(await allowed()).toBe(false);
  await grants.revoke(h.grant.id);
  expect(await grants.list()).toEqual(expect.arrayContaining([{ ...h.grant, enabled: false }, { ...member, enabled: false }]));
  expect(await grants.list()).toHaveLength(2);
});

it('matches member grants only for the verified app, tool, binding, effect, operation and resource', async () => {
  const h = await harness();
  const verify = vi.fn(async () => true);
  const grants = new PluginToolGrants(h.repos.config, verify);
  const grant = { ...h.grant, actor: { kind: 'lark_group_members', appId: 'app' }, operations: ['invoke'] };
  for (const actor of [{ kind: 'lark_group_members' }, { ...grant.actor, id: '*' }, { ...grant.actor, appId: '' }]) {
    await expect(grants.set({ ...grant, actor })).rejects.toThrow();
  }
  await grants.set(grant);
  const allows = (identity: PluginToolIdentity) => grants.permits(identity, grant.toolId, grant.bindingId, 'write', 'invoke', 'ticket:T-1');
  expect(await allows(alice)).toBe(true);
  expect(await allows({ ...alice, actor: { kind: 'channel', id: 'bob', appId: 'app' } })).toBe(true);
  expect(await allows({ ...alice, channel: 'web', actor: { kind: 'installation_owner', id: 'installation_owner' } })).toBe(false);
  expect(await allows({ ...alice, botAppId: 'other', actor: { kind: 'channel', appId: 'other', id: 'alice' } })).toBe(false);
  expect(await allows({ ...alice, chatId: undefined })).toBe(false);
  for (const [tool, binding, effect, operation, resource] of [
    ['tickets/get', 'binding', 'write', 'invoke', 'ticket:T-1'], ['tickets/close', 'other', 'write', 'invoke', 'ticket:T-1'],
    ['tickets/close', 'binding', 'read', 'invoke', 'ticket:T-1'], ['tickets/close', 'binding', 'write', 'reconcile', 'ticket:T-1'],
    ['tickets/close', 'binding', 'write', 'invoke', 'ticket:T-2']
  ] as const) expect(await grants.permits(alice, tool, binding, effect, operation, resource)).toBe(false);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(await h.grants.permits(alice, grant.toolId, grant.bindingId, 'write', 'invoke')).toBe(false);
  verify.mockResolvedValue(false);
  expect(await allows(alice)).toBe(false);
  await grants.set({ ...h.grant, id: 'person' });
  expect(await allows(alice)).toBe(true);
});

it('stores user grants where older versions never read them, and replaces a grant by ID across all scopes', async () => {
  const h = await harness();
  const { config } = h.repos;
  const grants = new PluginToolGrants(config, async () => true);
  const read = { ...h.grant, effects: ['read'], operations: ['invoke'] };
  const users = { ...read, id: 'users', actor: { kind: 'lark_users', appId: 'app' } };
  const members = { ...read, id: 'members', actor: { kind: 'lark_group_members', appId: 'app' } };
  // 旧版只读这两个前缀，并用不认识 lark_users 的结构逐条校验。
  const oldList = async () => (await Promise.all(['plugin.tools.grant.', 'plugin.tools.group-grant.'].map(prefix => config.list!(prefix)))).flat()
    .filter(row => row.value).map(row => {
      const grant = JSON.parse(row.value);
      if (!['installation_owner', 'channel', 'lark_group_members'].includes(grant.actor.kind)) throw new Error('invalid actor');
      return grant;
    });
  const bob = { ...alice, actor: { kind: 'channel' as const, appId: 'app', id: 'bob' } };
  const allowed = () => grants.permits(bob, read.toolId, read.bindingId, 'read', 'invoke', 'ticket:T-1');
  await grants.set(members);
  await grants.set(users);
  expect(await oldList()).toEqual([{ ...h.grant, enabled: true }, { ...members, enabled: true }]);
  expect((await grants.list()).map(grant => grant.id).sort()).toEqual([h.grant.id, 'members', 'users'].sort());
  await grants.revoke('members');
  expect(await allowed()).toBe(true);
  await grants.revoke('users');
  expect(await allowed()).toBe(false);

  await grants.set(members);
  await grants.set({ ...users, id: 'members' });
  expect(await oldList()).toEqual([{ ...h.grant, enabled: true }]);
  expect(await allowed()).toBe(true);
  await grants.set(members);
  await grants.revoke('members');
  expect(await allowed()).toBe(false);

  await grants.set({ ...users, id: h.grant.id });
  expect(await oldList()).toEqual(expect.arrayContaining([{ ...h.grant, enabled: false }]));
  expect(await allowed()).toBe(true);
  // 回退期间旧版写了同号的个人授权，升级回来后以它为准。
  await config.set('plugin.tools.grant.' + h.grant.id, JSON.stringify({ ...h.grant, enabled: true }));
  expect(await allowed()).toBe(false);
  await grants.revoke(h.grant.id);
  expect(await allowed()).toBe(false);
});

it('matches user grants only from the verified app in the current Lark task, with the effects the owner granted', async () => {
  const h = await harness();
  const verify = vi.fn(async (_identity: PluginToolIdentity, use: { actorKind: string }) => use.actorKind === 'lark_users');
  const grants = new PluginToolGrants(h.repos.config, verify);
  const users = { ...h.grant, id: 'users', effects: ['write'], operations: ['invoke'], actor: { kind: 'lark_users', appId: 'app' } };
  for (const actor of [{ kind: 'lark_users' }, { ...users.actor, id: 'bob' }]) await expect(grants.set({ ...users, actor })).rejects.toThrow();
  await grants.set(users);
  const allows = (identity: Parameters<typeof grants.permits>[0], effect: 'read' | 'write' = 'write', operation: 'invoke' | 'reconcile' = 'invoke') =>
    grants.permits(identity, users.toolId, users.bindingId, effect, operation, 'ticket:T-1');
  const bob = { ...alice, actor: { kind: 'channel' as const, appId: 'app', id: 'bob' } };
  const { taskId: _task, ...command } = bob;
  expect(await allows({ ...bob, channel: 'web', actor: { kind: 'installation_owner', id: 'other' } as never })).toBe(false);
  expect(await allows({ ...bob, botAppId: 'other', actor: { kind: 'channel', appId: 'other', id: 'bob' } })).toBe(false);
  expect(await allows(command as never)).toBe(false);
  expect(await allows(bob, 'read')).toBe(false);
  expect(await allows(bob, 'write', 'reconcile')).toBe(false);
  expect(verify).not.toHaveBeenCalled();
  expect(await allows(bob)).toBe(true);
  // 群成员授权没通过时，仍看用户授权。
  await grants.set({ ...users, id: 'members', actor: { kind: 'lark_group_members', appId: 'app' } });
  expect(await allows(bob)).toBe(true);
  expect(verify.mock.calls.slice(-2).map(([, use]) => use.actorKind)).toEqual(['lark_group_members', 'lark_users']);
});
