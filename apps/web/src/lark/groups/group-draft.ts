import { type GroupBinding, type ParticipationLevel, type PresentationOverride, participationLevelFields } from '@dutydeck/shared';
import type { CollaborationSettings, ManagedGroupBot } from '../../api';
import type { GroupAccessMode, GroupBotDraft, PresentationToggle } from '../draft-store';

/*
  群内角色只开放两档，且 can_operate 的范围只到本群。

  admin 与 bot_runs 刻意不出现在这个界面上：admin 是跨群的管理授权，bot_runs 让
  一个人能操作这个 Bot 在**所有群**里的任务——两者都会从「配置这一个群」的动作里
  溢出到别的群去。契约明写群保存只能授予属于本群的角色，所以选项在这里就不给，
  而不是给了再靠服务端拒绝。
*/
export const groupRoleKinds = ['can_talk', 'can_operate'] as const;
export type GroupRoleKind = (typeof groupRoleKinds)[number];
export const groupOperateScopes = ['own_runs', 'group_runs'] as const;
export type GroupOperateScope = (typeof groupOperateScopes)[number];

export const accessModeLabels: Record<GroupAccessMode, string> = {
  inherit: '继承 Bot 默认访问策略',
  all_chat_members: '本群所有成员都可以使用',
  allowlist: '仅指定成员可以使用',
  owner_only: '仅安装者本人可以使用',
  disabled: '在本群停用（不响应任何人）'
};

export const replyModeLabels: Record<string, string> = { chat: '在群内回复', shared: '共用一个话题', 'new-topic': '每次新建话题', 'chat-topic': '在原话题回复' };
export const mentionPolicyLabels: Record<string, string> = { always: '每次都需要 @', topic: '新话题需要 @，话题内直接续聊', ambient: '直接响应群消息', never: '无需 @' };

/**
 * 群内某个 Bot 的草稿键。
 *
 * **用服务端返回的 group.key 而不是 chatId**：chatId 只在单个租户内唯一，
 * 跨租户拿到同一个 ID 时，两个不同的群会共用同一份草稿——用户在 A 群填的目录
 * 会出现在 B 群的表单里，保存下去就是配错群。group.key 是服务端按已验证的
 * 租户 + 品牌边界算出来的，正是为这件事存在的。
 */
export const groupBotDraftKey = (groupKey: string, appId: string) => `${groupKey}:${appId}`;

/** 群级呈现里的布尔项。顺序即界面顺序。 */
export const PRESENTATION_TOGGLES = [
  { key: 'presentationCompletionReactionOnly', label: '完成时只贴表情、不发结果卡', hint: '开启后任务完成只对原消息贴一个表情，不再发结果卡。' },
  { key: 'presentationSilentProgress', label: '中间进展静默', hint: '开启后不发中间进展，只保留最终结果。' },
  { key: 'presentationGroupCardMention', label: '群卡片 @ 发起人', hint: '群内审批卡与结果卡是否 @ 发起人。' },
  { key: 'presentationHideTraceOnComplete', label: '完成后折叠执行过程', hint: '结果卡里是否默认收起执行过程。' },
  { key: 'presentationStructuredAskCards', label: '结构化问答卡片', hint: '问答用结构化组件还是文字选项。' }
] as const satisfies ReadonlyArray<{ key: keyof GroupBotDraft; label: string; hint: string }>;

/** 群级呈现里「继承 / 本群设置 + 数字」的两项。顺序即界面顺序。 */
export const PRESENTATION_NUMBER_OVERRIDES = [
  { modeKey: 'presentationTraceLimitMode', valueKey: 'presentationTraceLimitValue', label: 'Trace 阶段上限', valueLabel: '本群 Trace 阶段上限值', min: 1, max: 200, step: undefined, hint: '心跳卡片最多保留几个执行阶段。' },
  { modeKey: 'presentationPushIntervalMode', valueKey: 'presentationPushIntervalValue', label: '推送间隔', valueLabel: '本群推送间隔毫秒', min: 500, max: 20000, step: 100, hint: '500-20000 毫秒；改卡片的刷新节奏。' }
] as const;

