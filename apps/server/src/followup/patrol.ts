// 待办巡检：到点读一遍来源，把要跟进的事私信给负责人、汇总到群里；卡片上点一下就写回来源。
//
// 归群所有的规则和定时计划一致：一个群一份，由负责人本人在飞书里确认后才对外生效；改了读什么、提醒谁就回到预览；
// 负责人失去本群权限时暂停并说明。它不跑 Agent，所以不进会话的定时计划，只有自己的一份进度记录。
import {
  followupCheckLabels, followupPatrolSettingsSchema, localFollowupSource, mapLimit, RuntimeError, serialByKey, sleep, withTimeout,
  type CollaborationScope, type FollowupCandidate, type FollowupChange, type FollowupItem, type FollowupPatrolSettings, type FollowupPatrolSettingsInput, type FollowupPatrolView, type FollowupPerson, type FollowupRunSummary
} from '@dutydeck/shared';
import { jsonSha256 } from '../platform/hash.js';
import { evaluateFollowups, isDate, itemVersion, localDate, plainText, scheduledAt, shortTitle, type FollowupFinding, type FollowupSourceData } from './checks.js';
import { FollowupUnknownResult, shown, unknownResult, type FollowupSource, type FollowupSources, type FollowupWriteResult } from './sources.js';
import type { FollowupCard, FollowupEntry, FollowupListed, FollowupPatrol, FollowupStore, FollowupTrack } from './store.js';

const minute = 60_000, day = 24 * 60 * minute;
/** 读取失败后的重试间隔；都失败就等下一周，并私信负责人一次。 */
const retryDelays = [10 * minute, 60 * minute, 6 * 60 * minute];
/** 定下要发什么之后，这么久还没发完就作废。 */
const runLimit = day;
/** 停机错过计划时刻时，这么久以内补跑。 */
const catchUp = 3 * day;
/** 飞书按编号去重一小时；超过就不能再重发，只能按结果未知处理。 */
const resendWindow = 50 * minute;
const groupGap = 5 * day;
const closedDays = 90;
/** 一次最多私信这么多人，其余的排到之后几周：积压很多时，第一次不会同时打扰所有人。 */
const maxDirectPeople = 10;
const maxDirectEntries = 6, maxGroupEntries = 8, maxListed = 8;
const cardRetention = 90 * day;

export type FollowupAction = 'start' | 'keep' | 'done' | 'drop' | 'claim' | 'reopen' | 'record' | 'skip' | 'mute';
export interface FollowupToast { type: 'success' | 'info' | 'warning' | 'error'; content: string }
/** 飞书明确拒收时 definite 为 true；超时、断线时结果未知。 */
export class FollowupSendError extends Error { constructor(message: string, readonly definite: boolean) { super(message); } }
export interface FollowupChannel {
  /** 由本进程服务、正在监听的机器人。 */
  apps(): Promise<string[]>;
  /** 现在能不能对外发：监听、外部群、通知暂停、用量上限；lost 是负责人已不能在本群使用机器人。 */
  gate(scope: CollaborationScope, responsible: string): Promise<{ state: 'ok' } | { state: 'blocked' | 'lost'; message: string }>;
  /** 正在免打扰时段内时返回结束时刻。 */
  quietUntil(appId: string, now: number): Promise<number | undefined>;
  /** 这个人此刻能不能在这个群里使用机器人；查不到时抛错。 */
  authorized(scope: CollaborationScope, openId: string): Promise<boolean>;
  /** 机器人还在监听，而且这个群现在允许使用（外部群按设置）；查不到时抛错。 */
  open(scope: CollaborationScope): Promise<boolean>;
  /** 已经确认是内部群；外部群和还没查清的群都返回 false。 */
  internal(scope: CollaborationScope): Promise<boolean>;
  /** 这个话题（根消息编号）是不是被静音了：静音时不主动发收尾卡。 */
  topicMuted(scope: CollaborationScope, topicId: string): Promise<boolean>;
  chatName(scope: CollaborationScope): Promise<string | undefined>;
  personName(appId: string, openId: string): Promise<string | undefined>;
  send(card: FollowupCard): Promise<{ messageId: string }>;
  update(card: FollowupCard): Promise<void>;
  text(appId: string, to: { openId: string } | { chatId: string }, text: string, idempotencyKey: string): Promise<void>;
}
export interface FollowupPatrolOptions {
  store: FollowupStore;
  sources: Pick<FollowupSources, 'list' | 'resolve'>;
  channel: FollowupChannel;
  /**
   * 反复出现的信号有没有现成结论。返回的内容会原样给群里的人看，跨群可见范围由实现方负责。
   */
  findConclusion?(scope: CollaborationScope, signal: { key: string; title: string }): Promise<string | undefined>;
  log: { warn(details: Record<string, unknown>, message: string): void };
  now?: () => number;
  /** 从收到点击算起，最多等这么久就先回一句「正在处理」。飞书回调要求 3 秒内返回。 */
  replyWithinMs?: number;
}
const invalid = (message: string, code = 'FOLLOWUP_INVALID') => new RuntimeError(code, message, 400);
const scopeKey = (scope: CollaborationScope) => `${scope.appId} ${scope.chatId}`;
/** 一次核对没有通过。retry 是一时的（暂时查不到、免打扰时段），稍后可能就行；其余不会自己变好。 */
interface Refusal { reason: 'waiting' | 'unsure' | 'person' | 'patrol' | 'target' | 'source'; retry: boolean; message: string }
const submissionDays = 14;
const normalized = (title: string) => shortTitle(title).replace(/\s+/g, '').toLowerCase();
const messageOf = (error: unknown) => error instanceof RuntimeError ? error.message : '服务暂时不可用。';

export class FollowupPatrols {
  private readonly runs = new Map<string, Promise<unknown>>();
  private readonly cardUpdates = new Map<string, Promise<unknown>>();
  /** 同一来源的新增、同一条待办的修改依次执行：后一个能看到前一个的结果。不同群可能用同一张表，所以按来源而不是按群排。 */
  private readonly changes = new Map<string, Promise<unknown>>();
  private readonly proposals = new Map<string, Promise<unknown>>();
  /** 还没确认送达的收尾卡（卡片编号 → 机器人），轮询时接着发。 */
  private readonly closing = new Map<string, string>();
  /** 本进程正在写入的条目；重启后还停在「写入中」的，结果就是未知。 */
  private readonly writing = new Set<string>();
  private readonly background = new Set<Promise<unknown>>();
  private readonly recovered = new Set<string>();
  private prunedAt = 0;
  private readonly now: () => number;
  constructor(private readonly options: FollowupPatrolOptions) { this.now = options.now ?? Date.now; }
  private get store() { return this.options.store; }
  private get channel() { return this.options.channel; }
  private iso(at = this.now()) { return new Date(at).toISOString(); }
  private detach(work: Promise<unknown>) {
    const tracked = work.catch(error => this.options.log.warn({ error }, '待办巡检后台处理失败')).finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }
  /** 等后台的发送、写入和改卡全部结束。 */
  async idle() { while (this.background.size) await Promise.all(this.background); }
  /** 停服时等正在进行的写入收尾，但不拖住退出；没等到的，下次启动标成结果未知。 */
  async close() { await withTimeout(this.idle(), 3_000).catch(() => undefined); }

  // ---- 设置 ----

  async view(scope: CollaborationScope): Promise<FollowupPatrolView> {
    const patrol = await this.store.patrol(scope), sources = this.options.sources.list(scope);
    if (!patrol) return { revision: 0, state: 'none', message: '本群还没有待办巡检。', sources };
    const name = patrol.settings.responsible.name ?? patrol.settings.responsible.openId;
    const state = !patrol.settings.enabled ? 'off' : patrol.stage;
    const missed = (patrol.submissions ?? []).filter(item => this.now() - Date.parse(item.at) < submissionDays * day);
    const submissions = missed.length ? `别的群提交的后续有 ${missed.length} 条没有顺利写进来${missed.length > 5 ? '，最近 5 条是' : ''}：${missed.slice(-5).map(item => `「${shortTitle(item.title)}」（${item.by}，${localDate(Date.parse(item.at))}）${item.reason}`).join(' ')}处理后保存一次设置，这段说明就会消失。` : '';
    return { revision: patrol.revision, state, settings: patrol.settings, sources, ...(patrol.lastRun ? { lastRun: patrol.lastRun } : {}),
      message: (state === 'off' ? '巡检已关闭，不读取待办，也不发送任何消息。'
        : state === 'preview' ? `正在预览：结果只私信给 ${name}。本人在私信卡片上点「开始发到群里」之前，不联系其他人，也不修改待办。`
        : state === 'paused' ? patrol.pausedReason ?? '巡检已暂停。' : `已开始：每周汇总到本群，个人事项私信给各自的负责人。`) + submissions };
  }

