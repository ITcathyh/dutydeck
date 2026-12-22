import { WATCH_PREFIX, watchFingerprint } from './watch.js';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, chmodSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import Database from 'better-sqlite3';
import { createCliUi, type CliUiTarget } from '../cli/ui.js';
import { runDoctor, REQUIRED_NODE_VERSION } from './doctor.js';
import { defaultAgentProbe } from './probes.js';
import { defaultDatabaseProbe, defaultPortProbe, defaultProcessUid } from './probes.js';
import { defaultUsagePricing, measureUsage } from '../usage/ledger.js';
import type {
  DoctorCheck,
  DoctorConfig,
  DoctorDependencies,
  DoctorReport,
  PortProbeOutcome
} from './types.js';
import { checkLarkMemory, larkBotsConfigKey, larkListenerStatusKey } from './checks.js';
import { createRepositories } from '@dutydeck/storage';
import { AUTH_TOKEN_CONFIG_KEY } from '../auth/auth.js';
import { defaultDaemonDir, writeState } from '../daemon/daemon.js';

/**
 * 体检模块的测试。每个外部读取都注入，因此本文件：
 *   · 不碰网络、不 spawn 任何 CLI（绝不调用真实 loadConfig）
 *   · 不打开真实数据库
 *   · 除 mkdtemp 出来的临时目录外不写任何路径
 */

const ANSI_PATTERN = /\[[0-9;]*m/;

function target(): CliUiTarget & { text(): string } {
  const chunks: string[] = [];
  return { write(chunk) { chunks.push(chunk); }, isTTY: false, text: () => chunks.join('') };
}

/** stdout / stderr 分离的 ui，用于断言「结果走 stdout、进度走 stderr」。 */
function ui() {
  const stdout = target();
  const stderr = target();
  return { stdout, stderr, ui: createCliUi({ stdout, stderr, color: false, env: {} }) };
}

const FIXTURE_APP_SECRET = 'super-secret-app-secret-value-do-not-print';
const FIXTURE_TOKEN = 'fixture-access-token-must-never-be-printed';

const baseConfig: DoctorConfig = {
  host: '127.0.0.1',
  port: 4310,
  authEnabled: true,
  databaseUrl: '/tmp/dutydeck-fixture/.dutydeck/dutydeck.db',
  agents: [{ id: 'claude', name: 'Claude Code', command: 'claude', version: '1.2.3', protocol: 'acp' }]
};

/** 全绿基线：所有依赖都注入成健康值，个别用例只覆盖它关心的那一项。 */
function deps(overrides: Partial<DoctorDependencies> = {}): DoctorDependencies {
  return {
    ui: ui().ui,
    env: {},
    nodeVersion: 'v22.12.0',
    platform: 'linux',
    username: 'tester',
    getuid: () => 1000,
    processUid: () => 1000,
    config: baseConfig,
    daemonStatus: () => ({ running: true, pid: 4242, ready: true, address: 'http://127.0.0.1:4310', authEnabled: true }),
    daemonRecord: () => ({ pid: 4242, ready: true, host: '127.0.0.1', port: 4310, authEnabled: true, database: baseConfig.databaseUrl }),
    daemonLogFile: '/tmp/dutydeck-fixture/.dutydeck/daemon/dutydeck.log',
    unregisteredForegroundProbe: async () => undefined,
    databaseProbe: () => ({ exists: true, appliedVersion: 14, values: { [AUTH_TOKEN_CONFIG_KEY]: FIXTURE_TOKEN } }),
    expectedSchemaVersion: 14,
    agentProbe: async () => ({ status: 'ok' as const, version: 'stub 1.0.0' }),
    portProbe: async () => 'occupied' as PortProbeOutcome,
    exists: () => true,
    access: async () => undefined,
    stat: async () => ({ mode: 0o40700 }),
    autostartStatus: async () => ({ state: { platform: 'linux', supported: true, enabled: true, lingerEnabled: true, stale: false, unitPath: '/home/tester/.config/systemd/user/dutydeck.service' } }),
    ...overrides
  };
}

const find = (report: DoctorReport, id: string): DoctorCheck | undefined => report.checks.find(check => check.id === id);
const level = (report: DoctorReport, id: string) => find(report, id)?.level;

describe('runDoctor —— 硬不变量', () => {
  it('每个 fail / warn 都带 remedy —— 只报 FAILED 不给修法是 bug', async () => {
    // 一次性把所有检查都推到最坏分支，确保不变量覆盖到每条 fail/warn 文案。
    const reports = await Promise.all([
      runDoctor({ json: true }, deps()),
      runDoctor({ json: true }, deps({
        nodeVersion: 'v20.10.0',
        config: { ...baseConfig, host: '0.0.0.0', authEnabled: false, agents: [] },
        daemonStatus: () => ({ running: false, ready: false }),
        daemonRecord: () => ({ pid: 999_001, ready: false }),
        databaseProbe: () => ({ exists: true, error: 'SQLITE_CORRUPT: database disk image is malformed' }),
        portProbe: async () => 'occupied',
        exists: () => true,
        access: async () => { throw new Error('EACCES: permission denied'); },
        expectedSchemaVersion: 14,
        autostartStatus: async () => ({ state: { platform: 'linux', supported: true, enabled: true, stale: true, lingerEnabled: false } })
      })),
      runDoctor({ json: true }, deps({
        env: { DUTYDECK_DISABLE_LARK_LISTENER: 'true' },
        config: { ...baseConfig, authEnabled: false },
        databaseProbe: () => ({ exists: false }),
        daemonStatus: () => ({ running: true, ready: false, pid: 7, address: 'http://127.0.0.1:4310' }),
        portProbe: async () => 'unknown',
        stat: async () => ({ mode: 0o40755 }),
        autostartStatus: async () => ({ state: { platform: 'linux', supported: true, enabled: false } })
      })),
      runDoctor({ json: true }, deps({
        databaseProbe: () => ({
          exists: true,
          appliedVersion: 3,
          values: { [larkBotsConfigKey]: JSON.stringify([{ appId: 'cli_missing_secret', listening: true }]) }
        }),
        config: { ...baseConfig, host: '10.0.0.5', authEnabled: true }
      })),
      runDoctor({ json: true }, deps({
        databaseProbe: () => ({ exists: true, appliedVersion: 99, values: { [larkBotsConfigKey]: '{not json' } })
      }))
    ]);

    let seenFail = 0;
    let seenWarn = 0;
    for (const report of reports) {
      for (const check of report.checks) {
        if (check.level === 'fail' || check.level === 'warn') {
          if (check.level === 'fail') seenFail += 1; else seenWarn += 1;
          expect(check.remedy, `${check.id} (${check.level}) 缺少 remedy`).toBeTruthy();
          expect(check.remedy!.length, `${check.id} 的 remedy 太短，说不清怎么修`).toBeGreaterThan(10);
        }
        // level 与 id 必须始终成立，JSON 消费方依赖它们
        expect(check.id).toBeTruthy();
        expect(check.label).toBeTruthy();
      }
    }
    // 保证上面的确覆盖到了两类问题，而不是空跑一遍不变量
    expect(seenFail).toBeGreaterThan(0);
    expect(seenWarn).toBeGreaterThan(0);
  });

  it('绝不泄露机密：secret 与 token 的值不出现在报告任何角落', async () => {
    const report = await runDoctor({ json: true }, deps({
      databaseProbe: () => ({
        exists: true,
        appliedVersion: 14,
        values: {
          [AUTH_TOKEN_CONFIG_KEY]: FIXTURE_TOKEN,
          [larkBotsConfigKey]: JSON.stringify([{
            appId: 'cli_abc123',
            appSecret: FIXTURE_APP_SECRET,
            name: '测试机器人',
            listening: true,
            fullTrustConfirmed: true,
            defaultAgentId: 'claude',
            preInjectPrompt: '',
            groupToolsEnabled: false,
            groupToolsAllowSend: false,
            pushIntervalMs: 1000,
            hideTraceOnComplete: true,
            allowedUsers: [],
            allowedEmails: [],
            allowedBots: [],
            peerBotsAllowed: true,
            highRiskAllowedUsers: [],
            highRiskAllowedEmails: [],
            highRiskPattern: 'x',
            riskControlMode: 'off'
          }])
        }
      })
    }));
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(FIXTURE_APP_SECRET);
    expect(serialized).not.toContain(FIXTURE_TOKEN);
    // 但确实读到了配置（否则这条测试是空转）
    expect(level(report, 'lark.config')).toBe('ok');
    expect(find(report, 'lark.config')?.detail).toContain('cli_abc123');
    // 基线是回环 + 认证开启 → token 模式不适用，令牌检查 skip；
    // 令牌值确实被读进来了（见下），但绝不出现在报告里。
    expect(level(report, 'access.token')).toBe('skip');
  });

  it('令牌存在且处于 token 模式时报 ok，但绝不带出令牌值', async () => {
    const report = await runDoctor({ json: true }, deps({
      // 非回环 + 认证开启 = token 模式，这才是会去读令牌的分支
      config: { ...baseConfig, host: '0.0.0.0', authEnabled: true },
      databaseProbe: () => ({ exists: true, appliedVersion: 14, values: { [AUTH_TOKEN_CONFIG_KEY]: FIXTURE_TOKEN } })
    }));
    const check = find(report, 'access.token')!;
    expect(check.level).toBe('ok');
    expect(JSON.stringify(report)).not.toContain(FIXTURE_TOKEN);
    expect(check.detail).toContain('dutydeck auth token');
  });

  it('机密也不出现在人类可读输出里', async () => {
    const rendered = ui();
    await runDoctor({}, deps({
      ui: rendered.ui,
      databaseProbe: () => ({
        exists: true,
        appliedVersion: 14,
        values: {
          [AUTH_TOKEN_CONFIG_KEY]: FIXTURE_TOKEN,
          [larkBotsConfigKey]: JSON.stringify([{ appId: 'cli_x', appSecret: FIXTURE_APP_SECRET }])
        }
      })
    }));
    const all = rendered.stdout.text() + rendered.stderr.text();
    expect(all).not.toContain(FIXTURE_APP_SECRET);
    expect(all).not.toContain(FIXTURE_TOKEN);
  });

  it('ok 有且仅有存在 fail 时为 false —— 纯警告仍然通过', async () => {
    // 只有警告：守护进程没跑
    const warnOnly = await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => undefined,
      portProbe: async () => 'free'
    }));
    expect(warnOnly.summary.fail).toBe(0);
    expect(warnOnly.summary.warn).toBeGreaterThan(0);
    expect(warnOnly.ok).toBe(true);

    // 有 fail：Node 版本过低
    const failing = await runDoctor({ json: true }, deps({ nodeVersion: 'v18.0.0' }));
    expect(failing.summary.fail).toBeGreaterThan(0);
    expect(failing.ok).toBe(false);
  });

  it('next 是第一条失败项的命令；全绿时是终态说明', async () => {
    const failing = await runDoctor({ json: true }, deps({ nodeVersion: 'v18.0.0' }));
    expect(failing.next).toBe(find(failing, 'node.version')?.command);

    const green = await runDoctor({ json: true }, deps());
    expect(green.ok).toBe(true);
    expect(green.next).toContain('一切正常');
  });

  it('summary 计数与 checks 一致，info 不计入任何桶', async () => {
    const report = await runDoctor({ json: true }, deps());
    const counted = report.summary.ok + report.summary.warn + report.summary.fail + report.summary.skip;
    const infos = report.checks.filter(check => check.level === 'info').length;
    expect(counted + infos).toBe(report.checks.length);
    expect(infos).toBeGreaterThan(0);
  });
});

