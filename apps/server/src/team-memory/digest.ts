// 每周一上午给机器人管理员私聊一张确认卡：待确认的约定、说法冲突，和本周新增、结束的数量。没有要处理的不发。
import { createHash } from 'node:crypto';
import { errorMessage, RuntimeError, type StoredLarkConfig, type TeamMemoryActor, type TeamMemoryDigest, type TeamMemoryItem } from '@dutydeck/shared';
import type { TeamMemory } from './service.js';
import { beijing, dateOf } from './view.js';

export type TeamMemoryDigestAction = 'confirm' | 'reject' | 'keep' | 'drop';
/** 卡片上显示的内容，按条目此刻的状态现算。open 为 false 的已经处理过，只显示结果。 */
export interface TeamMemoryDigestCard {
  id: string; added: number; ended: number; more: number;
  pending: Array<{ item: TeamMemoryItem; open: boolean; replaces?: TeamMemoryItem }>;
  conflicts: Array<{ items: TeamMemoryItem[]; open: boolean }>;
}
export interface TeamMemoryDigestChannel {
  admins(appId: string): Promise<string[]>;
  isAdmin(appId: string, openId: string): Promise<boolean>;
  quietUntil(config: StoredLarkConfig, now: number): number | undefined;
  /** 返回消息编号；同一张卡重复发送由 id 去重。 */
  send(config: StoredLarkConfig, openId: string, card: TeamMemoryDigestCard): Promise<string>;
  update(config: StoredLarkConfig, messageId: string, card: TeamMemoryDigestCard): Promise<void>;
  name(config: StoredLarkConfig, openId: string): Promise<string | undefined>;
}
export interface TeamMemoryDigestResult { type: 'success' | 'info' | 'error'; content: string }

const dayMs = 24 * 60 * 60_000, retryMs = 30 * 60_000, sendHour = 10;
const pendingLimit = 10, conflictLimit = 5;

export class TeamMemoryDigests {
  private readonly retryAt = new Map<string, number>();
  constructor(private readonly memory: TeamMemory, private readonly channel: TeamMemoryDigestChannel) {}

  /** 周一 10 点到当天结束之间检查一次；那天服务一直没开就等下一周，管理页随时能处理。 */
  async tick(): Promise<void> {
    const { store, channel, log } = this.memory.options, now = this.memory.now(), local = beijing(now);
    if (local.getUTCDay() !== 1 || local.getUTCHours() < sendHour) return;
    const week = dateOf(now);
    for (const config of await channel.bots()) {
      const { appId } = config;
      if (store.digestWeekDone(appId, week) || (this.retryAt.get(appId) ?? 0) > now || this.channel.quietUntil(config, now)) continue;
      try { await this.send(config, week, now); store.finishDigestWeek(appId, week, now); this.retryAt.delete(appId); }
      catch (error) { this.retryAt.set(appId, now + retryMs); log.warn({ error: errorMessage(error), appId }, '团队记忆的每周确认卡没有发成，稍后重试'); }
    }
  }