  async save(scope: CollaborationScope, input: FollowupPatrolSettingsInput, expectedRevision: number): Promise<FollowupPatrolView> {
    const parsed = followupPatrolSettingsSchema.safeParse(input);
    if (!parsed.success) throw invalid(parsed.error.issues.map(issue => `${issue.path.join('.')}：${issue.message}`).join('；'));
    const settings = parsed.data;
    let target: string | undefined;
    if (settings.enabled) {
      target = this.options.sources.resolve(settings.source, scope).target;
      const allowed = await this.channel.authorized(scope, settings.responsible.openId).catch(() => undefined);
      if (allowed === false) throw invalid('这位负责人不在本群，或不能在本群使用这个机器人。请换一位。', 'FOLLOWUP_RESPONSIBLE_INVALID');
    }
    const at = this.iso();
    await this.store.changePatrol(scope, current => {
      if ((current?.revision ?? 0) !== expectedRevision) throw new RuntimeError('FOLLOWUP_REVISION_CONFLICT', '巡检设置刚刚被改过，请刷新后重试。', 409);
      const what = ({ source, responsible, owners, checks }: FollowupPatrolSettings) => JSON.stringify([source, responsible.openId, Object.entries(owners).sort(), checks]);
      // 改了读什么、查什么、提醒谁，或原来已暂停，都要重新预览；时间和阈值可以直接生效。
      const moved = settings.enabled && target !== undefined && current?.target !== target;
      const renew = !current || current.stage === 'paused' || what(current.settings) !== what(settings) || moved;
      const reschedule = renew || !current.settings.enabled || current.settings.weekday !== settings.weekday || current.settings.time !== settings.time;
      const { run, retry: _retry, pausedReason: _reason, pending, submissions, ...rest } = current ?? { version: 1 as const, scope, stage: 'preview' as const, armedAt: at, generation: 0, revision: 0 } as FollowupPatrol;
      // 保存就算看过这些说明；还没私信过负责人的留着。
      const untold = submissions?.filter(item => !item.sent && !item.sendingAt);
      return { ...rest, ...(untold?.length ? { submissions: untold } : {}), scope, settings, revision: expectedRevision + 1, generation: rest.generation + (renew ? 1 : 0), stage: renew ? 'preview' : rest.stage,
        ...(settings.enabled ? { target } : {}),
        // 旧汇总上的按钮已经失效，内容没变也要重新发一张。
        ...(renew ? { groupPrint: undefined } : {}),
        armedAt: reschedule ? at : rest.armedAt,
        ...(!settings.enabled ? {} : renew ? { pending: { kind: 'preview' as const, id: at } } : pending ? { pending } : {}),
        // 关掉再打开、或中途改设置时，没发完的那次不接着发。
        ...(!renew && run && settings.enabled ? { run } : {}) };
    });
    if (settings.enabled) this.detach(this.runScope(scope));
    return this.view(scope);
  }

  /** 来源现在读写的是哪份数据；来源不可用或配置有误时没有。 */
  private targetOf(patrol: FollowupPatrol) { try { return this.options.sources.resolve(patrol.settings.source, patrol.scope).target; } catch { return undefined; } }
  /** 管理员在插件绑定里换了表：和改巡检设置一样回到预览，旧卡失效。 */
  private async retarget(patrol: FollowupPatrol): Promise<FollowupPatrol | undefined> {
    const target = this.targetOf(patrol), id = this.iso();
    if (target === undefined || target === patrol.target) return patrol;
    return this.store.changePatrol(patrol.scope, current => {
      if (!current || current.generation !== patrol.generation || current.revision !== patrol.revision) return undefined;
      const { run: _run, retry: _retry, groupPrint: _print, ...rest } = current;
      return { ...rest, target, generation: current.generation + 1, stage: 'preview', pending: { kind: 'preview', id } };
    });
  }

  /** 重新发一次预览。已经开始的巡检不退回预览。 */
  async preview(scope: CollaborationScope): Promise<FollowupPatrolView> {
    const id = this.iso();
    const next = await this.store.changePatrol(scope, current => {
      if (!current?.settings.enabled) throw new RuntimeError('FOLLOWUP_NOT_ENABLED', '本群没有开启待办巡检。', 409);
      if (current.stage === 'live') throw new RuntimeError('FOLLOWUP_ALREADY_LIVE', '巡检已经开始发到群里，不需要再预览。改来源、负责人或检查项后会自动重新预览。', 409);
      const { run: _run, retry: _retry, pausedReason: _reason, ...rest } = current;
      return { ...rest, stage: 'preview', ...(current.stage === 'paused' ? { generation: current.generation + 1, groupPrint: undefined } : {}), pending: { kind: 'preview', id } };
    });
    if (next) this.detach(this.runScope(scope));
    return this.view(scope);
  }

  // ---- 运行 ----

  async tick(): Promise<void> {
    const apps = await this.channel.apps(), now = this.now();
    if (now - this.prunedAt > day) { this.prunedAt = now; for (const appId of apps) await this.store.prune(appId, this.iso(now - cardRetention)); }
    for (const appId of apps) {
      if (!this.recovered.has(appId)) { this.recovered.add(appId); await this.recover(appId); }
      for (const [id, owner] of [...this.closing]) if (owner === appId) await this.sendClosing(appId, id, true).catch(error => this.options.log.warn({ error, cardId: id }, '话题收尾卡没能接着发'));
      for (const patrol of await this.store.patrols(appId)) {
        await this.tellSubmissions(patrol.scope).catch(error => this.options.log.warn({ error, scope: patrol.scope }, '没能把没写进来的后续告诉巡检负责人'));
        await this.runScope(patrol.scope).catch(error => this.options.log.warn({ error, scope: patrol.scope }, '待办巡检运行失败'));
      }
    }
  }
  /** 上次停服时还在写入的条目不重做：标成结果未知，请人去原系统核对。没确认送达的收尾卡接着发。 */
  private async recover(appId: string) {
    for (const card of await this.store.cards(appId)) {
      if (card.kind === 'closing' && (card.status === 'pending' || card.status === 'sending')) this.closing.set(card.id, appId);
      for (const entry of card.entries) {
        if (entry.state === 'writing' && !this.writing.has(`${card.id} ${entry.id}`)) await this.settle(card, entry.id, { state: 'unknown', note: '服务中途重启，写入结果未知。请先到原系统核对，不要重复操作。' });
      }
    }
  }
  runScope(scope: CollaborationScope): Promise<void> { return serialByKey(this.runs, scopeKey(scope), () => this.run(scope)); }

  private async note({ scope, generation }: FollowupPatrol, outcome: FollowupRunSummary['outcome'], message: string) {
    await this.store.changePatrol(scope, current => current?.generation !== generation || current.lastRun?.outcome === outcome && current.lastRun.message === message ? undefined
      : { ...current, lastRun: { at: this.iso(), outcome, message } });
  }
  /** 这次处理完了：同一个计划时刻不会再跑第二遍。 */
  private async finish(scope: CollaborationScope, generation: number, period: string | undefined, outcome: FollowupRunSummary['outcome'], message: string, extra: Partial<FollowupPatrol> = {}) {
    await this.store.changePatrol(scope, current => {
      if (!current || current.generation !== generation) return undefined;
      const { run: _run, retry: _retry, pending: _pending, ...rest } = current;
      return { ...rest, ...(period ? { period } : {}), ...extra, lastRun: { at: this.iso(), outcome, message } };
    });
  }

  private async run(scope: CollaborationScope): Promise<void> {
    const saved = await this.store.patrol(scope), now = this.now();
    if (!saved?.settings.enabled || saved.stage === 'paused') return;
    const patrol = await this.retarget(saved);
    if (!patrol?.settings.enabled || patrol.stage === 'paused') return;
    const at = scheduledAt(patrol.settings, now), period = this.iso(at);
    const scheduled = at >= Date.parse(patrol.armedAt) && now - at < catchUp && patrol.period !== period;
    if (!patrol.run && !patrol.pending && !scheduled) return;
    if (patrol.retry && now < Date.parse(patrol.retry.at)) return;
    if (await this.channel.quietUntil(scope.appId, now) !== undefined) return this.note(patrol, 'blocked', '现在是免打扰时段，结束后自动继续。');
    // 免打扰最多一晚；其余原因拖过一天，内容就旧了。预览还没有送到人手里，换成最新内容重新来。
    if (patrol.run && now - Date.parse(patrol.run.at) > runLimit) return this.finish(scope, patrol.generation, patrol.run.period, 'failed', '超过一天没能发完，这次的内容已经作废。下次按最新内容重新检查。', patrol.run.preview ? { pending: { kind: 'preview', id: this.iso(now) } } : {});
    const { responsible } = patrol.settings;
    const gate = await this.channel.gate(scope, responsible.openId);
    if (gate.state === 'blocked') return this.note(patrol, 'blocked', gate.message);
    if (gate.state === 'lost') return this.pause(patrol, gate.message);
    if (patrol.run) return this.deliver(scope, patrol);

    let source: FollowupSource, data: FollowupSourceData;
    try {
      source = this.options.sources.resolve(patrol.settings.source, scope);
      data = await source.read(now, { signalDays: patrol.settings.signalWindowDays, closedDays });
    } catch (error) { return this.failed(patrol, scheduled ? period : undefined, messageOf(error)); }
    // 读到的是 source.target 那份数据；和巡检记录的不一致，或读的途中又换了表，就整次丢弃，下次轮询先重新预览。
    if (source.target !== patrol.target || this.targetOf(patrol) !== patrol.target) return this.note(patrol, 'running', '待办来源的配置刚刚改过，稍后重新核对。');
    await this.store.dropOldTracks(scope, patrol.target);
    const links = await this.store.links(scope.appId, source.dataset);
    for (const [signalKey, itemId] of links) {
      const item = data.items.find(candidate => candidate.id === itemId);
      if (item && !item.signalKeys?.includes(signalKey)) item.signalKeys = [...item.signalKeys ?? [], signalKey];
    }
    const findings = evaluateFollowups(data, patrol.settings, now);
    for (const finding of findings) if (finding.signal && !finding.conclusion) {
      const conclusion = await this.options.findConclusion?.(scope, finding.signal).catch(() => undefined);
      if (conclusion) finding.conclusion = conclusion;
    }
    let plan: Awaited<ReturnType<FollowupPatrols['plan']>>;
    // 查不到某个人在不在群里时整次重试，不猜。
    try { plan = await this.plan(patrol, source, data, findings); }
    catch (error) { this.options.log.warn({ error, scope }, '待办巡检没能核对负责人'); return this.failed(patrol, scheduled ? period : undefined, '暂时查不到负责人是不是在本群。'); }

    const run: NonNullable<FollowupPatrol['run']> = { id: patrol.pending?.id ?? period, at: this.iso(now), ...(patrol.pending?.kind === 'start' ? { start: true } : {}), ...(scheduled ? { period } : {}), generation: patrol.generation, directs: [] };
    if (patrol.stage === 'preview') {
      const print = jsonSha256(findings.map(finding => this.print(finding)).sort());
      if (!patrol.pending && print === patrol.previewPrint) return this.finish(scope, patrol.generation, period, 'unchanged', '和上次预览相比没有变化，没有再发。', { failureNoticed: false });
      const card = await this.store.addCard(await this.previewCard(patrol, source, plan, findings, `${run.id}`));
      run.preview = { card: card.id, print };
    } else {
      // 事项已经处理好的，提醒记录随之清掉，以后再出现从头开始算。没读全时不能这样判断。
      // 点过「别再提醒」的一直留着，直到那条待办有改动。
      const muted = (track: FollowupTrack) => track.muted && (track.version === undefined || data.items.some(item => `item:${item.id}` === track.key && itemVersion(item) === track.version));
      if (data.complete) for (const track of plan.tracks.values()) if (!muted(track) && !findings.some(finding => finding.key === track.key)) await this.store.removeTrack(scope, patrol.target, track.key, track);
      for (const direct of plan.directs) {
        const card = await this.store.addCard(this.directCard(patrol, source, data, direct, run.id));
        run.directs.push(card.id);
      }
      run.group = plan.group;
    }
    const planned = await this.store.changePatrol(scope, current => current?.generation === patrol.generation && current.settings.enabled ? { ...current, run, lastRun: { at: this.iso(), outcome: 'running', message: '正在发送。' } } : undefined);
    if (planned?.run?.id === run.id) await this.deliver(scope, planned);
  }

