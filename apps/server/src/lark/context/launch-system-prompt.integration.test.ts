// A new Lark chat launches Claude for the accepted task, with its fixed blocks
// in the system prompt and its task-specific text in the composer.
// Real service (runtime, PTY provider, Lark listener) + synthetic Lark + fake Claude CLI.
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { PtyCliDriver } from '@dutydeck/pty-driver';
import type { PluginManifest } from '@dutydeck/shared';
import { startLocalServer } from '../../service.js';
import { PluginBindings } from '../../plugins/bindings.js';
import { PluginStore } from '../../plugins/store.js';

const tmuxIt = spawnSync('tmux', ['-V']).status === 0 ? it : it.skip;
const appId = 'cli_0000000000000002';
const chatId = 'oc_sysprompt';
const requester = 'ou_requester';
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    server.close(error => error ? reject(error) : resolve(port));
  });
});

async function syntheticLark() {
  // The SDK registers the Feishu frame codec in its own protobufjs dependency.
  const require = createRequire(import.meta.url);
  const sdkRequire = createRequire(require.resolve('@larksuiteoapi/node-sdk'));
  require('@larksuiteoapi/node-sdk');
  const frame = sdkRequire('protobufjs/minimal').roots.default.pbbp2.Frame;
  const { WebSocketServer } = sdkRequire('ws');
  let base = '';
  let cards = 0;
  const http = createHttpServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: any;
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { res.destroy(); return; }
    let payload: unknown = { code: 0, data: {} };
    if (path === '/callback/ws/endpoint') {
      payload = { code: 0, data: { URL: base.replace('http:', 'ws:') + '/?device_id=1&service_id=1',
        ClientConfig: { PingInterval: 60, ReconnectCount: 0, ReconnectInterval: 1, ReconnectNonce: 0 } } };
    } else if (path === '/open-apis/auth/v3/tenant_access_token/internal/') {
      payload = { code: 0, tenant_access_token: 'synthetic', expire: 7200 };
    } else if (path === '/open-apis/bot/v3/info') {
      payload = { code: 0, bot: { open_id: 'ou_bot' } };
    } else if (path.endsWith('/members/list')) {
      payload = { code: 0, data: { items: [{ member_id: requester, member_id_type: 'open_id' }], has_more: false } };
    } else if (path.endsWith('/' + chatId)) {
      payload = { code: 0, data: { chat_mode: 'group', name: 'Test group' } };
    } else if (req.method === 'POST' && path.endsWith('/reactions')) {
      payload = { code: 0, data: { reaction_id: 'r_' + Date.now() } };
    } else if (req.method === 'POST' && body.msg_type) {
      payload = { code: 0, data: { message_id: 'om_card_' + ++cards } };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  });
  const ws = new WebSocketServer({ server: http });
  let connections = 0;
  ws.on('connection', () => { connections++; });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  base = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  let sequence = 0;
  return {
    base,
    connections: () => connections,
    mention(messageId: string, text: string) {
      const eventId = 'ev_' + messageId;
      const event = { schema: '2.0', header: { event_id: eventId, event_type: 'im.message.receive_v1', app_id: appId },
        event: { sender: { sender_id: { open_id: requester }, sender_type: 'user' },
          message: { message_id: messageId, chat_id: chatId, chat_type: 'group', message_type: 'text',
            content: JSON.stringify({ text: '@_user_1 ' + text }), mentions: [{ key: '@_user_1', name: 'Test bot', id: { open_id: 'ou_bot' } }] } } };
      const headers = Object.entries({ type: 'event', message_id: eventId, sum: '1', seq: '0' }).map(([key, value]) => ({ key, value }));
      const [client] = ws.clients;
      sequence++;
      client!.send(frame.encode({ SeqID: sequence, LogID: sequence, service: 1, method: 1, headers, payload: Buffer.from(JSON.stringify(event)) }).finish());
    },
    async close() {
      for (const client of ws.clients) client.terminate();
      ws.close();
      http.closeAllConnections();
      await new Promise<void>(done => http.close(() => done()));
    }
  };
}

