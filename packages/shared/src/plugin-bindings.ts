import { z } from 'zod';
import { operationCategoryIdSchema } from './role-boundary.js';

export { PLUGIN_API_VERSION } from '@dutydeck/plugin-sdk';
export type { PluginBindingContext } from '@dutydeck/plugin-sdk';
const key = z.string().regex(/^[a-z][a-z0-9_]*$/).max(64);
export const pluginSkillRefSchema = z.string().regex(/^[a-z][a-z0-9-]*\/[a-zA-Z0-9_-]+$/).max(160);
const scalar = z.union([z.string().max(16_000), z.number().finite(), z.boolean()]);
export const pluginConfigFieldSchema = z.object({
  type: z.enum(['string', 'number', 'integer', 'boolean', 'string_list', 'secret']),
  description: z.string().min(1).max(1_000),
  required: z.boolean().optional(),
  default: z.union([scalar, z.array(z.string().max(4_000)).max(100)]).optional(),
  enum: z.array(scalar).min(1).max(100).optional(),
  min: z.number().finite().optional(), max: z.number().finite().optional()
}).strict().superRefine((field, ctx) => {
  if (field.type === 'secret' && (field.default !== undefined || field.enum)) ctx.addIssue({ code: 'custom', message: 'Secrets cannot declare defaults or enum values' });
  if (['boolean', 'secret'].includes(field.type) && (field.min !== undefined || field.max !== undefined)) ctx.addIssue({ code: 'custom', message: 'This type has no size or numeric range' });
  if (['string', 'string_list'].includes(field.type) && [field.min, field.max].some(value => value !== undefined && (!Number.isInteger(value) || value < 0))) ctx.addIssue({ code: 'custom', message: 'Length bounds must be nonnegative integers' });
  if (field.type === 'string_list' && field.enum) ctx.addIssue({ code: 'custom', message: 'List fields cannot declare scalar enum values' });
  if (field.min !== undefined && field.max !== undefined && field.min > field.max) ctx.addIssue({ code: 'custom', message: 'min must not exceed max' });
});
export type PluginConfigField = z.infer<typeof pluginConfigFieldSchema>;
export const pluginConfigSchema = z.record(key, pluginConfigFieldSchema);
export type PluginConfigSchema = z.infer<typeof pluginConfigSchema>;

export function pluginConfigValueSchema(field: PluginConfigField): z.ZodTypeAny {
  let schema: z.ZodTypeAny;
  switch (field.type) {
    case 'string': schema = z.string().max(field.max ?? 16_000).min(field.min ?? 0); break;
    case 'number': case 'integer': {
      let number = field.type === 'integer' ? z.number().int() : z.number().finite();
      if (field.min !== undefined) number = number.min(field.min);
      if (field.max !== undefined) number = number.max(field.max);
      schema = number; break;
    }
    case 'boolean': schema = z.boolean(); break;
    case 'string_list': schema = z.array(z.string().max(4_000)).min(field.min ?? 0).max(field.max ?? 100); break;
    case 'secret': schema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/); break;
  }
  return field.enum ? schema.refine(value => field.enum!.includes(value), 'Value is not in the declared enum') : schema;
}

export function resolvePluginConfig(schema: PluginConfigSchema, config: Readonly<Record<string, unknown>>, secrets: Readonly<Record<string, string>> = {}) {
  const result: Record<string, unknown> = {};
  for (const name of Object.keys(config)) if (!schema[name] || schema[name]!.type === 'secret') throw new Error(`Unknown or secret configuration key: ${name}`);
  for (const name of Object.keys(secrets)) if (schema[name]?.type !== 'secret') throw new Error(`Undeclared secret key: ${name}`);
  for (const [name, field] of Object.entries(schema)) {
    const value = field.type === 'secret' ? secrets[name] : (config[name] === undefined ? field.default : config[name]);
    if (value === undefined) { if (field.required) throw new Error(`Required configuration missing: ${name}`); continue; }
    const parsed = pluginConfigValueSchema(field).safeParse(value);
    if (!parsed.success) throw new Error(`Invalid configuration ${name}: ${parsed.error.issues.map(issue => issue.message).join('; ')}`);
    if (field.type !== 'secret') result[name] = parsed.data;
  }
  return result;
}