  private async pause(patrol: FollowupPatrol, message: string) {
    const { scope, generation, stage } = patrol, reason = `巡检已暂停：${message}请管理员在群设置里换一位负责人，或恢复对方的权限后重新预览。`;
    let paused = false;
    await this.store.changePatrol(scope, current => {
      paused = current?.generation === generation && current.stage !== 'paused';
      if (!current || !paused) return undefined;
      const { run: _run, retry: _retry, pending: _pending, ...rest } = current;
      return { ...rest, stage: 'paused', pausedReason: reason, lastRun: { at: this.iso(), outcome: 'stopped', message: reason } };
    });
    if (paused && stage === 'live') await this.channel.text(scope.appId, { chatId: scope.chatId }, `本群的待办${reason}`, `followup_pause_${jsonSha256([scope, generation]).slice(0, 30)}`)
      .catch(error => this.options.log.warn({ error, scope }, '待办巡检的暂停说明没能发到群里'));
  }

  /** 读取失败：过一会儿重试；都不行就等下一周，私信负责人一次。绝不拿不完整的数据提醒人。 */
  private async failed(patrol: FollowupPatrol, period: string | undefined, message: string) {
    const { scope, generation, settings } = patrol, count = (patrol.retry?.count ?? 0) + 1, delay = retryDelays[count - 1];
    if (delay !== undefined) {
      const text = `${message}没有提醒任何人，稍后自动重试。`;
      await this.store.changePatrol(scope, current => current?.generation === generation ? { ...current, retry: { count, at: this.iso(this.now() + delay) }, lastRun: { at: this.iso(), outcome: 'failed', message: text } } : undefined);
      return;
    }
    // 现在不适合发就先不算说明过，下次失败再说。
    const silent = patrol.failureNoticed || !await this.canTell(patrol);
    await this.finish(scope, generation, period, 'failed', `${message}重试后仍然失败，这次没有提醒任何人。`, silent ? {} : { failureNoticed: true });
    if (!silent) await this.channel.text(scope.appId, { openId: settings.responsible.openId }, `你负责的待办巡检这次没有跑成：${message}没有提醒任何人。恢复之前不会再次说明，可以在群设置里查看状态。`, `followup_failed_${jsonSha256([scope, generation, this.iso()]).slice(0, 30)}`)
      .catch(error => this.options.log.warn({ error, scope }, '待办巡检失败说明没能私信给负责人'));
  }

  /** 现在能不能私信巡检负责人说明问题。来源出错正是要说明的事，所以不看来源这一项。 */
  private async canTell({ scope, generation, target, settings }: FollowupPatrol) {
    const refused = await this.refusal({ scope, generation, target, kind: 'preview', to: { openId: settings.responsible.openId } }, { unattended: true });
    return !refused || refused.reason === 'target' || refused.reason === 'source';
  }
  /** 别的群提交的后续没写进来时，逐条私信巡检负责人；现在不能发的留到下次轮询。结果不明时，只在飞书去重有效的时间内用同一编号重发。 */
  private tellSubmissions(scope: CollaborationScope): Promise<void> {
    return serialByKey(this.runs, `${scopeKey(scope)} submissions`, async () => {
      const waiting = (item: NonNullable<FollowupPatrol['submissions']>[number]) => !item.sent && !(item.sendingAt && this.now() - Date.parse(item.sendingAt) > resendWindow);
      const mark = (id: string, patch: { sendingAt?: string; sent?: boolean }) => this.store.changePatrol(scope, current => current?.submissions ? { ...current, submissions: current.submissions.map(item => item.id === id ? { ...item, ...patch } : item) } : undefined);
      for (const { id } of (await this.store.patrol(scope))?.submissions?.filter(waiting) ?? []) {
        const patrol = await this.store.patrol(scope);
        if (!patrol || !await this.canTell(patrol)) return;
        const item = (await mark(id, {}))?.submissions?.find(candidate => candidate.id === id);
        if (!item) continue;
        await mark(id, { sendingAt: item.sendingAt ?? this.iso() });
        await this.channel.text(scope.appId, { openId: patrol.settings.responsible.openId }, `别的群有一条后续没有顺利记进你负责的待办巡检：「${plainText(item.title)}」，${item.by} 在 ${localDate(Date.parse(item.at))} 提交。原因：${item.reason}需要的话，请到待办来源里核对并手工补上。提交的人看不到这个结果。`, `followup_missed_${jsonSha256([scope, id]).slice(0, 30)}`);
        await mark(id, { sent: true });
      }
    });
  }

  /** 来源给出了账号就以它为准；没有时按来源里的编号看人员对应。名字可能重名，不用来认人；来源没有编号时，它给的 id 就是名字。编号对应的和来源给出的不是同一个人时，两个都不用。 */
  private ownerOf(settings: FollowupPatrolSettings, owner: FollowupPerson | undefined): { openId?: string; conflict?: boolean } {
    if (!owner) return {};
    const known = /^ou_[A-Za-z0-9_-]+$/.test(owner.openId ?? '') ? owner.openId : undefined, byId = Object.hasOwn(settings.owners, owner.id) ? settings.owners[owner.id] : undefined;
    if (known && byId && known !== byId) return { conflict: true };
    const openId = known ?? byId;
    return openId ? { openId } : {};
  }
  /** 对不上负责人时告诉管理员怎么填。 */
  private unmatched(settings: FollowupPatrolSettings, owner: FollowupPerson) {
    const id = `\`${shown(owner.id)}\``;
    if (this.ownerOf(settings, owner).conflict) return `人员对应和来源给出的飞书账号不是同一个人，请管理员核对（来源里的编号 ${id}）`;
    return owner.name !== undefined && Object.hasOwn(settings.owners, owner.name) ? `人员对应里填的是名字，对它不起作用，请管理员改填来源里的编号 ${id}` : `没有对应到飞书账号（来源里的编号 ${id}）`;
  }
  /** 天数每天都在变，不算变化；只看有哪些事、为什么提醒。 */
  private print(finding: FollowupFinding) { return [finding.key, finding.kind, finding.staleForDays !== undefined, finding.overdueDays !== undefined, finding.missing]; }