/** Claude stand-in: like the real CLI it writes no transcript until the first prompt is submitted. */
function writeFakeClaude(path: string) {
  writeFileSync(path, [
    `#!${process.execPath}`,
    "import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    'const argv = process.argv.slice(2);',
    "if (argv.includes('--version')) { console.log('2.1.325 (Claude Code)'); process.exit(0); }",
    "if (argv.includes('--help')) { console.log('  --append-system-prompt-file <file>\\n  --system-prompt-snapshot <on|off>'); process.exit(0); }",
    'const record = entry => appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");',
    "const file = argv.indexOf('--append-system-prompt-file');",
    "const sessionId = argv[argv.indexOf('--session-id') + 1];",
    "record({ kind: 'launch', sessionId, systemPrompt: file >= 0 ? readFileSync(argv[file + 1], 'utf8') : '' });",
    "const transcript = join(process.env.CLAUDE_CONFIG_DIR, 'projects', realpathSync(process.cwd()).replace(/[^A-Za-z0-9-]/g, '-'), sessionId + '.jsonl');",
    "const write = entry => { mkdirSync(dirname(transcript), { recursive: true }); appendFileSync(transcript, JSON.stringify(entry) + '\\n'); };",
    "process.stdin.setRawMode(true); process.stdin.setEncoding('utf8');",
    "const border = '────────────────────────'; const footer = '⏵⏵ bypass permissions on (shift+tab to cycle)';",
    "const render = text => process.stdout.write('\\x1b[2J\\x1b[HClaude Code v2.1.325 (mock)\\r\\n✳ Worked for 1s\\r\\n' + border + '\\r\\n❯' + (text ? ' ' + text.split('\\n').join('\\r\\n') : '') + '\\r\\n' + border + '\\r\\n' + footer + '\\x1b[7m \\x1b[0m');",
    "render(''); let buffer = ''; let draft = '';",
    "process.stdin.on('data', data => {",
    '  buffer += data;',
    '  for (;;) {',
    '    const match = /[\\r\\n]/.exec(buffer);',
    '    if (!match) { render(draft + buffer); return; }',
    '    draft += buffer.slice(0, match.index); buffer = buffer.slice(match.index + 1);',
    "    if (draft.endsWith('\\\\')) { draft = draft.slice(0, -1) + '\\n'; render(draft); continue; }",
    "    const prompt = draft; draft = '';",
    "    write({ type: 'user', sessionId, timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } });",
    "    record({ kind: 'submit', sessionId, prompt });",
    "    write({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'MOCK_REPLY' }], stop_reason: 'end_turn' } });",
    "    render('');",
    '    if (!buffer) return;',
    '  }',
    '});', ''
  ].join('\n'));
  chmodSync(path, 0o700);
}

const fixedMarkers = {
  identity: '[Dutydeck 机器人身份]',
  pre_inject: 'PRE_INJECT_CANARY',
  result_guidance: '[飞书结果说明]',
  adhd_mode: '[Dutydeck 输出模式 · ADHD 友好]',
  business_tools: 'tool list --summary --turn <本轮凭证>'
};

