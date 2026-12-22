import { useState, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { generateStableId, isRevisionConflict } from './collaboration-utils';
import { queryKeys } from '../../queries';
import { collaborationApi, type CreateCollaborationFollowupInput } from '../../api';
import { errorMessage } from '../../lib/errors';

export function useFollowups({ appId, chatId }: { appId: string; chatId: string }) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.collaboration(appId, chatId);

  // ---- 待办事项：新建 (稳定 ID 与不可变快照重试) ----
  const [createFollowupOpen, setCreateFollowupOpen] = useState(false);
  const followupFrozenPayloadRef = useRef<CreateCollaborationFollowupInput | null>(null);
  const [newFollowupGoal, setNewFollowupGoal] = useState('');
  const [newFollowupProgress, setNewFollowupProgress] = useState('');
  const [newFollowupOwnerId, setNewFollowupOwnerId] = useState('');
  const [newFollowupDueAt, setNewFollowupDueAt] = useState('');
  const [newFollowupSteps, setNewFollowupSteps] = useState<string[]>([]);
  const [newStepInput, setNewStepInput] = useState('');
  const [followupError, setFollowupError] = useState<string | null>(null);

  const resetFollowupForm = () => {
    followupFrozenPayloadRef.current = null;
    createFollowupMutation.reset();
    setNewFollowupGoal('');
    setNewFollowupProgress('');
    setNewFollowupOwnerId('');
    setNewFollowupDueAt('');
    setNewFollowupSteps([]);
    setNewStepInput('');
    setFollowupError(null);
  };

  const openNewFollowupDialog = () => {
    if (!createFollowupOpen) {
      resetFollowupForm();
      setCreateFollowupOpen(true);
    }
  };

  const closeNewFollowupDialog = () => {
    if (createFollowupMutation.isPending) return;
    setCreateFollowupOpen(false);
    resetFollowupForm();
  };

  const createFollowupMutation = useMutation({
    mutationFn: (payload: CreateCollaborationFollowupInput) =>
      collaborationApi.createFollowup(appId, chatId, payload),
    onSuccess: async () => {
      setCreateFollowupOpen(false);
      resetFollowupForm();
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error => setFollowupError(errorMessage(error, '创建失败'))
  });

  const submitCreateFollowup = () => {
    // 若已有冻结快照（网络重试阶段），严格使用该不可变快照重试，不重新从 state 组装
    if (followupFrozenPayloadRef.current) {
      createFollowupMutation.mutate(followupFrozenPayloadRef.current);
      return;
    }

    // 首次提交：本地校验（校验失败允许编辑，不冻结）
    const trimmedGoal = newFollowupGoal.trim();
    if (!trimmedGoal) {
      setFollowupError('目标不能为空');
      return;
    }

    // ID 只在首次提交时生成一次，随冻结快照一起用于重试。
    const id = generateStableId('followup');

    const payload: CreateCollaborationFollowupInput = {
      id,
      goal: trimmedGoal,
      progress: newFollowupProgress.trim() || undefined,
      ownerId: newFollowupOwnerId.trim() || undefined,
      dueAt: newFollowupDueAt ? new Date(newFollowupDueAt).toISOString() : undefined,
      steps: newFollowupSteps.map((label, idx) => ({
        id: `step_${id}_${idx + 1}`,
        label,
        status: 'open' as const
      }))
    };

    followupFrozenPayloadRef.current = payload;
    createFollowupMutation.mutate(payload);
  };

  // ---- 待办事项：更新状态 / 步骤 ----
  const updateFollowupMutation = useMutation({
    mutationFn: (variables: {
      id: string;
      expectedRevision: number;
      patch: {
        status?: 'open' | 'completed' | 'cancelled';
        progress?: string;
        steps?: Array<{ id: string; label: string; status: 'open' | 'done' }>;
      };
    }) =>
      collaborationApi.updateFollowup(appId, chatId, variables.id, {
        expectedRevision: variables.expectedRevision,
        ...variables.patch
      }),
    onSuccess: async () => {
      setFollowupError(null);
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error =>
      setFollowupError(
        isRevisionConflict(error)
          ? '事项已被他人更新（版本冲突），请刷新后重试。'
          : errorMessage(error, '更新失败')
      )
  });

  // ---- 待办事项：编辑进展 (Progress) ----
  const [editingProgressId, setEditingProgressId] = useState<string | null>(null);
  const [progressDrafts, setProgressDrafts] = useState<Record<string, { value: string; baseRevision: number }>>({});
  const [progressConflictId, setProgressConflictId] = useState<string | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);

  const startEditProgress = (id: string, initialValue: string, baseRevision: number) => {
    if (saveProgressMutation.isPending) return;
    setEditingProgressId(id);
    setProgressDrafts(prev => ({ ...prev, [id]: prev[id] ?? { value: initialValue, baseRevision } }));
    setProgressConflictId(null);
    setProgressError(null);
  };

  const saveProgressMutation = useMutation({
    mutationFn: ({ id, expectedRevision, progress }: { id: string; expectedRevision: number; progress: string }) =>
      collaborationApi.updateFollowup(appId, chatId, id, {
        expectedRevision,
        progress: progress.trim()
      }),
    onSuccess: async (_data, variables) => {
      setEditingProgressId(null);
      setProgressConflictId(null);
      setProgressError(null);
      setProgressDrafts(prev => {
        const next = { ...prev };
        delete next[variables.id];
        return next;
      });
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: (error, variables) => {
      if (isRevisionConflict(error)) {
        setProgressConflictId(variables.id);
      } else {
        setProgressError(errorMessage(error, '更新进展失败'));
      }
    }
  });
  const isFollowupFormFrozen =
    createFollowupMutation.isPending || Boolean(followupFrozenPayloadRef.current);

  return {
    createFollowupOpen,
    followupFrozenPayloadRef,
    newFollowupGoal,
    setNewFollowupGoal,
    newFollowupProgress,
    setNewFollowupProgress,
    newFollowupOwnerId,
    setNewFollowupOwnerId,
    newFollowupDueAt,
    setNewFollowupDueAt,
    newFollowupSteps,
    setNewFollowupSteps,
    newStepInput,
    setNewStepInput,
    followupError,
    setFollowupError,
    openNewFollowupDialog,
    closeNewFollowupDialog,
    createFollowupMutation,
    submitCreateFollowup,
    updateFollowupMutation,
    editingProgressId,
    setEditingProgressId,
    progressDrafts,
    setProgressDrafts,
    progressConflictId,
    setProgressConflictId,
    progressError,
    setProgressError,
    startEditProgress,
    saveProgressMutation,
    isFollowupFormFrozen
  };
}
