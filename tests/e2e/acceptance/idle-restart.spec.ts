import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchIsolatedTestServer, TASK_POLL_INTERVALS, type LaunchIsolatedTestServerOptions, type TestServerInstance } from './harness.js';

test.describe('A message sent after the service was killed while its session was idle', () => {
  let instance: TestServerInstance | undefined;
  test.setTimeout(120_000);
  test.afterEach(async () => { await instance?.cleanup(); instance = undefined; });

  const open = async (permissionMode: 'full-trust' | 'ask', options: LaunchIsolatedTestServerOptions = {}) => {
    const server = instance = await launchIsolatedTestServer({ prefix: 'dutydeck-idle-restart-', ...options });
    const created = await server.request('POST', '/api/sessions', { agentId: 'claude-code', permissionMode });
    expect(created.status, created.text).toBeLessThan(300);
    const id = created.json.id as string;
    const send = async (prompt: string) => {
      const sent = await server.request('POST', `/api/sessions/${id}/send`, { prompt });
      expect(sent.status, sent.text).toBe(202);
      return sent.json.task.id as string;
    };
    const status = async (task: string) => (await server.request('GET', `/api/sessions/${id}/tasks`)).json.find((item: { id: string }) => item.id === task)?.status;
    const settles = (task: string, expected = 'completed') => expect.poll(() => status(task), { timeout: 40_000, intervals: TASK_POLL_INTERVALS }).toBe(expected);
    const tmux = (...args: string[]) => execFileSync(join(server.binDir, 'tmux'), args, { encoding: 'utf8' }).trim();
    const pane = () => tmux('list-panes', '-a', '-F', '#{pane_id} #{pane_pid}');
    /** 假 CLI 自己记下的用户输入，用来核对没有重复发送。 */
    const inputs = (prompt: string) => {
      const root = join(server.dataDir, 'claude', 'projects');
      return readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.jsonl'))
        .flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)))
        .filter(entry => entry.type === 'user' && String(entry.message?.content).includes(prompt)).length;
    };
    return { server, id, send, status, settles, tmux, pane, inputs };
  };

  for (const permissionMode of ['full-trust', 'ask'] as const) {
    test(`runs once in the surviving terminal (${permissionMode})`, async () => {
      const f = await open(permissionMode);
      await f.settles(await f.send('first message'));
      const before = f.pane();
      await f.server.crashAndRestart();
      expect(f.pane()).toBe(before);
      await f.settles(await f.send('second message'));
      expect(f.pane()).toBe(before);
      // 接回之后再被杀一次，同样能接着用。
      await f.server.crashAndRestart();
      await f.settles(await f.send('third message'));
      expect(f.pane()).toBe(before);
      expect(['first message', 'second message', 'third message'].map(f.inputs)).toEqual([1, 1, 1]);
    });
  }

  test('starts a new terminal when the original one is gone too', async () => {
    const f = await open('full-trust');
    await f.settles(await f.send('first message'));
    // 先冻结服务，它就看不到终端消失，只能在重启后自己核对。
    f.server.server.kill('SIGSTOP');
    f.tmux('kill-server');
    await f.server.crashAndRestart();
    await f.settles(await f.send('second message'));
    expect(['first message', 'second message'].map(f.inputs)).toEqual([1, 1]);
  });

  test('still waits for a person when the turn before the kill has an unknown result', async () => {
    let release = '';
    const f = await open('ask', { beforeLaunch: ({ dataDir }) => { release = join(dataDir, 'release'); return { extraEnv: { MOCK_CLAUDE_RELEASE_FILE: release } }; } });
    const first = await f.send('first message');
    await expect.poll(() => f.tmux('list-sessions', '-F', '#{@dutydeck_turn_id}'), { timeout: 40_000 }).not.toBe('');
    expect(f.inputs('first message')).toBe(1);
    // 冻结服务后换掉终端上的轮次标记：重启后认不出原来那一轮，结果只能记为未知。
    f.server.server.kill('SIGSTOP');
    f.tmux('set-option', '-t', f.pane().split(' ')[0]!, '@dutydeck_turn_id', 'another-turn');
    await f.server.crashAndRestart();
    await f.settles(first, 'reconcile_required');
    // 原来那一轮随后做完、终端回到空闲，也不能据此放行后面的消息。
    writeFileSync(release, '');
    await expect.poll(() => f.tmux('capture-pane', '-p', '-t', f.pane().split(' ')[0]!)).toContain('Worked for');
    const second = await f.send('second message');
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(await f.status(first)).toBe('reconcile_required');
    expect(await f.status(second)).toBe('queued');
    expect(['first message', 'second message'].map(f.inputs)).toEqual([1, 0]);
  });
});