tmuxIt('launches Claude once for each fresh chat session and still uses the configured fallback on startup failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dd-sysprompt-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  // A private tmux server: the service's terminals never touch the host default socket.
  const tmux = mkdtempSync('/tmp/dd-sp-tmux-');
  vi.stubEnv('TMUX_TMPDIR', tmux);
  cleanups.push(() => { spawnSync('tmux', ['kill-server'], { env: { ...process.env, TMUX_TMPDIR: tmux }, stdio: 'ignore' }); rmSync(tmux, { recursive: true, force: true }); });
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const runner = join(root, 'fake-claude.mjs');
  writeFakeClaude(runner);
  const log = join(root, 'fake-claude.jsonl');

  const plugin = join(root, 'plugin');
  mkdirSync(join(plugin, '.dutydeck-plugin'), { recursive: true });
  writeFileSync(join(plugin, '.dutydeck-plugin/plugin.json'), JSON.stringify({ name: 'prompt-fixture', providers: 'index.mjs' }));
  writeFileSync(join(plugin, 'index.mjs'), "export default api => api.registerQuery({name:'read',description:'Read',version:'1',inputSchema:{type:'object',properties:{},additionalProperties:false},resource:()=>'*',execute:async()=>null});");
  await new PluginStore(root).install(plugin, { yes: true });
  new PluginBindings(root, () => undefined).save({ plugin: 'prompt-fixture', botAppId: appId, enabled: true, config: {}, secrets: {}, skills: [], expectedRevision: 0 }, { name: 'prompt-fixture' } as PluginManifest);

  const database = join(root, 'dutydeck.db');
  const repos = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
  await repos.config.set('lark.bots', JSON.stringify([{
    appId, appSecret: 'synthetic', listening: true, name: 'Test bot', defaultAgentId: 'claude-code', workspace,
    fallbackAgentId: 'claude-spare',
    fullTrustConfirmed: true, riskControlMode: 'off', silentProgress: true, memoryEnabled: false, groupToolsEnabled: false,
    adhdMode: true, preInjectPrompt: 'PRE_INJECT_CANARY 回答前先核对值班表。', allowedUsers: [{ openId: requester }]
  }]));
  repos.close();

  const platform = await syntheticLark();
  cleanups.push(() => platform.close());
  vi.stubEnv('LARK_OPEN_API_BASE_URL', platform.base);
  const server = await startLocalServer({ webRoot: root, env: {
    PATH: process.env.PATH, HOME: root, TMUX_TMPDIR: tmux, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(await freePort()),
    DUTYDECK_DEFAULT_CWD: workspace, DUTYDECK_DATABASE_URL: database, DUTYDECK_DAEMON_DIR: join(root, 'daemon'), DUTYDECK_AUTH: 'false',
    LARK_OPEN_API_BASE_URL: platform.base,
    DUTYDECK_AGENTS_JSON: JSON.stringify([{
      id: 'claude-code', name: 'Fake Claude', command: runner, protocol: 'pty-cli', permissionMode: 'full-trust',
      env: { CLAUDE_CONFIG_DIR: join(root, 'claude'), FAKE_CLAUDE_LOG: log }, capabilities: { pause: false, resume: true }
    }, {
      id: 'claude-spare', adapterId: 'claude-code', name: 'Spare Claude', command: runner, protocol: 'pty-cli', permissionMode: 'full-trust',
      env: { CLAUDE_CONFIG_DIR: join(root, 'claude'), FAKE_CLAUDE_LOG: log }, capabilities: { pause: false, resume: true }
    }])
  } });
  cleanups.push(() => server.close());
  await vi.waitFor(() => expect(platform.connections()).toBe(1), { timeout: 20_000 });

  const records = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as
    { pid: number; kind: 'launch' | 'submit'; sessionId: string; systemPrompt?: string; prompt?: string }) : [];
  const firstTurn = async (count: number) => {
    await vi.waitFor(() => expect(records().filter(entry => entry.kind === 'submit')).toHaveLength(count), { timeout: 60_000, interval: 200 });
    const submit = records().filter(entry => entry.kind === 'submit').at(-1)!;
    const launch = records().find(entry => entry.kind === 'launch' && entry.pid === submit.pid)!;
    await vi.waitFor(async () => {
      const events = await server.runtime.getEvents('ses_' + submit.sessionId);
      const receipts = events.filter(event => event.type === 'status' && event.data?.state === 'input_receipt');
      expect(receipts.map(event => event.data.phase)).toEqual(['pending', 'confirmed']);
    }, { timeout: 10_000 });
    return { launch: launch.systemPrompt!, typed: submit.prompt!, sessionId: submit.sessionId };
  };
  const expectLaunchCarriesFixedBlocks = ({ launch, typed }: { launch: string; typed: string }) => {
    for (const [kind, marker] of Object.entries(fixedMarkers)) {
      expect(launch, `${kind} in the launch system prompt`).toContain(marker);
      expect(typed, `${kind} not typed`).not.toContain(marker);
    }
    // The per-turn credential line still reaches the composer.
    expect(typed).toMatch(/tool list --turn \S+/);
    expect(typed).toContain('第一个问题');
    expect(launch).not.toContain('开始动手前发一句进展');
  };

  const longRequest = '第一个问题\n\n保留空行和长行\n' + '值班记录和中文字符'.repeat(26);
  platform.mention('om_first', longRequest);
  const first = await firstTurn(1);
  expectLaunchCarriesFixedBlocks(first);
  expect(first.typed.endsWith(longRequest)).toBe(true);
  expect(records().filter(entry => entry.kind === 'launch')).toHaveLength(1);

  const reset = async (messageId: string, sessionId: string) => {
    platform.mention(messageId, '/new');
    await vi.waitFor(async () => expect((await server.runtime.listSessions()).filter(session => session.source === 'lark' && !session.archivedAt
      && ['idle', 'running'].includes(session.state)).every(session => session.id.replace(/^ses_/, '') !== sessionId)).toBe(true), { timeout: 30_000 });
  };
  await reset('om_new', first.sessionId);
  platform.mention('om_second', '第一个问题 /new 之后');
  const second = await firstTurn(2);
  expect(second.sessionId).not.toBe(first.sessionId);
  expectLaunchCarriesFixedBlocks(second);
  expect(records().filter(entry => entry.kind === 'launch')).toHaveLength(2);

  await reset('om_new_again', second.sessionId);
  const start = vi.spyOn(PtyCliDriver.prototype, 'start').mockRejectedValueOnce(new Error('fixture first launch failed'));
  cleanups.push(() => { start.mockRestore(); });
  platform.mention('om_fallback', '第一个问题 兜底后继续');
  const fallback = await firstTurn(3);
  expectLaunchCarriesFixedBlocks(fallback);
  expect((await server.runtime.getSession('ses_' + fallback.sessionId))?.agentId).toBe('claude-spare');
}, 150_000);
