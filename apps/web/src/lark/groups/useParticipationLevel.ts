import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type GroupBinding, type ParticipationLevel, participationLevelBehaviors, participationLevelFields, participationLevelLabels, resolveParticipation } from '@dutydeck/shared';
import { participationTargetReached } from './group-draft';
import { collaborationQuery, queryKeys } from '../../queries';
import { api, collaborationApi, type CollaborationSettings, type LarkBotConfig, type ManagedGroupBot } from '../../api';
import { toastStore } from '../../ui/useToasts';
import { errorMessage } from '../../lib/errors';

export function useParticipationLevel({ editingAppId, activeChatId, activeBotEntry, botConfig }: {
  editingAppId: string | undefined;
  activeChatId: string | undefined;
  activeBotEntry: ManagedGroupBot | undefined;
  botConfig: LarkBotConfig | undefined;
}) {
  const qc = useQueryClient();
  /*
    本群参与强度：一个选项同时写群级唤醒方式覆盖和本群参与模式，选后立即生效。
    两个底层字段仍可在「提及唤醒规则」和下方协作设置里分别调整。与协作面板共用同一份概览查询。
  */
  const levelOverviewQuery = useQuery({ ...collaborationQuery(editingAppId, activeChatId), enabled: Boolean(editingAppId && activeChatId) });
  const groupSettings = levelOverviewQuery.data?.snapshot.settings;
  const botDefaultLevel = resolveParticipation({ mentionPolicy: botConfig?.mentionPolicy, participation: botConfig?.defaultGroupParticipation }).level;
  // 命中的群名规则给了接话方式、本群又没选不用规则时，「跟随」跟的是规则，不是机器人默认。
  const ruleStatus = levelOverviewQuery.data?.groupStatus?.rule;
  const ruleField = ruleStatus?.fields.find(item => item.field === 'participation');
  const ruleLevel = ruleField?.inRule && ruleField.choice !== 'own' ? botConfig?.groupRules?.find(rule => rule.id === ruleStatus?.rule?.id)?.participation : undefined;
  const inherited = ruleLevel ? { level: ruleLevel, ruleName: ruleStatus!.rule!.name } : { level: botDefaultLevel };
  const groupLevelValue: ParticipationLevel | 'inherit' | '' = !groupSettings || !activeBotEntry ? ''
    : ruleField?.source === 'rule' ? 'inherit'
    : activeBotEntry.binding?.routingOverride.mentionPolicy.mode !== 'set' && groupSettings.inheritParticipation ? 'inherit'
    : resolveParticipation({ mentionPolicy: activeBotEntry.effective?.routing.mentionPolicy.value as LarkBotConfig['mentionPolicy'], participation: groupSettings.participation }).level;
  const showLevelSuccess = (variables: { appId: string; chatId: string; level: ParticipationLevel | 'inherit'; ruleName?: string }) => {
    toastStore.push({ kind: 'success', key: `level-${variables.appId}-${variables.chatId}`, title: '接话方式已更新',
      description: variables.level === 'inherit' ? variables.ruleName ? `本群跟随群名规则「${variables.ruleName}」。` : '本群跟随 Bot 默认。' : `${participationLevelLabels[variables.level]}：${participationLevelBehaviors[variables.level]}。` });
  };
  const levelMutation = useMutation({
    mutationFn: async ({ appId, chatId, level, binding, settings }: { appId: string; chatId: string; groupKey?: string; ruleName?: string; level: ParticipationLevel | 'inherit'; binding?: GroupBinding; settings: CollaborationSettings }) => {
      let routingSaved = false;
      try {
        const fields = level === 'inherit' ? undefined : participationLevelFields(level);
        const mentionPolicy: GroupBinding['routingOverride']['mentionPolicy'] = fields ? { mode: 'set', value: fields.mentionPolicy } : { mode: 'inherit' };
        if (JSON.stringify(binding?.routingOverride.mentionPolicy ?? { mode: 'inherit' }) !== JSON.stringify(mentionPolicy)) {
          await api.updateGroupBotBinding(appId, chatId, { expectedRevision: binding?.revision ?? 0,
            patch: { routingOverride: { groupReplyMode: binding?.routingOverride.groupReplyMode ?? { mode: 'inherit' }, mentionPolicy } } });
          routingSaved = true;
        }
        await collaborationApi.updateSettings(appId, chatId, fields
          ? { expectedRevision: settings.revision, participation: fields.participation }
          : { expectedRevision: settings.revision, inheritParticipation: true });
      } catch (error) {
        throw { cause: error, routingSaved };
      }
    },
    onSuccess: (_result, variables) => {
      void qc.invalidateQueries({ queryKey: queryKeys.managementGroups() });
      void qc.invalidateQueries({ queryKey: queryKeys.collaboration(variables.appId, variables.chatId) });
      showLevelSuccess(variables);
    },
    onError: async (failure: unknown, variables) => {
      const { cause, routingSaved } = failure as { cause: unknown; routingSaved: boolean };
      const message = errorMessage(cause);
      if (!routingSaved) {
        void qc.invalidateQueries({ queryKey: queryKeys.managementGroups() });
        void qc.invalidateQueries({ queryKey: queryKeys.collaboration(variables.appId, variables.chatId) });
        toastStore.push({ kind: 'error', key: `level-${variables.appId}-${variables.chatId}`, title: '接话方式没有改成', description: message });
        return;
      }
      const readLatest = async () => {
        const [latestGroups, latestOverview] = await Promise.all([
          api.managementGroups(),
          collaborationApi.getOverview(variables.appId, variables.chatId)
        ]);
        qc.setQueryData(queryKeys.managementGroups(), latestGroups);
        qc.setQueryData(queryKeys.collaboration(variables.appId, variables.chatId), latestOverview);
        const group = latestGroups.groups.find(item => variables.groupKey ? item.key === variables.groupKey : item.chatId === variables.chatId && item.bots.some(bot => bot.appId === variables.appId));
        const entry = group?.bots.find(bot => bot.appId === variables.appId);
        const settings = latestOverview.snapshot.settings;
        if (!entry) throw new Error('回读后找不到当前群与 Bot，请刷新页面核对。');
        return { entry, settings };
      };
      let latest: Awaited<ReturnType<typeof readLatest>> | undefined;
      try {
        latest = await readLatest();
        if (participationTargetReached(variables.level, latest.entry, latest.settings)) {
          showLevelSuccess(variables);
          return;
        }
      } catch {}
      const actual = latest
        ? participationLevelLabels[resolveParticipation({ mentionPolicy: latest.entry.effective?.routing.mentionPolicy.value as LarkBotConfig['mentionPolicy'], participation: latest.settings.participation }).level]
        : '未知（回读失败，请刷新页面核对）';
      toastStore.push({
        kind: 'warning',
        key: `level-${variables.appId}-${variables.chatId}`,
        title: latest ? '接话方式只保存了一部分' : '接话方式保存结果待核对',
        description: latest
          ? `群级唤醒方式已保存，参与模式未保存；回读后的实际接话方式：${actual}。目标档位尚未完整生效。${message}`
          : `群级唤醒方式已保存，参与模式的保存结果未知；回读失败，无法确认目标档位是否已生效。${message}`,
        action: {
          label: '基于最新版本重试',
          run: async () => {
            const current = await readLatest();
            if (participationTargetReached(variables.level, current.entry, current.settings)) {
              showLevelSuccess(variables);
              return;
            }
            levelMutation.mutate({ ...variables, binding: current.entry.binding, settings: current.settings });
          }
        }
      });
    }
  });

  return {
    groupSettings,
    inherited,
    groupLevelValue,
    levelMutation
  };
}
