import type { SavePluginBinding } from '@dutydeck/shared';
import { insideAgentSession } from './agent-session.js';
import type { AgentModelSettingsPatch } from '../models/agent-model-settings.js';
import { type BotAdminList, botSettingCliFields, type ScalarSettingCliKind, colleagueInputModes, conclusionSharingModes, teamMemoryModes, externalGroupAccessModes, type GroupRulesOverview, type LarkGroupRule, type GroupScopeStatus, type UpdateLarkGroupOptions, collaborationParticipationModes, isRecord, supportsCodexProfiles, type RoleProfile, type StoredRoleProfile, type GroupBinding, type UpdateGroupBindingInput, type PublicChannelBotFoundation, type UpdateChannelBotInput, type UpdateCollaborationSettingsInput, type FollowupPatrolSettings, type FollowupPatrolView } from '@dutydeck/shared';
import type { CollaborationRouteOptions } from '../collaboration/routes.js';
import type { GroupConfigPatch, ManagedGroup, ManagedGroupBot } from '../lark/groups/management.js';
import type { SaveLarkConfigRequest } from '../lark/listener/routes.js';
import { executeLocalRuntimeRequest, type LocalRuntimeRequestDependencies } from './local-runtime-request.js';
import { resolve } from 'node:path';

export class SettingsCliError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'SettingsCliError';
  }
}

export type SettingsAction =
  | 'plugin-binding-list' | 'plugin-binding-set' | 'plugin-binding-explain'
  | 'configuration-explain'
  | 'instances' | 'agents' | 'agent-show' | 'agent-set'
  | 'bot-prompt-history' | 'bot-prompt-show' | 'bot-prompt-diff' | 'bot-prompt-rollback'
  | 'bot-list' | 'bot-show' | 'bot-add' | 'bot-set' | 'bot-remove' | 'bot-install-hook'
  | 'bot-admin-list' | 'bot-admin-add' | 'bot-admin-remove'
  | 'channel-bot-list' | 'channel-bot-show' | 'channel-bot-set'
  | 'group-binding-list' | 'group-binding-show' | 'group-binding-add' | 'group-binding-set'
  | 'group-list' | 'group-show' | 'group-preview' | 'group-set' | 'group-members' | 'group-sync'
  | 'group-rules' | 'group-rule-preview' | 'group-rule-confirm'
  | 'followup-show' | 'followup-set' | 'followup-preview'
  | 'usage-show' | 'usage-set-cap' | 'usage-remove-cap'
  | 'approval-rule-list' | 'approval-rule-remove'
  | 'role-profile-list' | 'role-profile-set' | 'role-profile-remove' | 'role-profile-bind-group' | 'role-profile-agents';

export interface SettingsCliInput {
  sessionId?: string;
  taskId?: string;
  attemptId?: string;
  /** 经目标运行时转发到同机的另一个实例，与 dashboard 切换实例相同。 */
  instance?: string;
  url?: string;
  database?: string;
  appId?: string;
  version?: string;
  compareVersion?: string;
  channelBotId?: string;
  groupBindingId?: string;
  pluginName?: string;
  workspaceRoot?: string;
  expectedRevision?: string;
  chatId?: string;
  scenarioId?: string;
  scenarioParams?: string;
  limit?: string;
  pairs?: string[];
  appSecret?: string;
  agentId?: string;
  apiKey?: string;
  pattern?: string;
  prepare?: boolean;
  amount?: string;
  userId?: string;
  tokens?: string;
  tasks?: string;
  pageToken?: string;
  yes?: boolean;
  /** approval-rules：按工作区目录过滤（按真实路径比较），以及要撤销的规则 ID。 */
  workspace?: string;
  ruleId?: string;
  /** bot admin：open_id，或添加时的完整邮箱。 */
  user?: string;
  highRisk?: boolean;
  /** role-profiles：权限档案编号。 */
  profileId?: string;
}

type FieldKind = ScalarSettingCliKind | 'string|null' | 'list' | 'users' | 'json' | 'override';

type BotField = Exclude<keyof SaveLarkConfigRequest,
  'promptSource' | 'stage' | 'originalAppId' | 'expectedRevision' | 'appId' | 'appSecret' | 'name' | 'env' | 'startupCommands' | 'gateEnabled' | 'softGateEnabled' | 'hardGateEnabled' | 'hookTrustConfirmed'>;

export const pluginBindingFields = { enabled: 'boolean', config: 'json', secrets: 'json', skills: 'list', credentials: 'json' } satisfies Record<Exclude<keyof SavePluginBinding, 'plugin' | 'botAppId' | 'chatId' | 'workspaceRoot' | 'expectedRevision'>, FieldKind>;

/** tools 在命令行里写成类别列表，提交前转成开关。 */
export const roleProfileFields = { name: 'string', tools: 'list', commands: 'list', writableDirs: 'list', namedTools: 'list' } satisfies Record<Exclude<keyof RoleProfile, 'id'>, FieldKind>;
const profileTools = ['read', 'edit', 'execute', 'network', 'subagent'] as const satisfies ReadonlyArray<keyof RoleProfile['tools']>;

export const agentFields = { model: 'string', baseUrl: 'string', authMode: ['bearer', 'api-key'], clearApiKey: 'boolean' } satisfies Record<Exclude<keyof AgentModelSettingsPatch, 'apiKey'>, FieldKind>;
export const agentConfigFields = { codexProfile: 'string|null' } satisfies Record<string, FieldKind>;

export const channelBotFields = {
  externalAppId: 'string', displayName: 'string', brand: ['feishu', 'lark'],
  credentialRef: 'string|null', state: ['staged', 'disabled']
} satisfies Record<Exclude<keyof UpdateChannelBotInput, 'expectedRevision'>, FieldKind>;

