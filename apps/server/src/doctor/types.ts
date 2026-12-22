/**
 * `dutydeck doctor` 的类型契约与可注入依赖。
 *
 * 单独成文件的原因：checks.ts 与 doctor.ts 互相需要这些类型，放在任一侧都会形成
 * 循环 import。类型在运行时被擦除，但依赖注入的默认实现是真值，必须避免环。
 */
import type { DroppedAgent } from '@dutydeck/config';
import type { CliUi } from '../cli/ui.js';
import type { EnvLocation } from '../daemon/env-location.js';

/** 检查结果等级。与 cli-ui 的 StatusLevel 取交集，可直接透传给 ui.status。 */
export type CheckLevel = 'ok' | 'warn' | 'fail' | 'skip' | 'info';

export interface DoctorCheck {
  /** 稳定的机器可读 id，例如 'node.version'。JSON 消费方按它做筛选。 */
  id: string;
  /** 简体中文短标签。 */
  label: string;
  level: CheckLevel;
  /** 观测到的实际值，或判定理由。 */
  detail?: string;
  /** 补救说明 —— 每个 fail/warn 必须有。绝不允许只报 FAILED 不给修法。 */
  remedy?: string;
  /** 可直接执行的补救命令。 */
  command?: string;
  /** 可选的验证命令，用于确认修好了。 */
  verify?: string;
  /** 文档链接。 */
  link?: string;
}

export interface DoctorReport {
  /** 有且仅有存在 level==='fail' 时为 false；仅有警告仍然算通过。 */
  ok: boolean;
  action: 'doctor';
  checks: DoctorCheck[];
  summary: { ok: number; warn: number; fail: number; skip: number };
  /** 终态说明，或第一条该跑的补救命令。 */
  next: string;
}

export interface DoctorOptions {
  /** 机器消费模式：只输出单行 JSON，不产出任何人类可读文本。 */
  json?: boolean;
  /** 与根 serve/status 相同的地址覆盖；显式 flags 优先于进程环境与服务根 .env。 */
  host?: string;
  localOnly?: boolean;
  port?: string;
}

/** 体检关心的 AppConfig 子集；避免让测试构造完整的 AppConfig。 */
export interface DoctorConfig {
  host: string;
  port: number;
  authEnabled: boolean;
  /** 显式配置可见时为 true/false；另一个 shell 看不到 daemon 启动参数时保持未知。 */
  localOnly?: boolean;
  databaseUrl: string;
  acpxCommand?: string;
  agents: ReadonlyArray<{ id: string; name: string; command: string; version?: string; protocol?: string; builtin?: boolean; adapterId?: string }>;
  /** DUTYDECK_AGENTS_JSON 里因命令找不到而没有登记的 Agent。 */
  droppedAgents?: ReadonlyArray<DroppedAgent>;
}

/** 对 Agent CLI 执行一次 `--version` 的结果。 */
export type AgentProbeResult =
  | { status: 'ok'; version: string }
  | { status: 'not_found' }
  | { status: 'failed'; detail: string }
  | { status: 'timeout' };
/** 无副作用的可用性探针：只执行 `<command> --version`，绝不调用模型。 */
export type AgentProbe = (command: string, timeoutMs: number) => Promise<AgentProbeResult>;

export type TerminalBackendProbeStage = 'prepare' | 'version' | 'create' | 'verify' | 'cleanup';

export interface TerminalBackendCleanupIssue {
  status: 'failed' | 'timeout';
  detail: string;
}

/**
 * tmux 主探测结果与独立的清理结果。清理问题不能覆盖原始失败；即使主探测 ok，
 * 只要有 cleanup，上层也必须至少报 warn。tempDir 用于清理失败时定位私有 socket 根。
 */
export type TerminalBackendProbeResult = (
  | { status: 'ok'; version: string }
  | { status: 'not_found' }
  | { status: 'failed'; stage: TerminalBackendProbeStage; detail: string }
  | { status: 'timeout'; stage: Exclude<TerminalBackendProbeStage, 'prepare'>; detail: string }
) & {
  cleanup?: TerminalBackendCleanupIssue;
  tempDir?: string;
};

