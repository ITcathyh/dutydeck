import type { UseQueryResult } from '@tanstack/react-query';
import { isApiConflict, type CollaborationOverview, type CollaborationParticipation } from '../../api';

export type ActiveTab = 'settings' | 'followups' | 'mandates' | 'actions' | 'decisions';

export const participationLabels: Record<CollaborationParticipation, { title: string; desc: string }> = {
  off: { title: '保持原行为 (off)', desc: '沿用原群参与规则' },
  observe: { title: '只观察 (observe)', desc: '记录群聊事件上下文与候选，但不主动发言' },
  selective: { title: '按需参与 (selective)', desc: '有充分根据且获得授权时，主动提供协作与反馈' },
  eager: { title: '积极参与 (eager)', desc: '除了明显对别人说的、表情和致谢，群里真人的消息都接' }
};

export const isRevisionConflict = (error: unknown) =>
  isApiConflict(error) || isApiConflict(error, ['COLLABORATION_REVISION_CONFLICT']);

/**
 * 排除内部 command 及执行动作；只包含真实的外部协作动作
 */
export function isExternalCollaborationAction(kind: string): boolean {
  if (kind.startsWith('command:') || kind === 'agent_execution' || kind === 'schedule_agent') {
    return false;
  }
  return (
    kind === 'participation.reply' ||
    kind === 'schedule_delivery' ||
    kind.startsWith('extension:')
  );
}

/**
 * datetime-local 如果没有秒，自动补充 :00
 */
export function normalizeLocalDateTime(dt: string): string {
  const trimmed = dt.trim();
  if (!trimmed) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}:00`;
  }
  return trimmed;
}

export function generateStableId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export type OverviewQuery = UseQueryResult<CollaborationOverview, Error>;
