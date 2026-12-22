import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeStore, type AcpRuntime } from 'acpx/runtime';
import { canApproveOperation } from '@dutydeck/shared';
import { AcpxAdapter, buildAcpxSessionOptions, normalizeAcpxEvent } from './index.js';
import '../../../tests/support/short-acpx-reply-drain.js';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))));

describe('acpx ACP boundary', () => {
  it('warns once when turn status cannot be read and still completes real ACP turns', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-status-warning-')); dirs.push(cwd);
    const sessionKey = 'turn-status-warning';
    const warn = vi.fn(), onEvent = vi.fn();
    const adapter = new AcpxAdapter({
      ...agentConfig(), cwd, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], permissionMode: 'deny-all',
    }, { sessionKey, onEvent, log: { warn } });
    try {
      await adapter.start();
      const { runtime } = adapter as unknown as { runtime: AcpRuntime };
      vi.spyOn(runtime, 'getStatus').mockRejectedValue(new Error('turn status unavailable'));
      await expect(adapter.send('first turn')).resolves.toBeUndefined();
      await expect(adapter.send('second turn')).resolves.toBeUndefined();
      expect(onEvent.mock.calls.filter(([event]) => event.type === 'completed')).toHaveLength(2);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        component: 'AcpxAdapter', location: 'turnUsage', sessionId: sessionKey, error: 'turn status unavailable',
      }), expect.any(String));
    } finally { await adapter.stop(); }
  });

  it('initializes a custom Mock ACP agent and streams normalized events', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock ACP', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: e => events.push(e) });
    await adapter.start();
    await adapter.send('hello');
    expect(events.some(e => e.type === 'thinking')).toBe(true);
    expect(events.some(e => e.type === 'tool_call' && e.data.id === 'mock-tool-1')).toBe(true);
    expect(events.some(e => e.type === 'tool_result' && e.data.id === 'mock-tool-1')).toBe(true);
    expect(events.some(e => e.type === 'text' && e.data.text.includes('Mock reply'))).toBe(true);
    await adapter.stop();
  });

  it('preserves structured ACP protocol content through real runtime and a persistent session key', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-content-')); dirs.push(cwd);
    const config = { ...agentConfig(), cwd, command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')] };
    const sessionKey = 'structured-content-persistent';
    const runs: any[][] = [];
    for (let run = 0; run < 2; run++) {
      const events: any[] = []; runs.push(events);
      const adapter = new AcpxAdapter(config, { sessionKey, onEvent: event => events.push(event) });
      try { await adapter.start(); await adapter.send('structured content fixture'); } finally { await adapter.stop(); }
    }
    const contents = runs.map(events => events.filter(event => event.type === 'text' || event.type === 'tool_result').map(event => event.data.parts));
    expect(contents[1]).toEqual(contents[0]);
    expect(contents[0]).toEqual([
      [{ type: 'text', text: 'Report body' }, { type: 'resource_link', uri: 'file:///work/report.html', name: 'Report', mimeType: 'text/html' }],
      [{ type: 'image', mimeType: 'image/png', data: 'YWJj' }],
      [{ type: 'resource', resource: { uri: 'file:///work/report.html', mimeType: 'text/html', text: '<h1>Report</h1>' } }],
      [{ type: 'resource_link', uri: 'https://example.test/report', name: 'Report' }]
    ]);
    const record = await createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') }).load(sessionKey);
    expect(record?.name).toBe(sessionKey);
    expect(runs.every(events => events.at(-1)?.type === 'completed')).toBe(true);
  });

  it('retains a single large pure text event without a duplicate parts payload', () => {
    const text = '字'.repeat(100_000);
    expect(normalizeAcpxEvent({ type: 'text_delta', text })).toEqual({ type: 'text', data: { text } });
    expect(normalizeAcpxEvent({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })).toEqual({ type: 'text', data: { text } });
    expect(normalizeAcpxEvent({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })).toEqual({ type: 'thinking', data: { text } });
    const mixed = normalizeAcpxEvent({ sessionUpdate: 'tool_call_update', toolCallId: 'mixed', status: 'completed', content: [{ type: 'content', content: { type: 'text', text } }, { type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'a'.repeat(1024 * 1024) } }] });
    expect(mixed?.data.parts).toEqual([{ type: 'text', text }, { type: 'unsupported', originalType: 'image', reason: 'content_budget' }]);
  });

  it('reports the latest per-request tokens and cumulative cost from the ACPX record before each completion', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-usage-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock ACP', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start();
    await adapter.send('report usage one');
    await adapter.send('plain turn');
    await adapter.send('report usage two');
    await adapter.stop();
    const turns: any[][] = [[]];
    for (const event of events) { turns.at(-1)!.push(event); if (event.type === 'completed') turns.push([]); }
    const usage = turns.slice(0, 3).map(turn => turn.filter(event => event.type === 'status' && event.data.state === 'turn_usage'));
    expect(usage.map(items => items.length)).toEqual([1, 1, 1]);
    for (const turn of turns.slice(0, 3)) expect(turn.findIndex(event => event.data?.state === 'turn_usage')).toBe(turn.length - 2);
    const [first, repeated, second] = usage.map(items => items[0].data);
    expect(first).toMatchObject({ breakdown: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 5 }, cost: { amount: 0.25, currency: 'USD' } });
    // 没有新用量的一轮只会重复上一轮的键和累计成本，由账本去重、求差。
    expect(repeated).toEqual(first);
    expect(second.usageRef).not.toBe(first.usageRef);
    expect(second.cost).toEqual({ amount: 0.5, currency: 'USD' });
  });

  it('treats timeout as inactivity and lets an active turn exceed its configured duration', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-active-timeout-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock ACP', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: { mock_acp_heartbeat_ms: '600' }, permissionMode: 'deny-all', timeout: 1.2, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start();
    await expect(adapter.send('active longer than timeout')).resolves.toBeUndefined();
    expect(events.filter(event => event.type === 'thinking')).toHaveLength(3);
    expect(events.some(event => event.type === 'text' && event.data.text === 'long task completed')).toBe(true);
    await adapter.stop();
  });

  it('persists a Lark-style ask session with snake_case capability env and resolves its live request once', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-ask-acp-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const sessionKey = 'lark-ask-persistent-session';
    const adapter = new AcpxAdapter({
      id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd,
      env: {
        dutydeck_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', dutydeck_group_tools_token: 'group-token',
        dutydeck_relay_url: 'http://127.0.0.1:4310/api/relay', dutydeck_relay_token: 'relay-token'
      }, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
    }, { sessionKey, onEvent: event => events.push(event) });
    await adapter.start();
    const sending = adapter.send('request permission');
    await expect.poll(() => events.find(event => event.type === 'permission_request')?.data.toolCallId).toBe('permission-tool');
    await expect(adapter.resolvePermission(events.find(event => event.type === 'permission_request' && event.data.toolCallId === 'permission-tool').data.id, true)).resolves.toBe(true);
    await sending;
    expect(events.filter(event => event.type === 'permission_request' && event.data.status === 'pending')).toHaveLength(1);
    expect(events.some(event => event.type === 'text' && event.data.text.includes('selected'))).toBe(true);
    await adapter.stop();
    const persisted = await createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') }).load(sessionKey);
    const env = persisted?.acpx?.session_options?.env ?? {};
    expect(env).toMatchObject({ dutydeck_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', dutydeck_group_tools_token: 'group-token', dutydeck_relay_url: 'http://127.0.0.1:4310/api/relay', dutydeck_relay_token: 'relay-token' });
    expect(Object.keys(env).every(key => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key))).toBe(true);
  });

  describe('one-time native choices', () => {
    const allow = { kind: 'allow_once', optionId: 'yes', name: 'Allow' };
    const deny = { kind: 'reject_once', optionId: 'no', name: 'Reject' };
    const always = { kind: 'allow_always', optionId: 'always', name: 'Always' };
    const never = { kind: 'reject_always', optionId: 'never', name: 'Never' };
    const fixture = async (permissionMode: 'ask' | 'approve-reads' | 'full-trust') => {
      const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-native-once-')); dirs.push(cwd);
      const events: any[] = [];
      const adapter = new AcpxAdapter({ ...agentConfig(), cwd, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], permissionMode },
        { sessionKey: 'native-once', onEvent: event => events.push(event) });
      await adapter.start();
      return { adapter, send: (...requests: unknown[]) => adapter.send('native choices: ' + JSON.stringify(requests)),
        pending: () => events.filter(event => event.type === 'permission_request' && event.data.status === 'pending').map(event => event.data),
        outcomes: () => events.filter(event => event.type === 'text').map(event => JSON.parse(event.data.text)) };
    };
    it('never upgrades either decision to always, or selects ambiguous options', async () => {
      const h = await fixture('approve-reads');
      const cases = [[always, deny], [], [always, never], [{ ...allow, optionId: ' ' }, deny],
        [allow, { ...always, optionId: 'yes' }, deny], [allow, { ...allow, optionId: 'second' }, deny],
        [allow, { ...deny, optionId: 'yes' }]];
      try {
        const sending = h.send(...cases.map(options => ({ kind: 'read', rawInput: { path: 'a' }, options })));
        for (let index = 0; index < cases.length; index++) {
          await expect.poll(() => h.pending().length).toBe(index + 1);
          const current = h.pending()[index];
          expect(canApproveOperation(current.operation)).toBe(false);
          expect(await h.adapter.resolvePermission(current.id, true)).toBe(false);
          expect(await h.adapter.resolvePermission(current.id, false)).toBe(true);
        }
        await sending;
        expect(h.outcomes()).toEqual(['no', null, null, 'no', 'no', 'no', null].map(optionId =>
          optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }));
      } finally { await h.adapter.stop(); }
    });
    it('uses only a unique once option even when full-trust permits the action', async () => {
      const h = await fixture('full-trust');
      try {
        await h.send(...[[always, deny], [always, never], [always, allow, deny, never]].map(options => ({ rawInput: { command: 'pwd' }, options })));
        expect(h.outcomes()).toEqual([{ outcome: 'selected', optionId: 'no' }, { outcome: 'cancelled' }, { outcome: 'selected', optionId: 'yes' }]);
      } finally { await h.adapter.stop(); }
    });
    it('isolates serial decisions on a reused tool id, checks every diff target and never exposes bodies', async () => {
      const h = await fixture('ask');
      const options = [always, allow, deny, never];
      const edit = (paths: string[]) => ({ kind: 'edit', locations: [{ path: 'a.txt' }], options,
        content: paths.map(path => ({ type: 'diff', path, oldText: 'private-before', newText: 'private-after' })) });
      try {
        const sending = h.send({ rawInput: { command: 'pwd' }, options }, { rawInput: { command: 'ls' }, options },
          edit(['a.txt', 'b.txt']), edit(['a.txt']));
        await expect.poll(() => h.pending().length).toBe(1);
        const first = h.pending()[0];
        expect(first.operation.command).toBe('pwd');
        expect(await h.adapter.resolvePermission(first.id, false)).toBe(true);
        await expect.poll(() => h.pending().length).toBe(2);
        const second = h.pending()[1];
        expect(second.operation.command).toBe('ls');
        expect(second.toolCallId).toBe(first.toolCallId);
        expect(second.id).not.toBe(first.id);
        expect(await h.adapter.resolvePermission(first.id, true)).toBe(false);
        expect(await h.adapter.resolvePermission(second.id, false)).toBe(true);
        await expect.poll(() => h.pending().length).toBe(3);
        const multi = h.pending()[2];
        expect(multi.operation).toMatchObject({ resource: 'a.txt', resourceCount: 2, disclosure: 'unsupported' });
        expect(await h.adapter.resolvePermission(multi.id, true)).toBe(false);
        expect(await h.adapter.resolvePermission(multi.id, false)).toBe(true);
        await expect.poll(() => h.pending().length).toBe(4);
        expect(JSON.stringify(h.pending())).not.toContain('private-');
        expect(await h.adapter.resolvePermission(h.pending()[3].id, true)).toBe(true);
        await sending;
        expect(h.outcomes().map(outcome => outcome.optionId)).toEqual(['no', 'no', 'no', 'yes']);
      } finally { await h.adapter.stop(); }
    });
    it('cannot treat the next command as a credential and permits a simple single-line token', async () => {
      const h = await fixture('ask');
      try {
        const sending = h.send(...['echo --token\npwd', 'echo --token\nwhoami', 'deploy --token example'].map(command => ({
          options: [allow, deny], rawInput: { command } })));
        for (let index = 0; index < 3; index++) {
          await expect.poll(() => h.pending().length).toBe(index + 1);
          const current = h.pending()[index];
          expect(current.operation.command).toContain('[REDACTED]');
          expect(current.operation.disclosure).toBe(index === 2 ? 'credentials' : 'hidden');
          expect(await h.adapter.resolvePermission(current.id, true)).toBe(index === 2);
          if (index !== 2) expect(await h.adapter.resolvePermission(current.id, false)).toBe(true);
        }
        await sending;
        expect(h.outcomes().map(outcome => outcome.optionId)).toEqual(['no', 'no', 'yes']);
      } finally { await h.adapter.stop(); }
    });
  });

  it('retains only bounded redacted tool facts from a real ACP permission exchange', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-permission-facts-')); dirs.push(cwd);
    const events: any[] = [];
    const adapter = new AcpxAdapter({ ...agentConfig(), cwd, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], env: { mock_secret: 'synthetic-env-secret' } }, { sessionKey: 'permission-facts', onEvent: event => events.push(event) });
    try {
      await adapter.start();
      const sending = adapter.send('permission details');
      await expect.poll(() => events.find(event => event.type === 'permission_request')).toBeTruthy();
      const request = events.find(event => event.type === 'permission_request').data;
      expect(request).toMatchObject({ title: '运行项目测试', toolCallId: 'permission-tool', operation: { source: 'acp_tool_call', kind: 'execute', cwd: '/work/project', resource: '/work/project/config.ts', command: 'pnpm test --token=[REDACTED] && echo [REDACTED]' }, options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }, { id: 'deny', label: 'Deny', kind: 'reject_once' }] });
      expect(JSON.stringify(request)).not.toMatch(/synthetic-(cli|env)-secret|PRIVATE FILE CONTENT|DO NOT DISPLAY/);
      expect(request.operation.disclosure).toBe('unsupported');
      expect(await adapter.resolvePermission(request.id, true)).toBe(false);
      expect(await adapter.resolvePermission(request.id, false)).toBe(true);
      expect(await adapter.resolvePermission(request.id, false)).toBe(false);
      await sending;
      expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"deny"'))).toBe(true);
    } finally { await adapter.stop(); }
  });

  it('maps ACP cancel to acpx cancel and retains the session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-cancel-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent() {} });
    await adapter.start(); await adapter.interrupt(); await adapter.resume(); await adapter.stop();
  });

  it.each([
    ['ask', 'deny-all'],
    ['deny-all', 'deny-all'],
    ['approve-reads', 'approve-reads'],
    ['full-trust', 'approve-all']
  ] as const)('maps Dutydeck %s to ACPX %s at construction time', (permissionMode, expected) => {
    const adapter = new AcpxAdapter({ ...agentConfig(), permissionMode }, { onEvent() {} });
    expect((adapter as any).runtime.options.permissionMode).toBe(expected);
  });

  it('does not advertise a fake live permission-mode switch on an ACPX adapter', () => {
    const adapter = new AcpxAdapter(agentConfig(), { onEvent() {} });
    expect((adapter as any).setPermissionMode).toBeUndefined();
  });

  it('auto-approves ACP permission requests in full-trust mode', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-full-trust-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start(); await adapter.send('request permission');
    expect(events.some(event => event.type === 'text' && event.data.text.includes('selected'))).toBe(true);
    expect(events.some(event => event.type === 'permission_request')).toBe(false);
    await adapter.stop();
  });

  it.each(['ask', 'approve-reads'] as const)('auto-approves only scoped agent commands through real ACPX in %s', async permissionMode => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-agent-command-')); dirs.push(cwd);
    const events: any[] = [];
    const adapter = new AcpxAdapter({ ...agentConfig(), cwd, command: process.execPath,
      args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], permissionMode,
      env: { dutydeck_group_tools_url: 'http://localhost/unused', dutydeck_group_tools_token: 'fixture-token', dutydeck_group_tools_command: 'node /x/cli.js' } },
      { onEvent: event => events.push(event) });
    const send = (command: string) => adapter.send(`agent command permission: ${command}`);
    try {
      await adapter.start();
      const record = await createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') }).load((adapter as any).sessionKey);
      expect(record?.acpx?.session_options?.env?.dutydeck_group_tools_command).toBe('node /x/cli.js');
      await send('node /x/cli.js agent status');
      expect(events).toContainEqual(expect.objectContaining({ type: 'permission_request', data: expect.objectContaining({ status: 'approved', title: expect.stringContaining('因 dutydeck agent 命令自动放行') }) }));
      expect(events.some(event => event.data.status === 'pending')).toBe(false);
      expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"allow"'))).toBe(true);
      for (const command of ['node /x/cli.js agent status && x', 'dutydeck agent status']) {
        events.length = 0;
        const sending = send(command);
        await expect.poll(() => events.some(event => event.type === 'permission_request' && event.data.status === 'pending')).toBe(true);
        await adapter.resolvePermission(events.find(event => event.type === 'permission_request' && event.data.toolCallId === 'agent-command').data.id, false);
        await sending;
        expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"deny"'))).toBe(true);
      }
      events.length = 0;
      adapter.setRiskPolicy({ enabled: true, authorized: false, pattern: 'agent\\s+status' });
      await send('node /x/cli.js agent status');
      expect(events).toContainEqual(expect.objectContaining({ type: 'permission_request', data: expect.objectContaining({ status: 'rejected' }) }));
      expect(events.some(event => event.data.status === 'approved' || event.data.status === 'pending')).toBe(false);
    } finally { await adapter.stop(); }
  });

  it('keeps title-guessed reads waiting for approval through real ACPX in approve-reads mode', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-approve-reads-')); dirs.push(cwd);
    const events: any[] = [];
    const adapter = new AcpxAdapter({ ...agentConfig(), cwd, command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], permissionMode: 'approve-reads' }, { onEvent: event => events.push(event) });
    try {
      await adapter.start();
      await adapter.send('permission declared read');
      expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"allow"'))).toBe(true);
      expect(events.some(event => event.type === 'permission_request')).toBe(false);
      // 执行端没声明 kind，acpx 会按标题猜成 read；不能因此自动放行，要等人审批。
      events.length = 0;
      const sending = adapter.send('permission guessed read');
      await expect.poll(() => events.some(event => event.type === 'permission_request' && event.data.toolCallId === 'permission-tool' && event.data.status === 'pending')).toBe(true);
      await adapter.resolvePermission(events.find(event => event.type === 'permission_request' && event.data.toolCallId === 'permission-tool').data.id, false);
      await sending;
      expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"deny"'))).toBe(true);
    } finally { await adapter.stop(); }
  });

  it('rejects a matching ACP permission before it reaches the Web approval UI', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-risk-gate-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    adapter.setRiskPolicy({ enabled: true, authorized: false, pattern: 'Edit\\s+a\\s+file', actorEmail: 'user@example.com' });
    await adapter.start();
    await adapter.send('request permission');
    expect(events).toContainEqual(expect.objectContaining({ type: 'permission_request', data: expect.objectContaining({ toolCallId: 'permission-tool', status: 'rejected', title: expect.stringContaining('Dutydeck') }) }));
    expect(events.some(event => event.type === 'permission_request' && event.data.status === 'pending')).toBe(false);
    expect(await adapter.resolvePermission(events.find(event => event.type === 'permission_request' && event.data.toolCallId === 'permission-tool').data.id, true)).toBe(false);
    await adapter.stop();
  });

  it('rechecks current group policy for real ACP requests with a persisted session key', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-live-risk-')); dirs.push(cwd);
    const events: any[] = [];
    let authorized = true;
    let unavailable = false;
    const adapter = new AcpxAdapter({ ...agentConfig(), cwd, command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], permissionMode: 'full-trust', env: { dutydeck_group_tools_token: 'synthetic-token' } }, {
      sessionKey: 'live-policy-session', onEvent: event => events.push(event),
      resolveRiskPolicy: async () => { if (unavailable) throw new Error('Policy unavailable'); return { enabled: true, authorized, pattern: 'Edit' }; }
    });
    try {
      await adapter.start();
      await adapter.send('request permission');
      expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"allow"'))).toBe(true);
      events.length = 0; authorized = false;
      await adapter.send('request permission');
      expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"deny"'))).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ type: 'permission_request', data: expect.objectContaining({ status: 'rejected' }) }));
      events.length = 0; authorized = true; unavailable = true;
      await adapter.send('request permission');
      expect(events.some(event => event.type === 'text' && event.data.text.includes('"optionId":"deny"'))).toBe(true);
    } finally { await adapter.stop(); }
    const persisted = await createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') }).load('live-policy-session');
    expect(persisted?.acpx?.session_options?.env?.dutydeck_group_tools_token).toBe('synthetic-token');
    expect(JSON.stringify(persisted)).not.toContain('resolveRiskPolicy');
  });

  async function stalePermissionHarness(timeout: number, sessionKey: string) {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-stale-permission-')); dirs.push(cwd);
    const events: any[] = [];
    let releasePolicy!: () => void, markPolicyEntered!: () => void, policyCalls = 0;
    const policy = new Promise<void>(resolve => { releasePolicy = resolve; });
    const policyEntered = new Promise<void>(resolve => { markPolicyEntered = resolve; });
    const adapter = new AcpxAdapter({ ...agentConfig(), cwd, timeout, args: [resolve(process.cwd(), 'packages/acp-client/tests/fixtures/stale-permission-agent.mjs')], env: { fixture_decisions: join(cwd, 'decisions.jsonl') } }, {
      sessionKey, onEvent: event => events.push(event),
      resolveRiskPolicy: () => {
        if (++policyCalls !== 1) return Promise.resolve(undefined);
        markPolicyEntered();
        return policy.then(() => undefined);
      }
    });
    return { adapter, events, policyEntered, releasePolicy: () => releasePolicy(), decisions: join(cwd, 'decisions.jsonl'), sessionKey, cwd };
  }

  it('fences a late permission policy callback out of a new turn and its idle timeout', async () => {
    // Give the subprocess handshake its usual budget. Only the new turn's inactivity timer is under test.
    const h = await stalePermissionHarness(10, 'stale-permission-timeout');
    try {
      await h.adapter.start();
      h.adapter.agent.timeout = 0.2;
      const old = h.adapter.send('old');
      await h.policyEntered;
      await h.adapter.interrupt(); await old;
      const current = h.adapter.send('new silent');
      await expect.poll(() => h.events.some(event => event.type === 'text' && event.data.text === 'new is running')).toBe(true);
      h.releasePolicy();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(h.events.filter(event => event.type === 'permission_request')).toEqual([]);
      await expect(h.adapter.resolvePermission('shared-tool', true)).resolves.toBe(false);
      await expect(current).resolves.toBeUndefined();
      expect(h.events).toContainEqual(expect.objectContaining({ type: 'error', data: expect.objectContaining({ code: 'AGENT_IDLE_TIMEOUT' }) }));
      expect(h.events).toContainEqual(expect.objectContaining({ type: 'completed', data: expect.objectContaining({ stopReason: 'idle_timeout' }) }));
      const replies = readFileSync(h.decisions, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(replies).toContainEqual(expect.objectContaining({ id: 'old-permission-rpc', result: { outcome: { outcome: 'cancelled' } } }));
    } finally { await h.adapter.stop(); }
    expect((await createRuntimeStore({ stateDir: join(h.cwd, '.dutydeck', 'acpx') }).load(h.sessionKey))?.name).toBe(h.sessionKey);
  }, 20_000);

  it('does not let a stale callback resolve a new permission that reuses the toolCallId', async () => {
    const h = await stalePermissionHarness(10, 'stale-permission-reused-id');
    try {
      await h.adapter.start();
      const old = h.adapter.send('old');
      await h.policyEntered;
      await h.adapter.interrupt(); await old;
      const current = h.adapter.send('new permission');
      await expect.poll(() => h.events.some(event => event.type === 'permission_request' && event.data.status === 'pending')).toBe(true);
      h.releasePolicy();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(h.events.filter(event => event.type === 'permission_request' && event.data.status === 'pending')).toHaveLength(1);
      await expect(h.adapter.resolvePermission(h.events.find(event => event.type === 'permission_request' && event.data.toolCallId === 'shared-tool').data.id, true)).resolves.toBe(true);
      await current;
      expect(h.events.some(event => event.type === 'text' && event.data.text === 'new permission selected')).toBe(true);
    } finally { await h.adapter.stop(); }
  }, 20_000);

  it('hard-stops an active turn even while permission is pending', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-hard-stop-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs'); const events: any[] = [];
    const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { onEvent: event => events.push(event) });
    await adapter.start(); const sending = adapter.send('request permission');
    await expect.poll(() => events.some(event => event.type === 'permission_request')).toBe(true);
    await expect(adapter.stop()).resolves.toBeUndefined();
    await expect(sending).resolves.toBeUndefined();
  });

  it('preserves the original persistent session and fails when the agent no longer recognizes its id', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-stale-session-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const config = { id: 'mock', name: 'Mock', command: process.execPath, args: [fixture], protocol: 'acp' as const, cwd, env: { mock_acp_reject_unknown_load: '1' }, permissionMode: 'deny-all' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const first = new AcpxAdapter(config, { sessionKey: 'same-dutydeck-session', onEvent() {} });
    await first.start(); await first.stop();
    const second = new AcpxAdapter(config, { sessionKey: 'same-dutydeck-session', onEvent() {} });
    await expect(second.start()).resolves.toBeUndefined();
    const store=createRuntimeStore({stateDir:join(cwd,'.dutydeck','acpx')});
    const before=await store.load('same-dutydeck-session');
    await expect(second.send('after stale session')).rejects.toThrow(/could not be resumed/);
    expect((await store.load('same-dutydeck-session'))?.acpSessionId).toBe(before?.acpSessionId);
    expect((await store.load('same-dutydeck-session'))?.acpx?.reset_on_next_ensure).not.toBe(true);
    await second.stop();
  });

  it('accepts grouped config option values for runtime model and reasoning effort switches with a persistent session key', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-grouped-')); dirs.push(cwd);
    const adapter = new AcpxAdapter({ ...agentConfig(), id: 'grouped', cwd, command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/acp-strict-native-agent.mjs')], env: { native_directory: cwd, native_grouped: '1' } }, { sessionKey: 'grouped-persistent', onEvent() {} });
    try {
      await adapter.start();
      await adapter.setModel('B');
      await adapter.setReasoningEffort('high');
      await expect(adapter.setModel('C')).rejects.toMatchObject({ code: 'CONFIGURATION_REJECTED' });
      expect(JSON.parse(readFileSync(join(cwd, 'native-state.json'), 'utf8'))).toMatchObject({ model: 'B', effort: 'high' });
    } finally { await adapter.stop(); }
  });

  it('passes the selected model into ACP session creation options', () => {
    expect(buildAcpxSessionOptions({ ...agentConfig(), model: 'model-selected-in-web' })).toMatchObject({ model: 'model-selected-in-web' });
  });

  it('persists the system prompt with ACPX keys and reuses it for the same session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-system-prompt-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'system-prompt-session';
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const first = new AcpxAdapter({ ...base, systemPrompt: 'original session prompt' }, { sessionKey, onEvent() {} });
    await first.start(); await first.stop();

    const store = createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.system_prompt).toBe('original session prompt');

    const restored = new AcpxAdapter({ ...base, systemPrompt: 'new global prompt' }, { sessionKey, onEvent() {} });
    await restored.start(); await restored.stop();
    expect((await store.load(sessionKey))?.acpx?.session_options?.system_prompt).toBe('original session prompt');
  });

  it.each([false, true])('clears inherited Herdr identity in a real persistent ACP agent (vendor bridge: %s)', async bridged => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-herdr-acp-')); dirs.push(cwd);
    const fixture = resolve('tests/fixtures/mock-acp-agent.mjs');
    const inherited = { HERDR_SOCKET_PATH: '/user/default.sock', HERDR_ENV: '1', HERDR_PANE_ID: 'user:p1', HERDR_WORKSPACE_ID: 'user', HERDR_TAB_ID: 'user:t1', HERDR_SESSION: 'default', HERDR_CONFIG_PATH: '/user/config', HERDR_CUSTOM: 'outer' };
    for (const [key,value] of Object.entries(inherited)) vi.stubEnv(key,value);
    const env = { dutydeck_herdr_session: 'dutydeck-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', dutydeck_herdr_command: "'/node' '/runtime/cli.js' session herdr --", ...(bridged ? { MOCK_VENDOR_TOKEN: 'fixture' } : {}), HERDR_PANE_ID: 'fake:p1' };
    const sessionKey = 'herdr-persistent-session';
    const events: any[] = [];
    const adapter = new AcpxAdapter({ ...agentConfig(), cwd, command:process.execPath,args:[fixture],env },{sessionKey,onEvent:event=>events.push(event)});
    try {
      await adapter.start(); await adapter.send('report herdr environment');
      const actual = JSON.parse(events.find(event=>event.type==='text').data.text);
      expect(actual).toEqual({dutydeck_herdr_session:env.dutydeck_herdr_session,dutydeck_herdr_command:env.dutydeck_herdr_command});
      await adapter.stop();
      const record=await createRuntimeStore({stateDir:join(cwd,'.dutydeck','acpx')}).load(sessionKey);
      expect(record?.acpx?.session_options?.env).toMatchObject(actual);
      expect(Object.keys(record!.acpx!.session_options!.env!).every(key=>/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key))).toBe(true);
      expect(process.env.HERDR_PANE_ID).toBe('user:p1');
    } finally { await adapter.stop(); vi.unstubAllEnvs(); }
  });

  it('bridges uppercase Agent env without persisting an uppercase session key', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-agent-env-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const events: any[] = [];
    const sessionKey = 'uppercase-agent-env-session';
    const adapter = new AcpxAdapter({
      ...agentConfig(), cwd, command: process.execPath, args: [fixture],
      env: { MOCK_VENDOR_TOKEN: 'vendor-secret', dutydeck_group_tools_url: 'http://127.0.0.1:4310/tools' }
    }, { sessionKey, onEvent: event => events.push(event) });
    await expect(adapter.start()).resolves.toBeUndefined();
    await adapter.send('report bridged environment');
    expect(events.some(event => event.type === 'text' && event.data.text === 'Bridged: vendor-secret')).toBe(true);
    await adapter.stop();

    const store = createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') });
    const persisted = (await store.load(sessionKey))?.acpx?.session_options?.env ?? {};
    expect(persisted).not.toHaveProperty('MOCK_VENDOR_TOKEN');
    expect(Object.keys(persisted).every(key => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key))).toBe(true);
    expect(JSON.stringify(persisted)).not.toContain('vendor-secret');
    expect(persisted.dutydeck_group_tools_url).toBe('http://127.0.0.1:4310/tools');
  });

  it('recreates a persisted ACP session once when its scoped group capability changes', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-group-env-refresh-')); dirs.push(cwd);
    const fixture = resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs');
    const sessionKey = 'group-capability-refresh-session';
    const base = { ...agentConfig(), cwd, command: process.execPath, args: [fixture] };
    const first = new AcpxAdapter({
      ...base,
      env: { dutydeck_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', dutydeck_group_tools_token: 'legacy-random-token', dutydeck_relay_url: 'http://127.0.0.1:4310/api/relay', dutydeck_relay_token: 'relay-v1', dutydeck_relay_command: '/old/dutydeck' }
    }, { sessionKey, onEvent() {} });
    await first.start(); await first.stop();
    const store = createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') });
    expect((await store.load(sessionKey))?.acpx?.session_options?.env?.dutydeck_group_tools_token).toBe('legacy-random-token');

    const second = new AcpxAdapter({
      ...base,
      env: { dutydeck_group_tools_url: 'http://127.0.0.1:4310/api/lark/agent-tools', dutydeck_group_tools_token: 'v1.stable-token', dutydeck_relay_url: 'http://127.0.0.1:9321/api/relay', dutydeck_relay_token: 'relay-v2', dutydeck_relay_command: '/new/dutydeck' }
    }, { sessionKey, onEvent() {} });
    await second.start(); await second.stop();
    expect((await store.load(sessionKey))?.acpx?.session_options?.env?.dutydeck_group_tools_token).toBe('v1.stable-token');
    expect((await store.load(sessionKey))?.acpx?.session_options?.env?.dutydeck_relay_url).toBe('http://127.0.0.1:9321/api/relay');

    const third = new AcpxAdapter({ ...base, env: {} }, { sessionKey, onEvent() {} });
    await third.start(); await third.stop();
    expect((await store.load(sessionKey))?.acpx?.session_options?.env ?? {}).not.toHaveProperty('dutydeck_relay_url');
  });

  it('normalizes raw ACP session/update envelopes', () => {
    const options = [{ kind: 'allow_once', optionId: 'allow' }];
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TraeX says hi' } } } })).toMatchObject({ type: 'text', data: { text: 'TraeX says hi' } });
    // 审批卡意图摘要的输入：执行端声明的工具类别，多个文件时带数量。
    expect(normalizeAcpxEvent({ type: 'permission_request', requestId: 'perm-files', update: { options, toolCallId: 'tool-files', title: 'Edit files', kind: 'edit', locations: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/c.ts' }] } }))
      .toMatchObject({ type: 'permission_request', data: { id: 'perm-files', operation: { source: 'acp_tool_call', kind: 'edit', resource: 'src/a.ts', resourceCount: 3, disclosure: 'unsupported' } } });
    expect(normalizeAcpxEvent({ type: 'permission_request', requestId: 'perm-one', update: { options, toolCallId: 'tool-one', title: 'Edit file', kind: 'edit', locations: [{ path: 'src/a.ts' }] } }))
      .toMatchObject({ type: 'permission_request', data: { operation: { source: 'acp_tool_call', kind: 'edit', resource: 'src/a.ts', disclosure: 'complete' } } });
    expect((normalizeAcpxEvent({ type: 'permission_request', requestId: 'perm-one', update: { options, toolCallId: 'tool-one', title: 'Edit file', kind: 'edit', locations: [{ path: 'src/a.ts' }] } }) as any).data.operation.resourceCount).toBeUndefined();
    // 只有与字符串原文逐字相同的命令才标 commandExact（工作区审批规则只认这种）；脱敏过的、数组形式的不标。
    const commandOf = (command: unknown) => (normalizeAcpxEvent({ type: 'permission_request', requestId: 'perm-cmd', update: { options, toolCallId: 'tool-cmd', kind: 'execute', rawInput: { command } } }) as any).data.operation;
    expect(commandOf('pnpm test --filter x')).toMatchObject({ command: 'pnpm test --filter x', commandExact: true });
    expect(commandOf('pnpm test --token=abc123')).not.toHaveProperty('commandExact');
    expect(commandOf(' pnpm test')).not.toHaveProperty('commandExact');
    expect(commandOf(['bash', '-lc', 'pnpm test'])).toEqual({ source: 'acp_tool_call', kind: 'execute', disclosure: 'unsupported' });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', title: 'pwd' } } })).toMatchObject({ type: 'tool_call', data: { id: 'tool-1', status: 'running' } });
    expect(normalizeAcpxEvent({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' } } })).toMatchObject({ type: 'tool_result', data: { id: 'tool-1', status: 'completed' } });
    expect(normalizeAcpxEvent({ type: 'status', tag: 'usage_update', used: 1200, size: 200000, breakdown: { totalTokens: 1300 } })).toEqual({ type: 'status', data: { state: 'usage', used: 1200, size: 200000, breakdown: { totalTokens: 1300 }, cost: undefined } });
    expect(normalizeAcpxEvent({ type: 'status', tag: 'available_commands_update', availableCommands: [{ name: 'compact' }] })).toEqual({ type: 'status', data: { state: 'commands', availableCommands: [{ name: 'compact' }] } });
  });

  it('maps context-compaction banners to status events instead of agent messages', () => {
    const chunk = (text: string) => ({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    expect(normalizeAcpxEvent(chunk('Compacting...'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'start' } });
    expect(normalizeAcpxEvent(chunk('\n\nCompacting completed.'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'completed' } });
    expect(normalizeAcpxEvent(chunk('\n\nCompacting failed: context window exceeded'))).toEqual({ type: 'status', data: { state: 'compaction', phase: 'failed', detail: 'context window exceeded' } });
    // 普通回复文本不应被误判为压缩横幅。
    expect(normalizeAcpxEvent(chunk('Compacting the workspace is done.'))).toMatchObject({ type: 'text', data: { text: 'Compacting the workspace is done.' } });
  });
});

it('keeps workspace session state private and out of the workspace repository', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-private-state-')); dirs.push(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  const sessionKey = 'private-state-session';
  const config = { ...agentConfig(), cwd, command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')],
    env: { dutydeck_relay_token: 'synthetic-relay-token', VENDOR_API_TOKEN: 'synthetic-vendor-token' } };
  const state = (path: string) => join(cwd, '.dutydeck', path);
  const sessionFile = `acpx/sessions/${sessionKey}.json`;
  const modes = (paths: string[]) => paths.map(path => statSync(state(path)).mode & 0o777);
  const first = new AcpxAdapter(config, { sessionKey, onEvent() {} });
  await first.start(); await first.stop();
  expect(readFileSync(state(sessionFile), 'utf8')).toContain('synthetic-relay-token');
  expect(modes(['.', 'acpx', 'acpx/sessions', 'runtime-env', sessionFile])).toEqual([0o700, 0o700, 0o700, 0o700, 0o600]);
  expect(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, encoding: 'utf8' })).toBe('');

  for (const path of ['.', 'acpx', 'acpx/sessions']) chmodSync(state(path), 0o755);
  chmodSync(state(sessionFile), 0o644);
  const second = new AcpxAdapter({ ...config, env: {} }, { sessionKey, onEvent() {} });
  await second.start(); await second.stop();
  expect(modes(['.', 'acpx', 'acpx/sessions', sessionFile])).toEqual([0o700, 0o700, 0o700, 0o600]);
});

function agentConfig() {
  return { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp' as const, env: {}, permissionMode: 'ask' as const, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
}

it('preserves Claude quota metadata through real ACPX with a persistent session key', async () => {
  vi.stubEnv('BOTMUX_SESSION_ID', 'sentinel-outer-session');
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-acp-quota-')); dirs.push(cwd);
  const events: any[] = [];
  const sessionKey = 'usage_hud_regression';
  const adapter = new AcpxAdapter({ id: 'mock', name: 'Mock', command: process.execPath, args: [resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, env: { dutydeck_session_id: sessionKey }, permissionMode: 'deny-all', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }, { sessionKey, onEvent: e => events.push(e) });
  try {
    await adapter.start(); await adapter.send('report usage rate limits');
    expect(events.find(e => e.data?.rateLimits)?.data).toMatchObject({ state: 'usage', used: 1200, size: 200000, rateLimits: { fiveHour: { usedPercent: 42, resetsAt: 1791000000 }, sevenDay: { usedPercent: 75, resetsAt: 1791500000 } } });
    const record = await createRuntimeStore({ stateDir: join(cwd, '.dutydeck', 'acpx') }).load(sessionKey);
    // Launcher metadata is persisted with legal keys and consumed before the
    // final Agent spawn; the real child-environment test checks that boundary.
    expect(record?.acpx?.session_options?.env).toEqual({
      dutydeck_session_id: sessionKey,
      dutydeck_agent_env_file: join(cwd, '.dutydeck', 'runtime-env', `${createHash('sha256').update(sessionKey).digest('hex')}.json`),
      dutydeck_agent_env_digest: createHash('sha256').update('{}').digest('hex')
    });
    expect(JSON.stringify(events.find(e => e.data?.rateLimits))).not.toContain('private');
  } finally { await adapter.stop(); vi.unstubAllEnvs(); }
});

describe('Claude ACP secret-guard version compatibility', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  const fixture = (cwd: string, version: string, extraEnv: Record<string, string> = {}) => {
    const bin = join(cwd, 'bin');
    mkdirSync(bin);
    const executable = join(bin, 'claude');
    const output = version === 'probe-failure' ? 'process.exit(1);'
      : `process.stdout.write(${JSON.stringify(version === 'unknown-fork' ? '2.1.999 (Unknown Fork)\n' : `${version} (Claude Code)\n`)});`;
    writeFileSync(executable, `#!${process.execPath}\nif (process.argv.includes('--version')) { ${output} }\n`);
    chmodSync(executable, 0o755);
    const policies = join(cwd, '.dutydeck', 'security', 'sessions');
    mkdirSync(policies, { recursive: true });
    writeFileSync(join(policies, 'claude-guard-version-session.json'), JSON.stringify({ enabled: true, authorized: false, pattern: '.*' }));
    vi.stubEnv('CLAUDE_CODE_EXECUTABLE', undefined);
    return {
      id: 'claude', name: 'Claude', command: process.execPath,
      args: [resolve(process.cwd(), 'packages/acp-client/agents/claude-acp.mjs')], protocol: 'acp' as const,
      cwd, env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        DUTYDECK_CLAUDE_ACP_COMMAND: process.execPath,
        DUTYDECK_CLAUDE_ACP_ARGS_JSON: JSON.stringify([resolve(process.cwd(), 'tests/fixtures/mock-acp-agent.mjs')]),
        dutydeck_session_id: 'claude-guard-version-session',
        ...extraEnv,
      },
      permissionMode: 'full-trust' as const, timeout: 10,
      capabilities: { pause: false, resume: true }, builtin: true,
    };
  };

  const calls = (log: string) => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { method: string; prompt?: string });

  it.each(['2.1.220', '2.1.295', 'probe-failure', 'unknown-fork'])('submits a credential-protected send on Claude %s', async version => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-claude-acp-send-')); dirs.push(cwd);
    const log = join(cwd, 'calls.jsonl');
    const events: any[] = [];
    const adapter = new AcpxAdapter(fixture(cwd, version, { mock_acp_call_log: log }), {
      sessionKey: 'claude-guard-version-session', onEvent: event => events.push(event),
      resolveRiskPolicy: async () => ({ enabled: true, authorized: false, pattern: '.*' }),
    });
    try {
      await expect(adapter.send('protected prompt')).resolves.toBeUndefined();
      expect(events.filter(event => event.type === 'text')).toHaveLength(1);
      expect(calls(log).filter(call => call.method === 'session/prompt').map(call => call.prompt)).toEqual(['protected prompt']);
    } finally { await adapter.stop(); }
  }, 20_000);

  it.each(['2.1.220', '2.1.295', 'probe-failure', 'unknown-fork'])('submits automatic compaction on Claude %s', async version => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-claude-acp-compact-')); dirs.push(cwd);
    const log = join(cwd, 'calls.jsonl');
    const adapter = new AcpxAdapter(fixture(cwd, version, { mock_acp_call_log: log, mock_acp_compact: '1' }), {
      sessionKey: 'claude-guard-version-session', onEvent: () => {},
      resolveRiskPolicy: async () => ({ enabled: true, authorized: false, pattern: '.*' }),
    });
    try {
      await expect(adapter.compact()).resolves.toBe('completed');
      expect(calls(log).filter(call => call.method === 'session/prompt').map(call => call.prompt)).toEqual(['/compact']);
    } finally { await adapter.stop(); }
  }, 20_000);

  it.each(['2.1.220', 'probe-failure'])('submits a protected prompt after restoring Claude %s', async version => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-claude-acp-restore-')); dirs.push(cwd);
    const log = join(cwd, 'calls.jsonl');
    const config = fixture(cwd, version, { mock_acp_call_log: log });
    const sessionKey = 'claude-guard-version-session';
    const first = new AcpxAdapter(config, { sessionKey, onEvent: () => {} });
    await first.start();
    await first.stop();
    expect(calls(log).filter(call => call.method === 'spawn')).toHaveLength(1);

    const restored = new AcpxAdapter(config, {
      sessionKey, onEvent: () => {},
      resolveRiskPolicy: async () => ({ enabled: true, authorized: false, pattern: '.*' }),
    });
    try {
      await restored.start();
      expect(calls(log).filter(call => call.method === 'spawn')).toHaveLength(1);
      await expect(restored.send('protected after restore')).resolves.toBeUndefined();
      expect(calls(log).filter(call => call.method === 'spawn')).toHaveLength(2);
      expect(calls(log).filter(call => call.method === 'session/prompt').map(call => call.prompt)).toEqual(['protected after restore']);
    } finally { await restored.stop(); }
  }, 20_000);
});