describe('--json 契约', () => {
  it('恰好一行可解析 JSON，且无 ANSI、无人类可读输出', async () => {
    const rendered = ui();
    const report = await runDoctor({ json: true }, deps({ ui: rendered.ui }));
    const out = rendered.stdout.text();
    const lines = out.split('\n').filter(line => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(ANSI_PATTERN.test(out)).toBe(false);
    const parsed = JSON.parse(lines[0]!) as DoctorReport;
    expect(parsed).toEqual(report);
    expect(parsed.action).toBe('doctor');
    // --json 下连进度都不该产出（避免机器调用方的 stderr 里混入噪音）
    expect(rendered.stderr.text()).toBe('');
  });

  it('人类模式下进度走 stderr、结果走 stdout —— dutydeck doctor | head -1 才有意义', async () => {
    const rendered = ui();
    await runDoctor({}, deps({ ui: rendered.ui }));
    expect(rendered.stderr.text()).toContain('检查守护进程状态');
    expect(rendered.stdout.text()).not.toContain('检查守护进程状态');
    expect(rendered.stdout.text()).toContain('Dutydeck 环境体检');
  });

  it('人类模式下每个 fail/warn 的修法与命令都被渲染出来', async () => {
    const rendered = ui();
    const report = await runDoctor({}, deps({ ui: rendered.ui, nodeVersion: 'v18.0.0' }));
    const out = rendered.stdout.text();
    const nodeCheck = find(report, 'node.version')!;
    expect(out).toContain(nodeCheck.remedy!);
    expect(out).toContain(`$ ${nodeCheck.command!}`);
  });
});

describe('node.version', () => {
  type NodeVersionRow = { version: string; level: 'ok' | 'fail'; detailIncludes?: string; remedyIncludes?: string };
  it.each<NodeVersionRow>([
    { version: 'v22.12.0', level: 'ok' },
    { version: 'v24.1.0', level: 'ok' },
    { version: 'v22.11.0', level: 'fail', detailIncludes: 'v22.11.0', remedyIncludes: REQUIRED_NODE_VERSION }
  ])('Node $version 判定为 $level', async ({ version, level, detailIncludes, remedyIncludes }) => {
    const check = find(await runDoctor({ json: true }, deps({ nodeVersion: version })), 'node.version')!;
    expect(check.level).toBe(level);
    if (detailIncludes) expect(check.detail).toContain(detailIncludes);
    if (remedyIncludes) expect(check.remedy).toContain(remedyIncludes);
  });
});

describe('process.root', () => {
  it('守护进程以 root 运行为 warn，说明完全信任模式下 Agent 拥有整机权限', async () => {
    const pids: number[] = [];
    const report = await runDoctor({ json: true }, deps({ processUid: pid => { pids.push(pid); return 0; } }));
    const check = find(report, 'process.root')!;
    expect(pids).toEqual([4242]);
    expect(check.level).toBe('warn');
    expect(check.detail).toBe('守护进程（pid 4242）以 root 运行');
    expect(check.remedy).toContain('完全信任');
    expect(check.remedy).toContain('整机权限');
    expect(report.ok).toBe(true);
  });

  it('用 sudo 跑 doctor、守护进程是普通用户时不误报', async () => {
    expect(find(await runDoctor({ json: true }, deps({ getuid: () => 0, processUid: () => 1000 })), 'process.root')).toBeUndefined();
  });

  it('守护进程没在运行或读不到它的 uid 时，退回当前命令的身份并如实说明', async () => {
    const stopped = deps({ getuid: () => 0, daemonStatus: () => ({ running: false }), processUid: () => { throw new Error('不应读停止的守护进程'); } });
    for (const report of [await runDoctor({ json: true }, stopped), await runDoctor({ json: true }, deps({ getuid: () => 0, processUid: () => undefined }))]) {
      const check = find(report, 'process.root')!;
      expect(check.detail).toContain('当前命令以 root 运行');
      expect(check.remedy).toContain('守护进程若也以这个身份启动');
    }
  });

  it('非 root 或取不到 uid（Windows）时不出现', async () => {
    expect(find(await runDoctor({ json: true }, deps({ getuid: () => 1000 })), 'process.root')).toBeUndefined();
    expect(find(await runDoctor({ json: true }, deps({ getuid: () => undefined, processUid: () => undefined })), 'process.root')).toBeUndefined();
  });

  it('默认探针读得到当前进程的 uid，读不到不存在的进程', () => {
    expect(defaultProcessUid(process.pid)).toBe(process.getuid!());
    expect(defaultProcessUid(2 ** 22 + 12345)).toBeUndefined();
  });
});

describe('daemon.status —— 状态不许说谎', () => {
  it('运行中为 ok，带地址与 pid', async () => {
    const check = find(await runDoctor({ json: true }, deps()), 'daemon.status')!;
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('http://127.0.0.1:4310');
    expect(check.detail).toContain('4242');
  });

  it('从未启动过：warn「未运行」，remedy 是 dutydeck start', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => undefined
    })), 'daemon.status')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('未运行');
    expect(check.command).toBe('dutydeck start');
  });

  it('残留记录（pid 已死）与「从未启动」渲染不同：点名那个消失的 pid 并指向日志', async () => {
    const stale = find(await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => ({ pid: 999_002, ready: true }),
      daemonLogFile: '/tmp/fixture/dutydeck.log'
    })), 'daemon.status')!;
    const never = find(await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => undefined
    })), 'daemon.status')!;

    expect(stale.level).toBe('warn');
    expect(stale.detail).toContain('999002');
    expect(stale.detail).not.toContain('未运行');
    expect(stale.remedy).toContain('残留');
    expect(stale.command).toBe('dutydeck start');
    expect(stale.verify).toContain('/tmp/fixture/dutydeck.log');
    // 两种情况必须给出不同的说明，否则用户分不清「崩了」和「还没开始」
    expect(stale.detail).not.toBe(never.detail);
    expect(stale.verify).not.toBe(never.verify);
  });

  it('snapshot 之后写入的新 state 不得拼入本次 doctor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-snapshot-'));
    const daemonDir = defaultDaemonDir(root);
    const probed: string[] = [];
    try {
      const { daemonStatus: _status, daemonRecord: _record, ...rest } = deps({
        cwd: root,
        env: { HOME: root, DUTYDECK_DAEMON_DIR: daemonDir },
        databaseProbe: path => {
          probed.push(path);
          return { exists: true, appliedVersion: 14, values: {} };
        }
      });
      const dependencies: DoctorDependencies = rest;
      // 现有可选依赖的求值发生在 snapshot 之后：此刻写入新一代，旧实现会被 fallback 再次读到。
      Object.defineProperty(dependencies, 'daemonRecord', {
        configurable: true,
        get: () => {
          writeState(daemonDir, {
            pid: 777_001, ready: true, startedAt: 'new-generation', cwd: root,
            database: '/tmp/new-generation-doctor.db'
          });
          return undefined;
        }
      });

      const report = await runDoctor({ json: true }, dependencies);
      const daemon = find(report, 'daemon.status')!;
      expect(daemon.detail).toBe('未运行');
      expect(daemon.detail).not.toContain('777001');
      expect(probed).toEqual([baseConfig.databaseUrl]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('运行中但 ready:false 为 warn', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: true, pid: 5, ready: false, address: 'http://127.0.0.1:4310' })
    })), 'daemon.status')!;
    expect(check.level).toBe('warn');
    expect(check.remedy).toBeTruthy();
  });

  it('未登记前台服务替换原 daemon.status，不增加检查或重复建议 start', async () => {
    const stopped = deps({
      daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
      daemonRecord: () => undefined,
      portProbe: async () => 'free'
    });
    const baseline = await runDoctor({ json: true }, stopped);
    const probe = vi.fn(async (address: string) => ({ address, ready: true }));
    const report = await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
      daemonRecord: () => undefined,
      unregisteredForegroundProbe: probe,
      portProbe: async () => 'occupied',
      processUid: () => { throw new Error('未登记进程不能使用 daemon 身份'); }
    }));
    expect(probe).toHaveBeenCalledWith('http://127.0.0.1:4310');
    expect(report.checks.map(check => check.id)).toEqual(baseline.checks.map(check => check.id));
    expect(report.checks.filter(check => check.id === 'daemon.status')).toHaveLength(1);
    expect(find(report, 'daemon.status')).toMatchObject({ level: 'ok', detail: expect.stringContaining('未登记前台服务') });
    expect(find(report, 'port.conflict')).toMatchObject({ level: 'ok', detail: expect.stringContaining('未登记') });
    expect(JSON.stringify(report)).not.toContain('"command":"dutydeck start"');
  });

  it('doctor 的 local-only 与 port flags 覆盖不同环境地址', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-flags-'));
    try {
      const { config: _config, ...rest } = deps({
        daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
        daemonRecord: () => undefined
      });
      const probe = vi.fn(async (address: string) => ({ address, ready: true }));
      await runDoctor({ json: true, localOnly: true, port: '14404' }, {
        ...rest,
        cwd: dir,
        env: { DUTYDECK_HOST: '192.0.2.123', DUTYDECK_PORT: '14405', DUTYDECK_AGENTS_JSON: '[{' },
        unregisteredForegroundProbe: probe
      });
      expect(probe).toHaveBeenCalledWith('http://127.0.0.1:14404');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('未登记前台尚未就绪仍不指向 start，探测拒绝保持原状态', async () => {
    const base = {
      daemonStatus: () => ({ running: false, processStatus: 'stale' as const, ready: false }),
      daemonRecord: () => undefined,
      portProbe: async () => 'occupied' as const
    };
    const unready = find(await runDoctor({ json: true }, deps({
      ...base,
      unregisteredForegroundProbe: async (address: string) => ({ address, ready: false })
    })), 'daemon.status')!;
    expect(unready.level).toBe('warn');
    expect(unready.detail).toContain('尚未就绪');
    expect(unready.command).not.toBe('dutydeck start');

    const rejected = await runDoctor({ json: true }, deps({
      ...base,
      unregisteredForegroundProbe: async () => { throw new Error('probe failed'); }
    }));
    expect(find(rejected, 'daemon.status')).toMatchObject({ level: 'warn', command: 'dutydeck start' });
    expect(find(rejected, 'port.conflict')?.level).toBe('fail');
  });
});