/** 群级工具权限的三个下拉。顺序即界面顺序。 */
export const GROUP_TOOL_SELECTS = [
  { key: 'toolRead', label: '读取工具 (read)' },
  { key: 'toolDiscover', label: '发现工具 (discover)' },
  { key: 'toolSend', label: '发送工具 (send)' }
] as const;

/*
  群级呈现覆盖 <-> 草稿。

  布尔项在界面上是三态（继承 / 本群开 / 本群关），不是复选框：复选框只能表达开与
  关，表达不了「跟随 Bot 默认」，一渲染就等于替用户做了选择。
*/
const toggleFromOverride = (item: { mode: 'inherit' | 'set'; value?: boolean }): PresentationToggle =>
  item.mode === 'set' ? (item.value ? 'on' : 'off') : 'inherit';
const toggleToOverride = (toggle: PresentationToggle): { mode: 'inherit' } | { mode: 'set'; value: boolean } =>
  toggle === 'inherit' ? { mode: 'inherit' } : { mode: 'set', value: toggle === 'on' };

function presentationDraft(binding?: GroupBinding) {
  const override = binding?.presentationOverride;
  return {
    presentationStructuredAskCards: override ? toggleFromOverride(override.structuredAskCards) : 'inherit' as const,
    presentationGroupCardMention: override ? toggleFromOverride(override.groupCardMention) : 'inherit' as const,
    presentationHideTraceOnComplete: override ? toggleFromOverride(override.hideTraceOnComplete) : 'inherit' as const,
    presentationCompletionReactionOnly: override ? toggleFromOverride(override.completionReactionOnly) : 'inherit' as const,
    presentationSilentProgress: override ? toggleFromOverride(override.silentProgress) : 'inherit' as const,
    presentationPushIntervalMode: override?.pushIntervalMs.mode === 'set' ? 'set' as const : 'inherit' as const,
    presentationPushIntervalValue: override?.pushIntervalMs.mode === 'set' ? String(override.pushIntervalMs.value) : '',
    presentationTraceLimitMode: override?.traceLimit.mode === 'set' ? 'set' as const : 'inherit' as const,
    presentationTraceLimitValue: override?.traceLimit.mode === 'set' ? String(override.traceLimit.value) : ''
  };
}

/** 数字项填不出合法值时的提示；返回 undefined 表示可以保存。 */
export function presentationInputError(draft: GroupBotDraft): string | undefined {
  const pushIntervalMs = Number(draft.presentationPushIntervalValue);
  const traceLimit = Number(draft.presentationTraceLimitValue);
  if (draft.presentationPushIntervalMode === 'set' && !(Number.isInteger(pushIntervalMs) && pushIntervalMs >= 500 && pushIntervalMs <= 20000)) {
    return '本群推送间隔要填 500-20000 之间的整数。';
  }
  if (draft.presentationTraceLimitMode === 'set' && !(Number.isInteger(traceLimit) && traceLimit >= 1 && traceLimit <= 200)) {
    return '本群 Trace 阶段上限要填 1-200 之间的整数。';
  }
  return undefined;
}

export function presentationOverrideFromDraft(draft: GroupBotDraft): PresentationOverride {
  const pushIntervalMs = Number(draft.presentationPushIntervalValue);
  const traceLimit = Number(draft.presentationTraceLimitValue);
  return {
    structuredAskCards: toggleToOverride(draft.presentationStructuredAskCards),
    groupCardMention: toggleToOverride(draft.presentationGroupCardMention),
    // 数字项填不出合法值时退回继承，而不是提交一个服务端必然拒绝的 0。
    pushIntervalMs: draft.presentationPushIntervalMode === 'set' && Number.isInteger(pushIntervalMs) && pushIntervalMs >= 500 && pushIntervalMs <= 20000
      ? { mode: 'set', value: pushIntervalMs } : { mode: 'inherit' },
    traceLimit: draft.presentationTraceLimitMode === 'set' && Number.isInteger(traceLimit) && traceLimit > 0
      ? { mode: 'set', value: traceLimit } : { mode: 'inherit' },
    hideTraceOnComplete: toggleToOverride(draft.presentationHideTraceOnComplete),
    completionReactionOnly: toggleToOverride(draft.presentationCompletionReactionOnly),
    silentProgress: toggleToOverride(draft.presentationSilentProgress)
  };
}

