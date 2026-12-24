import { WATCH_PREFIX } from './watch.js';
/**
 * 逐项检查的纯逻辑。
 *
 * 每个 check* 函数只接受已经取好的观测值，返回 DoctorCheck，不自己碰系统。
 * 这样 doctor.ts 负责「取数 + 编排 + 渲染」，本文件负责「判定 + 给修法」，
 * 测试可以直接喂观测值断言分级。
 *
 * 全局不变量（doctor.test.ts 逐项断言）：
 *   · 每个 fail / warn 必须带 remedy，有可执行动作时必须带 command。
 *   · 任何字段都不得包含机密（app secret、access token）。
 */
import { larkBotEntryError, larkBotsConfigKey, larkConfigBlockingError, larkExecutionConfirmed, publicLarkConfigs, readLarkConfigs, type StoredLarkConfig } from '../bots/config.js';
import { AUTH_TOKEN_CONFIG_KEY } from '../auth/auth.js';
import { isRuntimeModelAlias, modelHasPrice, type UsagePricing } from '../usage/ledger.js';
import { larkMemoryEnabled } from '../memory/model.js';
import { larkMemoryErrorLabel } from '../memory/labels.js';
import { larkMemoryPipelineRules } from '../memory/pipeline.js';
import { allChatFactsPrefix, externalGroupAllowed, parseChatFacts } from '../bots/group-facts.js';
import { larkListenerStatusKey, type LarkListenerStatus } from '../bots/listener-status.js';
import type {
  DatabaseProbeResult,
  DoctorAutostartResult,
  DoctorCheck,
  DoctorConfig,
  DoctorDaemonRecord,
  DoctorDaemonStatus,
  LarkExposureObservation,
  PortProbeOutcome,
  TerminalBackendProbeResult
} from './types.js';
import { botAdminAbilities } from '@dutydeck/shared';
import { ownerKey } from '../bots/projection.js';
import type { EnvLocation } from '../daemon/env-location.js';
import { terminalSettingsKey } from '../terminal/settings.js';

/** workspace 根 package.json 的 engines.node。 */
export const REQUIRED_NODE_VERSION = '22.12.0';

export { larkBotsConfigKey, AUTH_TOKEN_CONFIG_KEY, larkListenerStatusKey };

/** 主终端后端设置；缺键与数据库尚不存在时都按产品默认 tmux。 */
export const TERMINAL_BACKEND_CONFIG_KEY = terminalSettingsKey;

/** 体检需要从 configs 表读的键。都是「读」，绝不写。 */
export const DOCTOR_CONFIG_KEYS = [larkBotsConfigKey, AUTH_TOKEN_CONFIG_KEY, larkListenerStatusKey, TERMINAL_BACKEND_CONFIG_KEY] as const;

/** 会话记忆状态的键前缀，与 lark/memory.ts 的 larkMemoryStateKey 一致：`lark.memory.state.<appId>.<pool>`。 */
const larkMemoryStatePrefix = 'lark.memory.state.';

/** 体检按前缀读的键：会话记忆状态按「机器人 + 记忆池」分键，事先不知道有哪些池。 */
export const DOCTOR_CONFIG_PREFIXES = [larkMemoryStatePrefix, WATCH_PREFIX, allChatFactsPrefix, ownerKey('')] as const;

// ─── 1. node.version ─────────────────────────────────────────────────────────

