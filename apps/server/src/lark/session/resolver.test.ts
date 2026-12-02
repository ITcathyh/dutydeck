import { createTestLarkStorage } from '../coordinator/test-fixture.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createLarkCardService, LarkServiceError } from '../api/client.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@dutydeck/shared';
import type { StoredLarkConfig } from '../../bots/config.js';
import {
  comparableWorkspace,
  larkGroupKey,
  larkGroupScopeId,
  larkReplyContext,
  larkSessionConfigKey,
  larkSessionMatchesScope,
  larkSourceId,
  materializeLarkResources as materializeResources,
  parsePrompt,
  resolveLarkSession,
  resolveLarkScopeId,
  sameWorkspace,
  type LarkChatModeResolver
} from './resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';

const resourceRoot = join(tmpdir(), `dutydeck-materializer-test-${crypto.randomUUID()}`);
const directories = new Map<string, string>();
afterAll(() => rm(resourceRoot, { recursive: true, force: true }));
const materializeLarkResources = (...args: Parameters<typeof materializeResources>) => materializeResources(args[0], args[1], args[2], args[3], args[4], {
  root: resourceRoot, retain: async directory => { directories.set(args[0], directory); }
});

const baseConfig: StoredLarkConfig = {
  appId: 'cli_test', appSecret: 'secret', workspace: '/workspace', defaultAgentId: 'codex', fullTrustConfirmed: true, listening: true,
  preInjectPrompt: '',
  groupToolsEnabled: false, groupToolsAllowSend: false,
  pushIntervalMs: 1_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], highRiskAllowedUsers: [], highRiskAllowedEmails: [],
  highRiskPattern: 'rm\\b', riskControlMode: 'off'
};

const groupEvent = (overrides: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: 'om_1',
  chatId: 'oc_group',
  chatType: 'group',
  messageType: 'text',
  content: '{"text":"@bot 你好"}',
  senderOpenId: 'ou_user',
  mentions: [],
  ...overrides
});

const staticResolver = (mode: 'topic' | 'group' | 'p2p'): LarkChatModeResolver => async () => mode;

