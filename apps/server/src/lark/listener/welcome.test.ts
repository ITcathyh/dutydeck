import { describe, expect, it, vi } from 'vitest';
import { larkCommandRegistry } from '../commands/commands.js';
import {
  buildWelcomeCardContent,
  createLarkWelcomeService,
  welcomedDedupeKey
} from './welcome.js';

const fullCapabilities = {
  getSession: true, send: true, dispatch: true, interrupt: true, cancelQueued: true,
  stop: true, getTasks: true, listAgents: true, listSessions: true
} as const;

describe('welcomedDedupeKey', () => {
  it('对齐仓内 lark.xxx.${appId}.${id} 键风格', () => {
    expect(welcomedDedupeKey('cli_a', 'oc_b')).toBe('lark.welcomed.cli_a.oc_b');
  });
});

describe('buildWelcomeCardContent', () => {
  it('群欢迎卡说明群里要 @，命令简介来自 registry 而非平行文案表', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', capabilities: { ...fullCapabilities } });
    expect(card.title).toBe('Dutydeck 机器人已入群');
    expect(card.markdown).toContain('@我');
    expect(card.markdown).toContain('/help');
    for (const line of card.markdown.split('\n')) {
      // 只校验命令行（页脚里的 `/help` 是引导文案，不要求带摘要）。
      const match = /^\*\*`\/(\w+)`\*\*/.exec(line);
      if (!match) continue;
      const name = match[1]!;
      expect(larkCommandRegistry.some(command => command.name === name || command.aliases?.includes(name))).toBe(true);
      // 摘要必须与 registry 一致。
      const definition = larkCommandRegistry.find(command => command.name === name);
      expect(line).toContain(definition!.summary);
    }
    // 元素只用 markdown（schema 2.0 拒绝 note）。
    expect(card.elements.every(element => element.tag === 'markdown')).toBe(true);
  });

  it('私聊欢迎卡不要求 @，并引导直接发任务', () => {
    const card = buildWelcomeCardContent({ chatType: 'p2p', capabilities: { ...fullCapabilities } });
    expect(card.markdown).toContain('直接给我发消息');
    expect(card.markdown).not.toContain('@我');
    expect(card.markdown).toContain('/new');
  });

  it('无能力信息时只承诺无能力门的 /help，不列出可能不可用的命令', () => {
    const card = buildWelcomeCardContent({ chatType: 'p2p' });
    expect(card.markdown).toContain('/help');
    expect(card.markdown).not.toContain('/new');
    expect(card.markdown).not.toContain('/status');
  });
});

