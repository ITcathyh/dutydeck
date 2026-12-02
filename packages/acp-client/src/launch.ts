import { privateWorkspaceDirectory } from './native-session-store.js';
import { createHash } from 'node:crypto';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAgentRegistry } from 'acpx/runtime';
import type { AgentConfig, PermissionMode } from '@dutydeck/shared';
import { RuntimeError } from '@dutydeck/shared';
import { shellQuote } from '@dutydeck/shared';
import { childEnvironment } from '@dutydeck/shared/child-environment';
import { currentReleasePath } from './release-path.js';
import { inferAcpInsightClient } from './transcript-source.js';

export interface AcpxBuiltinAgent { id: string; argv: string[] }
// 进程内只算一次：启动时写进会话记录的路径和之后逐字比对用的是同一个值，部署中途 current 换了也不跟着变。
const agentsFiles = new Map<string, string>();
function agentsFile(name: string) {
  const cached = agentsFiles.get(name);
  if (cached) return cached;
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const adjacent = join(moduleDirectory, 'agents', name);
  const path = currentReleasePath(existsSync(adjacent) ? adjacent : join(moduleDirectory, '..', 'agents', name));
  agentsFiles.set(name, path);
  return path;
}
function claudeLauncherPath() { return agentsFile('claude-acp.mjs'); }
export function envLauncherPath() { return agentsFile('env-launcher.mjs'); }
const isCodexAcpAgent = (agent: AgentConfig) => Boolean(agent.builtin && ['codex', 'codex-acp'].includes(agent.id)) || inferAcpInsightClient(agent) === 'codex';
/** Uppercase DUTYDECK_* service configuration the child policy drops from the daemon environment. */
function inheritedServiceKeys() {
  const clean = childEnvironment(process.env);
  return Object.keys(process.env).filter(key => /^DUTYDECK_/.test(key) && typeof process.env[key] === 'string' && !(key in clean));
}
/** Resolve before npx prepends its bundled Codex to PATH; never persist this override. */
export function acpxAgentEnvironment(agent: AgentConfig): Record<string, string> {
  // ACPX spawns from the daemon's process.env plus this overlay; spawn omits undefined entries, which removes
  // service configuration from direct launches without changing their persisted argv.
  const omitted = Object.fromEntries(inheritedServiceKeys().map(key => [key, undefined])) as unknown as Record<string, string>;
  if (!isCodexAcpAgent(agent)) return omitted;
  const env = childEnvironment(process.env, agent.env);
  let executable = env.CODEX_PATH;
  const extensions = process.platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')]
    : [''];
  for (const directory of executable ? [] : (env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
    for (const extension of extensions) {
      const path = resolve(agent.cwd ?? process.cwd(), directory || '.', `codex${extension}`);
      try {
        if (!statSync(path).isFile()) continue;
        accessSync(path, constants.X_OK);
        executable = path;
        break;
      } catch { /* best-effort: keep searching PATH for an executable Codex. */ }
    }
    if (executable) break;
  }
  if (!executable) throw new Error('CODEX_CLI_NOT_FOUND: Install Codex in the Dutydeck process PATH, or set CODEX_PATH to its executable.');
  return {
    ...omitted,
    CODEX_PATH: agentsFile('codex-permission-bridge.mjs'),
    PATH: `${dirname(process.execPath)}${delimiter}${env.PATH ?? ''}`,
    INITIAL_AGENT_MODE: agent.permissionMode === 'full-trust' ? 'agent-full-access' : 'read-only',
    dutydeck_codex_executable: executable,
    dutydeck_codex_permission_mode: agent.permissionMode
  };
}
const persistedEnvKey = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
export const bridgedAgentEnvFileKey = 'dutydeck_agent_env_file';
export const bridgedAgentEnvDigestKey = 'dutydeck_agent_env_digest';
export const environmentBoundaryError = () => new Error('ACP_ENVIRONMENT_BOUNDARY_CHANGED: 旧会话的启动环境含其他会话身份或服务密钥。请清理服务启动环境后再恢复；原会话记录已保留。');
export function inheritedEnvironmentNeedsCleanup() {
  const clean = childEnvironment(process.env);
  const omitted = new Set(inheritedServiceKeys());
  return Object.entries(process.env).some(([key, value]) => typeof value === 'string' && clean[key] !== value && !omitted.has(key));
}

export function splitAgentEnvironment(env: Record<string, string>) {
  const persisted: Record<string, string> = {};
  const bridged: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^HERDR_/i.test(key)) continue;
    if (persistedEnvKey.test(key)) persisted[key] = value;
    else bridged[key] = value;
  }
  return { persisted, bridged };
}
export function acpxPermissionMode(permissionMode: PermissionMode) {
  return permissionMode === 'full-trust' ? 'approve-all' as const
    : permissionMode === 'approve-reads' ? 'approve-reads' as const
      : 'deny-all' as const;
}
export interface AcpxAgentLaunch {
  command: string[];
  sessionOptions: ReturnType<typeof buildAcpxSessionOptions>;
  cleanup(): void;
}
export function acpxAgentCommand(agent: AgentConfig): string[] {
  // Native Traex can execute tools without requesting ACP approval. Restrict
  // deny-all sessions natively too, including the exec wrapper for nested tools.
  const restrictTraex = agent.permissionMode === 'deny-all' && /^(?:traex|traecli)(?:\.exe)?$/i.test(basename(agent.command))
    && agent.args[0] === 'acp' && agent.args[1] === 'serve';
  if (restrictTraex && agent.args.some(arg => ['-y', '--yolo', '--dangerously-bypass-approvals-and-sandbox'].includes(arg))) {
    throw new RuntimeError('PERMISSION_MODE_UNSUPPORTED', 'Traex deny-all sessions cannot bypass native approvals and sandboxing', 422);
  }
  return [agent.command, ...agent.args, ...(restrictTraex ? ['-c', 'sandbox_mode="read-only"',
    ...['exec', 'exec_command', 'apply_patch', 'spawn_agent', 'tool_search'].flatMap(tool => ['--disallowed-tool', tool])] : [])];
}
/** Prepare the ACPX boundary without persisting vendor env names or values. */
export function prepareAcpxAgentLaunch(agent: AgentConfig, options: ({ runtimeDirectory: string } | { workspace: string }) & { sessionKey: string; forceLauncher?: boolean }): AcpxAgentLaunch {
  const { persisted, bridged } = splitAgentEnvironment(agent.env);
  const command = acpxAgentCommand(agent);
  // Preserve the native argv of clean direct launches. Dirty environments and
  // uppercase accounts need the launcher; never mutate the daemon snapshot.
  if (!options.forceLauncher && !inheritedEnvironmentNeedsCleanup() && Object.keys(bridged).length === 0) {
    return { command, sessionOptions: buildAcpxSessionOptions(agent), cleanup() {} };
  }
  // Carry all explicit values so current scopes/accounts can survive ambient cleanup.
  const runtimeDirectory = 'workspace' in options ? privateWorkspaceDirectory(options.workspace, 'runtime-env') : options.runtimeDirectory;
  mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
  chmodSync(runtimeDirectory, 0o700);
  const identity = createHash('sha256').update(options.sessionKey).digest('hex');
  const launchEnvironment = { ...persisted, ...bridged };
  // The late-bound native bridge must win over persisted account overrides.
  if (isCodexAcpAgent(agent)) for (const key of ['CODEX_PATH', 'INITIAL_AGENT_MODE', 'PATH', 'dutydeck_codex_executable', 'dutydeck_codex_permission_mode']) delete launchEnvironment[key];
  const payload = JSON.stringify(launchEnvironment);
  const environmentFile = join(runtimeDirectory, `${identity}.json`);
  writeFileSync(environmentFile, payload, { encoding: 'utf8', mode: 0o600 });
  chmodSync(environmentFile, 0o600);
  return {
    command: [process.execPath, envLauncherPath(), ...command],
    sessionOptions: {
      ...buildAcpxSessionOptions(agent),
      env: {
        ...persisted,
        [bridgedAgentEnvFileKey]: environmentFile,
        // Keep the existing vendor-account digest so adding the cleanup
        // launcher does not discard a native session during an upgrade.
        [bridgedAgentEnvDigestKey]: createHash('sha256').update(JSON.stringify(bridged)).digest('hex')
      }
    },
    cleanup() { rmSync(environmentFile, { force: true }); }
  };
}
/** Under `<cwd>/.dutydeck`: where a Dutydeck launcher reports the Agent group it detached. */
export const LAUNCHER_REPORTS = 'launchers';
export const usesDutydeckLauncher = (args: readonly string[]) => args.some(arg => arg === envLauncherPath() || arg === claudeLauncherPath());

export function listAcpxBuiltinAgents(): AcpxBuiltinAgent[] {
  const registry = createAgentRegistry();
  return registry.list().map(id => {
    const command = registry.resolve(id);
    if (id === 'claude') return { id, argv: [process.execPath, claudeLauncherPath()] };
    return { id, argv: typeof command === 'string' ? [command] : [...command] };
  });
}

export function renderAgentCommand(agent: AgentConfig) { return [agent.command, ...agent.args].map(shellQuote).join(' '); }
export function buildAcpxSessionOptions(agent: AgentConfig) {
  return {
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.systemPrompt ? { systemPrompt: agent.systemPrompt } : {}),
    // ACPX recursively validates persisted object keys. Keep native lowercase
    // runtime variables direct, and bridge vendor-style uppercase variables
    // through one snake_case string that the process launcher expands.
    env: splitAgentEnvironment(agent.env).persisted
  };
}
