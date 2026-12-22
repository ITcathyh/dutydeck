import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type LarkHookStatus, isClaudeFamilyCli, shellQuote as quote, type AgentConfig } from '@dutydeck/shared';
import { secretGuardScriptPath } from '@dutydeck/shared/secret-guard';
import { codexHookReadiness } from './codex-hook-readiness.js';
import { LarkServiceError } from '../api/client.js';

const guardVersion = 'dutydeck-high-risk-guard-v8';

type HookAgentId = 'codex' | 'claude' | 'trae' | 'cursor' | 'pi';
type HookAdapter = {
  id: HookAgentId;
  label: string;
  kind: 'nested-json' | 'cursor-json' | 'pi-extension';
  configDirectory: string;
  configFile: string;
  eventKey?: string;
  trustInstructions: string;
};

const adapters: Record<HookAgentId, HookAdapter> = {
  codex: { id: 'codex', label: 'Codex', kind: 'nested-json', configDirectory: '.codex', configFile: 'hooks.json', eventKey: 'PreToolUse', trustInstructions: 'Codex 首次执行时如提示信任，请在该工作区执行 /hooks 并确认 Dutydeck PreToolUse Hook。' },
  claude: { id: 'claude', label: 'Claude Code', kind: 'nested-json', configDirectory: '.claude', configFile: 'settings.json', eventKey: 'PreToolUse', trustInstructions: 'Claude Code 会从项目 .claude/settings.json 加载 PreToolUse Hook；首次进入工作区时请确认项目信任。' },
  trae: { id: 'trae', label: 'Trae', kind: 'nested-json', configDirectory: '.trae', configFile: 'hooks.json', eventKey: 'PreToolUse', trustInstructions: 'Trae 首次发现项目 Hook 时会要求审核，请确认 Dutydeck PreToolUse Hook。' },
  cursor: { id: 'cursor', label: 'Cursor Agent', kind: 'cursor-json', configDirectory: '.cursor', configFile: 'hooks.json', eventKey: 'preToolUse', trustInstructions: 'Cursor Agent 会从项目 .cursor/hooks.json 加载 fail-closed preToolUse Hook；新会话启动后生效。' },
  pi: { id: 'pi', label: 'Pi', kind: 'pi-extension', configDirectory: '.pi/extensions', configFile: 'dutydeck-high-risk-guard.ts', trustInstructions: 'Pi 会自动发现项目 .pi/extensions；首次进入工作区时请批准项目本地资源。' }
};

const aliases: Record<string, HookAgentId> = {
  codex: 'codex', 'codex-acp': 'codex', claude: 'claude', claudecode: 'claude', 'claude-code': 'claude',
  trae: 'trae', cursor: 'cursor', cursoragent: 'cursor', 'cursor-agent': 'cursor', pi: 'pi'
};

const adapterFor = (agentId?: string, agent?: Pick<AgentConfig, 'adapterId'>) => {
  const id = agent?.adapterId ?? agentId;
  const normalized = id ? aliases[id.toLowerCase()] : undefined;
  return normalized ? adapters[normalized] : undefined;
};
/**
 * 启动参数自带凭据保护 hook 的 Agent（它同时检查高危正则）：Claude 家族终端适配器（含 adapterId 为 claude-code 的自定义 Agent），
 * 以及经 Dutydeck 的 claude-acp.mjs 启动的 ACP Claude（旁边要有 claude-guard.mjs，旧版本拷贝没有）。这些 Agent 开强制拦截不用装工作区 Hook。
 */
export function processGuardedAgent(agent?: Pick<AgentConfig, 'id'> & Partial<AgentConfig>) {
  if (!agent) return false;
  if (agent.protocol === 'pty-cli') return isClaudeFamilyCli(agent.adapterId ?? agent.id);
  return agent.protocol === 'acp' && process.platform !== 'win32' && [...(agent.command ? [agent.command] : []), ...(agent.args ?? [])]
    .some(part => basename(part) === 'claude-acp.mjs' && existsSync(join(dirname(part), 'claude-guard.mjs')));
}

