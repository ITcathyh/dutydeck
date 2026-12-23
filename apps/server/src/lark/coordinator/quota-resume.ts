import type { QuotaResumeReadiness } from '@dutydeck/runtime';
import type { AgentEvent, Session } from '@dutydeck/shared';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { larkQuotaResumeLabels, type LarkCardCapabilities } from '../../bots/card/card-actions.js';
import { quotaFailureOf, type QuotaFailure } from '../../usage/quota-failure.js';
import { cancelQuotaResume, claimQuotaResumeSlot, openQuotaResumes, quotaResumeId, readQuotaResume, writeQuotaResume, type QuotaResumeRecord, type StoredQuotaResume } from '../../tasks/quota-resume.js';
import { formatUnknownTaskTime } from '../../tasks/resolution.js';
import { planTaskOf } from '../../tasks/plan-mode.js';
import type { ButtonResult, ButtonSource } from '../handlers/button-context.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import { larkFallbackHasActivity } from '../session/agent-fallback.js';
import type { LarkTask, PersistedLarkCardTask } from './coordinator.js';
import { larkCardChannel } from './core.js';
import type { LarkTurnContinuation } from './continuation.js';
import { parseOptionalCardTask } from './persisted-card-task.js';
import type { ReconcileDependencies } from './recovery.js';
import type { LarkCoordinatorRecovery } from './recovery.js';
import type { CoordinatorState } from './state.js';
import { larkRecoveryNoticeMaxAgeMs } from './turn-redispatch.js';

const noteElementId = 'quota_resume';
/** 没说恢复时间的限流：退避间隔，用完就停。 */
const throttleBackoffMs = [2 * 60_000, 5 * 60_000, 15 * 60_000];
/** 每次都做了些事又撞上限额的长任务，最多接着跑这么多个窗口。 */
const maxResetResumes = 5;
/** 到点后会话一直不空闲、或提交不出去，最多再等这么久。 */
const maxBlockedMs = 60 * 60_000;
/** 代发消息的幂等键在飞书侧保留 1 小时；上一个进程半路退出超过这么久，就分不清那条消息发没发过。 */
const echoReplayMs = 50 * 60_000;

const manualNotes: Record<Extract<QuotaFailure, { kind: 'manual' }>['reason'], string> = {
  billing: '这个账号的账单或余额有问题，等待不会自己恢复，Dutydeck 不会自动继续。请先处理账单，再回复「继续」接着做。',
  auth: '这个账号的登录或凭据已失效，Dutydeck 不会自动继续。请先重新登录，再回复「继续」接着做。',
  exhausted: '这个账号的额度已用完，报错里没有可信的恢复时间，Dutydeck 不会自动继续。请确认额度恢复后，回复「继续」接着做。',
  too_far: '这个账号的额度要 8 天以后才恢复，Dutydeck 不会等这么久。额度恢复后回复「继续」接着做。'
};
const cancelNotes: Record<Exclude<QuotaResumeReadiness, 'ready' | 'busy'>, string> = {
  superseded: '这个会话后来有了新的任务',
  ended: '会话已停止或归档',
  unresolved: '这一轮的结果还没有确认，需要你先核对',
  continued: 'Agent 在后台又有了新的输出，可能已经自己接着做了，内容见 Web 会话页',
  background: '还有后台任务在运行，需要你决定怎么处理'
};
const text = (content: string): LarkCardElement => ({ tag: 'markdown', element_id: noteElementId, content });
const at = (time: number) => formatUnknownTaskTime(new Date(time));

/** 续跑交给 Agent 的说明：接着做，不重做；原请求已在原会话里。 */
const resumePrompt = '[Dutydeck 系统说明]\n上一轮因为模型额度用完或限流中断，现在到了约定的继续时间。请先确认上一轮做到了哪一步，然后在这个对话里接着做完，不要重复已经完成的操作，也不要从头再来。';

/**
 * 额度失败的任务到点接着跑。失败的那一轮照常结束，这里只登记「什么时候、替谁、接着哪一轮」，
 * 到点后以原请求人的名义在原话题代发一句「继续」，与「在原对话继续」走同一条路：授权、高危规则、排队、卡片都按新的一轮重新算。
 */