describe('daemon.status —— 上一次异常退出', () => {
  const hour = 60 * 60_000;
  function scenario(record: Record<string, unknown> | undefined, options: { database?: string; ready?: boolean; startedAgoMs?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-abnormal-'));
    const database = join(dir, 'dutydeck.db');
    if (record) writeFileSync(join(dir, 'last-abnormal-exit.json'), JSON.stringify({ kind: 'startup', exitCode: 1, error: 'DUTYDECK_AGENTS_JSON is invalid', version: '1.0.0', database, ...record }));
    const startedAt = new Date(Date.now() - (options.startedAgoMs ?? 0.5 * hour)).toISOString();
    const dependencies = deps({
      config: { ...baseConfig, databaseUrl: options.database ?? database },
      daemonStatus: () => ({ running: true, pid: 4242, ready: options.ready ?? true, startedAt, address: 'http://127.0.0.1:4310', authEnabled: true }),
      daemonRecord: () => ({ pid: 4242, ready: options.ready ?? true, startedAt, host: '127.0.0.1', port: 4310, authEnabled: true, database: options.database ?? database })
    });
    return { dir, dependencies };
  }
  async function daemonCheck(record: Record<string, unknown> | undefined, options: Parameters<typeof scenario>[1] = {}) {
    const { dir, dependencies } = scenario(record, options);
    try { return find(await runDoctor({ json: true }, dependencies), 'daemon.status')!; } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const healthy = async () => find(await runDoctor({ json: true }, deps()), 'daemon.status')!;

  it('健康前台不追加无法关联代际的 daemon 异常恢复或 journalctl 指引', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-foreground-abnormal-'));
    const database = join(dir, 'dutydeck.db');
    try {
      writeFileSync(join(dir, 'last-abnormal-exit.json'), JSON.stringify({
        kind: 'startup', exitCode: 1, error: 'previous foreground failed', version: '1.0.0', database,
        at: new Date(Date.now() - 60_000).toISOString()
      }));
      const report = await runDoctor({ json: true }, deps({
        config: { ...baseConfig, databaseUrl: database },
        daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
        daemonRecord: () => undefined,
        unregisteredForegroundProbe: async (address: string) => ({ address, ready: true }),
        databaseProbe: () => ({ exists: true, appliedVersion: 14, values: {} })
      }));
      const check = find(report, 'daemon.status')!;
      expect(check.level).toBe('ok');
      expect(check.detail).toContain('未登记前台服务正在运行');
      expect(check.detail).not.toContain('异常退出');
      expect(check.detail).not.toContain('journalctl');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('没有记录时输出逐字不变', async () => {
    const check = await daemonCheck(undefined);
    expect(check).toEqual(await healthy());
  });

  it('7 天内、当前实例已就绪且启动晚于异常时间：detail 接一句「已自动恢复」，级别和项数不变', async () => {
    const { dir, dependencies } = scenario({ at: new Date(Date.now() - 2 * hour).toISOString() });
    try {
      const report = await runDoctor({ json: true }, dependencies);
      const check = find(report, 'daemon.status')!;
      expect(check.level).toBe('ok');
      expect(check.detail).toBe(`${(await healthy()).detail}；2 小时前异常退出（启动失败：DUTYDECK_AGENTS_JSON is invalid），已自动恢复`);
      const clean = scenario(undefined);
      try { expect(report.checks.map(item => [item.id, item.level])).toEqual((await runDoctor({ json: true }, clean.dependencies)).checks.map(item => [item.id, item.level])); }
      finally { rmSync(clean.dir, { recursive: true, force: true }); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('7 天内但未就绪、或启动早于异常时间：不说已恢复，指向 journalctl', async () => {
    const notReady = await daemonCheck({ at: new Date(Date.now() - 2 * hour).toISOString() }, { ready: false });
    expect(notReady.level).toBe('warn');
    expect(notReady.detail).toContain('；2 小时前异常退出（启动失败：DUTYDECK_AGENTS_JSON is invalid），详情看 journalctl');
    const olderProcess = await daemonCheck({ at: new Date(Date.now() - 2 * hour).toISOString(), kind: 'fatal' }, { startedAgoMs: 3 * hour });
    expect(olderProcess.level).toBe('ok');
    expect(olderProcess.detail).toContain('；2 小时前异常退出（运行中崩溃：DUTYDECK_AGENTS_JSON is invalid），详情看 journalctl');
  });

  it('把精确 journal 富集的 SIGKILL 显示为附加线索，不改变顶层类型或检查级别', async () => {
    const check = await daemonCheck({
      at: new Date(Date.now() - 2 * hour).toISOString(), kind: 'fatal', error: 'Process was killed by SIGKILL',
      signal: 'SIGKILL', source: 'systemd-journal', runId: 'run-killed'
    });
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('运行中崩溃：Process was killed by SIGKILL（SIGKILL，systemd-journal）');
    expect(check.detail).toContain('已自动恢复');
  });

  it('超过 7 天的记录不显示', async () => {
    expect(await daemonCheck({ at: new Date(Date.now() - 8 * 24 * hour).toISOString() })).toEqual(await healthy());
  });

  it('记录里的数据库与本次解析出的库不同时不显示', async () => {
    expect(await daemonCheck({ at: new Date(Date.now() - hour).toISOString(), database: '/srv/other-instance/.dutydeck/dutydeck.db' })).toEqual(await healthy());
  });
});

describe('database.reachable / schema.migrations', () => {
  it('库不存在时报「尚未初始化」而不是去把它建出来', async () => {
    let probed = 0;
    const report = await runDoctor({ json: true }, deps({
      databaseProbe: () => { probed += 1; return { exists: false }; }
    }));
    const check = find(report, 'database.reachable')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('尚未初始化');
    expect(check.command).toBe('dutydeck start');
    expect(probed).toBe(1);
    // 库不可读时迁移检查降级 skip，不瞎猜版本
    expect(level(report, 'schema.migrations')).toBe('skip');
  });

  it('健康前台的当前配置库缺失时不建议 start，并说明实际库可能不同', async () => {
    const report = await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
      daemonRecord: () => undefined,
      unregisteredForegroundProbe: async (address: string) => ({ address, ready: true }),
      databaseProbe: () => ({ exists: false })
    }));
    const check = find(report, 'database.reachable')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('当前配置库');
    expect(check.detail).toContain('实际使用的数据库可能不同');
    expect(check.remedy).toContain('原启动终端');
    expect(check.command).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain('"command":"dutydeck start"');
    expect(report.next).not.toBe('dutydeck start');
  });

  it('打开失败为 fail，remedy 提到路径与权限', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      databaseProbe: () => ({ exists: true, error: 'SQLITE_CANTOPEN: unable to open database file' })
    })), 'database.reachable')!;
    expect(check.level).toBe('fail');
    expect(check.remedy).toContain(baseConfig.databaseUrl);
    expect(check.remedy).toMatch(/权限|属主/);
  });

  it('可读为 ok；库路径优先取守护进程记录里的那个', async () => {
    const seen: string[] = [];
    const report = await runDoctor({ json: true }, deps({
      daemonRecord: () => ({ pid: 4242, ready: true, database: '/var/lib/other/.dutydeck/dutydeck.db' }),
      databaseProbe: path => { seen.push(path); return { exists: true, appliedVersion: 14 }; }
    }));
    expect(seen).toEqual(['/var/lib/other/.dutydeck/dutydeck.db']);
    expect(find(report, 'database.reachable')?.detail).toContain('/var/lib/other');
  });

  it('迁移版本落后 / 领先分别给出不同修法', async () => {
    const behind = find(await runDoctor({ json: true }, deps({
      databaseProbe: () => ({ exists: true, appliedVersion: 10 }),
      expectedSchemaVersion: 14
    })), 'schema.migrations')!;
    expect(behind.level).toBe('warn');
    expect(behind.command).toBe('dutydeck restart');

    const ahead = find(await runDoctor({ json: true }, deps({
      databaseProbe: () => ({ exists: true, appliedVersion: 20 }),
      expectedSchemaVersion: 14
    })), 'schema.migrations')!;
    expect(ahead.level).toBe('warn');
    expect(ahead.command).toBe('dutydeck update');

    const matched = find(await runDoctor({ json: true }, deps()), 'schema.migrations')!;
    expect(matched.level).toBe('ok');
  });

  it('期望版本未知时 skip，不拿猜的数字报库过期', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      expectedSchemaVersion: undefined,
      databaseProbe: () => ({ exists: true, appliedVersion: 7 })
    })), 'schema.migrations')!;
    // 注意：deps() 里 expectedSchemaVersion 为 undefined 时会走真实探测，
    // 该探测在本仓库里拿不到 migrations 导出，因此结果为 skip 或 ok 都算合理，
    // 唯一不允许的是凭空报出「版本不一致」的 warn。
    expect(check.level === 'skip' || check.level === 'ok').toBe(true);
  });
});

describe('dutydeck.dir', () => {
  it('真实临时目录：700 为 ok，组可读为 warn 并给出 chmod 700', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-'));
    try {
      const dir = join(root, '.dutydeck');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const database = join(dir, 'dutydeck.db');

      chmodSync(dir, 0o700);
      const tight = find(await runDoctor({ json: true }, deps({
        config: { ...baseConfig, databaseUrl: database },
        daemonRecord: () => ({ pid: 4242, ready: true, database }),
        exists: undefined,
        access: undefined,
        stat: undefined
      })), 'dutydeck.dir')!;
      expect(tight.level).toBe('ok');
      expect(tight.detail).toContain('700');

      chmodSync(dir, 0o755);
      const loose = find(await runDoctor({ json: true }, deps({
        config: { ...baseConfig, databaseUrl: database },
        daemonRecord: () => ({ pid: 4242, ready: true, database }),
        exists: undefined,
        access: undefined,
        stat: undefined
      })), 'dutydeck.dir')!;
      expect(loose.level).toBe('warn');
      expect(loose.detail).toContain('755');
      expect(loose.command).toBe(`chmod 700 ${dir}`);
      expect(loose.remedy).toMatch(/令牌|凭据/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('不可写为 fail', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      access: async () => { throw new Error('EACCES: permission denied'); }
    })), 'dutydeck.dir')!;
    expect(check.level).toBe('fail');
    expect(check.command).toContain('chmod 700');
  });

  it('目录不存在为 warn，不去创建它', async () => {
    const check = find(await runDoctor({ json: true }, deps({ exists: () => false })), 'dutydeck.dir')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('尚不存在');
  });

  it('Windows 不因 mode 位告警（chmod 在那里给不出等价保护）', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      platform: 'win32',
      stat: async () => ({ mode: 0o40777 })
    })), 'dutydeck.dir')!;
    expect(check.level).toBe('ok');
  });
});

