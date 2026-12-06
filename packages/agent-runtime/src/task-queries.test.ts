import { expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { defaultDriverProviders } from '../../../apps/server/src/driver-providers.js';
import { DutydeckRuntime } from './index.js';

it('reads a single task in its own session with the same public fields as the task list', async () => {
  const repos = createRepositories(':memory:');
  try {
    const at = '2026-11-01T00:00:00.000Z';
    const skill = { name: 'fixture', path: '/fixture/SKILL.md', source: 'workspace', digest: 'fixture-digest', mode: 'prompt' } as const;
    await repos.tasks.save({
      id: 'task', sessionId: 'session', prompt: 'fixture', status: 'queued', createdAt: at, updatedAt: at,
      queuePosition: 1, executionContext: { agentPrompt: 'private execution input', skillDeliveries: [skill] }
    });
    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), cleanupIntervalMs: 0 });
    const [expected] = await runtime.getTasks('session');
    const list = vi.spyOn(repos.tasks, 'listBySession');

    expect(expected).toMatchObject({ id: 'task', skillDeliveries: [skill], canEditQueued: false });
    expect(expected).not.toHaveProperty('executionContext');
    expect(expected).not.toHaveProperty('queuePosition');
    await expect(runtime.getTask('session', 'task')).resolves.toEqual(expected);
    await expect(runtime.getTask('another-session', 'task')).resolves.toBeUndefined();
    await expect(runtime.getTask('session', 'missing')).resolves.toBeUndefined();
    expect(list).not.toHaveBeenCalled();

    repos.tasks.get = undefined;
    await expect(runtime.getTask('session', 'task')).resolves.toEqual(expected);
    expect(list).toHaveBeenCalledExactlyOnceWith('session');
  } finally {
    repos.close();
  }
});

it('projects only queued prompts in receipt order without opening the task history', async () => {
  const repos = createRepositories(':memory:');
  try {
    const tied = '2026-11-01T00:00:00.001Z';
    const older = '2026-11-01T00:00:00.000Z';
    const queued = { sessionId: 'session', status: 'queued', createdAt: tied, updatedAt: tied,
      executionContext: { agentPrompt: 'private execution input', actorId: 'private actor' } } as const;
    await repos.tasks.save({ ...queued, id: 'z-tied-first', prompt: '收到的第一条同时间任务', queuePosition: 9 });
    await repos.tasks.save({ ...queued, id: 'a-tied-second', prompt: '收到的第二条同时间任务', queuePosition: 1 });
    await repos.tasks.save({ ...queued, id: 'older', prompt: '较早的任务', createdAt: older, queuePosition: 12 });
    await repos.tasks.save({ ...queued, id: 'done', prompt: '以前的任务正文', status: 'completed' });
    await repos.tasks.save({ ...queued, id: 'other-session', sessionId: 'another', prompt: '其他会话的任务' });

    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), cleanupIntervalMs: 0 });
    const expected = (await runtime.getTasks('session')).filter(task => task.status === 'queued').map(({ id, prompt }) => ({ id, prompt }));
    expect(expected.map(task => task.id)).toEqual(['older', 'z-tied-first', 'a-tied-second']);
    const list = vi.spyOn(repos.tasks, 'listBySession');
    await expect(runtime.getQueuedTaskPrompts('session')).resolves.toEqual(expected);
    await repos.tasks.save({ ...queued, id: 'done-only', sessionId: 'finished', prompt: '不再显示的历史正文', status: 'completed' });
    await expect(runtime.getQueuedTaskPrompts('finished')).resolves.toEqual([]);
    expect(list).not.toHaveBeenCalled();

    repos.tasks.listQueuedPrompts = undefined;
    await expect(runtime.getQueuedTaskPrompts('session')).resolves.toEqual(expected);
    expect(list).toHaveBeenCalledExactlyOnceWith('session');
  } finally {
    repos.close();
  }
});
