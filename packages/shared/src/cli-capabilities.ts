import type { InsightClient } from './session-insight.js';

/**
 * Claude Code 家族终端适配器：claude-code 与它的两个 fork（seed / relay）。三者共用同一套适配器实现、
 * 转写方言、按项目目录存放的 JSONL 会话，以及 PermissionRequest / PreToolUse hook。各层都从这里判定。
 */
export const claudeFamilyCliAdapterIds: readonly string[] = ['claude-code', 'seed', 'relay'];

export const isClaudeFamilyCli = (adapterId: string) => claudeFamilyCliAdapterIds.includes(adapterId);

/**
 * 终端适配器 id → 原生转写方言（Session Insight 客户端）。适配器 id 指的是磁盘上的客户端，
 * 模型供应商不算；没有可读转写的适配器（grok / opencode / gemini…）返回 undefined。
 */
export function transcriptClientForAdapter(adapterId: string): InsightClient | undefined {
  if (isClaudeFamilyCli(adapterId)) return 'claude';
  return adapterId === 'codex' || adapterId === 'traex' ? adapterId : undefined;
}

/** 终端 Codex 的 profile 设置（读 config.toml 的 [profiles.*]）。ACP 路径没有 profile 字段，不提供。 */
export const supportsCodexProfiles = (agent: { id: string; protocol?: string }) =>
  agent.protocol === 'pty-cli' && ['codex', 'codex-cli'].includes(agent.id);

/** 终端模式下能原生复制会话（fork）的适配器；调用方另外核对会话确实是 pty-cli。 */
export const supportsNativeFork = (agent: { id: string; adapterId?: string }) =>
  ['claude-code', 'codex'].includes(agent.adapterId ?? agent.id);

/** 会重新放出工具的启动参数：写在 Agent 自己的参数里时，后加的 `--tools ""` 盖不住。 */
const toolGrantingArgs = ['--tools', '--mcp-config', '--agents', '--plugin-dir'];
/**
 * 能不能在启动时关掉全部工具：只有 Claude 家族终端有这样的参数。不能时返回给人看的原因。
 * 适配器据后台会话来源加参数，见 claude-family 的 buildArgs。
 */
export function noToolsUnsupportedReason(agent: { id: string; name: string; protocol?: string; adapterId?: string; args?: readonly string[] }): string | undefined {
  if (agent.protocol !== 'pty-cli' || !isClaudeFamilyCli(agent.adapterId ?? agent.id)) return `「${agent.name}」没有关闭全部工具的启动方式。请改用终端模式的 Claude Code 类 Agent。`;
  const granting = agent.args?.find(arg => toolGrantingArgs.some(flag => arg === flag || arg.startsWith(`${flag}=`)));
  return granting && `「${agent.name}」的启动参数里有 ${granting.split('=')[0]}，会重新打开工具。请去掉它，或换一个 Agent。`;
}
