import { checkWatchFindings } from './watch.js';
/**
 * `dutydeck doctor` —— 本机环境与配置体检。
 *
 * 四条硬约束（每条都对应一个真实踩坑）：
 *
 *   1. **除私有终端 smoke 外只报不改。** 体检不得因为「检查了一下」而改变持久状态：
 *      不建库、不在数据目录建目录、不写配置、不生成令牌。因此本模块绝不调用
 *      createRepositories（会 mkdir + 建库 + 开 WAL + 可能 VACUUM 备份 + 跑迁移）、
 *      不调用 readLarkConfigs（会写回 lark.bots 做迁移）、不调用
 *      loadOrCreateAuthToken / rotateAuthToken（都会写）。常规副作用只有只读打开 WAL 库时
 *      SQLite 自建的 -wal/-shm 边车文件，见 probes.ts；terminal.backend 另会在 /tmp 新建
 *      私有 tmux socket 做 smoke 并清理，清理结果不确定时保留现场，见 terminal-backend.ts。
 *
 *   2. **状态不许说谎。** daemonStatus() 把死掉的 pid 折叠成 running:false，
 *      与「从未启动过」不可区分，所以额外读原始记录把两者分开。同理，端口探测
 *      有 'unknown' 第三态，探不出来就说探不出来，不冒充可用。
 *
 *   3. **绝不只报 FAILED。** 每个 fail/warn 都必须带 remedy，能给出可执行动作的
 *      还要带 command。测试逐项断言这个不变量。
 *
 *   4. **绝不泄密。** appSecret、access token 只判断存在性，值永不进入报告。
 *      测试用 JSON.stringify(report) 断言机密串不出现。
 *
 * 快：loadConfig 会 spawn 每个已知 Agent CLI 探版本（秒级），全流程只允许调用
 * 一次，结果由 config 与 agents 两项检查共享；端口探测带超时，绝不挂住。
 */