it('marks a stalled attachment download missing instead of holding the turn forever', async () => {
  let release!: () => void;
  const service = { downloadMessageResource: vi.fn(), downloadMessageResourceToFile: vi.fn((_id: string, _key: string, _path: string, signal?: AbortSignal) => new Promise<{ contentType: string }>((resolve, reject) => {
    release = () => resolve({ contentType: 'text/plain' });
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  })) };
  vi.useFakeTimers();
  const pending = materializeLarkResources('om_attachment', '请分析附件', [{ key: 'file_key', type: 'file', label: '附件' }], service);
  let settled = false;
  void pending.then(() => { settled = true; });
  try {
    await vi.waitFor(() => expect(service.downloadMessageResourceToFile).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(15_001);
    expect(service.downloadMessageResourceToFile.mock.calls[0]![3]?.aborted).toBe(true);
    await vi.waitFor(() => expect(settled).toBe(true));
    expect(await pending).toContain('附件下载失败');
    expect(await pending).toContain('你无法读取该附件');
  } finally { release?.(); vi.useRealTimers(); }
});

describe('materializeLarkResources 合并转发祖先回退', () => {
  const missingOn = (messageId: string) => new LarkServiceError(
    'LARK_RESOURCE_DOWNLOAD_FAILED', `missing on ${messageId}`, 502, { upstreamCode: 234003 }
  );

  const runDownload = async (type: 'file' | 'image', outcomes: Record<string, 'ok' | Error>) => {
    const attempts: string[] = [];
    const attempt = async (messageId: string, destination?: string) => {
      attempts.push(messageId);
      const outcome = outcomes[messageId];
      if (!outcome) throw new Error(`unexpected candidate ${messageId}`);
      if (outcome instanceof Error) throw outcome;
      if (destination) await writeFile(destination, `from ${messageId}`);
      return destination
        ? { contentType: 'text/plain' }
        : { data: Buffer.from(`from ${messageId}`), contentType: 'text/plain' };
    };
    const service = {
      downloadMessageResourceToFile: vi.fn((messageId: string, _key: string, destination: string) => attempt(messageId, destination)),
      downloadMessageResource: vi.fn((messageId: string) => attempt(messageId))
    };
    const result = await materializeLarkResources('om_child', 'read', [{
      key: 'resource_key', type, label: '附件', ancestorMessageIds: ['om_parent', 'om_grandparent']
    }], service);
    const path = result.match(/已下载到本地：(.+?)。/)?.[1];
    return { attempts, result, saved: path ? await readFile(path, 'utf8') : undefined };
  };

  it.each(['file', 'image'] as const)('keeps the direct child first for a successful %s download', async type => {
    const { attempts, result, saved } = await runDownload(type, { om_child: 'ok' });
    expect(attempts).toEqual(['om_child']);
    expect(saved).toBe('from om_child');
    expect(result).not.toContain('下载失败');
  });

  it.each(['file', 'image'] as const)('falls back to the first verified ancestor for a %s download only after 234003', async type => {
    const { attempts, result, saved } = await runDownload(type, { om_child: missingOn('om_child'), om_parent: 'ok' });
    expect(attempts).toEqual(['om_child', 'om_parent']);
    expect(saved).toBe('from om_parent');
    expect(result).not.toContain('下载失败');
  });

  it.each(['file', 'image'] as const)('continues to later verified ancestors for a %s download after repeated 234003 errors', async type => {
    const { attempts, result, saved } = await runDownload(type, {
      om_child: missingOn('om_child'), om_parent: missingOn('om_parent'), om_grandparent: 'ok'
    });
    expect(attempts).toEqual(['om_child', 'om_parent', 'om_grandparent']);
    expect(saved).toBe('from om_grandparent');
    expect(result).not.toContain('下载失败');
  });

  it.each(['file', 'image'] as const)('reports the final 234003 after exhausting every %s download candidate', async type => {
    const { attempts, result, saved } = await runDownload(type, {
      om_child: missingOn('om_child'), om_parent: missingOn('om_parent'), om_grandparent: missingOn('om_grandparent')
    });
    expect(attempts).toEqual(['om_child', 'om_parent', 'om_grandparent']);
    expect(saved).toBeUndefined();
    expect(result).toContain('附件下载失败：missing on om_grandparent');
  });

  it.each(['file', 'image'] as const)('does not fall back after a non-234003 %s download error', async type => {
    const denied = new LarkServiceError('LARK_RESOURCE_DOWNLOAD_FAILED', 'denied on om_parent', 502, { upstreamCode: 234002 });
    const { attempts, result, saved } = await runDownload(type, { om_child: missingOn('om_child'), om_parent: denied });
    expect(attempts).toEqual(['om_child', 'om_parent']);
    expect(saved).toBeUndefined();
    expect(result).toContain('附件下载失败：denied on om_parent');
    expect(result).not.toContain('missing on om_child');
  });
});

describe('materializeLarkResources 图片按文件头识别格式', () => {
  // 1x1 GIF。
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');


  it('扩展名是 .jpg 的 GIF 按真实字节保存为 .gif，并在提示中给出多帧说明', async () => {
    const service = { downloadMessageResourceToFile: vi.fn(), downloadMessageResource: vi.fn(async () => ({ data: gif, contentType: 'image/jpeg' })) };
    const result = await materializeLarkResources('om_gif_format', '看图', [
      { key: 'img_key', type: 'image', label: '图片「img_key.jpg」', fileName: 'img_key.jpg' }
    ], service);
    const path = result.match(/已下载到本地：(.+?)。/)?.[1] ?? '';
    const directory = directories.get('om_gif_format')!;
    expect(directory.startsWith(`${resourceRoot}/om_gif_format-`)).toBe(true);
    expect(path.startsWith(`${directory}/`)).toBe(true);
    expect(path.endsWith('img_key.gif')).toBe(true);
    expect(result).toContain('多帧');
    await rm(directory, { recursive: true, force: true });
  });

  it('无法识别文件头的图片保留原始命名，不给出 GIF 提示', async () => {
    const service = { downloadMessageResourceToFile: vi.fn(), downloadMessageResource: vi.fn(async () => ({ data: Buffer.from('unknown'), contentType: 'image/png' })) };
    const result = await materializeLarkResources('om_unknown_format', '看图', [
      { key: 'img_unknown', type: 'image', label: '图片「x.png」', fileName: 'x.png' }
    ], service);
    const path = result.match(/已下载到本地：(.+?)。/)?.[1] ?? '';
    expect(path.endsWith('x.png')).toBe(true);
    expect(result).not.toContain('多帧');
  });
});

describe('卡片 Markdown 图片从消息解析到资源读取', () => {
  it('只下载真实图片 token 的前四张，同身份权限拒绝不换接口，并保留 fromCard 失败摘要', async () => {
    // 格式参考 botmux 023735f03 的 test/card-json-export.test.ts。
    // 这是脱敏合成的公开格式契约样本，不宣称是已捕获的真实平台回读。
    const content = JSON.stringify({ json_card: JSON.stringify({
      schema: '2.0', body: { elements: [
        { tag: 'markdown', content: [
          '测试图片：![E2E attachment](img_v3_real_key)',
          '`![inline example](img_v3_inline_fake)`',
          '```md\n![fenced example](img_v3_fenced_fake)\n```',
          '\\![escaped](img_v3_escaped)',
          '[ordinary](img_v3_link)', '![remote](https://example.com/remote.png)',
          '![duplicate](img_v3_real_key)',
          '![denied](img_v3_denied)', '![third](img_v3_third)', '![fourth](img_v3_fourth)', '![fifth](img_v3_fifth)'
        ].join('\n\n') },
        { tag: 'img', img_key: 'img_v3_real_key' }
      ] }
    }), card_schema: 2 });
    const messageId = 'om_markdown_images';
    const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const downloads: string[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      if (path.includes('/auth/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake-card-app-token', expire: 7200 }));
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-card-app-token');
      expect(path).toContain(`/messages/${messageId}/resources/img_v3_`);
      downloads.push(path);
      if (path.includes('denied')) return new Response(JSON.stringify({ code: 99991672, msg: 'synthetic permission denied' }), { status: 403 });
      return new Response(image, { headers: { 'content-type': 'image/gif' } });
    });
    const service = createLarkCardService({ LARK_APP_ID: 'cli_card_reader', LARK_APP_SECRET: 'fake', LARK_API_MAX_RETRIES: '0' }, fetcher);
    try {
      const parsed = await parsePrompt(groupEvent({ messageId, messageType: 'interactive', content }));
      expect(parsed.resources.map(resource => resource.key)).toEqual(['img_v3_real_key', 'img_v3_denied', 'img_v3_third', 'img_v3_fourth']);
      expect(parsed.resources.every(resource => resource.fromCard)).toBe(true);
      expect(parsed.prompt).toContain('还有 1 张图片未读取');
      const materialized = await materializeLarkResources(messageId, parsed.prompt, parsed.resources, service);
      expect(downloads).toHaveLength(4);
      expect(materialized).toContain('卡片图片 1 张未能下载');
      const paths = [...materialized.matchAll(/已下载到本地：(.+?)。/g)].map(match => match[1]!);
      expect(paths).toHaveLength(3);
      for (const path of paths) expect(await readFile(path)).toEqual(image);
      expect(downloads.join(' ')).not.toContain('remote.png');
      expect(fetcher.mock.calls.filter(call => String(call[0]).includes('/auth/'))).toHaveLength(1);
    } finally {
      service.close();
    }
  });
});

