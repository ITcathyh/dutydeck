import { collapsiblePanel } from '../../bots/card/card-elements.js';
import type { AgentEvent } from '@dutydeck/shared';
import { isLarkBackgroundSnapshot } from './task-events.js';
import type { LarkCardElement } from './renderer-errors.js';

const kindLabels = new Map([['agent', '子 Agent'], ['shell', '后台命令'], ['monitor', '监控']]);
const stateLabels = new Map([
  ['running', '运行中'], ['failed', '失败'], ['expired', '到期，停止待确认'],
  ['completed', '已完成'], ['stopped', '已停止'], ['killed', '已终止']
]);
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
});

interface BackgroundTask {
  kind?: string;
  state?: string;
  attributedInputId?: string;
}

interface BackgroundSnapshot {
  count?: number;
  mainTurnEnded?: boolean;
  nativeInputId?: string;
  nativeInputEnded?: boolean;
  receiptInputId?: string;
  tasks?: BackgroundTask[];
}

export function backgroundWorkElements(events: AgentEvent[], terminal: boolean): LarkCardElement[] {
  const latest = [...events].reverse().find(isLarkBackgroundSnapshot);
  if (!latest) return [];
  const data = latest.data as BackgroundSnapshot;
  const input = latest.taskId && latest.attemptId && data.nativeInputId && data.nativeInputId === data.receiptInputId
    ? data.nativeInputId : undefined;
  const tasks = input && Array.isArray(data.tasks) ? data.tasks.filter(task => task?.attributedInputId === input && kindLabels.has(task.kind ?? '')) : [];
  const running = tasks.filter(task => task.state === 'running').length;
  const failed = tasks.filter(task => task.state === 'failed').length;
  const unknown = tasks.filter(task => !stateLabels.has(task.state ?? '') || task.state === 'expired').length;
  const completed = tasks.filter(task => task.state === 'completed').length;
  const stopped = tasks.filter(task => task.state === 'stopped' || task.state === 'killed').length;
  const count = typeof data.count === 'number' && Number.isSafeInteger(data.count) && data.count >= 0 ? data.count : 0;
  if (!tasks.length && !count) return [];

  const at = Date.parse(latest.timestamp);
  const summary = [
    (terminal || data.mainTurnEnded === true) && (Number.isFinite(at) ? `截至 ${clock.format(at)}` : '最后已知状态'),
    tasks.length > 0 && data.nativeInputEnded === true && '主回合已结束',
    running > 0 && `后台子任务运行中（${running}）`,
    failed > 0 && `失败 ${failed} 项`,
    unknown > 0 && `待确认 ${unknown} 项`,
    completed > 0 && `已确认完成 ${completed} 项`,
    stopped > 0 && `已停止 ${stopped} 项`,
    count > running && `本会话后台子任务运行中（${count}）`
  ].filter(Boolean).join(' · ');
  const elements: LarkCardElement[] = [{
    tag: 'markdown', element_id: 'background_work', content: summary, text_size: 'notation', margin: '4px 0px'
  }];
  if (tasks.length) {
    const active = (task: BackgroundTask) => ['completed', 'stopped', 'killed'].includes(task.state ?? '') ? 1 : 0;
    const lines = [...tasks].sort((a, b) => active(a) - active(b)).slice(0, 8)
      .map(task => `- ${kindLabels.get(task.kind!)} · ${stateLabels.get(task.state ?? '') ?? '状态待确认'}`);
    if (tasks.length > lines.length) lines.push(`另有 ${tasks.length - lines.length} 项未展开`);
    elements.push(collapsiblePanel('background_work_details', { tag: 'markdown', content: '后台任务详情', text_size: 'notation' },
      [{ tag: 'markdown', content: lines.join('\n'), text_size: 'notation' }], { expanded: false }));
  }
  return elements;
}