describe('createLarkWelcomeService', () => {
  const kvWithRecords = (records: Record<string, string> = {}) => {
    const store = new Map(Object.entries(records));
    return {
      get: vi.fn(async (key: string) => store.get(key)),
      set: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
      compareAndSet: vi.fn(async (key: string, expected: string | undefined, value: string) => {
        if (store.get(key) !== expected) return false;
        store.set(key, value);
        return true;
      }),
      snapshot: () => [...store.entries()]
    };
  };

  it('bot 入群只发一次欢迎；重复事件被 CAS 去重', async () => {
    const kv = kvWithRecords();
    const send = vi.fn(async () => {});
    const service = createLarkWelcomeService({ appId: 'cli_a', kv, send, capabilities: { ...fullCapabilities } });

    await service.welcomeBotAdded('oc_group');
    await service.welcomeBotAdded('oc_group');

    expect(send).toHaveBeenCalledTimes(1);
    expect(kv.compareAndSet).toHaveBeenCalledWith('lark.welcomed.cli_a.oc_group', undefined, expect.any(String));
    const content = send.mock.calls[0]![1];
    expect(content.title).toBe('Dutydeck 机器人已入群');
  });

  it('重启后 kv 已有记录时不重发欢迎', async () => {
    const kv = kvWithRecords({ 'lark.welcomed.cli_a.oc_old': JSON.stringify({ at: '2026-09-12T00:00:00.000Z' }) });
    const send = vi.fn(async () => {});
    const service = createLarkWelcomeService({ appId: 'cli_a', kv, send });

    await service.welcomeBotAdded('oc_old');

    expect(send).not.toHaveBeenCalled();
  });

  it('群聊普通消息不触发私聊欢迎；只有 p2p 会话首次消息才发私聊欢迎', async () => {
    const kv = kvWithRecords();
    const send = vi.fn(async () => {});
    const service = createLarkWelcomeService({ appId: 'cli_a', kv, send, capabilities: { ...fullCapabilities } });

    // 群消息路径根本不调用 welcomeP2pChat；这里直接验证 p2p 与群使用互不串扰的键。
    await service.welcomeP2pChat('ou_dm');
    await service.welcomeP2pChat('ou_dm');
    await service.welcomeBotAdded('oc_group');

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![1].title).toBe('欢迎使用 Dutydeck');
    expect(send.mock.calls[1]![1].title).toBe('Dutydeck 机器人已入群');
    expect(kv.snapshot().map(([key]) => key).sort()).toEqual([
      'lark.welcomed.cli_a.oc_group',
      'lark.welcomed.cli_a.ou_dm'
    ]);
  });

  it('欢迎发送失败不抛出且不重发（标记已认领）', async () => {
    const kv = kvWithRecords();
    const warn = vi.fn();
    const send = vi.fn(async () => { throw new Error('open api 500'); });
    const service = createLarkWelcomeService({ appId: 'cli_a', kv, send, log: { warn } });

    await expect(service.welcomeP2pChat('ou_dm')).resolves.toBeUndefined();
    await service.welcomeP2pChat('ou_dm');

    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'ou_dm' }), expect.stringContaining('欢迎卡失败'));
  });

  it('kv 不支持 CAS 时退化为 get/set，已有记录同样不重发', async () => {
    const store = new Map<string, string>();
    const kv = {
      get: vi.fn(async (key: string) => store.get(key)),
      set: vi.fn(async (key: string, value: string) => { store.set(key, value); })
    };
    const send = vi.fn(async () => {});
    const service = createLarkWelcomeService({ appId: 'cli_a', kv, send });

    await service.welcomeBotAdded('oc_group');
    await service.welcomeBotAdded('oc_group');

    expect(send).toHaveBeenCalledTimes(1);
    expect(kv.get).toHaveBeenCalledWith('lark.welcomed.cli_a.oc_group');
  });

  it('kv 读取异常时跳过欢迎且不抛出', async () => {
    const kv = {
      get: vi.fn(async () => { throw new Error('kv down'); }),
      set: vi.fn(async () => {}),
      compareAndSet: vi.fn(async () => { throw new Error('kv down'); })
    };
    const send = vi.fn(async () => {});
    const warn = vi.fn();
    const service = createLarkWelcomeService({ appId: 'cli_a', kv, send, log: { warn } });

    await expect(service.welcomeP2pChat('ou_dm')).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'ou_dm' }), expect.stringContaining('去重标记失败'));
  });

  it('空 chatId 直接忽略', async () => {
    const kv = kvWithRecords();
    const send = vi.fn(async () => {});
    const service = createLarkWelcomeService({ appId: 'cli_a', kv, send });

    await service.welcomeBotAdded('');

    expect(kv.compareAndSet).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('欢迎卡使用生效路由策略', () => {
  it.each(['always', 'topic', 'never', 'ambient'] as const)('%s 给出可触发的帮助和续聊示例', mentionPolicy => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy, chatMode: 'topic' } });
    expect(card.markdown).toContain(mentionPolicy === 'never' || mentionPolicy === 'ambient' ? '`/help`' : '`@我 /help`');
    expect(card.markdown).toContain('原任务话题');
    if (mentionPolicy === 'always') expect(card.markdown).toContain('每条任务消息和续聊都需要');
    if (mentionPolicy === 'topic') expect(card.markdown).toContain('原任务话题内续聊可直接回复');
  });
  it('私聊thread模式解释顶层新任务和原话题续聊', () => {
    const card = buildWelcomeCardContent({ chatType: 'p2p', routing: { p2pMode: 'thread' } });
    expect(card.markdown).toContain('每条顶层消息发起新任务');
    expect(card.markdown).toContain('/status 也请在原话题发送');
  });
});

 it('欢迎服务在发送时读取当前路由配置', async () => {
   const send = vi.fn(async (_chatId: string, _content: ReturnType<typeof buildWelcomeCardContent>) => {});
   const routing = vi.fn(async () => ({ mentionPolicy: 'topic' as const, chatMode: 'topic' as const }));
   const welcome = createLarkWelcomeService({ appId: 'app_current', kv: { get: async () => undefined, set: async () => {} }, send, routing });
   await welcome.welcomeBotAdded('oc_topic');
   expect(routing).toHaveBeenCalledWith('oc_topic', 'group');
   expect(send.mock.calls[0]![1].markdown).toContain('原任务话题内续聊可直接回复');
 });