  private async send(config: StoredLarkConfig, week: string, now: number) {
    const { store } = this.memory.options, { appId } = config;
    const admins = await this.channel.admins(appId);
    if (!admins.length) return;
    // 等得久的排前面。
    const open = (status: 'pending' | 'disputed') => store.list({ appId, statuses: [status], limit: 200 }).items.reverse();
    const { groups } = this.memory, waiting = await groups.visible(config, open('pending'));
    const disputed = open('disputed'), shown = new Set((await groups.visible(config, disputed)).map(item => item.number));
    const seen = new Set<number>(), conflicts: number[][] = [];
    let hidden = 0;
    for (const item of disputed) {
      if (seen.has(item.number)) continue;
      const group = [item.number, ...item.conflicts];
      group.forEach(number => seen.add(number));
      // 有一边看不到的整组不上卡：选定一条会把没看到的那条也处理掉，留给管理页。
      if (group.every(number => shown.has(number))) conflicts.push(group); else if (group.some(number => shown.has(number))) hidden++;
    }
    if (!waiting.length && !conflicts.length) return;
    const pending = waiting.map(item => item.number), more = Math.max(0, pending.length - pendingLimit) + Math.max(0, conflicts.length - conflictLimit) + hidden;
    const errors: unknown[] = [];
    for (const adminId of admins) {
      const id = `tmd_${createHash('sha256').update(JSON.stringify([appId, adminId, week])).digest('hex').slice(0, 32)}`;
      const digest = store.saveDigest({ id, appId, adminId, week, pending: pending.slice(0, pendingLimit), conflicts: conflicts.slice(0, conflictLimit), ...store.changes(appId, now - 7 * dayMs), more }, now);
      if (digest.messageId) continue;
      // 一位管理员收不到不影响其他人；已经收到的下次不会再发。
      try { store.digestSent(digest.id, await this.channel.send(config, adminId, await this.card(config, digest))); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  }

  /** 首次发送和每次刷新都按此刻看得到的条目和来源重新算。 */
  private async card(config: StoredLarkConfig, { id, appId, pending, conflicts, added, ended, more }: TeamMemoryDigest): Promise<TeamMemoryDigestCard> {
    const { store } = this.memory.options, get = (number: number) => store.get(appId, number);
    // 卡片发出后又有新说法加入同一组冲突的，一起显示。
    const groups = conflicts.map(numbers => [...new Set(numbers.flatMap(number => [number, ...get(number)?.conflicts ?? []]))]);
    // 记下来：这些新说法的按钮才能用，处理完以后也还显示在卡片上。
    if (groups.some((numbers, index) => numbers.length > conflicts[index]!.length)) store.digestConflicts(id, groups);
    const items = new Map([...pending, ...groups.flat()].flatMap(number => { const item = get(number); return item ? [[number, item] as const] : []; }));
    const olds = [...items.values()].flatMap(item => item.replaces ? get(item.replaces) ?? [] : []);
    const visible = new Map((await this.memory.groups.visible(config, [...items.values(), ...olds])).map(item => [item.number, item]));
    // 原话都撤回或删除了的已经没有内容，只显示处理结果；来源都被隐藏的不显示。
    const show = (number: number) => { const item = items.get(number); return visible.get(number) ?? (item && !item.sources.length ? item : undefined); };
    return { id, added, ended, more,
      pending: pending.flatMap(number => {
        const item = show(number), old = olds.find(other => other.number === item?.replaces), replaces = old && (visible.get(old.number) ?? { ...old, content: '', sources: [] });
        return item ? [{ item, open: item.status === 'pending', ...(replaces ? { replaces } : {}) }] : [];
      }),
      conflicts: groups.flatMap(numbers => { const members = numbers.flatMap(number => show(number) ?? []); return members.length === numbers.length ? [{ items: members, open: members.length > 1 && members.every(item => item.status === 'disputed') }] : []; }) };
  }

  /** 点按钮。expected 是卡片上显示的版本：内容变了就不执行，只把卡片换成最新的。 */
  async act(appId: string, input: { digestId: string; action: TeamMemoryDigestAction; number: number; expected: Record<number, number> }, operator: string | undefined): Promise<TeamMemoryDigestResult> {
    const digest = this.memory.options.store.digest(input.digestId);
    if (!digest || digest.appId !== appId || ![...digest.pending, ...digest.conflicts.flat()].includes(input.number)) return { type: 'error', content: '这张卡片已失效，请到管理页处理。' };
    if (!operator || !await this.channel.isAdmin(appId, operator)) return { type: 'error', content: '只有机器人管理员能处理。' };
    const config = await this.memory.bot(appId), card = await this.card(config, digest);
    const members = [...card.pending.map(({ item }) => [item]), ...card.conflicts.map(({ items }) => items)].find(items => items.some(item => item.number === input.number));
    if (!members) return { type: 'error', content: '这一项的来源群关闭了团队记忆或变成了外部群，请到管理页处理。' };
    const name = await this.channel.name(config, operator).catch(() => undefined);
    const actor: TeamMemoryActor = { id: operator, ...(name ? { name } : {}) };
    // 飞书只等几秒，卡片在后台换成最新的；换不成时提示里已经说了结果。
    const refresh = () => { if (digest.messageId) void this.card(config, this.memory.options.store.digest(digest.id) ?? digest).then(latest => this.channel.update(config, digest.messageId!, latest)).catch(error => this.memory.options.log.warn({ error: errorMessage(error), appId }, '更新团队记忆确认卡失败')); };
    try {
      // 一组里只要有一条卡片上没显示过，就先让人看到再选。
      if (members.some(item => input.expected[item.number] === undefined)) throw new RuntimeError('TEAM_MEMORY_CHANGED', '这一组又有了新的说法。', 409);
      this.memory.act(appId, input.number, input.action === 'keep' ? 'confirm' : input.action, actor, { expected: input.expected });
      refresh();
      return { type: 'success', content: { confirm: `#${input.number} 已生效。`, reject: `#${input.number} 不采用。`, keep: `已保留 #${input.number}。`, drop: '这几条都不采用。' }[input.action] };
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      refresh();
      return { type: 'info', content: error.code === 'TEAM_MEMORY_CHANGED' ? '这条已经处理过或内容有变化，卡片已更新。' : error.message };
    }
  }
}
