// 同事建议与话题静音共用的夹具：真实 DutydeckRuntime + SQLite，只把飞书网络层换成内存桩。
import { vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import type { AgentConfig } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { RelayAskBroker } from '@dutydeck/relay';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { buildLarkCard } from '../cards/layout.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { SuggestionRecord } from './suggestion-store.js';
import { TestLarkCoordinator } from './test-fixture.js';

export const message = (id: string, text: string, senderOpenId = 'ou_alice', patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root', createTime: String(Date.now()),
  senderOpenId, senderType: 'user', messageType: 'text', content: JSON.stringify({ text }), mentions: [], ...patch
});
export const atBot = { mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }] };

export const internalGroup = { state: 'internal', denied: false };
export const externalGroup = { state: 'external', denied: true };
/** 只管外部群状态的群管理替身：用例改 status，或让查询失败。 */
export function externalGroups() {
  const status = vi.fn(async (..._args: any[]): Promise<{ state: string; denied: boolean }> => internalGroup);
  return { status, groupManager: { externalStatus: status, resolved: async (value: unknown) => value, ownsTopic: async () => false, hasActiveSession: async () => false,
    notePrivateSender: async () => {}, authorize: async () => ({ allowed: true }), recordRun: async () => {} } as any };
}
/** 照常发进群里的两种情况：身份未知、查询失败。 */
export const deliverableStatuses: Array<[string, () => Promise<{ state: string; denied: boolean }>]> = [
  ['内部群', async () => internalGroup], ['身份未知', async () => ({ state: 'unknown', denied: false })], ['查询失败', async () => { throw new Error('platform down'); }]
];