describe('欢迎卡的身份边界说明', () => {
  it('群里所有成员都能使唤时，明说机器人用的是部署者的身份', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', capabilities: { ...fullCapabilities }, routing: { allChatMembers: true } });
    expect(card.markdown).toContain('本群所有成员');
    expect(card.markdown).toContain('部署这台 Dutydeck 的系统账号');
    expect(card.elements.every(element => element.tag === 'markdown')).toBe(true);
  });

  it('群没有对全员开放、或是私聊时不加这句', () => {
    expect(buildWelcomeCardContent({ chatType: 'group', capabilities: { ...fullCapabilities }, routing: { allChatMembers: false } }).markdown)
      .not.toContain('部署这台 Dutydeck 的系统账号');
    expect(buildWelcomeCardContent({ chatType: 'group', capabilities: { ...fullCapabilities } }).markdown)
      .not.toContain('部署这台 Dutydeck 的系统账号');
    expect(buildWelcomeCardContent({ chatType: 'p2p', capabilities: { ...fullCapabilities }, routing: { allChatMembers: true } }).markdown)
      .not.toContain('部署这台 Dutydeck 的系统账号');
  });
});


describe('欢迎卡使用生效群参与模式', () => {
  it.each(['always', 'ambient'] as const)('selective 优先于 %s，说明判断与 OK 标记并保留身份边界', mentionPolicy => {
    const card = buildWelcomeCardContent({ chatType: 'group', capabilities: fullCapabilities, routing: { mentionPolicy, participation: 'selective', allChatMembers: true } });
    expect(card.markdown).toContain('Tag 按需参与');
    expect(card.markdown).toContain('普通消息会先判断是否需要回复');
    expect(card.markdown).toContain('决定回复时会添加 **OK** 处理标记');
    expect(card.markdown).not.toContain('每条任务消息和续聊都需要');
    expect(card.markdown).not.toContain('本群普通消息也会触发任务');
    expect(card.markdown).toContain('部署这台 Dutydeck 的系统账号');
    expect(card.markdown).toContain('/help');
    expect(card.markdown).toContain('/cancel');
  });

  it('observe 明确普通消息只观察，不承诺自动回复或处理标记', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'ambient', participation: 'observe' } });
    expect(card.markdown).toContain('普通消息只会被观察，不会自动回复');
    expect(card.markdown).not.toContain('本群普通消息也会触发任务');
    expect(card.markdown).not.toContain('OK');
  });

  it.each(['always', 'topic', 'never', 'ambient'] as const)('off 保留 %s 原欢迎文案', mentionPolicy => {
    const original = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy } });
    const disabled = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy, participation: 'off' } });
    expect(disabled).toEqual(original);
  });

  it('积极档说明不用 @，并告诉用户怎么调整接话方式', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation: 'eager' } });
    expect(card.markdown).toContain('本群参与强度：**积极**');
    expect(card.markdown).toContain('不用 @我');
    expect(card.markdown).toContain('「积极点」「按需」「话题里不用@」或「只在@时回」');
    expect(card.markdown).not.toContain('每条任务消息和续聊都需要');
    expect(card.markdown).not.toContain('OK');
  });

  it.each([['always', '只在 @ 时'], ['topic', '话题内免 @'], ['never', '积极'], ['ambient', '积极']] as const)('%s 写明当前档位「%s」', (mentionPolicy, label) => {
    expect(buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy } }).markdown).toContain(`本群参与强度：**${label}**`);
  });

  it('按需、积极档没配负责范围时说明多机器人群要指定接话人；配了负责范围或只在 @ 时不提', () => {
    const multiBot = '有多个机器人且本群没指定接话人时，没 @ 的消息我不接，要我接就 @我 说「你负责接话」';
    for (const participation of ['selective', 'eager'] as const) {
      expect(buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation } }).markdown).toContain(multiBot);
      expect(buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation, roleScope: '报警和告警排查' } }).markdown).not.toContain(multiBot);
    }
    expect(buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'always', participation: 'off' } }).markdown).not.toContain(multiBot);
  });

  it('按需档在话题内免 @ 时说明话题内可直接回复', () => {
    expect(buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation: 'selective' } }).markdown)
      .toContain('本群参与强度：**按需**（Tag 按需参与）。没 @我 的普通消息会先判断是否需要回复');
    expect(buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation: 'selective' } }).markdown).toContain('原任务话题内续聊可直接回复');
  });

  it('私聊不受群参与模式影响', () => {
    expect(buildWelcomeCardContent({ chatType: 'p2p', routing: { participation: 'selective' } }))
      .toEqual(buildWelcomeCardContent({ chatType: 'p2p' }));
  });
});

