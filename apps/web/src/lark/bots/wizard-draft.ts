import { botSettingDescriptors as fields, type AgentWeight } from '@dutydeck/shared';
import { draftFromBot, secondsFromMs, type SharedBotDraft } from './bot-settings-form';
import type { Agent, LarkAppCreationJob, LarkBotConfig } from '../../api';

export function slashCommandNotice(status: NonNullable<LarkAppCreationJob['slashCommands']>): string {
  switch (status) {
    case 'skipped_scope': return '原生斜杠命令菜单未同步：企业权限目录缺少读取或管理权限。补齐权限后重新自动配置。';
    case 'skipped_credentials': return '原生斜杠命令菜单未同步：上次同步时未找到该应用凭据。保存凭据后请重新自动配置。';
    case 'failed': return '原生斜杠命令菜单同步失败。机器人仍可使用；请重新自动配置以重试。';
    case 'configured': return '';
  }
}

/** `/new --cwd <别名>` 别名表的编辑行；两端留空的行在保存时丢弃。 */
type WorkspaceAliasRow = { alias: string; path: string };

/*
  两个阈值的下限必须和 apps/server/src/bots/config.ts 的 saveLarkConfig 校验一致，
  否则用户填完、点保存才被服务端拒绝。
  加急 ≥60 秒：更短就等于卡片一发出去就推强提醒横幅，那不叫「提醒无人处理」。
  置顶 ≥1 秒：置顶随时可撤、终态自动撤，不需要同样的下限。
*/
/** 新建机器人的默认确认方式，与 CLI 和服务端同一口径：能在飞书逐项审批就默认逐项确认，否则默认完全信任并须勾选确认。 */
export const newBotPermissionMode = (agent?: Agent): 'ask' | 'full-trust' => !agent || agent.remoteApproval === true ? 'ask' : 'full-trust';
export const minUrgentThresholdSeconds = fields.urgentThresholdMs.min / 1000;
/** 与服务端 parseLarkQuietHours 同一口径：HH:MM-HH:MM，起止不同。 */
export const validQuietHours = (value: string) => /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(value) && value.slice(0, 5) !== value.slice(6);
export const minPinAfterSeconds = fields.pinAfterMs.min / 1000;

/** 编辑行折回后端接受的别名表；同名后写覆盖先写，与服务端归一化口径一致。 */
export const workspaceAliasTable = (rows: readonly WorkspaceAliasRow[]): Record<string, string> => {
  const table: Record<string, string> = {};
  for (const row of rows) {
    const alias = row.alias.trim();
    const path = row.path.trim();
    if (alias && path) table[alias] = path;
  }
  return table;
};

export const sameStringList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** 表单草稿：除 name 外都计入未保存改动的比较。 */
export type Draft = SharedBotDraft & {
  appId: string; appSecret: string; webBaseUrl: string; verificationCommand: string; notifyQuietHours: string;
  urgentThresholdSeconds: string; urgentMaxPerHourPerChat: string; pinAfterSeconds: string; pushIntervalMs: number; traceLimit: string;
  defaultAgentWeights: AgentWeight[]; permissionMode: 'ask' | 'approve-reads' | 'full-trust';
  webMobileReachable: boolean;
  structuredAskCards: boolean; compactTrace: boolean; resultCardImages: boolean; showAgentName: boolean; groupCardMention: boolean; notifyMentionAction: boolean;
  notifyMentionDone: boolean; completionReactionOnly: boolean; silentProgress: boolean; urgentEnabled: boolean; pinLongTasks: boolean;
  peerBotsAllowed: boolean;
  workspaceAliasRows: WorkspaceAliasRow[];
  restrictUsers: boolean; allowedUserNames: string[]; allowedBotNames: string[];
  highRiskAllowedUserNames: string[]; fullTrustConfirmed: boolean;
  name: string;
};

export const initialBotStep = (bot?: LarkBotConfig) => bot && !bot.setupComplete && !bot.credentialUnavailable ? 2 : 1;

const browserOrigin = () => typeof window !== 'undefined' ? window.location.origin : '';

/** 读到配置、选定机器人之前的草稿。 */
export const initialDraft = (): Draft => ({
  ...wizardDraft(undefined, [], undefined, false),
  listening: fields.listening.default,
  permissionMode: 'full-trust',
  traceLimit: String(fields.traceLimit.default)
});

/** The wizard selects an available Agent and can enable listening just after connecting a new bot. */
export function wizardDraft(bot: LarkBotConfig | undefined, agents: Agent[], otherWebBaseUrl: string | undefined, enableListening: boolean): Draft {
  const shared = draftFromBot(bot);
  const defaultAgentId = agents.some(agent => agent.id === bot?.defaultAgentId) ? shared.defaultAgentId : agents[0]?.id ?? '';
  return {
    ...shared,
    appId: bot?.appId ?? '', appSecret: '', name: bot?.name ?? '',
    webBaseUrl: bot?.webBaseUrl ?? otherWebBaseUrl ?? browserOrigin(),
    verificationCommand: bot?.verificationCommand ?? '', notifyQuietHours: bot?.notifyQuietHours ?? '',
    urgentThresholdSeconds: secondsFromMs(bot?.urgentThresholdMs),
    urgentMaxPerHourPerChat: bot?.urgentMaxPerHourPerChat === undefined ? '' : String(bot.urgentMaxPerHourPerChat),
    pinAfterSeconds: secondsFromMs(bot?.pinAfterMs), pushIntervalMs: bot?.pushIntervalMs ?? fields.pushIntervalMs.default,
    traceLimit: String(bot?.traceLimit ?? 10),
    defaultAgentWeights: bot?.defaultAgentWeights ?? [],
    permissionMode: !bot?.defaultAgentId ? newBotPermissionMode(agents.find(agent => agent.id === defaultAgentId)) : bot.permissionMode ?? 'full-trust',
    webMobileReachable: bot?.webMobileReachable !== false,
    structuredAskCards: bot?.structuredAskCards ?? fields.structuredAskCards.default,
    compactTrace: bot?.compactTrace ?? fields.compactTrace.default,
    resultCardImages: bot?.resultCardImages ?? fields.resultCardImages.default,
    showAgentName: bot?.showAgentName ?? fields.showAgentName.default,
    groupCardMention: bot?.groupCardMention ?? fields.groupCardMention.default,
    notifyMentionAction: bot?.notifyMentionAction ?? fields.notifyMentionAction.default,
    notifyMentionDone: bot?.notifyMentionDone ?? fields.notifyMentionDone.default,
    completionReactionOnly: bot?.completionReactionOnly ?? fields.completionReactionOnly.default,
    silentProgress: bot?.silentProgress ?? fields.silentProgress.default,
    urgentEnabled: bot?.urgentEnabled ?? fields.urgentEnabled.default,
    pinLongTasks: bot?.pinLongTasks ?? fields.pinLongTasks.default,
    peerBotsAllowed: bot?.peerBotsAllowed !== false,
    listening: enableListening ? true : shared.listening,
    workspaceAliasRows: Object.entries(bot?.workspaceAliases ?? {}).map(([alias, path]) => ({ alias, path })),
    restrictUsers: Boolean(bot?.allowedUsers.length || bot?.allowedEmails.length),
    allowedUserNames: (bot?.allowedUsers ?? []).map(user => user.name), allowedBotNames: (bot?.allowedBots ?? []).map(item => item.name),
    defaultAgentId,
    highRiskAllowedUserNames: (bot?.highRiskAllowedUsers ?? []).map(user => user.name),
    fullTrustConfirmed: bot?.fullTrustConfirmed ?? fields.fullTrustConfirmed.default
  };
}