export function initialDraftFromBinding(binding?: GroupBinding): GroupBotDraft {
  if (!binding) {
    return {
      // 还没有绑定：expectedRevision 用 0 表示「请创建」。
      baseRevision: 0,
      agentMode: 'inherit',
      agentValue: '',
      workspaceMode: 'inherit',
      workspaceValue: '',
      modelMode: 'inherit',
      modelValue: '',
      reasoningMode: 'inherit',
      reasoningValue: '',
      groupReplyMode: 'inherit',
      mentionPolicy: 'inherit',
      accessMode: 'inherit',
      accessPrincipalIds: [],
      oncall: false,
      toolRead: 'inherit',
      toolDiscover: 'inherit',
      toolSend: 'inherit',
      ...presentationDraft(),
      roleChanges: []
    };
  }

  return {
    // 记下编辑起点的版本；保存时用它，不用刷新后的 binding.revision。
    baseRevision: binding.revision,
    agentMode: binding.agentOverride.mode === 'set' ? 'set' : 'inherit',
    agentValue: binding.agentOverride.mode === 'set' ? binding.agentOverride.value : '',
    workspaceMode: binding.workspaceOverride.mode === 'set' ? 'set' : 'inherit',
    workspaceValue: binding.workspaceOverride.mode === 'set' ? binding.workspaceOverride.value : '',
    modelMode: binding.modelOverride.mode,
    modelValue: binding.modelOverride.mode === 'set' ? binding.modelOverride.value : '',
    reasoningMode: binding.reasoningOverride.mode,
    reasoningValue: binding.reasoningOverride.mode === 'set' ? binding.reasoningOverride.value : '',
    groupReplyMode: binding.routingOverride.groupReplyMode.mode === 'set' ? binding.routingOverride.groupReplyMode.value : 'inherit',
    mentionPolicy: binding.routingOverride.mentionPolicy.mode === 'set' ? binding.routingOverride.mentionPolicy.value : 'inherit',
    accessMode: binding.accessOverride.mode,
    accessPrincipalIds: [...binding.accessOverride.principalIds],
    oncall: binding.oncall,
    toolRead: binding.groupToolsOverride.read,
    toolDiscover: binding.groupToolsOverride.discover,
    toolSend: binding.groupToolsOverride.send,
    ...presentationDraft(binding),
    roleChanges: []
  };
}

/**
 * 有效值的显示文案。
 *
 * `source === 'unconfigured'`（或 value 缺失）表示**服务端没有解析出这一项**，
 * 此时运行时沿用 legacy 行为。界面必须说「按现有默认行为」，不能替它填一个
 * 具体取值——写成「chat-topic」就是在声称一个尚未生效的配置已经生效。
 */
export function effectiveText(explained: { value?: string; source?: string } | undefined, fallback: string): string {
  if (explained?.source === 'group_clear') return '使用 Agent 默认';
  if (!explained || explained.value === undefined || explained.source === 'unconfigured') return fallback;
  return explained.value;
}

export function participationTargetReached(level: ParticipationLevel | 'inherit', entry: ManagedGroupBot, settings: CollaborationSettings) {
  const override = entry.binding?.routingOverride.mentionPolicy;
  if (level === 'inherit') return override?.mode !== 'set' && settings.inheritParticipation;
  const fields = participationLevelFields(level);
  return override?.mode === 'set' && override.value === fields.mentionPolicy
    && !settings.inheritParticipation && settings.participation === fields.participation;
}
