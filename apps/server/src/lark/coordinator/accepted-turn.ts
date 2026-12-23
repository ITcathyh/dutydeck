import type { CoordinatorState } from './state.js';
import { canonicalExecutionJson, type TaskRequestV1 } from '@dutydeck/shared';
import type { Session } from '@dutydeck/shared';
import { RuntimeError } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import { larkNotice } from '../../bots/notify-tier.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkGroup, LarkTask, PersistedLarkCardTask } from './coordinator.js';
import { parseCardTask } from './persisted-card-task.js';
import { type LarkCommandPrompt, larkCardChannel, sendTaskCard } from './core.js';
import type { DispatchDependencies } from './dispatch.js';
import { larkCancelledBeforeSubmit } from './turn-request.js';

export class LarkAcceptedTurns {
  constructor(private readonly state: CoordinatorState, private readonly parts: DispatchDependencies) {}

  /**
   * 恢复一轮运行的原始请求文本。
   *
   * 两道硬条件，缺一即失败（fail-closed）：
   * 1. 只在本 App 的卡片 channel 里找，且 app_id / chat_id 与当前命令一致——ou_/oc_
   *    这些 id 在不同 App 下含义不同，拿错一条就会把别的 App、别的聊天的请求重发出去。
   * 2. `runtime_task_id` 必须精确等于重试目标。同一会话里相邻那轮的 prompt 不是这一轮的
   *    prompt，拿它顶替等于替用户执行了一件他没要求的事。
   *
   * prompt 保留原用户目标；retry_material_prompt 单独保存身份/策略注入前的材料与附件说明。
   * 旧记录没有独立材料字段时，沿用当时保存的 prompt。身份与策略在重试时重新生成。
   */
  async restoreRetryPrompt(
    config: StoredLarkConfig,
    event: LarkMessageEvent,
    target: { id: string; sessionId: string }
  ): Promise<LarkCommandPrompt | undefined> {
    const mappings = await this.state.cardMappings.list(larkCardChannel(config.appId));
    for (const mapping of mappings) {
      if (mapping.sessionId !== target.sessionId || !mapping.extra) continue;
      let persisted: PersistedLarkCardTask;
      try { persisted = parseCardTask(mapping.extra); }
      catch { continue; }
      if (persisted.app_id !== config.appId || persisted.chat_id !== event.chatId) continue;
      if (!persisted.runtime_task_id || persisted.runtime_task_id !== target.id) continue;
      // A new /retry message does not carry the source consent of a confirmed review.
      if ((await this.parts.core.inbox.lookup(config.appId, mapping.externalId))?.lineage?.review) return undefined;
      const prompt = typeof persisted.prompt === 'string' ? persisted.prompt.trim() : '';
      if (prompt) return { prompt, materialPrompt: persisted.retry_material_prompt ?? prompt };
    }
    return undefined;
  }

  /** 还在准备、没开始向 runtime 提交的一轮（下载附件、读上下文、校验身份、建会话）。 */
  preparingTurn(task: LarkTask) {
    return (task.state === 'queued' || task.state === 'running') && !task.submissionStarted && !task.resumeTask && !task.runtimeTaskId && !task.recovered;
  }

  /**
   * /cancel 取消发送人自己还在准备的那几轮，返回取消了几轮。挑选与登记在同一同步段内，与 runTurn 判定后置 submissionStarted 互斥：
   * 不会漏掉，也不会取消已经开始提交的一轮。入站记录写不进时只记日志，派发前的检查点照样按登记收口。
   */
  async cancelPreparingTurns(group: LarkGroup, senderOpenId: string | undefined) {
    const preparing = senderOpenId ? [...this.state.tasks.values()].filter(task => task.group === group && (!task.cancelRequested || task.withdrawn === 'edited')
      && this.preparingTurn(task) && task.event.senderOpenId === senderOpenId) : [];
    for (const task of preparing) {
      task.cancelRequested = true;
      // 正在换成修改后的内容时又取消：以取消为准。
      task.withdrawn = undefined;
      task.contextReadAbort?.abort(new DOMException('Lark turn was cancelled', 'AbortError'));
    }
    for (const task of preparing) {
      await this.failPendingInbox(task, larkCancelledBeforeSubmit)
        .catch(error => this.state.log.warn({ error, taskId: task.id }, '取消准备中请求的入站记录失败，派发前按取消登记收口'));
    }
    return preparing.length;
  }

