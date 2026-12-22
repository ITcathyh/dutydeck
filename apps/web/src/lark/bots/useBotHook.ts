import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { hookRoutingQuery } from '../../queries';
import { api, isApiConflict, type LarkBotConfig, type LarkHookDraft } from '../../api';
import { useDraftStore, type BotDraft } from '../draft-store';
import { toastStore } from '../../ui/useToasts';
import { errorMessage } from '../../lib/errors';

export function useBotHook({ activeBot, activeAppId, currentDraft }: {
  activeBot: LarkBotConfig | undefined;
  activeAppId: string | undefined;
  currentDraft: BotDraft | undefined;
}) {
  const qc = useQueryClient();
  const setBotConflict = useDraftStore(state => state.setBotConflict);

  const hookDraft: LarkHookDraft = { workspace: currentDraft?.workspace, defaultAgentId: currentDraft?.defaultAgentId, fallbackAgentId: currentDraft?.fallbackAgentId, defaultAgentWeights: activeBot?.defaultAgentWeights ?? [] };
  const routingAgentIds = [...new Set([currentDraft?.defaultAgentId, currentDraft?.fallbackAgentId, ...(activeBot?.defaultAgentWeights ?? []).map(row => row.agentId)].filter((id): id is string => Boolean(id)))];
  const hookOptions = hookRoutingQuery(activeAppId, currentDraft?.workspace, routingAgentIds);
  const hookQueryKey = hookOptions.queryKey;
  const hookStatus = useQuery({ ...hookOptions, enabled: Boolean(activeAppId && currentDraft?.riskControlMode === 'enforced' && routingAgentIds.length) });
  const missingHook = hookStatus.data?.find(status => !status.supported || !status.installed || !status.writable || status.nativeReady === false);
  const installHook = useMutation({
    mutationFn: ({ appId, draft, targets }: { appId: string; draft: BotDraft; targets: LarkHookDraft; queryKey: typeof hookQueryKey }) => api.installLarkHook(appId, draft.highRiskPattern, draft.baseRevision, targets),
    onSuccess: (_result, variables) => {
      void qc.invalidateQueries({ queryKey: variables.queryKey, exact: true });
      toastStore.push({ kind: 'success', key: `hook-bot-${variables.appId}`, title: '拦截 Hook 已配置', description: '草稿尚未保存，请确认配置后保存。' });
    },
    onError: (error, variables) => {
      if (isApiConflict(error, ['LARK_CONFIG_REVISION_CONFLICT', 'REVISION_CONFLICT'])) setBotConflict(variables.appId, error.message);
      toastStore.push({ kind: 'error', key: `hook-bot-${variables.appId}`, title: '配置拦截 Hook 失败', description: errorMessage(error) });
    }
  });
  const installingThisBot = installHook.isPending && installHook.variables?.appId === activeAppId;

  return {
    hookDraft,
    routingAgentIds,
    hookQueryKey,
    hookStatus,
    missingHook,
    installHook,
    installingThisBot
  };
}
