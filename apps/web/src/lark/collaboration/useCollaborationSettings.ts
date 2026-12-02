import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { isRevisionConflict, type OverviewQuery } from './collaboration-utils';
import { queryKeys } from '../../queries';
import { collaborationApi, type CollaborationSettings } from '../../api';
import { errorMessage } from '../../lib/errors';

export function useCollaborationSettings({ appId, chatId, overviewQuery }: { appId: string; chatId: string; overviewQuery: OverviewQuery }) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.collaboration(appId, chatId);

  // ---- 协作设置草稿与保存（独立 expectedRevision，409 保留草稿）----
  const [settingsDraft, setSettingsDraft] = useState<CollaborationSettings | null>(null);
  const [settingsConflict, setSettingsConflict] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsSuccess, setSettingsSuccess] = useState(false);

  const currentSettings = overviewQuery.data?.snapshot.settings;
  const draft = settingsDraft ?? currentSettings ?? null;

  const isSettingsDirty = Boolean(
    draft &&
      currentSettings &&
      (draft.inheritParticipation !== currentSettings.inheritParticipation ||
        (!draft.inheritParticipation && draft.participation !== currentSettings.participation) ||
        draft.instructions !== currentSettings.instructions ||
        draft.notificationsPaused !== currentSettings.notificationsPaused ||
        draft.maxProactivePerHour !== currentSettings.maxProactivePerHour)
  );

  const saveSettingsMutation = useMutation({
    mutationFn: (payload: CollaborationSettings) =>
      collaborationApi.updateSettings(appId, chatId, {
        expectedRevision: payload.revision,
        inheritParticipation: payload.inheritParticipation,
        ...(!payload.inheritParticipation && { participation: payload.participation }),
        instructions: payload.instructions,
        notificationsPaused: payload.notificationsPaused,
        maxProactivePerHour: payload.maxProactivePerHour
      }),
    onSuccess: async (result, submitted) => {
      setSettingsDraft(current => {
        if (!current) return current;
        if (JSON.stringify(current) === JSON.stringify(submitted)) return null;
        return { ...current, revision: result.settings.revision, updatedAt: result.settings.updatedAt };
      });
      setSettingsConflict(false);
      setSettingsError(null);
      setSettingsSuccess(true);
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error => {
      if (isRevisionConflict(error)) {
        setSettingsConflict(true);
      } else {
        setSettingsError(errorMessage(error, '保存失败'));
      }
    }
  });

  return {
    setSettingsDraft,
    settingsConflict,
    setSettingsConflict,
    settingsError,
    setSettingsError,
    settingsSuccess,
    setSettingsSuccess,
    currentSettings,
    draft,
    isSettingsDirty,
    saveSettingsMutation
  };
}
