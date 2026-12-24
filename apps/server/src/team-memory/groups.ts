// 哪些群此刻生效。很多群处理完一件事就没人说话或解散了，所以来源群只看本地记录：
// 确认过一次是内部群就一直算，只有现在被关掉、或已知变成外部群才隐藏。正在提问的群另外要求最近核实过。
import type { ConfigRepository, LarkGroupOptions, StoredLarkConfig, TeamMemoryGroupState, TeamMemoryItem } from '@dutydeck/shared';
import { confirmedInternal, readChatFacts, readGroupOptions, type LarkChatFacts } from '../bots/group-facts.js';
import { matchGroupRule, teamMemoryStatus } from '../bots/group-rules.js';

export interface TeamMemoryGroupsOptions {
  config: Pick<ConfigRepository, 'get'>;
  /** 向飞书核实这个群；一小时内核实过的直接返回，查不到时沿用本地记录。 */
  refresh(config: StoredLarkConfig, chatId: string, options: { actor?: TeamMemorySenderTenant; waitMs?: number }): Promise<unknown>;
  now(): number;
}
export interface TeamMemorySenderTenant { senderTenantKey?: string; tenantKey?: string }

/** 按本地记录判断一个群的状态。 */
export function groupState(config: StoredLarkConfig, facts: LarkChatFacts | undefined, options: LarkGroupOptions): TeamMemoryGroupState {
  if (!teamMemoryStatus(config, matchGroupRule(config, facts).rule, options, { observedAt: '', external: false }).on) return 'off';
  return facts?.external ? 'external' : facts?.external === false && !facts.p2p ? 'on' : 'unconfirmed';
}

export class TeamMemoryGroups {
  constructor(private readonly options: TeamMemoryGroupsOptions) {}

  /** 只看本地记录，不问飞书。 */
  async state(config: StoredLarkConfig, chatId: string): Promise<TeamMemoryGroupState> {
    const { config: store } = this.options;
    const [facts, options] = await Promise.all([readChatFacts(store, config.appId, chatId), readGroupOptions(store, config.appId, chatId)]);
    return groupState(config, facts, options);
  }
  /** 先核实再看。 */
  async verify(config: StoredLarkConfig, chatId: string, options: { actor?: TeamMemorySenderTenant; waitMs?: number } = {}): Promise<TeamMemoryGroupState> {
    await this.options.refresh(config, chatId, options);
    return this.state(config, chatId);
  }
  /** 能不能在这个群里引用：群自己要生效，而且一小时内核实过是内部群。 */
  async readable(config: StoredLarkConfig, chatId: string): Promise<boolean> {
    return await this.state(config, chatId) !== 'off' && await this.verify(config, chatId) === 'on'
      && confirmedInternal(await readChatFacts(this.options.config, config.appId, chatId), new Date(this.options.now()));
  }

  async hidden(config: StoredLarkConfig, chatIds: Iterable<string>): Promise<Set<string>> {
    const found = new Set<string>();
    for (const chatId of new Set(chatIds)) if (['off', 'external'].includes(await this.state(config, chatId))) found.add(chatId);
    return found;
  }
  /** 去掉被隐藏的来源；来源都被隐藏、或只剩提问的条目整条去掉。 */
  async visible(config: StoredLarkConfig, items: TeamMemoryItem[]): Promise<TeamMemoryItem[]> {
    const hidden = await this.hidden(config, items.flatMap(item => item.sources.map(source => source.chatId)));
    return items.map(item => ({ ...item, sources: item.sources.filter(source => !hidden.has(source.chatId)) })).filter(item => item.sources.some(source => !source.question));
  }
}
