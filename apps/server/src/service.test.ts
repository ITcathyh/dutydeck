import { runtimeInputs } from '../../../tests/support/runtime-construction.js';
import { backgroundKindCases } from '../../../tests/support/background-kind-cases.js';
import { classifyUsage } from './usage/ledger.js';
import { PluginRuntimeHooks } from './plugins/integration.js';
import { PluginHookBus } from './plugins/hooks.js';
import { taskReportHint } from '@dutydeck/relay';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../tests/support/wait-for-defaults.js';
import { createServer } from 'node:net';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { botAppIdOfSession, type Session } from '@dutydeck/shared';
import { LarkAgentToolsService } from './lark/agent-tools/tools.js';
import { HerdrSessions } from './terminal/herdr.js';
import { claudePlanGuardMatcher, createCliAdapter } from '@dutydeck/cli-adapters';
import { secretGuardHookCommand, secretGuardToolMatcher } from '@dutydeck/shared/secret-guard';
import { getAuthToken } from './auth/auth.js';
import { createAppLogger } from './app.js';
import { accessMode, listenOptions, unauthenticatedListenRefusal } from './auth/access-policy.js';
import { createDutydeckPersistentBackend } from '@dutydeck/pty-driver';
import { startLocalServer } from './service.js';

const temporaryDirectories: string[] = [];
const tmuxSessions: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const session of tmuxSessions.splice(0)) {
    spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
  }
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return reject(new Error('expected TCP address'));
    server.close(error => error ? reject(error) : resolve(address.port));
  });
});

it('composes frozen collaboration prompts without tool, plugin-result or Herdr discovery, preserving other sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dutydeck-frozen-prompt-'));
  temporaryDirectories.push(root);
  const database = join(root, 'dutydeck.db');
  const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' }); seed.close();
  const service = await startLocalServer({ webRoot: root, env: {
    ...process.env, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
    DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: database, DUTYDECK_AUTH: 'false',
    DUTYDECK_DISABLE_LARK_LISTENER: 'true', DUTYDECK_AGENTS_JSON: '[]'
  } });
  const options = runtimeInputs(service.runtime).options;
  const tools = vi.fn(() => [{ kind: 'dynamic_context' as const, trustScope: 'host:current_authority', content: 'TOOLS\n\n' }]);
  vi.spyOn(LarkAgentToolsService.prototype, 'toolPromptContributor').mockReturnValue({ stage: 'capability', order: 10, sessions: 'host-enabled', contribute: tools });
  const herdr = vi.spyOn(HerdrSessions.prototype, 'prompt').mockReturnValue('HERDR');
  const active = vi.spyOn(service.runtime, 'getActiveTaskContext');
  const base: Session = { id: 'prompt-fixture', agentId: 'fixture', cwd: root, state: 'idle', runId: 'fixture', createdAt: '', updatedAt: '',
    source: 'lark', sourceId: 'cli_test:oc_group:group:collaboration:mandate', permissionMode: 'deny-all' };
  const prompt = '仅使用冻结材料完成分析，不调用工具';
  try {
    for (const protocol of ['acp', 'pty-cli'] as const) for (const terminalBackend of ['tmux', 'herdr'] as const) {
      const session = { ...base, protocol, terminalBackend };
      for (const promptPolicyVersion of ['legacy-v1', 'optimized-v1'] as const) {
        const result = await options.promptAssembler!.atExecute(session, prompt, { promptPolicyVersion, promptParts: [{ kind: 'user_request', trustScope: 'user_request', content: prompt }] });
        expect(result).toMatchObject({ prompt, diagnostics: { templateVersion: promptPolicyVersion, beforeChars: prompt.length, afterChars: prompt.length } });
        for (const fallbackReason of ['invalid_configuration', 'configuration_unavailable']) {
          const context = { promptPolicyVersion, promptDiagnostics: { templateVersion: promptPolicyVersion, beforeChars: prompt.length, afterChars: prompt.length, deduplicatedParts: 0, parts: [], fallbackReason } };
          expect(await options.promptAssembler!.atExecute(session, prompt, context)).toMatchObject({ prompt, diagnostics: { fallbackReason } });
          expect(await options.promptAssembler!.atExecute(session, prompt, { ...context, promptParts: [{ kind: 'user_request', trustScope: 'user_request', content: 'mismatched source' }] }))
            .toMatchObject({ prompt, diagnostics: { fallbackReason: 'source_render_mismatch' } });
        }
      }
      const env = options.launchContext!.environment!(session);
      expect(env.dutydeck_frozen_materials).toBe(protocol === 'pty-cli' ? 'true' : undefined);
      expect(env.dutydeck_relay_token).toBeTruthy();
    }
    expect(tools).not.toHaveBeenCalled(); expect(herdr).not.toHaveBeenCalled(); expect(active).not.toHaveBeenCalled();
    for (const protocol of ['acp', 'pty-cli'] as const) for (const patch of [
      { permissionMode: 'approve-reads' as const }, { permissionMode: 'full-trust' as const },
      { sourceId: 'cli_test:oc_group:group' }, { source: 'web', sourceId: undefined }, { source: 'terminal', sourceId: undefined }
    ]) {
      const session = { ...base, protocol, ...patch };
      const result = await options.promptAssembler!.atExecute(session, prompt, { promptDiagnostics: { templateVersion: 'legacy-v1', beforeChars: prompt.length, afterChars: prompt.length,
        deduplicatedParts: 0, parts: [], fallbackReason: 'configuration_unavailable' } });
      expect(typeof result === 'string' ? result : result.prompt).toBe(`TOOLS\n\n${taskReportHint('dutydeck')}\n\nHERDR\n\n${prompt}`);
      expect(result).toMatchObject({ diagnostics: { fallbackReason: 'configuration_unavailable' } });
      expect(options.launchContext!.environment!(session).dutydeck_frozen_materials).toBeUndefined();
    }
  } finally { await service.close(); }
});

