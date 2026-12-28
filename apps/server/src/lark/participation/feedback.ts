import { groupSafeReason } from '../../platform/group-reason.js';
import { BOT_LOOP_DEPTH_LIMIT, DECISION_BUDGET_GATE, DECISION_WINDOW_LIMIT, USAGE_CAP_GATE } from '@dutydeck/shared';
import { INTRUSIVE_FEEDBACK_PREFIX, MISSED_FEEDBACK_PREFIX, deciderMetaOf, isDecisionGate, participationLevelBehaviors, participationLevelLabels, participationLevelPhrases } from '@dutydeck/shared';
import { scenarioRecordOf } from '@dutydeck/shared';
import { jsonSha256 as digest } from '../../platform/hash.js';
import { clip } from '../../platform/text.js';
import type { CollaborationScope, CollaborationObservation, CollaborationDecision, CollaborationAction, CollaborationDeciderMeta, CollaborationScenarioSnapshot } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { dispositionReasons } from '../inbox/disposition.js';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { botTurnLimitReason } from './bot-turn-guard.js';
import { decidableSender, participationRuleReasons, stripMentionPlaceholders, type ParticipationRule } from './rules.js';
import { renderScenarioTemplate, templateText } from '../scenarios/template.js';
import { isTopicRecord } from '../scenarios/topic.js';
import { ACKNOWLEDGEMENT_REACTION_EMOJI } from '../../bots/reaction-records.js';
import type { GroupParticipationOptions } from './types.js';
import { HOUR_MS } from './types.js';
import type { LarkGroupParticipation } from './engine.js';

export const ADDRESSED_KIND = 'participation.addressed';

/** 多机器人群里没接时，除了指定接话人，配负责范围也能让本机器人按范围接没 @ 的消息。 */
export const scopeSetupHint = '也可以在 Dutydeck Web「机器人管理」的「负责范围」里写清我负责的事，范围内没 @ 的消息我会判断后接。';

/** 判定快照里冻结的场景（model 包）。 */
export const snapshotScenario = (item: Pick<CollaborationDecision, 'inputSnapshot'>) => (item.inputSnapshot as { scenario?: CollaborationScenarioSnapshot }).scenario;

const MISSED_WINDOW_MS = 10 * 60_000;

const WHY_WINDOW_MS = HOUR_MS;

