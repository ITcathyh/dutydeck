import type { TaskCliInput } from './tasks/cli.js';
import type { MemoryManagementCliInput } from './memory/management-cli.js';
import type { TeamMemoryCliInput, TeamMemoryOperationName } from './team-memory/cli.js';
import { registerBusinessToolCli } from './plugins/tool-cli.js';
import { registerCredentialGrantCli } from './plugins/credential-cli.js';
import { registerPluginResultCli } from './plugins/result-cli.js';
import { herdrHelp } from './agent-host/agent-tool-help.js';
import type { RecoveryCliOptions, RecoveryOperation } from './tasks/recovery-cli.js';
import type { WorkspaceGroupsAction } from './workspace/groups-cli.js';
import type { SessionNamesAction } from './workspace/session-names-cli.js';
import type { NativeSessionsCliInput } from './native-sessions/cli.js';
import type { ScheduleCliAction, ScheduleCliInput, ScheduleRequestCliInput } from './automation/schedule-cli.js';
import type { NodeCliInput, NodeManageAction } from './nodes/cli.js';
import type { PullRequestCliAction, PullRequestCliInput } from './ci/pull-request-cli.js';
import { followupChecks } from '@dutydeck/shared';
import { pluginBindingFields, followupFields, agentFields, agentConfigFields, botFields, channelBotFields, fieldsHelp, groupFields, groupBindingFields, groupBindingCreateFields, type SettingsAction, type SettingsCliInput } from './cli/settings-cli.js';
import { addLegacyAgentCommands, addLegacyScheduleRequest } from './agent-host/legacy-cli.js';
import { addAgentCommands } from './agent-host/agent-cli.js';
import { addSessionRelayCommands, type SessionRelayCliHandlers } from './relay/session-relay-cli.js';
import { Option, Command, InvalidArgumentError } from 'commander';
import { DatabaseCliError } from './cli/database-cli-error.js';
import type { PluginCliAction, PluginCliOptions } from './plugins/cli.js';

export type { SessionRelayCliOptions } from './relay/session-relay-cli.js';

export interface CliOptions {
  host?: string;
  localOnly?: boolean;
  auth?: boolean;
  /** `--unsafe-no-auth`：在非回环地址上关掉认证，并确认接受这个风险。 */
  unsafeNoAuth?: boolean;
  port?: string;
  cwd?: string;
  database?: string;
  botAppId?: string;
  idleTimeoutMs?: string;
  driverIdleCpuAction?: 'off' | 'diagnose' | 'retire';
  cleanupIntervalMs?: string;
  larkAppId?: string;
  larkAppSecret?: string;
  larkReceiveId?: string;
  larkChatId?: string;
  larkReceiveIdType?: string;
  larkAgentName?: string;
  larkBaseUrl?: string;
  larkListen?: boolean;
  /** `--json`：把结果打成单行 JSON，供脚本消费。 */
  json?: boolean;
  /** `start --foreground`：本进程自己作为 daemon 服务（systemd unit 的 ExecStart 用）。 */
  foreground?: boolean;
  /** `--force`：跳过等待正在执行的任务，立即重启。 */
  force?: boolean;
  /** `--drain-timeout <seconds>`：等待正在执行的任务结束的最长秒数（默认 900）。 */
  drainTimeout?: string;
  /** `restart --unit <unit>`：重启这个 systemd user unit 托管的运行时（如 Tag 运行时）。 */
  unit?: string;
}

/** `dutydeck deploy` 的选项。 */
export interface DeployCliOptions {
  source?: string;
  unit?: string;
  runtime?: string;
  releases?: string;
  port?: string;
  node?: string;
  /** `--no-restart` 时为 false：只准备发布目录并切换 current，不排空、不重启。 */
  restart?: boolean;
  printUnit?: boolean;
  now?: boolean;
  force?: boolean;
  drainTimeout?: string;
  json?: boolean;
}

/** `dutydeck deploy prune` 的选项。 */
export interface DeployPruneCliOptions {
  unit?: string;
  runtime?: string;
  releases?: string;
  keep?: string;
  dryRun?: boolean;
  includeUnmarked?: boolean;
  json?: boolean;
}

export interface LarkCliOptions {
  json?: boolean; app?: string; database?: string; replyTo?: string; inThread?: boolean;
  state?: string;
  readOnly?: boolean;
  agentName?: string;
  taskName?: string;
  taskId?: string;
  elapsedSeconds?: string;
  receiveId?: string;
  chatId?: string;
  receiveIdType?: string;
  messageId?: string;
  appId?: string;
  appSecret?: string;
  baseUrl?: string;
}

export interface IdentityPreflightCliOptions { groupBinding?: string[] }

export interface LarkCreateCliOptions {
  resume?: string;
  status?: boolean;
  json?: boolean;
  agent?: string;
  workspace?: string;
  listen?: boolean;
  fullTrust?: boolean;
  database?: string;
  forceLogin?: boolean;
}

export interface HistoryShowCliOptions { field?: string; offset?: string; length?: string; cursor?: string }

export interface AgentGroupCliOptions {
  cardFile?: string;
  delivery?: 'publish' | 'reply-agent' | 'both';
  final?: boolean;
  turn?: string;
  after?: string;
  limit?: string;
  timeoutMs?: string;
  since?: string;
  until?: string;
  query?: string;
  to?: string;
  replyTo?: string;
  inThread?: boolean;
  idempotencyKey?: string;
  image?: boolean;
}

export interface UpdateCliOptions extends CliOptions {
  version?: string;
  distTag?: string;
  force?: boolean;
  drainTimeout?: string;
}

export interface AuthDatabaseCliOptions {
  database?: string;
}

export interface AuthTokenCliOptions extends AuthDatabaseCliOptions {
  rotate?: boolean;
}

export interface AuthPasswordSetCliOptions extends AuthDatabaseCliOptions {
  generate?: boolean;
}

export interface LegacySourceCliOptions {
  sourceHome?: string;
  botsConfig?: string;
  dataDir?: string;
  output?: string;
  json?: boolean;
  /** 实际调用的命令组：canonical migrate 或兼容别名 botmux，决定 JSON 输出的 command 字段。 */
  invokedAs?: 'migrate' | 'botmux';
}

export interface LegacyArchiveCliOptions extends LegacySourceCliOptions {
  output: string;
  passphraseFd?: string;
}

export interface SetupCliProgramOptions {
  yes?: boolean;
  json?: boolean;
  cwd?: string;
  port?: string;
  localOnly?: boolean;
  larkAppId?: string;
  skipLark?: boolean;
  forceLogin?: boolean;
  agent?: string;
  larkAppSecretFd?: string;
  listen?: boolean;
}

export interface DoctorCliOptions {
  json?: boolean;
}

export interface LogsCliOptions {
  lines: number;
  unit?: string;
}

export interface SecretValueCliOptions { valueFd?: string; database?: string }
export interface SecretRotateCliOptions extends SecretValueCliOptions { expectedRevision: string }
export interface SecretRemoveCliOptions { expectedRevision: string; database?: string }
export interface SecretListCliOptions { database?: string }

export interface DatabaseExecutionCliOptions { database: string }
export type DatabaseExecutionStatusCliOptions = DatabaseExecutionCliOptions;
export type DatabaseUpgradeExecutionCliOptions = DatabaseExecutionCliOptions;
export interface DatabaseRetireLegacyCliOptions extends DatabaseExecutionCliOptions {
  hostname: string;
  uid: number;
  tmuxSocket?: string;
  acpxDirectory?: string;
}

export interface WorkspaceGroupsCommandOptions {
  url?: string;
  database?: string;
  directory?: string[];
  json?: boolean;
}

export interface SessionNamesCommandOptions {
  url?: string;
  database?: string;
  json?: boolean;
}

/** App Secret 只从文件描述符读入，不出现在命令行参数里。 */
export type SettingsCommandInput = Omit<SettingsCliInput, 'appSecret' | 'apiKey'> & { appSecretFd?: string; apiKeyFd?: string };

/** 加入口令只从隐藏输入或文件描述符读，不出现在命令行参数里。 */
export type NodeCommandInput = NodeCliInput & { codeFd?: string; stdin?: boolean };

