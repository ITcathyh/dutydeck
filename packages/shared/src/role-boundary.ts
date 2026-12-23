import { z } from 'zod';

const slug = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, '编号只能用小写字母、数字和连字符，以字母开头');
const displayName = z.string().trim().min(1, '名称不能为空').max(40, '名称不能超过 40 个字符').regex(/^[^\r\n]+$/, '名称只能写一行');

/**
 * 一类需要特定的人把关的操作，例如「删除记录」「发布」。
 *
 * 公共类型：确认规则用它定义由谁批准，插件工具和外部凭据提供方用同一个 id 声明「这次操作属于哪一类」。
 * 两边只靠 id 对应；声明了某个 id 而没有对应的确认规则时，不会触发确认。
 */
export const operationCategoryIdSchema = slug;
export const operationCategorySchema = z.object({
  /** 稳定编号，例如 `delete-records`；声明与规则靠它对应，改名时不要改它。 */
  id: operationCategoryIdSchema,
  /** 确认卡和拦截说明里给人看的名字，例如「删除记录」。 */
  name: displayName
}).strict();
export type OperationCategory = z.infer<typeof operationCategorySchema>;

/** 执行方对一次具体操作的声明。宿主只信任插件代码给出的声明，不接受 Agent 在参数里自报。 */
export const operationDeclarationSchema = z.object({
  /** 操作类别的 id，与 {@link OperationCategory.id} 相同。 */
  category: operationCategoryIdSchema,
  /** 这次操作作用在哪个对象上；会显示在确认卡上，并进入内容摘要，换了对象要重新确认。 */
  resource: z.object({
    /** 对象种类，例如 `table`、`service`。 */
    type: z.string().trim().min(1).max(64),
    /** 对象在外部系统里的唯一编号。 */
    id: z.string().trim().min(1).max(1000),
    /** 给人看的名字；不填时显示 id。 */
    label: z.string().trim().min(1).max(200).optional()
  }).strict().optional()
}).strict();
export type OperationDeclaration = z.infer<typeof operationDeclarationSchema>;

/** 经宿主访问外部系统的一次操作；内容由宿主解析和核实，不接受 Agent 自报。 */
export interface ExternalOperation {
  /** `<插件>/<提供方>`。 */
  systemId: string;
  system: string;
  /** 宿主解析出的操作；没有表示判断不出这条命令属于哪一类。 */
  operation?: { id: string; label: string };
  resources: string[];
  /** 用谁的身份。 */
  identity: { kind: string; openId?: string; label: string };
  /** 要执行的那条命令，用来匹配按命令写的规则。 */
  command: string;
  /** 提供方声明过的全部操作编号；判断不出类别时据此找可能涉及的规则。 */
  declared: string[];
}

/** 一次待判断的操作。command：在 cwd 执行 text；tool：以 text（参数的 JSON）调用名为 name 的工具。 */
export interface OperationContent {
  kind: 'command' | 'tool';
  name: string;
  text: string;
  cwd: string;
  /** 插件工具自己声明的类别 id；外部系统是操作编号。 */
  category?: string;
  external?: ExternalOperation;
  /** 由宿主执行时解析出的目标。进入内容摘要：绑定改过或换了资源，都要重新确认。 */
  target?: { bindingId: string; bindingRevision: number; resources: string[] };
}

/** 确认人可以按群里的角色指定：机器人管理员、能处理本群或全部任务的成员、有本群高危授权的成员。 */
export const approverRoles = ['bot_admin', 'group_operator', 'group_high_risk'] as const;
export type ApproverRole = (typeof approverRoles)[number];

/** 命令按程序名加子命令书写，例如 `kubectl delete`；工具写完整名字，或以 `*` 结尾表示前缀。 */
const commandPatterns = z.array(z.string().trim().min(1).max(200)).max(200);
const toolPatterns = z.array(z.string().trim().max(200).regex(/^[^\s*]+\*?$/, '工具名不能含空白，`*` 只能写在最后')).max(200);

