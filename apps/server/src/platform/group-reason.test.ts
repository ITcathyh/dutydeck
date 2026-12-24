import { describe, expect, it } from 'vitest';
import { groupSafeReason, groupSafeText } from './group-reason.js';
import { leakedRaw, rawFailures } from './group-reason.test-helpers.js';

describe('群里能放的失败原因', () => {
  it.each([
    ...rawFailures,
    'The operation was aborted due to timeout', 'EACCES', '',
    '打不开 ~/work/app', '目录 ../app/src 不存在', '文件 C:\\work 打不开', '会话 ses_1a2b3c 已关闭', '任务 task_42abcd 没有结束',
    `凭证 ${'a1'.repeat(16)} 失效`, '取消排队任务失败：TASK_NOT_QUEUED', '读取失败：connect refused', '找不到命令：pnpm run build'
  ])('原始报错换成固定说法：%j', reason => {
    expect(groupSafeReason(reason, '固定说法')).toBe('固定说法');
  });

  it.each([
    '当前账号没有操作此任务的权限。', '本月用量已达上限', '/grant 成员 Carol 解析不到', '模型 model-c 不在可选列表里，可选 model-a、model-b。',
    '已自动修复 3/3 轮，达到上限', '发送 /new 开一个新对话，再发一次。', '定时计划『Daily rebase』已停用'
  ])('写好的中文说明照原样：%j', reason => {
    expect(groupSafeReason(reason, '固定说法')).toBe(reason);
  });

  it('只换掉夹着的那一段，其余照原样', () => {
    for (const raw of rawFailures) {
      const text = groupSafeText(`计划没做成：${raw}。下次 10:00 再跑。`, [{ text: raw, group: '执行时出了问题' }]);
      expect(text).toBe('计划没做成：执行时出了问题。下次 10:00 再跑。');
      expect(leakedRaw(text)).toEqual([]);
    }
    expect(groupSafeText('没有原始报错', [{ text: '', group: 'x' }])).toBe('没有原始报错');
  });
});