/** 所有命令都使用私有 -S socket；env 只作为子进程输入，绝不写回 process.env。 */
export type TerminalBackendProbe = (timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<TerminalBackendProbeResult>;

/** daemon 落盘记录中体检需要的字段（对齐 DaemonState）。 */
export interface DoctorDaemonRecord {
  pid?: number;
  ready?: boolean;
  startedAt?: string;
  cwd?: string;
  database?: string;
  host?: string;
  port?: number;
  address?: string;
  authEnabled?: boolean;
  supervisor?: 'systemd' | 'launchd';
  systemdUnit?: string;
}

/** daemonStatus() 的返回子集（对齐 DaemonStatusInfo）。 */
export interface DoctorDaemonStatus {
  running: boolean;
  processStatus?: 'verified' | 'stale' | 'unverifiable';
  pid?: number;
  address?: string;
  logFile?: string;
  startedAt?: string;
  ready?: boolean;
  authEnabled?: boolean;
  unregisteredForeground?: { address: string; ready: boolean };
}

/**
 * 只读数据库探测结果。
 *
 * 刻意不把打开的 handle 交给调用方：句柄逃逸出探针就没人保证它会被关掉。
 * 需要的键一次读完即关，因此这里只有值，没有连接。
 */
export interface DatabaseProbeResult {
  /** 库文件是否已存在。false 表示尚未初始化 —— 体检绝不为了检查而建库。 */
  exists: boolean;
  /** 打开或读取失败的原因（权限、损坏等）。 */
  error?: string;
  /** schema_migrations 中已应用的最高版本；读不到时 undefined。 */
  appliedVersion?: number;
  /** 请求的 configs 键值；键存在但无值时为 undefined。按前缀读到的键也并在这里。 */
  values?: Readonly<Record<string, string | undefined>>;
  /** 近 30 天用量记录里因型号未知而记为未定价的型号（去重）；usage_ledger 表不存在时缺席。 */
  unpricedUsageModels?: readonly string[];
  /** 至少有一名生效管理员的机器人（channel_bots.id）；role_assignments 表不存在时缺席。 */
  botsWithAdmin?: readonly string[];
  /** 页统计（PRAGMA page_size / page_count / freelist_count）；读不到时缺席。 */
  pages?: { pageSize: number; pageCount: number; freelistCount: number };
}

/**
 * keys 是精确键；prefixes 里的每个前缀会把 configs 表中以它开头的全部键一并读出，
 * 用于事先不知道完整键名的记录（例如按机器人与记忆池分键的 `lark.memory.state.*`）。
 */
export type DatabaseProbe = (path: string, keys: readonly string[], prefixes?: readonly string[]) => Promise<DatabaseProbeResult> | DatabaseProbeResult;

/**
 * 端口探测结果。
 *
 * 'unknown' 是刻意保留的第三态：低端口 EACCES、探测超时都属于「探不出来」，
 * 把它们当成 'free' 会让体检对着一个真被占用的端口报 ok。
 */
export type PortProbeOutcome = 'free' | 'occupied' | 'unknown';
export type PortProbe = (host: string, port: number, timeoutMs: number) => Promise<PortProbeOutcome>;

/** autostartStatus() 的返回子集；用 structural 类型以便该模块缺失时也能编译。 */
export interface DoctorAutostartState {
  platform?: string;
  supported?: boolean;
  enabled?: boolean;
  running?: boolean;
  unitPath?: string;
  lingerEnabled?: boolean;
  stale?: boolean;
  pathDiffers?: boolean;
}
export interface DoctorAutostartResult {
  state: DoctorAutostartState;
  notices?: readonly string[];
}

/** socket 激活只记录可观测事实；active 没有 host 时表示实际监听地址不可知。 */
export interface DoctorSocketActivationObservation {
  status: 'active' | 'inactive' | 'unknown';
  source?: 'process' | 'unit';
  host?: string;
  reason?: 'unit-unavailable' | 'address-unavailable';
}

export interface DoctorSocketActivationProbeInput {
  env: NodeJS.ProcessEnv;
  processPid: number;
  running: boolean;
  record?: DoctorDaemonRecord;
}

export type DoctorSocketActivationProbe = (
  input: DoctorSocketActivationProbeInput
) => Promise<DoctorSocketActivationObservation> | DoctorSocketActivationObservation;

/** 同一项组合检查所需的全部网络与机器人观测，不携带令牌或 Secret。 */
export interface LarkExposureObservation {
  /** undefined 表示 socket 已激活或 unit 探测失败，实际监听地址不可知。 */
  host?: string;
  hostSource: 'config' | 'runtime' | 'socket';
  /** 缺席表示当前 doctor 无法看见显式 local-only 配置，不能报成关闭。 */
  localOnly?: boolean;
  authEnabled: boolean;
  socket: DoctorSocketActivationObservation;
  rawBots?: string;
  unavailable?: boolean;
  listenerDisabled: boolean;
}

/** 当前用户名探测，用于 loginctl enable-linger 提示里给出真实用户名。 */
export interface DoctorFsStat {
  mode: number;
}

export interface DoctorDependencies {
  /** `.env` 的定位结果。省略且未注入 env 时，按「cwd → daemon 根目录」现查。 */
  envLocation?: EnvLocation;
  /** Agent 可用性探针，默认真实执行 `--version`。 */
  agentProbe?: AgentProbe;
  /** 单次探针超时（ms），默认 5000。 */
  agentProbeTimeoutMs?: number;
  /** tmux 私有 socket smoke；纯 ACP、herdr 或配置不可读时不会调用。 */
  terminalBackendProbe?: TerminalBackendProbe;
  /** 单次 tmux 客户端调用及独立清理调用的超时（ms），默认 3000。 */
  terminalBackendProbeTimeoutMs?: number;
  /** 渲染目标；默认 createCliUi()。 */
  ui?: CliUi;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** 默认 process.version（形如 'v22.12.0'）。 */
  nodeVersion?: string;
  /** 默认 process.platform。 */
  platform?: string;
  /** 默认 os.userInfo().username，仅用于拼 linger 提示。 */
  username?: string;
  /** 当前进程 uid，默认 process.getuid（Windows 上没有，对应检查直接跳过）。 */
  getuid?: () => number | undefined;
  /** 读指定进程的有效 uid（用于运行中的守护进程），读不到返回 undefined。默认 `ps -o uid= -p <pid>`。 */
  processUid?: (pid: number) => number | undefined;
  /** daemonStatus() 的注入点。 */
  daemonStatus?: () => DoctorDaemonStatus;
  /** 无 daemon 记录时对配置地址做双健康端点探测；测试可注入拒绝或非法实现。 */
  unregisteredForegroundProbe?: (address: string) => Promise<{ address: string; ready: boolean } | undefined>;
  /**
   * 原始 daemon 记录读取。必须与 daemonStatus 分开注入：daemonStatus 会把
   * 死掉的 pid 折叠成 running:false，与「从未启动过」不可区分。
   */
  daemonRecord?: () => DoctorDaemonRecord | undefined;
  /** daemon 目录下的日志文件路径，用于崩溃后引导用户去看日志。 */
  daemonLogFile?: string;
  /**
   * 已解析配置。省略时才会调用 loadConfig(env) —— 那个调用会 spawn 每个已知
   * Agent CLI 探版本（秒级），因此全流程只允许发生一次，并与 agents 检查共享。
   */
  config?: DoctorConfig;
  /** 只读数据库探针。 */
  databaseProbe?: DatabaseProbe;
  /** 端口探针。 */
  portProbe?: PortProbe;
  /** 端口探测超时（ms），默认 1000。 */
  portProbeTimeoutMs?: number;
  /** 当前进程或运行中 systemd unit 的 socket 激活观测；真实地址未知时保留未知。 */
  socketActivationProbe?: DoctorSocketActivationProbe;
  /** 期望的 migration 头版本；见 checks.ts 里 schema.migrations 的注释。 */
  expectedSchemaVersion?: number;
  /** 路径存在性判断，默认 fs.existsSync。 */
  exists?: (path: string) => boolean;
  /** 可写性判断（W_OK）；抛错即视为不可写。默认 fs/promises.access。 */
  access?: (path: string, mode: number) => Promise<void>;
  /** 取 mode 位用于权限收紧检查。默认 fs/promises.stat。 */
  stat?: (path: string) => Promise<DoctorFsStat>;
  /**
   * autostart 状态。省略时动态 import '../autostart/autostart.js'；
   * 该模块不存在或抛错时该项检查降级为 skip，而不是让整个体检崩掉。
   */
  autostartStatus?: () => Promise<DoctorAutostartResult>;
  /** 插件检查（入参为数据目录）；默认只读 plugins/ 目录，没有安装插件时不产出任何检查项。 */
  pluginChecks?: (dataDir: string) => Promise<DoctorCheck[]>;
}
