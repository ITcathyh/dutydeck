import { z } from 'zod';
import { participationLevels } from './collaboration.js';
import { scenarioPackIdPattern, type ScenarioPack } from './scenarios.js';

/** 外部群（含其他租户成员）里机器人是否响应；单群可另设，见 LarkGroupOptions。 */
export const externalGroupAccessModes = ['deny', 'allow'] as const;
export type ExternalGroupAccess = (typeof externalGroupAccessModes)[number];

/** 任务正在执行时，发起人以外的人在话题里说的话怎么处理：direct 照常进入任务或排队，adopt 要发起人采纳后才进入任务。 */
export const colleagueInputModes = ['direct', 'adopt'] as const;
export type ColleagueInputMode = (typeof colleagueInputModes)[number];

/** 其他群能看到本群的什么，缺省 deny：allow 只有历史结论，messages 再加上近期消息和跟进事项。外部群无论怎么设都不共享。 */
export const conclusionSharingModes = ['deny', 'allow', 'messages'] as const;
export type ConclusionSharing = (typeof conclusionSharingModes)[number];

/** 团队记忆在本群的例外，缺省跟随机器人的 teamMemoryEnabled。外部群无论怎么设都不收集也不能读。 */
export const teamMemoryModes = ['off', 'on'] as const;
export type TeamMemoryMode = (typeof teamMemoryModes)[number];

export const maxGroupRules = 50;

/**
 * 群名规则：按群名给一批群套用同一份设置。只能写下面这些字段，没有任何名单、角色或权限项：
 * 群名谁都可能改，命中规则不能让人多出权限。
 */
export const larkGroupRuleSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  name: z.string().trim().min(1).max(60),
  /** 整名匹配，不分大小写；只有 * 是通配符。 */
  match: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  /** 规则里开了场景包时必填：场景任务以这个人的名义发起，要这个人本人确认。 */
  owner: z.object({ openId: z.string().trim().regex(/^ou_/).max(128), name: z.string().trim().max(128).optional() }).strict().optional(),
  participation: z.enum(participationLevels).optional(),
  instructions: z.string().trim().min(1).max(8000).optional(),
  maxProactivePerHour: z.number().int().min(0).max(60).optional(),
  maxDecisionsPerHour: z.number().int().min(0).max(500).optional(),
  colleagueInput: z.enum(colleagueInputModes).optional(),
  shareConclusions: z.enum(conclusionSharingModes).optional(),
  teamMemory: z.enum(teamMemoryModes).optional(),
  scenarios: z.record(z.string().max(64).regex(scenarioPackIdPattern), z.object({ enabled: z.boolean(), params: z.record(z.unknown()).default({}) }).strict()).optional()
}).strict();
export type LarkGroupRule = z.infer<typeof larkGroupRuleSchema>;

export const groupRuleStartsScenarios = (rule: Pick<LarkGroupRule, 'scenarios'>) => Object.values(rule.scenarios ?? {}).some(item => item.enabled);

export const larkGroupRulesSchema = z.array(larkGroupRuleSchema).max(maxGroupRules).superRefine((rules, context) => {
  const seen = new Set<string>();
  rules.forEach((rule, index) => {
    if (seen.has(rule.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: `规则编号 ${rule.id} 重复。` });
    seen.add(rule.id);
    if (groupRuleStartsScenarios(rule) && !rule.owner) context.addIssue({ code: 'custom', path: [index, 'owner'], message: `规则「${rule.name}」开了场景包，必须指定负责人。` });
  });
});

/** 逐段贪心匹配，耗时与两个长度的乘积成正比，不会像正则那样回溯失控。 */
export function matchesGroupName(pattern: string, name: string): boolean {
  const wanted = [...pattern.trim().toLowerCase()], text = [...name.trim().toLowerCase()];
  let p = 0, t = 0, star = -1, resume = 0;
  while (t < text.length) {
    if (wanted[p] === '*') { star = p++; resume = t; }
    else if (p < wanted.length && wanted[p] === text[t]) { p++; t++; }
    else if (star >= 0) { p = star + 1; t = ++resume; }
    else return false;
  }
  while (wanted[p] === '*') p++;
  return p === wanted.length;
}

/** 规则能给出、本群的值存在群参与设置里的几项。 */
export const groupRuleSettingFields = ['participation', 'instructions', 'maxProactivePerHour', 'maxDecisionsPerHour'] as const;
/** 规则能给出的几项；colleagueInput、shareConclusions、teamMemory 的本群值存在 LarkGroupOptions，场景包按包单独算，写成 scenario:<包 id>。 */
export const groupRuleFields = [...groupRuleSettingFields, 'colleagueInput', 'shareConclusions', 'teamMemory'] as const;
export type GroupRuleField = (typeof groupRuleFields)[number] | `scenario:${string}`;
export const groupRuleFieldLabels: Record<(typeof groupRuleFields)[number], string> = {
  participation: '接话方式', instructions: '群指令', maxProactivePerHour: '每小时主动发言上限', maxDecisionsPerHour: '每小时判定上限', colleagueInput: '任务执行中同事的话', shareConclusions: '向其他群共享本群内容', teamMemory: '团队记忆'
};
const groupRuleFieldSchema = z.string().refine((key): key is GroupRuleField => Object.hasOwn(groupRuleFieldLabels, key)
  || key.startsWith('scenario:') && key.length <= 73 && scenarioPackIdPattern.test(key.slice('scenario:'.length)), '没有这一项规则设置');

