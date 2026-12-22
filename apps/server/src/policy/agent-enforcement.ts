import { toolCategories, type AgentConfig, type AgentEnforcement, type LarkHookStatus, type RoleBoundary, type ToolCategory } from '@dutydeck/shared';

type EnforcedAgent = Pick<AgentConfig, 'id' | 'name'> & Partial<AgentConfig>;
type HookReadiness = Pick<LarkHookStatus, 'supported' | 'installed'> & Partial<LarkHookStatus>;

/**
 * 各 Agent 能在执行前硬性拦下哪些工具。只写有依据的：
 * - Claude 家族：启动参数里的 PreToolUse Hook 匹配全部工具，Hook 出错时按拒绝处理。
 * - Codex：Hook 只对执行命令、改文件和 MCP 工具触发；看图、联网搜索和子 Agent 不经过它。
 * - Cursor、Trae、Pi 等：Hook 装上后没有办法确认 CLI 真的加载了，按做不到处理。
 */
export function agentEnforcement(agent: EnforcedAgent, options: { processGuarded: boolean; permissionMode?: string; hook?: HookReadiness }): AgentEnforcement {
  if (options.processGuarded) return { enforceable: [...toolCategories], note: '启动时自带拦截 Hook，所有工具执行前都会检查。' };
  const cli = (agent.adapterId ?? agent.id).toLowerCase();
  if (cli !== 'codex' && cli !== 'codex-acp') return { enforceable: [], note: '没有能确认已生效的执行前拦截，只能靠提示词约束。' };
  const coverage: ToolCategory[] = ['edit', 'execute', 'named'];
  if (agent.protocol === 'pty-cli' && options.permissionMode === 'full-trust') return { enforceable: coverage, note: '启动时自带拦截 Hook，能拦执行命令、改文件和 MCP 工具；看图、联网搜索和子 Agent 拦不到。' };
  if (options.hook?.supported && options.hook.installed && options.hook.nativeReady === true) return { enforceable: coverage, note: '工作目录里的拦截 Hook 已被 Codex 信任，能拦执行命令、改文件和 MCP 工具；看图、联网搜索和子 Agent 拦不到。' };
  return { enforceable: [], note: options.hook?.reason ?? '在工作目录安装并信任 Codex 拦截 Hook，或使用完全信任的终端模式后，才能拦执行命令、改文件和 MCP 工具。' };
}

/** 这份边界要求硬性拦截的工具类别：按名单放行的三类总要拦，其余类别只在有档案没放开时才要拦。 */
export function requiredEnforcement(boundary: Pick<RoleBoundary, 'profiles' | 'rules'>): ToolCategory[] {
  const required = new Set<ToolCategory>(boundary.rules.length ? ['execute', 'named'] : []);
  for (const profile of boundary.profiles) {
    for (const category of ['edit', 'execute', 'named'] as const) required.add(category);
    for (const category of ['read', 'network', 'subagent'] as const) if (!profile.tools[category]) required.add(category);
  }
  return toolCategories.filter(category => required.has(category));
}

export const missingEnforcement = (boundary: Pick<RoleBoundary, 'profiles' | 'rules'>, enforcement: AgentEnforcement) =>
  requiredEnforcement(boundary).filter(category => !enforcement.enforceable.includes(category));