/** dashboard 能保存的 Bot 字段。satisfies 保证保存接口新增字段时这里编译不过，CLI 不会漏项。 */
export const botFields = botSettingCliFields satisfies Record<BotField, FieldKind>;
// 这些键和 App Secret 走 Lark 设置步骤；其余键走 Agent 设置步骤（如完全信任确认），不能同一次提交。
// 服务端在两个步骤都校验最终应用下的身份，stage 只选择设置流程。
const larkStageFields = ['brand', 'allowedUserNames', 'allowedBotNames', 'allowedUsers', 'allowedEmails', 'allowedBots'];

/** 机器人设置里约束 Agent 自己的几项。 */
const boundaryFields = ['roleProfileId', 'roleProfileEnforcement', 'approvalRules'];
const assertOwnerTerminal = (what: string) => {
  if (insideAgentSession()) throw new SettingsCliError('SETTINGS_OWNER_REQUIRED', `${what}只能由安装管理员在宿主机终端或 Web 修改，Agent 会话里不能改。`);
};

// 群设置分四处保存：群绑定、群协作、接话分工、外部群与规则选择；一条 set 命令按键分发。
const bindingFields = {
  state: ['staged', 'disabled', 'needs_review', 'archived'], oncall: 'boolean',
  agentOverride: 'override', workspaceOverride: 'override', modelOverride: 'override', reasoningOverride: 'override',
  routingOverride: 'json', accessOverride: 'json', groupToolsOverride: 'json', presentationOverride: 'json'
} satisfies Record<keyof GroupConfigPatch, FieldKind>;
export const groupBindingFields = {
  ...bindingFields, rolePolicyOverride: 'override', reviewReasons: 'list'
} satisfies Record<Exclude<keyof UpdateGroupBindingInput, 'expectedRevision'>, FieldKind>;
const { state: _state, ...groupBindingCreateFields } = groupBindingFields;
export { groupBindingCreateFields };
const collaborationFields = {
  participation: collaborationParticipationModes, inheritParticipation: 'boolean', instructions: 'string', notificationsPaused: 'boolean',
  maxProactivePerHour: 'integer', maxDecisionsPerHour: 'integer', retentionDays: 'integer', policyVersion: 'string'
} satisfies Record<Exclude<keyof UpdateCollaborationSettingsInput, 'expectedRevision'>, FieldKind>;
type DutyPatch = Parameters<NonNullable<CollaborationRouteOptions['updateDuty']>>[1];
// scenarios 的参数由服务端按场景包声明校验，这里只保证顶层键齐全。
const dutyFields = { responder: ['self', 'null'], scenarios: 'json' } satisfies Record<Exclude<keyof DutyPatch, 'expectedRevision'>, FieldKind>;
const optionFields = { externalAccess: ['inherit', ...externalGroupAccessModes], colleagueInput: ['inherit', ...colleagueInputModes], shareConclusions: ['inherit', ...conclusionSharingModes], teamMemory: ['inherit', ...teamMemoryModes], ruleChoices: 'json' } satisfies Record<keyof UpdateLarkGroupOptions, FieldKind>;
export const groupFields = { ...bindingFields, roleChanges: 'json', ...collaborationFields, ...dutyFields, ...optionFields } satisfies Record<string, FieldKind>;
/** 待办巡检；responsible 直接写 open_id。 */
export const followupFields = { enabled: 'boolean', source: 'string', responsible: 'string', weekday: 'integer', time: 'string', checks: 'list', staleDays: 'integer', signalWindowDays: 'integer', signalCount: 'integer', signalDays: 'integer', ignoreLimit: 'integer', owners: 'json' } satisfies Record<keyof FollowupPatrolSettings, FieldKind>;
/** 旧的 alarm=<JSON>（平铺的告警订阅）保留一个版本，转成 scenarios.alarm；不列在键表里。 */
const legacyDutyFields = { alarm: 'json' } satisfies Record<string, FieldKind>;
const legacyAlarmParams = ['sources', 'levels', 'dedupeHours', 'maxPerHour'];

/** 把旧格式的 alarm 并进 scenarios；requesterId、packVersion 等其余键原样带上，由服务端拒绝。 */
function scenariosWithLegacyAlarm(scenarios: unknown, alarm: unknown): Record<string, unknown> {
  const invalid = (message: string): never => { throw new SettingsCliError('SETTINGS_VALUE_INVALID', message); };
  const base = scenarios === undefined ? {} : isRecord(scenarios) ? scenarios : invalid('scenarios expects a JSON object keyed by pack id');
  if (Object.hasOwn(base, 'alarm')) throw new SettingsCliError('SETTINGS_KEYS_CONFLICT', 'alarm= and scenarios.alarm change the same pack; keep only scenarios={"alarm":...}');
  if (alarm === null) return { ...base, alarm: null };
  const legacy = isRecord(alarm) ? alarm : invalid('alarm expects a JSON object or null');
  const params = Object.fromEntries(Object.entries(legacy).filter(([key]) => legacyAlarmParams.includes(key)));
  const other = Object.fromEntries(Object.entries(legacy).filter(([key]) => !legacyAlarmParams.includes(key)));
  return { ...base, alarm: { ...other, params } };
}

const describeKind = (kind: FieldKind) => typeof kind !== 'string' ? kind.join('|') : {
  boolean: 'true|false', integer: 'integer', 'integer|null': 'integer|null', string: 'text', 'string|null': 'text|null',
  list: 'a,b,c|JSON array', users: 'JSON array of {"openId":"ou_...","name":"..."}', json: 'JSON', override: 'inherit|clear|<value>|JSON'
}[kind];

