import { defaultDriverProviders } from '../../../apps/server/src/driver-providers.js';
import { expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import type { AgentConfig, AgentDriver, NormalizedDriverEvent } from '@dutydeck/shared';
import { DutydeckRuntime } from './index.js';

const text = (value: string): NormalizedDriverEvent => ({ type: 'text', data: { text: value } });
const retryable: NormalizedDriverEvent = { type: 'error', data: { message: '上游暂时不可用', code: 'provider_no_model_reply', retryable: true } };
const fatal: NormalizedDriverEvent = { type: 'error', data: { message: '额度用完', code: 'claude_api_rate_limit', retryable: false } };
const unmarked: NormalizedDriverEvent = { type: 'error', data: { message: 'Agent error' } };
const idleTimeout: NormalizedDriverEvent = { type: 'error', data: { message: '10 分钟没有任何输出，已停止', code: 'AGENT_IDLE_TIMEOUT', timeoutMinutes: 10, retryable: true } };
const tool: NormalizedDriverEvent[] = [
  { type: 'tool_call', data: { id: 'call', name: 'Bash', status: 'running' } }, { type: 'tool_result', data: { id: 'call', name: 'Bash', status: 'completed', output: 'ok' } },
];
const end = (stopReason?: string): NormalizedDriverEvent => ({ type: 'completed', data: stopReason ? { stopReason } : {} });

async function run(protocol: 'acp' | 'pty-cli', events: NormalizedDriverEvent[]) {
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol, cwd: '/tmp', env: {}, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(), cleanupIntervalMs: 0,
    probe: () => ({ protocol, available: true, pause: false, resume: true }),
    driverFactory: (_agent, _protocol, emit) => ({
      start: vi.fn(async () => {}), resume: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), stop: vi.fn(async () => {}), isStopped: async () => true,
      send: vi.fn(async () => { for (const event of events) emit(event); }),
    }) as unknown as AgentDriver,
  });
  try {
    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: agent.id });
    const status = (await runtime.send(session.id, 'question')).status;
    return { status, errors: (await repos.events.list(session.id)).filter(event => event.type === 'error').map(event => (event.data as { message: string }).message) };
  } finally { await runtime.shutdown(); repos.close(); }
}

it.each(['acp', 'pty-cli'] as const)('%s: a retryable error followed by a finished answer completes the turn and stays on record', async protocol => {
  expect(await run(protocol, [retryable, text('先查一下'), ...tool, text('完整结论'), end('end_turn')])).toEqual({ status: 'completed', errors: ['上游暂时不可用'] });
  expect(await run(protocol, [text('先查一下'), retryable, retryable, text('完整结论'), end('end_turn')])).toMatchObject({ status: 'completed' });
});

it.each([
  ['nothing came after the error', [text('写到一半'), retryable, end('end_turn')], 'failed'],
  ['only a tool call came after the error', [text('写到一半'), retryable, ...tool, end('end_turn')], 'failed'],
  ['the turn broke again after answering', [retryable, text('写到一半'), retryable, end('end_turn')], 'failed'],
  ['the answer was cut off', [retryable, text('写到一半'), end('max_tokens')], 'failed'],
  ['the turn was refused', [retryable, text('写到一半'), end('refusal')], 'failed'],
  ['the turn ended without a normal end marker', [retryable, text('写到一半'), end()], 'failed'],
  ['the turn was interrupted', [retryable, text('写到一半'), end('cancelled')], 'interrupted'],
  ['the quota ran out', [fatal, text('部分内容'), end('end_turn')], 'failed'],
  ['a fatal error came before a retryable one', [fatal, retryable, text('部分内容'), end('end_turn')], 'failed'],
  ['the error does not say it can be retried', [unmarked, text('部分内容'), end('end_turn')], 'failed'],
  ['the turn was stopped for making no progress', [idleTimeout, text('部分内容'), end('idle_timeout')], 'failed'],
] as const)('does not hide a failed turn when %s', async (_label, events, status) => {
  for (const protocol of ['acp', 'pty-cli'] as const) expect((await run(protocol, [...events])).status, protocol).toBe(status);
});

it('does not move the last error back when an earlier one is replayed after a newer one', async () => {
  const at = (sourceId: string): NormalizedDriverEvent => ({ ...retryable, sourceId });
  for (const protocol of ['acp', 'pty-cli'] as const) {
    expect(await run(protocol, [at('error-1'), text('写到一半'), at('error-2'), at('error-1'), end('end_turn')]), protocol)
      .toMatchObject({ status: 'failed', errors: ['上游暂时不可用', '上游暂时不可用'] });
    expect(await run(protocol, [at('error-1'), at('error-2'), at('error-1'), text('完整结论'), end('end_turn')]), protocol).toMatchObject({ status: 'completed' });
  }
});
