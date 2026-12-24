import { mergeBotScalarFields, mergeBotTextFields, publicBotScalarFields, readBotScalarFields } from './scalar-fields.js';
import { refreshBotProjection } from './projection.js';
import { readLiveLarkSecret } from '@dutydeck/secret-provider';
import { defaultHighRiskPattern } from '../policy/high-risk.js';
import { parseCardLinks, readCardLinks } from './card-links.js';
import { preparePromptVersions, type PromptSaveOrigin } from './prompt-versions.js';
import { parseLarkEventHandlers, validateLarkEventConfiguration } from './event-handlers.js';
import { parseCardActionForwarding } from './card-action-forwarding.js';
import { botSettingDescriptors, NEW_BOT_MENTION_POLICY, agentWeightsSchema, approvalRulesSchema, collaborationParticipationModes, colleagueInputModes, externalGroupAccessModes, larkGroupRulesSchema, mentionPolicies, resolveParticipation, riskControlModes, roleEnforcementModes, supportsRemoteApproval, validateHighRiskPattern, type AgentRepository, type CardActionForwarding, type ConfigRepository, type LarkAllowedUser, type LarkClaudeAutoMemory, type LarkEventHandler, type PublicLarkConfig, type PublicLarkConfigCollection, type RiskControlMode, type SaveLarkConfigInput, type StoredLarkConfig, type StoredRoleProfile } from '@dutydeck/shared';
import { operationPatternError } from '@dutydeck/shared/role-boundary';
import { isAbsolute } from 'node:path';
import { hostname, userInfo } from 'node:os';
import { LarkServiceError } from './errors.js';
import { parseLarkQuietHours } from './notify-tier.js';
import { isReceiptReactionEmoji } from './reaction-records.js';
import { isLarkGroupMemoryScope } from '../memory/scope.js';
import { larkMemoryEnabled } from '../memory/model.js';

/** 权限档案在配置存储里的键前缀；键后面是档案编号。 */
export const roleProfileKeyPrefix = 'role.profile.';
/** 删除后只留下版本号，同编号重建时接着往上数，旧页面看到的版本不会再对上。 */
export interface DeletedRoleProfile { deleted: true; revision: number }
/** 读出一份权限档案；没有或已删除时为空。 */
export function parseRoleProfile(raw: string | undefined): StoredRoleProfile | undefined {
  const value = raw ? JSON.parse(raw) as StoredRoleProfile | DeletedRoleProfile : undefined;
  return value && !('deleted' in value) ? value : undefined;
}

/** 职责边界的三项设置合并后的取值；保存前的检查和保存用同一份。 */
export function roleBoundarySettings(input: Pick<SaveLarkConfigInput, 'roleProfileId' | 'roleProfileEnforcement' | 'approvalRules'>, current?: Pick<StoredLarkConfig, 'roleProfileId' | 'roleProfileEnforcement' | 'approvalRules'>) {
  const mode = input.roleProfileEnforcement ?? current?.roleProfileEnforcement ?? 'strict';
  if (!roleEnforcementModes.includes(mode)) throw new LarkServiceError('INVALID_LARK_CONFIG', 'roleProfileEnforcement 只能是 strict 或 prompt。', 400);
  const parsed = approvalRulesSchema.safeParse(input.approvalRules ?? current?.approvalRules ?? []);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new LarkServiceError('INVALID_APPROVAL_RULES', `确认规则不正确（${issue.path.join('.') || '整体'}）：${issue.message}`, 400);
  }
  for (const rule of parsed.data) for (const pattern of rule.commands) {
    const problem = operationPatternError(pattern);
    if (problem) throw new LarkServiceError('INVALID_APPROVAL_RULES', `确认规则「${rule.category.name}」里的命令「${pattern}」不能用：${problem}`, 400);
  }
  const roleProfileId = input.roleProfileId === undefined ? current?.roleProfileId : input.roleProfileId?.trim() || undefined;
  return { roleProfileId, roleProfileEnforcement: mode, approvalRules: parsed.data };
}

export const isLarkClaudeAutoMemory = (value: unknown): value is LarkClaudeAutoMemory => value === 'inherit' || value === 'off';

export const larkBotsConfigKey = 'lark.bots';
export const larkCredentialsConfigKey = 'lark.credentials';

export { riskControlModes, type RiskControlMode };
export type { LarkAllowedUser, PublicLarkConfig, PublicLarkConfigCollection, SaveLarkConfigInput, StoredLarkConfig };
export { describeWebBaseUrlReachability, webBaseUrlUnsetMessage, webBaseUrlLocalMessage, webBaseUrlInvalidMessage, type WebBaseUrlReachability } from '@dutydeck/shared';

/**
 * 机器人执行任务时真正使用的宿主身份：部署这台 Dutydeck 的系统账号。
 * 群里任何人下达的任务都以它运行，因此 /status 必须如实写出来。读取失败时退回占位符，
 * 绝不让一条说明身份的文案自己把命令打挂。
 */
export const larkExecutionIdentity = (): string => {
  try { return `${userInfo().username}@${hostname()}`; }
  catch { return '未知账号@未知主机'; }
};

export const larkPermissionMode = (config: Pick<StoredLarkConfig, 'permissionMode'>) =>
  config.permissionMode === 'ask' || config.permissionMode === 'approve-reads' ? config.permissionMode : 'full-trust' as const;
/**
 * 新建机器人的默认确认方式：所选 Agent 能在飞书逐项审批就默认逐项确认；不能时落成完全信任，
 * 须走完全信任确认后才能保存，不会静默变成一个启动就被拒的逐项确认。还没选 Agent 时按逐项确认。
 * 只用于新建；已有机器人保存过的确认方式不重算。
 */
export const defaultLarkPermissionMode = (agent?: Parameters<typeof supportsRemoteApproval>[0]) =>
  !agent || supportsRemoteApproval(agent) ? 'ask' as const : 'full-trust' as const;
export const larkExecutionConfirmed = (config: Pick<StoredLarkConfig, 'permissionMode' | 'fullTrustConfirmed'>) => larkPermissionMode(config) !== 'full-trust' || config.fullTrustConfirmed === true;

/** 人类任务使用显式成员名单，旧配置只有邮箱名单时才按邮箱判断。托管群由群策略判断。 */
export function larkHumanTaskAllowed(config: StoredLarkConfig, openId: string, emails: string[]): boolean {
  const { allowedUsers, allowedEmails } = config;
  if (allowedUsers?.length) return allowedUsers.some(user => user.openId === openId);
  return !allowedEmails?.length || emails.some(email => allowedEmails.includes(email));
}

export const defaultLarkTraceLimit = botSettingDescriptors.traceLimit.default;
export const defaultLarkIdleCompactHours = botSettingDescriptors.idleCompactHours.default;
/** Leader 指引设置的长度上限：技能名、`插件名/技能名` 或 SKILL.md 绝对路径都放得下。 */
export const maxLeaderSkillLength = botSettingDescriptors.leaderSkill.max;
export { defaultHighRiskPattern };

const normalizeEmails = (value: unknown) => [...new Set((Array.isArray(value) ? value : [])
  .map(item => String(item).trim().toLowerCase()).filter(Boolean))];