export interface CliHandlers extends SessionRelayCliHandlers {
  backup?(operation: 'create' | 'inspect' | 'restore', options: { database?: string; dataDir?: string; output?: string; archive?: string; target?: string }): void | Promise<void>;
  plugin?(action: PluginCliAction, args: string[], options: PluginCliOptions): void | Promise<void>;
  recovery?(operation: RecoveryOperation, sessionId: string, options: RecoveryCliOptions): void | Promise<void>;
  collaborate?(operation: string, id: string | undefined, options: { json?: string; file?: string; turn?: string }): void | Promise<void>;
  /** dutydeck agent：operation 如 status、session.new、group.send；输出统一 JSON（见 agent-cli.ts）。 */
  agent?(operation: string, args: unknown[], options: Record<string, unknown>): void | Promise<void>;
  serve?(options: CliOptions): void | Promise<void>;
  setup?(options: SetupCliProgramOptions): void | Promise<void>;
  doctor?(options: CliOptions): void | Promise<void>;
  autostartEnable?(): void | Promise<void>;
  autostartDisable?(): void | Promise<void>;
  autostartStatus?(options: DoctorCliOptions): void | Promise<void>;
  daemonStart?(options: CliOptions): void | Promise<void>;
  daemonStop?(options: DoctorCliOptions): void | Promise<void>;
  daemonRestart?(options: CliOptions): void | Promise<void>;
  daemonStatus?(options: CliOptions): void | Promise<void>;
  logs?(options: LogsCliOptions): void | Promise<void>;
  update?(options: UpdateCliOptions): void | Promise<void>;
  deploy?(options: DeployCliOptions): void | Promise<void>;
  deployPrune?(options: DeployPruneCliOptions): void | Promise<void>;
  authToken?(options: AuthTokenCliOptions): void | Promise<void>;
  authPasswordSet?(options: AuthPasswordSetCliOptions): void | Promise<void>;
  authShareKeyRotate?(options: AuthDatabaseCliOptions): void | Promise<void>;
  legacyDiscover?(options: LegacySourceCliOptions): void | Promise<void>;
  legacyPlan?(options: LegacySourceCliOptions): void | Promise<void>;
  legacyArchive?(options: LegacyArchiveCliOptions): void | Promise<void>;
  secretMigrateLark?(options: SecretListCliOptions & { dryRun?: boolean; revert?: boolean }): void | Promise<void>;
  secretList?(options: SecretListCliOptions): void | Promise<void>;
  pluginBindingSecretSet?(plugin: string, reference: string, options: SecretValueCliOptions): void | Promise<void>;
  secretSet?(id: string, options: SecretValueCliOptions): void | Promise<void>;
  secretRotate?(id: string, options: SecretRotateCliOptions): void | Promise<void>;
  secretRemove?(id: string, options: SecretRemoveCliOptions): void | Promise<void>;
  larkDisposition?(input: { messageId?: string; app?: string; chat?: string; since?: string; database?: string }): void | Promise<void>;
  task?(input: TaskCliInput): void | Promise<void>;
  larkSend?(markdown: string | undefined, options: LarkCliOptions): void | Promise<void>;
  larkCreate?(name: string | undefined, options: LarkCreateCliOptions): void | Promise<void>;
  larkUpdate?(markdown: string | undefined, options: LarkCliOptions): void | Promise<void>;
  identityPreflight?(channelBotId: string, options: IdentityPreflightCliOptions): void | Promise<void>;
  work?(operation: string, args: string[], options?: { file?: string; key?: string; turn?: string; dryRun?: boolean }): void | Promise<void>;
  groupSelf?(): void | Promise<void>;
  groupPeers?(): void | Promise<void>;
  groupMembers?(): void | Promise<void>;
  groupBots?(): void | Promise<void>;
  groupMessages?(options: AgentGroupCliOptions): void | Promise<void>;
  groupMessage?(messageId: string): void | Promise<void>;
  groupSend?(content: string, options: AgentGroupCliOptions): void | Promise<void>;
  groupHandoff?(target: string, content: string, options: { turn: string }): void | Promise<void>;
  agentCommand?(command: string, options: { turn: string }): void | Promise<void>;
  /** `dutydeck command --help` 列出的聊天命令；由入口传入，免得命令行定义依赖飞书模块。 */
  agentCommandHelp?(): string;
  groupReplyAgent?(content: string, options: { turn: string }): void | Promise<void>;
  groupSendFile?(path: string, options: AgentGroupCliOptions): void | Promise<void>;
  groupWait?(options: AgentGroupCliOptions): void | Promise<void>;
  groupTeamSearch?(query: string): void | Promise<void>;
  historyList?(options: AgentGroupCliOptions): void | Promise<void>;
  historyShow?(taskId: string, options?: HistoryShowCliOptions): void | Promise<void>;
  teamMemory?(operation: TeamMemoryOperationName, number: string | undefined, input: TeamMemoryCliInput): void | Promise<void>;
  memoryManagement?(operation: string, id: string | undefined, input: MemoryManagementCliInput): void | Promise<void>;
  memoryList?(options?: { topic?: string }): void | Promise<void>;
  memoryShow?(topic: string): void | Promise<void>;
  memorySearch?(query: string, options?: { topic?: string; limit?: string }): void | Promise<void>;
  memoryAdd?(content: string, options?: { topic?: string }): void | Promise<void>;
  memoryRemove?(id: string): void | Promise<void>;
  terminalBackend?(value: string | undefined, options: { url?: string; database?: string }): void | Promise<void>;
  settings?(action: SettingsAction, input: SettingsCommandInput): void | Promise<void>;
  schedule?(action: ScheduleCliAction, id: string | undefined, input: ScheduleCliInput): void | Promise<void>;
  scheduleRequest?(input: ScheduleRequestCliInput): void | Promise<void>;
  /** 主服务侧（invite/list/rename/revoke/dispatch/cancel）与机器侧（join/leave/status/permissions）。 */
  node?(action: NodeManageAction | 'join' | 'leave' | 'status' | 'permissions', args: string[], input: NodeCommandInput): void | Promise<void>;
  pullRequest?(action: PullRequestCliAction, argument: string | undefined, input: PullRequestCliInput): void | Promise<void>;
  sessionHerdr?(args: string[]): void | Promise<void>;
  databaseExecutionStatus?(options: DatabaseExecutionStatusCliOptions): void | Promise<void>;
  databaseUpgradeExecution?(options: DatabaseUpgradeExecutionCliOptions): void | Promise<void>;
  databaseRetireLegacy?(options: DatabaseRetireLegacyCliOptions): void | Promise<void>;
  workspaceGroups?(
    action: WorkspaceGroupsAction,
    params: {
      groupId?: string;
      name?: string;
      sessionIds?: string[];
    },
    options: WorkspaceGroupsCommandOptions
  ): void | Promise<void>;
  nativeSessions?(input: NativeSessionsCliInput): void | Promise<void>;
  sessionNames?(
    action: SessionNamesAction,
    params: {
      sessionId?: string;
      name?: string;
    },
    options: SessionNamesCommandOptions
  ): void | Promise<void>;
}

const addCardOptions = (command: Command) => command
  .option('--state <state>', 'Card state: queued, running, completed, failed, or interrupted', 'completed')
  .option('--read-only', 'Render the card without action buttons')
  .option('--agent-name <name>', 'Agent name shown in the card title')
  .option('--task-name <name>', 'Card subtitle / task name', 'Dutydeck')
  .option('--task-id <id>', 'Task identifier shown in the footer')
  .option('--elapsed-seconds <seconds>', 'Elapsed time shown in the footer', '0')
  .option('--app-id <id>', 'Lark app ID; defaults to LARK_APP_ID')
  .option('--app-secret <secret>', 'Lark app secret; defaults to LARK_APP_SECRET')
  .option('--base-url <url>', 'Lark OpenAPI base URL; defaults to LARK_OPEN_API_BASE_URL');

const addServerOptions = (command: Command) => command
  .option('--host <host>', 'Advanced: bind a specific host or interface')
  .option('--local-only', 'Only accept connections from this computer (127.0.0.1)')
  .option('--auth', 'Require access-token authentication on non-local listeners (default)')
  .option('--no-auth', 'Explicitly disable Dutydeck access-token authentication (trusted networks only)')
  .option('--unsafe-no-auth', 'Disable authentication even on a non-loopback address; without it such a listener refuses to start')
  .option('--port <port>', 'Bind port (default: 4310)')
  .option('--cwd <directory>', 'Default Agent working directory')
  .option('--database <file>', 'SQLite database path')
  .option('--bot-app-id <appId>', 'Run the bot assigned to a partitioned database')
  .addOption(new Option('--driver-idle-cpu-action <action>', 'Idle CPU policy (default: diagnose)').choices(['off', 'diagnose', 'retire']))
  .option('--idle-timeout-ms <ms>', 'Release idle Agent drivers (default: 21600000)')
  .option('--cleanup-interval-ms <ms>', 'Idle cleanup interval (default: 300000)')
  .option('--lark-app-id <id>', 'Lark app ID used by /api/lark; defaults to LARK_APP_ID')
  .option('--lark-app-secret <secret>', 'Lark app secret used by /api/lark; defaults to LARK_APP_SECRET')
  .option('--lark-receive-id <id>', 'Default Lark recipient used by /api/lark')
  .option('--lark-chat-id <id>', 'Default Lark group chat ID used by /api/lark')
  .option('--lark-receive-id-type <type>', 'Default Lark recipient ID type')
  .option('--lark-agent-name <name>', 'Default Lark card agent name')
  .option('--lark-base-url <url>', 'Lark OpenAPI base URL')
  .option('--no-lark-listen', 'Disable Lark message listening for this process without changing saved configuration');

const addLegacySourceOptions = (command: Command) => command
  .option('--source-home <directory>', 'Botmux source home to inspect')
  .option('--bots-config <file>', 'Exact Botmux bot registry file to inspect')
  .option('--data-dir <directory>', 'Exact Botmux data directory to inspect')
  .option('--json', 'Emit compact JSON (content remains redacted)');

/**
 * Server options may appear on the root (default serve) or a `daemon start /
 * restart` subcommand. Commander routes them to the command that defined them,
 * so a subcommand reads the merged globals to see flags passed on the same
 * invocation.
 */
const serverOptionsFrom = (options: CliOptions, command: Command): CliOptions => ({ ...command.optsWithGlobals(), ...options });

/**
 * setup 的选项来源同理，但只挑 setup 真正认识的键。
 *
 * 不能直接把 optsWithGlobals() 整个透传：根命令上还有 --host/--database/--no-auth 等
 * 一大批 serve 专属选项，混进来会让 setup 的入参含义变得含糊。这里做显式白名单，
 * 既拿到被父命令截获的 --cwd/--port/--local-only/--lark-app-id，又不携带无关项。
 */
const setupOptionsFrom = (options: SetupCliProgramOptions, command: Command): SetupCliProgramOptions => {
  const merged = { ...command.optsWithGlobals(), ...options } as Record<string, unknown>;
  const picked: SetupCliProgramOptions = {};
  if (typeof merged.cwd === 'string') picked.cwd = merged.cwd;
  if (typeof merged.port === 'string') picked.port = merged.port;
  if (merged.localOnly === true) picked.localOnly = true;
  if (typeof merged.larkAppId === 'string') picked.larkAppId = merged.larkAppId;
  if (merged.yes === true) picked.yes = true;
  if (merged.json === true) picked.json = true;
  if (merged.skipLark === true) picked.skipLark = true;
  if (merged.forceLogin === true) picked.forceLogin = true;
  if (typeof merged.agent === 'string') picked.agent = merged.agent;
  if (typeof merged.larkAppSecretFd === 'string') picked.larkAppSecretFd = merged.larkAppSecretFd;
  if (merged.listen === true) picked.listen = true;
  return picked;
};

const databaseOptionsFrom = (options: { database?: string }, command: Command): DatabaseExecutionCliOptions => {
  const merged = { ...command.optsWithGlobals(), ...options } as Record<string, unknown>;
  if (typeof merged.database !== 'string' || !merged.database.trim()) {
    throw new DatabaseCliError('DATABASE_OPTION_REQUIRED', '--database option is required');
  }
  return { database: merged.database as string };
};
const databaseRetirementOptionsFrom = (options: { database?: string; hostname?: string; uid?: string; tmuxSocket?: string; acpxDirectory?: string }, command: Command): DatabaseRetireLegacyCliOptions => {
  const database = databaseOptionsFrom(options, command);
  const merged = command.optsWithGlobals() as typeof options;
  const host = merged.hostname?.trim();
  if (!host) throw new DatabaseCliError('LEGACY_RETIREMENT_HOST_REQUIRED', '--hostname option is required');
  if (!/^\d+$/.test(merged.uid ?? '') || !Number.isSafeInteger(Number(merged.uid))) throw new DatabaseCliError('LEGACY_RETIREMENT_UID_REQUIRED', '--uid must be a non-negative integer');
  return {
    ...database, hostname: host, uid: Number(merged.uid),
    ...(merged.tmuxSocket ? { tmuxSocket: merged.tmuxSocket } : {}),
    ...(merged.acpxDirectory ? { acpxDirectory: merged.acpxDirectory } : {})
  };
};

const collectDirectories = (val: string, prev: string[] = []): string[] => [...prev, val];

const parseLogLines = (value: string): number => {
  const invalid = () => new InvalidArgumentError('Line count must be an integer between 1 and 10000.');
  if (!/^[1-9]\d*$/.test(value)) throw invalid();
  const lines = Number(value);
  if (!Number.isSafeInteger(lines) || lines > 10_000) throw invalid();
  return lines;
};

/** 根命令也有 --database，写在子命令后面时可能被根命令截走。 */
const authOptionsFrom = <T extends AuthDatabaseCliOptions>(options: T, command: Command): T => {
  const database = command.optsWithGlobals().database ?? options.database;
  return typeof database === 'string' && database ? { ...options, database } : options;
};
const localRuntimeOptionsFrom = (options: SessionNamesCommandOptions, command: Command): SessionNamesCommandOptions => {
  const merged = { ...command.optsWithGlobals(), ...options } as Record<string, unknown>;
  const result: SessionNamesCommandOptions = { ...options };
  if (typeof merged.database === 'string' && merged.database) {
    result.database = merged.database;
  }
  if (typeof merged.url === 'string' && merged.url) {
    result.url = merged.url;
  }
  if (merged.json === true) {
    result.json = true;
  }
  return result;
};