it('preserves usage, Claude settings, hook permissions and host injection for persisted background sources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dutydeck-background-'));
  temporaryDirectories.push(root);
  const service = await startLocalServer({ webRoot: root, env: {
    NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
    DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: join(root, 'dutydeck.db'),
    DUTYDECK_DISABLE_LARK_LISTENER: 'true', DUTYDECK_AGENTS_JSON: '[]'
  } });
  const options = runtimeInputs(service.runtime).options;
  const hooks = new PluginRuntimeHooks(new PluginHookBus([{
    kind: 'handler', plugin: 'fixture', scope: 'global', event: 'task.beforeRun', timeout: 1_000,
    handler: () => ({ updatedPrompt: 'rewritten' })
  }]));
  try {
    for (const row of backgroundKindCases) {
      const session: Session = { id: row.source, source: row.source, sourceId: 'app:group', agentId: 'fixture',
        cwd: root, state: 'idle', runId: 'fixture', createdAt: '', updatedAt: '', permissionMode: 'deny-all' };
      const args = createCliAdapter('claude-code').buildArgs({ sessionId: session.id, env: { dutydeck_session_source: row.source } });
      const result = await hooks.beforeRun(session, { agentPrompt: 'original', skillDeliveries: [] });
      expect(classifyUsage(session, undefined, false), row.source).toEqual({ category: 'background', origin: row.usageOrigin });
      expect(args.includes('--setting-sources'), row.source).toBe(row.userSettingsOnly);
      if (row.userSettingsOnly) expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
      expect(result.agentPrompt, row.source).toBe(row.hookMode === 'deny-only' ? 'original' : 'rewritten');
      expect(Boolean(options.launchContext!.environment!(session).dutydeck_relay_token), row.source).toBe(row.injectHost);
      expect(botAppIdOfSession(session), row.source).toBe(row.botScoped ? 'app' : undefined);
    }
  } finally { await service.close(); }
});

it('marks only group Claude sessions of a memory-enabled bot that turned claudeAutoMemory off', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dutydeck-claude-auto-memory-'));
  temporaryDirectories.push(root);
  const database = join(root, 'dutydeck.db');
  const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
  await seed.config.set('lark.bots', JSON.stringify([
    { appId: 'cli_off', appSecret: 'synthetic', memoryEnabled: true, claudeAutoMemory: 'off' },
    { appId: 'cli_inherit', appSecret: 'synthetic', memoryEnabled: true },
    { appId: 'cli_memory_off', appSecret: 'synthetic', memoryEnabled: false, claudeAutoMemory: 'off' }
  ]));
  seed.close();
  const service = await startLocalServer({ webRoot: root, env: {
    ...process.env, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
    DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: database, DUTYDECK_AUTH: 'false',
    DUTYDECK_DISABLE_LARK_LISTENER: 'true', DUTYDECK_AGENTS_JSON: '[]'
  } });
  const options = runtimeInputs(service.runtime).options;
  const terminal = { id: 'claude-code', name: 'Claude Code', command: 'claude', args: [], protocol: 'pty-cli' as const, adapterId: 'claude-code', cwd: root, env: { USER_KEY: 'kept' },
    permissionMode: 'ask' as const, timeout: 60, capabilities: { pause: false, resume: true }, builtin: true };
  const builtinAcp = { ...terminal, id: 'claude', protocol: 'acp' as const, adapterId: undefined, command: process.execPath, args: [join(root, 'agents', 'claude-acp.mjs')] };
  const customAcp = { ...builtinAcp, id: 'custom-claude', command: 'claude-code-acp', args: [] };
  const session = (patch: Partial<Session>): Session => ({ id: 'auto-memory', agentId: 'claude-code', cwd: root, state: 'idle', runId: 'run', createdAt: '', updatedAt: '',
    source: 'lark', sourceId: 'cli_off:oc_group:group', protocol: 'pty-cli', ...patch });
  const marker = async (agent: typeof terminal | typeof builtinAcp, patch: Partial<Session> = {}) => (await options.launchContext!.configureAgent!(agent, session(patch))).env.dutydeck_claude_auto_memory;
  try {
    expect(await marker(terminal)).toBe('off');
    expect(await marker(terminal, { sourceId: 'cli_off:oc_group:group:thread:om_root' })).toBe('off');
    expect(await marker(builtinAcp, { protocol: 'acp' })).toBe('off');
    expect((await options.launchContext!.configureAgent!(terminal, session({}))).env.USER_KEY).toBe('kept');
    for (const [agent, patch] of [
      [customAcp, { protocol: 'acp' }],
      [terminal, { sourceId: 'cli_inherit:oc_group:group' }],
      [terminal, { sourceId: 'cli_memory_off:oc_group:group' }],
      [terminal, { sourceId: 'cli_off:oc_p2p:p2p' }],
      [terminal, { source: 'web', sourceId: undefined }],
      [terminal, { source: 'schedule', sourceId: 'schedule_1' }],
      [terminal, { source: 'work_item', sourceId: 'cli_off:oc_group:group' }],
      [terminal, { sourceId: 'cli_missing:oc_group:group' }]
    ] as const) expect(await marker(agent, patch as Partial<Session>), JSON.stringify(patch)).toBeUndefined();
    // 开关只有机器人设置：Agent env 里手写的小写键不会把范围外的会话切成 off。
    expect(await marker({ ...terminal, env: { dutydeck_claude_auto_memory: 'off' } }, { sourceId: 'cli_off:oc_p2p:p2p' })).toBeUndefined();
  } finally { await service.close(); }
});

it('starts normally when prompt version backfill encounters a damaged history record', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dutydeck-prompt-backfill-warning-'));
  temporaryDirectories.push(root);
  const database = join(root, 'dutydeck.db');
  const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
  await seed.config.set('lark.bots', JSON.stringify([{ appId: 'cli_backfill', appSecret: 'synthetic', preInjectPrompt: '当前提示词' }]));
  await seed.config.set('bot_prompt_version/cli_backfill/1', 'damaged history');
  seed.close();
  const stderr = vi.spyOn(process.stderr, 'write');
  const service = await startLocalServer({ webRoot: root, env: {
    ...process.env, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
    DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: database, DUTYDECK_AUTH: 'false',
    DUTYDECK_DISABLE_LARK_LISTENER: 'true', DUTYDECK_AGENTS_JSON: '[]'
  } });
  try {
    const response = await fetch('http://127.0.0.1:' + service.config.port + '/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(stderr.mock.calls.some(call => String(call[0]).includes('提示词版本回填失败，继续启动'))).toBe(true);
    const check = createRepositories(database);
    try { expect(await check.config.get('bot_prompt_version/cli_backfill/1')).toBe('damaged history'); }
    finally { check.close(); }
  } finally { await service.close(); }
});

describe('server listen options', () => {
  it('turns the default IPv4 wildcard into a dual-stack socket', () => {
    expect(listenOptions({ host: '0.0.0.0', port: 4310 })).toEqual({
      host: '::',
      port: 4310,
      ipv6Only: false
    });
  });

  it('keeps an explicitly selected host unchanged', () => {
    expect(listenOptions({ host: '127.0.0.1', port: 4310 })).toEqual({
      host: '127.0.0.1',
      port: 4310
    });
  });
});