export const approvalRuleSchema = z.object({
  id: slug,
  category: operationCategorySchema,
  /** 属于这一类的命令。 */
  commands: commandPatterns.default([]),
  /** 属于这一类的工具：MCP 工具名（`mcp__服务__工具`）或插件工具 id（`插件/工具`）。插件声明了同一类别时不用再写。 */
  tools: toolPatterns.default([]),
  approvers: z.object({
    users: z.array(z.object({ openId: z.string().trim().regex(/^ou_\S+$/, '确认人要写飞书 open_id（ou_ 开头）'), name: z.string().trim().max(100).default('') }).strict()).max(50).default([]),
    roles: z.array(z.enum(approverRoles)).max(approverRoles.length).default([])
  }).strict().refine(value => value.users.length + value.roles.length > 0, { message: '至少指定一位确认人或一种角色' }),
  /** 发起人本人也在确认人里时，能不能批准自己发起的操作。 */
  allowSelfApproval: z.boolean().default(false),
  timeoutMinutes: z.number().int().min(1).max(1440).default(60),
  /** 等到期限仍无人处理：默认拒绝；approve 会自动放行，只适合晚一点再后悔也来得及的操作。 */
  onTimeout: z.enum(['reject', 'approve']).default('reject')
}).strict();
export type ApprovalRule = z.infer<typeof approvalRuleSchema>;

const uniqueIds = <T extends { id: string }>(rows: T[], context: z.RefinementCtx) => {
  if (new Set(rows.map(row => row.id)).size !== rows.length) context.addIssue({ code: z.ZodIssueCode.custom, message: '规则编号不能重复' });
};
export const approvalRulesSchema = z.array(approvalRuleSchema).max(50).superRefine(uniqueIds);

/** 权限档案能分别放行的工具类别；named 指插件、MCP 等按名单放行的工具。 */
export const toolCategories = ['read', 'edit', 'execute', 'network', 'subagent', 'named'] as const;
export type ToolCategory = (typeof toolCategories)[number];
export const toolCategoryLabels: Record<ToolCategory, string> = {
  read: '读文件和搜索', edit: '改文件', execute: '执行命令', network: '联网', subagent: '子 Agent', named: 'MCP 和插件工具'
};

/** 可复用的权限档案。没写明的能力一律不可用。 */
export const roleProfileSchema = z.object({
  id: slug,
  name: displayName,
  tools: z.object({
    read: z.boolean().default(false),
    /** 改文件；还要在 writableDirs 里。 */
    edit: z.boolean().default(false),
    /** 执行命令；还要在 commands 里。 */
    execute: z.boolean().default(false),
    network: z.boolean().default(false),
    subagent: z.boolean().default(false)
  }).strict().default({}),
  /** MCP 工具、插件工具 id；`dutydeck:<命令>` 表示会改东西的 dutydeck agent 命令；`credential:<外部系统>/<操作>` 表示访问外部系统。 */
  namedTools: toolPatterns.default([]),
  commands: commandPatterns.default([]),
  /** 绝对路径，或相对会话工作目录的路径；`.` 是整个工作目录。 */
  writableDirs: z.array(z.string().trim().min(1).max(4096).regex(/^[^\0\r\n]+$/)).max(100).default([])
}).strict();
export type RoleProfile = z.infer<typeof roleProfileSchema>;
export type RoleProfileInput = z.input<typeof roleProfileSchema>;
export interface StoredRoleProfile extends RoleProfile { revision: number; updatedAt: string }

/** strict：做不到硬性拦截的 Agent 不启动；prompt：管理员接受只在提示词里约束，状态和结果卡上会标明。 */
export const roleEnforcementModes = ['strict', 'prompt'] as const;
export type RoleEnforcementMode = (typeof roleEnforcementModes)[number];

/** 本轮生效的边界，随会话策略文件交给拦截 Hook。每份档案都允许才算允许。 */
export interface RoleBoundary {
  profiles: RoleProfile[];
  /** 类别规则里用来匹配的部分；确认人不写进 Agent 能读到的文件。 */
  rules: Array<Pick<ApprovalRule, 'id' | 'category' | 'commands' | 'tools'>>;
  mode: RoleEnforcementMode;
  /** Dutydeck 自己的命令：前缀，以及只查看、会改东西的命令名。 */
  host?: { prefixes: string[]; reads: string[]; writes: string[] };
  /** 类别操作执行前向宿主核对的地址和本轮凭证；没有时这类操作一律拒绝。 */
  gate?: { url: string; turn: string };
}

/** 会话当前受到的约束，给状态、Web 和结果卡显示。 */
export interface RoleBoundarySummary { profiles: string[]; categories: string[]; mode: RoleEnforcementMode }

/** 某个 Agent 能硬性拦下哪些工具类别。 */
export interface AgentEnforcement { enforceable: ToolCategory[]; note: string }
export interface AgentEnforcementReport extends AgentEnforcement { agentId: string; name: string }