const normalizeWebBaseUrl = (value: unknown) => {
  const trimmed = String(value ?? '').trim().replace(/\/$/, '');
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
};

const normalizeAllowedUsers = (value: unknown): LarkAllowedUser[] => {
  const users = new Map<string, LarkAllowedUser>();
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object') continue;
    const openId = String((item as Partial<LarkAllowedUser>).openId ?? '').trim();
    if (!openId.startsWith('ou_')) continue;
    const name = String((item as Partial<LarkAllowedUser>).name ?? '').trim() || openId;
    users.set(openId, { openId, name });
  }
  return [...users.values()];
};

/** 只保留指向绝对路径的别名；全部无效时返回 undefined，配置里就不会留下一张空表。 */
const normalizeWorkspaceAliases = (value: unknown): Record<string, string> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const aliases: Record<string, string> = {};
  for (const [alias, target] of Object.entries(value)) {
    const name = alias.trim();
    const path = typeof target === 'string' ? target.trim() : '';
    if (!name || !path || !isAbsolute(path)) continue;
    aliases[name] = path;
  }
  return Object.keys(aliases).length > 0 ? aliases : undefined;
};

const normalizeEnv = (value: unknown): Record<string, string> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const env: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') env[key] = item;
  }
  return Object.keys(env).length > 0 ? env : undefined;
};

const normalizeStartupCommands = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const commands = value.map(item => String(item).trim()).filter(Boolean);
  return commands.length > 0 ? commands : undefined;
};

/** 加急阈值下限 1 分钟：更短就等于卡片一发出去就推强提醒横幅，那不叫「提醒无人处理」。 */
export const minLarkUrgentThresholdMs = botSettingDescriptors.urgentThresholdMs.min;
/** 长任务判定下限 1 秒：置顶随时可撤、终态自动撤，不需要和强提醒一样的下限。 */
export const minLarkPinAfterMs = botSettingDescriptors.pinAfterMs.min;

const normalizeTrimmedString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

const isRiskControlMode = (value: unknown): value is RiskControlMode =>
  riskControlModes.includes(value as RiskControlMode);

type LegacyRiskControlShape = {
  riskControlMode?: unknown;
  gateEnabled?: unknown;
  softGateEnabled?: unknown;
  hardGateEnabled?: unknown;
  hookTrustConfirmed?: unknown;
};

const normalizeRiskControlMode = (value: LegacyRiskControlShape): RiskControlMode => {
  if (isRiskControlMode(value.riskControlMode)) return value.riskControlMode;
  // The old hard/soft flags were subordinate to the legacy master switch.
  // A client disabling that switch could still send stale child flags.
  if (value.gateEnabled === false) return 'off';
  if (value.hardGateEnabled === true) return 'enforced';
  if (value.gateEnabled === true || value.softGateEnabled === true) return 'guidance';
  return botSettingDescriptors.riskControlMode.default;
};

export const resolveRiskControlModeInput = (input: SaveLarkConfigInput, fallback: RiskControlMode = botSettingDescriptors.riskControlMode.default): RiskControlMode => {
  if (isRiskControlMode(input.riskControlMode)) return input.riskControlMode;
  if (input.riskControlMode !== undefined) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'Risk control mode must be off, guidance, or enforced', 400);
  }
  const hasLegacyInput = input.gateEnabled !== undefined
    || input.softGateEnabled !== undefined
    || input.hardGateEnabled !== undefined
    || input.hookTrustConfirmed !== undefined;
  return hasLegacyInput ? normalizeRiskControlMode(input) : fallback;
};

const needsRiskControlMigration = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return !isRiskControlMode(record.riskControlMode)
    || ['gateEnabled', 'softGateEnabled', 'hardGateEnabled', 'hookTrustConfirmed'].some(key => key in record);
};

const normalizeAgentIds = (value: unknown): string[] => Array.isArray(value)
  ? [...new Set(value.filter((id): id is string => typeof id === 'string').map(id => id.trim()).filter(Boolean))]
  : [];

// 解析失败的子对象不进运行时/公开视图，但原始值按字段登记并在写回时原样保留，
// 使不相关的写入不会丢掉待修复的配置；新增同类子对象只需在 normalize 里登记一处。
type InvalidLarkField = { raw: unknown; message: string };
const invalidLarkFields = new WeakMap<StoredLarkConfig, Map<string, InvalidLarkField>>();
const invalidEventHandlersMessage = '存储的 eventHandlers 无效；请提交合法配置或 null 后重启监听。';
const invalidGroupRulesMessage = '存储的 groupRules 无效；请提交合法的群名规则或 null 后重启监听。';
const invalidForwardingMessage = '存储的 cardActionForwarding 无效；请提交合法配置或 null 后重启监听。';

/** 阻止该 Bot 监听启动的损坏配置错误（任意一个字段，按登记顺序）；无损坏时返回 undefined。 */
export const larkConfigBlockingError = (config: StoredLarkConfig): string | undefined =>
  invalidLarkFields.get(config)?.values().next().value?.message;

// 整条解析失败的机器人配置：不进运行时，原样挂在读出的列表上，写回时追加在后面，
// 不让一条坏配置在下一次保存时连同其他机器人一起丢掉。同 appId 的机器人重新保存后即替换它。
const invalidLarkEntries = new WeakMap<StoredLarkConfig[], unknown[]>();

type DiskCredentials = { appId: string; appSecret?: string; appSecretRef?: string };
const diskCredentials = new WeakMap<StoredLarkConfig, Pick<DiskCredentials, 'appSecret' | 'appSecretRef'>>();

export function resolveBotSecret(bot: DiskCredentials, database?: string) {
  return (bot.appSecretRef && database && database !== ':memory:'
    ? readLiveLarkSecret(database, bot.appId.trim(), bot.appSecretRef) : undefined) ?? bot.appSecret;
}

type DiskBot = Partial<StoredLarkConfig> & DiskCredentials;
const unavailableBots = new WeakMap<StoredLarkConfig, DiskBot>();

function readDiskBot(raw: DiskBot, database?: string, includeUnavailable = false) {
  if (!raw?.appSecretRef) return normalizeStoredConfig(raw);
  let secret: string | undefined;
  try { secret = resolveBotSecret(raw, database); }
  catch { /* An unreadable provider value cannot authenticate this bot. */ }
  if (!secret && !includeUnavailable) return undefined;
  const bot = normalizeStoredConfig({ ...raw, appSecret: secret ?? '' }, includeUnavailable);
  if (bot) {
    if (!secret) unavailableBots.set(bot, raw);
    else diskCredentials.set(bot, { appSecretRef: raw.appSecretRef, appSecret: raw.appSecret });
  }
  return bot;
}

/** Transactional comparisons use the same defaults and credentials as the runtime read. */
export function readTransactionBot(stored: string | undefined, appId: string, database?: string) {
  const entry = stored && (JSON.parse(stored) as DiskBot[]).find(raw => rawAppId(raw)?.trim() === appId);
  return entry ? readDiskBot(entry, database) : undefined;
}

