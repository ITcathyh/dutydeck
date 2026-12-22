import { useState, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { generateStableId, isRevisionConflict } from './collaboration-utils';
import { buildTrigger, defaultScheduleDraft, type MandatePatch, type ScheduleDraft, type ScheduleEditRequest } from './schedule-draft';
import { queryKeys } from '../../queries';
import { collaborationApi, type CollaborationMandateDetail, type CreateCollaborationMandateInput } from '../../api';
import { errorMessage } from '../../lib/errors';

export function useMandates({ appId, chatId }: { appId: string; chatId: string }) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.collaboration(appId, chatId);

  // ---- 委托任务：新建 (稳定 ID、冻结 anchorAt 与不可变快照重试) ----
  const [createMandateOpen, setCreateMandateOpen] = useState(false);
  const [mandateFrozenAnchorAt, setMandateFrozenAnchorAt] = useState<string>('');
  const mandateFrozenPayloadRef = useRef<CreateCollaborationMandateInput | null>(null);
  const [newMandateGoal, setNewMandateGoal] = useState('');
  const [newMandateMode, setNewMandateMode] = useState<'notify' | 'agent'>('agent');
  const [newMandatePrompt, setNewMandatePrompt] = useState('');
  const [newMandateFollowupId, setNewMandateFollowupId] = useState('');
  const [newSchedule, setNewSchedule] = useState<ScheduleDraft>(defaultScheduleDraft);
  const [newMandateCondition, setNewMandateCondition] = useState<
    'always' | 'followup_open' | 'no_progress'
  >('always');
  const [newMandateCatchup, setNewMandateCatchup] = useState<'skip' | 'coalesce'>('skip');
  const [mandateError, setMandateError] = useState<string | null>(null);

  const resetMandateForm = () => {
    mandateFrozenPayloadRef.current = null;
    createMandateMutation.reset();
    setMandateFrozenAnchorAt('');
    setNewMandateGoal('');
    setNewMandatePrompt('');
    setNewMandateFollowupId('');
    setNewSchedule(defaultScheduleDraft);
    setMandateError(null);
  };

  const openNewMandateDialog = () => {
    if (!createMandateOpen) {
      resetMandateForm();
      setMandateFrozenAnchorAt(new Date().toISOString());
      setCreateMandateOpen(true);
    }
  };

  const closeNewMandateDialog = () => {
    if (createMandateMutation.isPending) return;
    setCreateMandateOpen(false);
    resetMandateForm();
  };

  const createMandateMutation = useMutation({
    mutationFn: (payload: CreateCollaborationMandateInput) =>
      collaborationApi.createMandate(appId, chatId, payload),
    onSuccess: async () => {
      setCreateMandateOpen(false);
      resetMandateForm();
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error => setMandateError(errorMessage(error, '创建失败'))
  });

  const submitCreateMandate = () => {
    // 若已有冻结快照，直接重试使用该不可变快照，不重新从 state 组装
    if (mandateFrozenPayloadRef.current) {
      createMandateMutation.mutate(mandateFrozenPayloadRef.current);
      return;
    }

    // 首次提交：本地校验（校验失败允许编辑，不冻结）
    try {
      const goal = newMandateGoal.trim();
      const prompt = newMandatePrompt.trim();
      const timezone = newSchedule.timezone.trim();
      if (!goal) throw new Error('委托目标不能为空');
      if (!prompt) throw new Error('执行提示词不能为空');
      if (!timezone) throw new Error('时区不能为空（如 Asia/Shanghai）');
      const trigger = buildTrigger(newSchedule, mandateFrozenAnchorAt || new Date().toISOString());

      // ID 只在首次提交时生成一次，随冻结快照一起用于重试。
      const id = generateStableId('mandate');

      const payload: CreateCollaborationMandateInput = {
        id,
        goal,
        mode: newMandateMode,
        prompt,
        followupId: newMandateFollowupId.trim() || undefined,
        trigger,
        timezone,
        condition: newMandateCondition,
        catchupPolicy: newMandateCatchup
      };

      mandateFrozenPayloadRef.current = payload;
      createMandateMutation.mutate(payload);
    } catch (error) {
      setMandateError(errorMessage(error, '创建失败'));
    }
  };

  // ---- 委托任务：通用更新 (status / deliveryPaused) ----
  const updateMandateMutation = useMutation({
    mutationFn: (variables: {
      id: string;
      expectedRevision: number;
      patch: Omit<MandatePatch, 'expectedRevision'>;
    }) =>
      collaborationApi.updateMandate(appId, chatId, variables.id, {
        expectedRevision: variables.expectedRevision,
        ...variables.patch
      }),
    onSuccess: async () => {
      setMandateError(null);
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error =>
      setMandateError(
        isRevisionConflict(error)
          ? '委托任务已被他人更新（版本冲突），请刷新后重试。'
          : errorMessage(error, '更新失败')
      )
  });

  // ---- 委托任务：改期 / 调频对话框 ----
  const [editingScheduleMandate, setEditingScheduleMandate] = useState<CollaborationMandateDetail | null>(null);
  const [editSchedule, setEditSchedule] = useState<ScheduleDraft>(defaultScheduleDraft);
  const [editScheduleConflict, setEditScheduleConflict] = useState(false);
  const [editScheduleError, setEditScheduleError] = useState<string | null>(null);
  const [editScheduleAnchorAt, setEditScheduleAnchorAt] = useState('');
  const editScheduleFrozenPayloadRef = useRef<ScheduleEditRequest | null>(null);

  const openEditSchedule = (mandate: CollaborationMandateDetail) => {
    saveEditScheduleMutation.reset();
    editScheduleFrozenPayloadRef.current = null;
    setEditScheduleAnchorAt(mandate.schedule?.trigger.kind === 'interval' ? mandate.schedule.trigger.anchorAt : new Date().toISOString());
    setEditingScheduleMandate(mandate);
    setEditScheduleConflict(false);
    setEditScheduleError(null);
    const trig = mandate.schedule?.trigger;
    let patch: Partial<ScheduleDraft>;
    if (trig?.kind === 'interval') {
      patch = { triggerType: 'interval', intervalMinutes: Math.max(1, Math.round(trig.everySeconds / 60)) };
    } else if (trig?.kind === 'at') {
      patch = { triggerType: 'at', atTime: trig.localDateTime.slice(0, 16) };
    } else if (trig?.kind === 'cron') {
      patch = { triggerType: 'cron', cronExpr: trig.expression };
    } else {
      patch = { triggerType: 'interval', intervalMinutes: 60 };
    }
    setEditSchedule(prev => ({ ...prev, ...patch, timezone: mandate.schedule?.timezone || 'Asia/Shanghai' }));
  };

  const saveEditScheduleMutation = useMutation({
    mutationFn: (variables: ScheduleEditRequest) => {
      return collaborationApi.updateMandate(appId, chatId, variables.id, {
        expectedRevision: variables.expectedRevision,
        trigger: variables.trigger,
        timezone: variables.timezone
      });
    },
    onSuccess: async () => {
      editScheduleFrozenPayloadRef.current = null;
      setEditingScheduleMandate(null);
      setEditScheduleConflict(false);
      setEditScheduleError(null);
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error => {
      if (isRevisionConflict(error)) {
        setEditScheduleConflict(true);
      } else {
        setEditScheduleError(errorMessage(error, '改期/调频失败'));
      }
    }
  });

  // 背景刷新不改变草稿基准；结果未知的网络请求始终重试原 payload。
  const submitEditSchedule = () => {
    if (!editingScheduleMandate || saveEditScheduleMutation.isPending || editScheduleConflict) return;
    try {
      if (!editScheduleFrozenPayloadRef.current) {
        const timezone = editSchedule.timezone.trim();
        if (!timezone) throw new Error('时区不能为空（如 Asia/Shanghai）');
        editScheduleFrozenPayloadRef.current = {
          id: editingScheduleMandate.id,
          expectedRevision: editingScheduleMandate.revision,
          trigger: buildTrigger(editSchedule, editScheduleAnchorAt),
          timezone
        };
      }
      saveEditScheduleMutation.mutate(editScheduleFrozenPayloadRef.current);
    } catch (error) {
      setEditScheduleError(errorMessage(error, '改期/调频失败'));
      setEditScheduleConflict(false);
    }
  };
  const isMandateFormFrozen =
    createMandateMutation.isPending || Boolean(mandateFrozenPayloadRef.current);

  return {
    createMandateOpen,
    mandateFrozenPayloadRef,
    newMandateGoal,
    setNewMandateGoal,
    newMandateMode,
    setNewMandateMode,
    newMandatePrompt,
    setNewMandatePrompt,
    newMandateFollowupId,
    setNewMandateFollowupId,
    newSchedule,
    setNewSchedule,
    newMandateCondition,
    setNewMandateCondition,
    newMandateCatchup,
    setNewMandateCatchup,
    mandateError,
    setMandateError,
    openNewMandateDialog,
    closeNewMandateDialog,
    createMandateMutation,
    submitCreateMandate,
    updateMandateMutation,
    editingScheduleMandate,
    setEditingScheduleMandate,
    editSchedule,
    setEditSchedule,
    editScheduleConflict,
    setEditScheduleConflict,
    editScheduleError,
    setEditScheduleError,
    editScheduleFrozenPayloadRef,
    openEditSchedule,
    saveEditScheduleMutation,
    submitEditSchedule,
    isMandateFormFrozen
  };
}
