import { isSuggestionMessage } from '../inbox/side-question.js';
import { DECISION_WINDOW_LIMIT } from '@dutydeck/shared';
import { groupRuleFieldLabels, type GroupRuleField, type GroupRuleValueSource, deciderMetaOf, isDecisionGate, participationLevelLabels, participationLevelPhraseHint } from '@dutydeck/shared';
import type { CollaborationScope, CollaborationSnapshot, CollaborationObservation, CollaborationDecision } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import { larkMemoryEnabled } from '../../memory/model.js';
import { LarkContextBootstrap } from '../context/context-bootstrap.js';
import { participationInput } from './readonly-decider.js';
import { formatParticipationBehavior, formatRoleStatusLine } from './role-format.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { renderGroupTaskContext, TASK_CONTEXT_WINDOW, type GroupTaskContext, type GroupTaskContextRequest } from '../context/group-task-context.js';
import { activeModes } from './scenario-admin.js';
import { talkingBots } from './intents.js';
import { plainRuleText } from '../../bots/group-rules.js';
import type { GroupParticipationOptions } from './types.js';
import { teamContextTimeoutMs } from './types.js';
import type { LarkGroupParticipation } from './engine.js';
import type { ParticipationFactsReader } from './facts.js';

export class ParticipationReaders {
  constructor(private readonly options: GroupParticipationOptions, private readonly calls: Pick<LarkGroupParticipation, 'level' | 'scenarios'> & Pick<ParticipationFactsReader, 'memberCounts'> & {
    bootstrapper: Pick<LarkContextBootstrap, "material">;
    now: () => Date;
  }) {}

  async snapshot(scope: CollaborationScope, trigger?: CollaborationObservation): Promise<CollaborationSnapshot> {
    const materials: CollaborationObservation[] = [];
    const description = this.calls.bootstrapper.material(scope);
    if (description) materials.push(description);
    if (this.options.readMemory && await withLarkContextReadTimeout(this.options.authorize(scope, undefined, 'observe'), '群记忆读取授权', teamContextTimeoutMs)) {
      const config = await this.options.readConfig(scope.appId, scope.chatId);
      if (config && larkMemoryEnabled(config)) {
        let text = ''; const missing: string[] = [];
        try { text = await withLarkContextReadTimeout(this.options.readMemory(scope), '群记忆读取', teamContextTimeoutMs); } catch { missing.push('memory_unavailable'); }
        if (text.length > 16000) missing.push('memory_truncated');
        const result = await this.options.repository.observe({ scope, source: 'lark.memory', eventId: scope.chatId,
          occurredAt: '1970-01-01T00:00:00.000Z', receivedAt: this.calls.now().toISOString(), senderKind: 'system', text: text.slice(0, 16000), refs: [], origin: 'history', missing });
        materials.push(result.observation);
      }
    }
    const snapshot = await this.options.repository.snapshot(scope, 30);
    const ids = new Set(materials.map(item => item.id));
    const observations = [...materials, ...snapshot.observations.filter(item => !ids.has(item.id))];
    // A first live message is persisted before history arrives; keep it even if that
    // backfill pushes its sequence outside the recent observation window.
    const currentTrigger = trigger && (observations.find(item => item.id === trigger.id) ?? trigger);
    return participationInput({ ...snapshot, observations: currentTrigger
      ? [...observations.filter(item => item.id !== currentTrigger.id), currentTrigger] : observations });
  }

  /** 执行 Agent 只看本群最近材料：不读跨群消息，也不读群记忆（记忆由 coordinator 单独注入）。 */
  async readTaskContext(scope: CollaborationScope, input: GroupTaskContextRequest): Promise<GroupTaskContext | undefined> {
    if (!await withLarkContextReadTimeout(this.options.authorize(scope, undefined, 'observe'), '群上下文授权', teamContextTimeoutMs)) return undefined;
    const read = await this.options.repository.snapshot(scope, TASK_CONTEXT_WINDOW);
    const store = this.options.inboxStore;
    const suggested = store ? await Promise.all(read.observations.map(item => item.messageId ? isSuggestionMessage(item.messageId, scope.appId, store) : false)) : [];
    const snapshot = { ...read, observations: read.observations.filter((_, index) => !suggested[index]) };
    const { settings } = snapshot;
    if (settings.participation === 'off') return undefined;
    const level = await this.calls.level(scope, settings);
    const config = await this.options.readConfig(scope.appId, scope.chatId).catch(() => undefined);
    const behavior = formatParticipationBehavior(level, config);
    const modeLine = `本群参与强度：${participationLevelLabels[level]}（${behavior}）${settings.participation === 'observe' ? '；群参与目前是仅观察：只记录群消息，不主动发言' : ''}${settings.notificationsPaused ? '；主动通知已暂停' : ''}。用户问起你的参与方式时直接按此回答；想调整时请他 @ 你说${participationLevelPhraseHint}，会收到一张确认卡。`;
    const description = this.calls.bootstrapper.material(scope) ?? snapshot.observations.find(item => item.source === 'lark.description');
    return renderGroupTaskContext({ snapshot, description, modeLine, now: this.calls.now(), ...input });
  }