const serializeLarkConfigs = (configs: StoredLarkConfig[], preserved: unknown[] = invalidLarkEntries.get(configs) ?? []) => JSON.stringify([...configs.map(stored => {
  const unavailable = unavailableBots.get(stored);
  if (unavailable) return unavailable;
  const invalid = invalidLarkFields.get(stored);
  const credentials = diskCredentials.get(stored);
  if (!invalid && !credentials) return stored;
  const config: Record<string, unknown> = { ...stored, ...credentials };
  // error 只是运行时视图，原始坏值还原回同名字段后一起写回。
  for (const [field, { raw }] of invalid ?? []) {
    delete config[`${field}Error`];
    config[field] = raw;
  }
  return config;
}), ...preserved.filter(raw => !configs.some(config => config.appId === rawAppId(raw)))]);

const rawAppId = (raw: unknown) => raw && typeof raw === 'object' && typeof (raw as { appId?: unknown }).appId === 'string' ? (raw as { appId: string }).appId : undefined;

/** 一条已存的机器人配置能否解析；不能时返回原因（不含配置内容）。doctor 用它报告被隔离的条目。 */
export function larkBotEntryError(raw: unknown): string | undefined {
  try { normalizeStoredConfig(raw as Partial<StoredLarkConfig>); return undefined; }
  catch (error) {
    // 只报字段路径和校验说明，不带原值（可能是密钥）。
    const issue = (error as { issues?: Array<{ path?: unknown[]; message?: string }> })?.issues?.[0];
    return issue ? `${issue.path?.join('.') || '配置'}：${issue.message ?? '格式不对'}` : '配置结构无效';
  }
}

function normalizeStoredConfig(parsed: Partial<StoredLarkConfig> & LegacyRiskControlShape, includeUnavailable = false): StoredLarkConfig | undefined {
  if (!parsed.appId || (!parsed.appSecret && !includeUnavailable)) return undefined;
  const invalidFields = new Map<string, InvalidLarkField>();
  let cardActionForwarding: CardActionForwarding | undefined;
  let cardActionForwardingError: string | undefined;
  try { cardActionForwarding = parseCardActionForwarding(parsed.cardActionForwarding); }
  catch {
    cardActionForwardingError = invalidForwardingMessage;
    invalidFields.set('cardActionForwarding', { raw: parsed.cardActionForwarding, message: invalidForwardingMessage });
  }
  let eventHandlers: LarkEventHandler[] | undefined;
  let eventHandlersError: string | undefined;
  try {
    eventHandlers = parseLarkEventHandlers(parsed.eventHandlers);
    validateLarkEventConfiguration({ eventHandlers, cardActionForwarding });
  } catch {
    eventHandlersError = invalidEventHandlersMessage; eventHandlers = undefined;
    invalidFields.set('eventHandlers', { raw: parsed.eventHandlers, message: invalidEventHandlersMessage });
  }
  const groupRules = larkGroupRulesSchema.safeParse(parsed.groupRules ?? []);
  if (!groupRules.success) invalidFields.set('groupRules', { raw: parsed.groupRules, message: invalidGroupRulesMessage });
  const env = normalizeEnv(parsed.env);
  const startupCommands = normalizeStartupCommands(parsed.startupCommands);
  const reactionTriggerEmoji = normalizeTrimmedString(parsed.reactionTriggerEmoji);
  const config: StoredLarkConfig = {
    ...readBotScalarFields(parsed),
    ...(eventHandlersError ? { eventHandlersError } : {}),
    ...(eventHandlers ? { eventHandlers } : {}),
    ...(cardActionForwardingError ? { cardActionForwardingError } : {}),
    ...(cardActionForwarding ? { cardActionForwarding } : {}),
    ...(!groupRules.success ? { groupRulesError: invalidGroupRulesMessage } : groupRules.data.length ? { groupRules: groupRules.data } : {}),
    cardLinks: readCardLinks(parsed.cardLinks),
    appId: parsed.appId.trim(),
    revision: Number.isInteger(parsed.revision) && Number(parsed.revision) > 0 ? parsed.revision : 1,
    mentionPolicy: resolveParticipation({ mentionPolicy: parsed.mentionPolicy }).mentionPolicy,
    ...(reactionTriggerEmoji && !isReceiptReactionEmoji(reactionTriggerEmoji) ? { reactionTriggerEmoji } : {}),
    appSecret: parsed.appSecret ?? '',
    ...(parsed.name?.trim() ? { name: parsed.name.trim() } : {}),
    ...(normalizeWorkspaceAliases(parsed.workspaceAliases) ? { workspaceAliases: normalizeWorkspaceAliases(parsed.workspaceAliases)! } : {}),
    ...(parsed.webMobileReachable !== false && normalizeWebBaseUrl(parsed.webBaseUrl) ? { webBaseUrl: normalizeWebBaseUrl(parsed.webBaseUrl) } : {}),
    ...(parsed.webMobileReachable === false ? { webMobileReachable: false as const } : {}),
    ...(parsed.fallbackAgentId ? { fallbackAgentId: parsed.fallbackAgentId } : {}),
    ...(parsed.fallbackAgentId && parsed.fallbackModel?.trim() ? { fallbackModel: parsed.fallbackModel.trim() } : {}),
    ...(parsed.defaultAgentId ? { defaultAgentId: parsed.defaultAgentId } : {}),
    ...(parsed.defaultAgentWeights ? { defaultAgentWeights: agentWeightsSchema.parse(parsed.defaultAgentWeights) } : {}),
    // 没确认过完全信任时：显式写了 full-trust 的原样保留（照旧不能运行，迁移写回时也不丢），
    // 没写权限模式的默认只读自动放行：执行端声明为读取或搜索的操作直接执行，其余照常逐项审批。
    ...(parsed.permissionMode === 'ask' || parsed.permissionMode === 'approve-reads' ? { permissionMode: parsed.permissionMode }
      : parsed.fullTrustConfirmed === true ? {} : { permissionMode: parsed.permissionMode === 'full-trust' ? 'full-trust' as const : botSettingDescriptors.permissionMode.default }),
    ...(env ? { env } : {}),
    ...(startupCommands ? { startupCommands } : {}),
    groupToolsAllowSend: parsed.groupToolsEnabled === true && parsed.groupToolsAllowSend === true,
    memoryEnabled: larkMemoryEnabled(parsed),
    ...(typeof parsed.replyPolishModel === 'string' && parsed.replyPolishModel.trim() ? { replyPolishModel: parsed.replyPolishModel.trim() } : {}),
    ...(normalizeAgentIds(parsed.workerAgentIds).length ? { workerAgentIds: normalizeAgentIds(parsed.workerAgentIds) } : {}),
    ...(parseLarkQuietHours(parsed.notifyQuietHours) ? { notifyQuietHours: parsed.notifyQuietHours!.trim() } : {}),
    allowedUsers: normalizeAllowedUsers(parsed.allowedUsers),
    allowedEmails: normalizeEmails(parsed.allowedEmails),
    allowedBots: normalizeAllowedUsers(parsed.allowedBots),
    highRiskAllowedUsers: normalizeAllowedUsers(parsed.highRiskAllowedUsers),
    highRiskAllowedEmails: normalizeEmails(parsed.highRiskAllowedEmails),
    highRiskPattern: parsed.highRiskPattern?.trim() || defaultHighRiskPattern,
    riskControlMode: normalizeRiskControlMode(parsed),
    ...(parsed.roleProfileId ? { roleProfileId: parsed.roleProfileId } : {}),
    ...(parsed.roleProfileEnforcement === 'prompt' ? { roleProfileEnforcement: 'prompt' as const } : {}),
    ...(parsed.approvalRules?.length ? { approvalRules: approvalRulesSchema.parse(parsed.approvalRules) } : {})
  };
  if (invalidFields.size) invalidLarkFields.set(config, invalidFields);
  return config;
}

