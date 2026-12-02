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