export const clock = (at: string) => { const date = new Date(at); return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`; };

const snippet = (text: string | undefined) => clip(stripMentionPlaceholders(text ?? ''), 20);

const defaultExplain = { acted: '{time} 那条消息已经起了任务，结果在它的话题里。', skipped: '{time} 那条消息我没处理：{reason}。', note: '另外，{time} 那条「{snippet}」我没处理：{reason}。' };

/** 判定针对的那条人类消息；旧记录没有来源说明时，按快照里最后一条实时人类消息找回。 */
export function decisionTrigger(decision: Pick<CollaborationDecision, 'inputSnapshot'>): CollaborationDeciderMeta['trigger'] {
  const meta = deciderMetaOf(decision)?.trigger;
  if (meta) return meta;
  const observations = (decision.inputSnapshot as { observations?: unknown }).observations;
  const trigger = Array.isArray(observations) ? [...observations as CollaborationObservation[]].reverse().find(item => item?.origin === 'live' && decidableSender(item)) : undefined;
  return trigger ? { id: trigger.id, ...(trigger.messageId ? { messageId: trigger.messageId } : {}), ...(trigger.senderId ? { senderId: trigger.senderId } : {}), text: trigger.text.slice(0, 200) } : undefined;
}

export class ParticipationFeedback {
  constructor(private readonly options: GroupParticipationOptions, private readonly calls: Pick<LarkGroupParticipation, 'level' | 'scenarios'> & {
    now: () => Date;
  }) {}

  async acknowledge(scope: CollaborationScope, messageId: string, replyActionId: string, config: StoredLarkConfig): Promise<CollaborationAction> {
    const repo = this.options.repository;
    const begun = await repo.beginAction({ id: `ack_${digest(replyActionId)}`, scope, kind: 'participation.ack', requesterId: 'policy:group-participation',
      inputDigest: digest([messageId, replyActionId]), payload: { messageId, replyActionId } });
    let action = begun.action;
    try {
      action = await repo.updateAction(scope, action.id, { expectedRevision: action.revision, status: 'sending' });
      const { reactionId } = await this.options.serviceFor(config).addReaction(messageId, ACKNOWLEDGEMENT_REACTION_EMOJI);
      action = { ...action, receipt: reactionId };
      action = await repo.updateAction(scope, action.id, { expectedRevision: action.revision, status: 'sending', receipt: reactionId });
    } catch (error) {
      // A reaction failure must not discard the accepted answer.
      this.options.log?.warn({ error, scope, messageId }, '群回复处理标记添加失败');
      await repo.updateAction(scope, action.id, { expectedRevision: action.revision, status: 'unknown', receipt: action.receipt,
        error: error instanceof Error ? error.message.slice(0, 1000) : 'Reaction result unknown' }).then(updated => { action = updated; }).catch(() => undefined);
    }
    return action;
  }

  async clearAcknowledgement(action: CollaborationAction): Promise<void> {
    try {
      const config = await this.options.readConfig(action.scope.appId, action.scope.chatId);
      if (!config) return;
      const service = this.options.serviceFor(config);
      const messageId = String(action.payload.messageId);
      // An add may have succeeded before its receipt was saved. Only reconcile this app's OK.
      const reactionIds = action.receipt ? [action.receipt] : (await service.listOwnReactions(messageId, 'OK')).map(item => item.reactionId);
      // Removing our own marker is cleanup, including after pause, revocation or shutdown.
      for (const reactionId of reactionIds) {
        try { await service.deleteReaction(messageId, reactionId); }
        catch (error) {
          // A prior delete may have succeeded before its response or checkpoint was saved.
          if ((await service.listOwnReactions(messageId, 'OK')).some(item => item.reactionId === reactionId)) throw error;
        }
      }
      await this.options.repository.updateAction(action.scope, action.id, { expectedRevision: action.revision, status: action.status === 'intent' ? 'suppressed' : 'succeeded', error: null });
    } catch (error) {
      // Keep the reaction receipt durable so recovery can retry cleanup, never the reply.
      this.options.log?.warn({ error, scope: action.scope, actionId: action.id }, '群回复处理标记清理失败');
    }
  }

  /**
   * 按这个人最近一小时在本群被判为不接的那条消息说明原因；没有这样的记录时说明闸门或档位。
   * 在某条场景来源消息下面问（anchors 是回复的消息和话题根）时，按那条消息的场景记录回答。
   */
  async explainSilence(scope: CollaborationScope, senderId: string, anchors: string[] = []): Promise<string> {
    const since = this.calls.now().getTime() - WHY_WINDOW_MS;
    const [settings, decisions] = await Promise.all([this.options.repository.getSettings(scope), this.options.repository.listDecisions(scope, DECISION_WINDOW_LIMIT)]);
    const anchored = decisions.find(item => scenarioRecordOf(item) && anchors.includes(decisionTrigger(item)?.messageId ?? ''));
    if (anchored) return this.explainScenarioRecord(anchored, anchored.action === 'act' ? 'acted' : 'skipped');
    const botReason = await this.explainBotInbox(scope, anchors).catch(error => {
      this.options.log?.warn({ error, scope }, '读取被引用的机器人消息去向失败');
      return undefined;
    });
    if (botReason) return botReason;
    const recent = decisions.filter(item => Date.parse(item.createdAt) >= since);
    const level = await this.calls.level(scope, settings);
    const hint = level === 'eager' ? '' : `想让我多接话，可以 @ 我说「${participationLevelPhrases.eager}」。`;
    const silent = recent.find(item => item.action === 'silent' && !isDecisionGate(item) && !isTopicRecord(item) && decisionTrigger(item)?.senderId === senderId);
    if (silent) {
      const trigger = decisionTrigger(silent);
      const meta = deciderMetaOf(silent);
      const rule = meta?.kind === 'rule' ? participationRuleReasons[meta.rule as ParticipationRule] : undefined;
      const why = rule ?? (silent.status === 'failed' ? '那次判断没跑成，按规定不出声' : `我判断不是在叫我（${silent.reason.slice(0, 200)}）`);
      // 对别人说的话不该接，就不再提示调档；多机器人群里没接的，提示指定接话人或配负责范围；别人的话题提示在话题里 @。
      const ruleHint = meta?.rule === 'no_responder' ? `要我接，@我 说「你负责接话」，或在 Dutydeck Web 的群设置里指定接话人；${scopeSetupHint}`
        : meta?.rule === 'members_unknown' ? '要我接，@我 说「你负责接话」，或在 Dutydeck Web 的群设置里指定接话人；也可以给机器人开通读取群成员的权限，读得到名单后按实际成员判断。'
        : meta?.rule === 'not_responder' ? `要改由我接，@我 说「你负责接话」；${scopeSetupHint}`
        : meta?.rule === 'topic_of_other' ? '要我接这个话题，在话题里 @我；我接手后，话题里的追问不用再 @。'
        : ['mentions_other', 'reply_to_other', 'calls_other'].includes(meta?.rule ?? '') ? '' : hint;
      const scenario = snapshotScenario(silent);
      const abstained = scenario?.status === 'abstained' ? `${scenario.title}没取到材料：${groupSafeReason(scenario.reason ?? '原因未知', '读取时出了问题，请联系管理员查看').slice(0, 200)}。` : '';
      return `${clock(silent.createdAt)} 那条「${snippet(trigger?.text)}」我没接：${why}。${abstained}${ruleHint}`;
    }
    // 场景包跳过的来源消息不是这个人的消息，附在说明后面。
    const skipped = recent.find(item => scenarioRecordOf(item) && item.action === 'silent');
    const scenarioNote = skipped ? this.explainScenarioRecord(skipped, 'note') : '';
    const gate = recent.find(item => isDecisionGate(item) && [DECISION_BUDGET_GATE, USAGE_CAP_GATE].includes(String((item.inputSnapshot as { gate?: unknown }).gate)));
    if (gate) return `最近一小时没有判断新消息：${gate.reason}。${scenarioNote}`;
    if (settings.participation === 'observe') return `本群目前只观察，不主动接话；判断结果只留记录，不会发出来。${scenarioNote}`;
    if (level === 'mention' || level === 'topic') return `本群是「${participationLevelLabels[level]}」：${participationLevelBehaviors[level]}，所以没 @ 我的消息我不会接。${hint}${scenarioNote}`;
    return `最近一小时没有你的消息被我判为不接。可能那条消息在我处理别的消息时被合并跳过了，直接 @ 我再说一次就行。${hint}${scenarioNote}`;
  }

  /** 只说明本应用、本群被引用的消息，避免把群内其他话题的门禁结果当成这条消息的去向。 */
  private async explainBotInbox(scope: CollaborationScope, anchors: string[]) {
    const store = this.options.inboxStore;
    if (!store) return;
    for (const id of new Set(anchors)) {
      const raw = await store.get(`lark.inbox.${scope.appId}.${id}`);
      const record = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
      if (record?.event.chatId !== scope.chatId || record.appId !== scope.appId || !isBotSenderType(record.event.senderType)) continue;
      const reason = record.disposition?.reason ?? record.reason;
      if (reason === 'bot_loop_guard') {
        return (record.disposition?.detail ?? record.detail) === botTurnLimitReason
          ? `我当时已接收同一话题连续 ${BOT_LOOP_DEPTH_LIMIT} 轮机器人消息，这条消息被门禁拦下。`
          : '当时无法确认机器人回合门禁是否放行，我保持了静默。';
      }
      if (reason === 'access_denied' || reason === 'execution_denied' || reason === 'identity_failed' || reason === 'command_rejected') {
        return `我没处理被引用的机器人消息。${dispositionReasons[reason]}。`;
      }
      if (record.duplicateCount) return `这条机器人消息有重复投递。${dispositionReasons.duplicate_delivery}。`;
    }
  }

  /** 一条场景记录的说明，用包的 explain 文案；包已不可用或没写时用核心的说法。 */
  private explainScenarioRecord(record: CollaborationDecision, kind: 'acted' | 'skipped' | 'note'): string {
    const pack = this.calls.scenarios.pack(scenarioRecordOf(record)!.packId);
    return renderScenarioTemplate(pack?.explain?.[kind] ?? defaultExplain[kind], { time: templateText(clock(record.createdAt)), reason: templateText(groupSafeReason(record.reason, '处理时出了问题，请联系管理员查看原因')), snippet: templateText(snippet(decisionTrigger(record)?.text)) });
  }

  /** 判为不接后 10 分钟内同一个人又 @ 了机器人：记一笔漏接，回放评测时这条判定应当接话。规则层判的不记。 */
  async markMissed(scope: CollaborationScope, event: LarkMessageEvent) {
    const repo = this.options.repository;
    const sender = event.senderOpenId!;
    const now = this.calls.now().getTime();
    const candidates = (await repo.listDecisions(scope, 100)).filter(item => item.action === 'silent' && item.status !== 'failed' && !isDecisionGate(item) && !isTopicRecord(item)
      && deciderMetaOf(item)?.kind !== 'rule' && now - Date.parse(item.createdAt) <= MISSED_WINDOW_MS && decisionTrigger(item)?.senderId === sender && decisionTrigger(item)?.messageId !== event.messageId);
    const target = candidates.find(item => event.parentId && decisionTrigger(item)?.messageId === event.parentId) ?? candidates[0];
    if (!target) return;
    const id = `feedback_missed_${digest([scope, target.id])}`;
    if ((await repo.listFeedback(scope, target.id)).some(item => item.id === id)) return;
    const minutes = Math.max(1, Math.round((now - Date.parse(target.createdAt)) / 60_000));
    await repo.addFeedback({ id, scope, decisionId: target.id, actorId: sender, expectedAction: 'act', createdAt: this.calls.now().toISOString(),
      correction: `${MISSED_FEEDBACK_PREFIX} ${clock(target.createdAt)} 判为不接「${snippet(decisionTrigger(target)?.text)}」，${minutes} 分钟内同一个人又 @ 了机器人。` });
  }

  /** 回复本机器人一天内的主动发言（主动回复、主动接手）说「别插话 / 没问你」：记一笔误插，回放评测时那条判定应当沉默。 */
  async markIntrusive(scope: CollaborationScope, event: LarkMessageEvent, text: string): Promise<boolean> {
    const anchors = [event.parentId, event.rootId].filter((id): id is string => Boolean(id));
    if (!anchors.length) return false;
    const repo = this.options.repository;
    const since = this.calls.now().getTime() - 86_400_000;
    const action = (await repo.listActions(scope, 200)).find(item => Date.parse(item.createdAt) >= since && typeof item.payload.decisionId === 'string'
      && (item.kind === 'participation.reply' ? Boolean(item.receipt && anchors.includes(item.receipt))
        : (item.kind === 'participation.dispatch' || item.kind === ADDRESSED_KIND) && anchors.includes(String(item.payload.messageId))));
    if (!action) return false;
    const decisionId = String(action.payload.decisionId);
    const id = `feedback_intrusive_${digest([scope, decisionId])}`;
    if (!(await repo.listFeedback(scope, decisionId)).some(item => item.id === id)) {
      await repo.addFeedback({ id, scope, decisionId, actorId: event.senderOpenId!, expectedAction: 'silent', createdAt: this.calls.now().toISOString(),
        correction: `${INTRUSIVE_FEEDBACK_PREFIX} 主动${action.kind === 'participation.reply' ? '回复' : '接手'}后被回「${snippet(text)}」。` });
    }
    return true;
  }
}
