import { isTerminalTaskStatus, type NodeDispatch, type NodeSummary } from '@dutydeck/shared';
import { formatRecordedTime } from '../lib/format-time';
import { instanceHomePath } from '../lib/instance';
import { MACHINE_OFFLINE_TEXT } from '../sessions/status';

export const nodeSessionPath = (nodeId: string, sessionId: string) => `${instanceHomePath(nodeId)}sessions/${encodeURIComponent(sessionId)}`;

const taskStatusTexts: Record<NonNullable<NodeDispatch['taskStatus']>, string> = {
  queued: '排队中', running: '执行中', reconcile_required: '等你核对', completed: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消'
};

/** 机器离线时，除了已经有结果的任务，都只能说状态未知：不判失败，也不会重新执行。 */
export function dispatchStatusText(dispatch: NodeDispatch, online: boolean): string {
  switch (dispatch.state) {
    case 'queued': return online ? '正在发送' : '等机器上线后开始';
    case 'delivering': return online ? '等机器确认' : MACHINE_OFFLINE_TEXT;
    case 'accepted':
      if (isTerminalTaskStatus(dispatch.taskStatus)) return taskStatusTexts[dispatch.taskStatus];
      return online ? taskStatusTexts[dispatch.taskStatus ?? 'queued'] : MACHINE_OFFLINE_TEXT;
    case 'failed': return '没有执行';
    case 'cancelled': return '已取消';
    case 'unknown': return '结果未知';
  }
}

export const nodeSeenText = (node: NodeSummary) => node.online ? '在线' : node.lastSeenAt ? `离线，最近在线：${formatRecordedTime(node.lastSeenAt)}` : '还没有连上过';
