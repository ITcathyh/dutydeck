import { expect, it } from 'vitest';
import { renderSessionNotice } from './session-notice-template.js';

it('结果未知的提醒和结案通知不论工作目录是不是 Git 仓库都成立', () => {
  const overdue = renderSessionNotice({ kind: 'unknown_task_overdue' });
  expect(overdue.split('\n\n')[0]).toBe('这一轮的结果未知，已经超过 24 小时没人处理。它会挡住这个会话后面的消息，也会挡住在同一工作目录里执行的其他会话；工作目录在 Git 仓库里时，整个仓库都算同一个工作目录。');
  const abandoned = renderSessionNotice({ kind: 'unknown_task_abandoned' });
  expect(abandoned).toContain('不再挡住这个会话后面的消息，也不再挡住其他会话。');
  for (const text of [overdue, abandoned]) expect(text).not.toMatch(/同一仓库/);
});