export async function colleagueHarness(options: { config?: Partial<StoredLarkConfig>; steer?: AgentDriver['steer']; onSend?: (emit: (event: any) => void) => void; groupManager?: any } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-colleague-input-'));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const prompts: string[] = [];
  /** 每一轮各有一道闸门，按开跑的先后放行。 */
  const turns: Array<() => void> = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => {
      let current = 0;
      let abort: (() => void) | undefined;
      let stopped = false;
      const cancel = () => { current++; abort?.(); abort = undefined; emit({ type: 'completed', data: { stopReason: 'cancelled' } }); };
      return {
        start: async () => {}, resume: async () => {}, stop: async () => { stopped = true; cancel(); }, isStopped: async () => stopped, interrupt: async () => cancel(),
        send: async (prompt: any) => {
          const mine = ++current;
          prompts.push(typeof prompt === 'string' ? prompt : JSON.stringify(prompt));
          options.onSend?.(emit);
          await Promise.race([new Promise<void>(done => turns.push(done)), new Promise<void>(done => { abort = done; })]);
          if (mine !== current) return;
          emit({ type: 'text', data: { text: '已处理。' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        resolvePermission: async () => true,
        ...(options.steer ? { steer: options.steer } : {})
      } satisfies AgentDriver;
    }
  });
  const agent: AgentConfig = { id: 'mock', name: 'Mock Agent', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const config: StoredLarkConfig = { appId: 'cli_colleague', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false,
    pushIntervalMs: 1_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off', mentionPolicy: 'never', ...options.config } as StoredLarkConfig;
  const saveConfig = async (patch: Partial<StoredLarkConfig>) => { Object.assign(config, patch); await repos.config.set(larkBotsConfigKey, JSON.stringify([config])); };
  await saveConfig({});

  const broker = new RelayAskBroker({ publish: async (id, input) => { await runtime.publishSessionEvent(id, 'text', { relay: input.kind, text: input.text, askId: input.askId }); } }, createRelayAskStore(repos.config));
  await broker.initialize();

  let nextCard = 0;
  /** 发出和更新的每一帧卡片；messageId 是它所在的消息。 */
  const cards: any[] = [];
  const createCard = async (input: any) => { const messageId = `om_card_${++nextCard}`; cards.push({ ...input, replyTo: input.messageId, messageId }); return { messageId }; };
  /** 飞书侧此刻的原消息：发消息时自动登记，用例可以改写或撤回。 */
  const originals = new Map<string, any>();
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard), replyText: vi.fn(async (_input: any) => ({ messageId: `om_text_${++nextCard}` })),
    uploadFile: vi.fn(async () => 'file_x'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => { cards.push(input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: `reaction_${messageId}` })), deleteReaction: vi.fn(async () => {}),
    getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice', name: '甲' }, { memberId: 'ou_bob', name: '乙' }, { memberId: 'ou_carol', name: '丙' }], hasMore: false })),
    getMessageLink: vi.fn(async (id: string) => `https://example.test/message/${id}`),
    listChatMessages: vi.fn(async () => ({ items: [...originals.values()], hasMore: false })),
    getMessage: vi.fn(async (id: string) => originals.get(id) ?? { messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '{"text":""}', sender: { type: 'user' }, mentions: [], createTime: '0', deleted: false, updated: false }),
    getMessageItems: vi.fn(async (id: string) => originals.has(id) ? [originals.get(id)] : []),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array(), contentType: 'text/plain' })),
    recognizeSpeech: vi.fn(async (_pcm: unknown): Promise<string> => '把超时改成 5 秒。'),
    getContactUser: vi.fn(async (id: string) => ({ name: ({ ou_alice: '甲', ou_bob: '乙', ou_carol: '丙' } as Record<string, string>)[id] ?? id })),
    getChatPreflightInfo: vi.fn(async () => ({ name: '示例群' })),
    callOpenApi: vi.fn(async (_path: string, init: { method: string; body: Record<string, string> }) => ({ data: { message_id: init.method === 'POST' ? `om_dm_${init.body.receive_id}` : undefined } })),
    readDocument: vi.fn(async (url: string) => ({ url, title: '', text: '' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const create = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, options.groupManager, { store: repos.config, broker });
  const live: TestLarkCoordinator[] = [];
  const start = async () => {
    live.at(-1)?.stop();
    const coordinator = create();
    live.push(coordinator);
    await coordinator.initializeWorkflows(config);
    await coordinator.startReconciliation(config);
    return coordinator;
  };
  await start();
  const coordinator = () => live.at(-1)!;

  const say = async (event: LarkMessageEvent) => {
    originals.set(event.messageId, { messageId: event.messageId, chatId: event.chatId, threadId: event.threadId, rootId: event.rootId, messageType: event.messageType, rawContent: event.content,
      createTime: event.createTime, sender: { id: event.senderOpenId, idType: 'open_id', type: event.senderType }, mentions: event.mentions.map(item => ({ key: item.key, name: item.name, id: item.openId, idType: 'open_id' })), deleted: false, updated: false });
    await coordinator().handle(event, config);
  };
  const tasks = async () => (await Promise.all((await runtime.listSessions()).map(session => runtime.getTasks(session.id)))).flat();
  const task = async (text: string) => (await tasks()).find(item => item.prompt.includes(text));
  const running = (text: string) => vi.waitFor(async () => { if ((await task(text))?.status !== 'running') throw new Error(`「${text}」还没开始执行`); });
  const suggestions = async () => (await repos.config.list!(`lark.suggestions.${config.appId}.`)).map(row => JSON.parse(row.value) as SuggestionRecord);
  const suggestionCards = () => cards.filter(card => card.taskName === '同事的建议');
  const textOf = (card: any) => JSON.stringify(buildLarkCard(card));
  /** 卡上的回调按钮：文案 → 回调值。 */
  const buttons = (card: any) => {
    const found: Array<{ label: string; value: any }> = [];
    const walk = (node: any): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      if (node.tag === 'button') for (const behavior of node.behaviors ?? []) if (behavior.type === 'callback') found.push({ label: node.text?.content, value: behavior.value });
      Object.values(node).forEach(walk);
    };
    walk(buildLarkCard(card));
    return found;
  };
  const click = (value: any, operator: string, card = suggestionCards().at(-1)) => coordinator().handleAction(value, operator, { messageId: card.messageId, chatId: 'oc_group' });
  const inbox = async (id: string) => { const raw = await repos.config.get(`lark.inbox.${config.appId}.${id}`); return raw ? JSON.parse(raw) as LarkInboxRecord : undefined; };
  const close = async () => { for (const item of live) item.stop(); for (const done of turns) done(); broker.close(); await broker.flush(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); };
  return { repos, runtime, broker, config, saveConfig, service, cards, prompts, originals, log, coordinator, restart: start, say, tasks, task, running, suggestions, suggestionCards, textOf, buttons, click, inbox, close,
    /** 让第 n 轮（从 0 起）做完。 */
    finish: (index: number) => vi.waitFor(() => { if (!turns[index]) throw new Error(`第 ${index} 轮还没开始`); turns[index]!(); }) };
}
export type ColleagueHarness = Awaited<ReturnType<typeof colleagueHarness>>;
