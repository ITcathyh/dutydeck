import { expect, it, vi } from 'vitest';
import { disputeTeamMemory } from './team-memory.js';

const call = (requester: string | undefined) => {
  const dispute = vi.fn(async () => ({ status: 'removed' }));
  return { dispute, input: { binding: { appId: 'cli_a', chatId: 'oc_a', chatType: 'group', sessionId: 'ses_1' }, capabilities: { requestTurn: () => ({ taskId: 'task_1', attemptId: 'attempt_1' }) }, teamMemory: { memory: { dispute }, person: async () => requester } } as unknown as Parameters<typeof disputeTeamMemory>[0] };
};

it('停用要有核实过的真人发起人和原因；定时任务、其他机器人发起的轮次一律拒绝', async () => {
  const automatic = call(undefined);
  await expect(disputeTeamMemory(automatic.input, { number: '3', reason: '过期了' })).rejects.toMatchObject({ code: 'TEAM_MEMORY_PERSON_REQUIRED' });
  expect(automatic.dispute).not.toHaveBeenCalled();
  const person = call('ou_1');
  for (const bad of [{ number: 'x', reason: '过期了' }, { number: '3' }, { number: '3', reason: ' ' }]) await expect(disputeTeamMemory(person.input, bad)).rejects.toMatchObject({ statusCode: 400 });
  expect(await disputeTeamMemory(person.input, { number: '#3', reason: ' 过期\n了 ' })).toMatchObject({ number: 3, status: '已移除' });
  expect(person.dispute).toHaveBeenCalledWith('cli_a', { chatId: 'oc_a', group: true, requester: 'ou_1' }, 3, '过期 了');
});