export const fieldsHelp = (fields: Record<string, FieldKind>) =>
  `\nKeys:\n${Object.entries(fields).map(([key, kind]) => `  ${key}=<${describeKind(kind)}>`).join('\n')}\n`;

function parseValue(key: string, raw: string, kind: FieldKind): unknown {
  const invalid = () => new SettingsCliError('SETTINGS_VALUE_INVALID', `${key} expects ${describeKind(kind)}`);
  const json = () => { try { return JSON.parse(raw) as unknown; } catch { throw invalid(); } };
  if (typeof kind !== 'string') { if (kind.includes(raw)) return raw === 'null' || (key === 'groupReplyMode' && raw === 'auto') ? null : raw; throw invalid(); }
  if (kind === 'boolean') { if (raw === 'true' || raw === 'false') return raw === 'true'; throw invalid(); }
  if (kind === 'integer' || kind === 'integer|null') {
    if (kind === 'integer|null' && raw === 'null') return null;
    if (/^-?\d+$/.test(raw)) return Number(raw);
    throw invalid();
  }
  if (kind === 'string') return raw;
  if (kind === 'string|null') return raw === 'null' ? null : raw;
  // 服务端会静默丢掉格式不对的名单条目，名单变空就等于不限制，所以这里先拦住。
  if (kind === 'list') {
    const list = raw.trim().startsWith('[') ? json() : raw.split(',').map(item => item.trim()).filter(Boolean);
    if (Array.isArray(list) && list.every(item => typeof item === 'string')) return list;
    throw invalid();
  }
  if (kind === 'users') {
    const users = json();
    if (Array.isArray(users) && users.every(user => user && typeof user === 'object' && typeof user.openId === 'string' && user.openId.trim().startsWith('ou_') && (user.name === undefined || typeof user.name === 'string'))) return users;
    throw invalid();
  }
  if (kind === 'override') return raw.trim().startsWith('{') ? json() : raw === 'inherit' || raw === 'clear' ? { mode: raw } : { mode: 'set', value: raw };
  return json();
}

export function parsePairs(pairs: string[], fields: Record<string, FieldKind>, help: string) {
  const values: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const key = at > 0 ? pair.slice(0, at) : pair;
    if (!Object.hasOwn(fields, key)) throw new SettingsCliError('SETTINGS_KEY_UNKNOWN', `Unknown setting "${key}"; valid keys are listed by \`${help}\``);
    if (at < 0) throw new SettingsCliError('SETTINGS_VALUE_REQUIRED', `Write ${key}=<value>`);
    if (Object.hasOwn(values, key)) throw new SettingsCliError('SETTINGS_KEY_DUPLICATE', `${key} is given more than once`);
    values[key] = parseValue(key, pair.slice(at + 1), fields[key]!);
  }
  return values;
}

const pick = (values: Record<string, unknown>, fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).filter(([key]) => Object.hasOwn(fields, key)));

type Request = (method: string, endpoint: string, body?: unknown) => Promise<any>;
type PublicBot = { appId: string; revision?: number } & Record<string, unknown>;