  private async plan(patrol: FollowupPatrol, source: FollowupSource, data: FollowupSourceData, findings: FollowupFinding[]) {
    const { scope, settings } = patrol, now = this.now(), tracks = await this.store.tracks(scope, patrol.target);
    const owned = new Map(findings.flatMap(finding => { const { openId } = finding.kind === 'signal' ? {} : this.ownerOf(settings, finding.item?.owner); return openId ? [[finding, openId] as const] : []; }));
    const people = [...new Set(owned.values())];
    const members = new Map(await mapLimit(people, 4, async openId => [openId, await this.channel.authorized(scope, openId)] as const));
    const directs = new Map<string, { openId: string; name?: string; findings: FollowupFinding[]; more: number; since: number }>();
    const entries: FollowupFinding[] = [], silent: FollowupListed[] = [], undelivered: FollowupListed[] = [];
    let mutedCount = 0, waiting = 0;
    for (const finding of findings) {
      const track = this.current(tracks.get(finding.key), finding);
      if (track?.muted) { mutedCount++; continue; }
      const openId = owned.get(finding), owner = finding.item?.owner?.name;
      const listed = (note: string): FollowupListed => ({ key: finding.key, title: finding.title, ...(finding.url ? { url: finding.url } : {}), ...(owner ? { owner } : {}), note });
      if (!openId) {
        // 有负责人但对不上飞书账号时，不能让别人在群里直接认领走。
        if (finding.item?.owner) undelivered.push(listed(this.unmatched(settings, finding.item.owner)));
        else entries.push(finding);
        continue;
      }
      if (!members.get(openId)) { undelivered.push(listed('负责人不在本群或不能使用机器人')); continue; }
      const next = track?.remindedAt ? Date.parse(track.remindedAt) + 7 * day * 2 ** (track.unanswered - 1) - day / 2 : 0;
      if (track && track.unanswered >= settings.ignoreLimit) {
        if (now >= Date.parse(track.remindedAt!) + 6 * day) silent.push(listed(`已提醒 ${track.unanswered} 次`)); else waiting++;
        continue;
      }
      if (now < next) { waiting++; continue; }
      const direct = directs.get(openId) ?? { openId, ...(owner ? { name: owner } : {}), findings: [], more: 0, since: Infinity };
      if (direct.findings.length < maxDirectEntries) direct.findings.push(finding); else direct.more++;
      direct.since = Math.min(direct.since, track?.remindedAt ? Date.parse(track.remindedAt) : 0);
      directs.set(openId, direct);
    }
    // 没提醒过的人排在前面，其次是最久没提醒的；同样情况下保持事项的先后。
    const queue = [...directs.values()].sort((a, b) => a.since - b.since), later = queue.slice(maxDirectPeople);
    const count = (check: (finding: FollowupFinding) => boolean) => findings.filter(check).length;
    const parts = [[count(item => item.staleForDays !== undefined || item.overdueDays !== undefined), '条很久没更新或已过期'], [count(item => item.missing.length > 0), '条信息不全'], [count(item => item.kind === 'signal'), '类问题反复出现却没有待办'], [count(item => item.kind === 'reopen'), '条关闭后又出现']] as const;
    const personal = [...directs.values()].reduce((sum, item) => sum + item.findings.length + item.more, 0) + waiting;
    const lead = [`这次共有 ${findings.length} 条需要跟进：${parts.filter(([value]) => value).map(([value, label]) => `${value} ${label}`).join('，')}。`,
      ...(personal ? [`其中 ${personal} 条由负责人在私信里处理，不在这里列出。`] : []),
      ...(later.length ? [`一次最多私信 ${maxDirectPeople} 人，另外 ${later.length} 人排到之后几周。`] : []),
      ...(data.complete ? [] : ['来源这次没有读全，所以没有判断「反复出现」和「关闭后又出现」。'])];
    return { tracks, directs: queue.slice(0, maxDirectPeople), later: later.length, waiting, group: { title: '待办巡检汇总', lead, writable: source.option.writable, ...(data.priorities ? { priorities: data.priorities } : {}),
      entries: entries.slice(0, maxGroupEntries).map((finding, index) => this.entry(finding, index)), print: findings.filter(finding => !this.current(tracks.get(finding.key), finding)?.muted).map(finding => this.print(finding)).sort((a, b) => String(a[0]) < String(b[0]) ? -1 : 1),
      silent, mutedCount, undelivered: [...undelivered, ...entries.slice(maxGroupEntries).map(finding => ({ key: finding.key, title: finding.title, ...(finding.url ? { url: finding.url } : {}), note: '还没有人负责' }))] } };
  }
  /** 上次提醒之后有人动过这条，就当作没提醒过。 */
  private current(track: FollowupTrack | undefined, finding: FollowupFinding) {
    return track && finding.item && track.version !== undefined && track.version !== itemVersion(finding.item) ? undefined : track;
  }

  private entry(finding: FollowupFinding, index: number): FollowupEntry {
    const { item, signal } = finding, missing = { owner: '负责人', dueDate: '预计完成日', priority: '优先级' };
    const suggested = [...finding.missing.includes('dueDate') && finding.suggested.dueDate ? [`${finding.suggested.dueDate} 完成`] : [], ...finding.suggested.priority && finding.missing.includes('priority') ? [`优先级「${finding.suggested.priority}」`] : []];
    const reasons = [
      ...(finding.overdueDays === undefined ? [] : [`预计 ${item!.dueDate} 完成，已经过了 ${finding.overdueDays} 天。`]),
      ...(finding.staleForDays === undefined ? [] : [`${finding.staleForDays} 天没有更新了。`]),
      ...(finding.missing.length ? [`缺${finding.missing.map(field => missing[field]).join('、')}${suggested.length ? `，建议 ${suggested.join('、')}` : ''}。`] : []),
      ...(signal ? [finding.kind === 'signal' ? `同类问题在 ${signal.days} 天里出现了 ${signal.count} 次，还没有对应的待办。` : `这条关闭之后，同类问题又出现了，最近一次在 ${localDate(Date.parse(signal.lastAt))}。`] : []),
      ...(finding.conclusion ? [`${finding.kind === 'signal' ? '已有结论' : '原来的结论'}：${plainText(finding.conclusion, 300)}`] : [])
    ];
    return { id: String(index + 1), kind: finding.kind, key: finding.key, title: finding.title, ...(finding.url ? { url: finding.url } : {}), reasons, missing: finding.missing, suggested: finding.suggested, state: 'open',
      ...(item ? { itemId: item.id, version: itemVersion(item), ...(item.dueDate ? { dueDate: item.dueDate } : {}) } : {}), ...(signal ? { signalKey: signal.key } : {}),
      ...(finding.kind === 'signal' ? { description: [`由待办巡检建议立项：${reasons.join('')}`, ...(finding.url ? [`来源：${finding.url}`] : [])].join('\n') } : {}) };
  }
  private card(patrol: FollowupPatrol, kind: FollowupCard['kind'], key: unknown, fields: Pick<FollowupCard, 'to' | 'title' | 'lead' | 'entries' | 'tail' | 'writable'> & Partial<Pick<FollowupCard, 'priorities' | 'asked'>>): FollowupCard {
    return { version: 1, id: jsonSha256(['followup', patrol.scope, patrol.generation, kind, key]).slice(0, 40), scope: patrol.scope, generation: patrol.generation, ...(patrol.target ? { target: patrol.target } : {}), kind, status: 'pending', createdAt: this.iso(), ...fields };
  }
  private directCard(patrol: FollowupPatrol, source: FollowupSource, data: FollowupSourceData, direct: { openId: string; findings: FollowupFinding[]; more: number }, run: string) {
    return this.card(patrol, 'direct', [run, direct.openId], { to: { openId: direct.openId }, title: `你有 ${direct.findings.length + direct.more} 条待办需要确认`, writable: source.option.writable, ...(data.priorities ? { priorities: data.priorities } : {}),
      lead: [`来自「${source.option.name}」。${source.option.writable ? '点一下就会直接更新，不用再确认。' : source.option.note ?? ''}`], entries: direct.findings.map((finding, index) => this.entry(finding, index)),
      tail: direct.more ? [`还有 ${direct.more} 条没有列出，下次继续。`] : [] });
  }
  private async previewCard(patrol: FollowupPatrol, source: FollowupSource, plan: Awaited<ReturnType<FollowupPatrols['plan']>>, findings: FollowupFinding[], run: string) {
    const { group, directs, later } = plan, { settings, scope } = patrol, week = '一二三四五六日'[settings.weekday - 1];
    const chat = await this.channel.chatName(scope).catch(() => undefined) ?? '所选的群';
    const line = (finding: FollowupFinding) => `- ${plainText(finding.title, 60)}：${this.entry(finding, 0).reasons.join('')}`;
    return this.card(patrol, 'preview', run, { to: { openId: settings.responsible.openId }, title: '待办巡检预览', writable: false, entries: [],
      lead: [`这是预览，只有你能看到。点「开始发到群里」之前，不会联系其他人，也不会修改待办。`,
        `**开始后**：每周${week} ${settings.time} 汇总到「${chat}」，个人事项私信给各自的负责人；没有变化就不发。来源是「${source.option.name}」，检查：${settings.checks.map(check => followupCheckLabels[check]).join('、')}。`,
        // 收尾可能来自别的群，要让负责人开始之前就知道。
        ...(settings.checks.includes('closing') && source.option.writable ? ['话题收尾时，机器人会在原话题问要不要记下后续，有人点了才写。机器人所在的其他群如果没有自己的巡检，而这是唯一已开始的一份，那些群里记下的后续也会写进这个来源。'] : []),
        ...(source.option.note ? [source.option.note] : []),
        ...(findings.length ? group.lead.slice(0, 1) : ['现在没有发现需要跟进的事。'])],
      tail: [
        ...directs.map(direct => `**会私信 ${plainText(direct.name ?? '负责人', 40)}（${direct.findings.length + direct.more} 条）**\n${direct.findings.slice(0, 3).map(line).join('\n')}${direct.findings.length + direct.more > 3 ? '\n- …' : ''}`),
        ...(later ? [`一次最多私信 ${maxDirectPeople} 人，另外 ${later} 人排到之后几周。`] : []),
        ...(group.entries.length ? [`**会在群里请人认领**\n${group.entries.map(entry => `- ${plainText(entry.title, 60)}：${entry.reasons.join('')}`).join('\n')}`] : []),
        ...this.lists(group)
      ] });
  }
  private lists(group: { silent: FollowupListed[]; undelivered: FollowupListed[]; mutedCount: number }): string[] {
    const list = (label: string, items: FollowupListed[]) => items.length ? [`**${label}**\n${items.slice(0, maxListed).map(item => `- ${item.url && item.url.length <= 300 ? `[${plainText(item.title, 60)}](${item.url})` : plainText(item.title, 60)}${item.owner ? `（${plainText(item.owner, 40)}）` : ''}${item.note ? `：${item.note}` : ''}`).join('\n')}${items.length > maxListed ? `\n- 另有 ${items.length - maxListed} 条` : ''}`] : [];
    return [...list('没能私信到负责人', group.undelivered), ...list('多次提醒没有回应，不再单独私信', group.silent), ...(group.mutedCount ? [`另有 ${group.mutedCount} 条按要求不再提醒。`] : [])];
  }