export class LarkQuotaResume {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: ReconcileDependencies,
    private readonly calls: Pick<LarkTurnContinuation, 'cardActionGate' | 'submitContinuation'> & Pick<LarkCoordinatorRecovery, 'scheduleReconcile'>
  ) {}

  private get store() { return this.state.workflowOptions.store; }

  /**
   * 失败结果卡上的说明。能等到恢复的登记下来：默认等发起人点按钮，机器人开了总是自动继续、或限流退避还没用完时直接排期。
   * 兜底 Agent 在此之前已经判断过：切走了就到不了这里；原会话已被停掉的也不再排期。
   */
  async resultElements(task: LarkTask, config: StoredLarkConfig, events: AgentEvent[]): Promise<LarkCardElement[]> {
    const { sessionId, runtimeTaskId, scopeId } = task;
    const requester = task.event.senderOpenId;
    if (!this.state.runtime.prepareQuotaResume || !this.store.compareAndSet || !sessionId || !runtimeTaskId || !requester || !scopeId || scopeId.startsWith('message:')
      || task.quotaSessionStopped || task.quotaSwitch || task.inbox?.lineage?.review || /^(?:confirmation_|risk_approval_)/.test(task.event.messageId)
      // 计划轮靠只读权限拦写操作，续跑的一轮没有这层限制。
      || planTaskOf(task.prompt) !== undefined) return [];
    const attemptId = (await readLarkRuntimeTask(this.state.runtime, sessionId, runtimeTaskId))?.currentAttemptId;
    // 同一个任务可能执行过多次：只看最近这次执行自己的报错，登记的也是这次执行。
    events = events.filter(event => !attemptId || !event.attemptId || event.attemptId === attemptId);
    const failure = quotaFailureOf(events);
    if (!failure) return [];
    if (failure.kind === 'manual') return [text(manualNotes[failure.reason])];
    const session = await this.state.runtime.getSession(sessionId);
    if (!session || !attemptId) return [];
    const current = await readQuotaResume(this.store, sessionId);
    if (current?.record.taskId === runtimeTaskId && current.record.attemptId === attemptId) return [this.note(current.record)];
    // 每个会话只有一条登记。旧任务的结果卡可能晚于新任务才补发，不能拿它盖掉新任务的登记。
    if (await this.superseded(sessionId, runtimeTaskId)) return [text(`**没有安排自动继续**\n\n${cancelNotes.superseded}。需要时回复「继续」接着做。`)];
    const previous = current?.record.status === 'started' && current.record.resumeMessageId === task.id && task.turn === 1 ? current.record : undefined;
    const ordinal = (previous?.ordinal ?? 0) + 1;
    const repeated = previous && failure.kind === 'reset' && !events.some(larkFallbackHasActivity);
    const exhausted = repeated || ordinal > (failure.kind === 'reset' ? maxResetResumes : throttleBackoffMs.length);
    // 退避的几次是同一次同意；额度窗口每次都要发起人重新点，除非机器人设置了总是自动继续。
    const auto = config.quotaAutoResume === true || previous?.kind === 'throttle' && failure.kind === 'throttle';
    const record: QuotaResumeRecord = { version: 1, id: quotaResumeId(), status: exhausted ? 'stopped' : auto ? 'waiting' : 'offered',
      appId: config.appId, sessionId, agentId: session.agentId, taskId: runtimeTaskId, attemptId, cardTaskId: task.id, turn: task.turn, requester,
      kind: failure.kind, selfContinues: failure.kind === 'reset' && failure.selfContinues, ordinal,
      ...(failure.kind === 'reset' ? { resetsAt: failure.resetsAt } : {}),
      ...(exhausted ? { note: repeated ? '额度恢复后接着做，又立刻遇到同样的限额' : '已经自动继续过多次，仍然遇到限额' } : {}) };
    if (record.status === 'waiting') record.dueAt = this.dueAt(record);
    if (!await writeQuotaResume(this.store, current?.raw, record)) return [];
    if (record.status === 'waiting') this.calls.scheduleReconcile();
    return [this.note(record)];
  }

  /** 这个会话在它之后有没有别的任务；先后与 runtime.prepareQuotaResume 同一口径。 */
  private async superseded(sessionId: string, taskId: string): Promise<boolean> {
    const tasks = await this.state.runtime.getTasks?.(sessionId) ?? [];
    const own = tasks.find(task => task.id === taskId);
    return Boolean(own && tasks.some(task => task.id !== taskId && task.createdAt >= own.createdAt));
  }

  /** 恢复时间之后再加少量随机延后；点按钮时已经过了恢复时间的，很快就续。 */
  private dueAt(record: QuotaResumeRecord): number {
    const now = Date.now(), jitter = this.state._random() * 60_000;
    return Math.round(record.kind === 'reset' ? Math.max(record.resetsAt!, now) + 15_000 + jitter
      : now + throttleBackoffMs[record.ordinal - 1]! + jitter);
  }

  private note(record: QuotaResumeRecord): LarkCardElement {
    switch (record.status) {
      case 'offered': return text(record.kind === 'reset'
        ? `额度预计 **${at(record.resetsAt!)}** 恢复。点「${larkQuotaResumeLabels.reset}」，到时会在这个话题里接着已有进度做；不点就不会自动执行。`
        : `模型服务正在限流，没有说什么时候恢复。点「${larkQuotaResumeLabels.throttle}」，会隔几分钟接着已有进度试一次，最多 ${throttleBackoffMs.length} 次；不点就不会自动执行。`);
      case 'waiting': case 'submitting': return text(`**已安排自动继续**\n\n预计 ${at(record.dueAt!)}前后在这个话题里接着已有进度做。发送新消息、发送 \`/cancel\` 或点「${larkQuotaResumeLabels.cancel}」都会取消。`);
      case 'started': return text('已自动继续，进度见话题里新的任务卡。');
      case 'stopped': return text(`**不再自动继续**\n\n${record.note}。需要时回复「继续」接着做。`);
      default: return text(`自动继续已取消：${record.note}。需要时回复「继续」接着做。`);
    }
  }

  /** 这张失败结果卡此刻该有哪个按钮。渲染与点击读的是同一条登记。 */
  async capabilities(task: Pick<LarkTask, 'id' | 'turn' | 'sessionId' | 'runtimeTaskId'>): Promise<Pick<LarkCardCapabilities, 'quotaResume'>> {
    const record = task.sessionId ? (await readQuotaResume(this.store, task.sessionId))?.record : undefined;
    if (!record || record.cardTaskId !== task.id || record.turn !== task.turn || record.taskId !== task.runtimeTaskId) return {};
    return record.status === 'offered' ? { quotaResume: record.kind === 'reset' ? 'offered' : 'offered_throttle' } : record.status === 'waiting' ? { quotaResume: 'scheduled' } : {};
  }

  /** 登记对应的那张卡；卡已换轮次或换会话时返回 undefined。 */
  private async cardOf(record: QuotaResumeRecord) {
    const mapping = await this.state.cardMappings.get(larkCardChannel(record.appId), record.cardTaskId);
    const saved = parseOptionalCardTask(mapping?.extra);
    return mapping && saved && mapping.sessionId === record.sessionId && (saved.turn ?? 0) === record.turn && saved.runtime_task_id === record.taskId ? { mapping, saved } : undefined;
  }

  private async render(config: StoredLarkConfig, record: QuotaResumeRecord) {
    try {
      const card = await this.cardOf(record);
      if (!card) return;
      const { saved } = card;
      const ended = record.status === 'cancelled' || record.status === 'stopped';
      const place = { appId: record.appId, chatId: saved.chat_id, chatType: saved.chat_type, openId: record.requester, sessionId: record.sessionId };
      // 群变成不许响应的外部群后不再改群里的卡；自动继续停掉了要让发起人知道。
      if (ended ? await this.parts.core.withholdNotice(place, `quota:${record.id}`, `任务「${saved.task_name}」的自动继续已取消：${record.note}。`)
        : await this.parts.core.externalGroupDenied(place.appId, place.chatId, place.chatType)) return;
      const live = this.state.tasks.get(record.cardTaskId);
      await this.parts.cards.refreshResultNote(live?.turn === record.turn && live.finalMessageId ? live : this.parts.cards.restoredCardTask(config, card.mapping, card.saved), config, this.note(record));
    } catch (error) { this.state.log.warn({ error, sessionId: record.sessionId }, '自动继续的状态未能更新到结果卡'); }
  }

  /** 按读到的登记改状态并重绘原卡；期间被别人改过就不动。 */
  private async finish(config: StoredLarkConfig, current: StoredQuotaResume, status: 'cancelled' | 'stopped', note: string) {
    const next = await writeQuotaResume(this.store, current.raw, { ...current.record, status, note });
    if (next) await this.render(config, next.record);
  }

  /** 卡上的「额度恢复后自动继续」和「取消自动继续」。排期只认发起人本人；取消与 /cancel 同一口径。 */
  async action(action: 'quota_resume' | 'quota_resume_cancel', taskId: string, turn: number | undefined, operator?: string, context?: ButtonSource): Promise<ButtonResult> {
    const stale = { type: 'warning', content: '这张卡已失效，请发送 /status 查看最新状态' };
    const appId = this.state.reconcileConfig?.appId;
    if (!appId || !operator || !context?.messageId || !context.chatId || turn === undefined) return stale;
    try {
      const config = await readLarkConfig(this.store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
      const current = mapping && await readQuotaResume(this.store, mapping.sessionId);
      const record = current?.record;
      const saved = record && record.cardTaskId === taskId && record.turn === turn ? (await this.cardOf(record))?.saved : undefined;
      if (!record || !saved || saved.app_id !== appId || saved.chat_id !== context.chatId || saved.final_message_id !== context.messageId) return stale;
      if (action === 'quota_resume_cancel') {
        const effective = await this.effectiveConfig(config, saved);
        if (!await this.parts.core.isInterruptOperatorAllowed(effective, operator, saved.chat_id, record.sessionId, record.requester)) {
          return { type: 'warning', content: this.parts.core.requesterOnlyReason(effective, record.requester, '取消自动继续') };
        }
        if (!await cancelQuotaResume(this.store, record.sessionId, '有人点了取消', record.id)) return stale;
        this.calls.scheduleReconcile();
        return { type: 'success', content: '已取消自动继续' };
      }
      if (record.status === 'waiting') return { type: 'success', content: `已经安排好了，预计 ${at(record.dueAt!)}前后继续` };
      if (record.status !== 'offered') return stale;
      if (operator !== record.requester) return { type: 'warning', content: '只有发起这条任务的人可以安排自动继续' };
      if (this.state.tasks.get(taskId)?.quotaSwitch) return { type: 'warning', content: '请求正在切换到兜底 Agent，不能再安排自动继续' };
      const refusal = await this.permissionRefusal(config, saved, record);
      if (refusal) return { type: 'warning', content: refusal };
      const readiness = await this.state.runtime.prepareQuotaResume(record.sessionId, record, false);
      if (readiness !== 'ready' && readiness !== 'busy') return { type: 'warning', content: `没有安排自动继续：${cancelNotes[readiness]}` };
      const next = await writeQuotaResume(this.store, current.raw, { ...record, status: 'waiting', dueAt: this.dueAt(record) });
      if (!next) return stale;
      void this.render(config, next.record);
      this.calls.scheduleReconcile();
      return { type: 'success', content: `已安排，预计 ${at(next.record.dueAt!)}前后接着做` };
    } catch (error) {
      this.state.log.warn({ error, taskId }, '处理自动继续按钮失败');
      return { type: 'warning', content: '暂时无法处理，请稍后重试' };
    }
  }

  private effectiveConfig(config: StoredLarkConfig, saved: PersistedLarkCardTask): Promise<StoredLarkConfig> {
    return (saved.chat_type ?? 'group') === 'group' && this.state.groupManager ? this.state.groupManager.resolved(config, saved.chat_id) : Promise.resolve(config);
  }

  /** 原请求人现在还能不能在这个话题里发起任务。提交后的那一轮还会按同样的规则再查一次。 */
  private async permissionRefusal(config: StoredLarkConfig, saved: PersistedLarkCardTask, record: QuotaResumeRecord): Promise<string | undefined> {
    const denied = '发起人现在没有在这个话题发起任务的权限';
    const gate = await this.calls.cardActionGate(config, saved, record.requester, record.sessionId, { scope: denied, access: denied }, false);
    if ('warning' in gate) return gate.warning;
    try {
      await this.parts.core.requireExecution('listener', 'task.create');
      await this.parts.core.requireExecution('session', 'task.create');
      return undefined;
    } catch { return denied; }
  }

  /** /cancel、/stop：没有已排期的续跑时返回 undefined。 */
  async cancelForSession(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string): Promise<{ cancelled: boolean; reason?: string } | undefined> {
    const record = (await readQuotaResume(this.store, sessionId))?.record;
    if (record?.status !== 'waiting' || record.appId !== config.appId) return undefined;
    if (!await this.parts.core.isInterruptOperatorAllowed(config, event.senderOpenId, event.chatId, sessionId, record.requester)) {
      return { cancelled: false, reason: this.parts.core.requesterOnlyReason(config, record.requester, '取消自动继续') };
    }
    if (!await cancelQuotaResume(this.store, sessionId, '收到了 /cancel', record.id)) return undefined;
    this.calls.scheduleReconcile();
    return { cancelled: true };
  }

  /** 会话当前的排期，用在 /status 和 /tasks（后者按纯文本显示）；taskId 给出时只认那条任务的。 */
  async describe(sessionId: string, taskId?: string): Promise<string | undefined> {
    const record = (await readQuotaResume(this.store, sessionId))?.record;
    return record && ['waiting', 'submitting'].includes(record.status) && (!taskId || record.taskId === taskId)
      ? `已安排自动继续：预计 ${at(record.dueAt!)}前后在原话题接着做，发送 /cancel 可以取消。` : undefined;
  }

  /**
   * 每一轮提交给 runtime 之前调用。普通的新一轮会让本会话已排期的续跑作废；续跑的那一轮则最后确认一次会话没换、没有新输入。
   * 返回不能执行的原因，undefined 表示照常提交。
   */
  async refusalBeforeDispatch(task: LarkTask, session: Session): Promise<string | undefined> {
    const origin = task.turn === 1 ? task.inbox?.quotaResume : undefined;
    if (!origin) {
      if (await cancelQuotaResume(this.store, session.id, '收到了新的消息')) this.calls.scheduleReconcile();
      return undefined;
    }
    if (origin.sessionId !== session.id) return '这个话题已经换了新的会话';
    const readiness = await this.state.runtime.prepareQuotaResume(session.id, origin, false);
    return readiness === 'ready' || readiness === 'busy' ? undefined : cancelNotes[readiness];
  }

  /** 对账时推进本机器人的登记，返回还没了结的条数。 */
  async reconcile(config: StoredLarkConfig): Promise<number> {
    let pending = 0;
    for (const current of await openQuotaResumes(this.store)) {
      if (current.record.appId !== config.appId || this.state.stopped) continue;
      try { if (await this.advance(config, current)) pending++; }
      catch (error) { pending++; this.state.log.warn({ error, sessionId: current.record.sessionId }, '推进自动继续失败，稍后重试'); }
    }
    return pending;
  }

  private async advance(config: StoredLarkConfig, current: StoredQuotaResume): Promise<boolean> {
    const { record } = current, now = Date.now();
    if (record.status === 'cancelling') { await this.finish(config, current, 'cancelled', record.note!); return false; }
    if (record.status === 'submitting') {
      if (record.boot === this.state.relaunchBoot) return true;
      // 上一个进程半路退出。代发消息还没记下、又超过幂等期的，说不清有没有发出去，不再重来。
      if (!record.resumeMessageId && now - record.submittingAt! > echoReplayMs) { await this.finish(config, current, 'stopped', '服务重启前正在继续，不确定有没有开始'); return false; }
      if (record.resumeMessageId && await this.parts.core.inbox.lookup(config.appId, record.resumeMessageId)) {
        const started = await writeQuotaResume(this.store, current.raw, { ...record, status: 'started' });
        if (started) await this.render(config, started.record);
        return false;
      }
      await writeQuotaResume(this.store, current.raw, { ...record, status: 'waiting' });
      return true;
    }
    if (now - record.dueAt! > larkRecoveryNoticeMaxAgeMs) { await this.finish(config, current, 'stopped', '服务停了太久，已经过了预定时间一天以上'); return false; }
    const due = now >= record.dueAt!;
    // 接手一次就够；到点前会话进程可能被别人（例如 Web 终端）重新拉起，所以提交前再确认一次。
    const readiness = await this.state.runtime.prepareQuotaResume(record.sessionId, record, record.selfContinues && (due || !record.released));
    if (readiness === 'busy') return due ? this.blocked(config, current) : true;
    if (readiness !== 'ready') { await this.finish(config, current, 'cancelled', cancelNotes[readiness]); return false; }
    if (!due) {
      if (record.selfContinues && !record.released) await writeQuotaResume(this.store, current.raw, { ...record, released: true });
      return true;
    }
    const card = await this.cardOf(record);
    const saved = card?.saved;
    if (!card || !saved?.final_message_id || !saved.scope_id) { await this.finish(config, current, 'cancelled', '找不到原任务的结果卡'); return false; }
    const effective = await this.effectiveConfig(config, saved);
    if (!await this.parts.cards.continuesSession(this.parts.cards.restoredCardTask(effective, card.mapping, saved), effective)) { await this.finish(config, current, 'cancelled', '这个话题已经换了新的会话，或机器人设置变化后不再沿用原会话'); return false; }
    const refusal = await this.permissionRefusal(config, saved, record);
    if (refusal) { await this.finish(config, current, 'cancelled', refusal); return false; }
    // 部署排空期间不开新的一轮；同一个 Agent 的续跑逐个启动。
    if (this.state.runtime.isQueueHeld?.() || !await claimQuotaResumeSlot(this.store, record.agentId, now)) return true;
    let claimed = await writeQuotaResume(this.store, current.raw, { ...record, status: 'submitting', boot: this.state.relaunchBoot, submittingAt: record.submittingAt ?? now });
    if (!claimed) return true;
    try {
      await this.calls.submitContinuation(config, saved, { operator: record.requester, anchorMessageId: saved.final_message_id,
        label: larkQuotaResumeLabels[record.kind], idempotencyKey: `quota_${record.id}`, materialPrompt: resumePrompt, sourceSessionId: record.sessionId,
        messageId: record.resumeMessageId, quotaResume: { sessionId: record.sessionId, taskId: record.taskId, attemptId: record.attemptId },
        onEcho: async messageId => {
          const noted = await writeQuotaResume(this.store, claimed!.raw, { ...claimed!.record, resumeMessageId: messageId });
          if (!noted) throw new Error('自动继续的登记已被改动');
          claimed = noted;
        } });
    } catch (error) {
      this.state.log.warn({ error, sessionId: record.sessionId }, '自动继续未能提交，稍后重试');
      const { boot: _boot, ...rest } = claimed.record;
      const retry = await writeQuotaResume(this.store, claimed.raw, { ...rest, status: 'waiting' });
      return retry ? this.blocked(config, retry) : false;
    }
    const started = await writeQuotaResume(this.store, claimed.raw, { ...claimed.record, status: 'started' });
    if (started) await this.render(config, started.record);
    return false;
  }

  /** 到点了但还不能提交：记下从什么时候开始的，超过上限就停。 */
  private async blocked(config: StoredLarkConfig, current: StoredQuotaResume): Promise<boolean> {
    const since = current.record.blockedSince ?? Date.now();
    if (Date.now() - since > maxBlockedMs) { await this.finish(config, current, 'stopped', '到了预定时间，但会话一直没有空闲或消息发不出去'); return false; }
    if (current.record.blockedSince === undefined) await writeQuotaResume(this.store, current.raw, { ...current.record, blockedSince: since });
    return true;
  }
}
