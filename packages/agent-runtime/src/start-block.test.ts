import { defaultDriverProviders } from '../../../apps/server/src/driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../tests/support/wait-for-defaults.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { runtimeStateKeys, type AgentConfig, type TaskRequestV1 } from '@dutydeck/shared';
import { DutydeckRuntime, type AgentDriver } from './index.js';

const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function open(path = ':memory:') {
  const repos = createRepositories(path, path === ':memory:' ? { newDatabaseAuthority: 'ledger_v1' } : undefined);
  if (path !== ':memory:') repos.execution.upgradeLegacy();
  const sent: string[] = [];
  const gates: Array<() => void> = [];
  let isOpen = false;
  const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_agent, _protocol, emit) => ({
      start: async () => {}, resume: async () => {}, stop: async () => {}, isStopped: async () => true, interrupt: async () => {},
      send: async (prompt: string) => {
        sent.push(prompt);
        if (!isOpen) await new Promise<void>(done => gates.push(done));
        emit({ type: 'text', data: { text: 'ok' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      }
    } satisfies AgentDriver) });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; isOpen = true; for (const done of gates.splice(0)) done(); await runtime.shutdown(); repos.close(); };
  cleanups.push(close);
  return { repos, runtime, sent, close, finish: () => { isOpen = true; for (const done of gates.splice(0)) done(); },
    withdraw: (key: string) => repos.config.set(runtimeStateKeys.startBlock.key('runtime', key), new Date().toISOString()),
    status: async (sessionId: string) => Object.fromEntries((await runtime.getTasks(sessionId)).map(task => [task.prompt, task.status])) };
}
const request = (sessionId: string, key: string, prompt = key): TaskRequestV1 => ({ version: 1, namespace: 'runtime', key, sessionId, actor: { kind: 'unspecified' }, prompt, mode: 'queue', skills: [], options: {}, sources: [], sourcePayload: {} });

describe('withdrawn requests', () => {
  it('never starts a withdrawn request, including one recorded before it was accepted', async () => {
    const h = await open();
    await h.runtime.initialize([agent]);
    const { id } = await h.runtime.start({ agentId: 'mock' });
    await h.withdraw('early');
    await h.runtime.dispatchRequest(request(id, 'first'));
    await h.runtime.dispatchRequest(request(id, 'early'));
    await h.runtime.dispatchRequest(request(id, 'late'));
    await h.runtime.dispatchRequest(request(id, 'last'));
    await h.withdraw('late');
    h.finish();
    await vi.waitFor(async () => expect(await h.status(id)).toEqual({ first: 'completed', early: 'cancelled', late: 'cancelled', last: 'completed' }));
    expect(h.sent).toEqual(['first', 'last']);
  });

  it('keeps the withdrawal across a restart, before any channel is connected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dutydeck-start-block-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'test.sqlite');
    const before = await open(path);
    await before.runtime.initialize([agent]);
    const { id } = await before.runtime.start({ agentId: 'mock' });
    before.runtime.setQueueHeld(true);
    await before.runtime.dispatchRequest(request(id, 'recalled'));
    await before.runtime.dispatchRequest(request(id, 'kept'));
    await before.withdraw('recalled');
    await before.close();
    const after = await open(path);
    after.finish();
    await after.runtime.initialize([agent]);
    await vi.waitFor(async () => expect(await after.status(id)).toEqual({ recalled: 'cancelled', kept: 'completed' }));
    expect(after.sent).toEqual(['kept']);
  });
});