/** 单群对某一项的选择：own 不用规则，rule 忽略本群自己的值、跟随规则。没记录时本群设过就用本群的，没设过才跟随规则。 */
export const groupRuleChoices = ['own', 'rule'] as const;
export type GroupRuleChoice = (typeof groupRuleChoices)[number];

/** 一个群单独的设置，与机器人配置、群绑定分开保存。 */
export const larkGroupOptionsSchema = z.object({
  externalAccess: z.enum(externalGroupAccessModes).optional(),
  colleagueInput: z.enum(colleagueInputModes).optional(),
  shareConclusions: z.enum(conclusionSharingModes).optional(),
  teamMemory: z.enum(teamMemoryModes).optional(),
  ruleChoices: z.record(groupRuleFieldSchema, z.enum(groupRuleChoices)).optional()
}).strict();
export type LarkGroupOptions = z.infer<typeof larkGroupOptionsSchema>;

/** 保存请求：externalAccess、colleagueInput 传 inherit 恢复机器人设置（或规则），shareConclusions 传 inherit 改回跟随规则、没有规则时不共享；teamMemory 传 inherit 改回跟随规则、没有规则时跟随机器人；ruleChoices 传 auto 清掉那一项的选择。 */
export const updateLarkGroupOptionsSchema = z.object({
  externalAccess: z.enum(['inherit', ...externalGroupAccessModes]).optional(),
  colleagueInput: z.enum(['inherit', ...colleagueInputModes]).optional(),
  shareConclusions: z.enum(['inherit', ...conclusionSharingModes]).optional(),
  teamMemory: z.enum(['inherit', ...teamMemoryModes]).optional(),
  ruleChoices: z.record(groupRuleFieldSchema, z.enum(['auto', ...groupRuleChoices])).optional()
}).strict().refine(input => Object.values(input).some(value => value !== undefined), { message: '至少改一项' });
export type UpdateLarkGroupOptions = z.infer<typeof updateLarkGroupOptionsSchema>;

export type GroupExternalState = 'internal' | 'external' | 'unknown';
export interface GroupExternalStatus {
  state: GroupExternalState;
  /** 本群单独的设置，没有时跟随机器人。 */
  override?: ExternalGroupAccess;
  /** 本群此刻是否因为是外部群而不响应。 */
  denied: boolean;
}

/** 某一项此刻的值来自哪里。 */
export type GroupRuleValueSource = 'group' | 'rule' | 'bot';
export interface GroupRuleFieldStatus { field: GroupRuleField; source: GroupRuleValueSource; /** 命中的规则给了这一项，本群可以选用或不用。 */ inRule?: true; choice?: GroupRuleChoice; /** 规则给了这一项但没有生效的原因。 */ note?: string }
export interface GroupRuleStatus {
  chatName?: string;
  rule?: { id: string; name: string };
  /** 为什么没有命中规则。 */
  reason?: string;
  fields: GroupRuleFieldStatus[];
}

/** 本群内容此刻能不能被其他群看到。 */
export interface GroupConclusionSharingStatus {
  /** 历史结论。 */
  shared: boolean;
  /** 近期消息和跟进事项。 */
  messages: boolean;
  /** 本群单独的设置，没有时跟随规则。 */
  override?: ConclusionSharing;
  source: GroupRuleValueSource;
}

/** 本群此刻收不收集、能不能读团队记忆。 */
export interface GroupTeamMemoryStatus {
  /** 设置是开的，而且本地记录是内部群。 */
  on: boolean;
  /** 本群单独的设置，没有时跟随规则，再跟随机器人。 */
  override?: TeamMemoryMode;
  source: GroupRuleValueSource;
}

/** 群设置页和 /status 用：是不是外部群，规则怎么落到这个群上。机器人没有规则时不带 rule。 */
export interface GroupScopeStatus {
  external: GroupExternalStatus;
  rule?: GroupRuleStatus;
  /** 任务执行中同事的话在本群此刻怎么处理；override 是本群单独的设置。旧服务端不返回。 */
  colleagueInput?: { override?: ColleagueInputMode; effective: ColleagueInputMode };
}

/** 规则里场景包的确认进度；没开场景包的规则保存后立即生效，不需要确认。 */
export type GroupRuleConfirmationState = 'not_required' | 'waiting' | 'send_failed' | 'confirmed' | 'owner_lost';
export interface GroupRuleOverview {
  id: string;
  confirmation: { state: GroupRuleConfirmationState; message: string; confirmedAt?: string };
  /** 按规则顺序，此刻实际由这条规则管的群。 */
  matched: { count: number; names: string[] };
}
/** 机器人设置页的规则列表，和规则里能用的场景包。 */
export interface GroupRulesOverview { rules: GroupRuleOverview[]; scenarios: Array<Pick<ScenarioPack, 'id' | 'title' | 'description' | 'params'>> }
/** 一个匹配式此刻会命中哪些群。外部群和还没核对过的群单独计数，它们不套规则。 */
export interface GroupRulePreview { count: number; names: string[]; total: number; external: number; unknown: number }