  /** /status 的参与行：档位、今天的判定与回复次数、模型判定耗时中位数和花费。 */
  async describe(scope: CollaborationScope): Promise<string> {
    const repo = this.options.repository;
    const [settings, mandates, decisions] = await Promise.all([repo.getSettings(scope), repo.listMandates(scope), repo.listDecisions(scope, DECISION_WINDOW_LIMIT)]);
    const now = this.calls.now();
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const today = decisions.filter(item => Date.parse(item.createdAt) >= since.getTime() && !isDecisionGate(item));
    const rules = today.filter(item => deciderMetaOf(item)?.kind === 'rule').length;
    const models = today.length - rules;
    // 回复次数：真正发出去的文字回复，加上按 @ 交给执行的接话。
    const replies = today.filter(item => item.action !== 'silent' && item.status === 'sent').length;
    const durations = today.map(item => deciderMetaOf(item)?.durationMs).filter((value): value is number => typeof value === 'number').sort((a, b) => a - b);
    const median = durations.length ? (durations.length % 2 ? durations[(durations.length - 1) / 2]! : (durations[durations.length / 2 - 1]! + durations[durations.length / 2]!) / 2) : undefined;
    const usage = await this.options.readParticipationUsage?.(scope, since.toISOString()).catch(() => undefined);
    // 费用拿不到就写未知：PTY 等会话只记次数没有金额，不能当 0。
    const cost = !usage ? (models ? '未知' : '$0.00')
      : usage.unknown ? (usage.costUsd > 0 ? `$${usage.costUsd.toFixed(2)}（另有 ${usage.unknown} 次未知）` : '未知')
      : usage.entries || !models ? `$${usage.costUsd.toFixed(2)}` : '未知';
    const level = await this.calls.level(scope, settings);
    const active = mandates.filter(item => item.status === 'active').length;
    const config = await this.options.readConfig(scope.appId, scope.chatId).catch(() => undefined);
    const roleLine = formatRoleStatusLine(config);
    // 按需档没配负责范围时，说明配了之后的变化和入口。积极档和单真人群配了以后接的反而变少，不提示。
    const scopeLine = level === 'selective' && !config?.roleScope?.trim()
      ? '**负责范围**：未配置。配置后，没 @ 我的消息里属于范围内的事我会判断后接；在 Dutydeck Web「机器人管理」的「负责范围」里填写' : undefined;
    const line = `**参与**：${participationLevelLabels[level]}${settings.participation === 'observe' ? '（只观察）' : ''}；今天判定 ${today.length} 次（规则 ${rules} / 模型 ${models}），回复 ${replies} 次，判定耗时中位 ${median === undefined ? '—' : `${(median / 1000).toFixed(1)} 秒`}，花费 ${cost}`;
    const decisionsToday = decisions.filter(item => Date.parse(item.createdAt) >= since.getTime());
    return [
      ...(roleLine ? [roleLine] : []),
      [line, ...(active ? [`生效中的持续委托 ${active} 个`] : []), ...(settings.notificationsPaused ? ['主动通知已暂停'] : [])].join(' · '),
      ...(scopeLine ? [scopeLine] : []),
      ...await this.scopeLines(scope),
      ...await this.dutyLines(scope, decisionsToday, config)
    ].join('\n\n');
  }

