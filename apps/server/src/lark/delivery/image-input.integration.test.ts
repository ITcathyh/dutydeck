import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { createRepositories } from '@dutydeck/storage';
import { agentConfigSchema } from '@dutydeck/shared';
import '../../../../../tests/support/short-acpx-reply-drain.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import type { LarkCardService } from '../api/client.js';
import { TestLarkCoordinator } from '../coordinator/test-fixture.js';
import type { LarkMessageEvent } from '../listener/listener.js';

// A complete 1×1 GIF89a. Only the synthetic download fixture uses the encoded bytes.
const imageBase64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==';
const image = Buffer.from(imageBase64, 'base64');

it('lets the real ACP backend process read a materialized Feishu image without storing its bytes in the turn', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-image-'));
  const resourceRoot = join(cwd, 'attachments');
  const repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), driverIdleTimeoutMs: 0,
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }) });
  const agent = agentConfigSchema.parse({ id: 'fixture', name: 'Fixture ACP', command: process.execPath,
    args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd, timeout: 10, permissionMode: 'deny-all',
    env: { mock_acp_image_fixture: '1' } });
  const config: StoredLarkConfig = { appId: 'cli_fixture', appSecret: 'fake', workspace: cwd, defaultAgentId: agent.id,
    listening: true, fullTrustConfirmed: true, preInjectPrompt: '', permissionMode: 'ask', groupToolsEnabled: false,
    groupToolsAllowSend: false, pushIntervalMs: 60_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [],
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off' };
  const event: LarkMessageEvent = { messageId: 'om_image', chatId: 'oc_fixture', chatType: 'p2p', senderOpenId: 'ou_fixture',
    senderType: 'user', messageType: 'image', content: JSON.stringify({ image_key: 'img_fixture' }), mentions: [] };
  let sequence = 0;
  const deliver = async () => ({ messageId: `om_card_${++sequence}` });
  const service = { send: vi.fn(deliver), reply: vi.fn(deliver), update: vi.fn(async ({ messageId }: { messageId: string }) => ({ messageId })),
    addReaction: vi.fn(async () => ({ reactionId: 'reaction' })), deleteReaction: vi.fn(async () => {}),
    downloadMessageResource: vi.fn(async () => ({ data: image, contentType: 'image/png' })) };
  const coordinator = new TestLarkCoordinator(runtime, service as unknown as LarkCardService, { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    Math.random, 'ou_bot', undefined, repos.channelMappings, undefined, undefined, undefined, { store: repos.config, resourceRoot });
  try {
    await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    await runtime.initialize([agent]);
    await coordinator.initializeWorkflows(config);
    await coordinator.receive(event, config);
    const { record, task } = await vi.waitFor(async () => {
      const record = await coordinator.parts.core.inbox.lookup(config.appId, event.messageId);
      expect(record?.state, record?.error).toBe('accepted');
      const task = await repos.tasks.get!(record!.taskId!);
      expect(task?.status).toBe('completed');
      return { record: record!, task: task! };
    }, { timeout: 10_000 });

    expect(service.downloadMessageResource).toHaveBeenCalledExactlyOnceWith('om_image', 'img_fixture', 'image', expect.any(AbortSignal));
    const attempt = repos.execution.getTaskExecution(task.id)!.currentAttempt!;
    expect(attempt.settlement).toMatchObject({ kind: 'driver_result', outcome: 'completed' });
    const events = repos.execution.getAttemptEvents(attempt.attemptId, { afterSequence: 0, limit: 200 });
    const prefix = 'attachment receipt: ';
    const receiptText = events.flatMap(item => item.type === 'text' ? [item.data as { text?: string }] : [])
      .find(item => item.text?.startsWith(prefix))?.text;
    expect(receiptText).toBeDefined();
    const receipt = JSON.parse(receiptText!.slice(prefix.length));
    expect(receipt).toMatchObject({ path: expect.any(String), size: image.length, sha256: createHash('sha256').update(image).digest('hex') });
    expect(receipt.blockTypes).toContain('text');
    expect(basename(receipt.path)).toMatch(/\.gif$/);
    expect(record.resourceDirectories).toEqual([dirname(receipt.path)]);
    expect(dirname(dirname(receipt.path))).toBe(resourceRoot);
    expect(await readFile(receipt.path)).toEqual(image);
    expect(record.materials?.prompt).toContain(receipt.path);
    expect(task.executionContext?.agentPrompt).toContain(receipt.path);
    expect(JSON.stringify({ record, task, events })).not.toContain(imageBase64);
  } finally {
    coordinator.stop();
    await runtime.shutdown();
    repos.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);