function runtimeRequest(input: SettingsCliInput, dependencies: LocalRuntimeRequestDependencies): Request {
  if (input.instance !== undefined && !/^[a-z0-9-]+$/.test(input.instance)) throw new SettingsCliError('SETTINGS_INSTANCE_INVALID', 'Instance ids contain only a-z, 0-9 and -; see `dutydeck settings instances`');
  return (method, endpoint, body) => executeLocalRuntimeRequest({
    url: input.url,
    database: input.database,
    method,
    endpoint: input.instance ? endpoint.replace(/^\/api\//, `/api/instances/${input.instance}/`) : endpoint,
    body,
    errorSpec: {
      databaseRequired: 'SETTINGS_DATABASE_REQUIRED',
      daemonUnavailable: 'SETTINGS_DAEMON_UNAVAILABLE',
      localRuntimeRequired: 'SETTINGS_LOCAL_RUNTIME_REQUIRED',
      requestFailed: 'SETTINGS_REQUEST_FAILED',
      requestFailedMessage: (status, message) => message ?? `Settings request failed with HTTP ${status}`
    },
    createError: (code, message) => new SettingsCliError(code, message)
  }, dependencies);
}

const required = (value: string | undefined, name: string) => {
  if (!value?.trim()) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', `${name} is required`);
  return value.trim();
};
const path = encodeURIComponent;
const agentSettingsPath = (input: SettingsCliInput) => input.appId !== undefined
  ? `/api/lark/bots/${path(required(input.appId, 'App ID'))}/agents/${path(required(input.agentId, 'Agent ID'))}/model-settings`
  : `/api/agents/${path(required(input.agentId, 'Agent ID'))}/model-settings`;
const botAdminsPath = (input: SettingsCliInput) => `/api/lark/bots/${path(required(input.appId, 'App ID'))}/admins`;
const agentConfigPath = (input: SettingsCliInput) => `/api/agents/${path(required(input.agentId, 'Agent ID'))}/config`;

async function findBot(request: Request, appId: string) {
  const config = await request('GET', '/api/lark/config') as { bots?: PublicBot[] };
  const bot = config.bots?.find(item => item.appId === appId);
  if (!bot) throw new SettingsCliError('SETTINGS_BOT_NOT_FOUND', `Bot ${appId} is not configured on this runtime; see \`dutydeck settings bot list\``);
  return bot;
}

async function channelBots(request: Request): Promise<PublicChannelBotFoundation[]> {
  const matrix = await request('GET', '/api/foundation/group-matrix') as { bots: Array<{ bot: PublicChannelBotFoundation }> };
  return matrix.bots.map(entry => entry.bot);
}

async function findChannelBot(request: Request, id: string) {
  const bot = (await channelBots(request)).find(bot => bot.id === id);
  if (!bot) throw new SettingsCliError('SETTINGS_CHANNEL_BOT_NOT_FOUND', `Channel bot ${id} is not configured; see \`dutydeck settings channel-bot list\``);
  return bot;
}

async function groupBindings(request: Request, channelBotId?: string): Promise<GroupBinding[]> {
  const matrix = await request('GET', '/api/foundation/group-matrix') as { bots: Array<{ bot: PublicChannelBotFoundation; cells: Array<{ desiredPolicy?: GroupBinding }> }> };
  return matrix.bots.filter(entry => !channelBotId || entry.bot.id === channelBotId).flatMap(entry => entry.cells.flatMap(cell => cell.desiredPolicy ? [cell.desiredPolicy] : []));
}

async function findGroupBinding(request: Request, id: string) {
  const binding = (await groupBindings(request)).find(binding => binding.id === id);
  if (!binding) throw new SettingsCliError('SETTINGS_GROUP_BINDING_NOT_FOUND', `Group binding ${id} is unknown; see \`dutydeck settings group-binding list\``);
  return binding;
}

function expectedRevision(input: SettingsCliInput): number | undefined {
  if (input.expectedRevision === undefined) return undefined;
  const revision = Number(input.expectedRevision);
  if (!/^\d+$/.test(input.expectedRevision) || !Number.isSafeInteger(revision) || revision < 1) throw new SettingsCliError('SETTINGS_VALUE_INVALID', 'Expected revision must be a positive integer');
  return revision;
}

function larkStageOnly(fields: Record<string, unknown>, what: string) {
  const others = Object.keys(fields).filter(key => !larkStageFields.includes(key));
  if (others.length) throw new SettingsCliError('SETTINGS_KEYS_CONFLICT', `Set ${others.join(', ')} with a separate \`bot set\`; ${what} only takes ${larkStageFields.join(', ')}`);
  return fields;
}

async function saveBot(request: Request, body: Record<string, unknown>, appId: string) {
  const saved = await request('PUT', '/api/lark/config', body) as { bots: PublicBot[] };
  return { bot: saved.bots.find(item => item.appId === appId) };
}

async function findGroup(request: Request, chatId: string, appId?: string): Promise<{ group: ManagedGroup; bot: ManagedGroupBot }> {
  const { groups } = await request('GET', '/api/lark/management/groups') as { groups: ManagedGroup[] };
  // 没有租户标识时同一个群按 Bot 分成多条，要合起来找。
  const entries = groups.filter(item => item.chatId === chatId);
  if (!entries.length) throw new SettingsCliError('SETTINGS_GROUP_NOT_FOUND', `Group ${chatId} is unknown here; run \`dutydeck settings group sync <app-id>\` first`);
  const bots = entries.flatMap(item => item.bots);
  const bot = appId ? bots.find(item => item.appId === appId) : bots.length === 1 ? bots[0] : undefined;
  if (bot) return { group: entries[0]!, bot };
  if (appId) throw new SettingsCliError('SETTINGS_GROUP_BOT_NOT_FOUND', `Bot ${appId} is not in group ${chatId}`);
  throw new SettingsCliError('SETTINGS_APP_REQUIRED', `Group ${chatId} has several bots; pass --app ${bots.map(item => item.appId).join('|')}`);
}

const collaborationPath = (appId: string, chatId: string) => `/api/lark/groups/${path(appId)}/${path(chatId)}/collaboration`;

async function showGroup(request: Request, chatId: string, appId?: string) {
  const { group, bot } = await findGroup(request, chatId, appId);
  // scenarios 是对本机器人适用的场景包：参数说明、本群绑定、是否过期。旧版实例不返回。
  const overview = await (request('GET', collaborationPath(bot.appId, chatId)) as Promise<{ snapshot: { settings: unknown }; duty?: unknown; scenarios?: unknown[]; groupStatus?: GroupScopeStatus }>)
    // 没有绑定的群没有协作设置可看；外部群默认不建绑定，仍要能看到它是不是外部群。
    .catch(error => { if (bot.binding || !(error instanceof SettingsCliError) || error.code !== 'COLLABORATION_FORBIDDEN') throw error; });
  // groupStatus：是不是外部群、命中哪条群名规则、每一项的值取自本群、规则还是机器人。
  const groupStatus = overview?.groupStatus ?? (bot.external && { external: bot.external, ...(bot.rule ? { rule: bot.rule } : {}) });
  return { group: { chatId: group.chatId, name: group.name }, bot, ...(groupStatus ? { groupStatus } : {}),
    ...(overview ? { collaboration: { settings: overview.snapshot.settings, duty: overview.duty, scenarios: overview.scenarios } } : {}) };
}

const followupPath = (appId: string, chatId: string) => `/api/lark/groups/${path(appId)}/${path(chatId)}/followup-patrol`;
async function setFollowup(request: Request, input: SettingsCliInput) {
  const chatId = required(input.chatId, 'Chat ID');
  const { responsible, ...values } = parsePairs(input.pairs ?? [], followupFields, 'dutydeck settings followup set --help');
  if (responsible === undefined && !Object.keys(values).length) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'Pass at least one key=value');
  const { bot } = await findGroup(request, chatId, input.appId);
  const { patrol } = await request('GET', followupPath(bot.appId, chatId)) as { patrol: FollowupPatrolView };
  const current = patrol.settings;
  if (responsible === undefined && !current) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'A new patrol needs responsible=<open_id>: the administrator who gets the preview and starts it');
  return request('PUT', followupPath(bot.appId, chatId), { expectedRevision: expectedRevision(input) ?? patrol.revision,
    settings: { ...current, ...values, responsible: responsible === undefined || responsible === current?.responsible.openId ? current!.responsible : { openId: responsible } } });
}