import { constants, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { access as fsAccess, stat as fsStat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import { loadConfigWithDiagnostics } from '@dutydeck/config';
import { errorMessage } from '@dutydeck/shared';
import { PTY_AGENT_CONTRIBUTIONS } from '@dutydeck/pty-driver/support';
import { daemonDatabasePath, daemonStatusSnapshot, probeUnregisteredForeground } from '../daemon/command.js';
import { daemonPaths, readDaemonStatus, resolveDaemonDir } from '../daemon/daemon.js';
import { abnormalExitNote, readAbnormalExit } from '../daemon/abnormal-exit.js';
import { accessMode } from '../auth/access-policy.js';
import { createCliUi, type CliUi } from '../cli/ui.js';
import { environmentWithServiceRoot, locateEnvFile } from '../daemon/env-location.js';
import { environmentFromCli } from '../cli/environment.js';
import { localLoopbackUrl } from '../daemon/local-api-url.js';
import { defaultAgentProbe, defaultDatabaseProbe, defaultPortProbe, defaultProcessUid } from './probes.js';
import { defaultTerminalBackendProbe } from './terminal-backend.js';
import { agentsToProbe, checkDefaultAgents, checkDroppedAgents, readDefaultAgents } from './agent-checks.js';
import { pluginDoctorChecks } from '../plugins/doctor.js';
import { ffmpegAvailable } from '../platform/audio-transcode.js';
import {
  AUTH_TOKEN_CONFIG_KEY,
  DOCTOR_CONFIG_KEYS,
  DOCTOR_CONFIG_PREFIXES,
  checkLarkExternalGroups,
  checkLarkBotAdmins,
  checkLarkVoice,
  TERMINAL_BACKEND_CONFIG_KEY,
  checkAccessPosture,
  checkAccessToken,
  checkAgentAuth,
  checkAgents,
  checkAutostart,
  checkConfig,
  checkDaemon,
  checkDatabase,
  checkDatabaseFreelist,
  checkDutydeckDir,
  checkEnvFile,
  checkLark,
  checkLarkListener,
  checkLarkMemory,
  checkLarkExposure,
  checkNodeVersion,
  checkRunAsRoot,
  checkPlatformPickers,
  checkPort,
  checkPostureDrift,
  checkSchema,
  checkTerminalBackend,
  checkUnpricedModels,
  larkBotsConfigKey,
  larkListenerStatusKey,
  planTerminalBackend,
  summarize,
  type DirectoryObservation
} from './checks.js';
import { parseUsagePricing, withExtraPricing, type UsagePricing } from '../usage/ledger.js';
import type {
  DatabaseProbeResult,
  DoctorAutostartResult,
  DoctorCheck,
  DoctorConfig,
  DoctorDependencies,
  DoctorOptions,
  DoctorReport,
  DoctorSocketActivationObservation,
  DoctorSocketActivationProbeInput
} from './types.js';

export type {
  CheckLevel,
  DatabaseProbe,
  DatabaseProbeResult,
  DoctorCheck,
  DoctorConfig,
  DoctorDependencies,
  DoctorOptions,
  DoctorReport,
  PortProbe,
  PortProbeOutcome,
  TerminalBackendProbe,
  TerminalBackendProbeResult
} from './types.js';
export { REQUIRED_NODE_VERSION } from './checks.js';

const DEFAULT_PORT_PROBE_TIMEOUT_MS = 1_000;
const DEFAULT_AGENT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_TERMINAL_BACKEND_PROBE_TIMEOUT_MS = 3_000;

type SystemdUnitProbe = (unit: string, properties: readonly string[]) => { status: number | null; stdout: string };

const showSystemdUnit: SystemdUnitProbe = (unit, properties) => {
  const result = spawnSync('systemctl', ['--user', 'show', unit, `--property=${properties.join(',')}`], {
    encoding: 'utf8', timeout: 1_000, maxBuffer: 16 * 1024
  });
  return { status: result.status, stdout: result.stdout ?? '' };
};

function systemdProperty(stdout: string, name: string): string | undefined {
  const prefix = `${name}=`;
  return stdout.split('\n').find(line => line.startsWith(prefix))?.slice(prefix.length).trim();
}

/**
 * 只认当前进程的 LISTEN_* 或 daemon 记录的 systemd unit。service 停止时 socket 仍可能持有端口，
 * 所以 TriggeredBy 定位到的每个 socket 都要另查 ActiveState/SubState；查询与地址不可知时绝不猜。
 */
export function observeSocketActivation(
  input: DoctorSocketActivationProbeInput,
  showUnit: SystemdUnitProbe = showSystemdUnit
): DoctorSocketActivationObservation {
  const listenFds = Number(input.env.LISTEN_FDS);
  if (input.env.LISTEN_PID === String(input.processPid) && Number.isSafeInteger(listenFds) && listenFds > 0) {
    return { status: 'active', source: 'process', reason: 'address-unavailable' };
  }
  const unit = input.record?.systemdUnit;
  if (!unit) return input.record?.supervisor === 'systemd' ? { status: 'unknown', reason: 'unit-unavailable' } : { status: 'inactive' };
  const shown = showUnit(unit, ['TriggeredBy']);
  if (shown.status !== 0) return { status: 'unknown', reason: 'unit-unavailable' };
  const triggeredBy = systemdProperty(shown.stdout, 'TriggeredBy');
  if (triggeredBy === undefined) return { status: 'unknown', reason: 'unit-unavailable' };
  const sockets = triggeredBy.split(/\s+/).filter(name => name.endsWith('.socket'));
  if (sockets.length === 0) return { status: 'inactive' };

  let unknown = false;
  for (const socket of sockets) {
    const state = showUnit(socket, ['ActiveState', 'SubState']);
    if (state.status !== 0) { unknown = true; continue; }
    const activeState = systemdProperty(state.stdout, 'ActiveState');
    const subState = systemdProperty(state.stdout, 'SubState');
    if (activeState === 'active' && subState === 'listening') {
      return { status: 'active', source: 'unit', reason: 'address-unavailable' };
    }
    if (activeState !== 'inactive' && activeState !== 'failed') unknown = true;
  }
  return unknown ? { status: 'unknown', reason: 'unit-unavailable' } : { status: 'inactive' };
}

/** 动态 import autostart 模块：它可能尚未落地，缺失时该项降级为 skip。 */
async function loadAutostartStatus(): Promise<DoctorAutostartResult | undefined> {
  try {
    const module = await import('../autostart/autostart.js');
    if (typeof module.autostartStatus !== 'function') return undefined;
    return await module.autostartStatus();
  } catch {
    // 模块不存在 / 抛错都不该让整个体检崩掉 —— 体检本身必须比被检对象更稳。
    return undefined;
  }
}

/**
 * 期望的 migration 头版本。
 *
 * `migrations` 目前并未从 @dutydeck/storage 的入口导出（实测 TS2305），所以这里
 * 动态探一次：拿到就比对，拿不到就让 schema 检查 skip，绝不拿猜的数字报「库过期」。
 */
async function resolveExpectedSchemaVersion(): Promise<number | undefined> {
  try {
    const module = await import('@dutydeck/storage') as { migrations?: ReadonlyArray<{ version: number }> };
    const head = module.migrations?.at(-1)?.version;
    return typeof head === 'number' ? head : undefined;
  } catch {
    return undefined;
  }
}

/** `.dutydeck/` 目录的存在性、可写性与权限位。任何一步失败都不抛，如实降级。 */
async function observeDirectory(
  path: string,
  platform: string,
  exists: (candidate: string) => boolean,
  access: (candidate: string, mode: number) => Promise<void>,
  stat: (candidate: string) => Promise<{ mode: number }>
): Promise<DirectoryObservation> {
  const posix = platform !== 'win32';
  if (!exists(path)) return { path, exists: false, writable: false, posix };
  let writable = true;
  let error: string | undefined;
  try {
    await access(path, constants.W_OK);
  } catch (accessError) {
    writable = false;
    error = accessError instanceof Error ? accessError.message : String(accessError);
  }
  let mode: number | undefined;
  try {
    mode = (await stat(path)).mode;
  } catch {
    mode = undefined;
  }
  return { path, exists: true, writable, posix, ...(mode === undefined ? {} : { mode }), ...(error ? { error } : {}) };
}

/** 人类可读渲染：每项一行，fail/warn 追加修法与命令。 */
function render(ui: CliUi, report: DoctorReport): void {
  ui.section('Dutydeck 环境体检');
  for (const check of report.checks) {
    ui.status(check.level, check.label, check.detail);
    if (check.remedy) ui.hint(check.remedy);
    if (check.command) ui.command(check.command);
    if (check.verify) ui.hint(`验证：${check.verify}`);
    if (check.link) ui.hint(check.link);
  }
  ui.section('体检结论');
  ui.keyValues([
    ['通过', String(report.summary.ok)],
    ['警告', String(report.summary.warn)],
    ['失败', String(report.summary.fail)],
    ['跳过', String(report.summary.skip)]
  ]);
  const actionable = report.checks.filter(check => (check.level === 'fail' || check.level === 'warn') && check.command);
  if (actionable.length > 0) {
    ui.summary('接下来做什么', actionable.map(check => ({ text: `${check.label}：${check.remedy ?? ''}`.trim(), ...(check.command ? { command: check.command } : {}) })));
  } else {
    ui.line();
    ui.status(report.ok ? 'ok' : 'fail', report.next);
  }
}

export async function runDoctor(
  options: DoctorOptions = {},
  dependencies: DoctorDependencies = {}
): Promise<DoctorReport> {
  const cwd = dependencies.cwd ?? process.cwd();
  let env = environmentFromCli(options, dependencies.env ?? process.env);
  const json = options.json === true;
  const ui = dependencies.ui ?? createCliUi({ env });
  const platform = dependencies.platform ?? process.platform;
  const nodeVersion = dependencies.nodeVersion ?? process.version;
  const exists = dependencies.exists ?? existsSync;
  const access = dependencies.access ?? fsAccess;
  const stat = dependencies.stat ?? (async (path: string) => ({ mode: (await fsStat(path)).mode }));
  const databaseProbe = dependencies.databaseProbe ?? defaultDatabaseProbe;
  const terminalBackendProbe = dependencies.terminalBackendProbe ?? defaultTerminalBackendProbe;
  const portProbe = dependencies.portProbe ?? defaultPortProbe;
  const portTimeout = dependencies.portProbeTimeoutMs ?? DEFAULT_PORT_PROBE_TIMEOUT_MS;
  const username = dependencies.username ?? (() => {
    try { return userInfo().username; } catch { return env.USER ?? 'your-user'; }
  })();

  // 进度走 stderr，结果走 stdout —— `dutydeck doctor | head -1` 才有意义。
  const progress = (text: string) => { if (!json) ui.progress(text); };

  const checks: DoctorCheck[] = [];

  // ---- 1. Node 版本 ----
  checks.push(checkNodeVersion(nodeVersion));

  // ---- 2. 守护进程：目录、记录与状态来自同一次快照 ----
  progress('检查守护进程状态');
  const snapshot = dependencies.daemonStatus ? undefined : daemonStatusSnapshot(env, cwd);
  const daemonDir = snapshot?.dir ?? resolveDaemonDir(cwd, env.HOME, env);
  let status = dependencies.daemonStatus
    ? dependencies.daemonStatus()
    : snapshot!.status;
  const record = dependencies.daemonRecord
    ? dependencies.daemonRecord()
    : snapshot ? snapshot.state : readDaemonStatus(daemonDir);
  const logFile = dependencies.daemonLogFile
    ?? (dependencies.daemonRecord ? undefined : daemonPaths(daemonDir).logFile);
  // root 检查看守护进程：Agent 继承的是它的身份。读不到守护进程的 uid 时才退回当前命令的。
  const daemonUid = status.running && status.pid ? (dependencies.processUid ?? defaultProcessUid)(status.pid) : undefined;
  const rootCheck = daemonUid !== undefined
    ? checkRunAsRoot({ subject: 'daemon', uid: daemonUid, pid: status.pid })
    : checkRunAsRoot({ subject: 'command', uid: dependencies.getuid ? dependencies.getuid() : process.getuid?.() });
  if (rootCheck) checks.push(rootCheck);
  checks.push(checkDaemon({ status, ...(record ? { record } : {}), ...(logFile ? { logFile } : {}) }));

  // ---- 3. .env 定位 + 配置解析（loadConfig 只允许调用一次） ----
  // 当前目录没有 .env 时才补读同一实例服务根；显式 flags / env 始终覆盖文件。
  const envLocation = dependencies.envLocation
    ?? (dependencies.env ? undefined : locateEnvFile({ cwd, home: env.HOME, env, daemonDir: () => daemonDir }));
  const rootedEnvironment = envLocation
    ? environmentWithServiceRoot(env, { cwd, daemonDir, location: envLocation })
    : { env, readError: undefined };
  env = rootedEnvironment.env;
  const envReadError = rootedEnvironment.readError;
  if (envLocation) checks.push(checkEnvFile(envLocation, envReadError));

  const daemonRoot = () => envLocation?.daemonRoot ?? resolve(daemonDir, '../..');
  progress('解析配置（首次会探测各 Agent CLI 版本，可能需要几秒）');
  let config: DoctorConfig;
  let configError: string | undefined;
  try {
    // 配置库按 daemon 的取法以根目录为基准：loadConfig 以 DUTYDECK_DEFAULT_CWD（Agent 默认目录）为基准，
    // 两者不同时（比如 DEFAULT_CWD 设成 HOME）会报出一个 daemon 从不打开的路径。
    config = dependencies.config ?? (() => { const loaded = loadConfigWithDiagnostics(env, PTY_AGENT_CONTRIBUTIONS); return { ...loaded.config, ...(env.DUTYDECK_LOCAL_ONLY !== undefined ? { localOnly: env.DUTYDECK_LOCAL_ONLY === 'true' } : {}), databaseUrl: daemonDatabasePath(daemonRoot(), env.DUTYDECK_DATABASE_URL), droppedAgents: loaded.droppedAgents }; })();
    checks.push(checkConfig(config));
  } catch (error) {
    // 配置坏了也要把体检跑完：这正是用户最需要诊断的时候。
    configError = error instanceof Error ? error.message : String(error);
    config = {
      host: env.DUTYDECK_LOCAL_ONLY === 'true' ? '127.0.0.1' : env.DUTYDECK_HOST ?? '127.0.0.1',
      port: Number(env.DUTYDECK_PORT) || 4310,
      authEnabled: env.DUTYDECK_AUTH !== 'false',
      ...(env.DUTYDECK_LOCAL_ONLY !== undefined ? { localOnly: env.DUTYDECK_LOCAL_ONLY === 'true' } : {}),
      databaseUrl: daemonDatabasePath(daemonRoot(), env.DUTYDECK_DATABASE_URL),
      agents: []
    };
    const envFile = envLocation?.file ?? resolve(dependencies.cwd ?? process.cwd(), '.env');
    checks.push({
      id: 'config.resolved',
      label: '配置解析',
      level: 'fail',
      detail: configError,
      remedy: `配置无法解析，Dutydeck 会因此起不来。按上面的提示修正 ${envFile}（或进程环境变量）中的对应项后重跑。`,
      command: configError.includes('DUTYDECK_AGENTS_JSON') ? `grep -n DUTYDECK_AGENTS_JSON ${envFile}` : `ls -l ${envFile}`,
      verify: 'dutydeck doctor'
    });
  }

  // 配置确定后，只在没有 daemon 记录时探测配置端口；在原位置替换检查，检查数量与顺序不变。
  // root 检查已经使用原始 status，下面的 abnormal-exit 也继续只看登记的 daemon 生命周期。
  if (!record && !status.unregisteredForeground && status.processStatus !== 'unverifiable') {
    try {
      const probe = dependencies.unregisteredForegroundProbe ?? probeUnregisteredForeground;
      const unregisteredForeground = await probe(localLoopbackUrl(config.host, config.port));
      if (unregisteredForeground) {
        status = { ...status, unregisteredForeground };
        const index = checks.findIndex(check => check.id === 'daemon.status');
        if (index >= 0) checks[index] = checkDaemon({ status, ...(logFile ? { logFile } : {}) });
      }
    } catch {
      // 诊断探针自身失败不等于服务状态发生变化，保留原始检查。
    }
  }

  // ---- 4. 数据库 + 迁移 ----
  // 库路径以守护进程记录为准，与 cli.ts 的取法一致（它才是真正在用的那个库）。
  const databaseUrl = record?.database ?? config.databaseUrl;
  // 上一次异常退出：只认同一个库目录里、记录的就是这个库的文件；不新增检查项，只在 daemon.status 的 detail 后面接一句，级别不变。
  const abnormalExit = status.unregisteredForeground
    ? undefined
    : abnormalExitNote(readAbnormalExit(databaseUrl), { running: status.running, ...(status.ready !== undefined ? { ready: status.ready } : {}), ...(status.startedAt ?? record?.startedAt ? { startedAt: status.startedAt ?? record?.startedAt } : {}) });
  if (abnormalExit) {
    const index = checks.findIndex(check => check.id === 'daemon.status');
    if (index >= 0) checks[index] = { ...checks[index]!, detail: `${checks[index]!.detail}；${abnormalExit}` };
  }
  progress(`只读探测数据库 ${databaseUrl}`);
  const probe: DatabaseProbeResult = await databaseProbe(databaseUrl, DOCTOR_CONFIG_KEYS, DOCTOR_CONFIG_PREFIXES);
  checks.push(checkDatabase(databaseUrl, probe, { unregisteredForeground: status.unregisteredForeground !== undefined }));
  const freelist = checkDatabaseFreelist(probe);
  if (freelist) checks.push(freelist);
  const expectedSchemaVersion = dependencies.expectedSchemaVersion ?? await resolveExpectedSchemaVersion();
  checks.push(checkSchema(probe, expectedSchemaVersion));

  // ---- 5. .dutydeck 目录 ----
  const dutydeckDir = dirname(databaseUrl);
  checks.push(checkDutydeckDir(await observeDirectory(dutydeckDir, platform, exists, access, stat)));

  // ---- 6. Agent ----
  const terminalPlan = planTerminalBackend({
    ...(configError !== undefined ? { configError } : {}),
    database: probe,
    backend: probe.values?.[TERMINAL_BACKEND_CONFIG_KEY],
    agents: config.agents
  });
  const terminalResult = terminalPlan.action === 'probe'
    ? Promise.resolve().then(() => terminalBackendProbe(dependencies.terminalBackendProbeTimeoutMs ?? DEFAULT_TERMINAL_BACKEND_PROBE_TIMEOUT_MS, env))
    : undefined;
  // 仍在原位置等待结果；若前面的 Agent 检查先失败，避免并行探针产生未处理 rejection。
  void terminalResult?.catch(() => {});
  if (configError) {
    checks.push({ id: 'agents.detected', label: 'Agent CLI', level: 'skip', detail: '配置解析失败，未检测 Agent' });
  } else {
    checks.push(checkAgents(config.agents));
    checks.push(...checkDroppedAgents(config.droppedAgents ?? []));
    checks.push(checkAgentAuth(config.agents));
    // 默认 Agent 存在机器人配置（lark.bots.defaultAgentId）里，只对它们做一次 --version。
    const defaultBots = probe.exists && !probe.error ? readDefaultAgents(probe.values?.[larkBotsConfigKey]) : [];
    const agentTimeout = dependencies.agentProbeTimeoutMs ?? DEFAULT_AGENT_PROBE_TIMEOUT_MS;
    const agentProbe = dependencies.agentProbe ?? defaultAgentProbe;
    const targets = agentsToProbe(defaultBots, config.agents).filter(target => target.execute);
    if (targets.length > 0) progress(`检查默认 Agent 命令（--version，最多 ${Math.round(agentTimeout / 1000)} 秒）`);
    const results = new Map(await Promise.all(targets.map(async target => [target.id, await agentProbe(target.command, agentTimeout)] as const)));
    checks.push(checkDefaultAgents({ bots: defaultBots, agents: config.agents, dropped: config.droppedAgents ?? [], results, timeoutMs: agentTimeout }));
  }

  // ---- 6b. 主终端后端 ----
  if (terminalPlan.action === 'probe') {
    progress('用私有 socket 检查 tmux（不影响已有 tmux 会话）');
    checks.push(checkTerminalBackend(terminalPlan, await terminalResult));
  } else {
    checks.push(checkTerminalBackend(terminalPlan));
  }

  // ---- 7. 飞书 ----
  const databaseUnreadable = !probe.exists || Boolean(probe.error);
  const listenerDisabled = env.DUTYDECK_DISABLE_LARK_LISTENER === 'true';
  const lark = checkLark(
    databaseUnreadable ? { unavailable: true } : { ...(probe.values?.[larkBotsConfigKey] ? { raw: probe.values[larkBotsConfigKey] } : {}) },
    listenerDisabled
  );
  checks.push(...lark.checks);
  checks.push(checkLarkListener(lark.botCount, status.running, listenerDisabled, {
    ...(probe.values?.[larkBotsConfigKey] ? { raw: probe.values[larkBotsConfigKey] } : {}),
    ...(probe.values?.[larkListenerStatusKey] ? { status: probe.values[larkListenerStatusKey] } : {}),
    ...(status.pid ?? record?.pid ? { pid: status.pid ?? record?.pid } : {}),
    ...(status.unregisteredForeground ? { unregisteredForeground: true } : {}),
    now: new Date()
  }));
  const externalGroups = databaseUnreadable ? undefined : checkLarkExternalGroups(probe.values?.[larkBotsConfigKey], probe.values ?? {});
  if (externalGroups) checks.push(externalGroups);
  const botAdmins = databaseUnreadable ? undefined : checkLarkBotAdmins(probe.values?.[larkBotsConfigKey], probe.values ?? {}, probe.botsWithAdmin);
  if (botAdmins) checks.push(botAdmins);
  const voice = databaseUnreadable ? undefined : checkLarkVoice(probe.values?.[larkBotsConfigKey], () => ffmpegAvailable(env));
  if (voice) checks.push(voice);
  checks.push(checkLarkMemory(
    databaseUnreadable ? { unavailable: true } : { ...(probe.values?.[larkBotsConfigKey] ? { raw: probe.values[larkBotsConfigKey] } : {}), ...(probe.values ? { values: probe.values } : {}) },
    new Date()
  ));

  // 价格表来自环境变量覆盖或内置表；覆盖值写错时服务起不来，这里报出是哪个变量无效，不再判未定价。
  const pricing = (() => {
    let base: UsagePricing;
    try { base = parseUsagePricing(env.DUTYDECK_USAGE_PRICING_JSON); } catch (error) { return { error: `DUTYDECK_USAGE_PRICING_JSON 无效：${errorMessage(error)}` }; }
    // withExtraPricing 的报错已带变量名，原样使用。
    try { return withExtraPricing(base, env.DUTYDECK_USAGE_PRICING_EXTRA_JSON); } catch (error) { return { error: errorMessage(error) }; }
  })();
  if ('error' in pricing) {
    checks.push({ id: 'usage.pricing', label: '用量价格表', level: 'fail', detail: pricing.error, remedy: '修正该环境变量的 JSON（格式见文档 agents.md 的环境变量表）或删掉它，然后重启服务；写错时服务起不来。' });
  } else if (!databaseUnreadable) {
    const unpriced = checkUnpricedModels(probe.values?.[larkBotsConfigKey], pricing, probe.unpricedUsageModels);
    if (unpriced) checks.push(unpriced);
  }

  checks.push(checkWatchFindings(probe.values ?? {}, databaseUnreadable));

  // ---- 8. 访问姿态 ----
  const mode = accessMode({ host: config.host, authEnabled: config.authEnabled });
  const posture = {
    mode,
    host: config.host,
    port: config.port,
    authEnabled: config.authEnabled,
    // 只有进程真的在跑时，落盘记录里的 host/port/auth 才代表「现在的行为」。
    ...(status.running && record?.host !== undefined ? { runningHost: record.host } : {}),
    ...(status.running && record?.port !== undefined ? { runningPort: record.port } : {}),
    ...(status.running && record?.authEnabled !== undefined ? { runningAuthEnabled: record.authEnabled } : {}),
    ...(status.unregisteredForeground ? { unregisteredForeground: true } : {})
  };
  checks.push(checkAccessPosture(posture));
  const drift = checkPostureDrift(posture);
  if (drift) checks.push(drift);
  checks.push(checkAccessToken({
    mode,
    present: Boolean(probe.values?.[AUTH_TOKEN_CONFIG_KEY]?.trim()),
    ...(databaseUnreadable ? { unknown: true } : {})
  }));

  // ---- 8b. 网络与机器人权限的暴露组合 ----
  const socket = await Promise.resolve((dependencies.socketActivationProbe ?? observeSocketActivation)({
    env,
    processPid: process.pid,
    running: status.running,
    ...(record ? { record } : {})
  })).catch((): DoctorSocketActivationObservation => ({ status: 'unknown', reason: 'unit-unavailable' }));
  const runningHost = status.running && record?.host !== undefined ? record.host : undefined;
  const exposureHost = socket.status === 'active' ? socket.host : socket.status === 'unknown' ? undefined : runningHost ?? config.host;
  const localOnly = config.localOnly ?? (env.DUTYDECK_LOCAL_ONLY === undefined ? undefined : env.DUTYDECK_LOCAL_ONLY === 'true');
  checks.push(await checkLarkExposure({
    ...(exposureHost !== undefined ? { host: exposureHost } : {}),
    hostSource: socket.status === 'active' ? 'socket' : runningHost !== undefined ? 'runtime' : 'config',
    ...(localOnly !== undefined ? { localOnly } : {}),
    authEnabled: status.running && record?.authEnabled !== undefined ? record.authEnabled : config.authEnabled,
    socket,
    unavailable: databaseUnreadable,
    ...(databaseUnreadable ? {} : probe.values?.[larkBotsConfigKey] ? { rawBots: probe.values[larkBotsConfigKey] } : {}),
    listenerDisabled
  }));

  // ---- 9. 端口 ----
  // 端口以守护进程记录为准，和上面数据库路径的取法一致：正在跑的那个端口才是
  // 用户此刻真正在用的。若只探配置端口，用 `--port` 起的实例会把「配置里那个
  // 没人用的端口」当成冲突报 fail，并给出换端口的错误建议——漂移本身已由
  // access.drift 单独报出，这里不该重复成一条假故障。
  const runningPort = status.running && record?.port !== undefined ? record.port : undefined;
  const probeHost = (status.running && record?.host !== undefined ? record.host : undefined) ?? config.host;
  const probePort = runningPort ?? config.port;
  progress(`探测端口 ${probePort}`);
  const outcome = await portProbe(probeHost, probePort, portTimeout);
  // 占用者是不是我们自己：进程在跑 + 记录的端口就是这个端口。
  const ownDaemon = status.running && (record?.port === probePort || status.address?.includes(`:${probePort}`) === true);
  checks.push(checkPort({ host: probeHost, port: probePort, outcome, ownDaemon, ownForeground: status.unregisteredForeground !== undefined }, platform));

  // ---- 10. 平台能力 ----
  checks.push(checkPlatformPickers(platform));

  // ---- 11. 开机自启 ----
  progress('检查开机自启');
  const autostart = dependencies.autostartStatus
    ? await dependencies.autostartStatus().catch(() => undefined)
    : await loadAutostartStatus();
  checks.push(...checkAutostart(autostart, username));

  // ---- 12. 插件（没有安装插件时没有这一项） ----
  checks.push(...await (dependencies.pluginChecks ?? pluginDoctorChecks)(dutydeckDir).catch(error => [{
    id: 'plugins', label: '插件', level: 'warn' as const, detail: error instanceof Error ? error.message : String(error), remedy: '运行 dutydeck plugin list 查看插件状态。', command: 'dutydeck plugin list'
  }]));

  const summary = summarize(checks);
  // ok 有且仅有「不存在 fail」时为 true —— 仅有警告仍然算通过。
  const ok = summary.fail === 0;
  const firstFailure = checks.find(check => check.level === 'fail');
  const firstActionable = firstFailure ?? checks.find(check => check.level === 'warn' && check.command);
  const next = firstFailure?.command
    ?? firstFailure?.remedy
    ?? (summary.fail > 0
      ? '存在失败项，请按上面的补救说明处理。'
      : firstActionable?.command
        ?? (summary.warn > 0 ? '没有失败项，但有警告值得处理。' : '一切正常，可以直接使用 Dutydeck。'));

  const report: DoctorReport = { ok, action: 'doctor', checks, summary, next };

  if (json) {
    // --json 是行为契约：单行 JSON、无颜色、独占 stdout，不掺任何人类可读输出。
    ui.json(report);
  } else {
    render(ui, report);
  }
  return report;
}
