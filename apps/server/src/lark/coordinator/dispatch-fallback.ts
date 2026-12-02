import type { CoordinatorState } from './state.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { validateLarkLaunchOptions, type LarkLaunchOptions } from '../session/new-session.js';
import type { Session } from '@dutydeck/shared';
import { withTimeout } from '@dutydeck/shared';
import { larkPermissionMode, type StoredLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../api/client.js';
import { parseSlashCommand } from '../commands/commands.js';
import { parsePrompt, larkSourceId } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkTask } from './coordinator.js';
import type { DispatchDependencies } from './dispatch.js';
import type { LarkCoordinatorDispatch } from './dispatch.js';
import type { LarkAcceptedTurns } from './accepted-turn.js';

/** 空 @ 沿用同一用户上一条请求的时间窗：超过它就不再假定两条消息是同一次求助。 */
const ownRequestAdoptionWindowMs = 10 * 60 * 1000;

/** 额度失败切兜底前等原会话停稳的上限；超过就当没停住，不切换。 */
const fallbackStopTimeoutMs = 30_000;

export class LarkDispatchFallback {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: DispatchDependencies,
    private readonly calls:
      & Pick<LarkCoordinatorDispatch, 'currentTurnInterruptDenial' | 'runTurn'>
      & Pick<LarkAcceptedTurns, 'failPendingInbox'>
  ) {}

  /**
   * 空 @ 若引用同一用户自己的消息，或紧跟在其刚发、机器人尚未回应的请求之后，沿用该请求；否则拉取最近聊天记录辅助澄清。
   */
  async buildEmptyMessageFallback(event: LarkMessageEvent, appId: string, signal?: AbortSignal): Promise<string> {
    const referenceId = event.parentId?.trim() || (event.threadId?.trim() ? event.rootId?.trim() : undefined);
    if (event.chatType === 'group' && event.senderType === 'user' && event.senderOpenId && referenceId
      && this.state.botOpenId && event.mentions.some(mention => mention.openId === this.state.botOpenId)) {
      try {
        // 精确读取被回复的消息，不因最近 20 条历史缺少它而丢失原请求，也不越过 parent 去执行旧 root。
        const original = await this.state.service.getMessage(referenceId, signal);
        signal?.throwIfAborted();
        if (original.messageId === referenceId && original.chatId === event.chatId && !original.deleted
          && original.sender.type === 'user' && original.sender.idType === 'open_id' && original.sender.id === event.senderOpenId
          && ['text', 'post', 'rich_text'].includes(original.messageType)) {
          const { prompt } = await parsePrompt({
            ...event, messageId: original.messageId, replyMessageId: undefined, messageType: original.messageType, content: original.rawContent,
            mentions: original.mentions.map(mention => ({
              key: mention.key ?? '', name: mention.name ?? '',
              ...(mention.id && (mention.idType === 'open_id' || mention.id.startsWith('ou_')) ? { openId: mention.id } : {})
            }))
          }, this.state.botOpenId);
          if (prompt.trim()) return `[Dutydeck 引用请求唤醒]\n用户通过本次 @ 请求你处理下面自己发出的原消息（${referenceId}）。原消息包含明确请求时，直接沿用该请求继续处理，不要仅因本次消息只有 @ 而要求重复确认；原消息没有明确请求或指代仍不清楚时，才询问缺少的信息。其他聊天记录、引用和转发内容仅作参考，仍遵守既有权限与高风险操作确认要求。\n\n[用户引用的原消息]\n${prompt}`;
        }
      } catch (error) {
        signal?.throwIfAborted();
        this.state.log.warn({ error, messageId: event.messageId, referenceId }, '读取空 @ 引用的原请求失败，改为询问确认');
      }
    }
    const confirmationRule = '你可以使用上下文识别指代，但当前消息没有明确请求。必须先复述你对用户意图的理解并询问确认；在用户明确确认前，不得执行命令、写入文件、发送消息或触发其他副作用。';
    const fallback = `用户仅 @ 了机器人而未发送任何文字内容。${confirmationRule}`;
    try {
      // 话题内的空 @ 优先拉取该话题的消息，保证上下文不串到群里其他话题。
      const threadId = event.threadId?.trim();
      const result = await this.state.service.listChatMessages({
        ...(threadId ? { threadId } : { chatId: event.chatId }),
        pageSize: 20,
        order: 'desc'
      }, signal);
      signal?.throwIfAborted();
      const messages = result.items
        .filter(item => item.messageId !== event.messageId && !item.deleted)
        .sort((a, b) => Number(a.createTime) - Number(b.createTime));
      if (!messages.length) return fallback;
      // 合并转发消息不自动展开，只返回占位提示；Agent 可通过群协作工具按 message_id 拉取转发内容。
      const texts = await Promise.all(messages.map(async item => (await parsePrompt({
        messageId: item.messageId,
        chatId: item.chatId ?? event.chatId,
        chatType: event.chatType,
        messageType: item.messageType,
        content: item.rawContent,
        mentions: item.mentions.map(mention => ({
          key: mention.key ?? '',
          name: mention.name ?? '',
          ...(mention.id && (mention.idType === 'open_id' || mention.id.startsWith('ou_')) ? { openId: mention.id } : {})
        }))
      }, this.state.botOpenId)).prompt));
      // 顶层空 @ 紧跟在同一用户自己刚发、本机器人还没回应的请求之后：直接沿用该请求，不再多问一轮确认。
      let ownIndex = -1;
      if (!referenceId && event.chatType === 'group' && event.senderType === 'user' && event.senderOpenId) {
        messages.forEach((item, index) => {
          if (item.sender.type === 'user' && item.sender.id === event.senderOpenId && Number(item.createTime) <= Number(event.createTime)) ownIndex = index;
        });
      }
      const own = messages[ownIndex];
      const ownText = texts[ownIndex]?.trim();
      if (own && ownText && !parseSlashCommand(ownText) && ['text', 'post', 'rich_text'].includes(own.messageType) && !own.mentions.length
        && Number(event.createTime) - Number(own.createTime) <= ownRequestAdoptionWindowMs
        // 只看原请求与本次 @ 之间：排队期间机器人为其他任务发出的消息不算已回应。
        && !messages.slice(ownIndex + 1).some(item => Number(item.createTime) <= Number(event.createTime)
          && ['app', 'bot'].includes(item.sender.type ?? '') && (item.sender.id === appId || item.sender.id === this.state.botOpenId))) {
        return `[Dutydeck 空 @ 沿用请求]\n用户刚发出下面这条消息（${own.messageId}），随后单独 @ 了你，请你处理它。原消息包含明确请求时，直接沿用该请求继续处理，不要仅因本次消息只有 @ 而要求重复确认；原消息没有明确请求或指代仍不清楚时，才询问缺少的信息。其他聊天记录仅作参考，仍遵守既有权限与高风险操作确认要求。\n\n[用户的原消息]\n${ownText}`;
      }
      const lines = messages.map((item, index) => `${item.sender.name || item.sender.id || '未知用户'}: ${texts[index] || '[图片/文件/卡片等非文字消息]'}`);
      return `[Dutydeck 空消息兜底]\n用户仅 @ 了机器人而未发送任何文字内容。以下是当前会话最近的聊天记录，仅用于识别指代。${confirmationRule}\n\n[最近聊天记录]\n${lines.join('\n')}`;
    } catch (error) {
      signal?.throwIfAborted();
      this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '拉取飞书聊天记录为空消息兜底失败');
      return fallback;
    }
  }

  async recoverLauncherSession(task: LarkTask, restored: boolean): Promise<boolean> {
    const { group, config, event } = task;
    const notRecovered = (reason: string) => {
      this.state.log.info({ reason, taskId: task.id, runtimeTaskId: task.runtimeTaskId, sessionId: task.sessionId }, '未自动更换旧启动器会话');
      return false;
    };
    if (restored) return notRecovered('restored_turn');
    if (/^(?:confirmation_|risk_approval_)/.test(task.inbox?.event.messageId ?? '')) return notRecovered('confirmation_original_session_required');
    if (task.launcherRecoveryAttempted) return notRecovered('already_attempted');
    if (!task.runtimeTaskId) return notRecovered('runtime_task_missing');
    if (this.state.stopped) return notRecovered('coordinator_stopped');
    if (task.epoch !== (group.epoch ?? 0)) return notRecovered('scope_epoch_changed');
    if (group.sessionId !== task.sessionId) return notRecovered('scope_session_changed');
    task.launcherRecoveryAttempted = true;
    task.launcherRecoveryPending = true;
    const previous = { ...task };
    try {
      // 本轮在提交前已失败，无需操作旧会话创建者的权限；只保护别人正在执行的轮次。
      // 新轮在 runTurn 中按原发送人重新授权。
      if (await this.calls.currentTurnInterruptDenial(config, event, task.sessionId!)) return notRecovered('current_turn_interrupt_denied');
      const mapping = await this.parts.cards.saveCardTask(task, 'failed');
      if (!mapping.saved) return notRecovered(mapping.reason);
      if (task.inbox) await this.parts.core.inbox.update(task.inbox, { state: 'failed' });
      // 结束旧会话会取消它的全部排队任务。托管群里普通成员不能取消别人的请求：有别人的排队任务就不换。
      if (config.managedGroup) {
        for (const queued of (await this.state.runtime.getTasks?.(task.sessionId!) ?? []).filter(item => item.status === 'queued')) {
          const requester = (await this.parts.core.larkTaskOrigin(config, event.chatId, { id: queued.id, sessionId: task.sessionId! }))?.requester;
          if (requester !== event.senderOpenId) return notRecovered('other_sender_queued');
        }
        // runtime 还没收下的：已过派发前 epoch 检查、正在 dispatch 的请求。这一步到 retireScopeSession 递增 epoch 之间没有 await，
        // 此后才到 epoch 检查的请求会被作废；更早已在派发途中的，只能在这里按内存状态拦下。
        if ([...this.state.tasks.values()].some(other => other !== task && other.group === group && other.sessionId === task.sessionId
          && other.submissionStarted && other.state === 'queued' && other.event.senderOpenId !== event.senderOpenId)) return notRecovered('other_sender_queued');
      }
      if (this.state.stopped) { notRecovered('coordinator_stopped'); return true; }
      if (task.epoch !== (group.epoch ?? 0)) return notRecovered('scope_epoch_changed');
      if (group.sessionId !== task.sessionId) return notRecovered('scope_session_changed');
      this.parts.intake.cancelUndeliveredRetries(group);
      const retirement = this.parts.routing.retireScopeSession(group, config, event, task.scopeId);
      const epoch = group.epoch!;
      group.launcherSwitchEpoch = epoch;
      const result = await retirement;
      if (this.state.stopped) { notRecovered('coordinator_stopped'); return true; }
      if (result.retained) {
        this.state.log.info({ reason: 'session_retained', taskId: task.id, runtimeTaskId: task.runtimeTaskId, sessionId: task.sessionId }, '旧启动器会话已保留未停止，继续自动换新');
      }
      if (group.epoch !== epoch) return notRecovered('scope_epoch_changed');
      task.epoch = epoch;
      task.launchOptions = undefined;
      task.launcherRecoveryNote = true;
      task.retryable = undefined;
      task.matterLineage = { sessionId: previous.sessionId!, relation: 'retry' };
      if (task.inbox) await this.parts.core.inbox.update(task.inbox, { lineage: task.matterLineage }).catch(error => this.state.log.warn({ error }, '保存启动器更换事项来源失败'));
      await this.calls.runTurn(task, true);
      if (!task.runtimeTaskId || task.runtimeTaskId === previous.runtimeTaskId) {
        notRecovered(this.state.stopped ? 'coordinator_stopped' : 'replacement_not_dispatched');
      }
      return true;
    } catch (error) {
      this.state.log.warn({ error, taskId: task.id }, '自动更换旧启动器会话失败，交付 /new 指引');
      Object.assign(task, previous, { launcherRecoveryNote: previous.launcherRecoveryNote });
      return notRecovered('recovery_error');
    } finally {
      task.launcherRecoveryPending = false;
    }
  }

  async validateFallbackRecovery(task: LarkTask, config: StoredLarkConfig, options: LarkLaunchOptions): Promise<LarkLaunchOptions> {
    const saved = task.inbox?.request?.launchOptions;
    const origin = task.inbox?.fallbackFromSessionId ? await this.state.runtime.getSession(task.inbox.fallbackFromSessionId) : undefined;
    // Only the server's persisted switch from this exact scope may restore administrator routing.
    // runTurn has already rechecked task.create and group access; resolver rechecks approval and hooks.
    if (!task.inbox?.fallbackNote || !saved?.automaticFallback || !options.automaticFallback
      || options.agentId !== config.fallbackAgentId || JSON.stringify(options) !== JSON.stringify(saved)
      || !origin || origin.source !== 'lark' || origin.sourceId !== larkSourceId(config, task.event.chatId, task.event.chatType, task.scopeId)
      || options.cwd !== origin.cwd || options.model !== config.fallbackModel || options.reasoningEffort || options.nativeForkSessionId || options.workspaceMode
      || options.useAgentDefaults !== true) throw new LarkServiceError('LARK_FALLBACK_RECOVERY_INVALID', '兜底配置或原会话已变化，无法安全恢复自动切换。请重新发送请求。', 409);
    const agent = (await this.state.runtime.listAgents?.())?.find(item => item.id === options.agentId);
    if (!agent) throw new LarkServiceError('LARK_AGENT_NOT_FOUND', '兜底 Agent 已不可用，请修改机器人配置后重新发送。', 409);
    return validateLarkLaunchOptions(options, { ...agent, cwd: origin.cwd, permissionMode: larkPermissionMode(config) }, config.workspaceAliases);
  }

  /** Stops a session that failed on a Claude quota; false when the stop is not confirmed in time. */
  private async stopQuotaLimitedSession(sessionId: string): Promise<boolean> {
    try {
      if (!this.state.runtime.stop) throw new Error('runtime cannot stop sessions');
      await withTimeout(Promise.resolve(this.state.runtime.stop(sessionId)), fallbackStopTimeoutMs);
      return true;
    } catch (error) {
      this.state.log.warn({ error, sessionId }, '额度用尽的原会话未能确认停止，不切换兜底 Agent');
      return false;
    }
  }

  /** `quotaCode` comes from the failed turn's error event: a Claude quota failure stops the old session first. */
  async recoverFallbackSession(task: LarkTask, session: Session, reason: string, restored: boolean,
    quotaCode?: 'claude_api_rate_limit' | 'claude_api_billing_error'): Promise<boolean> {
    const { config, group, event } = task;
    const fallback = config.fallbackAgentId;
    const turn = task.turn;
    if (!fallback || fallback === session.agentId || task.fallbackAttempted || task.fallbackHasActivity || restored
      || task.interruptRequested || this.state.stopped || task.launchOptions
      || /^(?:confirmation_|risk_approval_)/.test(task.inbox?.event.messageId ?? '') || task.epoch !== (group.epoch ?? 0)
      || group.sessionId !== session.id) return false;
    // Do not abandon, cancel, or transfer anyone else's pending work in this scope.
    const binding = await this.state.cardMappings.get(`lark-launch:${config.appId}`, session.sourceId!);
    if (binding?.sessionId === session.id && binding.extra && JSON.parse(binding.extra).explicitAgent !== false) return false;
    const tasks = await this.state.runtime.getTasks?.(session.id);
    if (!tasks || tasks.some(item => item.id !== task.runtimeTaskId && ['queued', 'running'].includes(item.status))) return false;
    if ([...this.state.tasks.values()].some(other => other !== task && other.group === group && ['queued', 'running'].includes(other.state))) return false;
    if (await this.calls.currentTurnInterruptDenial(config, event, session.id)) return false;
    if (this.state.stopped || task.interruptRequested || task.epoch !== (group.epoch ?? 0) || group.sessionId !== session.id) return false;
    task.fallbackAttempted = true;
    const handoff = await this.parts.routing.newSessionHandoff(config, event, session.id, tasks,
      '主 Agent 不可用，自动切换兜底 Agent；只作为上下文，继续处理当前请求。');
    if (this.state.stopped || task.interruptRequested || task.epoch !== (group.epoch ?? 0) || group.sessionId !== session.id) return false;
    const pending = await this.state.runtime.getTasks?.(session.id);
    if (!pending || pending.some(item => item.id !== task.runtimeTaskId && ['queued', 'running'].includes(item.status))
      || [...this.state.tasks.values()].some(other => other !== task && other.group === group && ['queued', 'running'].includes(other.state))
      || task.turn !== turn || this.state.stopped || task.interruptRequested || task.epoch !== (group.epoch ?? 0) || group.sessionId !== session.id) return false;
    // From the final scope/queue check through retirement, keep this transition synchronous.
    const previous = { ...task };
    const previousConfigKey = group.sessionConfigKey;
    let stoppedOriginal = false;
    try {
      task.fallbackNote = `Agent ${session.agentId} 不可用，已切换到兜底 Agent ${fallback}（${redactTraceText(reason).slice(0, 200)}）。使用新会话，携带有来源的结果摘录和任务索引，原生对话历史未迁移。`;
      task.retryMaterialPrompt = `${handoff}\n\n${task.retryMaterialPrompt ?? task.prompt}`;
      task.launchOptions = { agentId: fallback, cwd: session.cwd, ...(config.fallbackModel ? { model: config.fallbackModel } : {}), useAgentDefaults: true, automaticFallback: true };
      (group.retiredSessionIds ??= new Set()).add(session.id);
      group.sessionId = undefined;
      group.sessionConfigKey = undefined;
      // A subscription Claude waits out a usage limit and then continues this same request by itself. Stop it
      // after retirement (new messages no longer bind to it) and before the switch is persisted (restart recovery
      // only re-dispatches the fallback). Without a confirmed stop, do not switch: both would do the work.
      if (quotaCode) {
        const stopped = await this.stopQuotaLimitedSession(session.id);
        // A timed-out stop keeps running in the background; trust the session state over the timeout.
        const ended = stopped || await this.state.runtime.getSession(session.id).then(current => current?.state === 'stopped' || Boolean(current?.archivedAt), () => false);
        stoppedOriginal = ended;
        // The wait can take up to fallbackStopTimeoutMs, and this scope kept serving messages and commands meanwhile.
        const unchanged = stopped && !this.state.stopped && !task.interruptRequested && task.turn === turn && task.epoch === (group.epoch ?? 0)
          && group.sessionId === undefined
          && ![...this.state.tasks.values()].some(other => other !== task && other.group === group && ['queued', 'running'].includes(other.state));
        if (!unchanged) {
          Object.assign(task, previous, { retryMaterialPrompt: previous.retryMaterialPrompt, launchOptions: previous.launchOptions, fallbackNote: previous.fallbackNote });
          // Hand a still-running session back unless a /new or another message rebound the scope during the wait.
          if (!ended && group.sessionId === undefined && task.epoch === (group.epoch ?? 0)) {
            group.retiredSessionIds.delete(session.id);
            group.sessionId = session.id;
            group.sessionConfigKey = previousConfigKey;
          }
          task.quotaSessionStopped = ended;
          // A retry would go to the stopped session; the note asks to resend instead, which picks a session anew.
          if (ended) task.retryable = false;
          task.fallbackResultNote = ended
            ? `原会话已停止，没有切换到兜底 Agent ${fallback}。需要时请在额度恢复后重新发送原消息。`
            : `旧会话未能确认停止，没有自动切换到兜底 Agent ${fallback}。`;
          return false;
        }
      }
      if (task.inbox) await this.parts.core.inbox.update(task.inbox, { state: 'received', sessionId: undefined, taskId: undefined, fallbackNote: task.fallbackNote, fallbackFromSessionId: session.id,
        request: { ...task.inbox.request!, materialPrompt: task.retryMaterialPrompt, launchOptions: task.launchOptions } });
      await this.calls.runTurn(task, true);
      return true;
    } catch (error) {
      Object.assign(task, previous);
      task.quotaSessionStopped = stoppedOriginal;
      if (stoppedOriginal) task.retryable = false;
      task.fallbackNote = `兜底 Agent ${fallback} 启动失败：${redactTraceText(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
      task.events.push({ id: `fallback-error-${task.id}`, sessionId: session.id, sequence: Number.MAX_SAFE_INTEGER, timestamp: new Date().toISOString(), type: 'error', data: { message: task.fallbackNote } });
      await this.calls.failPendingInbox(task, task.fallbackNote);
      this.state.log.warn({ error, taskId: task.id }, '切换兜底 Agent 失败');
      return false;
    }
  }
}
