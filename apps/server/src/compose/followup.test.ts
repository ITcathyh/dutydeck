import { expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { createConclusionLookup } from './followup.js';

it('先用本群办完的同类事项，没有才按群里查询的范围找历史结论，并写明可能相关', async () => {
  const repos = createRepositories(':memory:');
  try {
    const scope = { appId: 'cli_a', chatId: 'oc_team' }, signal = { key: 'disk', title: '磁盘告警' };
    const search = vi.fn(async (): Promise<any[]> => []), find = createConclusionLookup(repos.collaboration, { search });
    expect(await find(scope, signal)).toBeUndefined();
    expect(search).toHaveBeenCalledWith('cli_a', { chatId: 'oc_team', group: true }, '磁盘告警', 1);
    search.mockResolvedValue([{ chatId: 'oc_other', group: '值班群', date: '2026-06-01', title: '磁盘', summary: '扩容后恢复' }]);
    expect(await find(scope, signal)).toBe('可能相关，2026-06-01「值班群」：扩容后恢复');
    await repos.collaboration.createFollowup({ id: 'f1', scope, goal: '磁盘告警', status: 'completed', result: '清理日志', progress: '', steps: [], sourceRefs: [], taskIds: [], externalRefs: [], fields: {}, createdBy: 'ou_a', updatedBy: 'ou_a', provenance: 'confirmed' });
    search.mockClear(); expect(await find(scope, signal)).toBe('清理日志'); expect(search).not.toHaveBeenCalled();
  } finally { repos.close(); }
});