  /** 按记录逐张发送。每张之前都重新核对巡检还在、设置没变；已经发出的不再发。 */
  private async deliver(scope: CollaborationScope, patrol: FollowupPatrol): Promise<void> {
    const run = patrol.run!, live = async () => { const current = await this.store.patrol(scope); return current?.settings.enabled && current.generation === run.generation && current.run?.id === run.id ? current : undefined; };
    const cards: FollowupCard[] = [];
    for (const id of [...run.preview ? [run.preview.card] : [], ...run.directs]) {
      const card = await this.sendCard(scope.appId, id, run.id);
      if (!await live()) return;
      if (card) cards.push(card);
    }
    if (cards.some(card => card.status === 'pending' || card.status === 'sending')) return this.note(patrol, 'running', '有私信还没发出，或没有确认是否送达，稍后核对后继续。');
    const failed = cards.filter(card => card.status !== 'sent');
    if (run.preview) {
      const message = failed.length ? `预览没能私信给负责人：${failed[0]!.error ?? '飞书没有确认收到。'}` : '预览已私信给负责人，等本人点「开始发到群里」。';
      return this.finish(scope, run.generation, run.period, failed.length ? 'failed' : 'sent', message, failed.length ? {} : { previewPrint: run.preview.print, failureNoticed: false });
    }
    const group = run.group!, before = await live();
    if (!before) return;
    const undelivered = [...group.undelivered, ...failed.flatMap(card => card.entries.map(entry => ({ key: entry.key, title: entry.title, ...(entry.url ? { url: entry.url } : {}), note: card.status === 'unknown' ? '私信没有确认送达' : '私信没发出去' })))];
    const print = jsonSha256([group.print, group.silent.map(item => item.key).sort(), undelivered.map(item => item.key).sort()]);
    const total = (group.print as unknown[]).length;
    const direct = cards.length - failed.length, told = direct ? `已私信 ${direct} 位负责人` : '没有需要私信的人';
    const recent = !run.start && before.groupSentAt && this.now() - Date.parse(before.groupSentAt) < groupGap;
    let outcome: FollowupRunSummary['outcome'] = direct ? 'sent' : 'unchanged', message = `${told}；${!total ? '没有需要跟进的事' : print === before.groupPrint ? '汇总和上次相比没有变化' : '离上次汇总不到 5 天'}，没有发到群里。`;
    const extra: Partial<FollowupPatrol> = { failureNoticed: false };
    if (!total) extra.groupPrint = undefined;
    else if (print !== before.groupPrint && !recent) {
      const { print: _print, silent, undelivered: _undelivered, mutedCount, ...fields } = group;
      const card = await this.store.addCard(this.card(before, 'group', run.id, { ...fields, to: { chatId: scope.chatId }, tail: this.lists({ silent, undelivered, mutedCount }) }));
      const sent = await this.sendCard(scope.appId, card.id, run.id);
      if (!await live()) return;
      if (sent?.status === 'pending' || sent?.status === 'sending') return this.note(patrol, 'running', '群汇总还没发出，或没有确认是否送达，稍后核对后继续。');
      if (sent?.status === 'sent') { outcome = 'sent'; message = `${told}；汇总已发到群里。`; extra.groupPrint = print; extra.groupSentAt = this.iso(); }
      else { outcome = 'failed'; message = `${told}；汇总没能发到群里：${sent?.error ?? '飞书没有确认收到。'}`; }
    }
    await this.finish(scope, run.generation, run.period, outcome, message, extra);
  }

  private place(card: Pick<FollowupCard, 'scope' | 'to'>): CollaborationScope { return 'chatId' in card.to ? { appId: card.scope.appId, chatId: card.to.chatId } : card.scope; }

  /**
   * 每次写入和发送之前唯一的核对。写入在 apply() 的 assertCurrent 里、发送在 sendCard() 里紧挨着执行时调用；
   * 新增写入或发送的地方也必须经过它，不要在别处另写判断。
   * 先等要问飞书的（可能很慢），最后才看本地状态，所以返回时本地状态就是最新的，调用方要马上执行，中间不再等别的。
   */
  private async refusal(card: Pick<FollowupCard, 'scope' | 'generation' | 'target' | 'kind' | 'to'>, check: {
    /** 点按钮的人，或私信的收件人。 */
    person?: string;
    /** 巡检要处在哪个阶段。 */
    stage?: 'preview' | 'live';
    /** 属于哪一次运行；那次运行已经作废就不发。 */
    run?: string;
    /** 没有人在等的主动发送：免打扰、通知暂停、用量上限和巡检负责人的权限也要满足。 */
    unattended?: boolean;
  }): Promise<Refusal | undefined> {
    const { scope, to } = card, place = this.place(card), foreign = place.chatId !== scope.chatId;
    const refuse = (reason: Refusal['reason'], message: string): Refusal => ({ reason, message, retry: reason === 'waiting' || reason === 'unsure' || reason === 'source' });
    try {
      if (check.unattended) {
        if (await this.channel.quietUntil(scope.appId, this.now()) !== undefined) return refuse('waiting', '现在是免打扰时段。');
        const responsible = (await this.store.patrol(scope))?.settings.responsible.openId;
        const gate = responsible ? await this.channel.gate(scope, responsible) : undefined;
        if (gate && gate.state !== 'ok') return refuse('waiting', gate.message);
      }
      if (!await this.channel.open(place)) return refuse('waiting', '机器人现在不能在这个群里使用。');
      if (foreign && !await this.bothInternal(place, scope)) return refuse('waiting', '两个群里有一个是外部群，或者还没有确认，后续不能记到别的群的来源里。');
      if (check.person && !await this.channel.authorized(place, check.person)) return refuse('person', '你现在不能在这个群里使用机器人。');
      if (card.kind === 'closing' && 'replyTo' in to && to.replyTo && !check.person && await this.channel.topicMuted(place, to.replyTo)) return refuse('patrol', '话题已经静音。');
    } catch { return refuse('unsure', '暂时无法确认权限，请稍后重试。'); }
    const patrol = await this.store.patrol(scope);
    if (!patrol?.settings.enabled || patrol.generation !== card.generation || patrol.stage === 'paused' || check.stage && patrol.stage !== check.stage || check.run && patrol.run?.id !== check.run) return refuse('patrol', '这个巡检已停用或改过设置，这张卡片不再有效，请以最新的为准。');
    if (foreign && (await this.closingTarget(place))?.scope.chatId !== scope.chatId) return refuse('patrol', '这个群有了自己的待办巡检，或者机器人在别的群又开始了一个，后续不再记到原来那个群的来源里。');
    const target = this.targetOf(patrol);
    if (target === undefined && card.target !== undefined) return refuse('source', '待办来源现在不可用。');
    if (target !== card.target) return refuse('target', '待办来源的配置改过，这张卡片不再有效。机器人会重新把预览发给巡检负责人。');
    return undefined;
  }

  /**
   * 发一张卡。run 是它所属的那次运行；收尾卡没有，unattended 说明是轮询时接着发，不是当场回应。
   * 核对没通过时：一时的原因就留着下次再发（收尾卡最多等三天，其余随所属的那次运行最多等一天），其余取消。
   * 结果不明时只在飞书去重有效的时间内用同一编号重发，之后记为未知，不再发第二张。
   */
  private async sendCard(appId: string, id: string, run?: string, unattended = run !== undefined): Promise<FollowupCard | undefined> {
    let card = await this.store.card(appId, id);
    if (!card) return undefined;
    if (card.status === 'pending' || card.status === 'sending') {
      const now = this.now(), age = now - Date.parse(card.createdAt);
      const cancel = (error: string) => this.store.changeCard(appId, id, current => ({ ...current, status: current.status === 'sending' ? 'unknown' : 'failed', error }));
      if (card.status === 'sending' && now - Date.parse(card.sendingAt!) > resendWindow) card = await this.store.changeCard(appId, id, current => ({ ...current, status: 'unknown', error: '飞书没有确认收到，为避免重复没有再发。' }));
      else if (card.kind === 'closing' && age >= catchUp) card = await cancel('没能及时发出，已经不适合再问。');
      else {
        const refused = await this.refusal(card, { ...(card.kind === 'direct' && 'openId' in card.to ? { person: card.to.openId } : {}), stage: card.kind === 'preview' ? 'preview' : 'live', ...(run === undefined ? {} : { run }), unattended });
        // 换了表时留给下一次轮询：它会重新预览，并作废这次运行。
        if (refused) return refused.retry || refused.reason === 'target' && run !== undefined ? card : cancel(refused.reason === 'person' ? '收件人已不在本群，或不能使用机器人。' : refused.message);
        card = await this.store.changeCard(appId, id, current => ({ ...current, status: 'sending', sendingAt: current.sendingAt ?? this.iso(now) }));
        try {
          const { messageId } = await this.channel.send(card!);
          card = await this.store.changeCard(appId, id, current => ({ ...current, status: 'sent', messageId }));
        } catch (error) {
          this.options.log.warn({ error, cardId: id }, '待办巡检消息没有发出');
          if (error instanceof FollowupSendError && error.definite) card = await this.store.changeCard(appId, id, current => ({ ...current, status: 'failed', error: error.message.slice(0, 300) }));
        }
      }
    }
    if (card?.status === 'sent' && card.kind === 'direct' && !card.tracked) {
      const tracks = await this.store.tracks(card.scope, card.target), remindedAt = this.iso();
      for (const entry of card.entries) {
        const previous = tracks.get(entry.key), same = previous?.version === entry.version;
        // 刚发出去对方就点了「别再提醒」时，不能被这里覆盖。
        if (same && previous?.muted) continue;
        await this.store.setTrack(card.scope, card.target, { key: entry.key, ...(entry.url ? { url: entry.url } : {}), ...(entry.version ? { version: entry.version } : {}), status: entry.kind === 'reopen' ? 'closed' : 'open', remindedAt, unanswered: (same ? previous!.unanswered : 0) + 1 });
      }
      card = await this.store.changeCard(appId, id, current => ({ ...current, tracked: true }));
    }
    return card;
  }

