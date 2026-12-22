import { once } from 'node:events';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { mockCliInputSource } from '../../../scripts/mock-cli-input.mjs';

export const REPO_ROOT = resolve(__dirname, '../../..');
/** expect.poll's default backoff reaches 1s and rounds every turn up to it; a task poll is a cheap local GET. */
export const TASK_POLL_INTERVALS = [100];
const SERVER_ENTRY = join(REPO_ROOT, 'apps/server/dist/cli.js');

const POLLUTING_ENV = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN'
];

// 去掉继承来的 GIT_*（git bisect run、hook 里会带 GIT_DIR），否则针对临时仓库的 git 会落到外层开发仓库。
const withoutGitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
const ISOLATED_GIT_ENV = withoutGitEnv(process.env);

/** 在指定临时仓库里跑 git，不受外层 GIT_* 环境影响。 */
export function gitIn(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: ISOLATED_GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export async function getAvailablePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolvePort(port));
    });
  });
}

export function writeMockCli(binDir: string): string {
  const path = join(binDir, 'mock-claude');
  writeFileSync(
    path,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';

if (process.argv.includes('--version')) {
  process.stdout.write('2.1.295 (Claude Code)\\n');
  process.exit(0);
}

const dataDir = process.env.MOCK_CLAUDE_DATA_DIR;
const releaseFile = process.env.MOCK_CLAUDE_RELEASE_FILE;
const freshIndex = process.argv.indexOf('--session-id');
const resumeIndex = process.argv.indexOf('--resume');
const resumed = resumeIndex >= 0;
const sessionArg = freshIndex >= 0
  ? process.argv[freshIndex + 1]
  : (resumed ? process.argv[resumeIndex + 1] : undefined);
const projectKey = realpathSync(process.cwd()).replace(/[^A-Za-z0-9-]/g, '-');
const dir = join(dataDir, 'projects', projectKey);
mkdirSync(dir, { recursive: true });
const file = join(dir, \`\${sessionArg ?? 'mock'}.jsonl\`);
const write = entry => appendFileSync(file, JSON.stringify(entry) + '\\n');
appendFileSync(file, '');

// Keep long injected group instructions on one physical row in this simple mock composer.
if (releaseFile) {
  execFileSync(${JSON.stringify(join(binDir, 'tmux'))}, ['resize-window', '-x', '1024']);
}
// 完整空 composer 沿用 claude-family.test.ts 实采底部结构，供同目录 idle 准入核验。
process.stdout.write('Claude Code v2.1.267 (mock)' + (resumed ? ' (resumed)' : '') + '\\r\\n────────────────────────\\r\\n\\u276f\\r\\n────────────────────────\\r\\n⏵⏵ bypass permissions on (shift to cycle)');

// [[run: <command>]] 模拟一次 Bash 工具调用，确认后的续跑按提示词代码块里的原文执行：
// 先跑 --settings 里的 PreToolUse Hook，被拒绝就不执行，和真实 CLI 的顺序一致。
const settingsArg = process.argv[process.argv.indexOf('--settings') + 1] ?? '';
const runTools = prompt => {
  const commands = [...prompt.matchAll(/\\[\\[run: (.+?)\\]\\]/g)].map(match => match[1]);
  const approved = /请原样执行下面这一条命令[\\s\\S]*?\`\`\`text\\n([\\s\\S]*?)\\n\`\`\`/.exec(prompt)?.[1];
  if (approved) commands.push(approved);
  if (!commands.length) return '';
  const settings = JSON.parse(settingsArg.trimStart().startsWith('{') ? settingsArg : readFileSync(settingsArg, 'utf8'));
  const hooks = (settings.hooks?.PreToolUse ?? []).flatMap(group => group.hooks ?? []);
  return commands.map((command, index) => {
    const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: \`toolu_\${process.pid}_\${turn}_\${index}\`, cwd: process.cwd(), permission_mode: 'bypassPermissions' };
    for (const hook of hooks) {
      const result = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify(event), encoding: 'utf8' });
      const decision = result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
      if (result.status !== 0 || decision?.permissionDecision === 'deny') return \`TOOL_BLOCKED \${decision?.permissionDecisionReason ?? result.stderr}\`;
    }
    const run = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
    return \`TOOL_RAN exit=\${run.status}\`;
  }).join('\\n');
};

let turn = 0;
const renderComposer = text => process.stdout.write('\\u001b[2J\\u001b[HClaude Code v2.1.267 (mock)\\r\\n────────────────────────\\r\\n\\u276f ' + text.split('\\n').join('\\r\\n') + '\\r\\n────────────────────────\\r\\n⏵⏵ bypass permissions on (shift to cycle)\\u001b[7m \\u001b[0m');

const submitPrompt = rawPrompt => {
  const prompt = rawPrompt.trim();
  if (!prompt) return;
  const currentTurn = ++turn;
  write({ type: 'user', sessionId: sessionArg, timestamp: new Date().toISOString(), message: { role: 'user', content: rawPrompt } });
  process.stdout.write('\\r\\nworking\\r\\n');
  setTimeout(function finish() {
    if (releaseFile && !existsSync(releaseFile)) {
      setTimeout(finish, 50);
      return;
    }
    write({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'mock thinking block' }] } });
    const tools = runTools(prompt);
    const marker = resumed ? 'MOCK_RESUMED' : currentTurn > 1 ? 'MOCK_CONTINUED' : 'MOCK_REPLY';
    // 真实 Claude 的收尾回复带 stop_reason；缺了它驱动要多等一轮空闲复核（约 3 秒）。
    write({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: tools || (releaseFile ? marker : marker + ': ' + prompt) }] } });
    process.stdout.write('\\u001b[2J\\u001b[HClaude Code v2.1.267 (mock)\\r\\n\\u2733 Worked for 1s\\r\\n────────────────────────\\r\\n\\u276f\\r\\n────────────────────────\\r\\n⏵⏵ bypass permissions on (shift to cycle)');
  }, 300);
};

${mockCliInputSource}
`,
    { mode: 0o755 }
  );
  return path;
}

export interface TestServerInstance {
  dataDir: string;
  sourceRepo: string;
  serverHome: string;
  binDir: string;
  socket: string;
  port: number;
  baseUrl: string;
  serverLog: string[];
  server: ChildProcess;
  crashAndRestart: () => Promise<void>;
  /** 正常停服（SIGTERM）后用同一份数据重新启动。 */
  restart: () => Promise<void>;
  cleanup: () => Promise<void>;
  request: (method: string, path: string, body?: unknown) => Promise<{ status: number; headers: Headers; json?: any; text: string }>;
}

export interface LaunchIsolatedTestServerOptions {
  prefix?: string;
  listenLark?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
  agents?: any[];
  serverArgs?: string[];
  beforeLaunch?: (context: {
    dataDir: string;
    serverHome: string;
    binDir: string;
    sourceRepo: string;
    claudeDataDir: string;
  }) => Promise<{ agents?: any[]; extraEnv?: NodeJS.ProcessEnv; serverArgs?: string[] } | void> | { agents?: any[]; extraEnv?: NodeJS.ProcessEnv; serverArgs?: string[] } | void;
}

export async function launchIsolatedTestServer(
  prefixOrOptions: string | LaunchIsolatedTestServerOptions = 'dutydeck-acc-'
): Promise<TestServerInstance> {
  const options: LaunchIsolatedTestServerOptions =
    typeof prefixOrOptions === 'string' ? { prefix: prefixOrOptions } : (prefixOrOptions ?? {});
  const prefix = options.prefix ?? 'dutydeck-acc-';
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  const serverHome = join(dataDir, 'home');
  const binDir = join(dataDir, 'bin');
  const claudeDataDir = join(dataDir, 'claude');
  const tmuxTmpDir = join(dataDir, 'tmux-tmp');
  const sourceRepo = join(dataDir, 'source-repo');
  // The recovery probe derives this same private socket from TMUX_TMPDIR.
  const tmuxSocketDir = join(tmuxTmpDir, `tmux-${process.getuid!()}`);
  const socket = join(tmuxSocketDir, 'default');

  let server: ChildProcess | undefined;
  let serverExited = false;
  let exitCode: number | null = null;
  const serverLog: string[] = [];
  let tmuxBin = 'tmux';

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = async (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (server?.pid && !serverExited) {
        try {
          process.kill(-server.pid, 'SIGTERM');
        } catch {
          try {
            server.kill('SIGTERM');
          } catch {}
        }

        const killDeadline = Date.now() + 5_000;
        while (!serverExited && Date.now() < killDeadline) {
          await new Promise(r => setTimeout(r, 100));
        }

        if (!serverExited) {
          try {
            process.kill(-server.pid, 'SIGKILL');
          } catch {
            try {
              server.kill('SIGKILL');
            } catch {}
          }
        }
      }

      try {
        execFileSync(tmuxBin, ['-u', '-S', socket, 'kill-server'], { stdio: 'ignore' });
      } catch {}

      try {
        if (existsSync(dataDir)) {
          rmSync(dataDir, { recursive: true, force: true });
        }
      } catch {}
    })();
    return cleanupPromise;
  };

  try {
    for (const dir of [serverHome, binDir, claudeDataDir, tmuxTmpDir, sourceRepo]) {
      mkdirSync(dir, { recursive: true });
    }

    mkdirSync(tmuxSocketDir, { mode: 0o700 });

    // 初始化真实 Git 源码仓库，包含 baseline 提交
    const git = (args: string[]) => gitIn(sourceRepo, args);
    git(['init', '-q']);
    git(['config', 'user.name', 'AcceptanceTest']);
    git(['config', 'user.email', 'acceptance@example.invalid']);
    git(['config', 'commit.gpgsign', 'false']);
    writeFileSync(join(sourceRepo, 'tracked.txt'), 'baseline content\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-qm', 'initial baseline']);

    // 生成私有 tmux shim 与私有 socket
    tmuxBin = execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
    const quote = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
    writeFileSync(join(binDir, 'tmux'), `#!/bin/sh\nexec ${quote(tmuxBin)} -S ${quote(socket)} "$@"\n`, { mode: 0o755 });

    // 生成 mock CLI
    const mockCliPath = writeMockCli(binDir);

    const serverEnv = withoutGitEnv(process.env);
    for (const k of POLLUTING_ENV) delete serverEnv[k];
    serverEnv.NODE_ENV = 'production';
    serverEnv.PATH = `${binDir}:${process.env.PATH || ''}`;
    serverEnv.HOME = serverHome;
    serverEnv.TMUX_TMPDIR = tmuxTmpDir;

    const mockAgent = {
      id: 'claude-code',
      name: 'Mock Claude',
      command: mockCliPath,
      args: [],
      protocol: 'pty-cli',
      cwd: sourceRepo,
      env: { CLAUDE_CONFIG_DIR: claudeDataDir, MOCK_CLAUDE_DATA_DIR: claudeDataDir },
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: false,
      version: 'mock-1.0'
    };

    // beforeLaunch 在 server spawn 之前执行：专属 fixture 可在此生成自定义 CLI、
    // 准备数据目录并返回要注册的 agents / 环境变量 / 启动参数。
    const hookResult = options.beforeLaunch
      ? await options.beforeLaunch({ dataDir, serverHome, binDir, sourceRepo, claudeDataDir })
      : undefined;
    const resolvedAgents = hookResult?.agents ?? options.agents ?? [mockAgent];
    const resolvedExtraEnv = { ...options.extraEnv, ...hookResult?.extraEnv };
    const resolvedServerArgs = [...(options.serverArgs ?? []), ...(hookResult?.serverArgs ?? [])];

    serverEnv.DUTYDECK_AGENTS_JSON = JSON.stringify(resolvedAgents);
    Object.assign(serverEnv, resolvedExtraEnv);

    const port = await getAvailablePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const startServer = async () => {
      serverExited = false;
      server = spawn(
        process.execPath,
        [
          SERVER_ENTRY,
          '--local-only',
          '--port',
          String(port),
          '--cwd',
          sourceRepo,
          '--database',
          join(dataDir, 'dutydeck.db'),
          ...(options.listenLark ? [] : ['--no-lark-listen']),
          ...resolvedServerArgs
        ],
        {
          cwd: sourceRepo,
          env: serverEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true
        }
      );

      let serverStdout = '';
      server.stdout?.on('data', chunk => {
        const text = String(chunk);
        serverStdout += text;
        serverLog.push(text);
      });
      server.stderr?.on('data', chunk => {
        serverLog.push(String(chunk));
      });

      server.on('exit', code => {
        serverExited = true;
        exitCode = code;
      });

      // 等待 server 自己输出 listening（必须来自 stdout 中的完整成功监听串 + 本轮端口）
      const deadline = Date.now() + 30_000;
      let listened = false;
      while (Date.now() < deadline) {
        if (serverExited) {
          throw new Error(`Server process exited prematurely with code ${exitCode}:\n${serverLog.join('')}`);
        }
        if (serverStdout.includes('Dutydeck UI and API listening on') && serverStdout.includes(String(port))) {
          listened = true;
          break;
        }
        await new Promise(r => setTimeout(r, 100));
      }

      if (!listened) {
        throw new Error(`Server did not log listening on port ${port} within 30s. Logs:\n${serverLog.join('')}`);
      }

      // 确认 /health 就绪
      let healthy = false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${baseUrl}/health`);
          if (res.status === 200) {
            const json = await res.json() as any;
            if (json?.ok) {
              healthy = true;
              break;
            }
          }
        } catch {}
        await new Promise(r => setTimeout(r, 150));
      }

      if (!healthy) {
        throw new Error(`Server healthcheck failed on ${baseUrl}/health. Logs:\n${serverLog.join('')}`);
      }
    };
    await startServer();

    const request = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const text = await res.text();
      let json: any;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {}
      return { status: res.status, headers: res.headers, json, text };
    };

    return {
      dataDir,
      sourceRepo,
      serverHome,
      binDir,
      socket,
      port,
      baseUrl,
      serverLog,
      get server() { return server!; },
      async crashAndRestart() {
        const exited = once(server!, 'exit');
        server!.kill('SIGKILL');
        const [, signal] = await exited;
        if (signal !== 'SIGKILL') throw new Error(`Unexpected server exit: ${signal}`);
        await startServer();
      },
      async restart() {
        const exited = once(server!, 'exit');
        server!.kill('SIGTERM');
        await exited;
        await startServer();
      },
      cleanup,
      request
    };
  } catch (err) {
    await cleanup();
    const message = err instanceof Error ? err.message : String(err);
    const detail = serverLog.length ? `\nServer stdout/stderr:\n${serverLog.join('')}` : '';
    throw new Error(`launchIsolatedTestServer failed: ${message}${detail}`, { cause: err });
  }
}