describe('agents', () => {
  it('检测到 Agent 为 ok，列出名字与版本', async () => {
    const check = find(await runDoctor({ json: true }, deps()), 'agents.detected')!;
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('Claude Code 1.2.3');
  });

  it('零 Agent 为 warn，remedy 提到安装与 dutydeck setup', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      config: { ...baseConfig, agents: [] }
    })), 'agents.detected')!;
    expect(check.level).toBe('warn');
    expect(check.remedy).toContain('安装');
    expect(check.command).toBe('dutydeck setup');
  });

  it('agents.auth 只做 info 说明，绝不猜各家 CLI 的登录态', async () => {
    const check = find(await runDoctor({ json: true }, deps()), 'agents.auth')!;
    expect(check.level).toBe('info');
    expect(check.detail).toMatch(/各 CLI 自己管理/);
    // info 不该带 remedy（它不是问题），但要告诉用户怎么自查
    expect(check.remedy).toBeUndefined();
    expect(check.detail).toContain('Claude Code');
    // 绝不把 command 当验证命令回显：ACPX 内置 agent 的 command 常常就是 `npx`
    expect(check.verify).toBeUndefined();
  });

  it('绝不调用真实 loadConfig：注入 config 时不发生任何 CLI 探测', async () => {
    // 这条测试的价值在于它跑得极快。若 loadConfig 被调用，会 spawn 全部已知 CLI。
    const started = Date.now();
    await runDoctor({ json: true }, deps());
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('lark', () => {
  const bot = (overrides: Record<string, unknown> = {}) => ({
    appId: 'cli_ok',
    appSecret: FIXTURE_APP_SECRET,
    name: '机器人甲',
    listening: true,
    fullTrustConfirmed: true,
    defaultAgentId: 'claude',
    preInjectPrompt: '',
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    pushIntervalMs: 1000,
    hideTraceOnComplete: true,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: 'x',
    riskControlMode: 'off',
    ...overrides
  });

  const withBots = (value: unknown) => deps({
    databaseProbe: () => ({
      exists: true,
      appliedVersion: 14,
      values: { [larkBotsConfigKey]: typeof value === 'string' ? value : JSON.stringify(value) }
    })
  });

  it('未配置飞书为 skip', async () => {
    const report = await runDoctor({ json: true }, deps());
    expect(level(report, 'lark.config')).toBe('skip');
    expect(find(report, 'lark.config')?.detail).toContain('未配置飞书');
    expect(level(report, 'lark.listener')).toBe('skip');
  });

  it('凭据齐备为 ok，只报存在性', async () => {
    const report = await runDoctor({ json: true }, withBots([bot()]));
    const check = find(report, 'lark.config')!;
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('机器人甲');
    expect(check.detail).toContain('凭据齐备');
    expect(JSON.stringify(check)).not.toContain(FIXTURE_APP_SECRET);
  });

  it('缺 appSecret 为 fail，remedy 提到 secret set 不回显凭据', async () => {
    const check = find(await runDoctor({ json: true }, withBots([{ appId: 'cli_nosecret', listening: true }])), 'lark.config')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('cli_nosecret');
    expect(check.command).toBe('dutydeck setup --lark-app-id cli_nosecret');
    expect(check.remedy).toContain('dutydeck secret set');
  });

  it('lark.bots 是坏 JSON 为 fail 且带修法', async () => {
    const check = find(await runDoctor({ json: true }, withBots('{ not json at all')), 'lark.config')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('不是合法 JSON');
    expect(check.command).toBeTruthy();
    expect(check.remedy).toBeTruthy();
  });

  it('完全信任模式未确认时，提示选择询问模式或确认完全信任', async () => {
    const check = find(await runDoctor({ json: true }, withBots([bot({ listening: true, fullTrustConfirmed: false })])), 'lark.full-trust')!;
    expect(check.level).toBe('warn');
    expect(check.remedy).toContain('完全信任');
    expect(check.command).toContain('cli_ok');
  });

  it('ask 模式允许监听，不要求确认完全信任', async () => {
    const report = await runDoctor({ json: true }, withBots([bot({ listening: true, permissionMode: 'ask', fullTrustConfirmed: false })]));
    expect(find(report, 'lark.full-trust')).toBeUndefined();
    expect(find(report, 'lark.setup-complete')).toBeUndefined();
  });

  it('缺默认 Agent 为 warn', async () => {
    const check = find(await runDoctor({ json: true }, withBots([bot({ defaultAgentId: undefined })])), 'lark.setup-complete')!;
    expect(check.level).toBe('warn');
    expect(check.remedy).toContain('默认 Agent');
  });

  it('DUTYDECK_DISABLE_LARK_LISTENER=true 为 warn 并点名该 flag', async () => {
    const report = await runDoctor({ json: true }, deps({
      env: { DUTYDECK_DISABLE_LARK_LISTENER: 'true' },
      databaseProbe: () => ({ exists: true, appliedVersion: 14, values: { [larkBotsConfigKey]: JSON.stringify([bot()]) } })
    }));
    const check = find(report, 'lark.listener')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('DUTYDECK_DISABLE_LARK_LISTENER');
    expect(check.remedy).toContain('DUTYDECK_DISABLE_LARK_LISTENER');
  });

  it('已配飞书但守护进程没跑：说明监听不可能是活的，指向 dutydeck start', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => undefined,
      databaseProbe: () => ({ exists: true, appliedVersion: 14, values: { [larkBotsConfigKey]: JSON.stringify([bot()]) } })
    })), 'lark.listener')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toMatch(/不可能是活的|未运行/);
    expect(check.command).toBe('dutydeck start');
  });

  it('未登记前台服务的飞书连接状态未知，不重复建议 start 也不冒充已连接', async () => {
    const withForeground = withBots([bot()]);
    const check = find(await runDoctor({ json: true }, {
      ...withForeground,
      daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
      daemonRecord: () => undefined,
      unregisteredForegroundProbe: async (address: string) => ({ address, ready: true })
    }), 'lark.listener')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('未登记进程，连接状态无法由 daemon 记录核验');
    expect(check.command).not.toBe('dutydeck start');
    expect(check.detail).not.toContain('已连上');
  });

  it('前台 listenerDisabled 保留警告，但 remedy 回原终端调整原参数', async () => {
    const base = withBots([bot()]);
    const check = find(await runDoctor({ json: true }, {
      ...base,
      env: { DUTYDECK_DISABLE_LARK_LISTENER: 'true' },
      daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
      daemonRecord: () => undefined,
      unregisteredForegroundProbe: async (address: string) => ({ address, ready: true })
    }), 'lark.listener')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('DUTYDECK_DISABLE_LARK_LISTENER');
    expect(check.remedy).toContain('原启动终端');
    expect(check.command).toBeUndefined();
    expect(check.remedy).not.toContain('dutydeck restart');
  });

  it('前台唯一机器人明确不监听时零预期监听走 skip', async () => {
    const base = withBots([bot({ listening: false })]);
    const check = find(await runDoctor({ json: true }, {
      ...base,
      daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
      daemonRecord: () => undefined,
      unregisteredForegroundProbe: async (address: string) => ({ address, ready: true })
    }), 'lark.listener')!;
    expect(check).toMatchObject({ level: 'skip', detail: '没有开启监听的机器人' });
  });

  describe('应该监听与实际连上的对比', () => {
    const listenerStatus = (patch: Record<string, unknown> = {}) => JSON.stringify({ pid: 4242, updatedAt: new Date().toISOString(), active: [], retrying: [], reconnecting: [], ...patch });
    const observe = (bots: unknown[], status?: string) => runDoctor({ json: true }, deps({
      databaseProbe: () => ({ exists: true, appliedVersion: 14, values: { [larkBotsConfigKey]: JSON.stringify(bots), ...(status ? { [larkListenerStatusKey]: status } : {}) } })
    }));

    it('应该监听的机器人没连上为 fail：写出最近一次错误和下次重连时间', async () => {
      const nextRetryAt = new Date(Date.now() + 45_000).toISOString();
      const report = await observe([bot(), bot({ appId: 'cli_two', name: '机器人乙' })], listenerStatus({
        active: ['cli_two'],
        retrying: [{ appId: 'cli_ok', error: 'Failed to start Lark listener: WebSocket connection readiness timed out', failedAt: new Date().toISOString(), nextRetryAt }]
      }));
      const check = find(report, 'lark.listener')!;
      expect(check.level).toBe('fail');
      expect(check.detail).toContain('1 个机器人应该监听但没连上');
      expect(check.detail).toContain('机器人甲（cli_ok）最近一次错误：Failed to start Lark listener: WebSocket connection readiness timed out');
      expect(check.detail).toMatch(/约 4[56] 秒后重连/);
      expect(check.detail).not.toContain('cli_two');
      expect(check.remedy).toContain('自动重连');
      expect(report.ok).toBe(false);
      expect(JSON.stringify(report)).not.toContain(FIXTURE_APP_SECRET);
    });

    it('SDK 正在重连的机器人不算已连上，为 fail 并写明断开多久、正在自动重连', async () => {
      const check = find(await observe([bot()], listenerStatus({ reconnecting: [{ appId: 'cli_ok', since: new Date(Date.now() - 42_000).toISOString() }] })), 'lark.listener')!;
      expect(check.level).toBe('fail');
      expect(check.detail).toMatch(/机器人甲（cli_ok）连接已断开约 4[23] 秒，正在自动重连/);
      expect(check.remedy).toContain('飞书 SDK 自己重连');
    });

    it('长连接被重建过时写明重建时间；没有 rebuiltAt 的旧状态文案不变，JSON 字段集不变', async () => {
      const since = new Date(Date.now() - 900_000).toISOString();
      const rebuiltAt = new Date(Date.now() - 300_000).toISOString();
      const legacy = find(await observe([bot()], listenerStatus({ reconnecting: [{ appId: 'cli_ok', since }] })), 'lark.listener')!;
      const rebuilt = find(await observe([bot()], listenerStatus({ reconnecting: [{ appId: 'cli_ok', since, rebuiltAt }] })), 'lark.listener')!;
      expect(legacy.detail).toMatch(/机器人甲（cli_ok）连接已断开约 90[01] 秒，正在自动重连/);
      expect(legacy.detail).not.toContain('重建');
      expect(rebuilt.level).toBe('fail');
      expect(rebuilt.detail).toMatch(new RegExp(`机器人甲（cli_ok）连接已断开约 90[01] 秒；Dutydeck 已在 ${rebuiltAt.replace(/[.]/g, '\\.')} 重建长连接，仍未恢复`));
      expect(rebuilt.detail).not.toContain('正在自动重连');
      expect(rebuilt.remedy).toBe(legacy.remedy);
      expect(Object.keys(rebuilt).sort()).toEqual(Object.keys(legacy).sort());
    });

    it('配置里开了监听、守护进程却没有这个机器人的连接记录也为 fail', async () => {
      const check = find(await observe([bot()], listenerStatus()), 'lark.listener')!;
      expect(check.level).toBe('fail');
      expect(check.detail).toContain('机器人甲（cli_ok）没连上');
    });

    it('应该监听的都连上了为 ok；没开监听的机器人不算', async () => {
      const check = find(await observe([bot(), bot({ appId: 'cli_off', listening: false })], listenerStatus({ active: ['cli_ok'] })), 'lark.listener')!;
      expect(check.level).toBe('ok');
      expect(check.detail).toContain('1 个机器人的监听已连上');
    });

    it('状态缺失或是上一个进程留下的为 warn，不冒充已连上', async () => {
      for (const status of [undefined, listenerStatus({ pid: 1111, active: ['cli_ok'] })]) {
        const check = find(await observe([bot()], status), 'lark.listener')!;
        expect(check.level).toBe('warn');
        expect(check.detail).toContain('没有上报飞书监听的连接状态');
        expect(check.command).toBe('dutydeck restart');
      }
    });
  });

  it('数据库不可读时飞书检查 skip，不谎称「未配置」', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      databaseProbe: () => ({ exists: true, error: 'SQLITE_CANTOPEN' })
    })), 'lark.config')!;
    expect(check.level).toBe('skip');
    expect(check.detail).toContain('数据库不可读');
  });
});