  // ---- 卡片操作 ----

  /** 从收到点击起算总时间：核对、排队和写入哪一步慢了，都先回一句，最终结果更新到卡片上。 */
  act(appId: string, input: { action: FollowupAction; cardId: string; entryId?: string; dueDate?: string; priority?: string }, operatorOpenId: string | undefined, context: { messageId?: string; chatId?: string; receivedAt?: number } = {}): Promise<FollowupToast> {
    const left = (context.receivedAt ?? Date.now()) + (this.options.replyWithinMs ?? 2_000) - Date.now(), progress = { writing: false };
    let late = false;
    const work = this.handle(appId, input, operatorOpenId, context, progress).then(async toast => { if (late) await this.showLate(appId, input, operatorOpenId, context, toast); return toast; });
    this.detach(work);
    return Promise.race([work, sleep(Math.max(0, left)).then((): FollowupToast => { late = true; return { type: 'info', content: progress.writing ? '正在写入，完成后会更新这张卡片。' : '正在处理，完成后会更新这张卡片。' }; })]);
  }
  /** 已经先回了「正在处理」，没能执行的原因只能写到卡片上；处理成功的，卡片本来就会更新。 */
  private async showLate(appId: string, input: { action: FollowupAction; cardId: string; entryId?: string }, operator: string | undefined, context: { messageId?: string }, toast: FollowupToast) {
    if (toast.type !== 'warning' && toast.type !== 'error') return;
    const next = await this.store.changeCard(appId, input.cardId, current => {
      if (current.messageId !== context.messageId || 'openId' in current.to && current.to.openId !== operator) return undefined;
      if (input.action === 'start') return current.started ? undefined : { ...current, notice: toast.content };
      return current.entries.some(item => item.id === input.entryId && item.state === 'open' && item.note !== toast.content) ? { ...current, entries: current.entries.map(item => item.id === input.entryId ? { ...item, note: toast.content } : item) } : undefined;
    });
    if (next) this.redraw(next);
  }
  private async handle(appId: string, input: { action: FollowupAction; cardId: string; entryId?: string; dueDate?: string; priority?: string }, operatorOpenId: string | undefined, context: { messageId?: string }, progress: { writing: boolean }): Promise<FollowupToast> {
    const { action } = input;
    let card = await this.store.card(appId, input.cardId);
    if (!card || !context.messageId || card.messageId && card.messageId !== context.messageId) return { type: 'warning', content: '这张卡片已失效。' };
    if (!operatorOpenId) return { type: 'warning', content: '无法确认你的身份，请稍后重试。' };
    // 身份只认回调里的操作人，先核对再说别的。
    if ('openId' in card.to && card.to.openId !== operatorOpenId) return { type: 'warning', content: '这张卡片只有收到它的人能操作。' };
    // 来源不可用时留给后面的写入去说明原因；「别再提醒」和「不用记」用不到来源。
    const refused = await this.refusal(card, { person: operatorOpenId });
    if (refused && refused.reason !== 'source') {
      if (refused.reason === 'target') this.detach(this.runScope(card.scope));
      return { type: 'warning', content: refused.reason === 'target' || refused.reason === 'unsure' ? refused.message : `${refused.message}没有执行。` };
    }
    const patrol = (await this.store.patrol(card.scope))!;
    // 发送结果曾经不明，但对方已经点到了，说明已经送达。
    if (!card.messageId) card = (await this.store.changeCard(appId, card.id, current => ({ ...current, status: 'sent', messageId: context.messageId! })))!;
    if (action === 'start') return card.kind === 'preview' ? this.start(patrol, card) : { type: 'error', content: '无法识别这个操作。' };
    if (patrol.stage !== 'live') return { type: 'warning', content: '巡检还在预览，暂时不能修改待办。' };
    const entry = card.entries.find(item => item.id === input.entryId);
    const actions: Record<FollowupEntry['kind'], FollowupAction[]> = { item: card.kind === 'direct' ? ['keep', 'done', 'drop', 'mute'] : ['claim', 'mute'], reopen: ['reopen', 'mute'], signal: ['claim', 'mute'], candidate: ['record', 'skip'] };
    if (!entry || !actions[entry.kind].includes(action)) return { type: 'error', content: '无法识别这个操作。' };
    if (entry.state === 'writing') return { type: 'info', content: '正在写入，请稍等。' };
    if (entry.state !== 'open') return { type: 'info', content: entry.note ?? '这条已经处理过了。' };
    if (action === 'mute') {
      const track = (await this.store.tracks(card.scope, card.target)).get(entry.key);
      if (entry.version && track?.version && track.version !== entry.version) {
        await this.settle(card, entry.id, { state: 'gone', note: '这条待办后来有改动，请以最新的提醒为准。' });
        return { type: 'info', content: '这条待办后来有改动，请以最新的提醒为准。' };
      }
      await this.store.setTrack(card.scope, card.target, { key: entry.key, ...(entry.url ? { url: entry.url } : {}), ...(entry.version ? { version: entry.version } : {}), unanswered: 0, muted: true });
      await this.settle(card, entry.id, { state: 'muted', note: entry.version ? '不再提醒。这条待办有改动后会恢复。' : '不再提醒。' });
      return { type: 'success', content: '好的，这条不再提醒。' };
    }
    if (action === 'skip') { await this.settle(card, entry.id, { state: 'skipped', note: '不记录。' }); return { type: 'info', content: '好的，这条不记录。' }; }
    if (!card.writable) return { type: 'warning', content: '这个来源没有开放写入，请到原系统处理。' };
    if (input.dueDate !== undefined && (!isDate(input.dueDate) || input.dueDate < localDate(this.now()))) return { type: 'warning', content: '新的日期要选今天或以后。' };
    if (input.priority !== undefined && !card.priorities?.includes(input.priority)) return { type: 'warning', content: '没有这个优先级。' };
    const claimed = await this.claim(card, entry);
    if (!claimed) return { type: 'info', content: '这条正在处理或已经处理过了。' };
    progress.writing = true;
    return this.write(patrol, card, entry, { ...input, action }, operatorOpenId).catch(async (error): Promise<FollowupToast> => {
      this.options.log.warn({ error, cardId: card!.id }, '待办写入异常');
      await this.settle(card!, entry.id, { state: 'unknown', note: '写入结果未知，请先到原系统核对。' });
      return { type: 'error', content: '写入结果未知，请先到原系统核对。' };
    }).finally(() => this.writing.delete(`${card!.id} ${entry.id}`));
  }

  private async start(patrol: FollowupPatrol, card: FollowupCard): Promise<FollowupToast> {
    let started = false;
    const id = this.iso();
    await this.store.changePatrol(patrol.scope, current => {
      started = current?.stage === 'preview' && current.generation === card.generation;
      if (!started) return undefined;
      const { run: _run, retry: _retry, ...rest } = current!;
      return { ...rest, stage: 'live', armedAt: id, pending: { kind: 'start', id } };
    });
    const changed = await this.store.changeCard(patrol.scope.appId, card.id, current => current.started ? undefined : { ...current, started: true, notice: undefined });
    if (changed) this.redraw(changed);
    if (!started) return { type: 'info', content: '已经开始了，不用再点。' };
    this.detach(this.runScope(patrol.scope));
    return { type: 'success', content: '已开始。现在就会发出第一次汇总；如果正在免打扰时段，会等时段结束。' };
  }

  private async claim(card: FollowupCard, entry: FollowupEntry) {
    const key = `${card.id} ${entry.id}`;
    if (this.writing.has(key)) return false;
    this.writing.add(key);
    let claimed = false;
    try {
      await this.store.changeCard(card.scope.appId, card.id, current => {
        claimed = current.entries.some(item => item.id === entry.id && item.state === 'open' && item.version === entry.version);
        return claimed ? { ...current, entries: current.entries.map(item => item.id === entry.id ? { ...item, state: 'writing' as const, note: undefined } : item) } : undefined;
      });
    } finally { if (!claimed) this.writing.delete(key); }
    return claimed;
  }
  private async settle(card: FollowupCard, entryId: string, patch: Partial<FollowupEntry>) {
    const next = await this.store.changeCard(card.scope.appId, card.id, current => ({ ...current, entries: current.entries.map(item => item.id === entryId ? { ...item, ...patch } : item) }));
    if (next) this.redraw(next);
  }
  /** 同一张卡依次重画，每次都画最新的记录。 */
  private redraw(card: FollowupCard) {
    this.detach(serialByKey(this.cardUpdates, card.id, async () => {
      const latest = await this.store.card(card.scope.appId, card.id);
      if (latest?.messageId) await this.channel.update(latest);
    }));
  }

