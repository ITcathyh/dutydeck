import { normalizeLocalDateTime } from './collaboration-utils';
import type { ScheduleTrigger } from '../../api';

export type ScheduleEditRequest = { id: string; expectedRevision: number; trigger: ScheduleTrigger; timezone: string };

export type MandatePatch = {
  expectedRevision: number;
  status?: 'active' | 'paused' | 'cancelled' | 'completed';
  deliveryPaused?: boolean;
  trigger?: ScheduleTrigger;
  timezone?: string;
};

export type ScheduleDraft = {
  triggerType: 'interval' | 'at' | 'cron';
  intervalMinutes: number;
  atTime: string;
  cronExpr: string;
  timezone: string;
};

export const defaultScheduleDraft: ScheduleDraft = {
  triggerType: 'interval',
  intervalMinutes: 60,
  atTime: '',
  cronExpr: '0 9 * * *',
  timezone: 'Asia/Shanghai'
};

export function buildTrigger(draft: ScheduleDraft, anchorAt: string): ScheduleTrigger {
  if (draft.triggerType === 'interval') {
    const minutes = Math.floor(draft.intervalMinutes);
    if (isNaN(minutes) || minutes < 1) {
      throw new Error('执行间隔必须至少为 1 分钟');
    }
    return {
      kind: 'interval',
      everySeconds: minutes * 60,
      anchorAt
    };
  }
  if (draft.triggerType === 'at') {
    const normalized = normalizeLocalDateTime(draft.atTime);
    if (!normalized || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(normalized)) {
      throw new Error('请选择有效的单次触发时间');
    }
    return { kind: 'at', localDateTime: normalized };
  }
  if (!draft.cronExpr.trim()) {
    throw new Error('Cron 表达式不能为空');
  }
  return { kind: 'cron', expression: draft.cronExpr.trim() };
}