describe('parsePrompt mention identity', () => {
  it('removes only the current bot mention and renders other mention keys as readable names', async () => {
    const event = groupEvent({
      content: JSON.stringify({ text: '@_user_3 请让 @_user_1 和 @_user_2 review Dutydeck；@_user_4' }),
      mentions: [
        { key: '@_user_1', name: '张三', openId: 'ou_human', mentionedType: 'user' },
        { key: '@_user_2', name: 'Peer.Bot+(beta)', openId: 'ou_peer', mentionedType: 'bot' },
        { key: '@_user_3', name: 'Dutydeck', openId: 'ou_self', mentionedType: 'bot' },
        { key: '@_user_4', name: 'Dutydeck', openId: 'ou_other', mentionedType: 'bot' }
      ]
    });

    await expect(parsePrompt(event, 'ou_self')).resolves.toMatchObject({
      prompt: '请让 @张三 和 @Peer.Bot+(beta) review Dutydeck；@Dutydeck'
    });
  });

  it('keeps every mention readable when the current bot identity is unknown', async () => {
    const event = groupEvent({
      content: JSON.stringify({ text: '@_user_1 请 @_user_10 review' }),
      mentions: [
        { key: '@_user_1', name: '张三', openId: 'ou_human', mentionedType: 'user' },
        { key: '@_user_10', name: 'PeerBot', openId: 'ou_peer', mentionedType: 'bot' }
      ]
    });

    await expect(parsePrompt(event)).resolves.toMatchObject({ prompt: '@张三 请 @PeerBot review' });
  });

  it('replaces longer mention keys first when one key prefixes another', async () => {
    const event = groupEvent({
      content: JSON.stringify({ text: '@_user_10 和 @_user_1' }),
      mentions: [
        { key: '@_user_1', name: '甲', openId: 'ou_one' },
        { key: '@_user_10', name: '甲十', openId: 'ou_ten' }
      ]
    });

    await expect(parsePrompt(event, 'ou_none')).resolves.toMatchObject({ prompt: '@甲十 和 @甲' });
  });

  it('uses rich-text at-node identity and does not remove same-name people or plain text', async () => {
    const event = groupEvent({
      messageType: 'post',
      content: JSON.stringify({ title: '安排', content: [[
        { tag: 'text', text: '请 ' },
        { tag: 'at', user_id: 'ou_peer', user_name: 'Duty.deck+(A)' },
        { tag: 'text', text: ' 与 ' },
        { tag: 'at', user_id: 'ou_self', user_name: 'Duty.deck+(A)' },
        { tag: 'text', text: ' review Duty.deck+(A)' }
      ]] }),
      mentions: [
        { key: '@_user_1', name: 'Duty.deck+(A)', openId: 'ou_peer' },
        { key: '@_user_2', name: 'Duty.deck+(A)', openId: 'ou_self' }
      ]
    });

    await expect(parsePrompt(event, 'ou_self')).resolves.toMatchObject({
      prompt: '安排\n\n请 @Duty.deck+(A) 与 review Duty.deck+(A)'
    });
  });
});

