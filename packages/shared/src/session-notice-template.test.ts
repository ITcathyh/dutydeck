import { expect, it } from 'vitest';
import { renderSessionNotice } from './session-notice-template.js';

it('结果未知的提醒和结案通知只说一定会挡住本会话，同一仓库里的其他任务是可能被挡', () => {
  const overdue = renderSessionNotice({ kind: 'unknown_task_overdue' });
  expect(overdue.split('\n\n')[0]).toBe('这一轮的结果未知，已经超过 24 小时没人处理。它会挡住这个会话后面的消息；工作目录在 Git 仓库里时，也可能挡住同一仓库里其他会话的任务。');
  const abandoned = renderSessionNotice({ kind: 'unknown_task_abandoned' });
  expect(abandoned).toContain('不再挡住这个会话后面的消息和同一仓库里的其他任务。');
});
