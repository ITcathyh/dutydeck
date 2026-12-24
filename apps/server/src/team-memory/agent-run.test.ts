import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig, AgentEvent, StoredLarkConfig } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { defaultDriverProviders } from '../driver-providers.js';
import { createTeamMemoryAgent } from './agent-run.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function setup(agents: object[] = [{ id: 'claude-code', name: 'Claude', protocol: 'pty-cli' }], timeoutMs?: number) {
  const root = mkdtempSync(join(tmpdir(), 'dutydeck-team-memory-run-')); directories.push(root);
  let emit!: (event: AgentEvent) => void;
  const runtime = { listAgents: async () => agents as never, start: vi.fn(async (_input: object) => ({ id: 'ses_1' }) as never), dispatch: vi.fn(async () => ({ id: 'task_1', status: 'running' })), stop: vi.fn(async () => {}),
    subscribe: (_id: string, listener: (event: AgentEvent) => void) => { emit = listener; return () => {}; } };
  return { runtime, root, agent: createTeamMemoryAgent({ runtime, repos: {} as never, root, refusal: async () => undefined, ...(timeoutMs ? { timeoutMs } : {}) }), emit: (event: object) => emit(event as AgentEvent) };
}

it('出现工具调用就中止、停掉会话，这次结果作废；会话用独立的后台来源', async () => {
  const { runtime, root, agent, emit } = setup();
  const result = agent.run({ agentId: 'claude-code', appId: 'cli_a', prompt: '整理', signal: new AbortController().signal }).catch(error => error);
  await vi.waitFor(() => expect(runtime.dispatch).toHaveBeenCalled());
  emit({ type: 'tool_call', data: { name: 'Bash' } });
  expect(await result).toMatchObject({ code: 'TEAM_MEMORY_TOOL_USED' });
  expect(runtime.stop).toHaveBeenCalledWith('ses_1');
  expect(runtime.start.mock.calls[0]![0]).toMatchObject({ source: 'lark-team-memory', sourceId: 'cli_a:team-memory', permissionMode: 'ask', cwd: expect.stringContaining(join(root, 'run-')) });
});

it('Agent 和模型依次回落；关不掉工具的、不存在的不能用并说明怎么办', async () => {
  const { agent } = setup([{ id: 'claude-code', name: 'Claude', protocol: 'pty-cli' }, { id: 'codex', name: 'Codex', protocol: 'acp' }]);
  const resolve = (patch: Partial<StoredLarkConfig>) => agent.resolve({ appId: 'cli_a', ...patch } as StoredLarkConfig);
  expect(await resolve({ defaultAgentId: 'codex', memoryAgentId: 'codex', memoryModel: 'small', teamMemoryAgentId: 'claude-code' })).toEqual({ agentId: 'claude-code', model: 'small', ready: true });
  expect(await resolve({ defaultAgentId: 'claude-code', defaultModel: 'main' })).toEqual({ agentId: 'claude-code', model: 'main', ready: true });
  for (const patch of [{ defaultAgentId: 'codex' }, { teamMemoryAgentId: 'gone', defaultAgentId: 'claude-code' }, {}]) expect(await resolve(patch)).toMatchObject({ ready: false, reason: expect.stringContaining('团队记忆 Agent') });
});

it('超时先说现象，再说第一次使用要在上级目录确认信任', async () => {
  const { root, agent } = setup(undefined, 20);
  await expect(agent.run({ agentId: 'claude-code', appId: 'cli_a', prompt: '整理', signal: new AbortController().signal })).rejects.toMatchObject({
    code: 'TEAM_MEMORY_RUN_FAILED', message: `整理用的 Agent 超时没有返回。第一次使用请先在 ${root} 手动启动一次该 Agent 并确认信任。` });
});

it('成功时一直用同一个目录，失败一次后换新的，新实例不用旧实例的目录；数据目录在 Git 仓库里也不挡后面的会话', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dutydeck-team-memory-run-')), root = join(directory, 'team-memory'); directories.push(directory);
  for (const name of ['objects', 'refs']) mkdirSync(join(directory, '.git', name), { recursive: true });
  writeFileSync(join(directory, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const repos = createRepositories(join(directory, 'state.db'), { newDatabaseAuthority: 'ledger_v1' }), used: string[] = [];
  let hang: AbortController | undefined;
  const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), cleanupIntervalMs: 0, probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (agent, _protocol, emit) => {
      let stopped = false, release = () => {};
      used.push(agent.cwd);
      return { start: async () => {}, resume: async () => {}, interrupt: async () => {}, stop: async () => { stopped = true; release(); }, isStopped: () => stopped, send: async () => {
        if (hang) { hang.abort(new Error('中止')); return new Promise<void>(resolve => { release = resolve; }); }
        emit({ type: 'text', data: { text: '结果' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      } };
    } });
  onTestFinished(async () => { await runtime.shutdown(); repos.close(); });
  await runtime.initialize([{ id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd: directory, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false } as AgentConfig]);
  const create = () => createTeamMemoryAgent({ runtime, repos, root, refusal: async () => undefined });
  const run = (agent: ReturnType<typeof create>, signal = new AbortController().signal) => agent.run({ agentId: 'mock', appId: 'cli_a', prompt: '整理', signal });
  const agent = create();
  expect([await run(agent), await run(agent)]).toEqual(['结果', '结果']);
  hang = new AbortController();
  await expect(run(agent, hang.signal)).rejects.toThrow('中止');
  hang = undefined;
  expect(repos.execution.getReconcileRequiredAttempts()).toHaveLength(1);
  expect([await run(agent), await run(agent), await run(create())]).toEqual(['结果', '结果', '结果']);
  const [first, second, failed, next, again, fresh] = used;
  expect([second, failed, again]).toEqual([first, first, next]);
  expect(new Set([first, next, fresh]).size).toBe(3);
  expect([first, next, fresh].map(path => dirname(path!))).toEqual([root, root, root]);
  expect(existsSync(first!)).toBe(true);
});