const markerFor = (adapter: HookAdapter) => `dutydeck-lark-high-risk-guard-${adapter.id}.mjs`;
// 改名前装好的 hook 条目里是这个文件名，且命令是绝对路径。找不到它就会在同一个事件下
// 追加第二条：老条目指向的老脚本读 process.env.dockmux_session_id（新 runtime 不再注入），
// 拿不到就直接放行——风控看着还在，实际已经失效。
const legacyMarkerFor = (adapter: HookAdapter) => `dockmux-lark-high-risk-guard-${adapter.id}.mjs`;
const paths = (adapter: HookAdapter, workspace: string) => ({
  hooksPath: join(workspace, adapter.configDirectory, adapter.configFile),
  scriptPath: adapter.kind === 'pi-extension'
    ? join(workspace, adapter.configDirectory, adapter.configFile)
    : join(workspace, '.dutydeck', 'security', markerFor(adapter))
});

async function readableJson(path: string, fallback: Record<string, any>): Promise<Record<string, any>> {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error: any) {
    if (error?.code === 'ENOENT') return fallback;
    throw new LarkServiceError('HOOK_CONFIG_INVALID', `无法解析现有 Hook 配置：${path}`, 409);
  }
}

function commandGuardScript(mode: 'standard' | 'cursor') {
  const deny = mode === 'cursor'
    ? "process.stdout.write(JSON.stringify({ continue: true, permission: 'deny', user_message: reason, agent_message: reason }));"
    : "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }, systemMessage: reason }));";
  return `#!/usr/bin/env node
// ${guardVersion}
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const sessionId = process.env.dutydeck_session_id;
if (!sessionId) process.exit(0);
let input = '';
for await (const chunk of process.stdin) input += chunk;
let event;
try { event = JSON.parse(input); } catch { process.exit(2); }
const root = process.env.DUTYDECK_POLICY_ROOT || event.cwd || process.cwd();
let policy;
const deny = reason => { ${deny} process.exit(0); };
try { policy = JSON.parse(readFileSync(join(root, '.dutydeck', 'security', 'sessions', sessionId + '.json'), 'utf8')); }
catch { if (process.env.dutydeck_role_boundary) deny('Dutydeck 无法读取本轮的权限档案，已拦截，没有执行。'); process.exit(0); }
const guarded = policy.enabled && !policy.authorized;
if (!guarded && !policy.boundary) process.exit(0);
// 凭据保护：和 Agent 进程级 hook 同一套规则，Codex 走 ACP 时只有这里能拦；规则模块加载失败按拒绝处理。
// 高危拦截的原因也用这个模块拼：模块没加载成功时已按凭据保护拦下。
let guard;
const secretReason = await import(${JSON.stringify(pathToFileURL(secretGuardScriptPath()).href)})
  .then(module => { guard = module; const finding = guarded && guard.secretGuardFinding(event); return finding ? guard.secretGuardReason(finding) : ''; })
  .catch(() => 'Dutydeck 凭据保护规则加载失败，已拦截');
if (secretReason) deny(secretReason);
// 权限档案和类别确认规则不看发起人有没有高危授权。
if (policy.boundary) {
  const decision = await guard.boundaryDecision(policy, event, root).catch(() => ({ reason: 'Dutydeck 权限检查出错，已拦截，没有执行。' }));
  if (decision.reason) deny(decision.reason);
  if (decision.approved) process.exit(0);
}
if (!guarded || (!policy.pattern || guard.riskRequestInvocation(event, policy.requestPrefix) || await guard.liveRiskApproval(policy))) process.exit(0);
const values = [];
const flatten = value => {
  if (typeof value === 'string') values.push(value);
  else if (Array.isArray(value)) for (const item of value) flatten(item);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) flatten(item);
};
flatten({ tool_name: event.tool_name || event.toolName, tool_input: event.tool_input || event.toolInput, command: event.command });
const regexWorker = "const { parentPort, workerData } = require('node:worker_threads'); try { parentPort.postMessage({ matched: new RegExp(workerData.pattern, 'i').test(workerData.input) }); } catch (error) { parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) }); }";
let matchError = '';
const risky = await new Promise(resolve => {
  const worker = new Worker(regexWorker, { eval: true, workerData: { pattern: policy.pattern, input: values.join('\\n') } });
  let settled = false;
  const finish = value => { if (settled) return; settled = true; clearTimeout(timer); worker.removeAllListeners(); void worker.terminate(); resolve(value); };
  const timer = setTimeout(() => { matchError = '高危正则匹配超过 1000ms，已终止'; finish(true); }, 1000);
  worker.once('message', result => { if (result.error) matchError = '高危正则无法使用：' + result.error; finish(result.error ? true : result.matched === true); });
  worker.once('error', error => { matchError = '高危正则匹配的隔离线程失败：' + error.message; finish(true); });
  worker.once('exit', code => { if (code !== 0) { matchError = '高危正则匹配的隔离线程异常退出：' + code; finish(true); } });
});
if (!risky) process.exit(0);
if (!matchError) guard.recordRiskDenial(root, sessionId, policy, event);
deny(matchError ? guard.highRiskCheckFailedReason(matchError) : guard.highRiskBlockedReason(String(policy.reason || '当前飞书发送人无权执行高危操作'), policy.requestPrefix));
`;
}