async function setGroup(request: Request, input: SettingsCliInput) {
  const chatId = required(input.chatId, 'Chat ID');
  if (!input.pairs?.length) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'Pass at least one key=value');
  const values = parsePairs(input.pairs, { ...groupFields, ...legacyDutyFields }, 'dutydeck settings group set --help');
  const { roleChanges, ...patch } = pick(values, { ...bindingFields, roleChanges: true });
  const settings = pick(values, collaborationFields);
  const duty = pick(values, dutyFields);
  const options = pick(values, optionFields);
  const warnings: string[] = [];
  if (Object.hasOwn(values, 'alarm')) {
    duty.scenarios = scenariosWithLegacyAlarm(duty.scenarios, values.alarm);
    warnings.push('alarm= is deprecated and will be removed; use scenarios={"alarm":{"enabled":...,"params":{...}}}');
  }
  const { bot } = await findGroup(request, chatId, input.appId);
  const applied: string[] = [];
  try {
    // 先放开或关闭外部群、先定用不用规则，再存其余设置。
    if (Object.keys(options).length) {
      await request('PATCH', `/api/lark/bots/${path(bot.appId)}/groups/${path(chatId)}/options`, options);
      applied.push('options');
    }
    const collaborates = Object.keys(settings).length > 0 || Object.keys(duty).length > 0;
    // 群协作和接话要求群已有绑定；还没有时先按机器人默认值建一个，与在 dashboard 保存群配置相同。
    if (Object.keys(patch).length || roleChanges !== undefined || !bot.binding && collaborates) {
      await request('PUT', `/api/lark/bots/${path(bot.appId)}/groups/${path(chatId)}`, { expectedRevision: bot.binding?.revision ?? 0, patch, ...(roleChanges !== undefined ? { roleChanges } : {}) });
      applied.push('binding');
    }
    if (collaborates) {
      const base = collaborationPath(bot.appId, chatId);
      const overview = await request('GET', base) as { snapshot: { settings: { revision: number } }; duty?: { revision: number } };
      if (Object.keys(settings).length) {
        await request('PATCH', `${base}/settings`, { expectedRevision: overview.snapshot.settings.revision, ...settings });
        applied.push('collaboration');
      }
      if (Object.keys(duty).length) {
        await request('PATCH', `${base}/duty`, { expectedRevision: overview.duty?.revision ?? 0, ...duty });
        applied.push('duty');
      }
    }
  } catch (error) {
    if (applied.length && error instanceof SettingsCliError) throw new SettingsCliError(error.code, `${error.message} (already saved: ${applied.join(', ')})`);
    throw error;
  }
  return { applied, ...(warnings.length ? { warnings } : {}), ...await showGroup(request, chatId, bot.appId) };
}

function capTarget(input: SettingsCliInput): Record<string, string> {
  const appId = required(input.appId, '--app');
  if (input.chatId !== undefined && input.userId !== undefined) throw new SettingsCliError('SETTINGS_ARGUMENT_CONFLICT', '--chat and --user cannot be used together');
  // 给了参数但值为空（脚本没取到 ID）时报错，不能当成没给而改到整个机器人。
  if (input.userId !== undefined) return { scope: 'user', appId, actorId: required(input.userId, '--user') };
  if (input.chatId !== undefined) return { scope: 'group', appId, chatId: required(input.chatId, '--chat') };
  return { scope: 'bot', appId };
}

/** 没给的指标保持原值，`none` 清除这一项。 */
function capLimits(input: SettingsCliInput): Record<string, number | null> {
  const fields = [['monthlyCostUsd', input.amount, 'Monthly cap must be a number of US dollars'], ['monthlyTokens', input.tokens, '--tokens must be a whole number of tokens'], ['monthlyTasks', input.tasks, '--tasks must be a whole number of tasks']] as const;
  const limits: Record<string, number | null> = {};
  for (const [name, value, message] of fields) {
    if (value === undefined) continue;
    const parsed = value === 'none' ? null : Number(value);
    if (!value.trim() || parsed !== null && (!Number.isFinite(parsed) || name !== 'monthlyCostUsd' && !Number.isInteger(parsed))) throw new SettingsCliError('SETTINGS_VALUE_INVALID', message);
    limits[name] = parsed;
  }
  if (!Object.keys(limits).length) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'Give at least one of <monthly-usd>, --tokens or --tasks');
  return limits;
}

