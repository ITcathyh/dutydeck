import { z } from 'zod';
import { permissionModes } from './configuration-primitives.js';
import { supportsAgentModelService } from './agent-model-service.js';
import { supportsRemoteApproval } from './remote-approval.js';

export const protocols = ['auto', 'acp', 'jsonl', 'pipe', 'pty', 'pty-cli'] as const;
export type Protocol = (typeof protocols)[number];

export const agentConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  protocol: z.enum(protocols).default('auto'),
  /** CLI behavior to reuse for a custom pty-cli command; defaults to id. */
  adapterId: z.string().min(1).optional(),
  model: z.string().optional(),
  /** Named Codex config profile, applied only by the Codex CLI adapter. */
  codexProfile: z.string().trim().min(1).max(128).optional(),
  reasoningEffort: z.string().optional(),
  version: z.string().optional(),
  cwd: z.string().optional(),
  env: z.record(z.string()).default({}),
  systemPrompt: z.string().optional(),
  permissionMode: z.enum(permissionModes).default('ask'),
  timeout: z.number().positive().refine(seconds => {
    const milliseconds = seconds * 1000;
    const rounded = Math.round(milliseconds);
    // 例如 1.001 * 1000 略小于 1001；只容忍浮点计算误差，不放行真正的亚毫秒精度。
    return Number.isSafeInteger(rounded) && rounded >= 1 && rounded <= 2_147_483_647
      && Math.abs(milliseconds - rounded) <= Number.EPSILON * Math.max(1, milliseconds) * 4;
  }, 'timeout must convert to integer milliseconds between 1 and 2147483647').default(600),
  capabilities: z.object({ pause: z.boolean().default(false), resume: z.boolean().default(true) }).default({ pause: false, resume: true }),
  builtin: z.boolean().default(false),
  /** 由哪个插件提供（`plugin:<name>`）；启动时配置里不再有该插件的 Agent 会被清掉。只由宿主写入。 */
  origin: z.string().regex(/^plugin:.+/).optional()
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;
/**
 * Browser-safe Agent projection. Keep this as an explicit allowlist: AgentConfig
 * also contains launch commands, paths, environment values and system prompts.
 */
export const publicAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().optional(),
  model: z.string().optional(),
  codexProfile: z.string().trim().min(1).max(128).optional(),
  protocol: z.enum(protocols),
  permissionMode: z.enum(permissionModes),
  /** 工具确认能否在飞书逐项审批（见 supportsRemoteApproval）；不能时飞书机器人只能以完全信任运行。toPublicAgent 总会给出。 */
  remoteApproval: z.boolean().optional(),
  modelServiceSettings: z.boolean().optional()
}).strict();
export type PublicAgent = z.infer<typeof publicAgentSchema>;
export function toPublicAgent(agent: AgentConfig): PublicAgent {
  return publicAgentSchema.parse({
    id: agent.id,
    name: agent.name,
    version: agent.version,
    model: agent.model,
    codexProfile: agent.codexProfile,
    protocol: agent.protocol,
    permissionMode: agent.permissionMode,
    remoteApproval: supportsRemoteApproval(agent),
    ...(supportsAgentModelService(agent) ? { modelServiceSettings: true } : {})
  });
}