  /** /status 的外部群和群名规则两行：只在有需要说明的情况时出现。 */
  private async scopeLines(scope: CollaborationScope): Promise<string[]> {
    const status = await this.options.groupRules?.status(scope).catch(() => undefined);
    if (!status) return [];
    const lines: string[] = [];
    if (status.external.state === 'unknown') lines.push('**外部群**：还没读到本群是不是外部群，暂按内部群处理，其他租户的人发消息会被拒绝。请管理员确认应用有「获取群组信息」权限');
    if (status.external.state === 'external' && !status.external.denied) lines.push('**外部群**：本群有其他租户的成员，管理员已允许我在这里响应');
    const { rule } = status;
    if (rule) {
      const title = (field: GroupRuleField) => field.startsWith('scenario:') ? this.calls.scenarios.pack(field.slice('scenario:'.length))?.title ?? field.slice('scenario:'.length) : groupRuleFieldLabels[field as keyof typeof groupRuleFieldLabels];
      const named = (source: GroupRuleValueSource) => rule.fields.filter(item => item.source === source && !item.note).map(item => title(item.field)).join('、');
      const notes = [...new Set(rule.fields.flatMap(item => item.note ? [item.note] : []))];
      lines.push(rule.rule
        ? [`**群名规则**：命中「${plainRuleText(rule.rule.name)}」`, ...(named('rule') ? [`来自规则：${named('rule')}`] : []), ...(named('group') ? [`本群自己设的：${named('group')}`] : []), ...notes].join('；')
        : `**群名规则**：没有套用。${rule.reason ?? ''}`);
    }
    return lines;
  }

  /** /status 的分工行：接话人（多机器人群或已指定时）和每个有绑定的场景包。 */
  private async dutyLines(scope: CollaborationScope, decisionsToday: CollaborationDecision[], config?: StoredLarkConfig): Promise<string[]> {
    const duty = await this.options.repository.getDuty(scope);
    config ??= await this.options.readConfig(scope.appId, scope.chatId).catch(() => undefined);
    const members = config && await this.calls.memberCounts(config, scope.chatId);
    const bots = members ? talkingBots(members, this.calls.scenarios.sourceAppIds(duty)).length : 0;
    const lines: string[] = [];
    const hasActiveScope = Boolean(config?.roleScope?.trim() && activeModes.has(await this.calls.level(scope)));
    if (duty.responder) {
      if (duty.responder.appId === scope.appId) {
        lines.push(hasActiveScope
          ? '**接话人**：我。没 @ 机器人的消息由我按负责范围判断是否接，明确叫我照常处理'
          : '**接话人**：我，本群没 @ 机器人的消息由我接');
      } else if (hasActiveScope) {
        lines.push(`**接话人**：${duty.responder.name ?? duty.responder.appId}，没 @ 机器人的消息由它接；我仍按负责范围判断未明确叫我的消息，明确叫我照常处理`);
      } else {
        lines.push(`**接话人**：${duty.responder.name ?? duty.responder.appId}，没 @ 机器人的消息由它接，我只接 @ 和自己接手的话题`);
      }
    } else if (members && !members.complete) {
      lines.push(hasActiveScope
        ? '**接话人**：未指定。读不到完整的群成员名单，按多机器人群处理；我仍按负责范围判断未明确叫我的消息，明确叫我照常处理；要将接话人设为我，@我 说「你负责接话」，或在 Dutydeck Web 的群设置里指定（我负责的范围不变）'
        : '**接话人**：未指定。读不到完整的群成员名单，按多机器人群处理，没 @ 的消息我先不接；要我接，@我 说「你负责接话」，或在 Dutydeck Web 的群设置里指定；也可以给机器人开通读取群成员的权限');
    } else if (bots > 1) {
      if (hasActiveScope) {
        lines.push(`**接话人**：未指定。本群有 ${bots} 个机器人；我仍按负责范围判断未明确叫我的消息，明确叫我照常处理；要将接话人设为我，@我 说「你负责接话」，或在 Dutydeck Web 的群设置里指定（我负责的范围不变）`);
      } else {
        lines.push(`**接话人**：未指定。本群有 ${bots} 个机器人，没 @ 的消息我先不接；要我接，@我 说「你负责接话」，或在 Dutydeck Web 的群设置里指定`);
      }
    }
    lines.push(...this.calls.scenarios.statusLines({ appId: scope.appId, ...(config?.workspace ? { workspace: config.workspace } : {}) }, duty, decisionsToday));
    return lines;
  }
}