describe('resolveLarkScopeId legacy 行为（未配置回复模式）', () => {
  it('群聊有 thread_id 时按 thread_id 隔离（无 resolver 不触发 API）', async () => {
    const scope = await resolveLarkScopeId(groupEvent({ threadId: 'omt_topic' }), baseConfig);
    expect(scope).toBe('thread:omt_topic');
  });

  it('群聊顶层消息按发送人隔离，无 openId 时按消息隔离', async () => {
    expect(await resolveLarkScopeId(groupEvent(), baseConfig)).toBe('user:ou_user');
    expect(await resolveLarkScopeId(groupEvent({ senderOpenId: undefined }), baseConfig)).toBe('message:om_1');
  });

  it('私聊整段一个会话', async () => {
    expect(await resolveLarkScopeId(groupEvent({ chatType: 'p2p', chatId: 'oc_p2p' }), baseConfig)).toBe('p2p');
  });

  it('与同步版 larkGroupScopeId 结果一致', async () => {
    const event = groupEvent({ threadId: 'omt_topic' });
    expect(await resolveLarkScopeId(event, baseConfig)).toBe(larkGroupScopeId(event));
  });
});

describe('resolveLarkScopeId 话题锚点（规则 1/2）', () => {
  it('root_id + thread_id 同时存在时锚到话题根（所有模式一致）', async () => {
    const event = groupEvent({ rootId: 'om_root', threadId: 'omt_topic' });
    expect(await resolveLarkScopeId(event, baseConfig)).toBe('thread:om_root');
    expect(await resolveLarkScopeId(event, { ...baseConfig, groupReplyMode: 'chat' })).toBe('thread:om_root');
    expect(await resolveLarkScopeId(event, { ...baseConfig, groupReplyMode: 'new-topic' })).toBe('thread:om_root');
    expect(await resolveLarkScopeId(event, { ...baseConfig, groupReplyMode: 'chat-topic' }, staticResolver('group'))).toBe('thread:om_root');
  });

  it('只有 root_id（引用气泡）不进 thread scope，按顶层路由', async () => {
    expect(await resolveLarkScopeId(groupEvent({ rootId: 'om_quoted' }), baseConfig)).toBe('user:ou_user');
    expect(await resolveLarkScopeId(groupEvent({ rootId: 'om_quoted' }), { ...baseConfig, groupReplyMode: 'chat' })).toBe('chat:oc_group');
  });

  it('只有 thread_id 时锚点回退 thread_id（老 fixture/quote 气泡）', async () => {
    expect(await resolveLarkScopeId(groupEvent({ threadId: 'omt_legacy' }), baseConfig)).toBe('thread:omt_legacy');
  });
});

describe('resolveLarkScopeId p2pMode（规则 3）', () => {
  it("p2pMode='thread' 时每条顶层 DM 是新话题", async () => {
    const config = { ...baseConfig, p2pMode: 'thread' as const };
    expect(await resolveLarkScopeId(groupEvent({ chatType: 'p2p', chatId: 'oc_dm' }), config)).toBe('thread:om_1');
  });

  it("p2pMode='thread' 时话题回复锚到话题根，thread_id-only 回退 thread_id", async () => {
    const config = { ...baseConfig, p2pMode: 'thread' as const };
    expect(await resolveLarkScopeId(groupEvent({ chatType: 'p2p', rootId: 'om_root', threadId: 'omt_dm_topic' }), config)).toBe('thread:om_root');
    expect(await resolveLarkScopeId(groupEvent({ chatType: 'p2p', threadId: 'omt_dm_topic' }), config)).toBe('thread:omt_dm_topic');
  });

  it("p2pMode='chat' 与未设置一致，整段 DM 一个会话（即使带 thread 字段）", async () => {
    const event = groupEvent({ chatType: 'p2p', rootId: 'om_root', threadId: 'omt_dm_topic' });
    expect(await resolveLarkScopeId(event, { ...baseConfig, p2pMode: 'chat' })).toBe('p2p');
    expect(await resolveLarkScopeId(event, baseConfig)).toBe('p2p');
  });
});