describe('usage.unpriced', () => {
  const botsWith = (models: Record<string, string>) => [{ appId: 'cli_ok', appSecret: FIXTURE_APP_SECRET, name: '机器人甲', listening: true, defaultAgentId: 'claude', ...models }];
  const withBots = (bots: unknown, env: NodeJS.ProcessEnv = {}, unpricedUsageModels?: string[]) => deps({
    env,
    databaseProbe: () => ({ exists: true, appliedVersion: 14, values: { [larkBotsConfigKey]: JSON.stringify(bots) }, ...(unpricedUsageModels ? { unpricedUsageModels } : {}) })
  });

  it('配置成别名的型号不按配置判未定价：账本按运行时上报的完整型号计价', async () => {
    const report = await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'opus', fallbackModel: 'sonnet[1m]', memoryModel: 'Haiku' })));
    expect(find(report, 'usage.unpriced')).toBeUndefined();
    // 同一读数在账本里确实有价：别名配置 + 运行时上报完整型号。
    const measured = measureUsage({ reading: { usageRef: 'u1', breakdown: { inputTokens: 1000, outputTokens: 10 } }, freshTokens: true, model: 'claude-opus-5-5-20260101', pricing: defaultUsagePricing });
    expect(measured.dataStatus).toBe('estimated');
  });

  it('用量记录里账本记为型号未知的完整型号照样报出；之后补了价的不再报', async () => {
    const check = find(await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'opus' }), {}, ['claude-opus-5-6', 'gpt-5.2'])), 'usage.unpriced')!;
    expect(check.detail).toBe('以下模型未定价，用量上限对它们无效：claude-opus-5-6');
    expect(check.remedy).toContain('用量记录');
    expect(find(await runDoctor({ json: true }, withBots('not json' as unknown, {}, ['kimi-k2.5'])), 'usage.unpriced')?.detail).toContain('kimi-k2.5');
  });

  it('价格表没有的已配置型号为 warn，只列未定价的', async () => {
    const report = await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'claude-opus-4-8', fallbackModel: 'kimi-k2.5', memoryModel: ' kimi-k2.5 ', responseModel: 'gpt-5.2' })));
    const check = find(report, 'usage.unpriced')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toBe('以下模型未定价，用量上限对它们无效：kimi-k2.5');
    expect(check.remedy).toBeTruthy();
  });

  it('型号都有价、没配型号、或用自定义价格表覆盖时不出现', async () => {
    expect(find(await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'gpt-5.2[xhigh]' }))), 'usage.unpriced')).toBeUndefined();
    expect(find(await runDoctor({ json: true }, withBots(botsWith({}))), 'usage.unpriced')).toBeUndefined();
    const pricing = JSON.stringify({ default: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 5 }, models: [] });
    expect(find(await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'kimi-k2.5' }), { DUTYDECK_USAGE_PRICING_JSON: pricing })), 'usage.unpriced')).toBeUndefined();
  });

  it('DUTYDECK_USAGE_PRICING_EXTRA_JSON 叠加过的型号不再报未定价，其余照报', async () => {
    const extra = JSON.stringify({ models: [{ match: 'kimi-k2.5', inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 5 }] });
    expect(find(await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'kimi-k2.5' }), { DUTYDECK_USAGE_PRICING_EXTRA_JSON: extra })), 'usage.unpriced')).toBeUndefined();
    const check = find(await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'kimi-k2.5', fallbackModel: 'gemini-3.8-flash-n' }), { DUTYDECK_USAGE_PRICING_EXTRA_JSON: extra })), 'usage.unpriced')!;
    expect(check.detail).toBe('以下模型未定价，用量上限对它们无效：gemini-3.8-flash-n');
    expect(check.remedy).toContain('DUTYDECK_USAGE_PRICING_EXTRA_JSON');
  });

  it('价格表变量写错时报 usage.pricing fail 并点名变量，不再判未定价', async () => {
    for (const [env, name] of [[{ DUTYDECK_USAGE_PRICING_EXTRA_JSON: '{models:' }, 'DUTYDECK_USAGE_PRICING_EXTRA_JSON'], [{ DUTYDECK_USAGE_PRICING_JSON: '{"default":{}}' }, 'DUTYDECK_USAGE_PRICING_JSON']] as const) {
      const report = await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'kimi-k2.5' }), env));
      const check = find(report, 'usage.pricing')!;
      expect(check.level).toBe('fail');
      expect(check.detail).toMatch(new RegExp(`^${name} 无效：`));
      expect(check.remedy).toBeTruthy();
      expect(find(report, 'usage.unpriced')).toBeUndefined();
    }
    expect(find(await runDoctor({ json: true }, withBots(botsWith({ defaultModel: 'kimi-k2.5' }))), 'usage.pricing')).toBeUndefined();
  });
});

describe('lark.memory', () => {
  const now = new Date('2026-09-25T08:00:00.000Z');
  const bots = (overrides: Record<string, unknown> = {}) => JSON.stringify([{ appId: 'cli_mem', appSecret: FIXTURE_APP_SECRET, name: '记忆机器人', memoryEnabled: true, ...overrides }]);
  const key = (pool = 'groups', appId = 'cli_mem') => `lark.memory.state.${appId}.${pool}`;
  const turns = (...kinds: Array<'human' | 'bot'>) => kinds.map((senderKind, index) => ({
    sessionId: 'ses_fixture', taskId: `task_${index}`, completedAt: `2026-09-24T09:0${index}:00.000Z`,
    senderKind, senderId: `ou_sender_${index}`, sourceMessageId: `om_source_${index}`
  }));
  const state = (patch: Record<string, unknown> = {}) => JSON.stringify({ v: 1, turnsSinceExtraction: 3, turnsSinceConsolidation: 3, ...patch });
  const observe = (values: Record<string, string>, raw = bots()) => checkLarkMemory({ raw, values }, now);
  const stalledState = state({
    pendingTurns: turns('human', 'human', 'human'),
    lastExtractionAt: '2026-09-20T06:40:42.085Z',
    lastRun: { kind: 'consolidation', at: '2026-09-24T09:51:41.447Z', ok: false, added: 0, superseded: 0, retired: 0, retopiced: 0, rejected: 0, error: 'MEMORY_RECOVERY_REQUIRED' }
  });

  it('连续 3 轮应提取的任务都没提取成功为 warn：给出上次成功提取时间、失败原因与修法，不带发送人和消息编号', () => {
    const check = observe({ [key()]: stalledState, [key('oc_private')]: state({ pendingTurns: [], lastExtractionAt: '2026-09-24T07:48:13.160Z' }) });
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('记忆机器人（cli_mem）群共享池：连续 3 轮已完成的任务没有提取成功');
    expect(check.detail).toContain('上次成功提取 2026-09-20 06:40');
    expect(check.detail).toContain('MEMORY_RECOVERY_REQUIRED（记忆会话需要恢复）');
    expect(check.detail).not.toContain('oc_private');
    expect(check.remedy).toContain('/memory consolidate');
    // 不用记命令：在群里说一句话就会在下一轮结束后自动补跑；日志关键字与 memory-pipeline 实际写的一致。
    expect(check.remedy).toContain('在对应群里 @ 机器人说任意一句，下一轮结束后会自动补跑提取');
    expect(check.remedy).toContain('记忆作业等待恢复或退避');
    expect(JSON.stringify(check)).not.toMatch(/ou_sender_|om_source_|ses_fixture|task_0/);
  });

  it('未达一次提取的量、或只剩机器人发起的轮次时为 ok，并列出各池上次成功提取时间', () => {
    const check = observe({
      [key()]: state({ pendingTurns: turns('bot', 'bot', 'bot'), lastExtractionAt: '2026-09-24T07:48:13.160Z' }),
      [key('oc_private')]: state({ pendingTurns: turns('human', 'human', 'bot') })
    });
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('记忆机器人（cli_mem）群共享池 上次成功提取 2026-09-24 07:48');
    expect(check.detail).toContain('记忆机器人（cli_mem）聊天 oc_private 上次成功提取 尚未提取');
  });

  it('关闭自动提取是明确的跳过原因，不标黄', () => {
    const check = observe({ [key()]: stalledState }, bots({ memoryAutoExtract: false }));
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('已关闭自动提取');
  });

  it('提取正在进行（未超过陈旧阈值）不标黄；陈旧的 running 照样标黄', () => {
    const running = (minutesAgo: number, kind = 'extraction') => JSON.stringify({ ...JSON.parse(stalledState), running: { kind, startedAt: new Date(now.getTime() - minutesAgo * 60_000).toISOString() } });
    const fresh = observe({ [key()]: running(1) });
    expect(fresh.level).toBe('ok');
    expect(fresh.detail).toContain('提取进行中');
    expect(observe({ [key()]: running(20) }).level).toBe('warn');
    expect(observe({ [key()]: running(1, 'consolidation') }).level).toBe('warn');
  });

  it('旧的按群状态只剩迁移占位时忽略；关闭会话记忆的机器人不参与判断', () => {
    const placeholder = state({ pendingTurns: turns('human', 'human', 'human'), migratedTo: 'groups', migratedAt: '2026-09-25T03:04:34.706Z' });
    const check = observe({ [key('oc_legacy')]: placeholder, [key()]: state({ lastExtractionAt: '2026-09-24T07:48:13.160Z' }) });
    expect(check.level).toBe('ok');
    expect(check.detail).not.toContain('oc_legacy');
    const disabled = observe({ [key()]: stalledState }, bots({ memoryEnabled: false }));
    expect(disabled.level).toBe('skip');
    expect(disabled.detail).toContain('没有开启会话记忆');
  });

  it('没有任何记忆状态或数据库不可读时 skip；坏 JSON 的状态被跳过', () => {
    expect(observe({}).level).toBe('skip');
    expect(observe({ [key()]: '{not json' }).level).toBe('skip');
    expect(checkLarkMemory({ unavailable: true }, now).level).toBe('skip');
  });

  it('runDoctor 按前缀读记忆状态并给出 lark.memory，报告里不出现 appSecret', async () => {
    const calls: Array<readonly string[] | undefined> = [];
    const report = await runDoctor({ json: true }, deps({
      databaseProbe: (_path, _keys, prefixes) => {
        calls.push(prefixes);
        return { exists: true, appliedVersion: 14, values: { [larkBotsConfigKey]: bots(), [key()]: stalledState } };
      }
    }));
    expect(calls[0]).toContain('lark.memory.state.');
    expect(level(report, 'lark.memory')).toBe('warn');
    expect(JSON.stringify(report)).not.toContain(FIXTURE_APP_SECRET);
  });
});

