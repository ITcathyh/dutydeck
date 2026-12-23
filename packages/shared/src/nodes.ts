import { z } from 'zod';
import { permissionModes } from './configuration-primitives.js';
import { workspaceModes, type WorkspaceMode } from './workspace.js';
import type { TaskStatus } from './task-execution.js';

/**
 * 远端机器（节点）主动连到主服务后，允许主服务做的事。查看白名单目录里的会话总是允许；
 * 其余能力由那台机器自己打开，主服务改不了。
 */
export const nodeCapabilities = ['tasks', 'approvals', 'terminal'] as const;
export type NodeCapability = (typeof nodeCapabilities)[number];
export const nodeCapabilityLabels: Record<NodeCapability, string> = {
  tasks: '新建和继续任务',
  approvals: '处理权限审批、使用完全信任',
  terminal: '打开终端、运行验证命令'
};

export const nodeAgentSchema = z.object({ id: z.string().min(1).max(200), name: z.string().max(200), protocol: z.string().max(40), permissionMode: z.enum(permissionModes) });
export type NodeAgent = z.infer<typeof nodeAgentSchema>;

/** 机器自己上报、主服务缓存的信息；离线时用最近一次的值。 */
export const nodeInfoSchema = z.object({
  version: z.string().max(100),
  hostname: z.string().max(255),
  directories: z.array(z.string().max(4096)).max(64),
  allow: z.array(z.enum(nodeCapabilities)).max(nodeCapabilities.length),
  agents: z.array(nodeAgentSchema).max(200)
});
export type NodeInfo = z.infer<typeof nodeInfoSchema>;

export interface NodeSummary {
  id: string;
  name: string;
  online: boolean;
  createdAt: string;
  /** 最近一次收到这台机器回应的时间；从未连上时没有。 */
  lastSeenAt?: string;
  info?: NodeInfo;
}

export const nodeNameSchema = z.string().trim().min(1).max(80).regex(/^[^\p{Cc}]+$/u);

/** 派给一台机器的任务。id 由发起方生成，同一个 id 无论重试多少次都只执行一次。 */
export const nodeDispatchInputSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  agentId: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(100_000),
  cwd: z.string().trim().min(1).max(4096).optional(),
  permissionMode: z.enum(permissionModes).optional(),
  workspaceMode: z.enum(workspaceModes).optional(),
  model: z.string().trim().min(1).max(200).optional()
}).strict();
export type NodeDispatchInput = z.infer<typeof nodeDispatchInputSchema>;

/**
 * queued：还没发出，等机器上线；delivering：已发出、没收到确认，重新连上后用同一个编号再问一次；
 * accepted：那台机器已建好任务，进展看 taskStatus；unknown：可能执行过，但结果查不到了。
 */
export const nodeDispatchStates = ['queued', 'delivering', 'accepted', 'failed', 'cancelled', 'unknown'] as const;
export type NodeDispatchState = (typeof nodeDispatchStates)[number];
export interface NodeDispatch {
  id: string;
  nodeId: string;
  nodeName: string;
  agentId: string;
  cwd?: string;
  /** 任务目标的开头部分。 */
  prompt: string;
  state: NodeDispatchState;
  sessionId?: string;
  taskId?: string;
  taskStatus?: TaskStatus;
  /** 实际用的工作区方式；那台机器建好会话后才有。 */
  workspaceMode?: WorkspaceMode;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

/** 本机作为远端机器接入主服务的状态。 */
export interface NodeLinkStatus {
  joined: boolean;
  url?: string;
  nodeId?: string;
  name?: string;
  state?: 'connected' | 'connecting';
  error?: string;
  directories?: string[];
  allow?: NodeCapability[];
}
