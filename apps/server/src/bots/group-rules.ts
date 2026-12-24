// 群名规则怎么落到一个群上：先按群名取第一条命中的规则，再逐项比较「本群自己设的 > 规则 > 机器人默认」。
// 全是纯函数。规则内容不拷进群设置，每次读设置时现算，所以改规则、改群名后立即按新的结果生效。

import {
  collaborationSettingsSchema, type groupRuleSettingFields, matchesGroupName, participationLevelFields,
  type CollaborationSettings, type ColleagueInputMode, type GroupConclusionSharingStatus, type GroupRuleField, type GroupRuleFieldStatus, type GroupScopeStatus, type GroupTeamMemoryStatus, type LarkGroupOptions, type LarkGroupRule, type StoredLarkConfig
} from '@dutydeck/shared';
import { sha256Hex } from '../platform/hash.js';
import type { LarkChatFacts } from './group-facts.js';

export interface GroupRuleMatch { rule?: LarkGroupRule; reason?: string }

/** 命中的规则；没命中时说明原因。外部群、以及还没确认是不是外部群的群都不套规则。 */
export function matchGroupRule(config: Pick<StoredLarkConfig, 'groupRules'>, facts: LarkChatFacts | undefined): GroupRuleMatch {
  const rules = config.groupRules?.filter(rule => rule.enabled) ?? [];
  if (!rules.length) return { reason: '没有启用的群名规则。' };
  if (facts?.external) return { reason: '外部群不套用群名规则。' };
  if (!facts || facts.external === undefined) return { reason: '还没确认这个群是不是外部群，暂不套用群名规则。' };
  if (!facts.name) return { reason: '还不知道这个群的名字，暂不套用群名规则。' };
  const rule = rules.find(item => matchesGroupName(item.match, facts.name!));
  return rule ? { rule } : { reason: '群名没有命中任何规则。' };
}

const limitDefaults = {
  maxProactivePerHour: collaborationSettingsSchema.shape.maxProactivePerHour.parse(undefined),
  maxDecisionsPerHour: collaborationSettingsSchema.shape.maxDecisionsPerHour.parse(undefined)
};

/** 本群保存的设置里，这一项是不是和从没设过一样。参与强度有自己的继承标记，不靠取值判断。 */
export function groupFieldLooksUnset(field: (typeof groupRuleSettingFields)[number], raw: CollaborationSettings): boolean {
  return field === 'participation' ? false : field === 'instructions' ? !raw.instructions.trim() : raw[field] === limitDefaults[field];
}

/** 一项的值取自哪里。groupHas：本群自己设过这一项。 */
export function ruleFieldStatus(field: GroupRuleField, ruleHas: boolean, groupHas: boolean, options: LarkGroupOptions): GroupRuleFieldStatus {
  const choice = options.ruleChoices?.[field];
  const source = ruleHas && (choice === 'rule' || choice === undefined && !groupHas) ? 'rule' : groupHas ? 'group' : 'bot';
  return { field, source, ...(ruleHas ? { inRule: true as const } : {}), ...(choice ? { choice } : {}) };
}

function colleagueInputField(rule: LarkGroupRule | undefined, options: LarkGroupOptions) {
  const status = ruleFieldStatus('colleagueInput', rule?.colleagueInput !== undefined, options.colleagueInput !== undefined, options);
  return { status, value: status.source === 'rule' ? rule!.colleagueInput : status.source === 'group' ? options.colleagueInput : undefined };
}
/** 任务执行中同事的话在一个群里怎么处理：本群单独的设置，和此刻实际生效的值。 */
export function colleagueInputStatus(config: Pick<StoredLarkConfig, 'colleagueInput'>, rule: LarkGroupRule | undefined, options: LarkGroupOptions): NonNullable<GroupScopeStatus['colleagueInput']> {
  return { ...(options.colleagueInput ? { override: options.colleagueInput } : {}), effective: colleagueInputField(rule, options).value ?? config.colleagueInput ?? 'direct' };
}

/** 其他群能看到本群的什么：本群自己设的 > 规则 > 不共享。外部群和还没确认内外部的群无论怎么设都不共享。 */
export function conclusionSharing(rule: LarkGroupRule | undefined, options: LarkGroupOptions, facts: LarkChatFacts | undefined): GroupConclusionSharingStatus {
  const { source } = ruleFieldStatus('shareConclusions', rule?.shareConclusions !== undefined, options.shareConclusions !== undefined, options);
  const value = source === 'rule' ? rule!.shareConclusions : options.shareConclusions;
  const internal = facts?.external === false && !facts.p2p;
  return { shared: internal && (value === 'allow' || value === 'messages'), messages: internal && value === 'messages', source, ...(options.shareConclusions ? { override: options.shareConclusions } : {}) };
}

