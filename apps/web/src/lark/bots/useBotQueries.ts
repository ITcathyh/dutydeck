import { useQuery } from '@tanstack/react-query';
import { agentModelsQuery, larkMemoryStatusQuery, leaderSkillsQuery } from '../../queries';
import type { LarkBotConfig } from '../../api';
import type { BotDraft } from '../draft-store';

export function useBotQueries({ activeAppId, activeBot, currentDraft, leaderEnabled }: {
  activeAppId: string | undefined;
  activeBot: LarkBotConfig | undefined;
  currentDraft: BotDraft | undefined;
  leaderEnabled: boolean | undefined;
}) {
  // 模型选项
  const agentOptions = useQuery({ ...agentModelsQuery(currentDraft?.defaultAgentId, currentDraft?.defaultModel || undefined, activeAppId), enabled: Boolean(currentDraft?.defaultAgentId) });

  // 机器人的群共享会话记忆状态
  const memoryStatusQuery = useQuery({ ...larkMemoryStatusQuery(activeAppId), enabled: Boolean(activeAppId && currentDraft?.memoryEnabled) });

  const leaderSkills = useQuery({ ...leaderSkillsQuery(activeAppId, activeBot?.workspace), enabled: Boolean(activeAppId && leaderEnabled) });
  const leaderSkillOptions = (leaderSkills.data ?? []).map(skill => ({ value: skill.ref ?? skill.path, name: skill.name }));

  return {
    agentOptions,
    memoryStatusQuery,
    leaderSkillOptions
  };
}