type ReadOptions = { readOnly?: boolean; includeUnavailable?: boolean };

export async function readLarkConfigs(repository?: ConfigRepository, options: ReadOptions = {}): Promise<StoredLarkConfig[]> {
  const stored = await repository?.get(larkBotsConfigKey);
  if (stored) {
    // lark.bots 已存在时绝不回退迁移旧键 lark.credentials：那会用一个旧机器人覆盖全部现有配置。
    let parsed: unknown;
    try { parsed = JSON.parse(stored); } catch { return []; }
    if (!Array.isArray(parsed)) return [];
    const configs: StoredLarkConfig[] = [];
    const preserved: unknown[] = [];
    let migrateRiskControl = false;
    for (const item of parsed) {
      try {
        const config = readDiskBot(item, repository?.databasePath, options.includeUnavailable);
        if (config) {
          configs.push(config);
          if (!unavailableBots.has(config) && needsRiskControlMigration(item)) migrateRiskControl = true;
        } else if (item?.appSecretRef) preserved.push(item);
      } catch { preserved.push(item); }
    }
    if (preserved.length) invalidLarkEntries.set(configs, preserved);
    if (!options.readOnly && migrateRiskControl) {
      if (repository?.compareAndSet) {
        if (!await repository.compareAndSet(larkBotsConfigKey, stored, serializeLarkConfigs(configs))) return readLarkConfigs(repository, options);
      } else await repository?.set(larkBotsConfigKey, serializeLarkConfigs(configs));
    }
    return configs;
  }
  const legacy = await repository?.get(larkCredentialsConfigKey);
  if (!legacy) return [];
  try {
    const config = normalizeStoredConfig(JSON.parse(legacy));
    if (config && !options.readOnly) {
      if (repository?.compareAndSet) {
        if (!await repository.compareAndSet(larkBotsConfigKey, stored, serializeLarkConfigs([config]))) return readLarkConfigs(repository, options);
      } else await repository?.set(larkBotsConfigKey, serializeLarkConfigs([config]));
    }
    return config ? [config] : [];
  } catch { return []; }
}

export async function readLarkConfig(repository?: ConfigRepository, appId?: string, options: ReadOptions = {}): Promise<StoredLarkConfig | undefined> {
  const configs = await readLarkConfigs(repository, options);
  return appId ? configs.find(config => config.appId === appId) : configs[0];
}

export const publicLarkConfig = (config: StoredLarkConfig, activeAppIds: ReadonlySet<string> = new Set(), duplicateNames: ReadonlySet<string> = new Set()): PublicLarkConfig => ({
  ...(config.eventHandlers ? { eventHandlers: config.eventHandlers.map(({ token, ...handler }) => handler) } : {}),
  ...(config.eventHandlersError ? { eventHandlersError: config.eventHandlersError } : {}),
  ...(config.cardActionForwarding ? { cardActionForwarding: { owner: config.cardActionForwarding.owner, url: config.cardActionForwarding.url, ...(config.cardActionForwarding.legacyActions ? { legacyActions: config.cardActionForwarding.legacyActions } : {}) } } : {}),
  ...publicBotScalarFields(config),
  ...(config.cardActionForwardingError ? { cardActionForwardingError: config.cardActionForwardingError } : {}),
  ...(config.groupRules ? { groupRules: config.groupRules } : {}),
  ...(config.groupRulesError ? { groupRulesError: config.groupRulesError } : {}),
  configured: true,
  appId: config.appId,
  revision: config.revision ?? 1,
  mentionPolicy: resolveParticipation({ mentionPolicy: config.mentionPolicy }).mentionPolicy,
  ...(config.reactionTriggerEmoji ? { reactionTriggerEmoji: config.reactionTriggerEmoji } : {}),
  name: config.name ?? config.appId,
  tabLabel: duplicateNames.has((config.name ?? config.appId).toLowerCase()) ? `${config.name ?? config.appId} · ${config.appId}` : config.name ?? config.appId,
  ...(unavailableBots.has(config) ? { credentialUnavailable: true as const } : {}),
  setupComplete: Boolean(config.appSecret && config.defaultAgentId && larkExecutionConfirmed(config)),
  ...(config.workspaceAliases ? { workspaceAliases: config.workspaceAliases } : {}),
  cardLinks: config.cardLinks ?? [],
  ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
  ...(config.webMobileReachable === false ? { webMobileReachable: false as const } : {}),
  ...(config.fallbackAgentId ? { fallbackAgentId: config.fallbackAgentId } : {}),
  ...(config.fallbackAgentId && config.fallbackModel ? { fallbackModel: config.fallbackModel } : {}),
  ...(config.defaultAgentId ? { defaultAgentId: config.defaultAgentId } : {}),
  ...(config.defaultAgentWeights ? { defaultAgentWeights: config.defaultAgentWeights } : {}),
  permissionMode: larkPermissionMode(config),
  ...(parseLarkQuietHours(config.notifyQuietHours) ? { notifyQuietHours: config.notifyQuietHours } : {}),
  activeListening: activeAppIds.has(config.appId),
  groupToolsAllowSend: config.groupToolsAllowSend,
  memoryEnabled: larkMemoryEnabled(config),
  ...(config.replyPolishModel ? { replyPolishModel: config.replyPolishModel } : {}),
  workerAgentIds: config.workerAgentIds ?? [],
  allowedUsers: config.allowedUsers,
  allowedEmails: config.allowedEmails,
  allowedBots: config.allowedBots,
  highRiskAllowedUsers: config.highRiskAllowedUsers,
  highRiskAllowedEmails: config.highRiskAllowedEmails,
  highRiskPattern: config.highRiskPattern,
  riskControlMode: config.riskControlMode,
  ...(config.roleProfileId ? { roleProfileId: config.roleProfileId } : {}),
  roleProfileEnforcement: config.roleProfileEnforcement ?? 'strict',
  approvalRules: config.approvalRules ?? []
});