  readAcceptedTurn(request: TaskRequestV1, taskId?: string) {
    let accepted;
    try {
      accepted = taskId ? this.state.runtime.getAcceptedTask(taskId)
        : this.state.runtime.getAcceptedTaskByKey(request.namespace, request.sessionId, request.key);
    }
    catch (error) {
      if (error instanceof RuntimeError && ['TASK_ACCEPTANCE_CONFLICT', 'TASK_ACCEPTANCE_UNVERIFIABLE'].includes(error.code)) {
        return { mismatch: error.code };
      }
      throw error;
    }
    if (!accepted) return {};
    const stored = accepted.request;
    const mismatch = !stored ? 'request' : accepted.task.sessionId !== request.sessionId ? 'sessionId'
      : accepted.task.prompt !== request.prompt ? 'prompt'
      : (['namespace', 'sessionId', 'key', 'prompt', 'actor', 'mode', 'skills', 'options'] as const)
        .find(field => canonicalExecutionJson(stored[field]) !== canonicalExecutionJson(request[field]));
    return { task: accepted.task, mismatch };
  }

  async failPendingInbox(task: LarkTask, error: string) {
    if (task.inbox?.state === 'received') await this.parts.core.inbox.update(task.inbox, { state: 'failed', error });
  }

  /**
   * 本轮是否已被 /new 作废。作废时给用户一张只读回执说明这条请求没有执行——
   * 静默丢弃会让用户看着一个 OK 表情永远等不到结果。
   * 若作废前已经建出会话，一并交给 /new 停掉，不留游离的新上下文。
   */
  async supersededTurn(task: LarkTask, session?: Session): Promise<boolean> {
    if (task.epoch === (task.group.epoch ?? 0)) return false;
    if (session) {
      (task.group.retiredSessionIds ??= new Set()).add(session.id);
      if (task.group.sessionId === session.id) { task.group.sessionId = undefined; task.group.sessionConfigKey = undefined; }
      void Promise.resolve(this.state.runtime.stop?.(session.id)).catch(error =>
        this.state.log.warn({ error, sessionId: session.id }, '停止被 /new 作废的会话失败'));
    }
    // 自动换新的这一轮复用原过程卡：交回 recoverLauncherSession 按换新失败收口，原卡收到终态帧，不另发作废回执。
    if (task.launcherRecoveryPending) throw new Error('换新会话的请求在派发前被作废');
    await this.failPendingInbox(task, '请求在执行前被 /new 作废');
    task.state = 'interrupted';
    task.retryable = false;
    this.state.log.info({ taskId: task.id, chatId: task.event.chatId }, '本轮已被 /new 作废，不再派发');
    void (async () => {
      // P0-4：作废回执是独立新消息，群聊开启时与失败回执同口径 @ 发起人；私聊不 @。
      const mention = larkNotice('failure_receipt', task.config, task.event).mention;
      await sendTaskCard(this.state.service, task.event, {
        state: 'failed', readOnly: true, retryable: false,
        taskId: task.id, taskName: '请求未执行',
        markdown: `${mention ? `${mention}\n\n` : ''}**这条请求没有执行：${this.supersededReason(task)}。**\n\n上一个会话已结束，请重新发送这条请求。`,
        idempotencyKey: `superseded_${task.id}`.slice(0, 50),
        ...(task.config.webBaseUrl ? { webBaseUrl: task.config.webBaseUrl } : {})
      }, this.state.log).catch(error => this.state.log.error({ error, taskId: task.id }, '发送 /new 作废回执失败'));
      await this.parts.core.clearAcknowledgementReaction(task);
    })();
    return true;
  }

  /** 作废本轮的那次 epoch 递增来自哪里：紧接本轮 epoch 的那次是自动换启动器会话时，如实写它。 */
  supersededReason(task: LarkTask) {
    return task.group.launcherSwitchEpoch === task.epoch + 1 ? '会话因启动器更新已自动更换' : '期间收到了 /new';
  }
}
