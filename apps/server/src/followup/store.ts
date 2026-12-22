// 巡检的本地记录，都在 config 表：设置与进度、每条事项的提醒记录、发出去的卡片。待办本身的状态只在外部系统里。
import type { CollaborationScope, ConfigRepository, FollowupPatrolSettings, FollowupRunSummary } from '@dutydeck/shared';
import { jsonSha256 } from '../platform/hash.js';
import type { FollowupMissing } from './checks.js';

const prefix = 'followup.';
/** appId 紧跟前缀，拆分机器人数据时按它归属。 */
const scoped = (kind: string, scope: CollaborationScope) => `${prefix}${scope.appId}.${kind}.${scope.chatId}`;

export interface FollowupTrack {
  key: string; url?: string;
  /** 上次提醒时看到的版本和状态；变了说明有人处理过，从头开始算。 */
  version?: string; status?: string;
  remindedAt?: string;
  /** 连续几次提醒没有回应。 */
  unanswered: number;
  muted?: boolean;
}
export interface FollowupEntry {
  id: string;
  kind: 'item' | 'reopen' | 'signal' | 'candidate';
  key: string; title: string; url?: string;
  /** 为什么提醒，每行一句。 */
  reasons: string[];
  itemId?: string; version?: string; signalKey?: string;
  missing: FollowupMissing[];
  dueDate?: string;
  suggested: { dueDate?: string; priority?: string };
  /** 新增待办时写进说明的内容。 */
  description?: string;
  owner?: { openId: string; name?: string };
  state: 'open' | 'writing' | 'done' | 'muted' | 'skipped' | 'gone' | 'unknown';
  /** 处理结果，或上一次没写成的原因。 */
  note?: string;
}
export interface FollowupCard {
  version: 1; id: string;
  /** 所属巡检。收尾卡可能发在别的群，见 to。 */
  scope: CollaborationScope;
  generation: number;
  kind: 'preview' | 'direct' | 'group' | 'closing';
  to: { openId: string } | { chatId: string; replyTo?: string };
  title: string; lead: string[]; entries: FollowupEntry[]; tail: string[];
  /** 来源不支持写入时不画写入按钮。 */
  writable: boolean;
  priorities?: string[];
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'unknown';
  sendingAt?: string; messageId?: string; error?: string;
  /** 提醒次数已经记到各条事项上。 */
  tracked?: boolean;
  /** 预览卡：已经点过开始。 */
  started?: boolean;
  createdAt: string;
}
export interface FollowupListed { key: string; title: string; url?: string; owner?: string; note?: string }
export interface FollowupPatrol {
  version: 1; scope: CollaborationScope; settings: FollowupPatrolSettings;
  /** 每次保存加一，用于页面并发保存。 */
  revision: number;
  /** 来源、负责人、人员对应或检查项变了才加一；旧卡随之失效，并回到预览。 */
  generation: number;
  stage: 'preview' | 'live' | 'paused';
  pausedReason?: string;
  /** 早于它的计划时刻不补跑。 */
  armedAt: string;
  /** 已经处理完的那个计划时刻。 */
  period?: string;
  /** 等着马上跑一次：保存后的预览，或刚点了开始。 */
  pending?: { kind: 'preview' | 'start'; id: string };
  /** 已经定下要发什么、正在逐张发送；重启后从这里接着发，不重新计算。 */
  run?: { id: string; /** 刚点了开始：不受两次汇总的最短间隔限制。 */ start?: boolean; period?: string; generation: number; directs: string[]; group?: Pick<FollowupCard, 'title' | 'lead' | 'entries' | 'writable' | 'priorities'> & { print: unknown; silent: FollowupListed[]; undelivered: FollowupListed[]; mutedCount: number }; preview?: { card: string; print: string } };
  retry?: { count: number; at: string };
  failureNoticed?: boolean;
  previewPrint?: string; groupPrint?: string; groupSentAt?: string;
  lastRun?: FollowupRunSummary;
}

const parse = <T>(raw: string | undefined): T | undefined => raw ? JSON.parse(raw) as T : undefined;

