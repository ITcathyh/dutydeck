import { larkFailureText } from '../cards/group-failure.js';
import type { CoordinatorState } from './state.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { turnDecisionKey, TurnRecoveryDecisions, type TurnDecisionKey } from './recovery-decision.js';
import { clearTaskReportSafely } from '@dutydeck/shared';
import { randomUUID } from 'node:crypto';
import { describeLarkTaskRecovery, larkRecoveryRetainedNote } from './task-recovery.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { type Session } from '@dutydeck/shared';
import { larkPermissionMode, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../api/client.js';
import { larkRedispatchedCardMarkdown } from './turn-redispatch.js';
import { isLarkCardActionAvailable, larkRelaunchLabels, type LarkCardActionState } from '../../bots/card/card-actions.js';
import { larkGroupKey, listPersistedLarkSessions } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkTask, PersistedLarkCardTask } from './coordinator.js';
import { parseOptionalCardTask } from './persisted-card-task.js';
import { larkCardChannel, type LarkRelaunchAction, type LarkRelaunchClaim, relaunchRetainedKey, sendTaskCard } from './core.js';
import type { ReconcileDependencies } from './recovery.js';
import type { LarkTurnContinuation } from './continuation.js';

export class LarkTurnRelaunch {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: ReconcileDependencies,
    private readonly decisions: TurnRecoveryDecisions,
    private readonly calls: Pick<LarkTurnContinuation, 'cardActionGate'>
  ) {}

  /**
   * 「在新会话中执行 / 重新执行」的前置能力，渲染端（进度卡、对账）与回调端共用。
   * 只执行一次靠持久化认领与卡片映射 CAS，重放原请求靠入站记录；排队任务另需能取消。
   */
  private relaunchSupported() {
    return Boolean(this.state.workflowOptions.store.compareAndSet && typeof this.state.cardMappings.compareAndSetExtra === 'function');
  }

  /**
   * 转交的原任务、会话与原文，渲染端与回调端共用：卡上画出按钮的条件就是回调受理的条件。
   * 一律从卡片映射与入站记录读：映射要有原任务、原文和有人能续聊的 scope，入站记录要已受理、与映射同会话同群。
   * 旧版遗留任务、入站记录待对账的任务都不满足，卡上就不给按钮。
   */
  private async relaunchSource(appId: string, taskId: string, turn: number) {
    const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
    const saved = parseOptionalCardTask(mapping?.extra);
    if (!mapping || !saved || saved.app_id !== appId || !saved.card_message_id || !saved.runtime_task_id || !saved.prompt?.trim()
      || !saved.scope_id || saved.scope_id.startsWith('message:') || (saved.turn ?? 0) !== turn) return undefined;
    const raw = await this.state.workflowOptions.store.get(`lark.inbox.${appId}.${taskId}`);
    const inbox = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
    if (!inbox || inbox.state !== 'accepted' || inbox.lineage?.review || inbox.sessionId !== mapping.sessionId || inbox.event.chatId !== saved.chat_id) return undefined;
    return { mapping, saved, inbox, runtimeTaskId: saved.runtime_task_id };
  }

  /** 渲染端：这张卡此刻能不能画转交按钮。读不到就不画，不因此打断心跳或对账。 */
  async relaunchReady(appId: string, taskId: string, _status: string, turn: number) {
    return this.relaunchSupported() && Boolean(await this.relaunchSource(appId, taskId, turn).catch(() => undefined));
  }

  /**
   * 转交时要作废的会话：之前转交已保留给管理员的，或者有任务卡住的（执行资源未确认停止，或待核对且管理员还没核对）。
   * 资源阻塞是会话级的，查任意一条任务即可；待核对按任务逐条看。
   */
  async relaunchBlockedSession(appId: string, sessionId: string) {
    if (await this.state.workflowOptions.store.get(relaunchRetainedKey(appId, sessionId))) return true;
    const tasks = await this.state.runtime.getTasks!(sessionId);
    for (const task of [tasks[0], ...tasks.filter(item => ['reconcile_required', 'legacy_unresolved'].includes(item.status))]) {
      if (!task) continue;
      const recovery = await this.state.runtime.getTaskRecovery?.(sessionId, task.id);
      // A new session waiting for another session's workspace can be reused; another replacement would wait too.
      if (!['reconcile_required', 'legacy_unresolved'].includes(task.status) && recovery?.blockers.length && recovery.blockers.every(block => block.external === true)) continue;
      if (recovery?.blockers.length || (await describeLarkTaskRecovery(this.state.runtime, sessionId, task.id, task.status)).blocked) return true;
    }
    return false;
  }

  /**
   * 卡住的任务在新会话中执行（P0-1）。旧执行不在飞书里处理：旧会话、它的阻塞和待核对任务原样留给管理员；
   * 排队受阻的请求先取消（它从未开始执行），需要核对的任务不改状态，然后在同一话题新建会话执行原请求，
   * 之后话题续聊进入新会话。
   *
   * 回调值只用来定位 message_id 与轮次，任务、会话、原文一律从卡片映射与入站记录读取。
   * 回调要在 3 秒内返回：这里只做门禁与认领，转交本身由 performRelaunch 在后台完成。
   */
  async relaunchCardAction(action: LarkRelaunchAction, taskId: string, turn: number | undefined, operatorOpenId?: string,
    context?: { messageId?: string; chatId?: string }) {
    const store = this.state.workflowOptions.store;
    const appId = this.state.reconcileConfig?.appId;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !appId || !store.compareAndSet || turn === undefined) {
      return { type: 'warning', content: '此卡当前不可操作，请回原话题发送 /status 查看任务' };
    }
    try {
      const config = await readLarkConfig(store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const claimKey = turnDecisionKey('relaunch', appId, taskId, turn);
      const raw = await this.decisions.get(claimKey);
      const claim = raw ? JSON.parse(raw) as LarkRelaunchClaim : undefined;
      // 重复点击、重复投递、重启后的重复回调都落在这里：只回执，不会第二次执行。
      if (claim && (claim.phase === 'moved' || claim.phase === 'claimed' && claim.boot === this.state.relaunchBoot)) {
        if (claim.chatId !== context.chatId) return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
        if (claim.phase === 'claimed') return { type: 'warning', content: '正在转到新会话，请勿重复点击' };
        // 旧卡上次没能更新时，由这次点击收尾。
        void this.markRelaunchedCard(config, claim).catch(error => this.state.log.warn({ error, taskId }, '旧任务卡未能更新为已转到新会话'));
        return { type: 'success', content: '已转到新会话队列，进度见话题里的新任务卡' };
      }
      // 与渲染端同一个判定：卡上画不出按钮的任务，这里也不受理。
      const source = await this.relaunchSource(appId, taskId, turn);
      if (!source || source.saved.chat_id !== context.chatId || source.saved.card_message_id !== context.messageId) {
        return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      }
      const { mapping, saved, inbox, runtimeTaskId } = source;
      const oldTask = await readLarkRuntimeTask(this.state.runtime, mapping.sessionId, runtimeTaskId);
      if (!oldTask) return { type: 'warning', content: '原任务记录不存在，请重新发送这条请求' };
      // 上一次转交取消了排队任务之后才中断：认领还在，接着做完，而不是把用户挡在一个死按钮前。
      const alreadyCancelled = Boolean(claim) && action === 'run_in_new_session' && oldTask.status === 'cancelled';
      if (!alreadyCancelled) {
        // 与渲染端同一个判断：状态、阻塞与能力都按账本现读，卡上不会画的按钮，这里也不接受。
        const recovery = await describeLarkTaskRecovery(this.state.runtime, mapping.sessionId, oldTask.id, oldTask.status, undefined,
          { relaunch: this.relaunchSupported() });
        if (!isLarkCardActionAvailable(action, { state: oldTask.status as LarkCardActionState, taskId, turn: saved.turn ?? 0,
          capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false, canRelaunch: recovery.relaunch } })) {
          return { type: 'warning', content: '这条任务现在不需要转到新会话，请发送 /status 查看最新状态' };
        }
      }
      // 取消排队任务还要有取消权。
      const gate = await this.calls.cardActionGate(config, saved, operatorOpenId, mapping.sessionId, {
        scope: '这个会话按发起人隔离，只有发起人本人可以转到新会话，未执行', access: '当前账号没有在这个话题发起任务的权限，未执行'
      }, action === 'run_in_new_session' && !alreadyCancelled);
      if ('warning' in gate) return { type: 'warning', content: gate.warning };
      const { effective } = gate;
      await this.parts.core.requireExecution('listener', 'task.create');
      await this.parts.core.requireExecution('session', 'task.create');
      // 执行身份照重试，换成点击人。
      if (!this.parts.core.foreignActionConfirmed(operatorOpenId, saved.sender_open_id, `${taskId}|${turn}|${action}`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
      const next: LarkRelaunchClaim = { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'claimed', action, appId, taskId,
        turn, chatId: saved.chat_id, cardMessageId: context.messageId, taskName: saved.task_name,
        sessionId: mapping.sessionId, runtimeTaskId: oldTask.id, operatorOpenId };
      if (!await this.decisions.compareAndSet(claimKey, raw, JSON.stringify(next))) return { type: 'warning', content: '正在转到新会话，请勿重复点击' };
      this.performRelaunch(config, effective, claimKey, next, saved, inbox.event, alreadyCancelled);
      return { type: 'success', content: '正在转到新会话，话题里会出现新的任务卡' };
    } catch (error) {
      this.state.log.warn({ error, taskId, action }, '受理转到新会话失败');
      return { type: 'warning', content: error instanceof LarkServiceError ? error.message : '暂时无法转到新会话，请稍后重试' };
    }
  }

  /**
   * 转交的后台部分。顺序就是安全性：先建新会话，再取消旧排队任务，最后把原请求交给入站记录。
   * 新会话建不出来时旧任务一个字没动；入站记录接手之后，中途重启也由它按同一个派发幂等键续做。
   */
  performRelaunch(config: StoredLarkConfig, effective: StoredLarkConfig, claimKey: TurnDecisionKey, claim: LarkRelaunchClaim,
    saved: PersistedLarkCardTask, event: LarkMessageEvent, alreadyCancelled: boolean) {
    const store = this.state.workflowOptions.store;
    const scopeId = saved.scope_id!;
    const chatType = saved.chat_type ?? 'group';
    const groupKey = larkGroupKey(event, scopeId, claim.appId);
    const group = this.state.groupFor(groupKey);
    group.tail = group.tail.then(async () => {
      const retired = (group.retiredSessionIds ??= new Set());
      const previous = this.state.tasks.get(claim.taskId);
      // 在原会话重投：旧一轮已记为结果未知，原会话照常用，不作废任何会话。
      const resumed = claim.redispatch?.resumed === true;
      let retiring: string[] = [];
      const blocked = new Set(resumed ? [] : [claim.sessionId]);
      let session: Session | undefined;
      let created: Session | undefined;
      let inbox: LarkInboxRecord | undefined;
      let materialPrompt: string | undefined;
      let silenced = false;
      let cancelled = alreadyCancelled;
      try {
        const raw = await store.get(`lark.inbox.${claim.appId}.${claim.taskId}`);
        const original = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
        if (original?.lineage?.review) throw new Error('请回源话题发送 /agents 重新确认复核。');
        // 对账按一轮开始时的快照工作：旧任务取消之后，它会把「已取消」补发成结果卡。
        // 先打标记、再等在途的那一轮对账结束，之后开始的对账都会跳过这一轮。
        // 重投由重投记录挡住对账，不打转交标记：半路重启时对账还要读得到这一轮，才能接着做完。
        if (!claim.redispatch) await this.setRelaunchPending(claim, true);
        await this.state.reconcileRun?.catch(() => undefined);
        // 只作废卡住的会话，且不停止它们：被阻塞的旧会话本来也停不下来。本话题里正常的会话
        // （例如上一次转交建出来的）照常复用，这条请求排在它已有的任务后面。
        const persisted = resumed ? [] : await listPersistedLarkSessions(this.state.runtime, effective, saved.chat_id, chatType, scopeId, this.state.cardMappings);
        for (const item of persisted) {
          if (!['failed', 'stopped'].includes(item.state) && !retired.has(item.id) && await this.relaunchBlockedSession(claim.appId, item.id)) blocked.add(item.id);
        }
        retiring = [...blocked].filter(id => !retired.has(id));
        for (const id of retiring) retired.add(id);
        if (group.sessionId && retired.has(group.sessionId)) { group.sessionId = undefined; group.sessionConfigKey = undefined; }
        const bound = group.sessionId;
        session = resumed ? await this.state.runtime.getSession(claim.sessionId) : await this.parts.routing.sessionFor(group, effective, saved.chat_id, chatType, scopeId);
        if (!session) throw new Error('原会话已不存在。');
        await this.state.runtime.trackMatterSession?.(session.id, { sourceSessionId: claim.sessionId, relation: 'retry', title: saved.prompt });
        if (!resumed && session.id !== bound && !persisted.some(item => item.id === session!.id)) created = session;
        inbox = original ? await this.parts.core.inbox.adoptAccepted(original) : undefined;
        if (!inbox) throw new Error('原请求记录已被其他流程接手。');
        // 旧轮次的订阅与心跳就此作废：取消事件回来时，不能再给旧卡补一张「已取消」。
        if (previous) { previous.turn += 1; silenced = true; }
        if (claim.action === 'run_in_new_session' && !cancelled) {
          await this.state.runtime.cancelQueued!(claim.sessionId, claim.runtimeTaskId, claim.operatorOpenId);
          cancelled = true;
        }
        // 以点击人身份重新发起，与 /new -- <原文> 一致：不沿用原会话的首轮参数，上下文按新会话重新读取。
        // 自动重投没有点击人，沿用原请求的身份；在原会话重投时原样交回上一轮给 Agent 的材料。
        const relaunchEvent = claim.redispatch?.auto ? inbox.event : { ...inbox.event, senderOpenId: claim.operatorOpenId, senderType: 'user', senderAppId: undefined };
        materialPrompt = resumed ? saved.retry_material_prompt : undefined;
        await this.parts.core.inbox.update(inbox, { event: relaunchEvent, state: 'received', turn: claim.turn + 1, sessionId: session.id,
          cardId: undefined, taskId: undefined, materials: undefined, lineage: { sessionId: claim.sessionId, relation: 'retry' },
          redispatch: claim.redispatch && { count: claim.redispatch.count, resumed, auto: claim.redispatch.auto, ...claim.redispatch.code ? { code: claim.redispatch.code } : {} },
          request: { prompt: saved.prompt, scopeId, resources: inbox.request?.resources ?? [], ...(materialPrompt ? { materialPrompt } : {}) } });
      } catch (error) {
        this.state.log.warn({ error, taskId: claim.taskId }, '转到新会话失败，已回滚');
        if (!cancelled) {
          // 旧任务没动：收走这次新建的会话（复用的已有会话照常留着），话题照旧回到原来的会话，旧轮次恢复接收事件。
          const unused = created;
          if (unused) {
            retired.add(unused.id);
            if (group.sessionId === unused.id) { group.sessionId = undefined; group.sessionConfigKey = undefined; }
            void Promise.resolve(this.state.runtime.stop?.(unused.id, { kind: 'channel', id: claim.operatorOpenId, appId: claim.appId }))
              .catch(stopError => this.state.log.warn({ error: stopError, sessionId: unused.id }, '停止未用上的新会话失败'));
          }
          for (const id of retiring) retired.delete(id);
          if (silenced) previous!.turn -= 1;
        }
        // 原排队请求已取消时留着转交标记：对账不会把旧卡改成「已取消」，旧卡上的按钮再点一次就接着做完。
        if (!cancelled) await this.setRelaunchPending(claim, false).catch(() => undefined);
        await this.decisions.compareAndSet(claimKey, JSON.stringify(claim), JSON.stringify({ ...claim, phase: 'failed' })).catch(() => undefined);
        const reason = larkFailureText(event.chatType, error, '新会话没有启动成功。');
        if (await this.parts.core.withholdNotice({ appId: claim.appId, chatId: event.chatId, chatType: event.chatType, openId: saved.sender_open_id, senderType: saved.sender_type, sessionId: claim.sessionId },
          `relaunch:${claim.id}`, `任务「${saved.task_name}」${claim.redispatch ? '在服务重启后重投没有成功，执行结果仍未知' : '没能在新会话中执行'}。`)
          .catch(noticeError => { this.state.log.warn({ error: noticeError, taskId: claim.taskId }, '私信转到新会话失败的回执没有发出'); return true; })) return;
        await sendTaskCard(this.state.service, event, {
          state: 'failed', readOnly: true, retryable: false, taskId: claim.taskId, taskName: claim.redispatch ? '重投没有成功' : '未能在新会话中执行',
          markdown: claim.redispatch
            ? `**服务重启后重投没有成功。**\n\n${reason}\n\n这一轮的执行结果仍未知，可以发送 \`/status\` 查看任务，或重新发送这条请求。`
            : `${cancelled ? '**原排队请求已取消，但新会话没有开始执行。**' : '**未能在新会话中执行，原任务没有改动。**'}\n\n${reason}\n\n`
            + `可以稍后在原任务卡上再点一次「${larkRelaunchLabels[claim.action]}」，或发送 \`/status\` 查看任务。`,
          idempotencyKey: `relaunch_failed_${claim.id}`.slice(0, 50),
          ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
        }, this.state.log).catch(sendError => this.state.log.warn({ error: sendError, taskId: claim.taskId }, '发送转到新会话失败回执失败'));
        return;
      }
      // 旧会话保留给管理员核对：之后 /new 不去停它，再次转交也不选回它。
      for (const id of blocked) {
        await store.set(relaunchRetainedKey(claim.appId, id), JSON.stringify({ task_id: claim.taskId, new_session_id: session.id }))
          .catch(error => this.state.log.warn({ error, sessionId: id }, '旧会话的保留标记未能落库'));
      }
      const moved: LarkRelaunchClaim = { ...claim, phase: 'moved', newSessionId: session.id };
      if (!await this.decisions.compareAndSet(claimKey, JSON.stringify(claim), JSON.stringify(moved))) {
        this.state.log.warn({ taskId: claim.taskId }, '转到新会话的认领记录未能更新，入站记录已接手执行');
      }
      await clearTaskReportSafely(store, claim.runtimeTaskId);
      await this.markRelaunchedCard(config, moved).catch(error => this.state.log.warn({ error, taskId: claim.taskId }, '旧任务卡未能更新为已转到新会话，下次点击时收尾'));
      const task: LarkTask = { id: claim.taskId, group, event: inbox.event, prompt: saved.prompt, resources: inbox.request?.resources ?? [], inbox,
        config: effective, state: 'queued', events: [], turn: claim.turn, scopeId, epoch: group.epoch ?? 0, recovered: true,
        ...(inbox.redispatch ? { redispatch: inbox.redispatch } : {}), ...(materialPrompt ? { retryMaterialPrompt: materialPrompt } : {}) };
      this.state.tasks.delete(task.id);
      this.state.tasks.set(task.id, task);
      await this.parts.runner.runTurn(task);
    }).catch(error => this.state.log.error({ error, taskId: claim.taskId }, '在新会话中执行原请求失败'));
  }

  /** 在这一轮的卡片映射上打上/撤掉「正在转到新会话」。只动同一轮：新一轮落库会整行替换，标记随之消失。 */
  private async setRelaunchPending(claim: LarkRelaunchClaim, pending: boolean) {
    const channel = larkCardChannel(claim.appId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.state.cardMappings.get(channel, claim.taskId);
      const saved = parseOptionalCardTask(current?.extra);
      if (!current || !saved || (saved.turn ?? 0) !== claim.turn || Boolean(saved.relaunch_pending) === pending) return;
      const next: PersistedLarkCardTask = { ...saved };
      if (pending) next.relaunch_pending = true;
      else delete next.relaunch_pending;
      if (await this.state.cardMappings.compareAndSetExtra(current.id, current.extra, JSON.stringify(next))) return;
    }
    throw new Error('卡片映射并发写冲突，未能标记转到新会话。');
  }

  /**
   * 旧卡收尾：写明已转到新会话并去掉按钮。页脚详情仍指向原会话，那里留着给管理员核对的原任务。
   * 重启切断那一轮的重投与放弃也在这里收尾；静默进展下没有过程卡，无卡可改。
   */
  async markRelaunchedCard(config: StoredLarkConfig, claim: LarkRelaunchClaim) {
    if (!claim.cardMessageId) return;
    const rerun = claim.action === 'rerun_in_new_session';
    const label = claim.phase === 'abandoned' ? '已放弃' : claim.redispatch ? '结果未知' : '已转到新会话队列';
    const detail = rerun
      ? '原任务的执行结果仍未确认；原请求已转到本话题的新会话队列'
      : '这条请求没有在原会话执行：排队任务已取消，原文已在本话题的新会话中提交';
    const webBaseUrl = config.webBaseUrl?.trim().replace(/\/$/, '');
    await this.state.service.update({
      cardKind: 'process', messageId: claim.cardMessageId, taskId: claim.taskId, taskName: claim.taskName, turn: claim.turn,
      sessionId: claim.sessionId, state: rerun ? 'reconcile_required' : 'cancelled', statusLabel: label, readOnly: true,
      // 页脚「查看详情」与 capabilitiesForTask 一致：要求登录时是登录回调，否则是直链；两者都指向原会话。
      capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false,
        ...(webBaseUrl ? { webUrl: `${webBaseUrl}/sessions/${encodeURIComponent(claim.sessionId)}` } : {}),
        ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}) },
      agentName: await this.parts.core.resolveSessionAgentName(config, claim.sessionId), permissionMode: larkPermissionMode(config),
      ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
      markdown: claim.phase === 'abandoned' ? `**${label}**\n\n这一轮不再执行，执行结果仍未知。\n\n${larkRecoveryRetainedNote(config.webBaseUrl)}`
        : claim.redispatch ? larkRedispatchedCardMarkdown(claim.redispatch, larkRecoveryRetainedNote(config.webBaseUrl))
        : `**${label}**\n\n${detail}，进度见新的任务卡；同一工作目录有未确认结束的执行时，须先在原任务详情核对，换新会话不会绕过等待。之后本话题的消息也进入新会话。\n\n${larkRecoveryRetainedNote(config.webBaseUrl)}`
    });
  }
}
