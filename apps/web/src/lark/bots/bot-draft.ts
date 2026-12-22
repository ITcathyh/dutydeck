import { formatZhDateTime24h } from '../../lib/format-time';
import { botSettingDescriptors as fields, groupRuleStartsScenarios, resolveParticipation, type LarkGroupRule } from '@dutydeck/shared';
import { approvalRuleDraft } from './approval-rule-draft';
import { draftFromBot } from './bot-settings-form';
import type { Agent, LarkBotConfig } from '../../api';
import type { BotDraft } from '../draft-store';

export function initialDraft(bot: LarkBotConfig): BotDraft {
  return {
    ...draftFromBot(bot),
    // 记下编辑起点的版本，保存时用它做 CAS（不用刷新后的 activeBot.revision）。
    baseRevision: bot.revision,
    p2pMode: bot.p2pMode ?? fields.p2pMode.displayDefault,
    idleCompactEnabled: bot.idleCompactEnabled ?? fields.idleCompactEnabled.default,
    idleCompactHours: String(bot.idleCompactHours ?? fields.idleCompactHours.default),
    groupReplyMode: bot.groupReplyMode ?? '',
    mentionPolicy: resolveParticipation({ mentionPolicy: bot.mentionPolicy }).mentionPolicy,
    defaultGroupParticipation: bot.defaultGroupParticipation ?? fields.defaultGroupParticipation.default,
    externalGroupAccess: bot.externalGroupAccess ?? fields.externalGroupAccess.default,
    colleagueInput: bot.colleagueInput ?? fields.colleagueInput.default,
    groupRules: bot.groupRules ?? [],
    roleTitle: bot.roleTitle ?? '',
    roleScope: bot.roleScope ?? '',
    adhdMode: bot.adhdMode ?? fields.adhdMode.default,
    quotaAutoResume: bot.quotaAutoResume ?? fields.quotaAutoResume.default,
    voiceTranscription: bot.voiceTranscription ?? fields.voiceTranscription.default,
    executionMode: bot.executionMode ?? fields.executionMode.displayDefault,
    leaderAgentId: bot.leaderAgentId ?? '',
    workerAgentIds: bot.workerAgentIds ?? [],
    leaderSkill: bot.leaderSkill ?? '',
    roleProfileId: bot.roleProfileId ?? '',
    roleProfileEnforcement: bot.roleProfileEnforcement ?? fields.roleProfileEnforcement.displayDefault,
    approvalRules: (bot.approvalRules ?? []).map(approvalRuleDraft)
  };
}

/** 规则还不能保存的原因；参数取值由服务端按场景包校验。 */
export function groupRuleProblem(rule: LarkGroupRule): string | undefined {
  if (!rule.name.trim()) return '请填写规则名称。';
  if (!rule.match.trim()) return '请填写群名匹配。';
  if (groupRuleStartsScenarios(rule) && !rule.owner) return '开了场景包的规则要指定负责人。';
}
export function groupRulesProblem(rules: LarkGroupRule[]): string | undefined {
  const index = rules.findIndex(groupRuleProblem);
  return index < 0 ? undefined : `第 ${index + 1} 条群名规则：${groupRuleProblem(rules[index]!)}`;
}

export const sameGroupRules = (left: LarkGroupRule[] | undefined, right: LarkGroupRule[]) => JSON.stringify(left ?? []) === JSON.stringify(right);

export function hasDraftChanges(original: LarkBotConfig, draft: BotDraft): boolean {
  // baseRevision 不参与比较：它是元数据，不是用户改的字段。
  const base = initialDraft(original);
  const sortedIds = (ids: string[]) => [...ids].sort().join('\n');
  if (sortedIds(base.workerAgentIds) !== sortedIds(draft.workerAgentIds) || !sameGroupRules(base.groupRules, draft.groupRules)) return true;
  if (JSON.stringify(base.approvalRules) !== JSON.stringify(draft.approvalRules)) return true;
  return (Object.keys(base) as Array<keyof BotDraft>).some(
    key => key !== 'baseRevision' && key !== 'workerAgentIds' && key !== 'groupRules' && key !== 'approvalRules' && base[key] !== draft[key]
  );
}

export const maxLeaderWorkers = 8;

export function leaderUnavailableReason(agent: Agent, bot: LarkBotConfig): string | undefined {
  if (agent.protocol === 'pty') return `${agent.name} 使用旧版 PTY。请在高级设置换一个 Leader。`;
  if (agent.protocol !== 'pty-cli') return;
  const trustSettings = [
    (bot.permissionMode === 'ask' || bot.permissionMode === 'approve-reads') && '将机器人的「操作确认方式」设为完全信任',
    agent.permissionMode !== 'full-trust' && '在 Agent 配置中将该 Agent 设为完全信任'
  ].filter(Boolean);
  if (trustSettings.length) return `${agent.name} 是终端 Agent。请${trustSettings.join('，并')}，或在高级设置换一个 Leader。`;
}

export function leaderModeError(bot: LarkBotConfig, draft: BotDraft, agents: Agent[]): string | undefined {
  if (draft.executionMode !== 'layered') return;
  if (!draft.leaderAgentId) return '请在高级设置选择 Leader。首次打开时会优先使用机器人的默认 Agent。';
  const leader = agents.find(agent => agent.id === draft.leaderAgentId);
  if (!leader) return `Leader ${draft.leaderAgentId} 已不可用。请在高级设置换一个 Leader。`;
  const reason = leaderUnavailableReason(leader, bot);
  if (reason) return reason;
  if (bot.permissionMode === 'full-trust' && !bot.fullTrustConfirmed) return '请先在机器人的「操作确认方式」确认以完全信任运行。';
  if (!draft.groupToolsEnabled) return 'Leader 模式需要开启群工具。请在「权限与风险控制」允许它读取群聊内容。';
  if (!draft.workerAgentIds.length || draft.workerAgentIds.length > maxLeaderWorkers) {
    return `请在高级设置选择 1 到 ${maxLeaderWorkers} 个 Worker Agent。`;
  }
  const missingWorkers = draft.workerAgentIds.filter(id => !agents.some(agent => agent.id === id));
  if (missingWorkers.length) return `Worker ${missingWorkers.join('、')} 已不可用。请在高级设置调整名单。`;
}

export function formatMemoryTime(iso?: string): string {
  return iso ? formatZhDateTime24h(iso) : '';
}
