import { describe, expect, it } from 'vitest';
import { sideQuestionReply, sideQuestionReplyStatus } from './side-question.js';

describe('side-question receipt lifecycle', () => {
  it.each([
    ['querying', '查询中'], ['no_facts', '无可核对事实'], ['answered', '已回答'], ['failed', '查询失败']
  ] as const)('renders an independent %s status', (status, label) => {
    const receipt = sideQuestionReply(status, '事实摘要');
    expect(receipt).toBe(`【旁问】[${label}] 事实摘要`);
    expect(sideQuestionReplyStatus(receipt)).toBe(status);
  });

  it('classifies legacy receipts without changing their text', () => {
    expect(sideQuestionReplyStatus('【旁问】正在核对本轮进度。')).toBe('querying');
    expect(sideQuestionReplyStatus('【旁问】这轮尚无可核对的公开进度。')).toBe('no_facts');
    expect(sideQuestionReplyStatus('【旁问】当前会话有 1 项排队。')).toBe('answered');
  });
});