describe('server access mode', () => {
  it('keeps local access frictionless and remote access authenticated by default', () => {
    expect(accessMode({ host: '127.0.0.1', authEnabled: true })).toBe('local');
    expect(accessMode({ host: '0.0.0.0', authEnabled: true })).toBe('token');
  });

  it('opens a remote listener only after authentication is explicitly disabled', () => {
    expect(accessMode({ host: '0.0.0.0', authEnabled: false })).toBe('open');
    expect(accessMode({ host: '127.0.0.1', authEnabled: false })).toBe('local');
  });

  it('refuses an unauthenticated non-loopback listener unless the operator explicitly accepts it', () => {
    const refusal = unauthenticatedListenRefusal({ host: '10.0.0.8', authEnabled: false }, {});
    expect(refusal?.split('\n')[0]).toContain('Dutydeck refused to start');
    expect(refusal?.split('\n')[0]).not.toMatch(/token|password/i);
    expect(refusal).toContain('dutydeck auth password set');
    expect(refusal).toContain('--unsafe-no-auth');
    expect(refusal).toContain('DUTYDECK_UNSAFE_NO_AUTH=true');
    expect(unauthenticatedListenRefusal({ host: '10.0.0.8', authEnabled: false }, { DUTYDECK_UNSAFE_NO_AUTH: 'true' })).toBeUndefined();
    expect(unauthenticatedListenRefusal({ host: '10.0.0.8', authEnabled: false }, { DUTYDECK_UNSAFE_NO_AUTH: '1' })).toBeDefined();
    expect(unauthenticatedListenRefusal({ host: '10.0.0.8', authEnabled: true }, {})).toBeUndefined();
    expect(unauthenticatedListenRefusal({ host: '127.0.0.1', authEnabled: false }, {})).toBeUndefined();
  });

  it('fails startup before opening the database or port for an unauthenticated remote listener', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-refuse-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const port = await freePort();
    await expect(startLocalServer({
      webRoot: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DUTYDECK_HOST: '0.0.0.0',
        DUTYDECK_PORT: String(port),
        DUTYDECK_DEFAULT_CWD: root,
        DUTYDECK_DATABASE_URL: database,
        DUTYDECK_AUTH: 'false',
        DUTYDECK_UNSAFE_NO_AUTH: undefined,
        DUTYDECK_DISABLE_LARK_LISTENER: 'true',
        DUTYDECK_AGENTS_JSON: '[]'
      }
    })).rejects.toThrow('Dutydeck refused to start');
    expect(existsSync(database)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
  });

  it('does not create or refresh an access token when auth is explicitly disabled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-open-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    seed.close();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const service = await startLocalServer({
      webRoot: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DUTYDECK_HOST: '127.0.0.1',
        DUTYDECK_PORT: String(await freePort()),
        DUTYDECK_DEFAULT_CWD: root,
        DUTYDECK_DATABASE_URL: database,
        DUTYDECK_AUTH: 'false',
        DUTYDECK_AGENTS_JSON: '[]'
      }
    });
    await service.close();

    const repos = createRepositories(database);
    expect(await getAuthToken(repos.config)).toBeNull();
    repos.close();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('authentication is disabled'));
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('view tasks, control Agents, and access terminals'));
  });

  it('wires no-auth trusted-devhost management while all foundation execution stays staged and blocked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-foundation-service-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    seed.close();
    const port = await freePort();
    const service = await startLocalServer({
      webRoot: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DUTYDECK_HOST: '0.0.0.0',
        DUTYDECK_PORT: String(port),
        DUTYDECK_DEFAULT_CWD: root,
        DUTYDECK_DATABASE_URL: database,
        DUTYDECK_AUTH: 'false',
        DUTYDECK_UNSAFE_NO_AUTH: 'true',
        DUTYDECK_DISABLE_LARK_LISTENER: 'true',
        DUTYDECK_AGENTS_JSON: '[]'
      }
    });
    const base = `http://127.0.0.1:${port}`;
    const json = async (path: string, init?: RequestInit) => {
      const response = await fetch(`${base}${path}`, {
        ...init,
        headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) }
      });
      return { response, body: await response.json() as any };
    };
    try {
      const capabilities = await json('/api/foundation/capabilities');
      expect(capabilities.response.status).toBe(200);
      expect(capabilities.body).toMatchObject({
        repositoriesWired: true,
        permissionEvaluatorWired: true,
        runtimeWired: false,
        writesEnabled: true,
        readiness: 'offline_management_ready'
      });

      const bot = await json('/api/foundation/channel-bots', {
        method: 'POST',
        body: JSON.stringify({ id: 'bot-service', externalAppId: 'cli_service', displayName: 'Service Bot', brand: 'feishu' })
      });
      expect(bot.response.status).toBe(201);
      expect(bot.body).toMatchObject({
        id: 'bot-service', state: 'staged', desiredListenerState: 'disabled', fullTrustConfirmed: false,
        credentialStatus: 'missing', blockerCodes: expect.arrayContaining(['channel_bot_credential_required', 'channel_bot_activation_unavailable'])
      });

      expect((await json('/api/foundation/channel-bot-policies', {
        method: 'POST',
        body: JSON.stringify({
          id: 'policy-service', channelBotId: 'bot-service', defaults: { agentDefinitionId: 'codex' },
          routingDefaults: { groupReplyMode: 'chat-topic', mentionPolicy: 'topic' },
          accessPolicy: { mode: 'owner_only', principalIds: [] },
          groupToolsPolicy: { readCeiling: true, discoverCeiling: true, sendCeiling: false, readDefault: true, discoverDefault: true, sendDefault: false }
        })
      })).response.status).toBe(201);
      expect((await json('/api/foundation/group-bindings', {
        method: 'POST',
        body: JSON.stringify({
          id: 'binding-service', channelBotId: 'bot-service', externalChatId: 'oc_service', oncall: true,
          routingOverride: { groupReplyMode: { mode: 'set', value: 'chat-topic' }, mentionPolicy: { mode: 'set', value: 'topic' } }
        })
      })).response.status).toBe(201);

      const matrix = await json('/api/foundation/group-matrix');
      expect(matrix.body).toMatchObject({
        capabilities: { readiness: 'offline_management_ready', runtimeWired: false },
        bots: [{
          bot: { id: 'bot-service', state: 'staged' },
          cells: [{
            externalChatId: 'oc_service', desiredPolicy: { id: 'binding-service', revision: 1, oncall: true },
            effectiveSummary: { routing: { groupReplyMode: { value: 'chat-topic' }, mentionPolicy: { value: 'topic' } }, talkGrant: 'oncall_chat_members' }
          }]
        }]
      });

      const updated = await json('/api/foundation/group-bindings/binding-service', {
        method: 'PATCH', body: JSON.stringify({ expectedRevision: 1, state: 'disabled' })
      });
      expect(updated.body).toMatchObject({ revision: 2, state: 'disabled' });
      const stale = await json('/api/foundation/group-bindings/binding-service', {
        method: 'PATCH', body: JSON.stringify({ expectedRevision: 1, oncall: false })
      });
      expect(stale.response.status).toBe(409);
      expect(stale.body).toMatchObject({ error: { code: 'FOUNDATION_REVISION_CONFLICT' }, current: { revision: 2, oncall: true, state: 'disabled' } });

      const larkStatus = await json('/api/lark/status');
      expect(larkStatus.body).toMatchObject({
        listening: false, activeAppIds: [], listeningDisabled: true, policyIntegration: 'legacy_unmanaged'
      });
    } finally {
      await service.close();
    }
  });

  it('requires the verified installation token for remote foundation writes with no anonymous principal fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-foundation-token-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    seed.close();
    const port = await freePort();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const service = await startLocalServer({
      webRoot: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DUTYDECK_HOST: '0.0.0.0',
        DUTYDECK_PORT: String(port),
        DUTYDECK_DEFAULT_CWD: root,
        DUTYDECK_DATABASE_URL: database,
        DUTYDECK_AUTH: 'true',
        DUTYDECK_DISABLE_LARK_LISTENER: 'true',
        DUTYDECK_AGENTS_JSON: '[]'
      }
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      expect((await fetch(`${base}/api/foundation/capabilities`)).status).toBe(401);
      const tokenRepository = createRepositories(database);
      const token = await getAuthToken(tokenRepository.config);
      tokenRepository.close();
      expect(token).toBeTruthy();
      // 首次生成 token 只提示查看命令，token 本身不进日志。
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Run 'dutydeck auth token' to view it"));
      expect(stderr.mock.calls.some(([chunk]) => String(chunk).includes(token!))).toBe(false);
      const created = await fetch(`${base}/api/foundation/channel-bots`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'bot-token', externalAppId: 'cli_token', displayName: 'Token Bot', brand: 'lark' })
      });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ id: 'bot-token', state: 'staged', desiredListenerState: 'disabled' });
    } finally {
      await service.close();
    }
  });
});

