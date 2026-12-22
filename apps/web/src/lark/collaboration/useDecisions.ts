import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '../../queries';
import { collaborationApi, type CollaborationDecision, type CollaborationReplayResponse } from '../../api';
import { errorMessage } from '../../lib/errors';

export function useDecisions({ appId, chatId }: { appId: string; chatId: string }) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.collaboration(appId, chatId);

  // ---- 决策纠正与回放 ----
  const [feedbackDecision, setFeedbackDecision] = useState<CollaborationDecision | null>(null);
  const [feedbackCorrection, setFeedbackCorrection] = useState('');
  const [feedbackExpectedAction, setFeedbackExpectedAction] = useState<
    'silent' | 'reply' | 'act' | ''
  >('');
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const addFeedbackMutation = useMutation({
    mutationFn: (variables: {
      decisionId: string;
      correction: string;
      expectedAction?: 'silent' | 'reply' | 'act';
    }) =>
      collaborationApi.addFeedback(appId, chatId, variables.decisionId, {
        correction: variables.correction,
        expectedAction: variables.expectedAction
      }),
    onSuccess: async () => {
      setFeedbackDecision(null);
      setFeedbackCorrection('');
      setFeedbackExpectedAction('');
      setFeedbackError(null);
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error => setFeedbackError(errorMessage(error, '提交失败'))
  });

  const [replayResult, setReplayResult] = useState<CollaborationReplayResponse | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const replayMutation = useMutation({
    mutationFn: (decisionIds: string[]) =>
      collaborationApi.replay(appId, chatId, { decisionIds }),
    onSuccess: data => {
      setReplayResult(data);
      setReplayError(null);
    },
    onError: error => setReplayError(errorMessage(error, '回放失败'))
  });

  return {
    feedbackDecision,
    setFeedbackDecision,
    feedbackCorrection,
    setFeedbackCorrection,
    feedbackExpectedAction,
    setFeedbackExpectedAction,
    feedbackError,
    setFeedbackError,
    addFeedbackMutation,
    replayResult,
    replayError,
    replayMutation
  };
}