/** 'v22.12.0' → [22,12,0]；缺段按 0 补，非数字段按 0（noUncheckedIndexedAccess 友好）。 */
export function parseVersion(raw: string): [number, number, number] {
  const parts = raw.replace(/^v/, '').split('.').map(part => Number.parseInt(part, 10));
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function checkNodeVersion(nodeVersion: string): DoctorCheck {
  const satisfied = compareVersions(nodeVersion, REQUIRED_NODE_VERSION) >= 0;
  if (satisfied) {
    return { id: 'node.version', label: 'Node.js 版本', level: 'ok', detail: nodeVersion };
  }
  return {
    id: 'node.version',
    label: 'Node.js 版本',
    level: 'fail',
    detail: `当前 ${nodeVersion}，需要 >= v${REQUIRED_NODE_VERSION}`,
    remedy: `Dutydeck 要求 Node.js >= ${REQUIRED_NODE_VERSION}。请升级 Node 后重跑，例如用 nvm 装一个满足要求的版本。`,
    command: `nvm install ${REQUIRED_NODE_VERSION}`,
    verify: 'node --version'
  };
}

/**
 * 以 root 运行：完全信任模式下 Agent 继承守护进程的身份，等于拿到整机权限。
 * subject=daemon 时 uid 是正在运行的守护进程的；读不到守护进程时退回当前命令的 uid（subject=command），
 * 只能提醒「守护进程若以同一身份启动」的后果。uid 取不到（Windows 没有 getuid）或不是 0 时不产出检查项。
 */
export function checkRunAsRoot(observation: { subject: 'daemon' | 'command'; uid: number | undefined; pid?: number }): DoctorCheck | undefined {
  if (observation.uid !== 0) return undefined;
  const consequence = '完全信任模式下 Agent 不再询问就能执行命令，并继承守护进程的身份；守护进程以 root 运行，意味着 Agent 拥有整机权限（读写任意文件、装卸软件、改系统配置）。';
  if (observation.subject === 'daemon') {
    return {
      id: 'process.root',
      label: '运行身份',
      level: 'warn',
      detail: `守护进程${observation.pid ? `（pid ${observation.pid}）` : ''}以 root 运行`,
      remedy: `${consequence}建议改用普通用户启动守护进程。`
    };
  }
  return {
    id: 'process.root',
    label: '运行身份',
    level: 'warn',
    detail: '当前命令以 root 运行（没有读到运行中守护进程的身份）',
    remedy: `守护进程若也以这个身份启动（例如用 sudo 执行 dutydeck start），${consequence}建议改用普通用户运行 Dutydeck。`
  };
}

// ─── 2. daemon.status ────────────────────────────────────────────────────────

export interface DaemonObservation {
  status: DoctorDaemonStatus;
  /** 原始落盘记录；用于识别「记录存在但进程已死」。 */
  record?: DoctorDaemonRecord;
  logFile?: string;
}

/**
 * 守护进程状态。
 *
 * 状态不许说谎：daemonStatus() 已经把死掉的 pid 折叠成 running:false，这与
 * 「从未启动过」在返回值上完全一样。所以额外读原始记录，把「崩过」与「没起过」
 * 分成两种不同的输出 —— 前者要引导用户去看日志，后者只是还没开始。
 */
export function checkDaemon(observation: DaemonObservation): DoctorCheck {
  const { status, record } = observation;
  const logFile = status.logFile ?? observation.logFile;
  const recordedPid = record?.pid;

  if (status.running) {
    const detail = [status.address, recordedPid ? `pid ${recordedPid}` : status.pid ? `pid ${status.pid}` : undefined]
      .filter(Boolean).join(' · ');
    if (status.ready === false) {
      return {
        id: 'daemon.status',
        label: '守护进程',
        level: 'warn',
        detail: `进程在跑但尚未就绪${detail ? `（${detail}）` : ''}`,
        remedy: '守护进程已启动但还没报告 ready：可能仍在初始化，也可能卡在启动过程中。稍等几秒重跑体检；若一直如此，看日志再重启。',
        command: 'dutydeck restart',
        ...(logFile ? { verify: `tail -n 50 ${logFile}` } : {})
      };
    }
    return { id: 'daemon.status', label: '守护进程', level: 'ok', detail: detail || '运行中' };
  }

  if (status.unregisteredForeground) {
    const foreground = status.unregisteredForeground;
    if (!foreground.ready) {
      return {
        id: 'daemon.status',
        label: 'Dutydeck 服务',
        level: 'warn',
        detail: `未登记前台服务已响应但尚未就绪（${foreground.address}）`,
        remedy: '服务已经监听配置端口，但就绪检查仍有未完成项。稍等后重跑体检；若一直未就绪，请查看该进程的启动终端。',
        verify: 'dutydeck status'
      };
    }
    return { id: 'daemon.status', label: 'Dutydeck 服务', level: 'ok', detail: `未登记前台服务正在运行（${foreground.address}）` };
  }

  // 有记录、有 pid，但进程已经不在 —— 崩了或被杀了，绝不能和「没启动」混为一谈。
  if (recordedPid !== undefined && recordedPid > 0) {
    return {
      id: 'daemon.status',
      label: '守护进程',
      level: 'warn',
      detail: `记录中的 pid ${recordedPid} 已不存在（残留状态，进程可能崩溃或被强杀）`,
      remedy: `上次记录的守护进程 pid ${recordedPid} 已经消失，这是残留状态而非从未启动。${logFile ? `先看日志确认崩溃原因（${logFile}），再重新启动。` : '重新启动即可清理残留状态。'}`,
      command: 'dutydeck start',
      ...(logFile ? { verify: `tail -n 50 ${logFile}` } : {})
    };
  }

  return {
    id: 'daemon.status',
    label: '守护进程',
    level: 'warn',
    detail: '未运行',
    remedy: '本机没有正在运行的 Dutydeck 守护进程，Web 面板与飞书监听都不会工作。启动它即可。',
    command: 'dutydeck start',
    verify: 'dutydeck status'
  };
}

// ─── 3. config.resolved ──────────────────────────────────────────────────────

/**
 * 报告的是**配置解析结果**，不是运行中进程的实际行为——两者不一致时由
 * access.drift 单独指出。所以这里的库路径可能与「本地数据库」一项不同：
 * 后者以守护进程记录为准。加「配置」二字避免读者把两处当成互相矛盾。
 */
export function checkConfig(config: DoctorConfig): DoctorCheck {
  return {
    id: 'config.resolved',
    label: '配置解析',
    level: 'ok',
    detail: `${config.host}:${config.port} · 认证${config.authEnabled ? '开启' : '关闭'} · 配置库 ${config.databaseUrl}`
  };
}

/**
 * 说明这次体检读的是哪个 `.env`。配置跟着目录走，在别的目录里跑体检会读到另一份（或没有）配置，
 * 给出的建议就是错的，所以每次都写明，不一致时给出该去的目录。
 */
export function checkEnvFile(location: EnvLocation, readError?: string): DoctorCheck {
  const { cwd, daemonRoot } = location;
  const verify = 'dutydeck doctor';
  if (readError) {
    return {
      id: 'env.file',
      label: '配置文件 .env',
      level: 'warn',
      detail: `无法读取 ${location.file}：${readError}`,
      remedy: `${location.file} 读取失败，本次体检没有用到其中的配置。检查文件权限与格式后重跑。`,
      command: `ls -l ${location.file}`,
      verify
    };
  }
  if (location.source === 'daemon-root') {
    return { id: 'env.file', label: '配置文件 .env', level: 'info', detail: `当前目录 ${cwd} 没有 .env，改读 daemon 根目录的 ${location.file}` };
  }
  if (location.source === 'cwd') {
    if (daemonRoot !== cwd) {
      return {
        id: 'env.file',
        label: '配置文件 .env',
        level: 'warn',
        detail: `读取的是当前目录的 ${location.file}，而 daemon 根目录是 ${daemonRoot}`,
        remedy: `当前目录不是 daemon 根目录。本次体检按当前目录的 .env 解析配置，可能和正在使用的 daemon 不一致。要体检 daemon 实际用的配置，进入它的根目录再运行。`,
        command: `cd ${daemonRoot} && dutydeck doctor`
      };
    }
    return { id: 'env.file', label: '配置文件 .env', level: 'ok', detail: location.file };
  }
  return {
    id: 'env.file',
    label: '配置文件 .env',
    level: 'info',
    detail: daemonRoot === cwd
      ? `当前目录 ${cwd} 没有 .env，使用默认值与进程环境变量`
      : `当前目录 ${cwd} 与 daemon 根目录 ${daemonRoot} 都没有 .env，使用默认值与进程环境变量`
  };
}

// ─── 4. database.reachable / schema.migrations ───────────────────────────────

export function checkDatabase(path: string, probe: DatabaseProbeResult, observation: { unregisteredForeground?: boolean } = {}): DoctorCheck {
  if (!probe.exists) {
    // 刻意不建库：诊断命令建出一个空库，会让「还没初始化」变成「已初始化但没数据」。
    if (observation.unregisteredForeground) {
      return {
        id: 'database.reachable',
        label: '本地数据库',
        level: 'warn',
        detail: `当前配置库尚未初始化（${path} 不存在）；未登记前台实际使用的数据库可能不同`,
        remedy: '请在原启动终端核对前台进程的 --database 与 DUTYDECK_DATABASE_URL。这个路径只代表本次 doctor 的配置，不能据此断定前台实际数据库未初始化。',
        verify: 'dutydeck status'
      };
    }
    return {
      id: 'database.reachable',
      label: '本地数据库',
      level: 'warn',
      detail: `尚未初始化（${path} 不存在）`,
      remedy: '数据库会在首次启动守护进程时自动创建并迁移。体检不会替你建库，以免留下一个空库掩盖真实状态。',
      command: 'dutydeck start',
      verify: 'dutydeck status'
    };
  }
  if (probe.error) {
    return {
      id: 'database.reachable',
      label: '本地数据库',
      level: 'fail',
      detail: `无法读取：${probe.error}`,
      remedy: `打开 ${path} 失败。检查该文件的属主与权限：应属于当前用户，目录权限 700、库文件 600；若文件已损坏，停掉守护进程后从 .pre-v10.bak 之类的备份恢复。`,
      command: `ls -l ${path}`,
      verify: `sqlite3 ${path} 'PRAGMA integrity_check'`
    };
  }
  return { id: 'database.reachable', label: '本地数据库', level: 'ok', detail: path };
}

/** 空闲页占比达到这个比例、且空闲空间不小于下限时提示一次停机 VACUUM。 */
const FREELIST_RATIO_HINT = 0.3;
const FREELIST_MIN_BYTES = 64 * 1024 * 1024;

/**
 * 库文件里的空闲页。历史数据清理只删行不做 VACUUM，删掉的空间留给后续写入复用，文件本身不会变小，
 * 部署前的数据库备份也按这个体积复制。占比高时提示停机窗口里手动 VACUUM；体检和服务都不会自动执行。
 */
export function checkDatabaseFreelist(probe: DatabaseProbeResult): DoctorCheck | undefined {
  const pages = probe.pages;
  if (!probe.exists || probe.error || !pages || pages.pageCount <= 0) return undefined;
  const ratio = pages.freelistCount / pages.pageCount;
  const freeBytes = pages.freelistCount * pages.pageSize;
  if (ratio < FREELIST_RATIO_HINT || freeBytes < FREELIST_MIN_BYTES) return undefined;
  const mib = (bytes: number) => `${Math.round(bytes / 1024 / 1024)}MB`;
  return {
    id: 'database.freelist',
    label: '数据库空闲页',
    level: 'info',
    detail: `${mib(freeBytes)} 是空闲页，占库文件 ${mib(pages.pageCount * pages.pageSize)} 的 ${Math.round(ratio * 100)}%`,
    remedy: '历史数据清理不做 VACUUM，文件不会自己变小。想缩小文件和部署备份，在停机窗口里按文档「停机 VACUUM」的步骤停服、备份后手动执行；服务运行时不要执行。',
    link: 'docs/zh/cli.md#vacuum'
  };
}

/**
 * 迁移漂移检查。
 *
 * expectedVersion 为 undefined 时降级 skip：`migrations` 目前并未从
 * @dutydeck/storage 的入口导出（实测 TS2305），拿不到期望头版本时如实说不知道，
 * 不要拿一个猜的数字去报「库过期」。
 */
export function checkSchema(probe: DatabaseProbeResult, expectedVersion?: number): DoctorCheck {
  if (!probe.exists || probe.error) {
    return { id: 'schema.migrations', label: '数据库迁移', level: 'skip', detail: '数据库不可读，跳过' };
  }
  if (expectedVersion === undefined) {
    return { id: 'schema.migrations', label: '数据库迁移', level: 'skip', detail: `已应用版本 ${probe.appliedVersion ?? 0}（期望版本未知，跳过比对）` };
  }
  const applied = probe.appliedVersion ?? 0;
  if (applied === expectedVersion) {
    return { id: 'schema.migrations', label: '数据库迁移', level: 'ok', detail: `版本 ${applied}` };
  }
  if (applied < expectedVersion) {
    return {
      id: 'schema.migrations',
      label: '数据库迁移',
      level: 'warn',
      detail: `已应用 ${applied}，当前代码期望 ${expectedVersion}`,
      remedy: '数据库结构比当前代码旧。迁移会在守护进程下次启动时自动补齐；重启一次即可。',
      command: 'dutydeck restart',
      verify: 'dutydeck doctor'
    };
  }
  return {
    id: 'schema.migrations',
    label: '数据库迁移',
    level: 'warn',
    detail: `已应用 ${applied}，高于当前代码期望的 ${expectedVersion}`,
    remedy: '数据库是更新版本的 Dutydeck 写下的，当前这份代码更旧，继续用可能读不懂新结构。请把 Dutydeck 升级到最新版本。',
    command: 'dutydeck update',
    verify: 'dutydeck --version'
  };
}

// ─── 5. dutydeck.dir ──────────────────────────────────────────────────────────

export interface DirectoryObservation {
  path: string;
  exists: boolean;
  writable: boolean;
  /** 无法取到（不存在 / 非 POSIX）时 undefined。 */
  mode?: number;
  posix: boolean;
  error?: string;
}

/** `.dutydeck/` 存放 access token 与飞书凭据，组/其他人可访问就是泄露面。 */
export function checkDutydeckDir(observation: DirectoryObservation): DoctorCheck {
  const { path, exists, writable, mode, posix } = observation;
  if (!exists) {
    return {
      id: 'dutydeck.dir',
      label: '.dutydeck 目录',
      level: 'warn',
      detail: `尚不存在：${path}`,
      remedy: '该目录会在首次启动时自动创建（权限 700）。它保存访问令牌与渠道凭据，不要手工放宽权限。',
      command: 'dutydeck start',
      verify: `ls -ld ${path}`
    };
  }
  if (!writable) {
    return {
      id: 'dutydeck.dir',
      label: '.dutydeck 目录',
      level: 'fail',
      detail: `不可写：${path}${observation.error ? `（${observation.error}）` : ''}`,
      remedy: `Dutydeck 需要写入 ${path}（数据库、令牌、日志都在这里）。把它的属主改回当前用户并收紧到 700。`,
      command: `chmod 700 ${path}`,
      verify: `ls -ld ${path}`
    };
  }
  // Windows 不用 POSIX mode 表达 ACL，chmod 在那里给不出等价保护，不做无意义的告警。
  if (posix && mode !== undefined && (mode & 0o077) !== 0) {
    const octal = (mode & 0o777).toString(8).padStart(3, '0');
    return {
      id: 'dutydeck.dir',
      label: '.dutydeck 目录',
      level: 'warn',
      detail: `权限过宽：${octal}（同组或其他用户可访问）`,
      remedy: `${path} 里保存着访问令牌与飞书应用凭据，当前权限 ${octal} 允许同组/其他用户读取。收紧为仅属主可访问。`,
      command: `chmod 700 ${path}`,
      verify: `ls -ld ${path}`
    };
  }
  const octal = mode === undefined ? undefined : (mode & 0o777).toString(8).padStart(3, '0');
  return { id: 'dutydeck.dir', label: '.dutydeck 目录', level: 'ok', detail: octal ? `${path}（${octal}）` : path };
}

// ─── 6. agents.detected / agents.auth ────────────────────────────────────────

export function checkAgents(agents: DoctorConfig['agents']): DoctorCheck {
  if (agents.length === 0) {
    return {
      id: 'agents.detected',
      label: 'Agent CLI',
      level: 'warn',
      detail: '未检测到任何已安装的 Agent CLI',
      remedy: 'Dutydeck 只驱动本机已安装的 Agent CLI。先安装其中任意一个（如 Claude Code、Codex、Gemini）并确认它在 PATH 里，再重新运行配置向导：它会列出检测到的 Agent，并让你选默认 Agent。',
      command: 'dutydeck setup',
      verify: 'dutydeck doctor'
    };
  }
  const listed = agents.map(agent => (agent.version ? `${agent.name} ${agent.version}` : agent.name)).join('、');
  return { id: 'agents.detected', label: 'Agent CLI', level: 'ok', detail: `${agents.length} 个：${listed}` };
}

/**
 * 认证状态刻意不猜。
 *
 * 各家 CLI 的登录态存放方式完全不同（keychain、~/.config 下的 json、环境变量），
 * 没有统一的判定方式；猜错会产生假告警，把本来能用的环境说成坏的，用户反而不敢用。
 * 所以只如实说明「这件事归各 CLI 自己管」并给出验证方式。
 */
export function checkAgentAuth(agents: DoctorConfig['agents']): DoctorCheck {
  // 刻意不用 agent.command 拼验证命令：ACPX 内置 agent 的 command 是 argv[0]，
  // 实际值往往是 `npx`，回显成「验证：npx」纯属误导。用名字点名让用户自己跑那个 CLI。
  const names = agents.map(agent => agent.name).join('、');
  return {
    id: 'agents.auth',
    label: 'Agent 认证',
    level: 'info',
    detail: names
      ? `Agent 的登录/认证由各 CLI 自己管理，Dutydeck 不代为判断；要确认登录态，直接在终端运行对应 CLI（${names}）`
      : 'Agent 的登录/认证由各 CLI 自己管理，Dutydeck 不代为判断；要确认登录态，直接在终端运行对应 CLI'
    // info 级不需要 remedy：这不是问题，只是说明责任边界。
  };
}

// ─── 7. lark.config / lark.listener ──────────────────────────────────────────

export interface LarkObservation {
  /** configs 表里 lark.bots 的原始值；undefined 表示未配置。 */
  raw?: string;
  /** 数据库不可读时为 true —— 与「确实没配」区分开。 */
  unavailable?: boolean;
}

export interface LarkCheckResult {
  checks: DoctorCheck[];
  /** 已解析出的机器人数量，供 listener 检查复用。 */
  botCount: number;
}

/**
 * 飞书配置检查。
 *
 * ⚠️ 刻意不调用 readLarkConfigs()：它在遇到需要迁移的旧记录时会**写回**
 * lark.bots，还会把 legacy 的 lark.credentials 迁移过去。体检读一下就改用户
 * 配置是不可接受的。这里自己 parse 原始值，再用纯函数 publicLarkConfigs 投影。
 *
 * 探针只检查密钥文件是否可用，配置检查只判断凭据是否存在。
 */
export function checkLark(observation: LarkObservation, listenerDisabled: boolean): LarkCheckResult {
  if (observation.unavailable) {
    return {
      botCount: 0,
      checks: [{ id: 'lark.config', label: '飞书配置', level: 'skip', detail: '数据库不可读，无法读取飞书配置' }]
    };
  }
  if (!observation.raw) {
    return {
      botCount: 0,
      checks: [{ id: 'lark.config', label: '飞书配置', level: 'skip', detail: '未配置飞书' }]
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(observation.raw);
  } catch {
    return {
      botCount: 0,
      checks: [{
        id: 'lark.config',
        label: '飞书配置',
        level: 'fail',
        detail: `${larkBotsConfigKey} 不是合法 JSON，飞书机器人不会被加载`,
        remedy: `configs 表里的 ${larkBotsConfigKey} 已损坏。重新走一遍配置向导覆盖它；App Secret 由向导隐藏输入（脚本里用 --lark-app-secret-fd），不会回显到终端。dutydeck secret set 管理的是身份预检用的另一类凭据，补不上它。`,
        command: 'dutydeck setup --lark-app-id <应用ID>',
        verify: 'dutydeck doctor --json'
      }],
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      botCount: 0,
      checks: [{
        id: 'lark.config',
        label: '飞书配置',
        level: 'fail',
        detail: `${larkBotsConfigKey} 不是数组，飞书机器人不会被加载`,
        remedy: `configs 表里的 ${larkBotsConfigKey} 结构异常（期望是数组）。重新走一遍配置向导覆盖它。`,
        command: 'dutydeck setup --lark-app-id <应用ID>',
        verify: 'dutydeck doctor --json'
      }],
    };
  }

  // 解析失败的条目：配置读取时原样保留、不加载，这里单独报出来，其余机器人照常检查。
  const broken = (parsed as unknown[]).filter(entry => larkBotEntryError(entry) !== undefined);
  const entries = (parsed as unknown[]).filter(entry => !broken.includes(entry)) as Array<Partial<StoredLarkConfig>>;
  const checks: DoctorCheck[] = [];
  if (broken.length > 0) {
    const ids = broken.map(entry => entry && typeof entry === 'object' ? (entry as { appId?: unknown }).appId : undefined).filter(id => typeof id === 'string').join('、');
    checks.push({
      id: 'lark.config-invalid',
      label: '飞书配置',
      level: 'fail',
      detail: `${broken.length} 个机器人配置无法解析，已原样保留但不会加载${ids ? `：${ids}` : ''}（${larkBotEntryError(broken[0])}）`,
      remedy: '其他机器人不受影响。用配置向导重新保存这个机器人（同一个 App ID）会替换掉坏条目。',
      command: `dutydeck setup --lark-app-id ${ids.split('、')[0] || '<应用ID>'}`,
      verify: 'dutydeck doctor --json'
    });
  }

  // 缺 appId / appSecret 的条目：normalizeStoredConfig 会静默丢弃它们，
  // 用户看到的就是「配了但没生效」，必须显式报出来。
  const missingSecret = entries.filter(entry => entry.appId && !String(entry.appSecret ?? '').trim());
  const missingAppId = entries.filter(entry => !entry.appId);
  const usable = entries.filter((entry): entry is StoredLarkConfig =>
    Boolean(entry.appId) && Boolean(String(entry.appSecret ?? '').trim()));

  if (missingSecret.length > 0) {
    const ids = missingSecret.map(entry => entry.appId).filter(Boolean).join('、');
    checks.push({
      id: 'lark.config',
      label: '飞书配置',
      level: 'fail',
      // 只报「缺失」这一事实，永不打印 secret 本身。
      detail: `${missingSecret.length} 个机器人缺少 App Secret：${ids}`,
      remedy: `缺少 App Secret 的飞书机器人会被静默忽略。重新运行向导补齐凭据：交互时隐藏输入 App Secret，脚本里用 --lark-app-secret-fd 从管道读，都不会回显到终端或进 shell 历史。dutydeck secret set 管理的是身份预检用的另一类凭据，补不上监听所需的 App Secret。`,
      command: `dutydeck setup --lark-app-id ${missingSecret[0]?.appId ?? '<应用ID>'}`,
      verify: 'dutydeck doctor --json'
    });
  } else if (missingAppId.length > 0) {
    checks.push({
      id: 'lark.config',
      label: '飞书配置',
      level: 'fail',
      detail: `${missingAppId.length} 个条目缺少 App ID，会被忽略`,
      remedy: '存在没有 App ID 的飞书配置条目，它们不会被加载。重新走配置向导覆盖这份配置。',
      command: 'dutydeck setup --lark-app-id <应用ID>',
      verify: 'dutydeck doctor --json'
    });
  } else {
    // publicLarkConfigs 是纯函数、同步、且本身就是「浏览器安全」的投影（不含 appSecret）。
    const view = publicLarkConfigs(usable, { listeningDisabled: listenerDisabled });
    const names = view.bots.map(bot => `${bot.name}（${bot.appId}）`).join('、');
    checks.push({
      id: 'lark.config',
      label: '飞书配置',
      level: 'ok',
      detail: `${view.bots.length} 个机器人：${names}（凭据齐备）`
    });

    const unconfirmed = view.bots.filter(bot => bot.listening && !larkExecutionConfirmed(bot));
    if (unconfirmed.length > 0) {
      checks.push({
        id: 'lark.full-trust',
        label: '飞书完全信任确认',
        level: 'warn',
        detail: `${unconfirmed.length} 个机器人已开启监听但未确认完全信任：${unconfirmed.map(bot => bot.appId).join('、')}`,
        remedy: '在 Web 面板中选择逐次询问模式，或在需要无人值守执行时确认完全信任。',
        command: `dutydeck setup --lark-app-id ${unconfirmed[0]?.appId ?? '<应用ID>'}`,
        verify: 'dutydeck doctor --json'
      });
    }
    const incomplete = view.bots.filter(bot => !bot.setupComplete);
    if (incomplete.length > 0) {
      checks.push({
        id: 'lark.setup-complete',
        label: '飞书配置完整度',
        level: 'warn',
        detail: `${incomplete.length} 个机器人尚未配完（缺默认 Agent 或执行模式未确认）：${incomplete.map(bot => bot.appId).join('、')}`,
        remedy: '补上默认 Agent，并选择逐次询问模式；如需无人值守执行，再确认完全信任。',
        command: `dutydeck setup --lark-app-id ${incomplete[0]?.appId ?? '<应用ID>'}`,
        verify: 'dutydeck doctor --json'
      });
    }
  }

  return { checks, botCount: usable.length };
}

export interface LarkListenerObservation {
  /** configs 表里 lark.bots 的原始值。 */
  raw?: string;
  /** 守护进程写的 lark.listener.status 原始值。 */
  status?: string;
  /** 正在运行的守护进程 pid，用来认出上一个进程留下的旧状态。 */
  pid?: number;
  /** 已识别未登记前台服务，但它没有可核验的 daemon 监听状态。 */
  unregisteredForeground?: boolean;
  now: Date;
}

/**
 * 对比「应该监听」和「实际连上」：配置里开了监听、执行模式已确认的机器人，
 * 必须出现在守护进程上报的已连接列表里，否则报失败并写出最近一次错误和下次重连时间。
 */
export function checkLarkListener(botCount: number, daemonRunning: boolean, listenerDisabled: boolean, observation: LarkListenerObservation): DoctorCheck {
  let parsed: unknown;
  try { parsed = JSON.parse(observation.raw ?? '[]'); } catch { parsed = undefined; }
  // lark.bots 坏掉由 lark.config 报 fail；缺凭据的条目不会被加载，也不算应该监听。
  const expected = (Array.isArray(parsed) ? parsed as Array<Partial<StoredLarkConfig> | null> : [])
    .filter((bot): bot is Partial<StoredLarkConfig> & { appId: string } => Boolean(bot && typeof bot.appId === 'string' && bot.appId
      && String(bot.appSecret ?? '').trim() && bot.listening === true && larkExecutionConfirmed(bot)));
  if (listenerDisabled) {
    return {
      id: 'lark.listener',
      label: '飞书监听',
      level: 'warn',
      detail: '本进程环境里 DUTYDECK_DISABLE_LARK_LISTENER=true，监听已关闭',
      remedy: observation.unregisteredForeground
        ? '请在原启动终端按 Ctrl-C 停止该前台进程，去掉原环境里的 DUTYDECK_DISABLE_LARK_LISTENER 或原命令里的 --no-lark-listen，再按其余原参数重新启动。'
        : '环境变量 DUTYDECK_DISABLE_LARK_LISTENER=true 会让本进程完全不建立飞书长连接（等价于 --no-lark-listen）。要恢复监听，去掉该变量后重启守护进程。',
      ...(observation.unregisteredForeground ? {} : { command: 'unset DUTYDECK_DISABLE_LARK_LISTENER && dutydeck restart' }),
      verify: 'dutydeck doctor --json'
    };
  }
  if (botCount === 0) {
    return { id: 'lark.listener', label: '飞书监听', level: 'skip', detail: '未配置飞书，无需监听' };
  }
  if (observation.unregisteredForeground) {
    if (!expected.length) return { id: 'lark.listener', label: '飞书监听', level: 'skip', detail: '没有开启监听的机器人' };
    return {
      id: 'lark.listener',
      label: '飞书监听',
      level: 'warn',
      detail: '已配置飞书；未登记进程，连接状态无法由 daemon 记录核验',
      remedy: '请在该前台进程的启动终端核对飞书监听日志。本检查不会据此判断已经连接或连接失败。',
      verify: 'dutydeck status'
    };
  }
  if (!daemonRunning) {
    return {
      id: 'lark.listener',
      label: '飞书监听',
      level: 'warn',
      detail: '已配置飞书，但守护进程未运行，监听不可能是活的',
      remedy: '飞书长连接由守护进程持有。进程没跑起来时，机器人收不到任何消息。启动守护进程后监听才会建立。',
      command: 'dutydeck start',
      verify: 'dutydeck status'
    };
  }
  if (!expected.length) return { id: 'lark.listener', label: '飞书监听', level: 'skip', detail: '没有开启监听的机器人' };
  let status: Partial<LarkListenerStatus> | undefined;
  try { status = observation.status ? JSON.parse(observation.status) as Partial<LarkListenerStatus> : undefined; } catch { status = undefined; }
  if (!status || status.pid !== observation.pid) {
    return {
      id: 'lark.listener',
      label: '飞书监听',
      level: 'warn',
      detail: '守护进程在运行，但没有上报飞书监听的连接状态，确认不了机器人是否连上',
      remedy: '旧版本的守护进程不上报连接状态，以 --no-lark-listen 启动的守护进程不建立监听。升级后重启一次守护进程，再重跑体检。',
      command: 'dutydeck restart',
      verify: 'dutydeck doctor --json'
    };
  }
  const active = new Set(Array.isArray(status.active) ? status.active : []);
  const retrying = new Map((Array.isArray(status.retrying) ? status.retrying : []).map(item => [item.appId, item]));
  const reconnecting = new Map((Array.isArray(status.reconnecting) ? status.reconnecting : []).map(item => [item.appId, item]));
  const missing = expected.filter(bot => !active.has(bot.appId));
  if (!missing.length) return { id: 'lark.listener', label: '飞书监听', level: 'ok', detail: `守护进程在运行，${expected.length} 个机器人的监听已连上` };
  const lines = missing.map(bot => {
    const name = `${bot.name?.trim() || bot.displayName?.trim() || '机器人'}（${bot.appId}）`;
    const reconnect = reconnecting.get(bot.appId);
    if (reconnect?.since) {
      const disconnected = `${name}连接已断开约 ${Math.max(0, Math.floor((observation.now.getTime() - Date.parse(reconnect.since)) / 1000))} 秒`;
      return reconnect.rebuiltAt ? `${disconnected}；Dutydeck 已在 ${reconnect.rebuiltAt} 重建长连接，仍未恢复` : `${disconnected}，正在自动重连`;
    }
    const retry = retrying.get(bot.appId);
    if (!retry) return `${name}没连上，守护进程还没有记录到连接结果`;
    const seconds = Math.ceil((Date.parse(retry.nextRetryAt) - observation.now.getTime()) / 1000);
    return `${name}最近一次错误：${retry.error}；${seconds > 0 ? `约 ${seconds} 秒后重连` : '正在重连'}`;
  });
  return {
    id: 'lark.listener',
    label: '飞书监听',
    level: 'fail',
    detail: `${missing.length} 个机器人应该监听但没连上，收不到飞书消息。${lines.join('；')}`,
    remedy: '守护进程会自动重连：连上之后断线由飞书 SDK 自己重连；启动失败或 SDK 放弃重连后，第一次在 30 秒后，之后间隔翻倍，最长 5 分钟。按上面的错误检查 App Secret、网络和飞书开放平台的长连接订阅设置；修好后在 Web 面板重新保存一次这个机器人，会立即重连。',
    verify: 'dutydeck doctor --json'
  };
}

// ─── 7a. lark.external_groups ────────────────────────────────────────────────

/**
 * 读不到「是不是外部群」的群：这些群暂按内部群处理，只有发消息的人能看出来自别的租户时才拒绝。
 * 全都读得到、或机器人本来就允许在外部群响应时不出这一项。
 */
export function checkLarkExternalGroups(raw: string | undefined, values: Readonly<Record<string, string | undefined>>): DoctorCheck | undefined {
  let bots: Array<Partial<StoredLarkConfig> | null>;
  try { bots = JSON.parse(raw ?? '[]'); } catch { return undefined; }
  if (!Array.isArray(bots)) return undefined;
  const affected = bots.flatMap(bot => {
    if (!bot?.appId || bot.listening !== true || externalGroupAllowed(bot, {})) return [];
    const count = Object.entries(values).filter(([key, value]) => {
      const facts = key.startsWith(`${allChatFactsPrefix}${bot.appId}.`) ? parseChatFacts(value) : undefined;
      return facts && !facts.p2p && facts.external === undefined;
    }).length;
    return count ? [`${bot.name?.trim() || bot.displayName?.trim() || '机器人'}（${bot.appId}）${count} 个群`] : [];
  });
  if (!affected.length) return undefined;
  return { id: 'lark.external_groups', label: '外部群识别', level: 'warn',
    detail: `读不到是不是外部群：${affected.join('、')}。这些群暂按内部群处理，其他租户的人发消息仍会被拒绝，但表情、定时和委托分辨不出外部群`,
    remedy: '在飞书开放平台确认应用有「获取群组信息」权限（im:chat:readonly）并已发布版本，然后在 Dutydeck Web 的群聊页同步群列表。',
    verify: 'dutydeck doctor --json' };
}

// ─── 7a1. lark.bot_admins ────────────────────────────────────────────────────

/** 已接入群管理但一个管理员都没有的机器人；没接入的按成员白名单判断，不提示。 */
export function checkLarkBotAdmins(raw: string | undefined, values: Readonly<Record<string, string | undefined>>, botsWithAdmin: readonly string[] | undefined): DoctorCheck | undefined {
  let bots: Array<Partial<StoredLarkConfig> | null>;
  try { bots = JSON.parse(raw ?? '[]'); } catch { return undefined; }
  if (!Array.isArray(bots) || !botsWithAdmin) return undefined;
  const missing = bots.flatMap(bot => {
    if (!bot?.appId || bot.listening !== true) return [];
    let channelBotId: unknown;
    try { channelBotId = (JSON.parse(values[ownerKey(bot.appId)] ?? 'null') as { channelBotId?: unknown } | null)?.channelBotId; } catch { return []; }
    return typeof channelBotId === 'string' && !botsWithAdmin.includes(channelBotId) ? [`${bot.name?.trim() || bot.displayName?.trim() || '机器人'}（${bot.appId}）`] : [];
  });
  if (!missing.length) return undefined;
  return { id: 'lark.bot_admins', label: '机器人管理员', level: 'warn',
    detail: `还没有管理员：${missing.join('、')}。在飞书里没有人能以管理员身份${botAdminAbilities}，也没有人能记住工作区审批`,
    remedy: '在 Dutydeck Web 的机器人页「机器人管理员」里添加，或在宿主机终端运行 dutydeck settings bot admin add <App ID> <open_id 或邮箱>。',
    verify: 'dutydeck doctor --json' };
}

// ─── 7a2. lark.voice ─────────────────────────────────────────────────────────

/** 开了语音消息转文字但本机没有 ffmpeg 时提示；飞书侧的权限离线查不到，写在处理办法里。 */
export function checkLarkVoice(raw: string | undefined, hasFfmpeg: () => boolean): DoctorCheck | undefined {
  let bots: Array<Partial<StoredLarkConfig> | null>;
  try { bots = JSON.parse(raw ?? '[]'); } catch { return undefined; }
  if (!Array.isArray(bots)) return undefined;
  const enabled = bots.flatMap(bot => bot?.appId && bot.listening === true && bot.voiceTranscription === true
    ? [`${bot.name?.trim() || bot.displayName?.trim() || '机器人'}（${bot.appId}）`] : []);
  if (!enabled.length || hasFfmpeg()) return undefined;
  return { id: 'lark.voice', label: '语音消息转文字', level: 'warn',
    detail: `已开启但当前终端的 PATH 里找不到 ffmpeg：${enabled.join('、')}。收到语音时不会启动 Agent`,
    remedy: '在运行 Dutydeck 的电脑上安装 ffmpeg，并确认守护进程的 PATH 能找到它；应用还需要 speech_to_text:speech 权限（飞书免费版不支持）。不需要语音功能时在机器人设置里关掉。',
    verify: 'ffmpeg -version' };
}

// ─── 7b. lark.memory ─────────────────────────────────────────────────────────

export interface LarkMemoryObservation {
  /** configs 表里 lark.bots 的原始值；undefined 表示未配置。 */
  raw?: string;
  /** 探针读到的键值，含 `lark.memory.state.*` 前缀键。 */
  values?: Readonly<Record<string, string | undefined>>;
  /** 数据库不可读时为 true。 */
  unavailable?: boolean;
}

/** 体检只关心的状态字段；其余字段（发送人、消息编号等）一律不读，自然也不会进报告。 */
interface MemoryPoolState {
  pendingTurns?: Array<{ senderKind?: unknown } | null>;
  lastExtractionAt?: unknown;
  running?: { kind?: unknown; startedAt?: unknown } | null;
  lastRun?: { ok?: unknown; error?: unknown } | null;
  migratedTo?: unknown;
}

const memoryTime = (value: unknown) => typeof value === 'string' && value ? value.slice(0, 16).replace('T', ' ') : '尚未提取';

/**
 * 会话记忆后台提取是否停摆：已完成、应该提取的轮次攒够一次提取的量，却既没有提取成功、
 * 也没有明确的跳过原因时标黄。
 *
 * 明确的跳过原因不算停摆：机器人发起的轮次本来就不作为记忆来源；关闭了自动提取的机器人
 * 只在 /memory consolidate 时提取；提取正在进行（未超过陈旧阈值）说明管线还活着。
 *
 * 只 parse 原始 JSON，不经 LarkMemoryStore：它的读路径会顺手把旧的按群账本迁移进群池（写库）。
 */
export function checkLarkMemory(observation: LarkMemoryObservation, now: Date): DoctorCheck {
  const base = { id: 'lark.memory', label: '飞书会话记忆提取' } as const;
  if (observation.unavailable) return { ...base, level: 'skip', detail: '数据库不可读，无法读取会话记忆状态' };
  if (!observation.raw) return { ...base, level: 'skip', detail: '未配置飞书' };
  let parsed: unknown;
  try { parsed = JSON.parse(observation.raw); } catch { parsed = undefined; }
  // lark.bots 坏掉由 lark.config 报 fail，这里不重复报。
  const bots = (Array.isArray(parsed) ? parsed : []) as Array<Partial<StoredLarkConfig> | null>;
  const enabled = bots.filter((bot): bot is Partial<StoredLarkConfig> & { appId: string } =>
    Boolean(bot && typeof bot.appId === 'string' && bot.appId && larkMemoryEnabled(bot)));
  if (!enabled.length) return { ...base, level: 'skip', detail: '没有开启会话记忆的飞书机器人' };

  const stalled: string[] = [];
  const observed: string[] = [];
  const keys = Object.keys(observation.values ?? {}).sort();
  for (const bot of enabled) {
    const prefix = `${larkMemoryStatePrefix}${bot.appId}.`;
    const name = `${bot.name?.trim() || bot.displayName?.trim() || '机器人'}（${bot.appId}）`;
    for (const key of keys) {
      const raw = observation.values?.[key];
      if (!key.startsWith(prefix) || !raw) continue;
      let state: MemoryPoolState;
      try { state = JSON.parse(raw) as MemoryPoolState; } catch { continue; }
      // 已并入群池的旧按群状态只剩迁移占位，不再代表任何池。
      if (!state || typeof state !== 'object' || Array.isArray(state) || typeof state.migratedTo === 'string') continue;
      const pool = key.slice(prefix.length);
      const where = `${name}${pool === 'groups' ? '群共享池' : `聊天 ${pool}`}`;
      const human = (Array.isArray(state.pendingTurns) ? state.pendingTurns : []).filter(turn => turn?.senderKind !== 'bot').length;
      const startedAt = typeof state.running?.startedAt === 'string' ? Date.parse(state.running.startedAt) : Number.NaN;
      const running = state.running?.kind === 'extraction' && now.getTime() - startedAt < larkMemoryPipelineRules.staleRunningMs;
      const manual = bot.memoryAutoExtract === false;
      const lastSuccess = memoryTime(state.lastExtractionAt);
      if (!manual && !running && human >= larkMemoryPipelineRules.extractionTurns) {
        const failed = state.lastRun && state.lastRun.ok === false
          ? `，上次运行失败 ${larkMemoryErrorLabel(typeof state.lastRun.error === 'string' ? state.lastRun.error : undefined)}` : '';
        stalled.push(`${where}：连续 ${human} 轮已完成的任务没有提取成功，上次成功提取 ${lastSuccess}${failed}`);
      }
      observed.push(`${where} 上次成功提取 ${lastSuccess}${manual ? '（已关闭自动提取）' : running ? '（提取进行中）' : ''}`);
    }
  }

  if (stalled.length) {
    return {
      ...base,
      level: 'warn',
      detail: stalled.join('；'),
      remedy: '在对应群里 @ 机器人说任意一句，下一轮结束后会自动补跑提取；也可以直接让它整理记忆（或发送 /memory consolidate）。持续失败时，查看守护进程日志里的『记忆作业等待恢复或退避』。',
      verify: 'dutydeck doctor --json'
    };
  }
  if (!observed.length) return { ...base, level: 'skip', detail: '开启会话记忆的机器人还没有记下过任何轮次' };
  return { ...base, level: 'ok', detail: observed.join('；') };
}

// ─── 7c. usage.unpriced ─────────────────────────────────────────────────────

const botModelKeys = ['defaultModel', 'fallbackModel', 'memoryModel', 'teamMemoryModel', 'decisionModel', 'responseModel'] as const;

/**
 * 价格表覆盖不到的型号。用量上限按花费累计，没有单价的型号花费算不出来，上限对它们不起作用。
 * 两个来源，判定都用账本的同一套型号匹配（modelHasPrice）：
 * - lark.bots 里配置的型号。别名（opus 等）由运行时解析成完整型号后才计价，单看配置判断不了，这里跳过；
 * - 近期用量记录里因型号未知记为未定价的型号（账本实际计价用的型号，含运行时上报的完整型号），
 *   按当前价格表再判一次，之后补了价的不再报。
 */
export function checkUnpricedModels(rawBots: string | undefined, pricing: UsagePricing, recordedUnpriced: readonly string[] = []): DoctorCheck | undefined {
  let parsed: unknown;
  try { parsed = rawBots ? JSON.parse(rawBots) : undefined; } catch { parsed = undefined; }
  const unpriced = new Set<string>();
  for (const bot of Array.isArray(parsed) ? parsed : []) {
    if (!bot || typeof bot !== 'object') continue;
    for (const key of botModelKeys) {
      const model = (bot as Record<string, unknown>)[key];
      if (typeof model === 'string' && model.trim() && !isRuntimeModelAlias(model) && !modelHasPrice(pricing, model.trim())) unpriced.add(model.trim());
    }
  }
  for (const model of recordedUnpriced) {
    if (model.trim() && !modelHasPrice(pricing, model.trim())) unpriced.add(model.trim());
  }
  if (unpriced.size === 0) return undefined;
  return {
    id: 'usage.unpriced',
    label: '用量定价',
    level: 'warn',
    detail: `以下模型未定价，用量上限对它们无效：${[...unpriced].join('、')}`,
    remedy: '这些型号（来自机器人配置或近 30 天的用量记录）不在价格表里，用量记为“未定价”，月度用量上限不会计入它们的花费。用 DUTYDECK_USAGE_PRICING_EXTRA_JSON 只给这几个型号补上单价后重启（也可以用 DUTYDECK_USAGE_PRICING_JSON 整表覆盖，需包含原有型号）；不需要限额时可忽略。'
  };
}

// ─── 8. access.posture / access.token ────────────────────────────────────────

export type AccessMode = 'local' | 'token' | 'open';

export interface PostureObservation {
  mode: AccessMode;
  host: string;
  port: number;
  authEnabled: boolean;
  /** 正在运行的守护进程的实际 host/port/auth；与配置不一致时单独报出来。 */
  runningHost?: string;
  runningPort?: number;
  runningAuthEnabled?: boolean;
  /** 已识别前台；认证调整只能回到原启动终端，daemon 命令不会改变它。 */
  unregisteredForeground?: boolean;
}

export function checkAccessPosture(observation: PostureObservation): DoctorCheck {
  const { mode, host, port, authEnabled } = observation;
  if (mode === 'open') {
    // 认证关闭 + 非回环绑定 = 整个网络都能开终端、驱动 Agent。这是最危险的姿态。
    return {
      id: 'access.posture',
      label: '访问姿态',
      level: 'fail',
      detail: `认证已关闭且监听在 ${host}:${port}（非仅本机）——同网络任何人都能打开终端并驱动 Agent`,
      remedy: observation.unregisteredForeground
        ? '这等于把本机 shell 和所有 Agent 的控制权敞开给整个网络。请在原启动终端按 Ctrl-C 停止该进程，再用原启动参数开启认证或改回 --local-only；本次 doctor 无法核验原进程的实际认证参数。'
        : '这等于把本机 shell 和所有 Agent 的控制权敞开给整个网络，没有 --unsafe-no-auth 时服务会拒绝启动。二选一：设置访问密码并重新开启访问认证（去掉 --no-auth 或 .env 里的 DUTYDECK_AUTH=false），或改回只监听本机（dutydeck setup --local-only）。',
      ...(observation.unregisteredForeground ? {} : { command: 'dutydeck auth password set' }),
      verify: 'dutydeck doctor --json'
    };
  }
  if (mode === 'local' && !authEnabled) {
    return {
      id: 'access.posture',
      label: '访问姿态',
      level: 'warn',
      detail: `认证已关闭，但只监听 ${host}（仅本机可达）`,
      remedy: observation.unregisteredForeground
        ? '当前只有本机能连，风险有限；但本机上的任何进程/用户都能无凭据操作 Dutydeck。请在原启动终端按 Ctrl-C 停止该进程，再用原启动参数加 --auth 重新启动；本次 doctor 无法核验原进程的实际认证参数。'
        : '当前只有本机能连，风险有限；但本机上的任何进程/用户都能无凭据操作 Dutydeck。若这台机器不是你独占的，请开启访问认证。',
      ...(observation.unregisteredForeground ? {} : { command: 'dutydeck restart --auth' }),
      verify: 'dutydeck doctor --json'
    };
  }
  if (mode === 'local') {
    return { id: 'access.posture', label: '访问姿态', level: 'ok', detail: `仅本机（${host}:${port}），认证开启` };
  }
  return {
    id: 'access.posture',
    label: '访问姿态',
    level: 'ok',
    detail: `监听 ${host}:${port}，访问认证开启（远程访问需带令牌，用 dutydeck auth token 获取）`
  };
}

/** 配置里的姿态 vs 正在跑的守护进程的姿态。不一致说明改了配置但没重启。 */
export function checkPostureDrift(observation: PostureObservation): DoctorCheck | undefined {
  const { host, port, authEnabled, runningHost, runningPort, runningAuthEnabled } = observation;
  if (runningHost === undefined && runningPort === undefined && runningAuthEnabled === undefined) return undefined;
  const hostDrift = runningHost !== undefined && runningHost !== host;
  const portDrift = runningPort !== undefined && runningPort !== port;
  const authDrift = runningAuthEnabled !== undefined && runningAuthEnabled !== authEnabled;
  if (!hostDrift && !portDrift && !authDrift) return undefined;
  const parts = [
    hostDrift ? `监听地址：运行中 ${runningHost} ≠ 配置 ${host}` : undefined,
    portDrift ? `监听端口：运行中 ${runningPort} ≠ 配置 ${port}` : undefined,
    authDrift ? `访问认证：运行中${runningAuthEnabled ? '开启' : '关闭'} ≠ 配置${authEnabled ? '开启' : '关闭'}` : undefined
  ].filter(Boolean).join('；');
  return {
    id: 'access.drift',
    label: '运行态与配置不一致',
    level: 'warn',
    detail: parts,
    remedy: '正在运行的守护进程用的是启动时的配置，之后的配置改动不会自动生效——你看到的行为仍是旧配置。重启守护进程让新配置生效。',
    command: 'dutydeck restart',
    verify: 'dutydeck status'
  };
}

export interface TokenObservation {
  mode: AccessMode;
  /** 是否存在非空令牌。绝不携带令牌本身。 */
  present: boolean;
  /** 数据库不可读时无法判断。 */
  unknown?: boolean;
}

/**
 * token 模式下缺令牌是 fail-closed 的真故障：每个非豁免请求都会 401。
 * 只判断存在性 —— 令牌值永不出现在报告里。
 */
export function checkAccessToken(observation: TokenObservation): DoctorCheck {
  if (observation.mode !== 'token') {
    return {
      id: 'access.token',
      label: '访问令牌',
      level: 'skip',
      detail: observation.mode === 'local' ? '仅本机模式，不需要令牌' : '认证已关闭，不使用令牌'
    };
  }
  if (observation.unknown) {
    return { id: 'access.token', label: '访问令牌', level: 'skip', detail: '数据库不可读，无法确认令牌是否存在' };
  }
  if (!observation.present) {
    return {
      id: 'access.token',
      label: '访问令牌',
      level: 'fail',
      detail: '认证已开启但没有访问令牌，所有请求都会被拒绝（401）',
      remedy: '访问认证开着却没有令牌，等于谁都进不来。生成一个令牌（守护进程首次启动时也会自动生成一个）。',
      command: 'dutydeck auth token',
      verify: 'dutydeck auth token'
    };
  }
  return { id: 'access.token', label: '访问令牌', level: 'ok', detail: '已存在（值不在此显示，用 dutydeck auth token 查看）' };
}

// ─── 9. port.conflict ────────────────────────────────────────────────────────

export interface PortObservation {
  host: string;
  port: number;
  outcome: PortProbeOutcome;
  /** 占用者是不是我们自己的守护进程。 */
  ownDaemon: boolean;
  /** 占用者是不是刚通过双健康端点识别的未登记前台服务。 */
  ownForeground?: boolean;
}

/** 查占用者的命令按平台给：Linux 上 lsof 常常没装。 */
function holderCommand(port: number, platform: string): string {
  return platform === 'linux'
    ? `ss -ltnp 'sport = :${port}'`
    : `lsof -iTCP:${port} -sTCP:LISTEN -n -P`;
}

export function checkPort(observation: PortObservation, platform: string): DoctorCheck {
  const { host, port, outcome, ownDaemon, ownForeground } = observation;
  if (outcome === 'occupied' && ownDaemon) {
    // 占用者就是我们自己 —— 这正是健康状态，不是冲突。
    return { id: 'port.conflict', label: '端口占用', level: 'ok', detail: `${port} 由本机 Dutydeck 守护进程占用（就是它自己）` };
  }
  if (outcome === 'occupied' && ownForeground) {
    return { id: 'port.conflict', label: '端口占用', level: 'ok', detail: `${port} 由未登记 Dutydeck 前台服务占用` };
  }
  if (outcome === 'occupied') {
    return {
      id: 'port.conflict',
      label: '端口占用',
      level: 'fail',
      detail: `${host}:${port} 已被其他进程占用，Dutydeck 起不来`,
      remedy: `端口 ${port} 被别的程序占着，而它不是 Dutydeck 的守护进程。要么停掉那个程序，要么把 Dutydeck 换到别的端口。`,
      command: `dutydeck setup --port <其他端口>`,
      verify: holderCommand(port, platform)
    };
  }
  if (outcome === 'unknown') {
    return {
      id: 'port.conflict',
      label: '端口占用',
      level: 'warn',
      detail: `${host}:${port} 占用情况探测不出来（可能是权限不足或探测超时）`,
      remedy: `无法确认端口 ${port} 是否可用（低于 1024 的端口通常需要特权，也可能是探测超时）。手工确认一下谁在监听。`,
      command: holderCommand(port, platform),
      verify: 'dutydeck status'
    };
  }
  return { id: 'port.conflict', label: '端口占用', level: 'ok', detail: `${host}:${port} 可用` };
}

// ─── 10. platform.pickers ────────────────────────────────────────────────────

/** 与 system-routes.ts 的 `platform === 'darwin'` 保持一致（只复刻这一行判断，不打 HTTP）。 */
export function checkPlatformPickers(platform: string): DoctorCheck {
  if (platform === 'darwin') {
    return { id: 'platform.pickers', label: '原生目录选择器', level: 'ok', detail: 'macOS：可在面板里图形化选择目录与文件' };
  }
  return {
    id: 'platform.pickers',
    label: '原生目录选择器',
    level: 'info',
    detail: `${platform} 平台没有原生选择器，工作目录需要手工输入绝对路径`,
    verify: 'dutydeck setup --cwd <绝对路径>'
  };
}

// ─── 11. autostart ──────────────────────────────────────────────────────────

export function checkAutostart(result: DoctorAutostartResult | undefined, username: string): DoctorCheck[] {
  if (!result) {
    // autostart 模块尚未落地或加载失败时如实 skip，绝不让体检整体崩掉。
    return [{ id: 'autostart', label: '开机自启', level: 'skip', detail: '开机自启模块不可用，跳过' }];
  }
  const state = result.state;
  if (state.supported === false) {
    return [{
      id: 'autostart',
      label: '开机自启',
      level: 'info',
      detail: `${state.platform ?? '当前'} 平台不支持自动注册开机自启（仅 macOS launchd 与 Linux user systemd）`,
      verify: 'dutydeck start'
    }];
  }
  const checks: DoctorCheck[] = [];
  if (!state.enabled) {
    checks.push({
      id: 'autostart',
      label: '开机自启',
      level: 'info',
      detail: '未注册：重启或重新登录后 Dutydeck 不会自动起来',
      remedy: '若希望开机/登录后自动拉起 Dutydeck，注册开机自启（只登记引导钩子，不会立刻启动服务）。',
      command: 'dutydeck autostart enable',
      verify: 'dutydeck autostart status'
    });
    return checks;
  }
  checks.push({
    id: 'autostart',
    label: '开机自启',
    level: 'ok',
    detail: `已注册${state.unitPath ? `：${state.unitPath}` : ''}`
  });
  if (state.stale) {
    checks.push({
      id: 'autostart.stale',
      label: '开机自启已漂移',
      level: 'warn',
      detail: `磁盘上的启动配置与当前 node / dutydeck 路径不一致${state.unitPath ? `（${state.unitPath}）` : ''}`,
      remedy: '换过 node 版本或升级过 npm 包后，已登记的启动路径会静默失效——重启后服务再也起不来，且不会有任何报错。重新执行一次 enable 即可用当前路径刷新。',
      command: 'dutydeck autostart enable',
      verify: 'dutydeck autostart status'
    });
  }
  if (state.pathDiffers) {
    // 只是提示，不算漂移：重跑 enable 只会把缺少的目录并进去，不会去掉 unit 里已有且仍存在的目录。
    const kind = state.platform === 'darwin' ? 'plist' : 'unit';
    checks.push({
      id: 'autostart.path',
      label: '开机自启 PATH',
      level: 'info',
      detail: `${kind} 的 PATH 缺少当前 shell PATH 或 node 所在的目录，不影响启动；重跑 dutydeck autostart enable 会把它们并进去，${kind} 里已有且仍存在的目录会保留`
    });
  }
  if (state.platform === 'linux' && state.lingerEnabled === false) {
    checks.push({
      id: 'autostart.linger',
      label: 'systemd linger',
      level: 'warn',
      detail: '未开启 linger：注销当前登录会话后服务会被系统杀掉',
      remedy: 'user systemd 默认在用户注销时回收其所有服务。要让 Dutydeck 跨注销/重启常驻，需要为该用户开启 linger（可能需要 sudo）。',
      command: `loginctl enable-linger ${username}`,
      verify: `loginctl show-user ${username} --property=Linger`
    });
  }
  return checks;
}

// ─── 11b. terminal.backend ──────────────────────────────────────────────────

export interface TerminalBackendObservation {
  /** 配置解析失败时不能拿兜底的空 agents 猜成默认 tmux。 */
  configError?: string;
  database: Pick<DatabaseProbeResult, 'exists' | 'error'>;
  /** configs 表里的 dutydeck.terminal_backend 原始值。 */
  backend?: string;
  agents: DoctorConfig['agents'];
}

export type TerminalBackendPlan =
  | { action: 'probe'; backend: 'tmux' }
  | { action: 'skip'; reason: 'config' | 'database' | 'herdr' }
  | { action: 'info'; reason: 'acp' };

export function planTerminalBackend(observation: TerminalBackendObservation): TerminalBackendPlan {
  if (observation.configError !== undefined) return { action: 'skip', reason: 'config' };
  if (observation.database.error) return { action: 'skip', reason: 'database' };
  // 没有库就是首次使用前的状态，和键不存在一样使用产品默认值，不算“读失败”。
  const backend = observation.database.exists ? observation.backend ?? 'tmux' : 'tmux';
  if (backend === 'herdr') return { action: 'skip', reason: 'herdr' };
  if (backend !== 'tmux') return { action: 'skip', reason: 'config' };
  if (observation.agents.length > 0 && observation.agents.every(agent => agent.protocol !== 'pty-cli')) {
    return { action: 'info', reason: 'acp' };
  }
  return { action: 'probe', backend: 'tmux' };
}

const terminalBackendBase = { id: 'terminal.backend', label: '终端后端' } as const;

export function checkTerminalBackend(plan: TerminalBackendPlan, result?: TerminalBackendProbeResult): DoctorCheck {
  if (plan.action === 'info') {
    return { ...terminalBackendBase, level: 'info', detail: '已配置的 Agent 全部使用 ACP，无需 tmux 终端后端，未执行 tmux 探测' };
  }
  if (plan.action === 'skip') {
    if (plan.reason === 'herdr') {
      return { ...terminalBackendBase, level: 'skip', detail: `${TERMINAL_BACKEND_CONFIG_KEY}=herdr，使用 Herdr，未执行 tmux smoke` };
    }
    if (plan.reason === 'database') {
      return { ...terminalBackendBase, level: 'skip', detail: `数据库不可读，无法确认 ${TERMINAL_BACKEND_CONFIG_KEY}，未猜测终端后端` };
    }
    return { ...terminalBackendBase, level: 'skip', detail: '配置不可用或终端后端设置无效，未猜测终端后端，也未执行 tmux 探测' };
  }

  const probe = result!;
  let check: DoctorCheck;
  if (probe.status === 'ok') {
    check = { ...terminalBackendBase, level: 'ok', detail: `${probe.version}；私有 socket 创建、精确会话核验与退出均通过` };
  } else if (probe.status === 'not_found') {
    check = {
      ...terminalBackendBase,
      level: 'fail',
      detail: 'PATH 中找不到 tmux，可执行文件尚未安装或守护进程 PATH 不完整',
      remedy: 'PTY CLI 会话默认需要 tmux。请用系统包管理器安装 tmux，或把包含可执行 tmux 的目录加入启动 Dutydeck 时的 PATH；体检不会自动安装。',
      command: 'command -v tmux',
      verify: 'dutydeck doctor --json'
    };
  } else if ((probe.status === 'failed' || probe.status === 'timeout') && probe.stage === 'cleanup') {
    check = {
      ...terminalBackendBase,
      level: 'warn',
      detail: `tmux 私有会话核验已通过，但清理${probe.status === 'timeout' ? '超时' : '失败'}：${probe.detail}${probe.tempDir ? `（临时目录 ${probe.tempDir}）` : ''}`,
      remedy: '私有 tmux server 可能仍在运行，所以保留了 socket 临时目录，没有删除可能仍连接活 server 的入口。请只检查并结束本次探测的私有 server，确认退出后再删除该目录。',
      verify: 'dutydeck doctor --json'
    };
  } else if (probe.status === 'timeout') {
    const stage = { version: 'tmux -V', create: '创建私有会话', verify: '核验精确会话', cleanup: '清理私有会话' }[probe.stage];
    check = {
      ...terminalBackendBase,
      level: 'warn',
      detail: `${stage}探测超时：${probe.detail}`,
      remedy: 'tmux 或系统响应较慢，超时本身不代表安装损坏。请稍后重跑体检，并在终端直接确认 tmux -V 能正常返回；探测只使用私有 socket，不影响已有 tmux 会话。',
      command: 'tmux -V',
      verify: 'dutydeck doctor --json'
    };
  } else {
    const stage = {
      prepare: '准备私有探测目录',
      version: '执行 tmux -V',
      create: '在私有 socket 上创建会话',
      verify: '核验刚创建的精确会话',
      cleanup: '清理私有会话'
    }[probe.stage];
    check = {
      ...terminalBackendBase,
      level: 'fail',
      detail: `${stage}失败：${probe.detail}`,
      remedy: probe.stage === 'version'
        ? 'tmux 已找到但不能执行。请检查文件的可执行权限、安装是否完整，以及启动 Dutydeck 时的 PATH；修复后重跑体检。体检不会自动安装或修改 tmux。'
        : '请确认当前用户对系统临时目录可写、tmux 安装完整且能创建会话，然后重跑体检。探测只使用私有 TMUX_TMPDIR 与 -S socket，不会连接或停止已有 tmux 会话。',
      verify: 'dutydeck doctor --json'
    };
  }

  if (probe.cleanup) {
    const action = probe.cleanup.status === 'timeout' ? '超时' : '失败';
    const cleanupRemedy = `私有 tmux server 可能仍在运行，所以保留了 socket 临时目录，没有删除可能仍连接活 server 的入口。请只检查并结束本次探测的私有 server，确认退出后再删除该目录。`;
    check = {
      ...check,
      // 原始 fail 保持 fail；主探测 ok 时清理问题至少报 warn。
      level: check.level === 'ok' ? 'warn' : check.level,
      detail: `${check.detail ?? ''}；私有清理${action}：${probe.cleanup.detail}${probe.tempDir ? `（临时目录 ${probe.tempDir}）` : ''}`,
      remedy: [check.remedy, cleanupRemedy].filter(Boolean).join(' ')
    };
  }
  return check;
}

// ─── 汇总 ────────────────────────────────────────────────────────────────────

export function summarize(checks: readonly DoctorCheck[]): { ok: number; warn: number; fail: number; skip: number } {
  const summary = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) {
    // info 刻意不进任何计数桶：它既不是通过项也不是问题项，计进 ok 会虚报体检通过数。
    if (check.level === 'ok') summary.ok += 1;
    else if (check.level === 'warn') summary.warn += 1;
    else if (check.level === 'fail') summary.fail += 1;
    else if (check.level === 'skip') summary.skip += 1;
  }
  return summary;
}

// ─── 12. lark.exposure ───────────────────────────────────────────────────────

/**
 * 网络与机器人权限必须组合判断：open 本身已由 access.posture 报告，这里只在它叠加
 * 可监听的 full-trust、广范围高危用户和弱风控时新增 warn/fail，避免重复单项告警。
 */
export async function checkLarkExposure(observation: LarkExposureObservation): Promise<DoctorCheck> {
  const { host, socket } = observation;
  const mode: AccessMode | 'unknown' = host === undefined
    ? 'unknown'
    : host === '127.0.0.1' || host === '::1' ? 'local' : observation.authEnabled ? 'token' : 'open';
  const socketText = socket.status === 'active'
    ? socket.source === 'unit' ? 'socket=unit（TriggeredBy + ActiveState/SubState）' : socket.source === 'process' ? 'socket=process（LISTEN_*）' : 'socket=unknown（有激活证据）'
    : socket.status === 'unknown' ? 'socket=未知' : 'socket=未激活';
  const network = `监听=${host ?? '实际监听地址未知'}（${observation.hostSource}）；local-only=${observation.localOnly === undefined ? '未知' : observation.localOnly ? '开启' : '关闭'}；认证=${mode}（开关${observation.authEnabled ? '开' : '关'}）；${socketText}`;
  const base = { id: 'lark.exposure', label: '网络与机器人暴露组合' } as const;
  if (observation.unavailable) return { ...base, level: 'skip', detail: `${network}；机器人权限未知（数据库不可读）` };

  let parsed: unknown;
  try { parsed = observation.rawBots ? JSON.parse(observation.rawBots) : undefined; } catch { parsed = undefined; }
  if (!Array.isArray(parsed)) return { ...base, level: 'skip', detail: `${network}；机器人权限未知（没有可解析的机器人配置）` };
  const repository = { get: async () => observation.rawBots } as unknown as Parameters<typeof readLarkConfigs>[0];
  // readOnly 复用运行时的同一份归一化，但禁止旧记录迁移写回；无效用户和空白邮箱在这里清空。
  const usable = await readLarkConfigs(repository, { readOnly: true });
  const invalidCount = parsed.length - usable.length;
  const invalidNote = invalidCount > 0 ? `；${invalidCount} 个无效机器人条目已跳过（详见飞书配置检查）` : '';
  const bots = publicLarkConfigs(usable, { listeningDisabled: observation.listenerDisabled }).bots;
  if (bots.length === 0) return { ...base, level: 'skip', detail: `${network}；未配置可评估的有效机器人${invalidNote}` };

  const projections = bots.map((bot, index) => {
    const blocked = larkConfigBlockingError(usable[index]!) !== undefined;
    const listening = !blocked && !observation.listenerDisabled && bot.listening && bot.setupComplete;
    const fullTrust = listening && bot.permissionMode === 'full-trust';
    const userCount = bot.highRiskAllowedUsers.length;
    const emailCount = bot.highRiskAllowedEmails.length;
    const riskControlMode = bot.riskControlMode;
    // off 不生成风险策略，已填写的高危名单也不会限制执行；guidance 只注入提醒。
    const broad = riskControlMode === 'off' || userCount + emailCount === 0;
    const weak = riskControlMode !== 'enforced';
    const dangerous = mode === 'open' && fullTrust && broad && weak;
    const scopeNote = riskControlMode === 'off' && userCount + emailCount > 0 ? '，off 下名单不限制执行' : '';
    const listeningNote = blocked ? '（配置受阻，未形成监听权限）' : listening ? '' : '（未形成监听权限）';
    return {
      appId: bot.appId,
      dangerous,
      off: riskControlMode === 'off',
      text: `${bot.appId}：permissionMode=${bot.permissionMode ?? 'full-trust'}${listeningNote}；高危范围=${broad ? '全部' : '指定'}（ID ${userCount}、邮箱 ${emailCount}${scopeNote}）；riskControlMode=${riskControlMode}`
    };
  });
  const detail = `${network}；${projections.map(bot => bot.text).join('；')}；边界=不包含反向代理或防火墙后的其他访问路径${invalidNote}`;
  if (host === undefined) return { ...base, level: 'skip', detail: `${detail}；socket 已激活或 unit 状态不可读时，不从环境配置猜实际监听地址` };

  const dangerous = projections.filter(bot => bot.dangerous);
  if (dangerous.length === 0) return { ...base, level: 'ok', detail };
  const first = dangerous[0]!;
  const commandAppId = /^[A-Za-z0-9_-]+$/.test(first.appId) ? first.appId : '<应用ID>';
  return {
    ...base,
    level: dangerous.some(bot => bot.off) ? 'fail' : 'warn',
    detail,
    remedy: `非回环无认证、完全信任、广范围高危用户与弱风控同时成立，远程请求可能驱动本机高权限操作。doctor 只报告，不会自动修改 .env、unit 或机器人配置。可执行下方命令改为逐项审批（若 Agent 不支持，换用支持的 Agent）；也可运行 dutydeck setup --local-only 只监听本机，或设置访问密码并重新开启认证。保留完全信任时，先运行 dutydeck settings bot install-hook ${commandAppId}，再把 riskControlMode 设为 enforced 并配置 highRiskAllowedUsers/highRiskAllowedEmails。`,
    command: `dutydeck settings bot set ${commandAppId} permissionMode=ask fullTrustConfirmed=false`,
    verify: 'dutydeck doctor --json',
    link: 'docs/zh/cli.md#doctor-exposure'
  };
}
