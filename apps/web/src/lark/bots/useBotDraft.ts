import { useMemo } from 'react';
import { hasDraftChanges, initialDraft } from './bot-draft';
import type { LarkBotConfig } from '../../api';
import { useDraftStore, type BotDraft } from '../draft-store';

export function useBotDraft({ activeBot, activeAppId, larkConfig }: {
  activeBot: LarkBotConfig | undefined;
  activeAppId: string | undefined;
  larkConfig: { refetch(): Promise<unknown> };
}) {
  const drafts = useDraftStore(state => state.botDrafts);
  const conflicts = useDraftStore(state => state.botConflicts);
  const setBotDraft = useDraftStore(state => state.setBotDraft);
  const clearBotDraft = useDraftStore(state => state.clearBotDraft);

  // 获得当前 activeBot 的 draft
  const currentDraft: BotDraft | undefined = useMemo(() => {
    if (!activeBot) return undefined;
    return drafts[activeBot.appId] ?? initialDraft(activeBot);
  }, [activeBot, drafts]);

  const updateCurrentDraft = (patch: Partial<BotDraft>) => {
    if (!activeAppId || !currentDraft) return;
    setBotDraft(activeAppId, { ...currentDraft, ...patch });
  };

  const resetCurrentDraft = () => {
    if (activeAppId) clearBotDraft(activeAppId);
  };

  /**
   * 冲突后「放弃草稿并载入最新」。
   *
   * 必须真的重新请求一次：只清草稿的话，界面回落到的是 React Query 缓存里那份
   * **已经过期的**配置——正是它触发了 409。用户会对着旧值继续编辑，再保存一次
   * 还是 409。
   */
  const discardAndReload = async () => {
    resetCurrentDraft();
    await larkConfig.refetch();
  };

  const isDirty = activeBot && currentDraft ? hasDraftChanges(activeBot, currentDraft) : false;

  return {
    drafts,
    conflicts,
    currentDraft,
    updateCurrentDraft,
    resetCurrentDraft,
    discardAndReload,
    isDirty
  };
}