const piGuardExtension = () => `// ${guardVersion}
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

export type { LarkHookStatus } from '@dutydeck/shared';

const regexWorker = "const { parentPort, workerData } = require('node:worker_threads'); try { parentPort.postMessage({ matched: new RegExp(workerData.pattern, 'i').test(workerData.input) }); } catch (error) { parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) }); }";
const matches = (pattern: string, input: string) => new Promise<{ risky: boolean; error?: string }>(resolve => {
  const worker = new Worker(regexWorker, { eval: true, workerData: { pattern, input } });
  let settled = false;
  const finish = (value: { risky: boolean; error?: string }) => { if (settled) return; settled = true; clearTimeout(timer); worker.removeAllListeners(); void worker.terminate(); resolve(value); };
  const timer = setTimeout(() => finish({ risky: true, error: '高危正则匹配超过 1000ms，已终止' }), 1000);
  worker.once('message', result => finish(result.error ? { risky: true, error: '高危正则无法使用：' + result.error } : { risky: result.matched === true }));
  worker.once('error', error => finish({ risky: true, error: '高危正则匹配的隔离线程失败：' + error.message }));
  worker.once('exit', code => { if (code !== 0) finish({ risky: true, error: '高危正则匹配的隔离线程异常退出：' + code }); });
});

export default function (pi: any) {
  pi.on('tool_call', async (event: any, ctx: any) => {
    const sessionId = process.env.dutydeck_session_id;
    if (!sessionId) return undefined;
    const root = process.env.DUTYDECK_POLICY_ROOT || ctx?.cwd || process.cwd();
    let policy: any;
    try { policy = JSON.parse(readFileSync(join(root, '.dutydeck', 'security', 'sessions', sessionId + '.json'), 'utf8')); } catch { return process.env.dutydeck_role_boundary ? { block: true, reason: 'Dutydeck 无法读取本轮的权限档案，已拦截，没有执行。' } : undefined; }
    const guarded = policy.enabled && !policy.authorized;
    if (!guarded && !policy.boundary) return undefined;
    const call = { tool_name: event.toolName, tool_input: event.input, cwd: ctx?.cwd || process.cwd(), tool_use_id: event.toolCallId };
    // 凭据保护：和命令类 Hook 同一套规则（含本会话策略文件和 Hook 配置的路径保护）；规则模块加载失败按拒绝处理。
    // 高危拦截的原因也用这个模块拼：模块没加载成功时已在上面按凭据保护拦下。
    let guard: any;
    const secretReason = await import(${JSON.stringify(pathToFileURL(secretGuardScriptPath()).href)})
      .then(module => { guard = module; const finding = guarded && guard.secretGuardFinding(call); return finding ? guard.secretGuardReason(finding) : ''; })
      .catch(() => 'Dutydeck 凭据保护规则加载失败，已拦截');
    if (secretReason) return { block: true, reason: secretReason };
    // 权限档案和类别确认规则不看发起人有没有高危授权。
    if (policy.boundary) {
      const decision = await guard.boundaryDecision(policy, call, root).catch(() => ({ reason: 'Dutydeck 权限检查出错，已拦截，没有执行。' }));
      if (decision.reason) return { block: true, reason: decision.reason };
      if (decision.approved) return undefined;
    }
    if (!guarded || !policy.pattern || guard.riskRequestInvocation({ tool_name: event.toolName, tool_input: event.input }, policy.requestPrefix)
      || await guard.liveRiskApproval(policy)) return undefined;
    const result = await matches(policy.pattern, JSON.stringify({ tool_name: event.toolName, tool_input: event.input }));
    if (!result.risky) return undefined;
    if (!result.error) guard.recordRiskDenial(root, sessionId, policy, { tool_name: event.toolName, tool_input: event.input, cwd: ctx?.cwd });
    return { block: true, reason: result.error ? guard.highRiskCheckFailedReason(result.error) : guard.highRiskBlockedReason(String(policy.reason || '当前飞书发送人无权执行高危操作'), policy.requestPrefix) };
  });
}
`;