/** 外部资源的唯一标识。只收精确值：不含通配符、空白、网址和非 ASCII 的形近字符。 */
export const credentialResourceSchema = z.string().max(256).regex(/^[A-Za-z0-9](?:[A-Za-z0-9._:-]|\/(?!\/))*$/, '资源要写唯一标识，不能用网址、通配符或空格');
/** 每类操作固定用一种身份：机器人账号、请求人本人、机器主人在本机的登录、由本人确认过的授权人。 */
export const credentialOperationIdentities = ['bot', 'requester', 'owner', 'delegate'] as const;
export type CredentialOperationIdentity = (typeof credentialOperationIdentities)[number];
export const credentialPolicySchema = z.object({
  operations: z.record(operationCategoryIdSchema, z.enum(credentialOperationIdentities)).refine(value => Object.keys(value).length > 0, '至少写明一类操作用谁的身份'),
  /** 机器主人预设的代写范围，保存即生效。 */
  owner: z.object({
    enabled: z.boolean().default(true),
    openId: z.string().regex(/^ou_[A-Za-z0-9_-]{1,64}$/, '要写机器主人在这个机器人下的 open_id'),
    resources: z.array(credentialResourceSchema).min(1).max(200),
    chats: z.array(z.string().regex(/^oc_[A-Za-z0-9_-]{1,64}$/)).min(1).max(100).optional(),
    allowAutomated: z.boolean().default(false)
  }).strict().optional()
}).strict().superRefine((policy, context) => {
  if (Object.values(policy.operations).includes('owner') && !policy.owner) context.addIssue({ code: 'custom', path: ['owner'], message: '有操作使用机器主人的身份时，要写明 open_id 和资源白名单' });
});
export type CredentialPolicy = z.infer<typeof credentialPolicySchema>;

const pluginBindingInputObject = z.object({
  plugin: z.string().regex(/^[a-z][a-z0-9-]*$/).max(64),
  botAppId: z.string().min(1).max(128).optional(), workspaceRoot: z.string().min(1).max(4096).optional(), chatId: z.string().min(1).max(128).optional(),
  enabled: z.boolean().default(true),
  config: z.record(z.unknown()).default({}),
  secrets: z.record(key, z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)).default({}),
  skills: z.array(pluginSkillRefSchema).max(16).default([]),
  /** 键是外部凭据提供方 id；写了就由宿主解析并执行命令。 */
  credentials: z.record(z.string().max(64), credentialPolicySchema).optional()
}).strict();
const bindingTarget = (value: { botAppId?: string; chatId?: string; workspaceRoot?: string; credentials?: unknown }, context: z.RefinementCtx) => {
  if (Boolean(value.botAppId) === Boolean(value.workspaceRoot) || value.chatId && !value.botAppId) context.addIssue({ code: 'custom', message: 'Choose a Bot/group or workspace target, not both' });
  if (value.workspaceRoot && value.credentials) context.addIssue({ code: 'custom', path: ['credentials'], message: '外部系统身份只能按机器人或群设置' });
};
export const pluginBindingInputSchema = pluginBindingInputObject.superRefine(bindingTarget);
export type PluginBindingInput = z.infer<typeof pluginBindingInputSchema>;
export const pluginBindingSchema = pluginBindingInputObject.extend({ id: z.string().min(1).max(128), revision: z.number().int().positive() }).superRefine(bindingTarget);
export type PluginBinding = z.infer<typeof pluginBindingSchema>;
export const savePluginBindingSchema = pluginBindingInputObject.extend({ expectedRevision: z.number().int().nonnegative() }).superRefine(bindingTarget);
export type SavePluginBinding = z.infer<typeof savePluginBindingSchema>;

export interface PluginBindingScope { botAppId?: string; chatId?: string; cwd?: string }

export const pluginTextResourceSchema = z.object({
  path: z.string().min(1).max(512).refine(value => !value.startsWith('/') && !value.split(/[\\/]/).includes('..'), 'Resources must be inside the package'),
  maxBytes: z.number().int().min(1).max(64 * 1024).default(16 * 1024)
}).strict();