export class FollowupStore {
  constructor(readonly config: ConfigRepository) {}
  private async rows<T>(start: string): Promise<Array<{ key: string; raw: string; value: T }>> {
    return (await this.config.list?.(start) ?? []).map(row => ({ key: row.key, raw: row.value, value: JSON.parse(row.value) as T }));
  }
  /** 读出、改、按原值写回；撞上并发修改就重来。change 返回 undefined 表示不改。 */
  private async change<T>(key: string, change: (current: T | undefined) => T | undefined): Promise<T | undefined> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const raw = await this.config.get(key), current = parse<T>(raw), next = change(current);
      if (next === undefined) return current;
      if (await this.config.compareAndSet!(key, raw, JSON.stringify(next))) return next;
    }
    throw new Error('FOLLOWUP_STORE_CONFLICT');
  }

  patrol(scope: CollaborationScope) { return this.config.get(scoped('patrol', scope)).then(raw => parse<FollowupPatrol>(raw)); }
  async patrols(appId: string) { return (await this.rows<FollowupPatrol>(`${prefix}${appId}.patrol.`)).map(row => row.value); }
  changePatrol(scope: CollaborationScope, change: (current: FollowupPatrol | undefined) => FollowupPatrol | undefined) { return this.change(scoped('patrol', scope), change); }

  private trackKey(scope: CollaborationScope, key: string) { return `${scoped('track', scope)}.${jsonSha256(key).slice(0, 40)}`; }
  async tracks(scope: CollaborationScope) { return new Map((await this.rows<FollowupTrack>(`${scoped('track', scope)}.`)).map(row => [row.value.key, row.value])); }
  setTrack(scope: CollaborationScope, track: FollowupTrack) { return this.config.set(this.trackKey(scope, track.key), JSON.stringify(track)); }
  async removeTrack(scope: CollaborationScope, key: string) {
    const id = this.trackKey(scope, key), raw = await this.config.get(id);
    if (raw) await this.config.remove?.(id, raw);
  }

  /** 从信号认领出来的待办；外部系统不返回对应关系时靠它认。 */
  async links(scope: CollaborationScope) { return new Map((await this.rows<{ signalKey: string; itemId: string }>(`${scoped('link', scope)}.`)).map(row => [row.value.signalKey, row.value.itemId])); }
  link(scope: CollaborationScope, signalKey: string, itemId: string) { return this.config.set(`${scoped('link', scope)}.${jsonSha256(signalKey).slice(0, 40)}`, JSON.stringify({ signalKey, itemId })); }

  private cardKey(appId: string, id: string) { return `${prefix}${appId}.card.${id}`; }
  card(appId: string, id: string) { return this.config.get(this.cardKey(appId, id)).then(raw => parse<FollowupCard>(raw)); }
  async cards(appId: string) { return (await this.rows<FollowupCard>(`${prefix}${appId}.card.`)).map(row => row.value); }
  /** 同一编号只建一次；已经有了就用原来那张。 */
  async addCard(card: FollowupCard): Promise<FollowupCard> { return (await this.change<FollowupCard>(this.cardKey(card.scope.appId, card.id), current => current ? undefined : card))!; }
  changeCard(appId: string, id: string, change: (current: FollowupCard) => FollowupCard | undefined) {
    return this.change<FollowupCard>(this.cardKey(appId, id), current => current && change(current));
  }

  private askedKey(scope: CollaborationScope, id: string) { return `${prefix}${scope.appId}.asked.${id}`; }
  /** 同一话题里同一件事只问一次；第一次返回 true。 */
  async ask(scope: CollaborationScope, id: string, at: string) { return this.config.compareAndSet!(this.askedKey(scope, id), undefined, JSON.stringify({ at })); }
  async unask(scope: CollaborationScope, id: string) { const raw = await this.config.get(this.askedKey(scope, id)); if (raw) await this.config.remove?.(this.askedKey(scope, id), raw); }

  async prune(appId: string, before: string) {
    const [cards, asked] = await Promise.all([this.rows<FollowupCard>(`${prefix}${appId}.card.`), this.rows<{ at: string }>(`${prefix}${appId}.asked.`)]);
    for (const row of [...cards.filter(row => row.value.createdAt < before), ...asked.filter(row => row.value.at < before)]) await this.config.remove?.(row.key, row.raw);
  }
}
