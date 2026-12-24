import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import { RelayAskBroker } from '@dutydeck/relay';
import { RuntimeError, type AgentConfig } from '@dutydeck/shared';
import { createRelayAskStore } from '../../relay/ask-store.js';
import { LarkMessageCoordinator } from './coordinator.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../../bots/errors.js';
import { personalCapNotice, UsageLedger } from '../../usage/ledger.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import '../../../../../tests/support/wait-for-defaults.js';

vi.mock('../open-platform/session.js', () => ({ connectLarkOpenPlatformSession: vi.fn() }));

const originalPath = process.env.PATH;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  process.env.PATH = originalPath;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const voice = (id: string, patch: Partial<LarkMessageEvent> = {}, duration = 3000): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_dm', chatType: 'p2p', senderOpenId: 'ou_member', senderType: 'user',
  messageType: 'audio', content: JSON.stringify({ file_key: `file_${id}`, duration }), mentions: [], ...patch
});

async function setup(options: { config?: Partial<StoredLarkConfig>; ffmpeg?: string | false; transcript?: string | Error; usage?: string; groupManager?: any; downloadError?: Error; participation?: any } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-voice-test-'));
  const bin = join(cwd, 'bin');
  await mkdir(bin);
  if (options.ffmpeg !== false) {
    await writeFile(join(bin, 'ffmpeg'), `#!/bin/sh\n${options.ffmpeg ?? 'head -c 32000 /dev/zero'}\n`);
    await chmod(join(bin, 'ffmpeg'), 0o755);
  }
  process.env.PATH = options.ffmpeg === false ? bin : `${bin}:${originalPath}`;
  const repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const prompts: string[] = [];
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => {
      const driver: AgentDriver = {
        start: async () => {}, resume: async () => {}, stop: async () => {}, interrupt: async () => {},
        send: async (prompt: any) => {
          prompts.push(typeof prompt === 'string' ? prompt : prompt.prompt);
          emit({ type: 'text', data: { text: '完成' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        }
      };
      return driver;
    }
  });
  const stopSession = vi.spyOn(runtime, 'stop');
  const dispatch = vi.spyOn(runtime, 'dispatchRequest');
  const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
  await broker.initialize();
  const agent: AgentConfig = {
    id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd, env: {},
    permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
  };
  await runtime.initialize([agent]);
  const config: StoredLarkConfig = {
    appId: 'cli_voice', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'full-trust',
    listening: true, fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false,
    groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 1_000, hideTraceOnComplete: false,
    allowedUsers: [{ openId: 'ou_member', name: '成员' }], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off',
    voiceTranscription: true, ...options.config
  };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  const cards: any[] = [];
  const createCard = async (input: any) => { cards.push(input); return { messageId: `om_card_${cards.length}` }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard), uploadFile: vi.fn(async () => 'file_mock'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => { cards.push(input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: 'reaction_1' })), deleteReaction: vi.fn(async () => {}),
    getUserEmails: vi.fn(async () => []), listChatMembers: vi.fn(async () => ({ items: [], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false })), getMessage: vi.fn(), getMessageItems: vi.fn(async () => []),
    replyText: vi.fn(async () => ({ messageId: 'om_text' })),
    downloadMessageResource: vi.fn(async () => {
      if (options.downloadError) throw options.downloadError;
      return { data: new Uint8Array([79, 103, 103, 83]), contentType: 'audio/ogg' };
    }),
    downloadMessageResourceToFile: vi.fn(async (_messageId: string, _fileKey: string, destination: string) => { await writeFile(destination, 'audio'); return { contentType: 'audio/ogg' }; }),
    recognizeSpeech: vi.fn(async () => {
      if (options.transcript instanceof Error) throw options.transcript;
      return options.transcript ?? '帮我看下昨天那个任务跑到哪了';
    })
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const usage = { describe: vi.fn(async () => ''), refusal: vi.fn(async () => options.usage) };
  const create = () => new LarkMessageCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined,
    repos.channelMappings, async () => 'group', undefined, options.groupManager, { store: repos.config, broker, usage, ...(options.participation ? { participation: options.participation } : {}) });
  const coordinator = create();
  await coordinator.initializeWorkflows(config);
  await coordinator.startReconciliation(config);
  const coordinators = [coordinator];
  cleanups.push(async () => {
    for (const item of coordinators) item.stop();
    broker.close();
    await broker.flush();
    await runtime.shutdown();
    repos.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const inbox = async (id: string) => JSON.parse(await repos.config.get(`lark.inbox.cli_voice.${id}`) ?? 'null');
  const cardText = () => JSON.stringify(cards);
  const settled = async (id: string) => { await vi.waitFor(async () => expect(['accepted', 'failed']).toContain((await inbox(id))?.state)); };
  const restarted = () => { const next = create(); coordinators.push(next); return next; };
  return { cwd, config, coordinator, restarted, broker, repos, service, dispatch, stopSession, prompts, cards, cardText, inbox, settled, log, usage };
}

describe('飞书语音消息转文字', () => {
  it('把识别结果当作请求正文执行，卡上显示听到的内容，不保存也不下载音频给 Agent', async () => {
    const h = await setup();
    await h.coordinator.handle(voice('om_voice'), h.config);
    await h.settled('om_voice');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.dispatch.mock.calls[0]![0].prompt).toBe('（语音转写）帮我看下昨天那个任务跑到哪了');
    expect(h.cardText()).toContain('语音内容：帮我看下昨天那个任务跑到哪了');
    // 只为转写下载一次，任务材料里没有这段音频。
    expect(h.service.downloadMessageResource).toHaveBeenCalledTimes(1);
    expect(h.service.downloadMessageResource).toHaveBeenCalledWith('om_voice', 'file_om_voice', 'file', expect.anything());
    expect(h.prompts[0]).not.toContain('已下载到本地');
    expect(await h.inbox('om_voice')).toMatchObject({ request: { prompt: '（语音转写）帮我看下昨天那个任务跑到哪了', resources: [] } });
    expect(JSON.stringify([h.log.info.mock.calls, h.log.warn.mock.calls, h.log.error.mock.calls])).not.toContain('昨天那个任务');
  });

  it('开关关闭时和原来一样：语音作为附件交给 Agent，不调用识别', async () => {
    const h = await setup({ config: { voiceTranscription: false } });
    await h.coordinator.handle(voice('om_off'), h.config);
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.dispatch.mock.calls[0]![0].prompt).toBe('[文件]');
    expect(h.prompts[0]).toContain('已下载到本地');
    expect(h.service.recognizeSpeech).not.toHaveBeenCalled();
    expect(h.cardText()).not.toContain('语音内容');
  });

  it('不在白名单的人发语音：不下载、不识别', async () => {
    const h = await setup();
    await h.coordinator.handle(voice('om_stranger', { senderOpenId: 'ou_stranger' }), h.config);
    await h.settled('om_stranger');
    expect(h.cardText()).toContain('访问被拒绝');
    expect(h.service.downloadMessageResource).not.toHaveBeenCalled();
    expect(h.service.recognizeSpeech).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(0);
  });

  it('群里没有 @ 机器人的语音按现有规则忽略，不下载', async () => {
    const h = await setup();
    await h.coordinator.handle(voice('om_ambient', { chatType: 'group', chatId: 'oc_group' }), h.config);
    expect(h.service.downloadMessageResource).not.toHaveBeenCalled();
    expect(h.cards).toHaveLength(0);
  });

  it.each([
    ['外部群', { externalStatus: async () => ({ denied: true }) }],
    ['群授权拒绝', { externalStatus: async () => ({ denied: false }), resolved: async (config: any) => config, ownsTopic: async () => false, hasActiveSession: async () => false, authorize: async () => ({ allowed: false, code: 'talk_required', reason: '没有权限' }) }]
  ])('%s时不下载、不识别', async (_name, groupManager) => {
    const h = await setup({ groupManager });
    await h.coordinator.handle(voice('om_denied', { chatType: 'group', chatId: 'oc_group', mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }] }), h.config);
    expect(h.service.downloadMessageResource).not.toHaveBeenCalled();
    expect(h.service.recognizeSpeech).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(0);
  });

  it.each([
    ['用量上限已满', { usage: '本机器人本月任务次数已达上限。' }, '本月任务次数已达上限', 0],
    ['没有安装 ffmpeg', { ffmpeg: false as const }, '没有安装 ffmpeg', 1],
    ['音频损坏', { ffmpeg: 'exit 1' }, '格式无法读取', 1],
    ['转出超过时长', { ffmpeg: 'head -c 3000000 /dev/zero' }, '超过 60 秒', 1],
    ['下载失败', { downloadError: new LarkServiceError('LARK_RESOURCE_DOWNLOAD_FAILED', 'denied', 502) }, '语音下载失败', 1],
    ['缺少权限', { transcript: new LarkServiceError('LARK_OPENAPI_ERROR', 'no scope', 502, { upstreamCode: 99991672 }) }, 'speech_to_text:speech', 1],
    ['被限频', { transcript: new LarkServiceError('LARK_OPENAPI_ERROR', 'slow down', 502, { upstreamCode: 99991400 }) }, '请求太频繁', 1],
    ['接口报错', { transcript: new LarkServiceError('LARK_OPENAPI_ERROR', 'bad', 502, { upstreamCode: 1040101 }) }, '飞书错误码 1040101', 1],
    ['结果为空', { transcript: '' }, '没有听出语音内容', 1]
  ])('%s：不启动 Agent，在原消息下说明原因', async (_name, options, message, downloads) => {
    const h = await setup(options);
    await h.coordinator.handle(voice('om_fail'), h.config);
    await h.settled('om_fail');
    await vi.waitFor(() => expect(h.cardText()).toContain(message));
    expect(await h.inbox('om_fail')).toMatchObject({ state: 'failed' });
    expect(h.cards.at(-1)).toMatchObject({ taskId: 'om_fail', taskName: '语音消息未执行', readOnly: true });
    expect(h.service.downloadMessageResource).toHaveBeenCalledTimes(downloads);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(0);
  });

  it('飞书标明超过 60 秒的语音不下载', async () => {
    const h = await setup();
    await h.coordinator.handle(voice('om_long', {}, 61_000), h.config);
    await h.settled('om_long');
    await vi.waitFor(() => expect(h.cardText()).toContain('超过 60 秒'));
    expect(h.service.downloadMessageResource).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(0);
  });

  it.each(['/stop', '/new 重来', '确认', '同意', '停', '/plan 改一下'])('识别出「%s」只当普通请求，不执行命令也不算审批', async transcript => {
    const h = await setup({ transcript });
    await h.coordinator.handle(voice('om_word'), h.config);
    await h.settled('om_word');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.dispatch.mock.calls[0]![0]).toMatchObject({ prompt: `（语音转写）${transcript}`, options: {} });
    expect(h.stopSession).not.toHaveBeenCalled();
    expect(await h.inbox('om_word')).toMatchObject({ state: 'accepted' });
  });

  const hint = '语音不能用来回答提问或确认，请打字回复，或在卡片上操作。';
  const workflowsOf = (coordinator: unknown) => (coordinator as any).components.core.workflows;
  const quoting = (coordinator: unknown, kind: string) => {
    const workflows = workflowsOf(coordinator);
    vi.spyOn(workflows, 'quoted').mockResolvedValue({ kind, id: 'request_1', sessionId: 'session_1', state: 'pending', event: voice('om_origin') });
    return vi.spyOn(workflows, 'respond').mockResolvedValue('已回答');
  };
  /** 当前对话里有一条本人发起、还在等回答的提问。 */
  const waiting = (coordinator: unknown, origin: Partial<LarkMessageEvent> = {}) => {
    const workflows = workflowsOf(coordinator);
    vi.spyOn(workflows, 'pendingAsks').mockResolvedValue([{ kind: 'ask', id: 'request_1', nativeId: 'ask_1', sessionId: 'session_1', state: 'pending', event: voice('om_origin', origin) }]);
    return vi.spyOn(workflows, 'respond').mockResolvedValue('已回答');
  };
  const expectHintOnly = async (h: Awaited<ReturnType<typeof setup>>, id: string) => {
    await h.settled(id);
    await vi.waitFor(() => expect(h.cards.filter(card => card.markdown === hint)).toHaveLength(1));
    expect(await h.inbox(id)).toMatchObject({ state: 'accepted' });
    expect(h.service.downloadMessageResource).not.toHaveBeenCalled();
    expect(h.service.recognizeSpeech).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  };

  it.each([['提问卡', 'ask'], ['计划卡', 'plan'], ['确认卡', 'permission']])('语音引用回复%s：当场提示打字，不下载、不识别、不建任务', async (_name, kind) => {
    const h = await setup({ transcript: '批准' });
    const respond = quoting(h.coordinator, kind);
    await h.coordinator.handle(voice('om_quote', { parentId: 'om_card_old' }), h.config);
    await expectHintOnly(h, 'om_quote');
    expect(respond).not.toHaveBeenCalled();
  });

  it.each([[true], [false]])('语音引用回复消息时，只有它确实是待确认的确认卡（%s）才提示', async pending => {
    const isPendingReply = vi.fn(async () => pending);
    const h = await setup({ participation: { handle: async () => undefined, confirmations: { register: vi.fn(), isPendingReply } } });
    await h.coordinator.handle(voice('om_confirm', { parentId: 'om_confirm_card' }), h.config);
    if (pending) await expectHintOnly(h, 'om_confirm');
    else await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(isPendingReply).toHaveBeenCalledWith('cli_voice', 'oc_dm', 'om_confirm_card', false);
  });

  it('语音引用回复结果卡仍走原来的继续修改，识别后执行', async () => {
    const h = await setup();
    quoting(h.coordinator, 'result');
    const route = vi.spyOn((h.coordinator as any).components.intake.workflow, 'routeWorkflow').mockResolvedValue(false);
    await h.coordinator.handle(voice('om_result', { parentId: 'om_card_old' }), h.config);
    await vi.waitFor(() => expect(h.prompts).toEqual([expect.stringContaining('（语音转写）帮我看下昨天那个任务跑到哪了')]));
    expect(route).toHaveBeenCalled();
  });

  it('有提问在等回答时，没引用卡片的语音同样只提示；重投和重启后不重复提示', async () => {
    const h = await setup();
    const respond = waiting(h.coordinator);
    await h.coordinator.handle(voice('om_answer'), h.config);
    await expectHintOnly(h, 'om_answer');
    await h.coordinator.handle(voice('om_answer'), h.config);
    const restarted = h.restarted();
    await restarted.handle(voice('om_answer'), h.config);
    await restarted.handle((await h.inbox('om_answer')).event, h.config, true);
    await expectHintOnly(h, 'om_answer');
    expect(respond).not.toHaveBeenCalled();
  });

  it('群里不 @、直接在话题里用语音回答：和打字一样叫得到机器人，回提示', async () => {
    const h = await setup();
    const topic = { chatType: 'group' as const, chatId: 'oc_group', threadId: 'omt_topic', rootId: 'om_root' };
    waiting(h.coordinator, topic);
    await h.coordinator.handle(voice('om_group_answer', { ...topic, parentId: 'om_root' }), h.config);
    await expectHintOnly(h, 'om_group_answer');
  });

  it('一次问多题在等时，免 @ 的群里说的语音不算在回答：照常识别执行；私聊里仍提示打字', async () => {
    const group = await setup({ config: { mentionPolicy: 'never' } });
    const topic = { chatType: 'group' as const, chatId: 'oc_group', threadId: 'omt_topic', rootId: 'om_root' };
    waiting(group.coordinator, topic);
    vi.spyOn(group.broker, 'get').mockReturnValue({ questions: [{ question: 'A', choices: [{ label: '1' }] }, { question: 'B', choices: [{ label: '2' }] }] } as any);
    await group.coordinator.handle(voice('om_group_voice', { ...topic, parentId: 'om_root' }), group.config);
    await vi.waitFor(() => expect(group.prompts).toHaveLength(1));
    expect(group.cardText()).not.toContain(hint);

    const dm = await setup();
    waiting(dm.coordinator);
    vi.spyOn(dm.broker, 'get').mockReturnValue({ questions: [{ question: 'A', choices: [{ label: '1' }] }, { question: 'B', choices: [{ label: '2' }] }] } as any);
    await dm.coordinator.handle(voice('om_dm_voice'), dm.config);
    await expectHintOnly(dm, 'om_dm_voice');
  });

  it('别人在等回答的提问不影响：照常识别执行', async () => {
    const h = await setup();
    waiting(h.coordinator, { senderOpenId: 'ou_other' });
    await h.coordinator.handle(voice('om_plain'), h.config);
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.cardText()).not.toContain(hint);
  });

  it.each([['同意。', true], ['帮我查一下别的事', false]])('带选项的提问在等时说「%s」：识别出的文字算得上答案才提示', async (transcript, hinted) => {
    const h = await setup({ transcript });
    const respond = waiting(h.coordinator);
    vi.spyOn(h.broker, 'get').mockReturnValue({ choices: [{ label: '同意' }, { label: '拒绝' }] } as any);
    await h.coordinator.handle(voice('om_choice'), h.config);
    await h.settled('om_choice');
    if (hinted) {
      await vi.waitFor(() => expect(h.cardText()).toContain(hint));
      expect(h.dispatch).not.toHaveBeenCalled();
    } else await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.service.recognizeSpeech).toHaveBeenCalledTimes(1);
    expect(respond).not.toHaveBeenCalled();
  });

  it.each([['同意。', true], ['帮我查一下别的事', false]])('识别期间重启，识别出「%s」：仍按收到语音时在等的提问判断', async (transcript, hinted) => {
    const h = await setup({ transcript });
    waiting(h.coordinator);
    const choices = vi.spyOn(h.broker, 'get').mockReturnValue({ choices: [{ label: '同意' }, { label: '拒绝' }] } as any);
    h.service.recognizeSpeech.mockImplementationOnce(() => new Promise<never>(() => {}));
    await h.coordinator.handle(voice('om_choice_restart'), h.config);
    await vi.waitFor(() => expect(h.service.recognizeSpeech).toHaveBeenCalledTimes(1));
    h.coordinator.stop();
    // 提问在重启期间已经结束：判断依据是落库的那一份，不是此刻的提问。
    choices.mockReturnValue(undefined);
    await h.restarted().handle((await h.inbox('om_choice_restart')).event, h.config, true);
    await h.settled('om_choice_restart');
    if (hinted) {
      await vi.waitFor(() => expect(h.cardText()).toContain(hint));
      expect(h.dispatch).not.toHaveBeenCalled();
    } else await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
  });

  it.each([['之前', -1_000, true], ['之后', 60_000, false]])('还没判断就重启：只对收到语音%s发出的提问给提示', async (_name, offset, hinted) => {
    const h = await setup();
    const event = voice('om_early_restart');
    const receivedAt = new Date().toISOString();
    await h.repos.config.set('lark.inbox.cli_voice.om_early_restart', JSON.stringify({ appId: 'cli_voice', event, boot: 'previous', state: 'received', receivedAt }));
    h.coordinator.stop();
    const next = h.restarted();
    vi.spyOn(workflowsOf(next), 'pendingAsks').mockResolvedValue([{ kind: 'ask', id: 'request_1', nativeId: 'ask_1', sessionId: 'session_1', state: 'pending', event: voice('om_origin'), cardCreatedAt: new Date(Date.parse(receivedAt) + offset).toISOString() }]);
    await next.handle(event, h.config, true);
    await h.settled('om_early_restart');
    if (hinted) await expectHintOnly(h, 'om_early_restart');
    else await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
  });

  it('开关关闭时语音引用回复提问卡仍按原来的卡片处理', async () => {
    const h = await setup({ config: { voiceTranscription: false } });
    const respond = quoting(h.coordinator, 'ask');
    await h.coordinator.handle(voice('om_off_quote', { parentId: 'om_card_old' }), h.config);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith(expect.objectContaining({ answer: '[文件]' })));
    expect(h.cardText()).not.toContain(hint);
  });

  it('重复投递只识别一次', async () => {
    const h = await setup();
    await Promise.all([h.coordinator.handle(voice('om_twice'), h.config), h.coordinator.handle(voice('om_twice'), h.config)]);
    await h.settled('om_twice');
    await h.restarted().handle(voice('om_twice'), h.config);
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.service.recognizeSpeech).toHaveBeenCalledTimes(1);
  });

  it('识别后、派发前重启：恢复时沿用收件记录里的文字，不再下载和识别', async () => {
    const h = await setup();
    // 第一个进程停在派发上，相当于识别结果已经落库、任务还没交出去时退出。
    h.dispatch.mockImplementationOnce(() => new Promise<never>(() => {}));
    await h.coordinator.handle(voice('om_restart'), h.config);
    await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(1));
    const record = await h.inbox('om_restart');
    expect(record).toMatchObject({ state: 'received', request: { prompt: '（语音转写）帮我看下昨天那个任务跑到哪了' } });
    h.coordinator.stop();
    await h.restarted().handle(record.event, h.config, true);
    await vi.waitFor(() => expect(h.prompts).toEqual([expect.stringContaining('（语音转写）帮我看下昨天那个任务跑到哪了')]));
    expect(h.service.recognizeSpeech).toHaveBeenCalledTimes(1);
    expect(h.service.downloadMessageResource).toHaveBeenCalledTimes(1);
  });

  it('识别期间 /cancel：不再启动 Agent', async () => {
    const h = await setup();
    let finish!: (text: string) => void;
    h.service.recognizeSpeech.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    await h.coordinator.handle(voice('om_cancel'), h.config);
    await vi.waitFor(() => expect(h.service.recognizeSpeech).toHaveBeenCalled());
    await h.coordinator.handle({ ...voice('om_cancel_cmd'), messageType: 'text', content: JSON.stringify({ text: '/cancel' }) }, h.config);
    finish('帮我看下');
    await h.settled('om_cancel');
    expect(h.prompts).toHaveLength(0);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('转码临时文件用完即删', async () => {
    const h = await setup({ ffmpeg: 'for a; do case "$a" in */input) echo "$a" > "$(dirname "$0")/seen";; esac; done; head -c 32000 /dev/zero' });
    await h.coordinator.handle(voice('om_temp'), h.config);
    await h.settled('om_temp');
    const input = (await readFile(join(h.cwd, 'bin', 'seen'), 'utf8')).trim();
    await expect(readdir(join(input, '..'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([['p2p', '你在本机器人本月任务次数已达上限 1 次'], ['group', personalCapNotice]] as const)('个人次数用满后在 %s 里发语音：私聊直接说明用量，群里只说达到个人上限', async (chatType, expected) => {
    const h = await setup();
    const ledger = new UsageLedger({ repositories: h.repos, notify: async () => {} });
    await ledger.setCap({ scope: 'user', appId: 'cli_voice', actorId: 'ou_member', monthlyTasks: 1 });
    await ledger.admitWorkItem({ id: 'ses_1', source: 'lark', sourceId: 'cli_voice:oc_any:p2p' } as any, 'used', { kind: 'channel', appId: 'cli_voice', id: 'ou_member' });
    h.usage.refusal.mockImplementation((...args: any[]) => (ledger.refusal as any)(...args));
    await h.coordinator.handle(voice('om_cap', { chatType, chatId: chatType === 'p2p' ? 'oc_dm' : 'oc_group', ...(chatType === 'group' ? { mentions: [{ openId: 'ou_bot', name: 'Bot', key: '@_user_1' }] as any } : {}) }), h.config);
    await vi.waitFor(() => expect(h.cardText()).toContain(expected));
    expect(h.prompts).toEqual([]);
  });
});