describe('欢迎卡展示角色', () => {
  it('有名称和负责范围：介绍名称，并说明只接范围内的事', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'always', roleTitle: '告警值班', roleScope: '报警和告警排查' } });
    expect(card.markdown.startsWith('我是「告警值班」，负责：报警和告警排查。没 @ 我的消息里，我只接这些范围内的事；其他事请 @ 我。')).toBe(true);
    expect(card.elements[0]!.content).toContain('我是「告警值班」');
  });

  it('只有名称：显示名称，但不宣称按范围接话', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'always', roleTitle: '告警值班' } });
    expect(card.markdown).toContain('我是「告警值班」');
    expect(card.markdown).not.toContain('我只接这些范围内的事');
  });

  it('只有负责范围：说明按范围接话，但不编造名称', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'always', roleScope: '报警和告警排查' } });
    expect(card.markdown).toContain('负责：报警和告警排查。没 @ 我的消息里，我只接这些范围内的事；其他事请 @ 我。');
    expect(card.markdown).toContain('我是 **Dutydeck**');
  });

  it('没有角色：沿用原文案', () => {
    expect(buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'always' } }))
      .toEqual(buildWelcomeCardContent({ chatType: 'group' }));
  });

  it('有 scope 且 eager 档：保留对别人说/表情致谢边界，说明范围处理，不承诺「我都会接」', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation: 'eager', roleTitle: '告警值班', roleScope: '报警和告警排查' } });
    expect(card.markdown).toContain('除了明显是对别人说的、只有表情或致谢的消息，明确叫我、或负责范围内需要处理的消息我才会接；范围外请 **@我**。');
    expect(card.markdown).not.toContain('群里的消息我都会接');
    expect(card.markdown).not.toContain('不用 @我');
  });

  it('有 scope 且 selective 档：说明明确叫我或范围处理，范围外请 @', () => {
    const card = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'always', participation: 'selective', roleTitle: '告警值班', roleScope: '报警和告警排查' } });
    expect(card.markdown).toContain('没 @我 的普通消息里，明确叫我、或负责范围内需要处理的消息才会接，决定回复时会添加 **OK** 处理标记；范围外请 **@我**。');
  });

  it('title-only 或无 scope 在 eager/selective 下不产生范围接话承诺，保持原有行为说明', () => {
    const eagerTitleOnly = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation: 'eager', roleTitle: '助手' } });
    expect(eagerTitleOnly.markdown).toContain('群里的消息我都会接，不用 @我');

    const eagerNoRole = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'topic', participation: 'eager' } });
    expect(eagerNoRole.markdown).toContain('群里的消息我都会接，不用 @我');

    const observeWithScope = buildWelcomeCardContent({ chatType: 'group', routing: { mentionPolicy: 'ambient', participation: 'observe', roleScope: '报警排查' } });
    expect(observeWithScope.markdown).toContain('本群普通消息只会被观察，不会自动回复。明确需要我执行任务时，可以 **@我**。');
  });
});
