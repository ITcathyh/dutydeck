import { defaultDriverProviders } from '../../apps/server/src/driver-providers.js';
import { expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import type { AgentConfig } from '@dutydeck/shared';
import { LarkMessageCoordinator } from '../../apps/server/src/lark/coordinator/coordinator.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../apps/server/src/bots/config.js';
import { chatFactsKey } from '../../apps/server/src/bots/group-facts.js';
import { LarkMemoryStore } from '../../apps/server/src/memory/store.js';
import { LarkMemoryProjection } from '../../apps/server/src/memory/view.js';

export async function memoryCoordinatorHarness(cleanups: Array<() => Promise<void> | void>, appIds: string[], chatIds: string[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-memory-'));
  const repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const prompts: string[] = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => {
      const driver: AgentDriver = {
        isIdle: () => true, hasBackgroundWork: () => false,
        start: async () => {}, resume: async () => {}, stop: async () => {}, interrupt: async () => {},
        send: async prompt => {
          prompts.push(typeof prompt === 'string' ? prompt : prompt.prompt);
          emit({ type: 'text', data: { text: '工作已完成' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        }
      };
      return driver;
    }
  });
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const config: StoredLarkConfig = { appId: 'cli_memory', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true, memoryEnabled: true,
    urgentEnabled: false, pinLongTasks: false, completionReactionOnly: false, silentProgress: false,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1_000, hideTraceOnComplete: false,
    allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off' };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  // 已确认是内部群：没确认时只看得到本群的条目，见「还没确认内外部的群」。
  for (const appId of appIds) for (const chatId of chatIds) await repos.config.set(chatFactsKey(appId, chatId), JSON.stringify({ external: false, observedAt: new Date().toISOString() }));
  let nextCard = 0;
  const cards: Array<Record<string, unknown>> = [];
  const createCard = async (input: Record<string, unknown>) => { cards.push(input); return { messageId: `om_card_${++nextCard}` }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard),
    uploadFile: vi.fn(async () => 'file_1'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: { messageId: string }) => ({ messageId: input.messageId })),
    addReaction: vi.fn(async (messageId: string, emojiType = 'OK') => ({ messageId, reactionId: `reaction_${messageId}_${emojiType}` })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [] as unknown[], hasMore: false })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', threadId: 'omt_topic', messageType: 'text', rawContent: JSON.stringify({ text: '引用' }), sender: { type: 'user' }, mentions: [] })),
    getMessageItems: vi.fn(async () => [] as unknown[]),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array(), contentType: 'text/plain' })),
    readDocument: vi.fn(async (url: string) => ({ url, title: '文档', text: '' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const memoryRoot = join(cwd, 'memory');
  let projection!: LarkMemoryProjection;
  const memoryStore = new LarkMemoryStore(repos.config, {
    onChange: scope => projection.write(scope)
  });
  projection = new LarkMemoryProjection(memoryStore, memoryRoot, log);

  const coordinator = new LarkMessageCoordinator(
    runtime,
    service as any,
    log,
    Math.random,
    'ou_bot',
    undefined,
    repos.channelMappings,
    async () => 'group',
    undefined,
    undefined,
    {
      store: repos.config,
      memory: {
        store: memoryStore
      }
    }
  );
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => {
    coordinator.stop();
    await runtime.shutdown();
    repos.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  /** 最近一张命令回执卡的全文（标题 + markdown）。 */
  const lastCardText = () => JSON.stringify(cards.at(-1) ?? {});
  const waitCards = (count: number) => vi.waitFor(() => expect(cards.length).toBeGreaterThanOrEqual(count));
  const waitPrompts = (count: number) => vi.waitFor(() => expect(prompts).toHaveLength(count), { timeout: 10_000 });
  return { cwd, repos, runtime, coordinator, memoryStore, projection, config, service, cards, prompts, log, lastCardText, waitCards, waitPrompts };
}