const digest = (value: unknown) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

// 已安装要求脚本和 Hook 条目与本版本生成的内容逐字节一致：只查版本标记的话，
// Agent 把拦截逻辑改成空操作但留下标记，就绪检查仍会判已安装。
async function installedState(adapter: HookAdapter, workspace: string) {
  const { hooksPath, scriptPath } = paths(adapter, workspace);
  const script = await readFile(scriptPath, 'utf8');
  if (adapter.kind === 'pi-extension') return digest(script) === digest(piGuardExtension());
  if (digest(script) !== digest(commandGuardScript(adapter.kind === 'cursor-json' ? 'cursor' : 'standard'))) return false;
  const config = await readableJson(hooksPath, {});
  const entries = config.hooks?.[adapter.eventKey!];
  const expected = digest(hookEntry(adapter, workspace));
  return Array.isArray(entries) && entries.some(entry => digest(entry) === expected);
}

export async function larkHookStatus(agentId?: string, workspace?: string, agent?: Pick<AgentConfig, 'id'> & Partial<AgentConfig>): Promise<LarkHookStatus> {
  if (processGuardedAgent(agent)) return { agentId, supported: true, installed: true, writable: true, trustRequired: false };
  if (!workspace) return { agentId, supported: false, installed: false, writable: false, trustRequired: false, reason: '请先选择工作区' };
  const adapter = adapterFor(agentId, agent);
  if (!adapter) return { agentId, supported: false, installed: false, writable: false, trustRequired: false, reason: `${agentId || '所选 Agent'} 暂未提供可验证的原生工具调用拦截入口` };
  const { hooksPath } = paths(adapter, workspace);
  let writable = true;
  try { await access(workspace, constants.W_OK); } catch { writable = false; }
  let installed = false;
  let statusError: string | undefined;
  try { installed = await installedState(adapter, workspace); }
  catch (error: any) {
    if (error?.code !== 'ENOENT') statusError = error instanceof Error ? error.message : String(error);
  }
  const native = adapter.id === 'codex' ? installed ? await codexHookReadiness(workspace, hookCommand(adapter, workspace), agent) : { nativeReady: false } : undefined;
  return {
    agentId: agent?.adapterId || agentId === 'codex-acp' ? agentId : adapter.id,
    supported: true,
    installed,
    writable,
    trustRequired: installed && native?.nativeReady !== true,
    ...native,
    hooksPath,
    ...(!writable ? { reason: '工作区不可写，无法安装 Hook' } : statusError ? { reason: statusError } : {}),
    ...(installed ? { trustInstructions: adapter.trustInstructions } : {})
  };
}

const hookCommand = (adapter: HookAdapter, workspace: string) => `DUTYDECK_POLICY_ROOT=${quote(workspace)} ${quote(process.execPath)} ${quote(paths(adapter, workspace).scriptPath)}`;
const hookEntry = (adapter: HookAdapter, workspace: string) => {
  const command = hookCommand(adapter, workspace);
  return adapter.kind === 'cursor-json'
    ? { command, matcher: '.*', timeout: 5, failClosed: true }
    : { matcher: '.*', hooks: [{ type: 'command', command, timeout: 5, statusMessage: 'Dutydeck 高危操作风险检查' }] };
};