export const publicLarkConfigs = (configs: StoredLarkConfig[], runtime: { activeAppIds?: readonly string[]; listeningDisabled?: boolean } = {}): PublicLarkConfigCollection => {
  const active = new Set(runtime.activeAppIds ?? []);
  const counts = new Map<string, number>();
  for (const config of configs) {
    const key = (config.name ?? config.appId).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const duplicateNames = new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
  return {
    configured: configs.length > 0,
    bots: configs.map(config => publicLarkConfig(config, active, duplicateNames)),
    listeningDisabled: runtime.listeningDisabled === true
  };
};

async function saveLarkConfigUnlocked(repository: ConfigRepository | undefined, agents: AgentRepository | undefined, input: SaveLarkConfigInput): Promise<StoredLarkConfig[]> {
  if (!repository) throw new LarkServiceError('LARK_CONFIG_STORAGE_UNAVAILABLE', 'Lark configuration storage is unavailable', 503);
  const configs = await readLarkConfigs(repository, { readOnly: true, includeUnavailable: true });
  const originalAppId = input.originalAppId?.trim();
  const targetId = input.appId?.trim();
  if (invalidLarkEntries.get(configs)?.some(raw => rawAppId(raw)?.trim() === (originalAppId || targetId) && (raw as DiskBot)?.appSecretRef)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'Invalid stored bot configuration', 409);
  }
  const index = configs.findIndex(bot => originalAppId ? bot.appId === originalAppId : bot.appId === targetId && unavailableBots.has(bot));
  if (originalAppId && index < 0) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${originalAppId}`, 404);
  const current = configs[index];
  if (input.expectedRevision !== undefined && input.expectedRevision !== (current ? current.revision ?? 1 : 0)) {
    throw new LarkServiceError('LARK_CONFIG_REVISION_CONFLICT', '此 Bot 已被修改，请比较最新配置后再保存。', 409);
  }
  if (current && unavailableBots.has(current)) {
    const secret = input.appSecret?.trim();
    if (!secret || (targetId && targetId !== current.appId)) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Repair the App Secret for the existing App ID first', 400);
    // Patch the persisted entry so setup defaults and normalization cannot rewrite unrelated fields.
    const bots: DiskBot[] = JSON.parse((await repository.get(larkBotsConfigKey))!);
    const matches = bots.filter(bot => rawAppId(bot)?.trim() === current.appId);
    if (matches.length !== 1) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Duplicate bot identifier', 409);
    const raw = matches[0]!;
    raw.appSecret = secret;
    delete raw.appSecretRef;
    raw.revision = (current.revision ?? 1) + 1;
    await repository.set(larkBotsConfigKey, JSON.stringify(bots));
    return readLarkConfigs(repository, { readOnly: true, includeUnavailable: true });
  }
  const submittedForwarding = parseCardActionForwarding(input.cardActionForwarding);
  // 该 Bot 存有损坏字段时，任何不相关写入都拒绝，逼调用方显式提交合法值或 null 修复，避免坏值被静默重写。
  const invalid = current ? invalidLarkFields.get(current) : undefined;
  if (invalid) for (const [field, { message }] of invalid) {
    if ((input as Record<string, unknown>)[field] === undefined) throw new LarkServiceError('INVALID_LARK_CONFIG', message, 400);
  }
  const eventHandlers = input.eventHandlers === undefined ? current?.eventHandlers : parseLarkEventHandlers(input.eventHandlers, current?.eventHandlers);
  const cardActionForwarding = input.cardActionForwarding === undefined ? current?.cardActionForwarding : submittedForwarding;
  validateLarkEventConfiguration({ eventHandlers, cardActionForwarding });
  if (input.reactionTriggerEmoji !== undefined && typeof input.reactionTriggerEmoji !== 'string') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '触发表情必须为飞书表情类型字符串。', 400);
  }
  const reactionTriggerEmoji = input.reactionTriggerEmoji === undefined ? current?.reactionTriggerEmoji : input.reactionTriggerEmoji.trim();
  if (reactionTriggerEmoji && isReceiptReactionEmoji(reactionTriggerEmoji)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '该表情已用于机器人的接单、完成、失败或验收回执，请选择其他表情。', 400);
  }
  if (input.busyTriage !== undefined && typeof input.busyTriage !== 'boolean') throw new LarkServiceError('INVALID_LARK_CONFIG', 'busyTriage 必须为布尔值。', 400);
  if (input.teamMemoryEnabled !== undefined && typeof input.teamMemoryEnabled !== 'boolean') throw new LarkServiceError('INVALID_LARK_CONFIG', 'teamMemoryEnabled 必须为布尔值。', 400);
  if (input.steerOwnMessages !== undefined && typeof input.steerOwnMessages !== 'boolean') throw new LarkServiceError('INVALID_LARK_CONFIG', 'steerOwnMessages 必须为布尔值。', 400);
  if (input.botLoopGuard !== undefined && typeof input.botLoopGuard !== 'boolean') throw new LarkServiceError('INVALID_LARK_CONFIG', 'botLoopGuard 必须为布尔值。', 400);
  if (input.showAgentName !== undefined && typeof input.showAgentName !== 'boolean') throw new LarkServiceError('INVALID_LARK_CONFIG', 'showAgentName 必须为布尔值。', 400);
  if (input.welcomeEnabled !== undefined && typeof input.welcomeEnabled !== 'boolean') throw new LarkServiceError('INVALID_LARK_CONFIG', 'welcomeEnabled 必须为布尔值。', 400);
  if (input.mentionPolicy !== undefined && !mentionPolicies.includes(input.mentionPolicy)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '提及方式无效。', 400);
  }
  if (input.defaultGroupParticipation !== undefined && !collaborationParticipationModes.includes(input.defaultGroupParticipation)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '默认群参与模式无效。', 400);
  }
  if (input.externalGroupAccess !== undefined && !externalGroupAccessModes.includes(input.externalGroupAccess)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '外部群设置必须为 deny（不响应）或 allow（响应）。', 400);
  }
  if (input.colleagueInput !== undefined && !colleagueInputModes.includes(input.colleagueInput)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '任务执行中同事的话必须为 direct（照常处理）或 adopt（发起人采纳后才进入任务）。', 400);
  }
  const submittedRules = input.groupRules === undefined ? undefined : larkGroupRulesSchema.safeParse(input.groupRules ?? []);
  if (submittedRules?.success === false) {
    const issue = submittedRules.error.issues[0];
    throw new LarkServiceError('INVALID_LARK_CONFIG', `群名规则不正确：${issue ? `${issue.path.join('.')} ${issue.message}`.trim() : '格式不对'}`, 400);
  }
  const groupRules = submittedRules?.data ?? current?.groupRules ?? [];
  if (input.p2pMode !== undefined && !botSettingDescriptors.p2pMode.values.includes(input.p2pMode)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '私聊模式必须为 chat 或 thread。', 400);
  }
  if (input.groupReplyMode !== undefined && input.groupReplyMode !== null && !botSettingDescriptors.groupReplyMode.values.includes(input.groupReplyMode)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '群回复模式无效；仅支持 chat、shared、new-topic、chat-topic，或 null 清除覆盖。', 400);
  }
  if (input.groupMemoryScope !== undefined && !isLarkGroupMemoryScope(input.groupMemoryScope)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '群记忆范围必须为 shared 或 per-group。', 400);
  }
  if (input.claudeAutoMemory !== undefined && !isLarkClaudeAutoMemory(input.claudeAutoMemory)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'Claude 自带记忆必须为 inherit 或 off。', 400);
  }
  if (input.brand !== undefined && !botSettingDescriptors.brand.values.includes(input.brand)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '飞书应用品牌必须为 feishu 或 lark。', 400);
  }
  if (input.executionMode !== undefined && !botSettingDescriptors.executionMode.values.includes(input.executionMode)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '执行方式无效。', 400);
  }
  if (input.leaderSkill !== undefined && (typeof input.leaderSkill !== 'string' || input.leaderSkill.trim().length > maxLeaderSkillLength)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', `Leader 指引必须是不超过 ${maxLeaderSkillLength} 字的技能名、插件技能引用或 SKILL.md 路径。`, 400);
  }
  if (input.idleCompactEnabled !== undefined && typeof input.idleCompactEnabled !== 'boolean') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '空闲后自动压缩上下文开关必须为布尔值。', 400);
  }
  if (input.adhdMode !== undefined && typeof input.adhdMode !== 'boolean') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', 'ADHD 友好输出开关必须为布尔值。', 400);
  }
  if (input.voiceTranscription !== undefined && typeof input.voiceTranscription !== 'boolean') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '语音消息转文字的开关必须为布尔值。', 400);
  }
  if (input.quotaAutoResume !== undefined && typeof input.quotaAutoResume !== 'boolean') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '额度恢复后总是自动继续的开关必须为布尔值。', 400);
  }
  if (input.idleCompactHours !== undefined && (!Number.isSafeInteger(input.idleCompactHours) || input.idleCompactHours < 1)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '空闲时长必须是至少 1 小时的整数。', 400);
  }
  const appId = input.appId?.trim() || current?.appId;
  const appSecret = input.appSecret?.trim() || current?.appSecret;
  const name = input.name === undefined ? current?.name : input.name.trim() || undefined;
  const workspaceSetting = mergeBotTextFields(input, current, 'workspace');
  const scalars = mergeBotScalarFields(input, current);
  const { fullTrustConfirmed, groupToolsEnabled, replyPolishEnabled, replyPolishAgentId, replyPolishTimeoutMs,
    executionMode, pushIntervalMs, traceLimit, urgentThresholdMs, urgentMaxPerHourPerChat, pinAfterMs } = scalars;
  const cardLinks = input.cardLinks === undefined ? current?.cardLinks ?? [] : parseCardLinks(input.cardLinks);
  const workspaceAliases = input.workspaceAliases === undefined ? current?.workspaceAliases : normalizeWorkspaceAliases(input.workspaceAliases);
  // 同一套部署的机器人共用一个控制台。新建时没给地址（扫码一键创建、CLI 创建都不带）就沿用
  // 已有机器人的地址，否则卡片上没有「查看详情」；显式传空串仍表示不配置。
  // 答了手机打不开这个地址就不存地址：卡片的「查看详情」和其他 Web 出口都从它来。
  const webMobileReachable = typeof input.webMobileReachable === 'boolean' ? input.webMobileReachable : current?.webMobileReachable !== false;
  const webBaseUrl = !webMobileReachable ? undefined : input.webBaseUrl !== undefined ? normalizeWebBaseUrl(input.webBaseUrl)
    : current ? current.webBaseUrl : configs.find(config => config.webBaseUrl)?.webBaseUrl;
  const defaultAgentId = input.defaultAgentId?.trim() || current?.defaultAgentId;
  const fallbackAgentId = input.fallbackAgentId === undefined ? current?.fallbackAgentId : input.fallbackAgentId.trim() || undefined;
  const fallbackModel = !fallbackAgentId ? undefined : input.fallbackModel !== undefined ? input.fallbackModel.trim() || undefined
    : fallbackAgentId === current?.fallbackAgentId ? current?.fallbackModel : undefined;
  const weightsResult = agentWeightsSchema.safeParse(input.defaultAgentWeights === undefined ? current?.defaultAgentWeights ?? [] : input.defaultAgentWeights);
  if (!weightsResult.success) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Agent weights must contain distinct Agent IDs and finite positive weights.', 400);
  const defaultAgentWeights = weightsResult.data;
  const groupToolsAllowSend = groupToolsEnabled && (input.groupToolsAllowSend ?? current?.groupToolsAllowSend ?? botSettingDescriptors.groupToolsAllowSend.default);
  const memoryEnabled = input.memoryEnabled ?? current?.memoryEnabled ?? (input.defaultGroupParticipation === 'selective' || input.defaultGroupParticipation === 'eager');
  const agentOverrides = mergeBotTextFields(input, current, 'memoryAgentId', 'memoryModel', 'teamMemoryAgentId', 'teamMemoryModel', 'decisionAgentId', 'decisionModel', 'responseAgentId', 'responseModel');
  if (input.replyPolishEnabled !== undefined && typeof input.replyPolishEnabled !== 'boolean'
    || input.replyPolishAgentId !== undefined && typeof input.replyPolishAgentId !== 'string'
    || input.replyPolishModel !== undefined && typeof input.replyPolishModel !== 'string') {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '文字优化的开关须为布尔值，Agent 和模型须为字符串。', 400);
  }
  if (replyPolishTimeoutMs !== undefined && (!Number.isInteger(replyPolishTimeoutMs) || replyPolishTimeoutMs < 1 || replyPolishTimeoutMs > botSettingDescriptors.replyPolishTimeoutMs.max)) {
    throw new LarkServiceError('INVALID_LARK_CONFIG', '文字优化等待时间须为正整数毫秒，且在系统计时器可表示的范围内（1–2147483647 毫秒）。', 400);
  }
  const replyPolishModel = input.replyPolishModel !== undefined ? input.replyPolishModel.trim() || undefined
    : replyPolishAgentId === current?.replyPolishAgentId ? current?.replyPolishModel : undefined;
  if (replyPolishEnabled) {
    if (!replyPolishAgentId) throw new LarkServiceError('INVALID_LARK_CONFIG', '开启文字优化前请选择优化 Agent。', 400);
    const agent = await agents?.get(replyPolishAgentId);
    if (agents && !agent) throw new LarkServiceError('INVALID_LARK_CONFIG', `Unknown polishing Agent: ${replyPolishAgentId}`, 400);
    if (agent && agent.protocol !== 'acp') throw new LarkServiceError('INVALID_LARK_CONFIG', '文字优化需要支持只读执行的 ACP Agent，例如 TRAE (ACP)。', 400);
  }
  const leader = mergeBotTextFields(input, current, 'leaderAgentId');
  const { leaderAgentId } = leader;
  const workerAgentIds = input.workerAgentIds === undefined ? current?.workerAgentIds ?? [] : normalizeAgentIds(input.workerAgentIds);
  const modelSettings = mergeBotTextFields(input, current, 'defaultModel', 'defaultReasoningEffort');
  const permissionMode = input.permissionMode ?? (current ? larkPermissionMode(current)
    : defaultLarkPermissionMode(defaultAgentId ? await agents?.get(defaultAgentId) : undefined));
  if (permissionMode !== 'ask' && permissionMode !== 'approve-reads' && permissionMode !== 'full-trust') throw new LarkServiceError('INVALID_LARK_CONFIG', 'Unsupported Lark permission mode', 400);
  const env = input.env === undefined ? current?.env : normalizeEnv(input.env);
  const startupCommands = input.startupCommands === undefined ? current?.startupCommands : normalizeStartupCommands(input.startupCommands);
  const verification = mergeBotTextFields(input, current, 'verificationCommand');
  const notifyQuietHours = input.notifyQuietHours === undefined ? current?.notifyQuietHours : input.notifyQuietHours.trim() || undefined;
  const prompt = mergeBotTextFields(input, current, 'preInjectPrompt');
  const allowedUsers = input.allowedUsers === undefined ? current?.allowedUsers ?? [] : normalizeAllowedUsers(input.allowedUsers);
  const allowedEmails = input.allowedEmails === undefined ? current?.allowedEmails ?? [] : normalizeEmails(input.allowedEmails);
  const allowedBots = input.allowedBots === undefined ? current?.allowedBots ?? [] : normalizeAllowedUsers(input.allowedBots);
  const highRiskAllowedUsers = input.highRiskAllowedUsers === undefined ? current?.highRiskAllowedUsers ?? [] : normalizeAllowedUsers(input.highRiskAllowedUsers);
  const highRiskAllowedEmails = input.highRiskAllowedEmails === undefined ? current?.highRiskAllowedEmails ?? [] : normalizeEmails(input.highRiskAllowedEmails);
  const highRiskPattern = input.highRiskPattern === undefined ? current?.highRiskPattern ?? defaultHighRiskPattern : input.highRiskPattern.trim() || defaultHighRiskPattern;
  const riskControlMode = resolveRiskControlModeInput(input, current?.riskControlMode);
  const { roleProfileId, roleProfileEnforcement, approvalRules } = roleBoundarySettings(input, current);
  if (!appId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'App ID is required', 400);
  if (!appSecret) throw new LarkServiceError('INVALID_LARK_CONFIG', 'App Secret is required', 400);
  if (input.stage === 'agent' && !defaultAgentId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Default Agent is required', 400);
  if (workspaceSetting.workspace && !isAbsolute(workspaceSetting.workspace)) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Workspace must be an absolute path', 400);
  if (!Number.isInteger(pushIntervalMs) || pushIntervalMs < botSettingDescriptors.pushIntervalMs.min || pushIntervalMs > botSettingDescriptors.pushIntervalMs.max) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Push interval must be an integer between 500 and 20000 milliseconds', 400);
  if (!Number.isInteger(traceLimit) || traceLimit! < 1) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Trace limit must be a positive integer', 400);
  if (urgentThresholdMs !== undefined && (!Number.isInteger(urgentThresholdMs) || urgentThresholdMs < minLarkUrgentThresholdMs)) throw new LarkServiceError('INVALID_LARK_CONFIG', `Urgent threshold must be an integer of at least ${minLarkUrgentThresholdMs} milliseconds`, 400);
  if (urgentMaxPerHourPerChat !== undefined && (!Number.isInteger(urgentMaxPerHourPerChat) || urgentMaxPerHourPerChat < 1)) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Urgent hourly limit must be a positive integer', 400);
  if (notifyQuietHours !== undefined && !parseLarkQuietHours(notifyQuietHours)) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Quiet hours must look like 22:00-08:00 (HH:MM-HH:MM, start and end differ)', 400);
  if (pinAfterMs !== undefined && (!Number.isInteger(pinAfterMs) || pinAfterMs < minLarkPinAfterMs)) throw new LarkServiceError('INVALID_LARK_CONFIG', `Pin delay must be an integer of at least ${minLarkPinAfterMs} milliseconds`, 400);
  const patternValidation = validateHighRiskPattern(highRiskPattern);
  if (!patternValidation.valid) throw new LarkServiceError('INVALID_HIGH_RISK_PATTERN', patternValidation.error, 400);
  if (agents && defaultAgentId && !(await agents.get(defaultAgentId))) throw new LarkServiceError('INVALID_LARK_CONFIG', `Unknown default Agent: ${defaultAgentId}`, 400);
  if (fallbackAgentId && fallbackAgentId === defaultAgentId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Fallback Agent must differ from the default Agent.', 400);
  for (const row of [...(defaultAgentId ? [{ agentId: defaultAgentId }] : []), ...defaultAgentWeights, ...(fallbackAgentId ? [{ agentId: fallbackAgentId }] : [])]) {
    const agent = await agents?.get(row.agentId);
    if (agents && !agent) throw new LarkServiceError('INVALID_LARK_CONFIG', `Unknown Agent: ${row.agentId}`, 400);
    if (agent && permissionMode !== 'full-trust' && !supportsRemoteApproval(agent)) throw new LarkServiceError('LARK_APPROVAL_UNSUPPORTED', `Agent ${row.agentId} does not support Lark approval.`, 422);
  }
  if (executionMode === 'layered') {
    // 接待通过群工具里的 work delegate 把任务交给 Leader，没有群工具就没有交接入口。
    if (!groupToolsEnabled) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Leader 模式需要开启群工具。', 400);
    if (!leaderAgentId) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Leader 模式需要选择 Leader Agent。', 400);
    if (!workerAgentIds.length || workerAgentIds.length > 8) throw new LarkServiceError('INVALID_LARK_CONFIG', 'Leader 模式需要选择 1 到 8 个 Worker Agent。', 400);
    // 只在提交分层设置时校验名单：已选的 Agent 后来被删，不拦只改其他字段的保存；运行时跳过缺失的 Worker，缺 Leader 则拒绝委派。
    const rosterSubmitted = input.executionMode !== undefined || input.leaderAgentId !== undefined || input.workerAgentIds !== undefined;
    for (const id of agents && rosterSubmitted ? [leaderAgentId, ...workerAgentIds] : []) {
      const agent = await agents!.get(id);
      if (!agent) throw new LarkServiceError('INVALID_LARK_CONFIG', `Unknown Agent: ${id}`, 400);
      // Leader 规划：ACP 以 deny-all 运行；终端模式没有 deny-all，只能以完全信任运行，验收步骤也按机器人与该 Agent 中较低的权限运行。
      if (id === leaderAgentId && agent.protocol === 'pty') throw new LarkServiceError('INVALID_LARK_CONFIG', 'Leader 不支持旧版 PTY Agent。', 400);
      if (id === leaderAgentId && agent.protocol === 'pty-cli' && (permissionMode !== 'full-trust' || agent.permissionMode !== 'full-trust')) throw new LarkServiceError('INVALID_LARK_CONFIG', '终端模式 Agent 当 Leader 时以完全信任规划和验收，「不改文件」只靠提示词约束，需要机器人和该 Agent 都是完全信任。', 400);
    }
  }
  const duplicate = configs.find((config, configIndex) => config.appId === appId && configIndex !== index);
  if (duplicate) throw new LarkServiceError('LARK_BOT_ALREADY_CONFIGURED', `Lark bot ${appId} already has a configuration panel`, 409);
  if ((input.stage === 'agent' || input.defaultAgentId !== undefined || input.defaultAgentWeights !== undefined || input.fallbackAgentId !== undefined || input.fallbackModel !== undefined || input.listening === true) && permissionMode === 'full-trust' && !fullTrustConfirmed) {
    throw new LarkServiceError('LARK_FULL_TRUST_CONFIRMATION_REQUIRED', '请先确认飞书任务将以完全信任模式无人值守运行。', 409);
  }
  const config: StoredLarkConfig = {
    ...scalars, ...workspaceSetting, ...agentOverrides, ...leader, ...modelSettings, ...verification, ...prompt,
    ...(eventHandlers ? { eventHandlers } : {}),
    ...(cardActionForwarding ? { cardActionForwarding } : {}),
    ...(groupRules.length ? { groupRules } : {}),
    revision: (current?.revision ?? (current ? 1 : 0)) + 1,
    // 新建的 Bot 默认在自己接手的话题里免 @；已有 Bot 读出来时总带着自己的取值，这里不会改动它们。
    mentionPolicy: input.mentionPolicy ?? current?.mentionPolicy ?? NEW_BOT_MENTION_POLICY,
    ...(reactionTriggerEmoji ? { reactionTriggerEmoji } : {}),
    appId,
    appSecret,
    ...(name ? { name } : {}),
    ...(workspaceAliases ? { workspaceAliases } : {}),
    cardLinks,
    ...(webBaseUrl ? { webBaseUrl } : {}),
    ...(webMobileReachable ? {} : { webMobileReachable: false as const }),
    ...(fallbackAgentId ? { fallbackAgentId } : {}),
    ...(fallbackModel ? { fallbackModel } : {}),
    ...(defaultAgentId ? { defaultAgentId } : {}),
    ...(defaultAgentWeights.length ? { defaultAgentWeights } : {}),
    permissionMode,
    ...(env ? { env } : {}),
    ...(startupCommands ? { startupCommands } : {}),
    groupToolsAllowSend,
    memoryEnabled,
    ...(replyPolishModel ? { replyPolishModel } : {}),
    ...(workerAgentIds.length ? { workerAgentIds } : {}),
    ...(notifyQuietHours ? { notifyQuietHours } : {}),
    allowedUsers,
    allowedEmails,
    allowedBots,
    highRiskAllowedUsers,
    highRiskAllowedEmails,
    highRiskPattern,
    riskControlMode,
    ...(roleProfileId ? { roleProfileId } : {}),
    ...(roleProfileEnforcement === 'prompt' ? { roleProfileEnforcement } : {}),
    ...(approvalRules.length ? { approvalRules } : {})
  };
  if (index >= 0) configs[index] = config;
  else configs.push(config);
  await repository.set(larkBotsConfigKey, serializeLarkConfigs(configs));
  return configs;
}

async function deleteLarkConfigUnlocked(repository: ConfigRepository | undefined, appId: string): Promise<StoredLarkConfig[]> {
  if (!repository) throw new LarkServiceError('LARK_CONFIG_STORAGE_UNAVAILABLE', 'Lark configuration storage is unavailable', 503);
  const configs = await readLarkConfigs(repository, { includeUnavailable: true, readOnly: true });
  const next = configs.filter(config => config.appId !== appId);
  // 解析失败被隔离的条目也能按 appId 删掉。
  const preserved = invalidLarkEntries.get(configs) ?? [];
  const keptPreserved = preserved.filter(raw => rawAppId(raw) !== appId);
  if (next.length === configs.length && keptPreserved.length === preserved.length) throw new LarkServiceError('LARK_BOT_NOT_FOUND', `Unknown Lark bot: ${appId}`, 404);
  await repository.set(larkBotsConfigKey, serializeLarkConfigs(next, keptPreserved));
  return next;
}

const configWrites = new WeakMap<ConfigRepository, Promise<unknown>>();
async function mutateLarkConfigs(repository: ConfigRepository | undefined, work: (snapshot: ConfigRepository) => Promise<StoredLarkConfig[]>, origin: PromptSaveOrigin = { source: 'agent' }): Promise<StoredLarkConfig[]> {
  if (!repository) throw new LarkServiceError('LARK_CONFIG_STORAGE_UNAVAILABLE', 'Lark configuration storage is unavailable', 503);
  const previous = configWrites.get(repository) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const before = await repository.get(larkBotsConfigKey);
      const legacyBefore = await repository.get(larkCredentialsConfigKey);
      let value = before;
      const snapshot: ConfigRepository = {
        databasePath: repository.databasePath,
        get: async key => key === larkBotsConfigKey ? value : key === larkCredentialsConfigKey ? legacyBefore : repository.get(key),
        set: async (key, updated) => { if (key !== larkBotsConfigKey) throw new Error('Unexpected Bot config key'); value = updated; }
      };
      const result = await work(snapshot);
      if (value === undefined && origin.source !== 'backfill') return result;
      const prior = await readLarkConfigs({ databasePath: repository.databasePath, get: async key => key === larkBotsConfigKey ? before : key === larkCredentialsConfigKey ? legacyBefore : repository.get(key), set: async () => {} }, { readOnly: true, includeUnavailable: true });
      const versions = await preparePromptVersions(repository, prior, result, origin);
      // 新绑定的权限档案要和保存在同一事务里核对：检查之后它可能刚被删除，绑上去机器人就不能执行任务了。
      const bound = new Set(result.filter(bot => bot.roleProfileId && prior.find(item => item.appId === bot.appId)?.roleProfileId !== bot.roleProfileId).map(bot => bot.roleProfileId!));
      const profiles = await Promise.all([...bound].map(async id => ({ id, key: roleProfileKeyPrefix + id, expected: await repository.get(roleProfileKeyPrefix + id) })));
      const missing = profiles.find(profile => !parseRoleProfile(profile.expected));
      if (missing) throw new LarkServiceError('ROLE_PROFILE_MISSING', `权限档案「${missing.id}」不存在或刚被删除，没有保存。请刷新后重新选择。`, 409);
      if (origin.source === 'backfill' && !versions.length) return result;
      const writes = origin.source === 'backfill' ? versions : [{ key: larkBotsConfigKey, value: value! }, ...versions];
      if (repository.compareAndSetBatch) {
        const saved = result.find(bot => bot.appId === origin.appId);
        if (!await repository.compareAndSetBatch([{ key: larkBotsConfigKey, expected: before }, { key: larkCredentialsConfigKey, expected: legacyBefore }, ...versions.map(item => ({ key: item.key, expected: undefined })), ...profiles.map(({ key, expected }) => ({ key, expected }))],
          writes, saved ? tx => refreshBotProjection(tx, saved) : undefined)) continue;
      } else if (repository.compareAndSet) {
        if (versions.length) throw new LarkServiceError('PROMPT_VERSION_STORAGE_UNAVAILABLE', '提示词保存需要支持原子写入的存储。', 503);
        if (!await repository.compareAndSet(larkBotsConfigKey, before, value!)) continue;
      } else {
        // 内存/嵌入式无 CAS 仓储沿用同一对象内的写入串行化；SQLite 使用上面的原子事务。
        for (const item of writes) await repository.set(item.key, item.value);
      }
      return result;
    }
    throw new LarkServiceError('LARK_CONFIG_REVISION_CONFLICT', '配置正在被其他操作修改，请重试。', 409);
  });
  configWrites.set(repository, next);
  try { return await next; } finally { if (configWrites.get(repository) === next) configWrites.delete(repository); }
}

export async function saveLarkConfig(repository: ConfigRepository | undefined, agents: AgentRepository | undefined, input: SaveLarkConfigInput, origin: PromptSaveOrigin = { source: 'agent' }) {
  return mutateLarkConfigs(repository, snapshot => saveLarkConfigUnlocked(snapshot, agents, input), { ...origin, appId: input.appId?.trim() || input.originalAppId?.trim() });
}
export async function deleteLarkConfig(repository: ConfigRepository | undefined, appId: string) {
  return mutateLarkConfigs(repository, snapshot => deleteLarkConfigUnlocked(snapshot, appId));
}

export async function backfillBotPromptVersions(repository: ConfigRepository) {
  return mutateLarkConfigs(repository, snapshot => readLarkConfigs(snapshot, { readOnly: true }), { source: 'backfill' });
}