const teamMemoryField = (rule: LarkGroupRule | undefined, options: LarkGroupOptions) => ruleFieldStatus('teamMemory', rule?.teamMemory !== undefined, options.teamMemory !== undefined, options);
/** 团队记忆在本群开没开：本群自己设的 > 规则 > 机器人开关。外部群和还没确认内外部的群无论怎么设都不开。 */
export function teamMemoryStatus(config: Pick<StoredLarkConfig, 'teamMemoryEnabled'>, rule: LarkGroupRule | undefined, options: LarkGroupOptions, facts: LarkChatFacts | undefined): GroupTeamMemoryStatus {
  const { source } = teamMemoryField(rule, options);
  const enabled = source === 'bot' ? config.teamMemoryEnabled === true : (source === 'rule' ? rule!.teamMemory : options.teamMemory) === 'on';
  return { on: enabled && facts?.external === false && !facts.p2p, source, ...(options.teamMemory ? { override: options.teamMemory } : {}) };
}

export interface AppliedGroupRule {
  settings: CollaborationSettings;
  /** 规则给出参与强度时的唤醒方式，优先于机器人默认。 */
  mentionPolicy?: 'always' | 'topic';
  /** 任务执行中同事的话：本群或规则给出的值；都没有时跟随机器人。 */
  colleagueInput?: ColleagueInputMode;
  fields: GroupRuleFieldStatus[];
}

/**
 * 参与强度由唤醒方式和参与模式两个底层字段合成，两个里本群设过任意一个就算本群自己设了强度，不拿规则去拼另一半。
 * 两个每小时上限没有「未设置」这个状态，等于默认值时按没设过算；要固定成默认值就把这一项选成不用规则。
 */
export function applyGroupRule(raw: CollaborationSettings, rule: LarkGroupRule | undefined, options: LarkGroupOptions, mentionOverridden: boolean): AppliedGroupRule {
  const level = ruleFieldStatus('participation', rule?.participation !== undefined, !raw.inheritParticipation || mentionOverridden, options);
  const instructions = ruleFieldStatus('instructions', rule?.instructions !== undefined, !groupFieldLooksUnset('instructions', raw), options);
  const proactive = ruleFieldStatus('maxProactivePerHour', rule?.maxProactivePerHour !== undefined, !groupFieldLooksUnset('maxProactivePerHour', raw), options);
  const decisions = ruleFieldStatus('maxDecisionsPerHour', rule?.maxDecisionsPerHour !== undefined, !groupFieldLooksUnset('maxDecisionsPerHour', raw), options);
  const colleague = colleagueInputField(rule, options);
  const teamMemory = teamMemoryField(rule, options);
  const levelFields = level.source === 'rule' ? participationLevelFields(rule!.participation!) : undefined;
  return {
    settings: {
      ...raw,
      ...(levelFields ? { participation: levelFields.participation } : {}),
      // 指令换了来源就是另一版策略：判定记录和回放靠 policyVersion 区分用的是哪份指令。
      ...(instructions.source === 'rule' ? { instructions: rule!.instructions!, policyVersion: `rule-${sha256Hex(rule!.instructions!).slice(0, 16)}` } : {}),
      ...(proactive.source === 'rule' ? { maxProactivePerHour: rule!.maxProactivePerHour! } : {}),
      ...(decisions.source === 'rule' ? { maxDecisionsPerHour: rule!.maxDecisionsPerHour! } : {})
    },
    ...(levelFields ? { mentionPolicy: levelFields.mentionPolicy } : {}),
    ...(colleague.value ? { colleagueInput: colleague.value } : {}),
    // 后两项只在规则或本群给过值时列出。
    fields: [level, instructions, proactive, decisions, ruleFieldStatus('shareConclusions', rule?.shareConclusions !== undefined, options.shareConclusions !== undefined, options), ...(colleague.status.inRule || colleague.value ? [colleague.status] : []), ...(teamMemory.inRule || options.teamMemory ? [teamMemory] : [])]
  };
}

/** 规则名和匹配式由管理员填写，放进卡片前去掉会被当成格式的字符；* 要照原样显示。 */
export const plainRuleText = (text: string) => text.replace(/[<>\[\]`_~]/g, ' ').replace(/\*/g, '\\*').replace(/\s+/g, ' ').trim();