export async function runSettingsCli(action: SettingsAction, input: SettingsCliInput, dependencies: LocalRuntimeRequestDependencies = {}): Promise<Record<string, unknown>> {
  const request = runtimeRequest(input, dependencies);
  switch (action) {
    case 'configuration-explain': {
      if (input.attemptId && !input.taskId) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', '--attempt requires --task');
      const query = new URLSearchParams({ ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.attemptId ? { attemptId: input.attemptId } : {}) });
      return request('GET', `/api/sessions/${path(required(input.sessionId, '--session'))}/configuration${query.size ? `?${query}` : ''}`);
    }
    case 'plugin-binding-list': return request('GET', '/api/plugin-bindings');
    case 'plugin-binding-explain': return request('POST', '/api/plugin-bindings/explain', { plugin: required(input.pluginName, 'Package'), botAppId: input.appId, chatId: input.chatId, cwd: input.workspaceRoot });
    case 'plugin-binding-set': {
      const plugin = required(input.pluginName, 'Package');
      const values = parsePairs(input.pairs ?? [], pluginBindingFields, 'dutydeck settings plugin-binding set --help');
      const lookup = input.workspaceRoot ? `?${new URLSearchParams({ plugin, workspaceRoot: input.workspaceRoot })}` : '';
      const list = await request('GET', `/api/plugin-bindings${lookup}`) as { bindings: Array<SavePluginBinding & { revision: number }>; selected?: SavePluginBinding & { revision: number } | null };
      const current = input.workspaceRoot ? list.selected : list.bindings.find(binding => binding.plugin === plugin && binding.botAppId === input.appId && binding.chatId === input.chatId && binding.workspaceRoot === undefined);
      const credentials = 'credentials' in values ? values.credentials ?? undefined : current?.credentials;
      // 用谁的身份访问外部系统只能由安装管理员决定。
      if (credentials || current?.credentials) assertOwnerTerminal('外部系统身份和代写范围');
      return request('PUT', '/api/plugin-bindings', { plugin, botAppId: input.appId, chatId: input.chatId, workspaceRoot: current?.workspaceRoot ?? input.workspaceRoot, enabled: current?.enabled ?? true, config: current?.config ?? {}, secrets: current?.secrets ?? {}, skills: current?.skills ?? [], ...values, credentials, expectedRevision: expectedRevision(input) ?? current?.revision ?? 0 });
    }
    case 'instances': return request('GET', '/api/instances');
    case 'agents': return { agents: await request('GET', '/api/agents') };
    case 'agent-show': {
      const settings = await request('GET', agentSettingsPath(input)) as Record<string, unknown>;
      if (input.appId) return settings;
      const agents = await request('GET', '/api/agents') as Array<{ id: string; protocol?: string; codexProfile?: string }>;
      const agent = agents.find(item => item.id === required(input.agentId, 'Agent ID'));
      if (!agent || !supportsCodexProfiles(agent)) return settings;
      const config = await request('GET', agentConfigPath(input)) as Record<string, unknown>;
      return { ...settings, ...(typeof config.codexProfile === 'string' && config.codexProfile ? { codexProfile: config.codexProfile } : {}) };
    }
    case 'agent-set': {
      const pairs = input.pairs ?? [];
      const configNames = new Set(Object.keys(agentConfigFields));
      const configPairs = pairs.filter(pair => configNames.has(pair.slice(0, pair.indexOf('='))));
      const modelPairs = pairs.filter(pair => !configNames.has(pair.slice(0, pair.indexOf('='))));
      if (input.appId !== undefined && configPairs.length) throw new SettingsCliError('SETTINGS_KEYS_CONFLICT', 'codexProfile= is shared Agent configuration and cannot be combined with --app');
      const configValues = parsePairs(configPairs, agentConfigFields, 'dutydeck settings agent set --help');
      const values = parsePairs(modelPairs, agentFields, 'dutydeck settings agent set --help');
      if (!Object.keys(values).length && !Object.keys(configValues).length && input.apiKey === undefined) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'Pass at least one key=value or --api-key-fd');
      const result: Record<string, unknown> = {};
      if (Object.keys(configValues).length) result.agent = await request('PATCH', agentConfigPath(input), configValues);
      if (Object.keys(values).length || input.apiKey !== undefined) result.settings = await request('PUT', agentSettingsPath(input), { ...values, ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}) });
      if (result.agent && result.settings) return result;
      return (result.agent ?? result.settings) as Record<string, unknown>;
    }
    case 'channel-bot-list': return { bots: await channelBots(request) };
    case 'channel-bot-show': return { bot: await findChannelBot(request, required(input.channelBotId, 'Channel bot ID')) };
    case 'channel-bot-set': {
      const id = required(input.channelBotId, 'Channel bot ID');
      const fields = parsePairs(input.pairs ?? [], channelBotFields, 'dutydeck settings channel-bot set --help');
      if (!Object.keys(fields).length) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'Pass at least one key=value');
      const revision = expectedRevision(input);
      const bot = await findChannelBot(request, id);
      return { bot: await request('PATCH', `/api/foundation/channel-bots/${path(id)}`, { expectedRevision: revision ?? bot.revision, ...fields }) };
    }
    case 'group-binding-list': return { bindings: await groupBindings(request, input.channelBotId) };
    case 'group-binding-show': return { binding: await findGroupBinding(request, required(input.groupBindingId, 'Group binding ID')) };
    case 'group-binding-add': {
      const id = required(input.groupBindingId, 'Group binding ID');
      const channelBotId = required(input.channelBotId, '--bot');
      const externalChatId = required(input.chatId, '--chat');
      const fields = parsePairs(input.pairs ?? [], groupBindingCreateFields, 'dutydeck settings group-binding add --help');
      return { binding: await request('POST', '/api/foundation/group-bindings', { id, channelBotId, externalChatId, ...fields }) };
    }
    case 'group-binding-set': {
      const id = required(input.groupBindingId, 'Group binding ID');
      const fields = parsePairs(input.pairs ?? [], groupBindingFields, 'dutydeck settings group-binding set --help');
      if (!Object.keys(fields).length) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'Pass at least one key=value');
      const revision = expectedRevision(input);
      const binding = await findGroupBinding(request, id);
      return { binding: await request('PATCH', `/api/foundation/group-bindings/${path(id)}`, { expectedRevision: revision ?? binding.revision, ...fields }) };
    }
    case 'bot-list': {
      const config = await request('GET', '/api/lark/config') as { bots: PublicBot[]; listeningDisabled?: boolean };
      return {
        listeningDisabled: config.listeningDisabled === true,
        bots: config.bots.map(({ appId, name, displayName, revision, listening, activeListening, defaultAgentId }) => ({ appId, name, displayName, revision, listening, activeListening, defaultAgentId }))
      };
    }
    case 'bot-prompt-history': {
      const result = await request('GET', `/api/lark/bots/${path(required(input.appId, 'App ID'))}/prompt-versions`);
      return { ...result, versions: result.versions.map((item: any) => ({ ...item, sha256: item.sha256.slice(0, 8) })) };
    }
    case 'bot-prompt-show':
    case 'bot-prompt-diff':
    case 'bot-prompt-rollback': {
      const appId = required(input.appId, 'App ID');
      const parseVersion = (value: string | undefined) => {
        if (!value || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new SettingsCliError('SETTINGS_VALUE_INVALID', '版本号必须是正整数。');
        return value;
      };
      const version = parseVersion(input.version);
      const base = `/api/lark/bots/${path(appId)}/prompt-versions`;
      if (action === 'bot-prompt-show') return request('GET', `${base}/${version}`);
      if (action === 'bot-prompt-diff') return request('GET', `${base}/diff?a=${version}&b=${parseVersion(input.compareVersion)}`);
      const bot = await findBot(request, appId);
      return request('POST', `${base}/${version}/rollback`, { expectedRevision: bot.revision ?? 1 });
    }
    case 'bot-show': return { bot: await findBot(request, required(input.appId, 'App ID')) };
    case 'bot-add': {
      const appId = required(input.appId, 'App ID');
      if (!input.appSecret) throw new SettingsCliError('SETTINGS_APP_SECRET_REQUIRED', 'Pass the App Secret with --app-secret-fd');
      const fields = larkStageOnly(parsePairs(input.pairs ?? [], botFields, 'dutydeck settings bot set --help'), 'bot add');
      return saveBot(request, { stage: 'lark', expectedRevision: 0, ...fields, appId, appSecret: input.appSecret }, appId);
    }
    case 'bot-set': {
      const appId = required(input.appId, 'App ID');
      if (!input.pairs?.length && !input.appSecret) throw new SettingsCliError('SETTINGS_ARGUMENT_REQUIRED', 'Pass at least one key=value or --app-secret-fd');
      const fields = parsePairs((input.pairs ?? []).map(pair => pair === 'cardLinks=' || pair === 'approvalRules=' ? `${pair}[]` : pair), botFields, 'dutydeck settings bot set --help');
      if (boundaryFields.some(key => key in fields)) assertOwnerTerminal('权限档案和确认规则');
      const larkStage = input.appSecret !== undefined || larkStageFields.some(key => key in fields);
      if (larkStage) larkStageOnly(fields, 'a brand, App Secret or member list change');
      const bot = await findBot(request, appId);
      return saveBot(request, { ...(fields.preInjectPrompt !== undefined ? { promptSource: 'cli' as const } : {}), stage: larkStage ? 'lark' : 'agent', originalAppId: appId, expectedRevision: bot.revision ?? 1, ...fields, ...(input.appSecret ? { appSecret: input.appSecret } : {}) }, appId);
    }
    case 'bot-remove': {
      const appId = required(input.appId, 'App ID');
      if (!input.yes) throw new SettingsCliError('SETTINGS_CONFIRMATION_REQUIRED', `Removing ${appId} deletes its saved credentials and settings; pass --yes to confirm`);
      await findBot(request, appId);
      const saved = await request('DELETE', `/api/lark/config/${path(appId)}`) as { bots: PublicBot[] };
      return { removed: appId, bots: saved.bots.map(bot => bot.appId) };
    }
    case 'bot-admin-list': return request('GET', botAdminsPath(input));
    case 'bot-admin-add':
    case 'bot-admin-remove': {
      assertOwnerTerminal('机器人管理员');
      const user = required(input.user, action === 'bot-admin-add' ? 'open_id or email' : 'open_id');
      if (action === 'bot-admin-add') return request('POST', botAdminsPath(input), { user, ...(input.highRisk ? { highRisk: true } : {}) });
      const { admins } = await request('GET', botAdminsPath(input)) as BotAdminList;
      const admin = admins.find(item => item.openId === user || item.principalId === user);
      if (!admin) throw new SettingsCliError('SETTINGS_BOT_ADMIN_NOT_FOUND', `${user} is not an administrator of this bot; see \`dutydeck settings bot admin list ${input.appId}\``);
      return { removed: user, ...await request('DELETE', `${botAdminsPath(input)}/${path(admin.principalId)}?expectedRevision=${admin.revision}`) };
    }
    case 'bot-install-hook': {
      const appId = required(input.appId, 'App ID');
      const bot = await findBot(request, appId);
      const draft = input.prepare || input.pairs?.length ? parsePairs(input.pairs ?? [], { workspace: 'string', defaultAgentId: 'string', fallbackAgentId: 'string', defaultAgentWeights: 'json' }, 'dutydeck settings bot install-hook --help') : undefined;
      return request('POST', '/api/lark/hooks/install', { appId, expectedRevision: bot.revision ?? 1, ...(input.pattern !== undefined ? { highRiskPattern: input.pattern } : {}), ...(draft ? { draft } : {}) });
    }
    case 'group-list': {
      const { groups } = await request('GET', '/api/lark/management/groups') as { groups: ManagedGroup[] };
      return {
        groups: groups.filter(group => !input.appId || group.bots.some(bot => bot.appId === input.appId)).map(group => ({
          chatId: group.chatId,
          name: group.name,
          bots: group.bots.map(bot => ({ appId: bot.appId, membership: bot.membership, validity: bot.validity, state: bot.binding?.state, oncall: bot.binding?.oncall, revision: bot.binding?.revision }))
        }))
      };
    }
    case 'group-show': return showGroup(request, required(input.chatId, 'Chat ID'), input.appId);
    case 'group-preview': {
      const id = required(input.scenarioId, 'Scenario ID');
      const params = input.scenarioParams === undefined ? undefined : parseValue('--params', input.scenarioParams, 'json');
      const limit = input.limit === undefined ? undefined : parseValue('--limit', input.limit, 'integer');
      if (params !== undefined && !isRecord(params)) throw new SettingsCliError('SETTINGS_VALUE_INVALID', '--params expects a JSON object');
      const chatId = required(input.chatId, 'Chat ID');
      const { bot } = await findGroup(request, chatId, input.appId);
      return request('POST', `${collaborationPath(bot.appId, chatId)}/scenarios/${path(id)}/preview`, { params, limit });
    }
    case 'group-set': return setGroup(request, input);
    case 'group-members': {
      const chatId = required(input.chatId, 'Chat ID');
      const { bot } = await findGroup(request, chatId, input.appId);
      return request('GET', `/api/lark/bots/${path(bot.appId)}/groups/${path(chatId)}/members${input.pageToken ? `?pageToken=${path(input.pageToken)}` : ''}`);
    }
    case 'group-sync': return request('POST', `/api/lark/bots/${path(required(input.appId, 'App ID'))}/sync-groups`, {});
    case 'group-rules': {
      const bot = await findBot(request, required(input.appId, 'App ID'));
      // confirmation 是负责人确认到哪一步，matched 是此刻实际由这条规则管的群。
      const { rules, scenarios } = await request('GET', `/api/lark/bots/${path(bot.appId)}/group-rules`) as GroupRulesOverview;
      return { externalGroupAccess: bot.externalGroupAccess ?? 'deny', rules: (bot.groupRules as LarkGroupRule[] | undefined ?? []).map(rule => ({ ...rule, ...rules.find(item => item.id === rule.id) })), scenarios };
    }
    case 'group-rule-preview': return request('POST', `/api/lark/bots/${path(required(input.appId, 'App ID'))}/group-rules/preview`, { match: required(input.pattern, 'Pattern') });
    case 'group-rule-confirm': return request('POST', `/api/lark/bots/${path(required(input.appId, 'App ID'))}/group-rules/${path(required(input.ruleId, 'Rule ID'))}/confirmation`, {});
    case 'followup-show': case 'followup-preview': {
      const chatId = required(input.chatId, 'Chat ID');
      const { bot } = await findGroup(request, chatId, input.appId);
      return action === 'followup-show' ? request('GET', followupPath(bot.appId, chatId)) : request('POST', `${followupPath(bot.appId, chatId)}/preview`, {});
    }
    case 'followup-set': return setFollowup(request, input);
    case 'usage-show': return request('GET', '/api/usage/summary');
    case 'usage-set-cap': return { cap: await request('PUT', '/api/usage/caps', { ...capTarget(input), ...capLimits(input) }) };
    case 'usage-remove-cap': return request('DELETE', `/api/usage/caps?${new URLSearchParams(capTarget(input))}`);
    case 'approval-rule-list': {
      const query = new URLSearchParams({ ...(input.appId ? { app: input.appId } : {}), ...(input.workspace ? { workspace: resolve(input.workspace) } : {}) }).toString();
      return request('GET', `/api/workspace-approval-rules${query ? `?${query}` : ''}`);
    }
    case 'approval-rule-remove': return request('DELETE', `/api/workspace-approval-rules/${path(required(input.ruleId, 'Rule ID'))}`);
    case 'role-profile-list': return request('GET', '/api/role-profiles');
    case 'role-profile-set': {
      assertOwnerTerminal('权限档案');
      const id = required(input.profileId, 'Profile ID');
      const { tools, ...fields } = parsePairs(input.pairs ?? [], roleProfileFields, 'dutydeck settings role-profiles set --help') as { tools?: string[] } & Record<string, unknown>;
      const unknown = tools?.filter(tool => !(profileTools as readonly string[]).includes(tool)) ?? [];
      if (unknown.length) throw new SettingsCliError('SETTINGS_VALUE_INVALID', `Unknown tool category ${unknown.join(', ')}; use ${profileTools.join(', ')}`);
      const { profiles } = await request('GET', '/api/role-profiles') as { profiles: Array<StoredRoleProfile & { usage?: unknown }> };
      const existing = profiles.find(profile => profile.id === id);
      const { revision = 0, updatedAt: _updatedAt, usage: _usage, ...current } = existing ?? {} as Partial<StoredRoleProfile & { usage?: unknown }>;
      return request('POST', '/api/role-profiles', { expectedRevision: revision, profile: { name: id, ...current, ...fields, id,
        ...(tools ? { tools: Object.fromEntries(profileTools.map(tool => [tool, tools.includes(tool)])) } : {}) } });
    }
    case 'role-profile-remove': {
      assertOwnerTerminal('权限档案');
      const id = required(input.profileId, 'Profile ID');
      const { profiles } = await request('GET', '/api/role-profiles') as { profiles: StoredRoleProfile[] };
      const existing = profiles.find(profile => profile.id === id);
      if (!existing) throw new SettingsCliError('ROLE_PROFILE_NOT_FOUND', `没有编号为 ${id} 的权限档案。`);
      return request('DELETE', `/api/role-profiles/${path(id)}?expectedRevision=${existing.revision}`);
    }
    case 'role-profile-bind-group': {
      assertOwnerTerminal('群的权限档案');
      const profileId = required(input.profileId, 'Profile ID');
      return request('PUT', `/api/role-profiles/groups/${path(required(input.appId, 'App ID'))}/${path(required(input.chatId, 'Chat ID'))}`, { profileId: profileId === 'none' ? null : profileId });
    }
    case 'role-profile-agents': return request('GET', `/api/role-profiles/agents${input.workspace ? `?${new URLSearchParams({ workspace: resolve(input.workspace) })}` : ''}`);
  }
}