  private write(patrol: FollowupPatrol, card: FollowupCard, entry: FollowupEntry, input: { action: FollowupAction; dueDate?: string; priority?: string }, openId: string): Promise<FollowupToast> {
    const { source } = patrol.settings;
    return serialByKey(this.changes, JSON.stringify([source === localFollowupSource ? scopeKey(patrol.scope) : source, entry.itemId ?? null]), () => this.apply(patrol, card, entry, input, openId));
  }
  private async apply(patrol: FollowupPatrol, card: FollowupCard, entry: FollowupEntry, input: { action: FollowupAction; dueDate?: string; priority?: string }, openId: string): Promise<FollowupToast> {
    const { scope, settings } = patrol, now = this.now(), { action } = input, { chatId } = this.place(card);
    const foreign = chatId !== scope.chatId;
    const back = async (note: string): Promise<FollowupToast> => { await this.settle(card, entry.id, { state: 'open', note }); return { type: 'warning', content: note }; };
    const gone = async (note: string): Promise<FollowupToast> => { await this.settle(card, entry.id, { state: 'gone', note }); return { type: 'warning', content: note }; };
    const check = () => this.refusal(card, { person: openId, stage: 'live' });
    const identify = async (): Promise<{ operator: FollowupPerson; who: string }> => {
      const name = await this.channel.personName(scope.appId, openId).catch(() => undefined), external = Object.entries(settings.owners).find(([, value]) => value === openId)?.[0];
      return { operator: { id: external ?? openId, openId, ...(name ? { name } : {}) }, who: name ?? openId };
    };
    let source: FollowupSource, change: FollowupChange, person: Awaited<ReturnType<typeof identify>>, existing: FollowupItem | undefined;
    try {
      source = this.options.sources.resolve(settings.source, scope);
      if (source.target !== card.target) return back('待办来源的配置刚刚改过，没有写入。');
      if (entry.itemId) {
        const current = await source.get(entry.itemId, now), refused = await check();
        if (refused) return back(`${refused.message}没有写入。`);
        if (!current) return gone('这条待办已经不在了，没有写入。');
        if ('openId' in card.to) {
          const { openId: owner } = this.ownerOf(settings, current.owner);
          if (current.owner && !owner) return back('暂时对不上这条待办现在的负责人，没有写入。请稍后重试，或到原系统处理。');
          if (owner !== card.to.openId) return gone('这条待办已经不由你负责，没有写入。');
        } else if (entry.kind === 'reopen' && current.owner) return gone('这条待办已经有负责人了，请由负责人处理，没有写入。');
        if (itemVersion(current) !== entry.version) return this.refresh(settings, card, entry, current);
        person = await identify();
        change = this.change(source, settings, entry, current, input, person);
      } else {
        person = await identify();
        change = this.change(source, settings, entry, undefined, input, person, `followup_${card.id}_${entry.id}`);
        // 配置不全先说，不等查完有没有同样的：否则从报不报错就能看出另一个群有没有这条。
        await source.check?.(change);
        const { items, complete } = await source.read(now, { signalDays: settings.signalWindowDays, closedDays }), refused = await check();
        if (refused) return back(`${refused.message}没有写入。`);
        const linked = (entry.signalKey ? await this.store.links(scope.appId, source.dataset) : []).flatMap(([key, itemId]) => key === entry.signalKey ? [itemId] : []), same = (title: string) => normalized(source.storedTitle?.(title) ?? title);
        // 这类信号立过项就不再新增，关闭了也一样：要不要重新打开由巡检按关闭之后有没有再出现来判断。
        const raised = items.filter(item => entry.signalKey && item.signalKeys?.includes(entry.signalKey) || linked.includes(item.id));
        existing = raised.find(item => item.status === 'open') ?? items.find(item => item.status === 'open' && same(item.title) === same(entry.title)) ?? raised[0];
        if (!complete && (foreign || !existing)) return back('这次没有读全来源里的待办，不能确认有没有同样的一条，没有新增。请到原系统里确认，需要时直接在那里添加。');
        if (existing && !foreign) {
          if (entry.signalKey) await this.store.link(scope, entry.signalKey, existing.id, source.dataset);
          const note = existing.status === 'open' ? '已经有一条同样的待办，没有重复新增。' : '这类问题已经立过项，那条待办已关闭，没有重复新增。需要时请到原系统重新打开。';
          await this.settle(card, entry.id, { state: 'done', note, ...(existing.url ? { url: existing.url } : {}) });
          return { type: 'info', content: note };
        }
      }
    } catch (error) { return back(`${messageOf(error)}没有写入，请稍后重试。`); }

    const { operator, who } = person;
    // 别的群的人不一定能看这份待办：已经有同样的、写成了、没写成，对他们都是同一句话，原因只告诉巡检负责人。
    const submitted = async (reason?: string, unwritten = false): Promise<FollowupToast> => {
      const id = `${card.id} ${entry.id}`;
      if (reason) {
        await this.store.changePatrol(scope, current => !current || current.submissions?.some(item => item.id === id) ? undefined : { ...current, submissions: [...current.submissions ?? [], { id, at: this.iso(), title: entry.title, by: plainText(who, 40), reason: reason.slice(0, 300) }].slice(-50) });
        this.detach(this.tellSubmissions(scope));
      }
      const note = `已提交（${plainText(who, 40)}），结果由那个群的待办巡检负责人查看。${source.personal ? '如果收到授权私信，授权后请再点一次。' : ''}`;
      await this.settle(card, entry.id, { state: source.personal ? 'open' : 'done', note, ...(unwritten ? { unwritten } : {}) });
      return { type: 'info', content: note };
    };
    let result: FollowupWriteResult, refused: Refusal | undefined;
    try {
      result = await source.write(change, { operator: { appId: scope.appId, openId, ...(operator.name ? { name: operator.name } : {}) }, reference: `followup_${card.id}_${entry.id}`,
        origin: { chatId, chatType: 'group' },
        assertCurrent: async () => {
          refused = await check();
          if (refused) throw new RuntimeError('FOLLOWUP_CHANGED', `${refused.message}没有写入。`, 409);
          // 走到这里说明身份和权限都已核对；已经有同样的一条，就停在执行之前。
          if (existing) throw new RuntimeError('FOLLOWUP_DUPLICATE', '已经有一条同样的待办。', 409);
        } });
    } catch (error) {
      const unknown = !(error instanceof RuntimeError) || error.code === 'CREDENTIAL_COMMAND_STOPPED';
      if (foreign && !refused) {
        if (unknown && !(error instanceof FollowupUnknownResult)) this.options.log.warn({ error, cardId: card.id }, '待办写入异常');
        // 本人还没授权的，已经私信本人去授权，之后可以再点，不用告诉负责人。
        if (error instanceof RuntimeError && ['FOLLOWUP_DUPLICATE', 'CREDENTIAL_AUTHORIZATION_REQUIRED'].includes(error.code)) return submitted();
        return submitted(error instanceof FollowupUnknownResult || error instanceof RuntimeError && !unknown ? error.message : unknownResult, !unknown);
      }
      if (error instanceof FollowupUnknownResult || error instanceof RuntimeError && unknown) {
        const note = error instanceof FollowupUnknownResult ? error.message : unknownResult;
        await this.settle(card, entry.id, { state: 'unknown', note });
        return { type: 'error', content: note };
      }
      // 能说清原因的都是确定没有写成；其余由调用方按未知处理。
      if (error instanceof RuntimeError) return back(error.message);
      throw error;
    }
    if (foreign) return submitted(result.warning && `已写入，但${result.warning}`);
    const linked = result.id ?? entry.itemId;
    if (entry.signalKey && linked) await this.store.link(scope, entry.signalKey, linked, source.dataset);
    // 新增成功却拿不到编号：没法对应回这类信号，先不再提醒，免得重复立项。
    if (entry.kind === 'signal' && !linked) await this.store.setTrack(scope, card.target, { key: entry.key, unanswered: 0, muted: true });
    else await this.store.removeTrack(scope, card.target, entry.key);
    const done = { keep: '已更新', done: '已标记完成', drop: '已标记不做', claim: entry.kind === 'signal' ? '已立项' : '已认领', reopen: '已重新打开', record: '已记下' }[action as 'keep' | 'done' | 'drop' | 'claim' | 'reopen' | 'record'];
    const warning = result.warning ?? '', text = `${done}${change.dueDate ? `，预计 ${change.dueDate} 完成` : ''}（${plainText(who, 40)}）。${warning}`;
    await this.settle(card, entry.id, { state: 'done', note: text, ...(result.url ? { url: result.url } : {}) });
    return { type: warning ? 'warning' : 'success', content: text };
  }

  /** 发卡之后别人改过：不写，把这条换成最新情况；已经没问题了就直接收掉。 */
  private async refresh(settings: FollowupPatrolSettings, card: FollowupCard, entry: FollowupEntry, item: FollowupItem): Promise<FollowupToast> {
    const url = item.url ? { url: item.url } : {};
    const wanted = entry.kind === 'reopen' ? item.status !== 'open' : item.status === 'open';
    const [finding] = entry.kind === 'reopen' ? [] : evaluateFollowups({ items: [item], complete: false, signals: [], ...(card.priorities ? { priorities: card.priorities } : {}) }, settings, this.now());
    const handled = !wanted || entry.kind === 'item' && (!finding || card.kind === 'group' && item.owner !== undefined);
    const status = { open: '进行中', done: '已完成', cancelled: '不做了' }[item.status];
    if (handled) {
      await this.settle(card, entry.id, { state: 'done', title: shortTitle(item.title), ...url, note: `刚才已经有人更新过，现在是「${status}」，没有再写入。` });
      return { type: 'info', content: `刚才已经有人更新过，现在是「${status}」，没有再写入。` };
    }
    const fresh = finding ? this.entry(finding, 0) : undefined;
    await this.settle(card, entry.id, { ...(fresh ? { reasons: fresh.reasons, missing: fresh.missing, suggested: fresh.suggested, dueDate: fresh.dueDate } : {}), title: shortTitle(item.title), ...url, version: itemVersion(item), state: 'open', note: '发卡之后有人改过这条，已换成最新内容，还没有写入。确认后请再点一次。' });
    return { type: 'warning', content: '发卡之后有人改过这条，已刷新，没有写入。确认后请再点一次。' };
  }