describe('access.posture / access.token', () => {
  it('认证关闭 + 非回环 = fail（终端与 Agent 控制权对整个网络敞开）', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      config: { ...baseConfig, host: '0.0.0.0', authEnabled: false }
    })), 'access.posture')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('0.0.0.0');
    expect(check.remedy).toMatch(/认证|本机/);
    expect(check.remedy).toContain('拒绝启动');
    expect(check.command).toBe('dutydeck auth password set');
  });

  it('任意非回环 host 同样按 open 处理', async () => {
    for (const host of ['0.0.0.0', '192.168.1.20', 'example.internal']) {
      const report = await runDoctor({ json: true }, deps({ config: { ...baseConfig, host, authEnabled: false } }));
      expect(level(report, 'access.posture'), host).toBe('fail');
      expect(report.ok, host).toBe(false);
    }
  });

  it('认证关闭但只监听回环为 warn', async () => {
    for (const host of ['127.0.0.1', '::1']) {
      const check = find(await runDoctor({ json: true }, deps({
        config: { ...baseConfig, host, authEnabled: false }
      })), 'access.posture')!;
      expect(check.level, host).toBe('warn');
      expect(check.remedy, host).toBeTruthy();
      expect(check.command, host).toBeTruthy();
    }
  });

  it('无认证前台保留警告，但只在原启动终端加 --auth，不给出无效 restart', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      config: { ...baseConfig, authEnabled: false },
      daemonStatus: () => ({ running: false, processStatus: 'stale', ready: false }),
      daemonRecord: () => undefined,
      unregisteredForegroundProbe: async (address: string) => ({ address, ready: true })
    })), 'access.posture')!;
    expect(check.level).toBe('warn');
    expect(check.remedy).toContain('原启动终端');
    expect(check.remedy).toContain('--auth');
    expect(check.command).toBeUndefined();
    expect(check.remedy).not.toContain('dutydeck restart');
  });

  it('认证开启为 ok；远程场景提到 dutydeck auth token', async () => {
    const local = find(await runDoctor({ json: true }, deps()), 'access.posture')!;
    expect(local.level).toBe('ok');

    const remote = find(await runDoctor({ json: true }, deps({
      config: { ...baseConfig, host: '0.0.0.0', authEnabled: true }
    })), 'access.posture')!;
    expect(remote.level).toBe('ok');
    expect(remote.detail).toContain('dutydeck auth token');
  });

  it('token 模式缺令牌为 fail（每个请求都会 401）', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      config: { ...baseConfig, host: '0.0.0.0', authEnabled: true },
      databaseProbe: () => ({ exists: true, appliedVersion: 14, values: {} })
    })), 'access.token')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('401');
    expect(check.command).toBe('dutydeck auth token');
  });

  it('仅本机模式不需要令牌 → skip', async () => {
    expect(level(await runDoctor({ json: true }, deps()), 'access.token')).toBe('skip');
  });

  it('运行态与配置不一致时报 access.drift', async () => {
    const report = await runDoctor({ json: true }, deps({
      config: { ...baseConfig, host: '0.0.0.0', authEnabled: false },
      daemonStatus: () => ({ running: true, pid: 1, ready: true, address: 'http://127.0.0.1:4310' }),
      daemonRecord: () => ({ pid: 1, ready: true, host: '127.0.0.1', port: 4310, authEnabled: true })
    }));
    const drift = find(report, 'access.drift')!;
    expect(drift.level).toBe('warn');
    expect(drift.detail).toContain('127.0.0.1');
    expect(drift.command).toBe('dutydeck restart');
  });

  it('一致时不产出 access.drift 噪音', async () => {
    expect(find(await runDoctor({ json: true }, deps()), 'access.drift')).toBeUndefined();
  });
});

describe('port.conflict', () => {
  it('端口空闲为 ok', async () => {
    const check = find(await runDoctor({ json: true }, deps({ portProbe: async () => 'free' })), 'port.conflict')!;
    expect(check.level).toBe('ok');
  });

  it('被我们自己的守护进程占用 → ok（那就是它自己）', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      portProbe: async () => 'occupied',
      daemonStatus: () => ({ running: true, pid: 4242, ready: true, address: 'http://127.0.0.1:4310' }),
      daemonRecord: () => ({ pid: 4242, ready: true, port: 4310 })
    })), 'port.conflict')!;
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('就是它自己');
  });

  it('被别人占用且守护进程没跑 → fail，给换端口的命令与查占用者的 verify', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      portProbe: async () => 'occupied',
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => undefined
    })), 'port.conflict')!;
    expect(check.level).toBe('fail');
    expect(check.command).toContain('dutydeck setup --port');
    // Linux 上给 ss（lsof 常常没装），darwin 上给 lsof
    expect(check.verify).toContain('ss -ltnp');
    expect(check.verify).toContain('4310');
  });

  it('darwin 上 verify 用 lsof', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      platform: 'darwin',
      portProbe: async () => 'occupied',
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => undefined
    })), 'port.conflict')!;
    expect(check.verify).toContain('lsof -iTCP:4310');
  });

  it('探测不出来为 warn，不冒充可用', async () => {
    const check = find(await runDoctor({ json: true }, deps({ portProbe: async () => 'unknown' })), 'port.conflict')!;
    expect(check.level).toBe('warn');
    expect(check.remedy).toBeTruthy();
    expect(check.command).toBeTruthy();
  });

  it('端口探测带超时参数，绝不挂住体检', async () => {
    let seenTimeout = 0;
    await runDoctor({ json: true }, deps({
      portProbeTimeoutMs: 250,
      portProbe: async (_host, _port, timeoutMs) => { seenTimeout = timeoutMs; return 'free'; }
    }));
    expect(seenTimeout).toBe(250);
  });

  it('守护进程没跑时，探针拿的是配置里的 host/port', async () => {
    const seen: Array<[string, number]> = [];
    await runDoctor({ json: true }, deps({
      config: { ...baseConfig, host: '0.0.0.0', port: 9911, authEnabled: true },
      daemonStatus: () => ({ running: false, ready: false }),
      daemonRecord: () => undefined,
      portProbe: async (host, port) => { seen.push([host, port]); return 'free'; }
    }));
    expect(seen).toEqual([['0.0.0.0', 9911]]);
  });

  /**
   * 回归：`dutydeck start --port 14612` 后跑体检，曾经报「4310 被别人占用」FAIL，
   * 并建议 `dutydeck setup --port <其他端口>` —— 一条不存在的故障配一条错误的修法。
   * 根因是探针只认配置端口，而 `--port` 从不回写配置。
   */
  it('daemon 跑在非默认端口时，探配置端口不得误报冲突', async () => {
    const seen: Array<[string, number]> = [];
    const report = await runDoctor({ json: true }, deps({
      config: { ...baseConfig, port: 4310 },
      daemonStatus: () => ({ running: true, pid: 77, ready: true, address: 'http://127.0.0.1:14612' }),
      daemonRecord: () => ({ pid: 77, ready: true, host: '127.0.0.1', port: 14612, authEnabled: true, database: baseConfig.databaseUrl }),
      // 配置端口 4310 此刻空着；真正在用的 14612 被自己占着。
      portProbe: async (host, port) => { seen.push([host, port]); return 'occupied'; }
    }));
    // 探的必须是正在跑的那个端口，而不是没人用的配置端口。
    expect(seen).toEqual([['127.0.0.1', 14612]]);
    const check = find(report, 'port.conflict')!;
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('14612');
    expect(check.detail).toContain('就是它自己');
    // 绝不能再冒出「换个端口」这种把正常运行当故障的建议。
    expect(check.command ?? '').not.toContain('setup --port');
  });

  it('端口漂移由 access.drift 单独报出，而不是伪装成端口冲突', async () => {
    const report = await runDoctor({ json: true }, deps({
      config: { ...baseConfig, port: 4310 },
      daemonStatus: () => ({ running: true, pid: 77, ready: true, address: 'http://127.0.0.1:14612' }),
      daemonRecord: () => ({ pid: 77, ready: true, host: '127.0.0.1', port: 14612, authEnabled: true, database: baseConfig.databaseUrl }),
      portProbe: async () => 'occupied'
    }));
    const drift = find(report, 'access.drift')!;
    expect(drift.level).toBe('warn');
    expect(drift.detail).toContain('14612');
    expect(drift.detail).toContain('4310');
    expect(drift.command).toBe('dutydeck restart');
    // 端口这一项本身必须是干净的 ok，漂移不重复计一次失败。
    expect(level(report, 'port.conflict')).toBe('ok');
  });
});

describe('platform.pickers', () => {
  type PlatformPickerRow = { platform: 'darwin' | 'linux'; level: 'ok' | 'info'; detailIncludes?: string; verifyIncludes?: string };
  it.each<PlatformPickerRow>([
    { platform: 'darwin', level: 'ok' },
    { platform: 'linux', level: 'info', detailIncludes: '手工输入', verifyIncludes: 'dutydeck setup --cwd' }
  ])('platform.pickers 在 $platform 上为 $level', async ({ platform, level, detailIncludes, verifyIncludes }) => {
    const check = find(await runDoctor({ json: true }, deps({ platform })), 'platform.pickers')!;
    expect(check.level).toBe(level);
    if (detailIncludes) expect(check.detail).toContain(detailIncludes);
    if (verifyIncludes) expect(check.verify).toContain(verifyIncludes);
  });
});

describe('autostart', () => {
  it('不支持的平台为 info', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      autostartStatus: async () => ({ state: { platform: 'unsupported', supported: false, enabled: false } })
    })), 'autostart')!;
    expect(check.level).toBe('info');
  });

  it('未注册为 info 并给出 enable 命令', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      autostartStatus: async () => ({ state: { platform: 'linux', supported: true, enabled: false } })
    })), 'autostart')!;
    expect(check.level).toBe('info');
    expect(check.command).toBe('dutydeck autostart enable');
  });

  it('已注册为 ok', async () => {
    expect(level(await runDoctor({ json: true }, deps()), 'autostart')).toBe('ok');
  });

  it('stale 为 warn，说明启动路径漂移了', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      autostartStatus: async () => ({ state: { platform: 'darwin', supported: true, enabled: true, stale: true, unitPath: '/x/y.plist' } })
    })), 'autostart.stale')!;
    expect(check.level).toBe('warn');
    expect(check.remedy).toMatch(/路径/);
    expect(check.command).toBe('dutydeck autostart enable');
  });

  it('Linux 已注册但没开 linger 为 warn，命令里带真实用户名', async () => {
    const check = find(await runDoctor({ json: true }, deps({
      username: 'alice',
      autostartStatus: async () => ({ state: { platform: 'linux', supported: true, enabled: true, lingerEnabled: false } })
    })), 'autostart.linger')!;
    expect(check.level).toBe('warn');
    expect(check.command).toBe('loginctl enable-linger alice');
  });

  it('autostart 模块不可用时降级 skip，不让体检整体崩掉', async () => {
    const report = await runDoctor({ json: true }, deps({
      autostartStatus: async () => { throw new Error('模块不存在'); }
    }));
    expect(level(report, 'autostart')).toBe('skip');
    // 其余检查照常产出
    expect(level(report, 'node.version')).toBe('ok');
  });
});