describe('resolveLarkScopeId 话题群种子（规则 4）', () => {
  it('话题群顶层消息（含 thread_id-only 种子）开新话题', async () => {
    const resolver = staticResolver('topic');
    expect(await resolveLarkScopeId(groupEvent(), baseConfig, resolver)).toBe('thread:om_1');
    expect(await resolveLarkScopeId(groupEvent({ threadId: 'omt_seed' }), baseConfig, resolver)).toBe('thread:om_1');
  });

  it('话题群内的真实话题回复仍锚到话题根', async () => {
    expect(await resolveLarkScopeId(groupEvent({ rootId: 'om_root', threadId: 'omt_topic' }), baseConfig, staticResolver('topic'))).toBe('thread:om_root');
  });

  it('普通群（resolver=group）按 groupReplyMode/legacy 路由', async () => {
    expect(await resolveLarkScopeId(groupEvent(), baseConfig, staticResolver('group'))).toBe('user:ou_user');
    expect(await resolveLarkScopeId(groupEvent(), { ...baseConfig, groupReplyMode: 'chat' }, staticResolver('group'))).toBe('chat:oc_group');
  });

  it('resolver 抛异常时降级为普通群路由，不阻塞消息处理', async () => {
    const failing: LarkChatModeResolver = async () => { throw new Error('network down'); };
    expect(await resolveLarkScopeId(groupEvent(), baseConfig, failing)).toBe('user:ou_user');
    expect(await resolveLarkScopeId(groupEvent(), { ...baseConfig, groupReplyMode: 'new-topic' }, failing)).toBe('thread:om_1');
  });
});

describe('resolveLarkScopeId 普通群回复模式（规则 5）', () => {
  it("'new-topic' 顶层 @ 开新话题", async () => {
    expect(await resolveLarkScopeId(groupEvent(), { ...baseConfig, groupReplyMode: 'new-topic' })).toBe('thread:om_1');
  });

  it("'chat' 与 'shared' 顶层全群一个会话", async () => {
    expect(await resolveLarkScopeId(groupEvent(), { ...baseConfig, groupReplyMode: 'chat' })).toBe('chat:oc_group');
    expect(await resolveLarkScopeId(groupEvent(), { ...baseConfig, groupReplyMode: 'shared' })).toBe('chat:oc_group');
  });

  it("'chat-topic' 顶层平铺，但 omt_ 原生话题种子独立会话", async () => {
    const config = { ...baseConfig, groupReplyMode: 'chat-topic' as const };
    expect(await resolveLarkScopeId(groupEvent(), config)).toBe('chat:oc_group');
    expect(await resolveLarkScopeId(groupEvent({ threadId: 'omt_native' }), config)).toBe('thread:om_1');
    // 非 omt_ 的合成 thread_id 仍按顶层平铺
    expect(await resolveLarkScopeId(groupEvent({ threadId: 'synth_thread' }), config)).toBe('chat:oc_group');
  });
});

describe('larkReplyContext / larkSourceId / larkGroupKey', () => {
  it('thread_id 存在时 replyInThread=true，并带入话题根 replyRootId', () => {
    expect(larkReplyContext(groupEvent({ threadId: 'omt_topic' }))).toEqual({ messageId: 'om_1', replyInThread: true });
    expect(larkReplyContext(groupEvent({ rootId: 'om_root', threadId: 'omt_topic' }))).toEqual({ messageId: 'om_1', replyInThread: true, replyRootId: 'om_root' });
    expect(larkReplyContext(groupEvent({ rootId: 'om_root' }))).toEqual({ messageId: 'om_1', replyRootId: 'om_root' });
    expect(larkReplyContext(groupEvent())).toEqual({ messageId: 'om_1' });
  });

  it('sourceId 持久化格式：scope 与 chatType 相同（普通私聊）保持旧格式，其余追加 scopeId', () => {
    expect(larkSourceId(baseConfig, 'oc_group', 'group', 'thread:omt_topic')).toBe('cli_test:oc_group:group:thread:omt_topic');
    expect(larkSourceId(baseConfig, 'oc_dm', 'p2p', 'p2p')).toBe('cli_test:oc_dm:p2p');
    // p2pMode='thread' 时每个私聊话题必须各自持久化，否则同一个 DM 里的多个话题串上下文。
    expect(larkSourceId(baseConfig, 'oc_dm', 'p2p', 'thread:om_seed')).toBe('cli_test:oc_dm:p2p:thread:om_seed');
  });

  it('groupKey = appId:chatId:scopeId，带 appId 隔离同一聊天里的两个机器人', () => {
    expect(larkGroupKey(groupEvent(), 'thread:omt_topic', 'cli_test')).toBe('cli_test:oc_group:thread:omt_topic');
    expect(larkGroupKey(groupEvent(), 'thread:omt_topic', 'cli_other')).not.toBe(larkGroupKey(groupEvent(), 'thread:omt_topic', 'cli_test'));
  });
});