  private change(source: FollowupSource, settings: FollowupPatrolSettings, entry: FollowupEntry, current: FollowupItem | undefined, input: { action: FollowupAction; dueDate?: string; priority?: string }, { operator, who }: { operator: FollowupPerson; who: string }, dedupeKey = ''): FollowupChange {
    const { action } = input, ownerRequired = action === 'claim' ? { ownerRequired: true as const } : {};
    // 外部系统没有「提出人」字段时，写进说明文字。
    const proposer = source.recordsRequester ? [] : [`提出人：${who}`];
    if (!current) {
      const owner: FollowupPerson | undefined = action === 'claim' || !entry.owner ? operator : { id: Object.entries(settings.owners).find(([, value]) => value === entry.owner!.openId)?.[0] ?? entry.owner.openId, ...entry.owner };
      return { kind: 'create', requestedBy: operator, ...ownerRequired, dedupeKey, title: entry.title, description: [...entry.description ? [entry.description] : [], ...proposer].join('\n'), owner,
        ...(entry.dueDate ?? entry.suggested.dueDate ? { dueDate: entry.dueDate ?? entry.suggested.dueDate } : {}), ...(entry.suggested.priority ? { priority: entry.suggested.priority } : {}), ...(entry.signalKey ? { signalKey: entry.signalKey } : {}) };
    }
    const text = { keep: '继续处理', done: '已完成', drop: '不做了', claim: '认领', reopen: '同类问题又出现，重新打开', start: '', record: '', skip: '', mute: '' }[action];
    const planned = action === 'keep' || action === 'claim' || action === 'reopen';
    const dueDate = planned ? input.dueDate ?? (action !== 'keep' || entry.missing.includes('dueDate') ? entry.suggested.dueDate : undefined) : undefined;
    const priority = planned ? input.priority ?? (entry.missing.includes('priority') ? entry.suggested.priority : undefined) : undefined;
    return { kind: 'update', requestedBy: operator, ...ownerRequired, id: current.id, ...(current.version ? { expectedVersion: current.version } : {}),
      ...(action === 'done' ? { status: 'done' as const } : action === 'drop' ? { status: 'cancelled' as const } : action === 'reopen' ? { status: 'open' as const } : {}),
      ...(action === 'claim' || action === 'reopen' && !current.owner ? { owner: operator } : {}), ...(dueDate && dueDate !== current.dueDate ? { dueDate } : {}), ...(priority && priority !== current.priority ? { priority } : {}),
      note: `${localDate(this.now())} ${who} 在飞书确认：${text}。${proposer.join('')}` };
  }

  // ---- 话题收尾 ----

  private async bothInternal(...scopes: CollaborationScope[]) { return (await Promise.all(scopes.map(scope => this.channel.internal(scope).catch(() => false)))).every(Boolean); }
  /** 收尾候选记到哪个巡检：本群有自己的就只看它，没开始或没开这一项就不记；本群没有时用这个机器人唯一一个已开始的。只看本地记录。 */
  private async closingTarget(scope: CollaborationScope): Promise<FollowupPatrol | undefined> {
    const patrols = await this.store.patrols(scope.appId), own = patrols.find(patrol => patrol.scope.chatId === scope.chatId);
    const live = (own ? [own] : patrols).filter(patrol => patrol.settings.enabled && patrol.stage === 'live' && patrol.settings.checks.includes('closing'));
    return live.length === 1 ? live[0] : undefined;
  }
  /** 跨群时两边都要确认是内部群；刚换了表、还没重新预览时也不行，发出去的卡马上就会失效。 */
  private async closingPatrol(scope: CollaborationScope): Promise<FollowupPatrol | undefined> {
    const patrol = await this.closingTarget(scope);
    if (!patrol || patrol.scope.chatId !== scope.chatId && !await this.bothInternal(scope, patrol.scope)) return undefined;
    return this.targetOf(patrol) === patrol.target ? patrol : undefined;
  }
  async canPropose(scope: CollaborationScope) { return Boolean(await this.closingPatrol(scope)); }

  /** 这件事在本话题里问过没有：有人处理过，或者那张卡现在还能用，才算问过。没送达的、因为换表或改设置失效了的都不算；失效之前点过但确定没写进去的，也可以重新提交。 */
  private async wasAsked(patrol: FollowupPatrol, id: string) {
    const card = await this.store.askedCard(patrol.scope.appId, id), entry = card?.entries[card.asked?.indexOf(id) ?? -1];
    if (!card || !entry) return false;
    return entry.state !== 'open' && !entry.unwritten || card.status !== 'failed' && card.status !== 'unknown' && scopeKey(card.scope) === scopeKey(patrol.scope) && card.generation === patrol.generation && card.target === patrol.target;
  }
  /** 发收尾卡。没确认送达的记下来，轮询时用同一编号接着发。 */
  private async sendClosing(appId: string, id: string, unattended = false): Promise<FollowupCard | undefined> {
    const card = await this.sendCard(appId, id, undefined, unattended);
    if (card?.status === 'pending' || card?.status === 'sending') this.closing.set(id, appId); else this.closing.delete(id);
    return card;
  }

  /** Agent 提交候选：发一张卡让人决定记不记；同一话题里同一件事只问一次。 */
  propose(scope: CollaborationScope, items: FollowupCandidate[], origin: { sessionId: string; taskId: string; replyTo?: string; /** 所在话题的根消息或话题 ID，用来查静音。 */ topic?: string }) {
    return serialByKey(this.proposals, `${scope.appId} ${origin.sessionId}`, () => this.ask(scope, items, origin));
  }
  private async ask(scope: CollaborationScope, items: FollowupCandidate[], origin: { sessionId: string; taskId: string; replyTo?: string; topic?: string }) {
    const patrol = await this.closingPatrol(scope);
    if (!patrol) throw new RuntimeError('FOLLOWUP_CLOSING_UNAVAILABLE', '这个群的待办巡检没有开始、没有开启话题收尾、刚换过待办来源，或机器人在别的群有多个巡检、不知道该记到哪一个。没有记录，请在回复里列出这些后续事项。', 409);
    const source = this.options.sources.resolve(patrol.settings.source, patrol.scope);
    if (!source.option.writable) throw new RuntimeError('FOLLOWUP_READ_ONLY', `「${source.option.name}」没有开放写入，没有记录。请在回复里列出这些后续事项。`, 409);
    if (items.some(item => item.dueDate && !isDate(item.dueDate))) throw invalid('日期不存在。');
    if (origin.topic && await this.channel.topicMuted(scope, origin.topic)) throw new RuntimeError('FOLLOWUP_TOPIC_MUTED', '本话题已被静音，没有发确认卡，也没有记录。请在回复里列出这些后续事项。', 409);
    const asked = items.map(item => ({ item, id: jsonSha256([scope.chatId, origin.sessionId, normalized(item.title)]).slice(0, 40) }));
    const fresh: typeof asked = [];
    for (const candidate of asked) if (!fresh.some(item => item.id === candidate.id) && !await this.wasAsked(patrol, candidate.id)) fresh.push(candidate);
    if (!fresh.length) return { pendingConfirmation: true, message: '这些事项在本话题里已经问过了，没有再发卡。' };
    const entries = await mapLimit(fresh, 4, async ({ item }, index): Promise<FollowupEntry> => {
      const member = item.ownerOpenId ? await this.channel.authorized(scope, item.ownerOpenId).catch(() => false) : false;
      const name = member ? await this.channel.personName(scope.appId, item.ownerOpenId!).catch(() => undefined) : undefined;
      return { id: String(index + 1), kind: 'candidate', key: `candidate:${index}`, title: item.title, state: 'open', missing: [], suggested: {}, ...(item.dueDate ? { dueDate: item.dueDate } : {}), ...(item.detail ? { description: item.detail } : {}),
        ...(member ? { owner: { openId: item.ownerOpenId!, ...(name ? { name } : {}) } } : {}),
        reasons: [...item.detail ? [plainText(item.detail, 300)] : [], `负责人：${member ? plainText(name ?? '已指定', 40) : '点「记下」的人'}${item.dueDate ? `；预计完成日：${item.dueDate}` : ''}`] };
    });
    // 写进别的群的来源时写明是哪个群，免得点的人以为记在本群。
    const foreign = scope.chatId !== patrol.scope.chatId, name = source.option.id === localFollowupSource && foreign ? '跟进事项' : source.option.name;
    const where = foreign ? `「${plainText(await this.channel.chatName(patrol.scope).catch(() => undefined) ?? '另一个群', 60)}」群的「${name}」` : `「${name}」`;
    const at = this.iso(), draft = this.card(patrol, 'closing', [scope.chatId, origin.taskId, fresh.map(item => item.id), at], { asked: fresh.map(item => item.id), to: { chatId: scope.chatId, ...(origin.replyTo ? { replyTo: origin.replyTo } : {}) }, title: '这些后续要不要记下来',
      writable: true, entries, lead: [`讨论里提到了下面这些后续，还没有记录。点「记下」会直接写进${where}。`], tail: [] });
    // 先记下由哪张卡来问，再存卡：中途退出时，要么卡还在、重启后接着发，要么卡没存下来、不算问过。
    for (const id of draft.asked!) await this.store.ask(scope.appId, id, at, draft.id);
    const sent = await this.sendClosing(scope.appId, (await this.store.addCard(draft)).id);
    if (sent?.status === 'failed' || sent?.status === 'unknown') throw new RuntimeError('FOLLOWUP_CARD_FAILED', '确认卡没有发出去，没有记录。请在回复里列出这些后续事项。', 502);
    if (sent?.status !== 'sent') return { pendingConfirmation: true, asked: fresh.length, message: '确认卡还没有确认送达，机器人稍后会自动核对。不要说已经记录，也不要再提交。' };
    return { pendingConfirmation: true, asked: fresh.length, message: '已发卡片，由群里的人决定记不记。不要说已经记录，也不要再追问。' };
  }
}
