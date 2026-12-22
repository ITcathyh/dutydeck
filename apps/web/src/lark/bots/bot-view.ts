import { participationLevelFields, resolveParticipation, type ParticipationLevel } from '@dutydeck/shared';
import { leaderModeError, maxLeaderWorkers } from './bot-draft';
import type { Agent, LarkBotConfig } from '../../api';
import type { BotDraft } from '../draft-store';
import { supportsModelServiceSettings } from '../../agents/agent-model-support';

export function deriveBotView({ currentDraft, activeBot, agents, updateCurrentDraft }: {
  currentDraft: BotDraft | undefined;
  activeBot: LarkBotConfig | undefined;
  agents: Agent[];
  updateCurrentDraft(patch: Partial<BotDraft>): void;
}) {
  const claudeModelSettings = supportsModelServiceSettings(agents.find(agent => agent.id === currentDraft?.defaultAgentId), currentDraft?.defaultAgentId);

  // 参与强度由两个底层字段合成；组合恰好是某一档的写法时才算「整档」。
  const botLevel: ParticipationLevel = resolveParticipation({ mentionPolicy: currentDraft?.mentionPolicy, participation: currentDraft?.defaultGroupParticipation }).level;
  const botLevelFields = participationLevelFields(botLevel);
  const botLevelExact = currentDraft?.mentionPolicy === botLevelFields.mentionPolicy && currentDraft?.defaultGroupParticipation === botLevelFields.participation;

  const leaderEnabled = currentDraft?.executionMode === 'layered';
  const leaderError = activeBot && currentDraft ? leaderModeError(activeBot, currentDraft, agents) : undefined;
  const enableGroupToolsOnSave = currentDraft?.groupToolsEnabled && !activeBot?.groupToolsEnabled;
  const agentName = (id: string) => agents.find(agent => agent.id === id)?.name ?? id;
  const toggleLeaderMode = (enabled: boolean) => {
    if (!currentDraft) return;
    if (!enabled) {
      updateCurrentDraft({ executionMode: 'single' });
      return;
    }
    updateCurrentDraft({
      executionMode: 'layered',
      groupToolsEnabled: true,
      leaderAgentId: currentDraft.leaderAgentId || currentDraft.defaultAgentId,
      workerAgentIds: currentDraft.workerAgentIds.length ? currentDraft.workerAgentIds : agents.filter(agent => agent.protocol !== 'pty').map(agent => agent.id).sort().slice(0, maxLeaderWorkers)
    });
  };

  return {
    claudeModelSettings,
    botLevel,
    botLevelExact,
    leaderEnabled,
    leaderError,
    enableGroupToolsOnSave,
    agentName,
    toggleLeaderMode
  };
}