describe('larkSessionMatchesScope 工作区路径写法', () => {
  const sourceId = 'cli_test:oc_group:group:user:ou_user';
  // 会话只存了原样的 cwd，没有工作区记录。
  const stored = (cwd: string): Session => ({
    id: 'ses_link', agentId: 'codex', state: 'idle', cwd, permissionMode: 'full-trust', source: 'lark', sourceId,
    runId: 'run_link', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
  });
  const matches = (session: Session, workspace: string) => larkSessionMatchesScope(session, { ...baseConfig, workspace }, sourceId);
  let root = '', real = '', link = '', other = '';
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'dutydeck-workspace-match-')));
    real = join(root, 'real'); link = join(root, 'link'); other = join(root, 'other');
    await mkdir(real); await mkdir(other); await symlink(real, link);
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it('会话存的是符号链接路径时，配置写同一个链接或它指向的规范路径都匹配', () => {
    expect(matches(stored(link), link)).toBe(true);
    expect(matches(stored(link), real)).toBe(true);
    expect(matches(stored(link), `${real}/`)).toBe(true);
  });

  it('配置指向另一个目录时不匹配', () => {
    expect(matches(stored(link), other)).toBe(false);
    expect(matches(stored(real), other)).toBe(false);
  });

  it('配置路径不存在时退回 resolve 的结果比较', () => {
    const missing = join(root, 'missing');
    expect(comparableWorkspace(`${missing}/`)).toBe(missing);
    expect(sameWorkspace(missing, `${root}/real/../missing/`)).toBe(true);
    expect(matches(stored(missing), `${missing}/`)).toBe(true);
    expect(matches(stored(link), missing)).toBe(false);
  });
});