describe('production PTY backend injection', () => {
  it('always selects a namespaced, owned tmux backend for Dutydeck sessions', () => {
    const backend = createDutydeckPersistentBackend('ses/test:one');

    expect(backend.kind).toBe('tmux');
    expect(backend.sessionName).toMatch(/^dutydeck-ses-test-one-[a-f0-9]{16}$/);
    expect(backend.ownerId).toBe('dutydeck:ses/test:one');
    expect(createDutydeckPersistentBackend('ses/test:one').sessionName).toBe(backend.sessionName);
  });

  it('fails loudly instead of downgrading production sessions to PtyBackend', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-no-tmux-'));
    temporaryDirectories.push(root);
    const { PtyBackend } = await import('@dutydeck/session-backends');
    const fallback = vi.spyOn(PtyBackend.prototype, 'spawn');
    const savedPath = process.env.PATH;
    process.env.PATH = root; // An empty real PATH, rather than a mocked availability result.
    try {
      const backend = createDutydeckPersistentBackend('ses-no-tmux');
      expect(backend.kind).toBe('tmux');
      await expect(backend.spawn('/bin/sh', [], { cwd: root, cols: 80, rows: 24, env: {} }))
        .rejects.toThrow(/spawn tmux ENOENT/);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    }
  });

  const tmuxAvailable = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;
  const tmuxIt = tmuxAvailable ? it : it.skip;

  tmuxIt('runs a custom command with the Claude adapter alongside the original agent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-custom-claude-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    seed.close();
    const runner = join(root, 'runner.mjs');
    writeFileSync(runner, [
      `#!${process.execPath}`,
      "import { writeFileSync } from 'node:fs';",
      "if (process.argv.includes('--version')) { console.log('fixture 1.0'); process.exit(0); }",
      "writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));",
      "process.stdout.write('Claude Code v2.1.267 (mock)\\n❯ \\n');",
      'setInterval(() => {}, 1000);', '',
    ].join('\n'));
    chmodSync(runner, 0o700);
    const service = await startLocalServer({
      webRoot: root,
      env: {
        ...process.env, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
        DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: database,
        DUTYDECK_AUTH: 'false', DUTYDECK_DISABLE_LARK_LISTENER: 'true',
        DUTYDECK_AGENTS_JSON: JSON.stringify(['claude-code', 'ccflash'].map(id => ({
          id, name: id, command: runner, args: [join(root, `${id}.json`), '--wrapper-profile', id],
          ...(id === 'ccflash' ? { adapterId: 'claude-code' } : {}), protocol: 'pty-cli',
          permissionMode: 'ask',
          env: {
            CLAUDE_CONFIG_DIR: root,
            dutydeck_relay_url: 'http://127.0.0.1:9/fixture-relay',
            dutydeck_relay_token: 'fixture-relay-token',
            dutydeck_relay_command: 'dutydeck-fixture',
          },
        }))),
      },
    });
    const sessions: string[] = [];
    try {
      for (const agentId of ['claude-code', 'ccflash']) {
        const session = await service.runtime.start({ agentId, model: 'gateway/custom[1m]' });
        sessions.push(session.id);
        tmuxSessions.push(createDutydeckPersistentBackend(session.id).sessionName);
        expect(session.agentId).toBe(agentId);
        const dump = join(root, `${agentId}.json`);
        // 高负载共享机器上 tmux 建 pane + runner 冷启动可能超过 vi.waitFor 默认 1s。
        await vi.waitFor(() => expect(existsSync(dump)).toBe(true), { timeout: 15_000, interval: 25 });
        const rawArgv: string[] = JSON.parse(readFileSync(dump, 'utf8'));
        const settingsCount = rawArgv.filter(arg => arg === '--settings').length;
        expect(settingsCount).toBe(1);
        const settingsIndex = rawArgv.indexOf('--settings');
        const settingsPath = rawArgv[settingsIndex + 1]!;
        expect(existsSync(settingsPath)).toBe(true);
        expect(statSync(dirname(settingsPath)).mode & 0o777).toBe(0o700);
        expect(statSync(settingsPath).mode & 0o777).toBe(0o600);

        const argvWithoutSettings = [...rawArgv.slice(0, settingsIndex), ...rawArgv.slice(settingsIndex + 2)];
        expect(argvWithoutSettings).toEqual([
          '--wrapper-profile', agentId, '--session-id', session.id.replace(/^ses_/, ''),
          '--model', 'gateway/custom[1m]', '--disallowed-tools', 'EnterPlanMode,ExitPlanMode',
        ]);
        expect(rawArgv.join(' ')).not.toContain('fixture-relay-token');

        const settingsJson = JSON.parse(readFileSync(settingsPath, 'utf8'));
        expect(settingsJson.env?.CLAUDE_CONFIG_DIR).toBe(root);
        expect(settingsJson.env?.dutydeck_relay_token).toMatch(/^(?:fixture-relay-token|v1\.)/);
        expect(rawArgv.join(' ')).not.toContain(settingsJson.env?.dutydeck_relay_token);
        expect(settingsJson.hooks.PreToolUse).toEqual([
          // 凭据保护 hook 按会话目录找本轮策略文件。
          { matcher: secretGuardToolMatcher, hooks: [{ type: 'command', command: secretGuardHookCommand({ policyRoot: root }), timeout: 10 }] },
          {
            matcher: '^AskUserQuestion$',
            hooks: [{ type: 'command', command: 'dutydeck-fixture session native-ask', timeout: 1230 }],
          },
          // 先出计划的守卫 hook：active 元数据不在时直接放行。
          {
            matcher: claudePlanGuardMatcher,
            hooks: [{ type: 'command', command: `test ! -e '${dirname(settingsPath)}/plan-guard-active' && exit 0; test -f '${dirname(settingsPath)}/plan-guard.mjs' || exit 2; '${process.execPath}' '${dirname(settingsPath)}/plan-guard.mjs' || exit 2`, timeout: 30 }],
          },
        ]);
      }
    } finally {
      for (const id of sessions) await service.runtime.stop(id);
      await service.close();
    }
  }, 30_000);

  tmuxIt.each([false, true])('recovers the original task and drains its queue across service restarts without duplicate submission (completed offline: %s)', async offline => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-service-turn-recovery-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    seed.close();
    const runner = join(root, 'runner.mjs');
    writeFileSync(runner, [
      `#!${process.execPath}`,
      "import { appendFileSync, existsSync, realpathSync } from 'node:fs';",
      "if (process.argv.includes('--version')) { console.log('fixture 1.0'); process.exit(0); }",
      "import { join } from 'node:path';",
      "const sessionId = process.argv[process.argv.indexOf('--session-id') + 1];",
      "const transcript = join(process.env.CLAUDE_CONFIG_DIR, 'projects', realpathSync(process.cwd()).replace(/[^A-Za-z0-9-]/g, '-'), sessionId + '.jsonl');",
      "process.stdin.setRawMode(true); process.stdin.setEncoding('utf8');",
      "const border = '────────────────────────'; const footer = '⏵⏵ bypass permissions on (shift+tab to cycle)';",
      "const render = text => process.stdout.write('\\x1b[2J\\x1b[HClaude Code v2.1.267 (mock)\\r\\n✳ Worked for 1s\\r\\n' + border + '\\r\\n❯' + (text ? ' ' + text.split('\\n').join('\\r\\n') : '') + '\\r\\n' + border + '\\r\\n' + footer + '\\x1b[7m \\x1b[0m');",
      "render(''); let buffer = ''; let draft = ''; let count = 0;",
      // Match the real keyed writer: chunks build the draft, backslash + Enter
      // adds a soft newline, and only an unescaped Enter submits the turn.
      "process.stdin.on('data', data => {",
      "  buffer += data;",
      '  for (;;) {',
      "    const match = /[\\r\\n]/.exec(buffer);",
      "    if (!match) { render(draft + buffer); return; }",
      "    draft += buffer.slice(0, match.index); buffer = buffer.slice(match.index + 1);",
      "    if (draft.endsWith('\\\\')) { draft = draft.slice(0, -1) + '\\n'; render(draft); continue; }",
      "    const prompt = draft; draft = '';",
      "    appendFileSync(transcript, JSON.stringify({ type: 'user', sessionId, timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } }) + '\\n');",
      "    count++; const turn = count; appendFileSync('submissions', 'submitted\\n');",
      "    process.stdout.write('\\x1b[2J\\x1b[HWorking (esc to interrupt)\\r\\n');",
      "    const timer = setInterval(() => {",
      "      if (!existsSync('finish-' + turn)) return; clearInterval(timer); render('');",
      '    }, 50);',
      "    if (!buffer) return;",
      '  }',
      '});', ''
    ].join('\n'));
    chmodSync(runner, 0o700);
    const serverEnv = async (): Promise<NodeJS.ProcessEnv> => ({
      ...process.env, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
      DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: database, DUTYDECK_AUTH: 'false', DUTYDECK_DISABLE_LARK_LISTENER: 'true',
      DUTYDECK_AGENTS_JSON: JSON.stringify([{
        id: 'claude-code', name: 'Recovery test runner', command: runner, protocol: 'pty-cli',
        permissionMode: 'ask', env: { CLAUDE_CONFIG_DIR: root }, capabilities: { pause: false, resume: true }
      }])
    });
    const first = await startLocalServer({ webRoot: root, env: await serverEnv() });
    let restored: Awaited<ReturnType<typeof startLocalServer>> | undefined;
    try {
      const session = await first.runtime.start({ agentId: 'claude-code' });
      const backend = createDutydeckPersistentBackend(session.id);
      tmuxSessions.push(backend.sessionName);
      const originalPid = await backend.getPid();
      const project = join(root, 'projects', realpathSync(root).replace(/[^A-Za-z0-9-]/g, '-'));
      mkdirSync(project, { recursive: true });
      const transcript = join(project, session.id.replace(/^ses_/, '') + '.jsonl');
      writeFileSync(transcript, '');
      const record = (text: string) => appendFileSync(transcript, JSON.stringify({
        type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' }
      }) + '\n');
      const task = await first.runtime.dispatch(session.id, 'recover this exact task');
      await vi.waitFor(() => expect(existsSync(join(root, 'submissions'))).toBe(true), { timeout: 25_000 });
      record('before restart');
      await vi.waitFor(async () => expect((await first.runtime.getEvents(session.id)).some(event => (event.data as any)?.text === 'before restart')).toBe(true), { timeout: 15_000, interval: 25 });
      const queued = await first.runtime.dispatch(session.id, 'continue after recovery');
      const before = createRepositories(database);
      let originalAttemptId: string;
      let originalSubmissionId: string;
      let originalTurnId: string;
      try {
        const attempt = before.execution.getTaskExecution(task.id)!.currentAttempt!;
        originalAttemptId = attempt.attemptId;
        originalSubmissionId = attempt.submission!.submissionId;
        originalTurnId = attempt.submission!.recovery!.turnId;
      } finally { before.close(); }
      await vi.waitFor(async () => expect(await backend.getDutydeckMetadata('turn_id')).toBe(originalTurnId), { timeout: 15_000, interval: 25 });
      await first.close();
      const persisted = createRepositories(database);
      try {
        const persistedTasks = await persisted.tasks.listBySession(session.id);
        expect(persistedTasks[0]?.status).toBe('reconcile_required');
        const taskExec = persisted.execution.getTaskExecution(task.id)!;
        expect(taskExec.attempts).toHaveLength(1);
        expect(taskExec.attempts[0]?.state).toBe('reconcile_required');
        expect(taskExec.attempts[0]?.submission?.recovery?.turnId)
          .toBe(await backend.getDutydeckMetadata('turn_id'));
      } finally { persisted.close(); }
      const complete = () => { record('final answer'); writeFileSync(join(root, 'finish-1'), ''); };
      if (offline) {
        complete();
        await vi.waitFor(async () => expect(await backend.captureCurrentScreen()).toContain('Worked for 1s'), { timeout: 15_000, interval: 25 });
      }
      restored = await startLocalServer({ webRoot: root, env: await serverEnv() });
      expect(await backend.getPid()).toBe(originalPid);
      if (!offline) {
        await vi.waitFor(async () => expect((await restored!.runtime.getTasks(session.id))[0]?.status).toBe('running'), { timeout: 15_000, interval: 25 });
        expect((await restored.runtime.getTasks(session.id))[1]?.status).toBe('queued');
        expect(readFileSync(join(root, 'submissions'), 'utf8')).toBe('submitted\n');
        // Repeating a restart while the same turn is busy must retain its identity.
        await restored.close();
        restored = await startLocalServer({ webRoot: root, env: await serverEnv() });
        expect(await backend.getPid()).toBe(originalPid);
        complete();
      }
      await vi.waitFor(async () => expect((await restored!.runtime.getTasks(session.id))[0]?.status).toBe('completed'), { timeout: 25_000 });
      await vi.waitFor(() => expect(readFileSync(join(root, 'submissions'), 'utf8')).toBe('submitted\nsubmitted\n'), { timeout: 25_000 });
      expect((await restored.runtime.getTasks(session.id))[1]?.id).toBe(queued.id);
      record('queued answer'); writeFileSync(join(root, 'finish-2'), '');
      await vi.waitFor(async () => expect((await restored!.runtime.getTasks(session.id))[1]?.status).toBe('completed'), { timeout: 25_000 });
      const persistedAfter = createRepositories(database);
      try {
        const original = persistedAfter.execution.getTaskExecution(task.id)!;
        expect(original.attempts).toHaveLength(1);
        expect(original.currentAttempt?.attemptId).toBe(originalAttemptId!);
        expect(original.currentAttempt?.submission?.submissionId).toBe(originalSubmissionId!);
      } finally { persistedAfter.close(); }
      expect((await restored.runtime.getTasks(session.id)).map(item => ({ id: item.id, status: item.status })))
        .toEqual([{ id: task.id, status: 'completed' }, { id: queued.id, status: 'completed' }]);
      const events = await restored.runtime.getEvents(session.id);
      for (const text of ['before restart', 'final answer', 'queued answer']) {
        expect(events.filter(event => event.type === 'text' && (event.data as any).text === text)).toHaveLength(1);
      }
      expect(events.filter(event => event.type === 'completed')).toHaveLength(2);
      expect(readFileSync(join(root, 'submissions'), 'utf8')).toBe('submitted\nsubmitted\n');
      await restored.runtime.stop(session.id, { kind: 'installation_owner', id: 'installation_owner' });
      expect(spawnSync('tmux', ['has-session', '-t', backend.sessionName]).status).not.toBe(0);
    } finally {
      await first.close();
      await restored?.close();
    }
  }, 90_000);

  tmuxIt('preserves pane across service restart with durable queued task blocked from unverified execution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-persistent-pty-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    seed.close();
    const fakeRunner = join(root, 'fake-claude-runner.mjs');
    writeFileSync(fakeRunner, [
      `#!${process.execPath}`,
      "import { appendFileSync, realpathSync } from 'node:fs';",
      "if (process.argv.includes('--version')) { console.log('fixture 1.0'); process.exit(0); }",
      "import { join } from 'node:path';",
      "const sessionId = process.argv[process.argv.indexOf('--session-id') + 1];",
      "const transcript = join(process.env.CLAUDE_CONFIG_DIR, 'projects', realpathSync(process.cwd()).replace(/[^A-Za-z0-9-]/g, '-'), sessionId + '.jsonl');",
      "const write = record => appendFileSync(transcript, JSON.stringify(record) + '\\n');",
      "process.stdin.setRawMode(true); process.stdin.setEncoding('utf8'); let buffer = ''; let draft = '';",
      "const border = '────────────────────────'; const footer = '⏵⏵ bypass permissions on (shift+tab to cycle)';",
      "const render = text => process.stdout.write('\\x1b[2J\\x1b[HClaude Code v2.1.267 (mock)\\r\\n✳ Worked for 1s\\r\\n' + border + '\\r\\n❯' + (text ? ' ' + text.split('\\n').join('\\r\\n') : '') + '\\r\\n' + border + '\\r\\n' + footer + '\\x1b[7m \\x1b[0m');",
      "render('');",
      // Match keyed chunks and soft newlines; do not acknowledge a partial draft.
      "process.stdin.on('data', data => {",
      "  buffer += data;",
      '  for (;;) {',
      "    const match = /[\\r\\n]/.exec(buffer);",
      "    if (!match) { render(draft + buffer); return; }",
      "    draft += buffer.slice(0, match.index); buffer = buffer.slice(match.index + 1);",
      "    if (draft.endsWith('\\\\')) { draft = draft.slice(0, -1) + '\\n'; render(draft); continue; }",
      "    const prompt = draft; draft = '';",
      "    write({ type: 'user', sessionId, timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } });",
      "    write({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'handled:' + prompt }], stop_reason: 'end_turn' } });",
      "    render('');",
      "    if (!buffer) return;",
      '  }',
      '});',
      '',
    ].join('\n'));
    chmodSync(fakeRunner, 0o700);

    const serverEnv = async (): Promise<NodeJS.ProcessEnv> => ({
      ...process.env,
      NODE_ENV: 'test',
      DUTYDECK_HOST: '127.0.0.1',
      DUTYDECK_PORT: String(await freePort()),
      DUTYDECK_DEFAULT_CWD: root,
      DUTYDECK_DATABASE_URL: database,
      DUTYDECK_AUTH: 'false',
      DUTYDECK_DISABLE_LARK_LISTENER: 'true',
      DUTYDECK_AGENTS_JSON: JSON.stringify([{
        id: 'claude-code',
        name: 'Persistent test runner',
        command: fakeRunner,
        protocol: 'pty-cli',
        permissionMode: 'ask',
        env: { CLAUDE_CONFIG_DIR: root },
        capabilities: { pause: false, resume: false },
      }]),
    });

    const first = await startLocalServer({ webRoot: root, env: await serverEnv() });
    let restored: Awaited<ReturnType<typeof startLocalServer>> | undefined;
    let sessionName: string | undefined;
    try {
      const session = await first.runtime.start({ agentId: 'claude-code' });
      const backend = createDutydeckPersistentBackend(session.id);
      sessionName = backend.sessionName;
      tmuxSessions.push(backend.sessionName);

      // 先构造真实 assistant transcript 并断言首轮 completed
      const project = join(root, 'projects', realpathSync(root).replace(/[^A-Za-z0-9-]/g, '-'));
      mkdirSync(project, { recursive: true });
      const transcript = join(project, session.id.replace(/^ses_/, '') + '.jsonl');
      writeFileSync(transcript, '');

      const firstTask = await first.runtime.send(session.id, 'before daemon restart');
      expect(firstTask.status).toBe('completed');
      expect((await first.runtime.getTasks(session.id))[0]?.status).toBe('completed');

      const originalPid = Number(spawnSync(
        'tmux',
        ['display-message', '-p', '-t', backend.sessionName, '#{pane_pid}'],
        { encoding: 'utf8' },
      ).stdout.trim());
      expect(originalPid).toBeGreaterThan(0);

      // The CLI accepted the turn, but its history is no longer available for
      // native resume. Shutdown must preserve that unverified original pane.
      rmSync(transcript);
      // A draft somebody left in the composer keeps the restarted service from taking the terminal back.
      spawnSync('tmux', ['send-keys', '-t', backend.sessionName, '-l', 'half-typed']);
      await vi.waitFor(() => expect(spawnSync('tmux', ['capture-pane', '-p', '-t', backend.sessionName], { encoding: 'utf8' }).stdout).toContain('half-typed'));
      await first.close();
      expect(spawnSync('tmux', ['has-session', '-t', backend.sessionName]).status).toBe(0);

      // 重开后同原 pane 仍在，新任务可 durable queued 但资源未证不继续发送
      restored = await startLocalServer({ webRoot: root, env: await serverEnv() });
      expect(restored.runtime.getDriver(session.id)).toBeUndefined();

      const restoredPid = Number(spawnSync(
        'tmux',
        ['display-message', '-p', '-t', backend.sessionName, '#{pane_pid}'],
        { encoding: 'utf8' },
      ).stdout.trim());
      expect(restoredPid).toBe(originalPid);

      const nextTask = await restored.runtime.dispatch(session.id, 'after daemon restart');
      expect(nextTask.status).toBe('queued');
      expect((await restored.runtime.getTasks(session.id)).map(task => task.prompt)).toEqual([
        'before daemon restart',
        'after daemon restart',
      ]);
      expect((await restored.runtime.getTasks(session.id))[1]?.status).toBe('queued');

      // 资源未被安全认领时，stop 不得静默回收该 pane：必须保留 stop blocker 并拒绝，
      // 而不是假装已干净停止。service 关闭时 pane 保持存活，由本测试的 afterEach 清理。
      await expect(restored.runtime.stop(session.id)).rejects.toMatchObject({ code: 'ACTOR_REQUIRED' });
      expect((await restored.runtime.getTasks(session.id))[1]?.status).toBe('queued');
      expect(await backend.getPid()).toBe(originalPid);
      await expect(restored.runtime.stop(session.id, { kind: 'installation_owner', id: 'installation_owner' }))
        .rejects.toMatchObject({ code: 'SESSION_RESOURCE_BLOCKED' });
      expect((await restored.runtime.getTasks(session.id))[1]?.status).toBe('cancelled');
      expect(await backend.getPid()).toBe(originalPid);
    } finally {
      await first.close();
      await restored?.close();
    }
    // 资源未经安全认领时，service 关闭不得自动 kill 这个原 pane（保守保留待人工核对）；
    // tmux 会话由 afterEach 的 kill-session 兜底清理。
    expect(spawnSync('tmux', ['has-session', '-t', sessionName]).status).toBe(0);
  }, 60_000);

  tmuxIt('logs the startup recovery skip of a session whose workspace disappeared while the service was down', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-startup-log-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const seed = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    seed.close();
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    const runner = join(root, 'runner.mjs');
    writeFileSync(runner, [
      `#!${process.execPath}`,
      "if (process.argv.includes('--version')) { console.log('fixture 1.0'); process.exit(0); }",
      "process.stdout.write('Claude Code v2.1.267 (mock)\\r\\n❯ \\r\\n');",
      'setInterval(() => {}, 1000);', '',
    ].join('\n'));
    chmodSync(runner, 0o700);
    const serverEnv = async (): Promise<NodeJS.ProcessEnv> => ({
      ...process.env, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
      DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: database, DUTYDECK_AUTH: 'false', DUTYDECK_DISABLE_LARK_LISTENER: 'true',
      DUTYDECK_AGENTS_JSON: JSON.stringify([{
        id: 'claude-code', name: 'Startup log runner', command: runner, protocol: 'pty-cli',
        permissionMode: 'ask', env: { CLAUDE_CONFIG_DIR: root }
      }])
    });
    const first = await startLocalServer({ webRoot: root, env: await serverEnv() });
    let sessionId = '';
    try {
      const session = await first.runtime.start({ agentId: 'claude-code', cwd: workspace });
      sessionId = session.id;
      tmuxSessions.push(createDutydeckPersistentBackend(session.id).sessionName);
      await first.runtime.stop(session.id, { kind: 'installation_owner', id: 'installation_owner' });
    } finally { await first.close(); }
    const persistedWorkspace = realpathSync(workspace);
    rmSync(workspace, { recursive: true, force: true });

    const lines: string[] = [];
    const sink = new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } });
    // createAppLogger 在 NODE_ENV=test 时不输出。
    vi.stubEnv('NODE_ENV', 'production');
    let logger: ReturnType<typeof createAppLogger>;
    try { logger = createAppLogger(sink); } finally { vi.unstubAllEnvs(); }
    const restarted = await startLocalServer({ webRoot: root, env: await serverEnv(), logger });
    try {
      const skipped = lines.map(line => JSON.parse(line)).filter(entry => entry.msg === 'Session startup recovery skipped');
      expect(skipped).toEqual([expect.objectContaining({ sessionId, code: 'WORKSPACE_UNAVAILABLE' })]);
      expect(skipped[0].error).toContain(persistedWorkspace);
    } finally { await restarted.close(); }
  }, 60_000);
});

