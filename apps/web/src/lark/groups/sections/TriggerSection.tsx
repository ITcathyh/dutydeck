import { type ParticipationLevel, participationLevelBehaviors, participationLevelFields, participationLevelLabels, participationLevels } from '@dutydeck/shared';
import type { useGroupSave } from '../useGroupSave';
import type { useParticipationLevel } from '../useParticipationLevel';
import { mentionPolicyLabels, replyModeLabels } from '../group-draft';
import type { LarkBotConfig, ManagedGroupBot } from '../../../api';
import { Select } from '../../../ui/primitives';
import type { GroupBotDraft } from '../../draft-store';

export function TriggerSection({ currentDraft, updateDraft, botConfig, activeBotEntry, activeChatId, activeGroupKey, save, level }: {
  currentDraft: GroupBotDraft;
  updateDraft: (patch: Partial<GroupBotDraft>) => void;
  botConfig: LarkBotConfig | undefined;
  activeBotEntry: ManagedGroupBot;
  activeChatId: string | undefined;
  activeGroupKey: string | undefined;
  save: ReturnType<typeof useGroupSave>;
  level: ReturnType<typeof useParticipationLevel>;
}) {
  const { editingAppId, isDirty } = save;
  const { groupSettings, inherited, groupLevelValue, levelMutation } = level;
  return (
    <div className="space-y-4 border-t border-subtle pt-4">
      <h4 className="text-body font-semibold text-primary">触发与回复</h4>
      <div>
        <label className="mb-1 block text-caption font-medium text-secondary" htmlFor="group-participation-level">
          接话方式
        </label>
        <Select
          id="group-participation-level"
          value={groupLevelValue}
          disabled={!groupSettings || isDirty || levelMutation.isPending}
          onChange={e => {
            if (!editingAppId || !activeChatId || !groupSettings) return;
            levelMutation.mutate({ appId: editingAppId, chatId: activeChatId, groupKey: activeGroupKey, ...(inherited.ruleName ? { ruleName: inherited.ruleName } : {}), level: e.target.value as ParticipationLevel | 'inherit', binding: activeBotEntry.binding, settings: groupSettings });
          }}
        >
          {!groupSettings && <option value="">读取中…</option>}
          <option value="inherit">{inherited.ruleName ? `跟随群名规则「${inherited.ruleName}」` : '跟随 Bot 默认'}（{participationLevelLabels[inherited.level]}）</option>
          {participationLevels.map(level => <option key={level} value={level}>{participationLevelLabels[level]}</option>)}
        </Select>
        <p className="mt-1 text-meta text-subtle">
          {groupLevelValue && groupLevelValue !== 'inherit' ? `${participationLevelBehaviors[groupLevelValue]}。` : groupLevelValue === 'inherit' ? `${participationLevelBehaviors[inherited.level]}。` : ''}
          {isDirty ? '先保存或放弃本群的其他修改，再切换接话方式。' : '选择后立即生效，同时改写本群的唤醒方式和参与模式。'}
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-caption font-medium text-secondary">
            群回复方式
          </label>
          <Select
            value={currentDraft.groupReplyMode}
            onChange={e => updateDraft({ groupReplyMode: e.target.value as any })}
          >
            <option value="inherit">继承 Bot 默认（{replyModeLabels[botConfig?.groupReplyMode ?? ''] ?? '自动选择'}）</option>
            {Object.entries(replyModeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
          <p className="mt-1 text-meta text-subtle">
            当前生效：{replyModeLabels[activeBotEntry.effective?.routing.groupReplyMode.value ?? ''] ?? '按现有默认行为'}
          </p>
        </div>

        <div>
          <label className="mb-1 block text-caption font-medium text-secondary">
            提及唤醒规则
          </label>
          <Select
            value={currentDraft.mentionPolicy}
            onChange={e => updateDraft({ mentionPolicy: e.target.value as any })}
          >
            <option value="inherit">继承 Bot 默认（{mentionPolicyLabels[botConfig?.mentionPolicy ?? ''] ?? '按 Bot 设置'}）</option>
            {Object.entries(mentionPolicyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
          <p className="mt-1 text-meta text-subtle">
            当前生效：{mentionPolicyLabels[(groupLevelValue === 'inherit' && inherited.ruleName ? participationLevelFields(inherited.level).mentionPolicy : activeBotEntry.effective?.routing.mentionPolicy.value) ?? ''] ?? '按现有默认行为'}
          </p>
        </div>
      </div>
    </div>
  );
}
