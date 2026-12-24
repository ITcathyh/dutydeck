import { useMutation, useQueryClient } from '@tanstack/react-query';
import { reconcileAfterSave } from '../draft-save';
import { queryKeys } from '../../queries';
import { sameGroupRules } from './bot-draft';
import { approvalRuleFromDraft } from './approval-rule-draft';
import { saveBodyFromDraft } from './bot-settings-form';
import { api, isApiConflict, type LarkBotConfig } from '../../api';
import { useDraftStore, type BotDraft } from '../draft-store';
import { toastStore } from '../../ui/useToasts';
import { errorMessage } from '../../lib/errors';

/** 一次保存提交所固定下来的东西。见 saveMutation 的注释。 */
type BotSaveVariables = { appId: string; draft: BotDraft; fullTrustConfirmed: boolean; rulesChanged: boolean };

export function useBotSave({ activeBot, activeAppId, currentDraft, leaderError }: {
  activeBot: LarkBotConfig | undefined;
  activeAppId: string | undefined;
  currentDraft: BotDraft | undefined;
  leaderError: string | undefined;
}) {
  const qc = useQueryClient();
  const setBotDraft = useDraftStore(state => state.setBotDraft);
  const clearBotDraft = useDraftStore(state => state.clearBotDraft);
  const setBotConflict = useDraftStore(state => state.setBotConflict);

  /*
    保存。

    **提交对象由 variables 固定，不读闭包里的 activeBot / currentDraft。**

    请求在飞的时候用户可以切到别的 Bot：那一刻组件重渲染，activeAppId 已经指向
    B，而 onSuccess / onError 仍在为 A 的请求执行。读闭包会把 A 的成功清掉 B 的
    草稿，或把 A 的 409 贴到 B 的详情上——两者都是在改一个用户没提交过的对象。
    variables 是 react-query 给回调的「这次提交的是什么」，只有它是对的。

    另一半是「保存期间继续编辑同一个对象」：成功后不能无条件清草稿，否则用户在
    等待期间敲的字会被抹掉。所以只在草稿内容与提交内容一致时才清；不一致就保留
    新改动，并把它的 baseRevision 换成这次保存后的新版本——不换的话下一次保存会
    带着已经过期的 expectedRevision，撞出一个本不该有的 409。
  */
  const saveMutation = useMutation({
    mutationFn: async ({ appId, draft, fullTrustConfirmed, rulesChanged }: BotSaveVariables) => api.saveLarkConfig({
      stage: 'agent',
      originalAppId: appId,
      appId,
      ...saveBodyFromDraft(draft, 'detail'),
      p2pMode: draft.p2pMode,
      idleCompactEnabled: draft.idleCompactEnabled,
      idleCompactHours: Number(draft.idleCompactHours),
      groupReplyMode: draft.groupReplyMode || null,
      mentionPolicy: draft.mentionPolicy,
      defaultGroupParticipation: draft.defaultGroupParticipation,
      externalGroupAccess: draft.externalGroupAccess,
      colleagueInput: draft.colleagueInput,
      // 没改规则就不提交：规则里的场景包被卸载后，改别的设置仍要能保存。
      ...(rulesChanged ? { groupRules: draft.groupRules } : {}),
      roleTitle: draft.roleTitle,
      roleScope: draft.roleScope,
      adhdMode: draft.adhdMode,
      quotaAutoResume: draft.quotaAutoResume,
      voiceTranscription: draft.voiceTranscription,
      executionMode: draft.executionMode,
      leaderAgentId: draft.leaderAgentId,
      workerAgentIds: draft.workerAgentIds,
      leaderSkill: draft.leaderSkill,
      roleProfileId: draft.roleProfileId,
      roleProfileEnforcement: draft.roleProfileEnforcement,
      approvalRules: draft.approvalRules.map(approvalRuleFromDraft),
      fullTrustConfirmed,
      // 用编辑起点的版本，不是当下 activeBot.revision：后者可能已被后台刷新
      // 成别人保存后的新版本，拿它提交会让 CAS 放行并静默覆盖对方的修改。
      expectedRevision: draft.baseRevision
    }),
    onSuccess: (nextConfig, variables) => {
      const { appId, draft } = variables;
      const latest = useDraftStore.getState().botDrafts[appId];
      const savedRevision = nextConfig?.bots.find(b => b.appId === appId)?.revision;
      reconcileAfterSave(latest, draft, savedRevision, () => clearBotDraft(appId), rebased => {
        setBotDraft(appId, rebased);
        setBotConflict(appId, undefined);
      });
      if (nextConfig) qc.setQueryData(queryKeys.larkConfig(), nextConfig);
      void qc.invalidateQueries({ queryKey: queryKeys.larkConfig() });
      void qc.invalidateQueries({ queryKey: queryKeys.groupRules(appId) });
      void qc.invalidateQueries({ queryKey: queryKeys.managementGroups() });
      void qc.invalidateQueries({ queryKey: queryKeys.teamMemory(appId) });
      toastStore.push({
        kind: 'success',
        key: `save-bot-${appId}`,
        title: '机器人默认配置已保存',
        description: '新开启的对话和话题将使用此默认配置。'
      });
    },
    onError: (error: unknown, variables) => {
      const { appId } = variables;
      if (isApiConflict(error, ['LARK_CONFIG_REVISION_CONFLICT', 'REVISION_CONFLICT'])) {
        setBotConflict(appId, error.message);
        toastStore.push({
          kind: 'error',
          key: `conflict-bot-${appId}`,
          title: '配置存在并发冲突',
          description: error.message
        });
      } else {
        toastStore.push({
          kind: 'error',
          key: `error-bot-${appId}`,
          title: '保存失败',
          description: errorMessage(error)
        });
      }
    }
  });

  /** 提交当前对象。variables 在这里定格，之后切走也不影响这次请求的归属。 */
  const idleCompactHoursValid = Boolean(currentDraft && currentDraft.idleCompactHours.trim() && Number.isSafeInteger(Number(currentDraft.idleCompactHours)) && Number(currentDraft.idleCompactHours) >= 1);
  const submitSave = () => {
    if (!activeBot || !currentDraft || !idleCompactHoursValid || leaderError) return;
    saveMutation.mutate({ appId: activeBot.appId, draft: currentDraft, fullTrustConfirmed: activeBot.fullTrustConfirmed, rulesChanged: !sameGroupRules(activeBot.groupRules, currentDraft.groupRules) });
  };

  /** 只有「正在保存的就是当前这个对象」时才显示忙碌态，否则切过去的 B 会跟着转圈。 */
  const savingThisBot = saveMutation.isPending && saveMutation.variables?.appId === activeAppId;

  return {
    idleCompactHoursValid,
    submitSave,
    savingThisBot
  };
}