describe('production schedule foundation wiring', () => {
  it('keeps legacy schedules blocked across restarts while wiring only the collaboration executor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-schedule-service-'));
    temporaryDirectories.push(root);
    const database = join(root, 'dutydeck.db');
    const bootstrap = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    await bootstrap.secretRefs.create({
      id: 'secret-schedule-service', kind: 'generic', provider: 'local-file-v1', referenceKey: 'schedule.service.ref', status: 'configured'
    });
    await bootstrap.channelBots.create({
      id: 'bot-schedule-service', channel: 'lark', externalAppId: 'cli_schedule_service', displayName: 'Schedule Service Bot', brand: 'feishu',
      credentialRef: 'secret-schedule-service', state: 'staged'
    });
    bootstrap.close();

    const envFor = async (): Promise<NodeJS.ProcessEnv> => ({
      ...process.env,
      NODE_ENV: 'test',
      DUTYDECK_HOST: '127.0.0.1',
      DUTYDECK_PORT: String(await freePort()),
      DUTYDECK_DEFAULT_CWD: root,
      DUTYDECK_DATABASE_URL: database,
      DUTYDECK_AUTH: 'false',
      DUTYDECK_DISABLE_LARK_LISTENER: 'true',
      DUTYDECK_AGENTS_JSON: '[]'
    });
    const scheduleBody = {
      id: 'schedule-service', channelBotId: 'bot-schedule-service', name: 'Service restart review',
      trigger: { kind: 'cron', expression: '0 9 * * 1-5' }, timezone: 'Asia/Shanghai', dstPolicy: { gap: 'skip', overlap: 'first' },
      delivery: { mode: 'chat', chatRef: 'private_schedule_chat_ref', continuation: 'chat_root' },
      cwdRef: 'private_schedule_cwd_ref', payloadRef: 'private_schedule_payload_ref', identityRef: 'identity_schedule_service', secretRef: 'secret-schedule-service'
    };

    const first = await startLocalServer({ webRoot: root, env: await envFor() });
    const firstBase = `http://127.0.0.1:${first.config.port}`;
    const call = async (base: string, path: string, init?: RequestInit) => {
      const response = await fetch(`${base}${path}`, {
        ...init,
        headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) }
      });
      return { response, body: await response.json() as any };
    };
    try {
      const capabilities = await call(firstBase, '/api/foundation/schedules/capabilities');
      expect(capabilities.body).toMatchObject({
        repositoriesWired: true, permissionEvaluatorWired: true, writesEnabled: true,
        executorWired: true, executableNamespace: 'collaboration', uiEntryReady: true, readiness: 'offline_management_ready'
      });
      expect(capabilities.body.blockers).toEqual([]);

      const created = await call(firstBase, '/api/foundation/schedules', { method: 'POST', body: JSON.stringify(scheduleBody) });
      expect(created.response.status).toBe(201);
      expect(created.body).toMatchObject({
        definition: {
          id: 'schedule-service', revision: 1, state: 'staged', desiredExecutorState: 'disabled',
          sourceOwnership: 'dutydeck', sourceEnabled: false, currentGeneration: 1
        },
        readiness: { executionEligible: false }
      });
      expect(created.body.readiness.blockers.map((item: { code: string }) => item.code)).toEqual(expect.arrayContaining([
        'schedule_staged_disabled', 'schedule_lease_required', 'schedule_executor_unavailable'
      ]));
      const enableLegacy = await call(firstBase, '/api/foundation/schedules/schedule-service', {
        method: 'PATCH', body: JSON.stringify({ expectedRevision: 1, state: 'enabled' })
      });
      expect(enableLegacy.response.status).toBe(409);
      expect(enableLegacy.body.error.code).toBe('SCHEDULE_ENABLE_FORBIDDEN');
      for (const privateValue of ['private_schedule_chat_ref', 'private_schedule_cwd_ref', 'private_schedule_payload_ref']) {
        expect(JSON.stringify(created.body)).not.toContain(privateValue);
      }

      const preview = await call(firstBase, '/api/foundation/schedules/schedule-service/preview?after=2026-08-28T02%3A00%3A00.000Z');
      expect(preview.body).toMatchObject({
        scheduleId: 'schedule-service', executionEligible: false,
        preview: { scheduledForUtc: '2026-08-31T01:00:00.000Z' }
      });

      const edited = await call(firstBase, '/api/foundation/schedules/schedule-service', {
        method: 'PATCH', body: JSON.stringify({ expectedRevision: 1, name: 'Edited after preview', state: 'disabled' })
      });
      expect(edited.body).toMatchObject({
        definition: { id: 'schedule-service', revision: 2, name: 'Edited after preview', state: 'disabled', desiredExecutorState: 'disabled', currentGeneration: 2 },
        readiness: { executionEligible: false }
      });
      expect((await call(firstBase, '/api/foundation/schedules/schedule-service/enable', { method: 'POST' })).response.status).toBe(404);
      expect((await call(firstBase, '/api/foundation/schedules/schedule-service/run-now', { method: 'POST' })).response.status).toBe(404);
      expect(await first.runtime.listSessions()).toEqual([]);
    } finally {
      await first.close();
    }

    const second = await startLocalServer({ webRoot: root, env: await envFor() });
    const secondBase = `http://127.0.0.1:${second.config.port}`;
    try {
      const persisted = await call(secondBase, '/api/foundation/schedules/schedule-service');
      expect(persisted.response.status).toBe(200);
      expect(persisted.body).toMatchObject({
        definition: { revision: 2, name: 'Edited after preview', state: 'disabled', desiredExecutorState: 'disabled', currentGeneration: 2 },
        readiness: { executionEligible: false }, currentGeneration: { generation: 2, definitionRevision: 2, state: 'staged_disabled' }
      });
      expect((await call(secondBase, '/api/foundation/schedules/schedule-service/run-now', { method: 'POST' })).response.status).toBe(404);
      expect(await second.runtime.listSessions()).toEqual([]);
    } finally {
      await second.close();
    }

    const inspection = createRepositories(database);
    expect(await inspection.scheduleOccurrences.listByDefinition('schedule-service', 20)).toEqual([]);
    expect(await inspection.scheduleWatermarks.get('schedule-service')).toMatchObject({
      scheduleDefinitionId: 'schedule-service', lastPlannedOccurrenceKey: undefined, lastClaimedOccurrenceKey: undefined,
      lastStartedOccurrenceKey: undefined, lastSettledOccurrenceKey: undefined, nextDueAt: undefined
    });
    expect(await inspection.scheduleLeases.getByKey('schedule_writer:bot-schedule-service')).toBeUndefined();
    inspection.close();
  });
});