describe('resolveLarkSession permission posture', () => {
  const persisted = (overrides: Partial<Session> = {}): Session => ({
    id: 'ses_restricted', agentId: 'codex', state: 'idle', cwd: '/workspace',
    permissionMode: 'ask', source: 'lark', sourceId: 'cli_test:oc_group:group:user:ou_user',
    runId: 'run_restricted', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  });

  it('拒绝未明示确认 full-trust 的配置且不启动 Agent', async () => {
    const runtime = {
      listSessions: vi.fn(async () => []),
      getSession: vi.fn(),
      stop: vi.fn(),
      start: vi.fn()
    };
    const group = { tail: Promise.resolve() };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(resolveLarkSession(runtime as any, log, group as any, { ...baseConfig, fullTrustConfirmed: false }, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).rejects.toMatchObject({
      code: 'LARK_FULL_TRUST_CONFIRMATION_REQUIRED',
      statusCode: 409
    });
    expect(runtime.listSessions).not.toHaveBeenCalled();
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('stops a persisted non-full-trust session and creates a new full-trust run', async () => {
    const restricted = persisted();
    const trusted = persisted({ id: 'ses_trusted', runId: 'run_trusted', permissionMode: 'full-trust' });
    const runtime = {
      listSessions: vi.fn(async () => [restricted]),
      getSession: vi.fn(),
      stop: vi.fn(async () => {}),
      start: vi.fn(async () => trusted)
    };
    const group = { tail: Promise.resolve() };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(resolveLarkSession(runtime as any, log, group as any, baseConfig, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).resolves.toBe(trusted);

    expect(runtime.stop).toHaveBeenCalledWith(restricted.id);
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'codex',
      permissionMode: 'full-trust',
      source: 'lark',
      sourceId: restricted.sourceId
    }));
    expect(group).toMatchObject({ sessionId: trusted.id, sessionConfigKey: larkSessionConfigKey(baseConfig) });
  });
});

describe('resolveLarkSession ask posture', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const group = () => ({ tail: Promise.resolve() });
  const existing = (overrides: Partial<Session> = {}): Session => ({
    id: 'ses_existing', agentId: 'codex', state: 'idle', cwd: '/workspace', protocol: 'acp',
    permissionMode: 'ask', source: 'lark', sourceId: 'cli_test:oc_group:group:user:ou_user',
    runId: 'run_existing', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides
  });

  it('starts an approve-reads bot as an ACP session without a full-trust confirmation and rejects non-ACP Agents', async () => {
    const unconfigured = { ...baseConfig, permissionMode: 'approve-reads' as const, fullTrustConfirmed: false };
    const session = { id: 'ses_reads', protocol: 'acp', permissionMode: 'approve-reads', state: 'idle' };
    const runtime = { listSessions: vi.fn(async () => []), start: vi.fn(async () => session), stop: vi.fn() };
    await expect(resolveLarkSession(runtime as any, log, group() as any, unconfigured, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).resolves.toBe(session);
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'approve-reads' }));
    const pty = { id: 'ses_pty_reads', protocol: 'pty-cli', permissionMode: 'approve-reads', state: 'idle' };
    const ptyRuntime = { listSessions: vi.fn(async () => []), start: vi.fn(async () => pty), stop: vi.fn(async () => {}) };
    await expect(resolveLarkSession(ptyRuntime as any, log, group() as any, unconfigured, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).rejects.toMatchObject({ code: 'LARK_APPROVAL_UNSUPPORTED', statusCode: 422 });
    expect(ptyRuntime.stop).toHaveBeenCalledWith(pty.id);
  });

  it.each(['ask', 'approve-reads'] as const)('starts and reuses a Claude terminal-mode %s session because its confirmations go through the permission hook', async permissionMode => {
    const config = { ...baseConfig, defaultAgentId: 'claude-wrapper', permissionMode, fullTrustConfirmed: false };
    const listAgents = vi.fn(async () => [{ id: 'claude-wrapper', name: 'Claude', protocol: 'pty-cli' as const, adapterId: 'claude-code' }]);
    const session = existing({ id: 'ses_claude', agentId: 'claude-wrapper', protocol: 'pty-cli', permissionMode });
    const runtime = { listAgents, listSessions: vi.fn(async () => []), start: vi.fn(async () => session), stop: vi.fn() };
    await expect(resolveLarkSession(runtime as any, log, group() as any, config, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).resolves.toBe(session);
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'claude-wrapper', permissionMode }));
    expect(runtime.stop).not.toHaveBeenCalled();
    // 重启后没有内存绑定，持久化的同一会话照样复用，不会因为是终端模式就被换掉。
    const restarted = { listAgents, listSessions: vi.fn(async () => [session]), getTasks: vi.fn(async () => []), start: vi.fn(), stop: vi.fn() };
    await expect(resolveLarkSession(restarted as any, log, group() as any, config, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).resolves.toBe(session);
    expect(restarted.start).not.toHaveBeenCalled();
    expect(restarted.stop).not.toHaveBeenCalled();
  });

  it.each(['ask', 'approve-reads'] as const)('rejects a non-Claude terminal-mode Agent in %s before starting it and names both fixes', async permissionMode => {
    const config = { ...baseConfig, defaultAgentId: 'codex', permissionMode, fullTrustConfirmed: false };
    const runtime = { listAgents: vi.fn(async () => [{ id: 'codex', name: 'Codex', protocol: 'pty-cli' as const }]),
      listSessions: vi.fn(async () => []), start: vi.fn(), stop: vi.fn() };
    const error = await resolveLarkSession(runtime as any, log, group() as any, config, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings).catch(caught => caught);
    expect(error).toMatchObject({ code: 'LARK_APPROVAL_UNSUPPORTED', statusCode: 422 });
    expect(error.message).toContain('dutydeck settings bot set cli_test permissionMode=full-trust fullTrustConfirmed=true');
    expect(error.message).toContain('ACP Agent');
    expect(error.message).toContain('Claude Code 终端模式');
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('tells the user the default Agent is gone instead of failing inside the runtime', async () => {
    const config = { ...baseConfig, defaultAgentId: 'plugin-agent', permissionMode: 'ask' as const, fullTrustConfirmed: false };
    const runtime = { listAgents: vi.fn(async () => [{ id: 'other', name: 'Other', protocol: 'acp' as const }]), listSessions: vi.fn(async () => []), start: vi.fn(), stop: vi.fn() };
    const error = await resolveLarkSession(runtime as any, log, group() as any, config, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings).catch(caught => caught);
    expect(error).toMatchObject({ code: 'LARK_AGENT_NOT_FOUND', statusCode: 409 });
    expect(error.message).toContain('plugin-agent');
    expect(error.message).toContain('插件');
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('starts an ACP ask session without a full-trust confirmation', async () => {
    const ask = { ...baseConfig, permissionMode: 'ask' as const, fullTrustConfirmed: false };
    const session = { id: 'ses_ask', protocol: 'acp', permissionMode: 'ask', state: 'idle' };
    const runtime = { listSessions: vi.fn(async () => []), start: vi.fn(async () => session), stop: vi.fn() };
    await expect(resolveLarkSession(runtime as any, log, group() as any, ask, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).resolves.toBe(session);
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'ask' }));
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it('does not reuse a persisted PTY session for ask and rejects busy replacement without stopping it', async () => {
    const ask = { ...baseConfig, permissionMode: 'ask' as const, fullTrustConfirmed: false };
    const pty = existing({ protocol: 'pty-cli', permissionMode: 'ask', state: 'thinking' });
    const runtime = { listSessions: vi.fn(async () => [pty]), getSession: vi.fn(), getTasks: vi.fn(async () => []), start: vi.fn(), stop: vi.fn() };
    await expect(resolveLarkSession(runtime as any, log, group() as any, ask, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).rejects.toMatchObject({ code: 'LARK_CONFIGURATION_BUSY', statusCode: 409 });
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('does not stop an idle session with queued work when changing to ask', async () => {
    const ask = { ...baseConfig, permissionMode: 'ask' as const, fullTrustConfirmed: false };
    const trusted = existing({ permissionMode: 'full-trust', state: 'idle' });
    const runtime = { listSessions: vi.fn(async () => [trusted]), getSession: vi.fn(), getTasks: vi.fn(async () => [{ status: 'queued' }]), start: vi.fn(), stop: vi.fn() };
    await expect(resolveLarkSession(runtime as any, log, group() as any, ask, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).rejects.toMatchObject({ code: 'LARK_CONFIGURATION_BUSY', statusCode: 409 });
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it('stops an idle incompatible session then rejects a non-ACP ask session', async () => {
    const ask = { ...baseConfig, permissionMode: 'ask' as const, fullTrustConfirmed: false };
    const trusted = existing({ permissionMode: 'full-trust' });
    const pty = { id: 'ses_pty', protocol: 'pty-cli', permissionMode: 'ask', state: 'idle' };
    const runtime = { listSessions: vi.fn(async () => [trusted]), getSession: vi.fn(), getTasks: vi.fn(async () => []), start: vi.fn(async () => pty), stop: vi.fn(async () => {}) };
    await expect(resolveLarkSession(runtime as any, log, group() as any, ask, 'oc_group', 'group', 'user:ou_user', createTestLarkStorage().cardMappings)).rejects.toMatchObject({ code: 'LARK_APPROVAL_UNSUPPORTED', statusCode: 422 });
    expect(runtime.stop).toHaveBeenNthCalledWith(1, trusted.id);
    expect(runtime.stop).toHaveBeenNthCalledWith(2, pty.id);
  });
});

describe('materializeLarkResources 卡片图片', () => {
  it('卡片图片下载失败只汇总一句，不阻断其余图片', async () => {
    const service = { downloadMessageResourceToFile: vi.fn(), downloadMessageResource: vi.fn(async (_messageId: string, key: string) => {
      if (key !== 'img_ok') throw new Error('boom');
      return { data: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), contentType: 'image/gif' };
    }) };
    const resources = [
      { key: 'img_ok', type: 'image' as const, label: '卡片图片 1', fromCard: true },
      { key: 'img_bad1', type: 'image' as const, label: '卡片图片 2', fromCard: true },
      { key: 'img_bad2', type: 'image' as const, label: '卡片图片 3', fromCard: true }
    ];
    const result = await materializeLarkResources('om_card', '排查告警', resources, service);
    expect(result).toContain('卡片图片 1已下载到本地');
    expect(result).toContain('卡片图片 2 张未能下载');
    expect(result).not.toContain('你无法读取该附件');
  });
});

it.each(['file', 'image'] as const)('propagates turn cancellation during a %s download and removes unpublished attachment data', async type => {
  const controller = new AbortController();
  const messageId = `om_cancelled_${type}_${Date.now()}`;

  let started!: () => void;
  const atDownload = new Promise<void>(resolve => { started = resolve; });
  const service = {
    downloadMessageResourceToFile: vi.fn(async (_messageId: string, _key: string, destination: string, signal?: AbortSignal) => {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(destination, 'partial'); started();
      return new Promise<{ contentType: string }>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    }),
    downloadMessageResource: vi.fn(async (_messageId: string, _key: string, _type: string, signal?: AbortSignal) => {
      started();
      return new Promise<{ data: Uint8Array }>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    })
  };
  const pending = materializeLarkResources(messageId, 'original request', [
    { type, key: 'first', label: 'first', fromCard: true }, { type, key: 'second', label: 'second' }
  ], service, controller.signal);
  const rejected = expect(pending).rejects.toHaveProperty('name', 'AbortError');
  await atDownload; controller.abort(); await rejected;
  expect(service.downloadMessageResource.mock.calls.length + service.downloadMessageResourceToFile.mock.calls.length).toBe(1);
  const { readdir } = await import('node:fs/promises');
  const directory = directories.get(messageId)!;
  expect(directory.startsWith(`${resourceRoot}/${messageId}-`)).toBe(true);
  expect(await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).toEqual([]);
  await rm(directory, { recursive: true, force: true });
});