export function createCliProgram(version: string, handlers: CliHandlers = {}) {
  const program = new Command()
    .option('--agent-turn <token>', 'Immutable task attempt capability for legacy Agent tool commands')
    .name('dutydeck')
    .description('Run the Dutydeck local session server')
    .version(version, '-V, --version', 'Show the installed version');

  addServerOptions(program)
    .showHelpAfterError();

  program.action(options => handlers.serve?.(options));

  const recovery = program.command('recovery').description('Inspect and explicitly reconcile execution on the local runtime');
  for (const operation of ['inspect', 'probe', 'confirm', 'steering', 'retire-pty', 'replace-native', 'restore-configuration'] as const) {
    const command = recovery.command(`${operation} <session-id>`)
      .option('--url <url>', 'Exact local runtime URL; requires --database')
      .option('--database <path>', 'Exact runtime database, opened read-only for its auth token');
    if (operation === 'probe' || operation === 'restore-configuration') command.requiredOption('--run-id <id>', 'Exact run ID from recovery inspect');
    if (['confirm', 'steering', 'retire-pty', 'replace-native'].includes(operation)) command.requiredOption('--file <path>', 'Reviewed decision JSON, including revisions and evidence');
    command.action((sessionId, options, cmd) => handlers.recovery?.(operation, sessionId, { ...options,
      ...(cmd.optsWithGlobals().database ? { database: cmd.optsWithGlobals().database } : {}) }));
  }

  // 新用户的第一条命令。放在最前面是刻意的：`dutydeck --help` 第一眼就该看到它。
  //
  // 注意 --cwd / --port / --local-only / --lark-app-id 在根命令上也有同名同义的定义，
  // commander 会把它们路由到定义处（即根命令），所以这里必须读合并后的 globals，
  // 否则 `dutydeck setup --cwd X` 里的 X 会落到根命令上、setup 拿到 undefined。
  program.command('setup')
    .description('Guided first-run setup: detect Agent CLIs, choose a working directory, optionally bind a Lark bot with its default Agent and App Secret')
    .option('--yes', 'Accept defaults without prompting; the only way to skip the Lark publish confirmation')
    .option('--json', 'Emit a single JSON line and never prompt or render a QR code (secrets are masked)')
    .option('--cwd <directory>', 'Default Agent working directory; skips that question')
    .option('--port <port>', 'Bind port to write into the configuration (default: 4310)')
    .option('--local-only', 'Only accept connections from this computer (127.0.0.1)')
    .option('--lark-app-id <id>', 'Lark app ID (cli_*) to configure and bind')
    .option('--skip-lark', 'Skip the Lark binding step entirely')
    .option('--force-login', 'Re-scan the Lark open-platform QR code to switch accounts')
    .option('--agent <id>', 'Default Agent for the Lark bot (must be a detected CLI; stored in the bot configuration). Without it: keep the bot\'s current one, else ask, else the first detected')
    .option('--lark-app-secret-fd <fd>', 'Read the Lark App Secret from an inherited file descriptor (e.g. 0 with a pipe); interactive runs prompt with hidden input instead. Never pass secrets as arguments')
    .option('--listen', 'Also enable Lark message listening for the saved bot')
    .action((options, command) => handlers.setup?.(setupOptionsFrom(options, command)))
    .addHelpText('after', `
Behaviour:
  幂等可重跑：检测到已有配置时逐项询问「保留或更新」，配置无变化则报告无需改动。
  中途失败或取消不会写入半份配置，并会打印一条算好的续跑命令。
  --json 隐含「绝不提问、绝不渲染二维码」；非交互环境请用字段 flag 或 --yes。
  飞书机器人的 App Secret 与默认 Agent 保存在机器人配置里（与 Dashboard 同一份）：交互时隐藏输入 App Secret，
  脚本里用 --lark-app-secret-fd 从管道读，绝不通过命令行参数传。
  不给 --lark-app-id、只给 --agent 或 --lark-app-secret-fd：改 .env 里 LARK_APP_ID 那个机器人的默认 Agent / App Secret，不重新配置开放平台。
  已在运行的服务需要 dutydeck restart 才会读取新的机器人配置。

Examples:
  $ dutydeck setup
  $ dutydeck setup --cwd /path/to/project --port 4310
  $ dutydeck setup --lark-app-id cli_xxx
  $ printf %s "$LARK_SECRET" | dutydeck setup --lark-app-id cli_xxx --lark-app-secret-fd 0 --agent claude --yes
  $ dutydeck setup --agent codex
  $ dutydeck setup --lark-app-id cli_xxx --force-login
  $ dutydeck setup --cwd /path/to/project --skip-lark --yes
  $ dutydeck setup --json --cwd /path/to/project --skip-lark --yes`);

  program.command('doctor')
    .description('Diagnose the local environment and configuration; every failure prints a fix')
    .option('--json', 'Emit machine-readable diagnostics as a single JSON line')
    .action((options, command) => handlers.doctor?.(serverOptionsFrom(options, command)))
    .addHelpText('after', `
Exit codes:
  0    所有检查通过（可能含警告）
  1    至少一项检查失败

Examples:
  $ dutydeck doctor
  $ dutydeck doctor --json
  $ dutydeck doctor --json | jq '.checks[] | select(.level=="fail")'`);

  const autostart = program.command('autostart').description('Manage starting Dutydeck automatically at login');
  autostart.command('enable')
    .description('Register the boot hook (launchd on macOS, systemd --user on Linux); does not start the server now')
    .action(() => handlers.autostartEnable?.())
    .addHelpText('after', `
Note:
  enable 只注册开机项，不会立即启动服务；立即启动请用 dutydeck start。

Examples:
  $ dutydeck autostart enable`);
  autostart.command('disable')
    .description('Remove the boot hook; leaves an already-running server untouched')
    .action(() => handlers.autostartDisable?.())
    .addHelpText('after', `
Note:
  disable 只移除开机项，正在运行的服务不受影响；停止它请用 dutydeck stop。

Examples:
  $ dutydeck autostart disable`);
  autostart.command('status')
    .description('Show whether the boot hook is registered and whether the service is loaded')
    .option('--json', 'Emit machine-readable state as a single JSON line')
    .action(options => handlers.autostartStatus?.(options))
    .addHelpText('after', `
Examples:
  $ dutydeck autostart status
  $ dutydeck autostart status --json`);

  const lark = program.command('lark').description('Create Lark bots and send or update Dutydeck cards');
  lark.command('why <message_id>').description('查询消息为什么没有处理').option('--app <appId>', '机器人应用 ID').action((messageId, options, command) => handlers.larkDisposition?.({ ...options, messageId, database: command.optsWithGlobals().database }));
  lark.command('ignored').description('列出群内最近没处理的消息').requiredOption('--chat <chat_id>', '群 ID').option('--app <appId>', '机器人应用 ID').option('--since <duration>', '24h、7d 或 30d', '24h').action((options, command) => handlers.larkDisposition?.({ ...options, database: command.optsWithGlobals().database }));
  lark.command('create')
    .description('Create, configure and submit a new Feishu bot using the local login session')
    .argument('[name]', 'New bot name (1–50 characters); omit when resuming')
    .option('--resume <id>', 'Continue the same creation job; safely retry a failed job without recreating its app')
    .option('--status', 'Only inspect the --resume job; never scan, retry or change Agent settings')
    .option('--json', 'Emit one JSON line; create using a valid cached login and never render a QR code')
    .option('--force-login', 'Scan again to choose another account; requires an interactive terminal')
    .option('--agent <id>', 'Execution Agent ID, including ccflash; defaults to asking before actions')
    .option('--workspace <directory>', 'Existing absolute Agent working directory')
    .option('--full-trust', 'Allow the selected Agent to execute unattended Lark tasks with full trust')
    .option('--listen', 'Enable listening and connect the bot to the running local service')
    .action((name, options, command) => handlers.larkCreate?.(name, {
      ...options,
      ...(typeof command.optsWithGlobals().database === 'string' ? { database: command.optsWithGlobals().database as string } : {}),
    }))
    .addHelpText('after', `
Behaviour:
  创建和续跑优先复用本机登录态，失效时在交互终端扫码；--force-login 可重新选择账号。
  有效登录态支持非交互创建及 --json；无有效登录态时停止，并输出 --resume 续跑命令。
  App Secret 仅保存到本地数据库；创建完成后可直接选择执行 Agent，也可在 Dashboard 继续。
  中断后用输出的 --resume 命令续跑；创建或发布结果未知时停止重试，避免重复创建应用。
  数据库默认沿用本机 daemon，可用全局 --database 指定。--listen 会尝试动态接通同一数据库的本机服务。
  首次绑定 Agent 默认逐次询问；只有显式 --full-trust 才启用无人值守执行，续跑保留已确认的模式。

Examples:
  $ dutydeck lark create "Dutydeck 助手"
  $ dutydeck lark create "CCFlash 助手" --agent ccflash --listen
  $ dutydeck lark create --resume <job-id>
  $ dutydeck lark create --resume <job-id> --status --json`);
  addCardOptions(lark.command('send')
    .description('Send a new Dutydeck card')
    .argument('[markdown]', 'Final Markdown or fallback card content')
    .option('--receive-id <id>', 'Recipient ID; defaults to LARK_RECEIVE_ID')
    .option('--chat-id <id>', 'Group chat ID (oc_xxx); defaults to LARK_CHAT_ID')
    .option('--receive-id-type <type>', 'ID type; defaults to LARK_RECEIVE_ID_TYPE')
    .option('--json', 'Print one JSON response')
    .option('--app <app-id>', 'Send with a saved bot')
    .option('--database <path>', 'Runtime database containing the bot')
    .option('--reply-to <message-id>', 'Reply to this message')
    .option('--in-thread', 'Reply inside the message thread'))
    .action((markdown, options, command) => handlers.larkSend?.(markdown, authOptionsFrom(options, command)));
  addCardOptions(lark.command('update')
    .description('Update an existing Dutydeck card in place')
    .argument('[markdown]', 'Final Markdown or fallback card content')
    .requiredOption('--message-id <id>', 'Lark card message ID to update'))
    .action((markdown, options) => handlers.larkUpdate?.(markdown, options));
  lark.command('preflight')
    .description('Run a read-only identity/App×Chat preflight for a staged ChannelBot')
    .argument('<channel-bot-id>', 'Staged or disabled ChannelBot ID')
    .option('--group-binding <id>', 'Limit verification to a GroupBinding (repeatable)', (value: string, previous: string[]) => [...previous, value], [])
    .action((channelBotId, options) => handlers.identityPreflight?.(channelBotId, options));

  // 给 Agent 用的统一入口；下面 work/group/history/collaborate/command/memory/schedule request 是兼容旧会话的入口。
  addAgentCommands(program, (operation, args, options) => handlers.agent?.(operation, args, options));

  addLegacyAgentCommands(program, handlers, memory => {
    memory.command('manage <operation> [id]')
      .description('Installation admin: pool-list/revise/remove and project-list/create/show/enable/binding/bind/unbind/add/revise/remove (prefix pool- or project-)')
      .option('--session <id>', 'Explicit session ID; never inferred from cwd')
      .option('--project <id>', 'Explicit project memory ID')
      .option('--name <name>', 'Project name')
      .option('--content <text>', 'Replacement or new memory text')
      .option('--topic <slug>', 'Memory topic')
      .option('--expected-fingerprint <hash>', 'Fingerprint returned by pool-list or project-show')
      .option('--query <text>', 'Search within the selected scope')
      .option('--enabled <boolean>', 'true or false; affects subsequent turns')
      .option('--url <url>', 'Exact local runtime URL (requires --database)')
      .option('--database <path>', 'Exact runtime database identity')
      .action((operation, id, options, command) => handlers.memoryManagement?.(operation, id, { ...options, ...localRuntimeOptionsFrom(options, command) }));
  });

  const teamMemory = program.command('team-memory').description('Installation admin: search and review what the bot collected from group chats').addHelpText('after', `
Turn it on once per bot with \`settings bot set <app-id> teamMemoryEnabled=true\`: every internal group the bot is in,
including new ones, is covered. \`settings group set <chat-id> teamMemory=off|on|inherit\` makes an exception.
Messages are organized once a day at midnight (server time zone); \`organize\` does it now.
\`search\` is read-only and meant for programs on this machine outside a Dutydeck session; keep its results internal.
Every command prints one JSON line.`);
  const teamMemoryCommand = (name: TeamMemoryOperationName, description: string, configure: (command: Command) => Command = command => command) => {
    const command = configure(teamMemory.command(name).description(description)).requiredOption('--app <app-id>', 'Bot App ID')
      .option('--url <url>', 'Exact local runtime URL (requires --database)').option('--database <path>', 'Exact runtime database identity');
    if (name === 'search') command.argument('<query>', 'Keywords separated by spaces, 1 to 200 characters').action((query, options, self) => handlers.teamMemory?.(name, undefined, { ...options, query, ...localRuntimeOptionsFrom(options, self) }));
    else if (!['list', 'status', 'organize', 'backfill'].includes(name)) command.argument('<number>', 'Item number, e.g. 12').action((number, options, self) => handlers.teamMemory?.(name, number, { ...options, ...localRuntimeOptionsFrom(options, self) }));
    else command.action((options, self) => handlers.teamMemory?.(name, undefined, { ...options, ...localRuntimeOptionsFrom(options, self) }));
  };
  const change = (command: Command) => command.option('--expected-revision <n>', 'Refuse when the item changed since it was read').option('--note <text>', 'Reason, kept with the item');
  teamMemoryCommand('search', 'Search the items groups may quote; no original messages or IDs', command => command.option('--limit <n>', '1 to 20, default 8'));
  teamMemoryCommand('list', 'List items, newest first', command => command.option('--status <list>', 'Comma separated: active, pending, disputed, ended, removed').addOption(new Option('--kind <kind>', 'Only this kind').choices(['fact', 'change', 'rule']))
    .option('--query <text>', 'Text in the item, or #number').option('--limit <n>', 'Up to 200, default 50').option('--offset <n>', 'Skip this many'));
  teamMemoryCommand('show', 'Show one item with its sources');
  teamMemoryCommand('confirm', 'Put a team rule into effect, keep this side of a conflict, or restore a closed item', change);
  teamMemoryCommand('reject', 'Do not use this item', change);
  teamMemoryCommand('drop', 'Reject every side of a conflict', change);
  teamMemoryCommand('end', 'Mark a temporary change or an outdated item as over', change);
  teamMemoryCommand('delete', 'Delete an item and erase its text and quotes', change);
  teamMemoryCommand('status', 'Show the organizing Agent, waiting messages, recent failures and plugin sources');
  teamMemoryCommand('organize', 'Organize the waiting messages now instead of at midnight; runs in the background, follow it with status');
  teamMemoryCommand('backfill', 'Queue recent group messages the bot already received; repeated runs do not queue a message twice', command => command.requiredOption('--days <n>', 'How many days back (1-90)')
    .option('--chat <chat-id>', 'Only this group').option('--dry-run', 'Only count, queue nothing'));

  // 通用回传通道：任何来源的会话内 CLI 都能使用，不限飞书。
  // 与 `dutydeck group send` 分层并存——group 面向飞书群里的其他人/机器人，
  // session 面向「发起本会话的用户」，落点是会话事件流（Web 时间线 / 卡片）。
  const settings = program.command('settings').description('Read and change what the dashboard configures, on the targeted local runtime').addHelpText('after', `
Every command prints one JSON line. Without --url/--database it targets the runtime shown by \`dutydeck status\`;
--instance <id> reaches a peer instance through that runtime, like the dashboard's instance switcher.
Values: true|false, integers, null to restore a default, comma lists or JSON arrays, JSON objects.

Examples:
  $ dutydeck settings instances
  $ dutydeck settings bot list --instance tag
  $ dutydeck settings bot show cli_xxx
  $ dutydeck settings bot set cli_xxx adhdMode=true mentionPolicy=topic
  $ dutydeck settings group set oc_xxx modelOverride=gpt-5.5 oncall=true participation=selective
  $ dutydeck settings usage set-cap 50 --app cli_xxx`);
  settings.command('terminal-backend [tmux|herdr]')
    .description('Get/set the primary terminal backend for NEW pty-cli sessions in this runtime; ACP stays ACP, existing sessions keep their backend')
    .option('--url <url>', 'Target local runtime URL (requires its exact --database)')
    .option('--database <path>', 'Exact database of the target runtime')
    .action((value, _options, command) => { const options = command.optsWithGlobals(); return handlers.terminalBackend?.(value, { url: options.url, database: options.database }); });
  const withTarget = (command: Command) => command
    .option('--instance <id>', 'Peer instance id from `dutydeck settings instances`')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token');
  const runSettings = (action: SettingsAction, command: Command, input: SettingsCommandInput = {}) => {
    const { instance, url, database } = command.optsWithGlobals();
    return handlers.settings?.(action, { instance, url, database, ...input });
  };
  const schedules = program.command('schedule').description('Create and manage persistent Agent schedules; every command prints JSON');
  for (const action of ['create', 'list', 'show', 'update', 'enable', 'disable', 'run', 'delete', 'history'] as const) {
    const command = withTarget(schedules.command(['create', 'list'].includes(action) ? action : `${action} <id>`))
      .option('--session <id>', 'Existing session; otherwise list all sessions, or create one with --agent')
      .option('--expected-revision <number>', 'Reject a concurrent edit; defaults to the revision just read');
    if (action === 'create' || action === 'update') command
      .option('--name <name>', 'Schedule name')
      .option('--prompt <text>', 'Instructions to execute when the schedule fires')
      .option('--cron <expression>', 'Five-field cron expression')
      .option('--every <minutes>', 'Fixed interval in minutes (minimum 1)')
      .option('--at <local-time>', 'Run once at YYYY-MM-DDTHH:mm[:ss] in --timezone')
      .option('--timezone <iana-zone>', 'IANA timezone; creation defaults to this computer’s timezone')
      .option('--mode <mode>', action === 'create'
        ? 'session (default): run in the session with its history; fresh: a new session each time, results still go back here; independent: one dedicated worktree session'
        : 'Switch between session and fresh; independent schedules cannot switch')
      .option('--until <condition>', 'Completion condition checked on every run; once met the Agent stops the schedule with stop-self (recurring schedules only)')
      .option('--deadline <time>', 'Disable automatically at this time if completion is not confirmed: ISO time with offset, or YYYY-MM-DDTHH:mm in the schedule timezone')
      .option('--template <id@version>', 'Start this saved work-item template on every run, with --prompt as its goal (session mode only)')
      .option('--condition-command <command>', action === 'create'
        ? 'Pre-check shell command run in the schedule directory before waking the Agent; exit 0 runs, non-zero skips this time'
        : 'Replace the pre-check shell command; an empty string clears it')
      .option('--condition-timeout <seconds>', 'Pre-check timeout in seconds, 1-20 (default 15); a timeout counts as a failed run')
      .option('--input <json>', 'Complete create input or update patch as JSON; null clears completionCondition, deadlineAt, workTemplate or precondition')
      .option('--file <path>', 'Read the JSON input from this file');
    if (action === 'create') command
      .option('--additional', '确需在本事项另建一个循环计划')
      .option('--agent <id>', 'Create a new idle session for this Agent; the prompt runs only when triggered')
      .option('--cwd <path>', 'Workspace directory for a new session')
      .option('--workspace <mode>', 'shared (default) or worktree for a new session')
      .option('--model <model>', 'Model for a new session')
      .option('--permission-mode <mode>', 'Permission mode for a new session; defaults to the Agent setting');
    if (action === 'run') command.option('--idempotency-key <key>', 'Reuse this key to return the same manual execution after a lost response');
    command.action((...args: unknown[]) => {
      const parsed = args.at(-1) as Command;
      return handlers.schedule?.(action, ['create', 'list'].includes(action) ? undefined : args[0] as string, parsed.optsWithGlobals());
    });
  }
  addLegacyScheduleRequest(schedules, handlers);
  const pullRequests = program.command('pr').description('Follow pull requests of a session: list, claim an existing PR, stop following; every command prints JSON');
  for (const [action, usage, description] of [
    ['list', 'list', 'List PRs opened or followed by the session'],
    ['follow', 'follow <link>', 'Claim an existing PR (link or number) in the session workspace repository and follow its CI and review comments'],
    ['stop', 'stop <id>', 'Stop following (or cancel an unconfirmed /pr proposal)']
  ] as const) {
    withTarget(pullRequests.command(usage)).description(description)
      .requiredOption('--session <id>', 'Session that owns the PR follow-up')
      .action((...args: unknown[]) => handlers.pullRequest?.(action, action === 'list' ? undefined : args[0] as string, (args.at(-1) as Command).optsWithGlobals()));
  }
  const nodes = program.command('node').description('Connect other machines to this Dutydeck and dispatch tasks to them; every command prints JSON').addHelpText('after', `
On the main service:
  $ dutydeck node invite --name laptop          # one-time code, valid for 10 minutes
  $ dutydeck node list
  $ dutydeck node dispatch node-1a2b3c4d --agent codex --cwd /home/me/code/app --prompt "Fix the failing test"
On the machine that joins (it dials out; no inbound port is opened):
  $ dutydeck node join https://dutydeck.example.com --allow-dir ~/code --allow tasks

Without --allow the main service can only read sessions inside the allowed directories.
  tasks      create and continue tasks: Agents then run commands as your user on that machine
  approvals  answer permission requests and use full-trust (requires tasks)
  terminal   open session terminals and run verification commands
The directory list limits where sessions start and which are visible; it is not a sandbox for the Agent.`);
  const nodeTarget = (command: Command) => command
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database; join, permissions and leave change the credential stored next to it');
  const runNode = (action: Parameters<NonNullable<CliHandlers['node']>>[0]) => (...args: unknown[]) =>
    handlers.node?.(action, (args.slice(0, -2) as string[]), (args.at(-1) as Command).optsWithGlobals());
  const collect = (value: string, previous: string[] = []) => [...previous, value];
  nodeTarget(nodes.command('invite').description('Issue a one-time join code')).option('--name <name>', 'Name to give the machine; defaults to its host name').action(runNode('invite'));
  nodeTarget(nodes.command('list').description('List machines, their status and the tasks dispatched to them')).action(runNode('list'));
  nodeTarget(nodes.command('rename <node-id> <name>').description('Rename a machine')).action(runNode('rename'));
  nodeTarget(nodes.command('revoke <node-id>').description('Remove a machine: disconnects it immediately and invalidates its credential')).action(runNode('revoke'));
  nodeTarget(nodes.command('dispatch <node-id>').description('Create a task on a machine'))
    .requiredOption('--agent <id>', 'Agent on that machine')
    .option('--prompt <text>', 'Task goal').option('--stdin', 'Read the task goal from stdin')
    .option('--cwd <path>', 'Directory on that machine; defaults to its first allowed directory')
    .option('--permission-mode <mode>', 'ask, approve-reads, deny-all or full-trust; defaults to the Agent setting')
    .option('--workspace <mode>', 'shared (default) or worktree; worktree fails instead of falling back when it cannot be created')
    .option('--model <model>', 'Model')
    .option('--wait-online', 'If the machine is offline, queue the task until it reconnects')
    .option('--key <key>', 'Reuse this id when retrying so the task runs at most once')
    .action(runNode('dispatch'));
  nodeTarget(nodes.command('cancel <dispatch-id>').description('Cancel a queued dispatch that has not been sent')).action(runNode('cancel'));
  nodeTarget(nodes.command('join <main-url>').description('Connect this machine to a main service; the join code is read from hidden input or --code-fd'))
    .option('--code-fd <fd>', 'Read the join code from this file descriptor (0 = stdin)')
    .option('--allow-dir <path>', 'Directory the main service may use (repeatable, required)', collect)
    .option('--allow <list>', 'Comma list of tasks, approvals, terminal; default: read-only')
    .option('--name <name>', 'Name shown on the main service; ignored when the invite already has one')
    .option('--insecure-http', 'Allow plain http to a non-loopback main service (trusted networks only)')
    .action(runNode('join'));
  nodeTarget(nodes.command('permissions').description('Show or change what this machine allows the main service to do'))
    .option('--allow-dir <path>', 'Replace the allowed directories (repeatable)', collect)
    .option('--allow <list>', 'Replace the allowed capabilities; an empty string means read-only')
    .action(runNode('permissions'));
  nodeTarget(nodes.command('status').description('Show whether this machine is connected to its main service')).action(runNode('status'));
  nodeTarget(nodes.command('leave').description('Disconnect this machine and delete its credential')).action(runNode('leave'));
  withTarget(settings.command('explain').description('Explain saved configuration, current session and recorded task/attempt evidence (read-only)'))
    .requiredOption('--session <id>', 'Session to explain')
    .option('--task <id>', 'Accepted task snapshot and tool action evidence')
    .option('--attempt <id>', 'Specific attempt of --task; defaults to its current attempt')
    .action((_options, command) => { const options = command.optsWithGlobals(); return runSettings('configuration-explain', command, { sessionId: options.session, taskId: options.task, attemptId: options.attempt }); });
  withTarget(settings.command('instances').description('List peer instances that --instance can reach'))
    .action((_options, command) => runSettings('instances', command));
  withTarget(settings.command('agents').description('List the Agents that bot and group settings can select'))
    .action((_options, command) => runSettings('agents', command));

  const pluginBindings = settings.command('plugin-binding').description('Package bindings and effective skills (dashboard: 插件与技能)');
  pluginBindings.command('secret-set <package> <reference>').description('Create a namespaced local plugin secret; values are never command arguments')
    .option('--database <path>', 'Local runtime database location').option('--value-fd <fd>', 'Inherited input descriptor; otherwise hidden TTY input')
    .action((plugin, reference, options, command) => handlers.pluginBindingSecretSet?.(plugin, reference, serverOptionsFrom(options, command)));
  withTarget(pluginBindings.command('list')).action((_options, command) => runSettings('plugin-binding-list', command));
  for (const action of ['set', 'explain'] as const) {
    const command = withTarget(pluginBindings.command(action === 'set' ? 'set <package> [key=value...]' : 'explain <package>'))
      .option('--app <app-id>', 'Bot binding target').option('--chat <chat-id>', 'Group binding target (requires --app)')
      .option('--workspace <path>', 'Exact project directory for Web tasks, including managed worktrees')
      .option('--expected-revision <number>', 'Reject concurrent edits');
    if (action === 'set') command.addHelpText('after', fieldsHelp(pluginBindingFields)).action((pluginName, pairs, _options, command) => {
      const options = command.optsWithGlobals();
      return runSettings('plugin-binding-set', command, { pluginName, pairs, appId: options.app, chatId: options.chat, workspaceRoot: options.workspace, expectedRevision: options.expectedRevision });
    });
    else command.action((pluginName, _options, command) => { const options = command.optsWithGlobals(); return runSettings('plugin-binding-explain', command, { pluginName, appId: options.app, chatId: options.chat, workspaceRoot: options.workspace }); });
  }

  const agentSettings = settings.command('agent').description('Claude Code model service settings (dashboard: Agent)');
  withTarget(agentSettings.command('show <agent-id>').description('Show model service settings; the API Key is never printed')
    .option('--app <app-id>', 'Show this bot’s independent model service settings'))
    .action((agentId, options, command) => runSettings('agent-show', command, { agentId, appId: options.app }));
  withTarget(agentSettings.command('set <agent-id> [key=value...]').description('Apply when the next Agent process starts; recreate running sessions for immediate use. Empty model/baseUrl restores CLI defaults')
    .option('--api-key-fd <fd>', 'Replace API Key from this file descriptor (0 = stdin); omitted keeps it')
    .option('--app <app-id>', 'Configure only this bot; set its model with settings bot set <app-id> defaultModel=...'))
    .addHelpText('after', `${fieldsHelp(agentFields)}${fieldsHelp(agentConfigFields)}`)
    .action((agentId, pairs, options, command) => runSettings('agent-set', command, { agentId, appId: options.app, pairs, apiKeyFd: options.apiKeyFd }));

  const botSettings = settings.command('bot').description('Bot settings (dashboard: 机器人)');
  withTarget(botSettings.command('prompt-history <app-id>').description('查看提示词历史版本'))
    .action((appId, _options, command) => runSettings('bot-prompt-history', command, { appId }));
  withTarget(botSettings.command('prompt-show <app-id> <version>').description('查看完整提示词版本'))
    .action((appId, version, _options, command) => runSettings('bot-prompt-show', command, { appId, version }));
  withTarget(botSettings.command('prompt-diff <app-id> <a> <b>').description('按行对比两个提示词版本'))
    .action((appId, version, compareVersion, _options, command) => runSettings('bot-prompt-diff', command, { appId, version, compareVersion }));
  withTarget(botSettings.command('prompt-rollback <app-id> <version>').description('回退提示词并保存为新版本'))
    .action((appId, version, _options, command) => runSettings('bot-prompt-rollback', command, { appId, version }));
  withTarget(botSettings.command('list').description('List bots on the runtime'))
    .action((_options, command) => runSettings('bot-list', command));
  withTarget(botSettings.command('show <app-id>').description('Print every setting of a bot; the App Secret is never printed'))
    .action((appId, _options, command) => runSettings('bot-show', command, { appId }));
  withTarget(botSettings.command('set <app-id> [key=value...]').description('Change bot settings; keys not given keep their values')
    .option('--app-secret-fd <fd>', 'Also replace the App Secret, read from this file descriptor (0 = stdin)'))
    .addHelpText('after', fieldsHelp(botFields))
    .action((appId, pairs, options, command) => runSettings('bot-set', command, { appId, pairs, appSecretFd: options.appSecretFd }));
  withTarget(botSettings.command('add <app-id> [key=value...]').description('Bind an existing Feishu/Lark app as a bot; may also set allowedUserNames, allowedBotNames, allowedUsers, allowedEmails, allowedBots')
    .requiredOption('--app-secret-fd <fd>', 'Read the App Secret from this file descriptor (0 = stdin)'))
    .action((appId, pairs, options, command) => runSettings('bot-add', command, { appId, pairs, appSecretFd: options.appSecretFd }));
  withTarget(botSettings.command('remove <app-id>').description('Delete a bot with its saved credentials and settings')
    .option('--yes', 'Confirm the deletion'))
    .action((appId, options, command) => runSettings('bot-remove', command, { appId, yes: options.yes === true }));
  withTarget(botSettings.command('install-hook <app-id> [key=value...]').description('Install the high-risk command hook for the bot Agent; needed before riskControlMode=enforced')
    .option('--pattern <regex>', 'High-risk command pattern; defaults to the saved one')
    .option('--prepare', 'Only prepare hook files; do not save bot settings'))
    .addHelpText('after', fieldsHelp({ workspace: 'string', defaultAgentId: 'string', fallbackAgentId: 'string', defaultAgentWeights: 'json' }))
    .action((appId, pairs, options, command) => runSettings('bot-install-hook', command, { appId, pairs, pattern: options.pattern, prepare: options.prepare === true }));

  const botAdminSettings = botSettings.command('admin').description('机器人管理员（dashboard: 机器人管理员）；只有安装管理员能改，Agent 会话里不能改');
  withTarget(botAdminSettings.command('list <app-id>').description('查看机器人管理员'))
    .action((appId, _options, command) => runSettings('bot-admin-list', command, { appId }));
  withTarget(botAdminSettings.command('add <app-id> <open-id-or-email>').description('添加机器人管理员；open_id 必须属于这个机器人的飞书应用')
    .option('--high-risk', '同时允许批准高风险操作和记住工作区审批；对已有管理员执行会补上这项授权'))
    .action((appId, user, options, command) => runSettings('bot-admin-add', command, { appId, user, highRisk: options.highRisk === true }));
  withTarget(botAdminSettings.command('remove <app-id> <open-id>').description('移除机器人管理员，立即生效'))
    .action((appId, user, _options, command) => runSettings('bot-admin-remove', command, { appId, user }));

  const channelBotSettings = settings.command('channel-bot').description('Foundation draft bot settings and SecretRef selection (dashboard: 群配置与权限)');
  withTarget(channelBotSettings.command('list').description('List foundation bot IDs and credential metadata'))
    .action((_options, command) => runSettings('channel-bot-list', command));
  withTarget(channelBotSettings.command('show <id>').description('Show a foundation bot by its internal ID, not its App ID'))
    .action((channelBotId, _options, command) => runSettings('channel-bot-show', command, { channelBotId }));
  withTarget(channelBotSettings.command('set <id> <key=value...>').description('Update a staged/disabled bot; credentialRef=null clears the selection')
    .option('--expected-revision <number>', 'Reject a concurrent edit; defaults to the revision just read'))
    .addHelpText('after', fieldsHelp(channelBotFields))
    .action((channelBotId, pairs, options, command) => runSettings('channel-bot-set', command, { channelBotId, pairs, expectedRevision: options.expectedRevision }));

  const groupBindingSettings = settings.command('group-binding').description('Offline foundation group policy drafts (dashboard: 群配置与权限); does not activate runtime policies');
  withTarget(groupBindingSettings.command('list').description('List offline bindings by internal ID')
    .option('--bot <id>', 'Only bindings of this internal channel bot ID'))
    .action((options, command) => runSettings('group-binding-list', command, { channelBotId: options.bot }));
  withTarget(groupBindingSettings.command('show <id>').description('Show a foundation group binding by internal ID'))
    .action((groupBindingId, _options, command) => runSettings('group-binding-show', command, { groupBindingId }));
  withTarget(groupBindingSettings.command('add <id> [key=value...]').description('Create a staged offline binding; existing bindings are never overwritten')
    .requiredOption('--bot <id>', 'Internal channel bot ID')
    .requiredOption('--chat <chat-id>', 'External chat ID'))
    .addHelpText('after', fieldsHelp(groupBindingCreateFields))
    .action((groupBindingId, pairs, options, command) => runSettings('group-binding-add', command, { groupBindingId, channelBotId: options.bot, chatId: options.chat, pairs }));
  withTarget(groupBindingSettings.command('set <id> <key=value...>').description('Update an offline binding; omitted keys keep their values')
    .option('--expected-revision <number>', 'Reject a concurrent edit; defaults to the revision just read'))
    .addHelpText('after', fieldsHelp(groupBindingFields))
    .action((groupBindingId, pairs, options, command) => runSettings('group-binding-set', command, { groupBindingId, pairs, expectedRevision: options.expectedRevision }));

  const groupSettings = settings.command('group').description('Per-group settings of each bot (dashboard: 群聊)');
  withTarget(groupSettings.command('list').description('List synced groups and the binding of each bot')
    .option('--app <app-id>', 'Only groups of this bot'))
    .action((options, command) => runSettings('group-list', command, { appId: options.app }));
  withTarget(groupSettings.command('show <chat-id>').description('Print a group binding, its effective settings, collaboration settings, duty, scenario packs, external status and matched name rule')
    .option('--app <app-id>', 'Bot to show when several bots share the group'))
    .action((chatId, options, command) => runSettings('group-show', command, { chatId, appId: options.app }));
  withTarget(groupSettings.command('preview <chat-id> <scenario-id>').description('Preview scenario rules against recent group messages without enabling the scenario')
    .option('--app <app-id>', 'Bot to use when several bots share the group')
    .option('--params <json>', 'Draft parameter overrides as a JSON object')
    .option('--limit <count>', 'Recent messages to inspect (default 50, maximum 200)'))
    .action((chatId, scenarioId, options, command) => runSettings('group-preview', command, { chatId, scenarioId, appId: options.app, scenarioParams: options.params, limit: options.limit }));
  withTarget(groupSettings.command('set <chat-id> <key=value...>').description('Change group settings; keys not given keep their values')
    .option('--app <app-id>', 'Bot to change when several bots share the group'))
    .addHelpText('after', `${fieldsHelp(groupFields)}
Object values take the JSON shape printed by \`group show\`. agentOverride, workspaceOverride, modelOverride
and reasoningOverride also accept inherit, clear or a plain value. roleChanges and accessOverride use
principal ids from \`group members\`. scenarios takes {"<pack id>":{"enabled":true,"params":{...}}} or
{"<pack id>":null}; params may list only the keys to change. Packs and their params are listed by \`group show\`.
externalAccess overrides the bot's externalGroupAccess for this group. shareConclusions=allow lets other
groups of the same bot look up conclusions of this group; messages also lets them search its recent
messages and follow-ups; deny (the default) shares nothing, and external groups never share.
inherit follows the name rule. ruleChoices takes
{"<item>":"own|rule|auto"}: own ignores the name rule, rule ignores the group's own value, auto uses the
group's value when it has one. Items: participation, instructions, maxProactivePerHour, maxDecisionsPerHour,
colleagueInput, shareConclusions, teamMemory, scenario:<pack id>. teamMemory makes an exception
for this group: the bot's teamMemoryEnabled already covers every internal group it is in, including new ones.
on collects what members say into team memory, and other groups of the same bot where it is in effect can
quote it with speaker and date; off neither collects nor reads and hides what came from this group; inherit
follows the name rule, then the bot. See \`team-memory --help\`.
colleagueInput overrides the bot's colleagueInput for this group: direct
handles messages from other people as before while a task runs, adopt turns them into suggestions that only
enter the task after its requester adopts them; inherit restores the rule or bot setting.
alarm=<JSON> (the old flat alarm subscription) still works for one release and is converted to scenarios.alarm.`)
    .action((chatId, pairs, options, command) => runSettings('group-set', command, { chatId, pairs, appId: options.app }));
  withTarget(groupSettings.command('members <chat-id>').description('List group members with the principal ids used by accessOverride and roleChanges')
    .option('--app <app-id>', 'Bot to ask when several bots share the group')
    .option('--page-token <token>', 'Next page token from the previous result'))
    .action((chatId, options, command) => runSettings('group-members', command, { chatId, appId: options.app, pageToken: options.pageToken }));
  withTarget(groupSettings.command('sync <app-id>').description('Refresh the groups a bot is in; needed before configuring a new group'))
    .action((appId, _options, command) => runSettings('group-sync', command, { appId }));
  withTarget(groupSettings.command('rules <app-id>').description('Print the name rules of a bot, their confirmation state and the groups each one currently covers; edit them with `bot set <app-id> groupRules=<JSON>`'))
    .action((appId, _options, command) => runSettings('group-rules', command, { appId }));
  withTarget(groupSettings.command('rule-preview <app-id> <pattern>').description('Show which groups a name pattern matches now (* is the only wildcard, whole name, case-insensitive)'))
    .action((appId, pattern, _options, command) => runSettings('group-rule-preview', command, { appId, pattern }));
  withTarget(groupSettings.command('rule-confirm <app-id> <rule-id>').description('Send the rule owner a new confirmation card for the scenario packs of a rule'))
    .action((appId, ruleId, _options, command) => runSettings('group-rule-confirm', command, { appId, ruleId }));

  const followupSettings = settings.command('followup').description('Todo patrol of a group: a weekly check of a todo source, sent to the group and to each owner (dashboard: 群聊 → 待办巡检)');
  withTarget(followupSettings.command('show <chat-id>').description('Print the patrol settings, its state, the last run and the todo sources available in this group')
    .option('--app <app-id>', 'Bot to use when several bots share the group'))
    .action((chatId, options, command) => runSettings('followup-show', command, { chatId, appId: options.app }));
  withTarget(followupSettings.command('set <chat-id> <key=value...>').description('Create or change the patrol; keys not given keep their values')
    .option('--app <app-id>', 'Bot to use when several bots share the group')
    .option('--expected-revision <number>', 'Reject a concurrent edit; defaults to the revision just read'))
    .addHelpText('after', `${fieldsHelp(followupFields)}
A new patrol needs responsible=<open_id>, the administrator who receives the preview. Nothing else is sent and no todo
is changed until that person clicks 「开始发到群里」 in Lark. Changing source, responsible, checks or owners returns to preview.
source is local (this group's follow-ups) or <plugin>/<provider> from \`followup show\`. weekday is 1 (Monday) to 7, time is HH:MM.
checks takes any of ${followupChecks.join(',')}. owners maps a person id or name in the source to an open_id: {"alice":"ou_..."}.`)
    .action((chatId, pairs, options, command) => runSettings('followup-set', command, { chatId, pairs, appId: options.app, expectedRevision: options.expectedRevision }));
  withTarget(followupSettings.command('preview <chat-id>').description('Send the responsible administrator a new preview; refused once the patrol has started')
    .option('--app <app-id>', 'Bot to use when several bots share the group'))
    .action((chatId, options, command) => runSettings('followup-preview', command, { chatId, appId: options.app }));

  const usageSettings = settings.command('usage').description('Usage summary and monthly usage caps (dashboard: 用量)');
  withTarget(usageSettings.command('show').description('Print usage of this month and week, and the caps with what each has used'))
    .action((_options, command) => runSettings('usage-show', command));
  withTarget(usageSettings.command('set-cap [monthly-usd]').description('Set monthly caps (US dollars, tokens, tasks) of a bot, of one group with --chat, or of one person with --user; limits you omit are kept, `none` removes one')
    .requiredOption('--app <app-id>', 'Bot')
    .option('--chat <chat-id>', 'Group (oc_...)')
    .option('--user <open-id>', 'Person (ou_..., as seen by this bot)')
    .option('--tokens <count>', 'Input (without cache reads) + cache write + output tokens per month, or none')
    .option('--tasks <count>', 'Dispatched tasks per month, or none'))
    .action((amount, options, command) => runSettings('usage-set-cap', command, { amount, appId: options.app, chatId: options.chat, userId: options.user, tokens: options.tokens, tasks: options.tasks }));
  withTarget(usageSettings.command('remove-cap').description('Remove the monthly caps of a bot, of one group with --chat, or of one person with --user')
    .requiredOption('--app <app-id>', 'Bot')
    .option('--chat <chat-id>', 'Group (oc_...)')
    .option('--user <open-id>', 'Person (ou_...)'))
    .action((options, command) => runSettings('usage-remove-cap', command, { appId: options.app, chatId: options.chat, userId: options.user }));
  const approvalRules = settings.command('approval-rules').description('Commands allowed per bot and workspace from Lark approval cards (dashboard: Agent > 按工作区允许的命令); new rules are only created on a card');
  withTarget(approvalRules.command('list').description('List rules: bot, workspace (real path), command prefix, who created it and when')
    .option('--app <app-id>', 'Only this bot')
    .option('--workspace <path>', 'Only this workspace directory, compared by real path'))
    .action((options, command) => runSettings('approval-rule-list', command, { appId: options.app, workspace: options.workspace }));
  withTarget(approvalRules.command('remove <rule-id>').description('Revoke a rule; the next matching command asks for approval again'))
    .action((ruleId, _options, command) => runSettings('approval-rule-remove', command, { ruleId }));
  const roleProfiles = settings.command('role-profiles').description('Reusable permission profiles for bots (dashboard: 飞书 > 权限档案); bind one with settings bot set <app-id> roleProfileId=<id>');
  withTarget(roleProfiles.command('list').description('List profiles, the bots and groups using them, and group bindings'))
    .action((_options, command) => runSettings('role-profile-list', command));
  withTarget(roleProfiles.command('set <profile-id> <key=value...>').description('Create or change a profile; unset abilities stay denied').addHelpText('after', `
Keys:
  name=<text>             Shown when an operation is blocked
  tools=<list>            Any of read,edit,execute,network,subagent (replaces the list)
  commands=<list>         Allowed programs and subcommands, e.g. "git log,git status"
  writableDirs=<list>     Directories that may be written, relative to the workspace or absolute
  namedTools=<list>       MCP tools, plugin tools (plugin/tool) and dutydeck:<command>; a trailing * matches a prefix`))
    .action((profileId, pairs, _options, command) => runSettings('role-profile-set', command, { profileId, pairs }));
  withTarget(roleProfiles.command('remove <profile-id>').description('Delete a profile that no bot or group uses'))
    .action((profileId, _options, command) => runSettings('role-profile-remove', command, { profileId }));
  withTarget(roleProfiles.command('bind-group <chat-id> <profile-id>').description('Narrow a bot in one group with a second profile; use none to remove it')
    .requiredOption('--app <app-id>', 'Bot'))
    .action((chatId, profileId, options, command) => runSettings('role-profile-bind-group', command, { chatId, profileId, appId: options.app }));
  withTarget(roleProfiles.command('agents').description('Show which tool categories each Agent can block before execution')
    .option('--workspace <path>', 'Also check the hook installed in this workspace'))
    .action((options, command) => runSettings('role-profile-agents', command, { workspace: options.workspace }));

  const task = program.command('task').description('Open task commands for external programs');
  for (const action of ['list', 'read', 'send', 'interrupt', 'decide', 'archive'] as const) {
    const command = task.command(action === 'list' ? 'list' : `${action} <id>`)
      .option('--url <url>', 'Exact local runtime URL; requires --database')
      .option('--database <path>', 'Runtime database used for local authentication')
      .option('--json', 'Print one JSON response');
    if (action === 'list' || action === 'read') command.option('--limit <count>', 'Maximum items (1-200)');
    else command.option('--client <name>', 'Audit client name ([a-z0-9-]{1,32})');
    if (action === 'list') command.option('--recent', 'Running tasks and tasks completed within the last 24 hours');
    if (action === 'send') command.option('--text <text>', 'User input').option('--stdin', 'Read input from stdin').option('--mode <mode>', 'queue or steer', 'queue');
    if (action === 'decide') command.requiredOption('--waiting <id>', 'Pending approval or question').requiredOption('--option <id>', 'allow, deny, answer or a choice value').option('--text <text>', 'Answer or rejection reason');
    if (action === 'list') command.action((options, command) => handlers.task?.({ action, ...options, ...localRuntimeOptionsFrom(options, command) }));
    else command.action((id, options, command) => handlers.task?.({ action, id, ...options, ...localRuntimeOptionsFrom(options, command) }));
  }

  const session = program.command('session').enablePositionalOptions().description('Relay messages to the user who owns the current Dutydeck session');
  session.command('list')
    .description('List sessions on the local runtime')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((options, command) => handlers.sessionNames?.('list', {}, localRuntimeOptionsFrom(options, command)));

  session.command('rename <session-id> <name>')
    .description('Rename a session on the local runtime')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((sessionId, name, options, command) => handlers.sessionNames?.('rename', { sessionId, name }, localRuntimeOptionsFrom(options, command)));

  session.command('reset-name <session-id>')
    .description('Reset custom name of a session on the local runtime')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((sessionId, options, command) => handlers.sessionNames?.('reset-name', { sessionId }, localRuntimeOptionsFrom(options, command)));

  session.command('import [native-session-id]')
    .description('List Claude Code and Codex sessions started in your own terminals, or import one by its native ID')
    .option('--agent <id>', 'Terminal Agent that continues the session (default: the first matching one)')
    .option('--confirm-exited', 'Confirm the original terminal has exited when Dutydeck cannot verify it')
    .option('--limit <count>', 'Maximum sessions to list (1-200)')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((nativeSessionId, options, command) => handlers.nativeSessions?.({ nativeSessionId, agentId: options.agent, confirmExited: options.confirmExited,
      limit: options.limit, json: options.json, ...localRuntimeOptionsFrom(options, command) }));

  session.command('herdr [args...]')
    .description('Prepare or operate the current session’s dedicated Herdr side workspace')
    .passThroughOptions()
    .allowUnknownOption()
    .allowExcessArguments()
    .addHelpText('after', herdrHelp)
    .action((_args, _options, command) => handlers.sessionHerdr?.(command.args));
  addSessionRelayCommands(session, handlers);

  // canonical 命令是 `dutydeck migrate`；`dutydeck botmux` 保留为兼容别名，二者行为完全一致。
  // 别名输出的 JSON command 字段必须保持历史值（botmux.discover/plan/archive），由 action 按 invokedAs 区分。
  const addMigrateCommands = (parent: Command, invokedAs: 'migrate' | 'botmux') => {
    addLegacySourceOptions(parent.command('discover')
      .description('Discover and classify source artifacts without changing either system')
      .option('--output <file>', 'Write the redacted report to a new private file'))
      .action(options => handlers.legacyDiscover?.({ ...options, invokedAs }));
    addLegacySourceOptions(parent.command('plan')
      .description('Create a redacted NO_GO migration plan without writing Dutydeck data')
      .option('--output <file>', 'Write the redacted manifest to a new private file'))
      .action(options => handlers.legacyPlan?.({ ...options, invokedAs }));
    addLegacySourceOptions(parent.command('archive')
      .description('Copy eligible artifacts into a new encrypted private archive')
      .requiredOption('--output <directory>', 'New private archive directory')
      .option('--passphrase-fd <fd>', 'Read the archive passphrase from an explicitly supplied file descriptor'))
      .action(options => handlers.legacyArchive?.({ ...options, invokedAs }));
  };
  const migrate = program.command('migrate').description('Inspect legacy Botmux data with the read-only migration importer');
  addMigrateCommands(migrate, 'migrate');
  const botmux = program.command('botmux').description('Deprecated alias for `dutydeck migrate`');
  addMigrateCommands(botmux, 'botmux');

  const secret = program.command('secret').description('Manage local SecretRef metadata and encrypted-channel credentials without printing values');
  secret.command('migrate-lark')
    .option('--dry-run')
    .option('--revert')
    .action((options, command) => handlers.secretMigrateLark?.(serverOptionsFrom(options, command)));
  secret.command('list')
    .description('List SecretRef metadata and file availability; never prints secret values')
    .action((options, command) => handlers.secretList?.(serverOptionsFrom(options, command)));
  secret.command('set')
    .description('Create a local Lark credential SecretRef from hidden TTY input or --value-fd')
    .argument('<id>', 'Opaque SecretRef ID')
    .option('--value-fd <fd>', 'Read strict credential bundle JSON from an inherited file descriptor')
    .action((id, options, command) => handlers.secretSet?.(id, serverOptionsFrom(options, command)));
  secret.command('rotate')
    .description('Conditionally rotate a local Lark credential SecretRef')
    .argument('<id>', 'Opaque SecretRef ID')
    .requiredOption('--expected-revision <revision>', 'Current SecretRef revision for CAS')
    .option('--value-fd <fd>', 'Read strict credential bundle JSON from an inherited file descriptor')
    .action((id, options, command) => handlers.secretRotate?.(id, serverOptionsFrom(options, command) as SecretRotateCliOptions));
  secret.command('remove')
    .description('Remove an unreferenced local SecretRef and its value')
    .argument('<id>', 'Opaque SecretRef ID')
    .requiredOption('--expected-revision <revision>', 'Current SecretRef revision for CAS')
    .action((id, options, command) => handlers.secretRemove?.(id, serverOptionsFrom(options, command) as SecretRemoveCliOptions));

  const plugin = program.command('plugin').description('Install and manage Dutydeck plugins (commands, agents, skills, triggers, hooks, providers)');
  const pluginOptions = (options: PluginCliOptions, command: Command): PluginCliOptions => {
    const database = command.optsWithGlobals().database;
    return { ...options, ...(typeof database === 'string' ? { database } : {}) };
  };
  plugin.command('install <source>')
    .description('Install from a local directory, a git URL (git+https://…, git@…, file://…; #ref pins a branch, tag or commit) or an npm package (npm:name@version)')
    .option('--scope <scope>', 'global, bot:<appId> or workspace:<path>', 'global')
    .option('--yes', 'Trust the hooks and providers the plugin declares without prompting')
    .option('--json', 'Print the result as a single line of JSON')
    .action((source, options, command) => handlers.plugin?.('install', [source], pluginOptions(options, command)));
  plugin.command('uninstall <name>').description('Remove an installed plugin, its trigger tokens and its configuration')
    .option('--json', 'Print the result as a single line of JSON')
    .action((name, options, command) => handlers.plugin?.('uninstall', [name], pluginOptions(options, command)));
  plugin.command('enable <name>').description('Enable an installed plugin (takes effect after dutydeck restart)')
    .option('--json', 'Print the result as a single line of JSON')
    .action((name, options, command) => handlers.plugin?.('enable', [name], pluginOptions(options, command)));
  plugin.command('disable <name>').description('Disable a plugin without removing it (takes effect after dutydeck restart)')
    .option('--json', 'Print the result as a single line of JSON')
    .action((name, options, command) => handlers.plugin?.('disable', [name], pluginOptions(options, command)));
  plugin.command('list').description('List installed plugins with their source, pinned version and problems')
    .option('--json', 'Print the result as a single line of JSON')
    .action((options, command) => handlers.plugin?.('list', [], pluginOptions(options, command)));
  plugin.command('update [name]').description('Stage an immutable candidate without changing the active version; trust new capabilities')
    .option('--yes', 'Trust newly added hooks and providers without prompting')
    .option('--json', 'Print the result as a single line of JSON')
    .action((name, options, command) => handlers.plugin?.('update', name ? [name] : [], pluginOptions(options, command)));
  for (const action of ['activate', 'rollback', 'status'] as const) plugin.command(`${action} <name>`)
    .description(action === 'status' ? 'Show selected, candidate, live Host generations and activation blockers' : `${action === 'activate' ? 'Activate a staged candidate' : 'Restore the previous artifact'} while all affected runtimes are stopped and no recovery dependencies remain`)
    .option('--json', 'Print the result as a single line of JSON')
    .action((name, options, command) => handlers.plugin?.(action, [name], pluginOptions(options, command)));
  plugin.command('validate <path>').description('Check a plugin directory and report every problem with its file and field')
    .option('--strict', 'Run author checks for compatibility, permissions, paths and referenced skills')
    .option('--json', 'Print the result as a single line of JSON')
    .action((path, options, command) => handlers.plugin?.('validate', [path], pluginOptions(options, command)));
  for (const action of ['inspect', 'test'] as const) plugin.command(`${action} <source>`)
    .description(action === 'inspect' ? 'Inspect a plugin directory, tarball or remote source without installing it' : 'Run the plugin fixture checks against a directory, tarball or remote source')
    .option('--strict', 'Include strict compatibility and permission checks')
    .option('--json', 'Print the result as a single line of JSON')
    .action((source, options, command) => handlers.plugin?.(action, [source], pluginOptions(options, command)));
  plugin.command('init <name>').description('Create a plugin template')
    .option('--dir <path>', 'Target directory (default: ./<name>)')
    .option('--json', 'Print the result as a single line of JSON')
    .action((name, options, command) => handlers.plugin?.('init', [name], pluginOptions(options, command)));
  plugin.command('trigger-token <trigger>').description('Show (or create) the token of <plugin>/<trigger>; used as the request token or HMAC key')
    .option('--rotate', 'Replace the token; the old one stops working immediately')
    .option('--json', 'Print the result as a single line of JSON')
    .action((trigger, options, command) => handlers.plugin?.('trigger-token', [trigger], pluginOptions(options, command)));
  plugin.command('config <name> <key>').description('Set a userConfig value; sensitive values go to the local secret store')
    .option('--value <value>', 'Value for a non-sensitive key')
    .option('--value-fd <fd>', 'Read the value from this file descriptor (0 = stdin)')
    .option('--json', 'Print the result as a single line of JSON')
    .action((name, key, options, command) => handlers.plugin?.('config', [name, key], pluginOptions(options, command)));

  program.command('update [version]')
    .description('Update the global Dutydeck package to an exact version or npm dist-tag and restart the background service')
    .option('--dist-tag <tag>', 'npm dist-tag to install (default: latest)', 'latest')
    .option('--force', 'Skip waiting for running tasks and restart immediately')
    .option('--drain-timeout <seconds>', 'Maximum seconds to wait for running tasks before aborting restart (default: 900)')
    .action((version: string | undefined, options, command: Command) => {
      if (version !== undefined && command.getOptionValueSource('distTag') === 'cli') throw new Error('The exact update version and --dist-tag are mutually exclusive.');
      return handlers.update?.({ ...serverOptionsFrom(options, command), distTag: version === undefined ? options.distTag : undefined, version });
    });

  const backup = program.command('backup').description('Offline portable backups and quarantined restore into a new directory; external credential files are excluded; the full database may contain authentication tokens, signing keys and private content');
  backup.command('create').description('Require stopped database users; snapshot database and locked plugin files')
    .option('--database <file>', 'Explicit source SQLite database; required, no environment or daemon lookup')
    .requiredOption('--data-dir <directory>', 'Explicit source data directory containing this database')
    .requiredOption('--output <directory>', 'New private backup directory outside the source')
    .action((options, command) => handlers.backup?.('create', { ...options, ...databaseOptionsFrom(options, command) }));
  backup.command('inspect').description('Read-only format, hash, schema and SQLite checks; list missing external dependencies')
    .requiredOption('--archive <directory>', 'Backup directory')
    .action(options => handlers.backup?.('inspect', options));
  backup.command('restore').description('Validate in staging and restore to a new quarantined directory; never starts tasks')
    .requiredOption('--archive <directory>', 'Backup directory')
    .requiredOption('--target <directory>', 'New target directory; existing targets are rejected')
    .action(options => handlers.backup?.('restore', options));

  const deploy = program.command('deploy')
    .description('Deploy a built checkout as a versioned release: drain, switch releases/current, restart, health-check, and roll back only if the database schema is unchanged (never restore an old database snapshot)')
    .option('--source <directory>', 'Built Dutydeck checkout to deploy (default: the repository containing the current directory)')
    .option('--unit <unit>', 'systemd user unit that runs releases/current (default: dutydeck.service, or "unit" from --runtime deployment.json)')
    .option('--runtime <directory>', 'Bot runtime directory whose deployment.json supplies the address, database and unit')
    .option('--releases <directory>', 'Directory holding versioned releases and the current pointer (default: derived from the unit ExecStart)')
    .option('--port <port>', 'Port used for draining and the health check (default: from deployment.json or the unit)')
    .option('--node <path>', 'Node.js used to trial-load the release (default: the unit ExecStart interpreter)')
    .option('--no-restart', 'Only prepare the release and switch current; do not drain or restart')
    .option('--print-unit', 'Print the unit file rewritten to run releases/current, without changing anything')
    .option('--now', 'Deploy even outside DUTYDECK_DEPLOY_WINDOW')
    .option('--force', 'Skip waiting for running tasks and restart immediately')
    .option('--drain-timeout <seconds>', 'Maximum seconds to wait for running tasks before aborting (default: 900)')
    .option('--json', 'Print the result as a single line of JSON')
    // --port 会被根命令同名的服务选项截获，从合并后的全局选项里取回来。
    .action((options, command) => {
      const port = command.optsWithGlobals().port;
      return handlers.deploy?.({ ...options, ...(typeof port === 'string' ? { port } : {}) });
    });

  deploy.command('prune')
    .description('Delete old releases and deployment records (including database backups) beyond the newest N; never touches current, its previous release, or releases still referenced by running processes')
    .option('--unit <unit>', 'systemd user unit that runs releases/current (default: dutydeck.service, or "unit" from --runtime deployment.json)')
    .option('--runtime <directory>', 'Bot runtime directory whose deployment.json supplies the unit')
    .option('--releases <directory>', 'Directory holding versioned releases and the current pointer (default: derived from the unit ExecStart)')
    .option('--keep <count>', 'Newest releases and deployment records to keep (default: 5)')
    .option('--include-unmarked', 'Also prune deployment records left by manual deployments (no "created_by": "dutydeck deploy" in manifest.json); skipped when still referenced by a process or modified within the last hour')
    .option('--dry-run', 'List what would be deleted and the disk space it would free, without deleting anything')
    .option('--json', 'Print the result as a single line of JSON')
    // 与 deploy 同名的选项会被父命令截获，从合并后的全局选项里取回来。
    .action((_options, command) => {
      const merged = command.optsWithGlobals();
      const text = (value: unknown) => typeof value === 'string' ? value : undefined;
      return handlers.deployPrune?.({
        ...(text(merged.unit) ? { unit: text(merged.unit) } : {}), ...(text(merged.runtime) ? { runtime: text(merged.runtime) } : {}),
        ...(text(merged.releases) ? { releases: text(merged.releases) } : {}), ...(text(merged.keep) ? { keep: text(merged.keep) } : {}),
        dryRun: merged.dryRun === true, includeUnmarked: merged.includeUnmarked === true, json: merged.json === true
      });
    });

  const auth = program.command('auth').description('Manage access authentication');
  const authDatabase = 'Target database; defaults to DUTYDECK_DATABASE_URL, then the verified running daemon';
  auth.command('token')
    .description('Print the access token for remote API access (generates one on first use)')
    .option('--rotate', 'Generate a new token, invalidating the previous one')
    .option('--database <path>', authDatabase)
    .action((options, command) => handlers.authToken?.(authOptionsFrom(options, command)));
  auth.command('password').description('Manage the dashboard password used by browsers')
    .command('set')
    .description('Set or reset the dashboard password (reads stdin, or prompts twice on a terminal); only a scrypt hash is stored')
    .option('--generate', 'Generate a random password and print it once')
    .option('--database <path>', authDatabase)
    .action((options, command) => handlers.authPasswordSet?.(authOptionsFrom(options, command)));
  auth.command('share-key').description('Manage the key that signs Feishu card share links')
    .command('rotate')
    .description('Rotate the share-link signing key; every previously sent share link stops working')
    .option('--database <path>', authDatabase)
    .action((options, command) => handlers.authShareKeyRotate?.(authOptionsFrom(options, command)));

  const database = program.command('database').description('Inspect and upgrade Dutydeck execution database ledger');
  database.command('execution-status')
    .description('Inspect the execution schema and authority of a database in read-only mode')
    .option('--database <path>', 'SQLite database path')
    .action((options, command) => handlers.databaseExecutionStatus?.(databaseOptionsFrom(options, command)));
  database.command('upgrade-execution')
    .description('Upgrade a legacy Dutydeck database to execution ledger_v1 under maintenance isolation')
    .option('--database <path>', 'SQLite database path')
    .action((options, command) => handlers.databaseUpgradeExecution?.(databaseOptionsFrom(options, command)));
  database.command('retire-legacy')
    .description('Verify and archive migrated legacy sessions under maintenance isolation')
    .option('--database <path>', 'SQLite database path')
    .option('--hostname <hostname>', 'Exact hostname of the stopped legacy service')
    .option('--uid <uid>', 'Exact numeric uid of the stopped legacy service')
    .option('--tmux-socket <path>', 'Exact tmux socket used by legacy PTY sessions')
    .option('--acpx-directory <path>', 'Trusted migrated acpx directory for legacy ACP metadata')
    .action((options, command) => handlers.databaseRetireLegacy?.(databaseRetirementOptionsFrom(options, command)));

  const groups = program.command('workspace-groups').description('Manage workspace display grouping and assignments');

  groups.command('list')
    .description('List workspace groups, directory rules, and session assignments')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((options, command) => handlers.workspaceGroups?.('list', {}, localRuntimeOptionsFrom(options, command)));

  groups.command('create <name>')
    .description('Create a new workspace group')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((name, options, command) => handlers.workspaceGroups?.('create', { name }, localRuntimeOptionsFrom(options, command)));

  groups.command('rename <group-id> <name>')
    .description('Rename an existing workspace group')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((groupId, name, options, command) => handlers.workspaceGroups?.('rename', { groupId, name }, localRuntimeOptionsFrom(options, command)));

  groups.command('delete <group-id>')
    .description('Delete a workspace group, preserving sessions and falling back to directory rules')
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((groupId, options, command) => handlers.workspaceGroups?.('delete', { groupId }, localRuntimeOptionsFrom(options, command)));

  groups.command('move <group-id> [session-ids...]')
    .description('Assign sessions and/or directories to a workspace group')
    .option('--directory <path>', 'Directory absolute path to assign; repeatable', collectDirectories, [])
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((groupId, sessionIds, options, command) => handlers.workspaceGroups?.('move', { groupId, sessionIds: Array.isArray(sessionIds) ? sessionIds : (sessionIds ? [sessionIds] : []) }, localRuntimeOptionsFrom(options, command)));

  groups.command('reset [session-ids...]')
    .description('Reset session manual overrides and/or directory assignments')
    .option('--directory <path>', 'Directory absolute path to reset; repeatable', collectDirectories, [])
    .option('--url <url>', 'Exact local runtime URL; requires --database')
    .option('--database <path>', 'Exact runtime database, opened read-only for its auth token')
    .option('--json', 'Print the result as JSON')
    .action((sessionIds, options, command) => handlers.workspaceGroups?.('reset', { sessionIds: Array.isArray(sessionIds) ? sessionIds : (sessionIds ? [sessionIds] : []) }, localRuntimeOptionsFrom(options, command)));

  const addProcessCommands = (parent: Command) => {
    parent.command('start')
      .description('Start the Dutydeck server in the background')
      .option('--foreground', 'Serve in this process as the daemon and record its state (used by the systemd unit)')
      .option('--json', 'Print the result as a single line of JSON')
      .action((options, command) => handlers.daemonStart?.(serverOptionsFrom(options, command)));
    parent.command('stop')
      .description('Stop the background Dutydeck server')
      .option('--json', 'Print the result as a single line of JSON')
      .action(options => handlers.daemonStop?.(options));
    parent.command('restart')
      .description('Restart the background Dutydeck server')
      .option('--force', 'Skip waiting for running tasks and restart immediately')
      .option('--drain-timeout <seconds>', 'Maximum seconds to wait for running tasks before aborting restart (default: 900)', '900')
      .option('--unit <unit>', 'Restart the runtime managed by this systemd user unit, e.g. a bot runtime')
      .option('--json', 'Print the result as a single line of JSON')
      .action((options, command) => handlers.daemonRestart?.(serverOptionsFrom(options, command)));
    parent.command('status')
      .description('Show whether the background Dutydeck server is running')
      .option('--json', 'Print the result as a single line of JSON')
      .action((options, command) => handlers.daemonStatus?.(serverOptionsFrom(options, command)));
  };

  // Both the top-level `dutydeck start/stop/restart/status` (no prefix) and the
  // `dutydeck daemon start/.../status` group are supported and share one implementation.
  addProcessCommands(program);

  program.command('logs')
    .description('Print recent Dutydeck logs without following new output')
    .option('-n, --lines <count>', 'Number of recent lines to print (default: 50, maximum: 10000)', parseLogLines, 50)
    .option('--unit <unit>', 'Read this systemd user unit through journalctl instead of the daemon log file')
    .action(options => handlers.logs?.(options));

  const daemon = program.command('daemon').description('Run the Dutydeck server in the background and manage it');
  addProcessCommands(daemon);

  registerPluginResultCli(program);
  registerBusinessToolCli(program);
  registerCredentialGrantCli(program);
  return program
    .addHelpText('after', `
Getting started:
  $ dutydeck setup
  $ dutydeck doctor
  $ dutydeck autostart enable

Examples:
  $ dutydeck
  $ dutydeck --local-only
  $ dutydeck --host 0.0.0.0 --no-auth
  $ dutydeck --cwd /path/to/project --port 4310
  $ dutydeck start --port 4310
  $ dutydeck status
  $ dutydeck restart --port 4410
  $ dutydeck restart --force
  $ dutydeck restart --unit dutydeck-tag-ccflash.service
  $ dutydeck deploy --source /path/to/built-checkout
  $ dutydeck deploy --print-unit
  $ dutydeck deploy prune --dry-run
  $ dutydeck update --dist-tag fix
  $ dutydeck auth token
  $ dutydeck auth token --rotate
  $ dutydeck auth password set
  $ dutydeck auth password set --generate
  $ dutydeck auth share-key rotate
  $ dutydeck stop
  $ dutydeck daemon start --port 4310
  $ dutydeck daemon status
  $ dutydeck acpk agents list --json
  $ dutydeck lark create "CCFlash 助手" --agent ccflash --listen
  $ dutydeck lark send "**任务已完成**"
  $ dutydeck lark update "**最新结果**" --message-id om_xxx
  $ dutydeck lark preflight bot-id --group-binding binding-id
  $ dutydeck group peers
  $ dutydeck group members
  $ dutydeck group send "请检查接口" --to cli_peer
  $ dutydeck session send "已完成迁移，正在跑回归"
  $ dutydeck session ask "要继续发布吗？"
  $ dutydeck migrate discover --source-home /tmp/legacy-fixture --json
  $ dutydeck migrate plan --source-home /tmp/legacy-fixture --output /tmp/redacted-plan.json
  $ dutydeck settings bot list
  $ dutydeck settings bot set cli_xxx mentionPolicy=topic
  $ dutydeck workspace-groups list
  $ dutydeck workspace-groups create "项目 A"
  $ dutydeck workspace-groups move <group-id> --directory /path/to/repo
  $ dutydeck workspace-groups reset [session-id]
  $ dutydeck migrate archive --source-home /tmp/legacy-fixture --output /tmp/private-archive
  $ dutydeck plugin install ./my-plugin
  $ dutydeck plugin trigger-token my-plugin/deploy
  $ dutydeck secret list
  $ dutydeck secret set team-bot --value-fd 0
  $ dutydeck secret rotate team-bot --expected-revision 1 --value-fd 0
  $ dutydeck database execution-status --database /path/to/dutydeck.db
  $ dutydeck database upgrade-execution --database /path/to/dutydeck.db
  $ dutydeck database retire-legacy --database /path/to/dutydeck.db --hostname host-a --uid 1001 --tmux-socket /tmp/tmux-1001/default --acpx-directory /path/to/acpx
  $ dutydeck --version`);
}

export { environmentFromCli } from './cli/environment.js';
