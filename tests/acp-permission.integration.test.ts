import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { createRepositories } from '@dutydeck/storage';
import { agentConfigSchema } from '@dutydeck/shared';
import { buildApp } from '../apps/server/src/app.js';
import { defaultDriverProviders } from '../apps/server/src/driver-providers.js';
import './support/short-acpx-reply-drain.js';

it('binds Web decisions to one ACP permission RPC even when the same turn reuses a tool id', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-permission-rpc-'));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }) });
  const app = await buildApp(runtime);
  const agent = agentConfigSchema.parse({ id: 'permission-rpc', name: 'Mock ACP', command: process.execPath,
    args: [resolve('tests/fixtures/mock-acp-agent.mjs')], cwd, protocol: 'acp', permissionMode: 'ask', timeout: 10 });
  const allow = { kind: 'allow_once', name: 'Allow', optionId: 'yes' };
  const deny = { kind: 'reject_once', name: 'Deny', optionId: 'no' };
  const always = { kind: 'allow_always', name: 'Always', optionId: 'always' };
  try {
    await runtime.initialize([agent]);
    const session = await runtime.start({ agentId: agent.id, cwd, permissionMode: 'ask' });
    const decide = (id: string, approved: boolean) => app.inject({ method: 'POST',
      url: `/api/sessions/${session.id}/permissions/${id}`, payload: { approved } });
    const pending = () => runtime.getPendingPermissions(session.id)[0];
    const sending = runtime.send(session.id, 'native choices: ' + JSON.stringify([
      { rawInput: { command: 'pwd' }, options: [allow, deny] },
      { rawInput: { command: 'ls' }, options: [allow, deny] },
      { rawInput: { command: 'date' }, options: [always, deny] },
      { rawInput: { command: 'echo --token\nwhoami' }, options: [allow, deny] }
    ]));
    await expect.poll(() => pending()?.operation?.command).toBe('pwd');
    const first = pending()!;
    expect((await decide(first.id, false)).statusCode).toBe(200);
    await expect.poll(() => pending()?.operation?.command).toBe('ls');
    const second = pending()!;
    expect(second.toolCallId).toBe(first.toolCallId);
    expect(second.id).not.toBe(first.id);
    expect((await decide(first.id, true)).statusCode).toBe(404);
    expect(pending()?.id).toBe(second.id);
    expect((await decide(second.id, true)).statusCode).toBe(200);
    for (const disclosure of ['unsupported', 'hidden']) {
      await expect.poll(() => pending()?.operation?.disclosure).toBe(disclosure);
      const current = pending()!;
      expect((await decide(current.id, true)).statusCode).toBe(409);
      expect((await decide(current.id, false)).statusCode).toBe(200);
    }
    expect((await sending).status).toBe('completed');
  } finally {
    await app.close();
    await runtime.shutdown();
    repos.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);