async function installJsonHook(adapter: HookAdapter, workspace: string) {
  const { hooksPath, scriptPath } = paths(adapter, workspace);
  await mkdir(dirname(scriptPath), { recursive: true });
  await mkdir(dirname(hooksPath), { recursive: true });
  await writeFile(scriptPath, commandGuardScript(adapter.kind === 'cursor-json' ? 'cursor' : 'standard'), { mode: 0o700 });
  const fallback = adapter.kind === 'cursor-json' ? { version: 1, hooks: {} } : { description: 'Dutydeck project hooks', hooks: {} };
  const config = await readableJson(hooksPath, fallback);
  const hooks = config.hooks && typeof config.hooks === 'object' && !Array.isArray(config.hooks) ? config.hooks : {};
  const entries = Array.isArray(hooks[adapter.eventKey!]) ? hooks[adapter.eventKey!] : [];
  const entry = hookEntry(adapter, workspace);
  const existingIndex = entries.findIndex((item: unknown) => {
    const serialized = JSON.stringify(item);
    return serialized.includes(markerFor(adapter)) || serialized.includes(legacyMarkerFor(adapter));
  });
  if (existingIndex >= 0) entries[existingIndex] = entry;
  else entries.push(entry);
  await writeFile(hooksPath, `${JSON.stringify({ ...config, ...(adapter.kind === 'cursor-json' ? { version: 1 } : {}), hooks: { ...hooks, [adapter.eventKey!]: entries } }, null, 2)}\n`, { mode: 0o600 });
}

// 工作区里是否装过 Dutydeck 的拦截 Hook（任何版本）：Pi 看扩展文件头的版本标记，其余看 Hook 配置里有没有 Dutydeck 的条目。
async function previouslyInstalled(adapter: HookAdapter, workspace: string) {
  const { hooksPath, scriptPath } = paths(adapter, workspace);
  try {
    if (adapter.kind === 'pi-extension') return (await readFile(scriptPath, 'utf8')).startsWith('// dutydeck-high-risk-guard-v');
    const entries = (await readableJson(hooksPath, {})).hooks?.[adapter.eventKey!];
    return Array.isArray(entries) && entries.some(item => {
      const serialized = JSON.stringify(item);
      return serialized.includes(markerFor(adapter)) || serialized.includes(legacyMarkerFor(adapter));
    });
  } catch { return false; }
}

/**
 * 会话启动前把工作区里 Dutydeck 装过、但不是当前版本（升级前的旧版或被改过）的拦截 Hook 重写成当前版本，
 * 免得升级后每个工作区都要去 Web 重装才能启动。只重写 Dutydeck 自己的脚本、Pi 扩展和 Hook 条目，
 * 同一配置里的其他 Hook 原样保留；从没装过、工作区不可写或配置无法解析时不动，交给就绪检查报原因。
 */
export async function upgradeInstalledLarkHook(agentId: string | undefined, workspace: string | undefined, agent?: Pick<AgentConfig, 'id'> & Partial<AgentConfig>): Promise<void> {
  const adapter = adapterFor(agentId, agent);
  if (!adapter || !workspace || processGuardedAgent(agent)) return;
  if (!await previouslyInstalled(adapter, workspace) || await installedState(adapter, workspace).catch(() => false)) return;
  try { await access(workspace, constants.W_OK); } catch { return; }
  if (adapter.kind === 'pi-extension') await writeFile(paths(adapter, workspace).scriptPath, piGuardExtension(), { mode: 0o600 });
  else await installJsonHook(adapter, workspace);
}

export async function installLarkHook(agentId: string | undefined, workspace: string | undefined, agent?: AgentConfig): Promise<LarkHookStatus> {
  const status = await larkHookStatus(agentId, workspace, agent);
  if (processGuardedAgent(agent)) return status;
  if (!status.supported || !workspace) throw new LarkServiceError('RISK_CONTROL_UNSUPPORTED', status.reason ?? 'Selected Agent does not support enforced risk control', 422);
  if (!status.writable) throw new LarkServiceError('HOOK_NOT_WRITABLE', status.reason ?? 'Workspace is not writable', 403);
  const adapter = adapterFor(agentId, agent)!;
  if (adapter.kind === 'pi-extension') {
    const { scriptPath } = paths(adapter, workspace);
    await mkdir(dirname(scriptPath), { recursive: true });
    await writeFile(scriptPath, piGuardExtension(), { mode: 0o600 });
  } else await installJsonHook(adapter, workspace);
  return larkHookStatus(agentId, workspace, agent);
}