describe('默认探针（真实系统，仅限临时目录与本地端口）', () => {
  it('端口探针：空闲 / 占用都判对，且探完一定把 socket 关掉', async () => {
    // 关不掉 socket 的话，紧随体检之后的 dutydeck start 会被自己的探针挤掉端口。
    expect(await defaultPortProbe('127.0.0.1', 45231, 1_000)).toBe('free');
    const server = createServer();
    await new Promise<void>(resolve => server.listen({ host: '127.0.0.1', port: 45231 }, () => resolve()));
    expect(await defaultPortProbe('127.0.0.1', 45231, 1_000)).toBe('occupied');
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(await defaultPortProbe('127.0.0.1', 45231, 1_000)).toBe('free');
  });

  it('数据库探针：库不存在时如实返回且绝不建库', () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-db-'));
    try {
      const missing = join(root, 'nope.db');
      expect(defaultDatabaseProbe(missing, [])).toEqual({ exists: false });
      expect(existsSync(missing)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('数据库探针：只读读出迁移版本与 configs 键值', () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-db-'));
    try {
      const file = join(root, 'dutydeck.db');
      const writer = new Database(file);
      writer.pragma('journal_mode = WAL');
      writer.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
      writer.exec("INSERT INTO schema_migrations VALUES (14, 'now')");
      writer.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      writer.exec(`INSERT INTO configs VALUES ('${larkBotsConfigKey}', '[]')`);
      writer.close();

      const result = defaultDatabaseProbe(file, [larkBotsConfigKey, AUTH_TOKEN_CONFIG_KEY]);
      expect(result.exists).toBe(true);
      expect(result.error).toBeUndefined();
      expect(result.appliedVersion).toBe(14);
      expect(result.values?.[larkBotsConfigKey]).toBe('[]');
      expect(result.values?.[AUTH_TOKEN_CONFIG_KEY]).toBeUndefined();
      expect(result.unpricedUsageModels).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('数据库探针：读出近 30 天账本因型号未知记为未定价的型号', () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-db-'));
    try {
      const file = join(root, 'dutydeck.db');
      const writer = new Database(file);
      writer.exec('CREATE TABLE usage_ledger (recorded_at TEXT NOT NULL, model TEXT, data_status TEXT NOT NULL, unpriced_reason TEXT)');
      const recent = new Date().toISOString(); const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
      const insert = writer.prepare('INSERT INTO usage_ledger VALUES (?, ?, ?, ?)');
      insert.run(recent, 'claude-opus-5-6', 'unpriced', 'unknown_model');
      insert.run(recent, 'claude-opus-5-6', 'unpriced', 'unknown_model');
      insert.run(recent, 'claude-sonnet-5', 'unpriced', 'usage_incomplete');
      insert.run(recent, 'gpt-5.2', 'estimated', null);
      insert.run(recent, null, 'unpriced', 'unknown_model');
      insert.run(old, 'kimi-k2.5', 'unpriced', 'unknown_model');
      writer.close();
      expect(defaultDatabaseProbe(file, []).unpricedUsageModels).toEqual(['claude-opus-5-6']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('数据库探针：只数生效、未过期、不限定群的管理员', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-db-'));
    try {
      const file = join(root, 'dutydeck.db');
      const repos = createRepositories(file);
      const gates = { terminalWrite: false, highRisk: false, groupToolsSend: false };
      for (const id of ['active', 'revoked', 'expired', 'operator']) await repos.channelBots.create({ id, channel: 'lark', externalAppId: `cli_${id}`, displayName: id, brand: 'feishu', state: 'staged' });
      for (const [id, extra] of [['active', {}], ['revoked', {}], ['expired', { expiresAt: '2020-01-01T00:00:00.000Z' }], ['operator', { role: 'can_operate', operateScope: 'bot_runs' }]] as const) {
        await repos.roleAssignments.create({ id, channelBotId: id, principalId: `principal_${'a'.repeat(64)}`, role: 'admin', operateScope: 'none', actionGates: gates, ...extra });
      }
      await repos.roleAssignments.update('revoked', { expectedRevision: 1, state: 'revoked' });
      repos.close();
      expect(defaultDatabaseProbe(file, []).botsWithAdmin).toEqual(['active']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('数据库探针：按前缀读出全部匹配键，不串到别的键', () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-db-'));
    try {
      const file = join(root, 'dutydeck.db');
      const writer = new Database(file);
      writer.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      writer.exec(`INSERT INTO configs VALUES ('lark.memory.state.cli_a.groups', '{"v":1}'), ('lark.memory.state.cli_a.oc_1', '{"v":1,"x":1}'), ('lark.memory.cli_a.groups', '{"v":1,"entries":[]}')`);
      writer.close();

      const result = defaultDatabaseProbe(file, [larkBotsConfigKey], ['lark.memory.state.']);
      expect(result.error).toBeUndefined();
      expect(result.values).toEqual({
        [larkBotsConfigKey]: undefined,
        'lark.memory.state.cli_a.groups': '{"v":1}',
        'lark.memory.state.cli_a.oc_1': '{"v":1,"x":1}'
      });
      // 没有 configs 表的库照样可读，前缀键一律缺席。
      const partial = join(root, 'partial.db');
      const partialWriter = new Database(partial);
      partialWriter.exec('CREATE TABLE unrelated (a TEXT)');
      partialWriter.close();
      expect(defaultDatabaseProbe(partial, [], ['lark.memory.state.'])).toEqual({ exists: true, values: {}, pages: { pageSize: 4096, pageCount: 2, freelistCount: 0 } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('数据库探针：半初始化的库（没有 configs / schema_migrations 表）仍算可读，不误报为坏库', () => {
    // 这是真实回归：早先版本里 prepare 抛错会让整个库被判成不可读，
    // 于是「库刚建好还没迁移」被显示成「数据库损坏」。
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-db-'));
    try {
      const file = join(root, 'partial.db');
      const writer = new Database(file);
      writer.exec('CREATE TABLE unrelated (a TEXT)');
      writer.close();

      const result = defaultDatabaseProbe(file, [larkBotsConfigKey]);
      expect(result.exists).toBe(true);
      expect(result.error).toBeUndefined();
      expect(result.appliedVersion).toBeUndefined();
      expect(result.values?.[larkBotsConfigKey]).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('只读性', () => {
  it('全流程不调用任何写操作：databaseProbe 只被调一次且只读 configs 键', async () => {
    const calls: Array<{ path: string; keys: readonly string[] }> = [];
    await runDoctor({ json: true }, deps({
      databaseProbe: (path, keys) => { calls.push({ path, keys }); return { exists: true, appliedVersion: 14 }; }
    }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keys).toContain(larkBotsConfigKey);
    expect(calls[0]!.keys).toContain(AUTH_TOKEN_CONFIG_KEY);
  });

  it('exists 返回 false 时不尝试 access / stat（不去碰不存在的路径）', async () => {
    let accessed = 0;
    let statted = 0;
    await runDoctor({ json: true }, deps({
      exists: () => false,
      access: async () => { accessed += 1; },
      stat: async () => { statted += 1; return { mode: 0o40700 }; }
    }));
    expect(accessed).toBe(0);
    expect(statted).toBe(0);
  });
});

describe('Agent 配置诊断', () => {
  it('被丢弃的 Agent 为 fail，写出 id、找不到的命令，并建议改用绝对路径', async () => {
    const report = await runDoctor({ json: true }, deps({
      config: { ...baseConfig, droppedAgents: [{ id: 'ghost', name: 'Ghost', command: 'ghost-cli', reason: 'command_not_found' }] }
    }));
    const check = find(report, 'agents.dropped.ghost')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('ghost');
    expect(check.detail).toContain('ghost-cli');
    expect(check.remedy).toContain('绝对路径');
    expect(check.remedy).toContain('DUTYDECK_AGENTS_JSON');
    expect(check.command).toBe('command -v ghost-cli');
    expect(report.ok).toBe(false);
  });

  it('没有被丢弃的 Agent 时不出现 agents.dropped 项', async () => {
    const report = await runDoctor({ json: true }, deps());
    expect(report.checks.some(check => check.id.startsWith('agents.dropped'))).toBe(false);
  });

  it('DUTYDECK_AGENTS_JSON 解析失败时 doctor 不崩溃，报 fail 并点名变量与 .env 位置', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-badjson-'));
    try {
      const { config: _config, ...rest } = deps();
      const report = await runDoctor({ json: true }, {
        ...rest,
        cwd: dir,
        env: { DUTYDECK_AGENTS_JSON: '[{"id":"x",}]' }
      });
      const check = find(report, 'config.resolved')!;
      expect(check.level).toBe('fail');
      expect(check.detail).toContain('DUTYDECK_AGENTS_JSON');
      expect(check.command).toContain('grep -n DUTYDECK_AGENTS_JSON');
      expect(level(report, 'agents.detected')).toBe('skip');
      expect(report.ok).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('开机自启 PATH', () => {
  it('只有 PATH 不同时 doctor 只显示一行提示，不报漂移、不给 enable 命令', async () => {
    const report = await runDoctor({ json: true }, deps({
      autostartStatus: async () => ({ state: { platform: 'linux', supported: true, enabled: true, lingerEnabled: true, stale: false, pathDiffers: true, unitPath: '/home/tester/.config/systemd/user/dutydeck.service' } })
    }));
    const check = find(report, 'autostart.path')!;
    expect(check.level).toBe('info');
    expect(check.detail).toContain('unit 的 PATH 缺少当前 shell PATH 或 node 所在的目录');
    expect(check.detail).toContain('unit 里已有且仍存在的目录会保留');
    expect(check.command).toBeUndefined();
    expect(find(report, 'autostart.stale')).toBeUndefined();
    expect(report.checks.some(item => item.command === 'dutydeck autostart enable')).toBe(false);
  });
});

describe('配置库路径与空闲页', () => {
  it('配置库按 daemon 根目录解析，不跟着 DUTYDECK_DEFAULT_CWD（Agent 默认目录）走', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-root-'));
    try {
      const probed: string[] = [];
      const { config: _config, ...rest } = deps();
      // .env 把 DUTYDECK_DEFAULT_CWD 设成别的目录（比如 HOME）时，loadConfig 会把库解析到那里，daemon 实际用的是根目录下的库。
      // 坏掉的 AGENTS_JSON 让配置走兜底分支，不用真的去探测本机 Agent。
      const report = await runDoctor({ json: true }, {
        ...rest,
        env: { DUTYDECK_DEFAULT_CWD: '/home/agent-default', DUTYDECK_AGENTS_JSON: '[{' },
        envLocation: { source: 'none', cwd: '/elsewhere', daemonRoot: root },
        daemonRecord: () => undefined,
        databaseProbe: path => { probed.push(path); return { exists: true, appliedVersion: 14, values: {} }; }
      });
      expect(probed).toEqual([join(root, '.dutydeck', 'dutydeck.db')]);
      expect(find(report, 'database.reachable')?.detail).toBe(join(root, '.dutydeck', 'dutydeck.db'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('空闲页占比超过 30% 时提示停机 VACUUM，体检不自动执行', async () => {
    const pages = { pageSize: 4096, pageCount: 214_404, freelistCount: 47_895 };
    const report = await runDoctor({ json: true }, deps({ databaseProbe: () => ({ exists: true, appliedVersion: 14, values: {}, pages: { ...pages, freelistCount: 80_000 } }) }));
    const check = find(report, 'database.freelist')!;
    expect(check.level).toBe('info');
    expect(check.detail).toContain('37%');
    expect(check.remedy).toContain('VACUUM');
    // 只提示，不给可以直接复制执行的 VACUUM 命令。
    expect(check.command).toBeUndefined();
    // 22% 不提示；小库占比再高也不提示。
    expect(find(await runDoctor({ json: true }, deps({ databaseProbe: () => ({ exists: true, appliedVersion: 14, values: {}, pages }) })), 'database.freelist')).toBeUndefined();
    expect(find(await runDoctor({ json: true }, deps({ databaseProbe: () => ({ exists: true, appliedVersion: 14, values: {}, pages: { pageSize: 4096, pageCount: 100, freelistCount: 90 } }) })), 'database.freelist')).toBeUndefined();
  });

  it('数据库探针读出真实库的空闲页数', () => {
    const root = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-freelist-'));
    try {
      const file = join(root, 'dutydeck.db');
      const writer = new Database(file);
      writer.exec('CREATE TABLE big (v TEXT)');
      const insert = writer.prepare('INSERT INTO big VALUES (?)');
      for (let index = 0; index < 200; index++) insert.run('x'.repeat(8_000));
      writer.exec('DELETE FROM big');
      writer.close();
      const probe = defaultDatabaseProbe(file, []);
      expect(probe.pages?.freelistCount).toBeGreaterThan(probe.pages!.pageCount * 0.3);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('默认 Agent 可用性', () => {
  const botsWith = (agentId: string | undefined, extra: Partial<DoctorDependencies> = {}) => deps({
    databaseProbe: () => ({ exists: true, appliedVersion: 14, values: { [larkBotsConfigKey]: JSON.stringify([{ appId: 'cli_a', appSecret: FIXTURE_APP_SECRET, defaultAgentId: agentId, listening: false }]) } }),
    ...extra
  });

  it('没有机器人默认 Agent 时为 skip，并且不执行任何探针', async () => {
    let probed = 0;
    const report = await runDoctor({ json: true }, deps({ agentProbe: async () => { probed += 1; return { status: 'ok', version: '1' }; } }));
    expect(level(report, 'agents.default')).toBe('skip');
    expect(probed).toBe(0);
  });

  it('--version 成功为 ok，探测的是真实 CLI 而不是 npx 启动器', async () => {
    const calls: Array<{ command: string; timeout: number }> = [];
    const report = await runDoctor({ json: true }, botsWith('claude', {
      config: { ...baseConfig, agents: [{ id: 'claude', name: 'Claude Code', command: 'npx', protocol: 'acp', builtin: true }] },
      agentProbe: async (command, timeout) => { calls.push({ command, timeout }); return { status: 'ok', version: '2.1.295 (Claude Code)' }; },
      agentProbeTimeoutMs: 1234
    }));
    expect(calls).toEqual([{ command: 'claude', timeout: 1234 }]);
    const check = find(report, 'agents.default')!;
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('2.1.295');
  });

  it('旧版官方 Claude 在现有可用性检查里提示守卫超时阻断需要 2.1.295+', async () => {
    const check = find(await runDoctor({ json: true }, botsWith('claude', {
      agentProbe: async () => ({ status: 'ok', version: '2.1.220 (Claude Code)' }),
    })), 'agents.default')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('旧版维持原行为');
    expect(check.remedy).toContain('仍可运行受保护轮次');
  });

  it('未验证分支的版本输出不冒充官方 Claude 旧版提醒', async () => {
    const check = find(await runDoctor({ json: true }, botsWith('claude', {
      agentProbe: async () => ({ status: 'ok', version: '2.1.220 (Unknown Fork)' }),
    })), 'agents.default')!;
    expect(check.level).toBe('ok');
  });

  it('命令找不到为 fail，给出可复制的 command -v 与绝对路径建议', async () => {
    const check = find(await runDoctor({ json: true }, botsWith('claude', { agentProbe: async () => ({ status: 'not_found' }) })), 'agents.default')!;
    expect(check.level).toBe('fail');
    expect(check.remedy).toContain('绝对路径');
    expect(check.command).toBe('command -v claude');
  });

  it('--version 退出码非 0 为 fail，建议在终端直接运行同一条命令', async () => {
    const check = find(await runDoctor({ json: true }, botsWith('claude', { agentProbe: async () => ({ status: 'failed', detail: '退出码 1：missing module' }) })), 'agents.default')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('missing module');
    expect(check.command).toBe('claude --version');
  });

  it('--version 超时为 warn，不把慢当成坏', async () => {
    const check = find(await runDoctor({ json: true }, botsWith('claude', { agentProbe: async () => ({ status: 'timeout' }), agentProbeTimeoutMs: 3000 })), 'agents.default')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('3 秒');
    expect(check.command).toBe('claude --version');
  });

  it('默认 Agent 不在可用列表里为 fail，并给出换成可用 Agent 的命令', async () => {
    const check = find(await runDoctor({ json: true }, botsWith('codex')), 'agents.default')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('codex');
    expect(check.command).toContain('dutydeck settings bot set cli_a defaultAgentId=');
  });

  it('默认 Agent 恰好是被丢弃的 Agent 时，指回命令找不到的修法', async () => {
    const check = find(await runDoctor({ json: true }, botsWith('ghost', {
      config: { ...baseConfig, droppedAgents: [{ id: 'ghost', name: 'Ghost', command: 'ghost-cli', reason: 'command_not_found' }] }
    })), 'agents.default')!;
    expect(check.level).toBe('fail');
    expect(check.detail).toContain('ghost-cli');
    expect(check.command).toBe('command -v ghost-cli');
  });

  it('自定义 pty 包装命令不执行 --version（可能改动本地设置），只确认存在', async () => {
    let probed = 0;
    const check = find(await runDoctor({ json: true }, botsWith('wrap', {
      config: { ...baseConfig, agents: [{ id: 'wrap', name: 'Wrap', command: '/opt/wrap', protocol: 'pty-cli', builtin: false, adapterId: 'claude-code' }] },
      agentProbe: async () => { probed += 1; return { status: 'ok', version: '1' }; }
    })), 'agents.default')!;
    expect(probed).toBe(0);
    expect(check.level).toBe('ok');
    expect(check.detail).toContain('未执行 --version');
  });
});

describe('defaultAgentProbe（真实子进程，假 agent 脚本）', () => {
  function script(body: string) {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-agent-probe-'));
    const file = join(dir, 'fake-agent');
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return { dir, file };
  }

  it('成功时返回第一行输出', async () => {
    const { dir, file } = script('echo "fake-agent 9.9.9"; echo second-line');
    try { expect(await defaultAgentProbe(file, 3000)).toEqual({ status: 'ok', version: 'fake-agent 9.9.9' }); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('只执行 --version，且不带任何其他参数', async () => {
    const { dir, file } = script('echo "$# $1"');
    try { expect(await defaultAgentProbe(file, 3000)).toEqual({ status: 'ok', version: '1 --version' }); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('退出码非 0 时返回 failed 并带上 stderr', async () => {
    const { dir, file } = script('echo "boom: missing dependency" >&2; exit 3');
    try {
      const result = await defaultAgentProbe(file, 3000);
      expect(result.status).toBe('failed');
      expect(result.status === 'failed' && result.detail).toContain('退出码 3');
      expect(result.status === 'failed' && result.detail).toContain('boom: missing dependency');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('命令不存在时返回 not_found', async () => {
    expect(await defaultAgentProbe('/nonexistent/dutydeck-fake-agent', 3000)).toEqual({ status: 'not_found' });
  });

  it('超时时杀掉子进程并返回 timeout', async () => {
    const { dir, file } = script('sleep 30');
    try {
      const started = Date.now();
      expect(await defaultAgentProbe(file, 300)).toEqual({ status: 'timeout' });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('.env 定位说明', () => {
  const location = (overrides: Partial<import('../daemon/env-location.js').EnvLocation> = {}) => ({ source: 'cwd' as const, file: '/work/a/.env', cwd: '/work/a', daemonRoot: '/work/a', ...overrides });

  it('当前目录就是 daemon 根目录时为 ok', async () => {
    const check = find(await runDoctor({ json: true }, deps({ envLocation: location() })), 'env.file')!;
    expect(check.level).toBe('ok');
    expect(check.detail).toBe('/work/a/.env');
  });

  it('当前目录有 .env 但不是 daemon 根目录：warn，写明读的是哪个目录并给出 cd 命令', async () => {
    const check = find(await runDoctor({ json: true }, deps({ envLocation: location({ daemonRoot: '/srv/dutydeck' }) })), 'env.file')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('/work/a/.env');
    expect(check.detail).toContain('/srv/dutydeck');
    expect(check.command).toBe('cd /srv/dutydeck && dutydeck doctor');
  });

  it('当前目录没有 .env、回退到 daemon 根目录时明确说明正在读哪个目录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-envroot-'));
    try {
      const file = join(dir, '.env');
      writeFileSync(file, 'DUTYDECK_PORT=4310\n');
      const check = find(await runDoctor({ json: true }, deps({ envLocation: location({ source: 'daemon-root', file, daemonRoot: dir }) })), 'env.file')!;
      expect(check.level).toBe('info');
      expect(check.detail).toContain('/work/a');
      expect(check.detail).toContain(file);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('daemon 根目录的 .env 读取失败时为 warn，不假装读到了', async () => {
    const check = find(await runDoctor({ json: true }, deps({ envLocation: location({ source: 'daemon-root', file: '/nonexistent/dutydeck/.env', daemonRoot: '/nonexistent/dutydeck' }) })), 'env.file')!;
    expect(check.level).toBe('warn');
    expect(check.detail).toContain('无法读取');
  });

  it('回退时真的用 daemon 根目录 .env 里的配置解析（进程环境变量优先）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-doctor-envroot-'));
    try {
      const file = join(dir, '.env');
      writeFileSync(file, 'DUTYDECK_AGENTS_JSON=[{"id":"x",}]\nDUTYDECK_PORT=4999\n');
      const { config: _config, ...rest } = deps();
      const report = await runDoctor({ json: true }, {
        ...rest,
        env: { DUTYDECK_AGENTS_JSON: '[]' },
        envLocation: { source: 'daemon-root', file, cwd: '/elsewhere', daemonRoot: dir }
      });
      // 进程环境变量里的 [] 覆盖了 .env 里写坏的值，所以配置能解析；端口来自 .env。
      expect(find(report, 'config.resolved')!.level).toBe('ok');
      expect(find(report, 'config.resolved')!.detail).toContain(':4999');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('两处都没有 .env 时为 info', async () => {
    const check = find(await runDoctor({ json: true }, deps({ envLocation: { source: 'none', cwd: '/work/a', daemonRoot: '/srv/dutydeck' } })), 'env.file')!;
    expect(check.level).toBe('info');
    expect(check.detail).toContain('/srv/dutydeck');
  });
});


it('doctor renders unresolved watch findings and reads their prefix without running a check', async () => {
  const output = ui();
  const fingerprint = watchFingerprint('result_delivery', 'om_watch');
  const firstSeenAt = '2026-11-01T02:00:00.000Z';
  const record = { schemaVersion: 1, appId: 'cli_watch', fingerprint, kind: 'result_delivery', objectId: 'om_watch',
    title: '结果投递未确认成功', since: firstSeenAt, location: 'https://example.test/sessions/watch',
    firstSeenAt, lastSeenAt: firstSeenAt, episode: 1 };
  let requestedPrefixes: readonly string[] = [];
  await runDoctor({},deps({ ui: output.ui, databaseProbe: (_path,_keys,prefixes) => {
    requestedPrefixes = prefixes ?? [];
    return { exists: true, appliedVersion: 14, values: { [WATCH_PREFIX + 'cli_watch/' + fingerprint]:JSON.stringify(record) } };
  }}));
  expect(requestedPrefixes).toContain(WATCH_PREFIX);
  expect(output.stdout.text()).toContain('巡检发现');
  expect(output.stdout.text()).toContain('结果投递未确认成功');
  expect(output.stdout.text()).toContain('首次发现 ' + firstSeenAt);
  expect(output.stdout.text()).toContain('https://example.test/sessions/watch');
});

it('doctor keeps one watch item and names the permission Lark rejected the direct message for', async () => {
  const at = '2026-11-01T02:00:00.000Z';
  const values = { [WATCH_PREFIX + 'cli_watch/rejected']: JSON.stringify({ since: at, attemptedAt: at, ownerId: 'ou_owner', upstreamCode: 99991672, scopes: ['contact:user.employee_id:readonly'] }),
    [WATCH_PREFIX + 'cli_cleared/rejected']: '' };
  const report = await runDoctor({ json: true }, deps({ databaseProbe: () => ({ exists: true, appliedVersion: 14, values }) }));
  const watch = report.checks.filter(check => check.id === 'watch.findings');
  expect(watch).toHaveLength(1);
  expect(watch[0]).toMatchObject({ level: 'warn', detail: '巡检私信被飞书拒绝：应用 cli_watch 缺 contact:user.employee_id:readonly（接收人类型 open_id，错误码 99991672）。请在飞书开放平台核对该应用的权限和接收人可见范围。同一接收人被拒后，间隔至少 24 小时才会再次尝试。' });
});
