import { describe, expect, it } from 'vitest';
import { parseLarkCompareCommand } from './comparison-card.js';

const agents = ['alpha', 'beta', 'gamma'];

describe('/work compare 参数', () => {
  it('默认用当前话题的 Agent 做两份', () => {
    expect(parseLarkCompareCommand('修掉竞态', agents, 'beta')).toEqual({ goal: '修掉竞态', agentIds: ['beta', 'beta'] });
    expect(parseLarkCompareCommand('-- 修掉竞态', agents, 'unknown')).toEqual({ goal: '修掉竞态', agentIds: ['alpha', 'alpha'] });
  });

  it('接受 Agent 列表、份数和带引号的验证命令（含手机输入法的弯引号）', () => {
    expect(parseLarkCompareCommand("--agents alpha,beta,alpha --verify 'pnpm test \"a b\"' -- 任务 --times 不是选项", agents))
      .toEqual({ goal: '任务 --times 不是选项', agentIds: ['alpha', 'beta', 'alpha'], verificationCommand: 'pnpm test "a b"' });
    expect(parseLarkCompareCommand('--times 3 --verify “make check” -- 任务', agents, 'gamma'))
      .toEqual({ goal: '任务', agentIds: ['gamma', 'gamma', 'gamma'], verificationCommand: 'make check' });
  });

  it.each([
    ['', 'WORK_ITEM_GOAL_REQUIRED'], ['--times 2 --', 'WORK_ITEM_GOAL_REQUIRED'],
    ['--times 1 -- x', 'WORK_ITEM_COMPARE_USAGE'], ['--times 4 -- x', 'WORK_ITEM_COMPARE_USAGE'], ['--agents alpha -- x', 'WORK_ITEM_COMPARE_USAGE'],
    ['--agents alpha,beta --times 2 -- x', 'WORK_ITEM_COMPARE_USAGE'], ["--verify '' -- x", 'WORK_ITEM_COMPARE_USAGE'], ["--verify 'make -- x", 'WORK_ITEM_COMPARE_USAGE'],
    ['--force -- x', 'WORK_ITEM_COMPARE_USAGE'], ['--agents alpha,nobody -- x', 'WORK_ITEM_AGENT_NOT_FOUND']
  ])('拒绝 %j', (input, code) => {
    expect(() => parseLarkCompareCommand(input, agents)).toThrow(expect.objectContaining({ code }));
  });
});
