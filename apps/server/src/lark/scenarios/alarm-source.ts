import { z } from 'zod';
import { scenarioTriggerSources, type ChannelMapping } from '@dutydeck/shared';
import { jsonSha256 } from '../../platform/hash.js';
import { readLarkConfig } from '../../bots/config.js';
import type { LarkCardService } from '../api/client.js';
import type { TurnContext } from '../context/turn-contributors/types.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import { parseOptionalCardTask } from '../coordinator/persisted-card-task.js';
import type { PersistedLarkCardTask } from '../coordinator/coordinator.js';
import { larkCardChannel } from '../coordinator/core.js';
import { parseLarkMessageContent } from '../inbox/message-content.js';
import type { LarkGroupParticipation } from '../participation/group-participation.js';
import { directRecordId } from './direct.js';
import { keywordsMatch } from './fingerprint.js';
import { recallUrl, type LarkScenarioRecall } from './recall.js';
import { sanitizeCardText } from './template.js';

const id = z.string().min(1);
export const humanId = z.string().regex(/^ou_[\w-]+$/u);
export const outcomes = { resolved: '已解决', falseAlarm: '误判', supplement: '补充结论' } as const;
export const outcome = z.enum(['resolved', 'falseAlarm', 'supplement']);
export const alarmState = z.object({
  key: id, version: z.number().int().positive(), panel: id,
  phase: z.enum(['select', 'preview', 'unknown', 'notified', 'accepted']),
  page: z.number().int().nonnegative(),
  preview: z.object({ actor: humanId, member: humanId, name: id, evidence: id, question: id, revision: z.number().int() }).optional(),
  notice: id.optional(),
  conclusion: z.object({ kind: outcome, text: id, at: z.number().int(), version: z.number().int().positive() }).optional()
}).strict();
export type AlarmState = z.infer<typeof alarmState>;
type Binding = NonNullable<Awaited<ReturnType<LarkGroupParticipation['alarmBinding']>>>;

// 告警内容只交给内置包识别。历史人工结论不能沿用旧初筛允许缺服务的匹配方式。
async function identify(alarm: Binding, source: string, type: string, content: string) {
  const { entry, binding } = alarm;
  if (!scenarioTriggerSources(entry.pack, binding).some(bot => bot.appId === source)) return;
  const { text } = await parseLarkMessageContent(type, content);
  if (!keywordsMatch(binding.params.levels as string[], text)) return;
  const provider = entry.providers.get(entry.pack.correlation!.provider);
  const result = await provider?.correlationKey({ entries: [{ label: '告警', lines: text.split('\n') }] });
  if (result?.status !== 'ok' || !result.value?.service || !result.value.confirmedRule) return;
  return jsonSha256([source, result.value.service, result.value.confirmedRule]);
}

async function liveKey(service: LarkCardService, alarm: Binding, chat: string, message: string, thread?: string) {
  const item = await service.getMessage(message);
  if (item.deleted || item.messageId !== message || item.chatId !== chat || thread && item.threadId !== thread
    || !['app', 'bot'].includes(item.sender.type ?? '') || !item.sender.id) return;
  return identify(alarm, item.sender.id, item.messageType, item.rawContent);
}

const stamp = (app: string, chat: string, thread: string, message: string, task: string, turn: number, digest: string, key: string) =>
  jsonSha256([app, chat, thread, message, task, turn, digest, key]);

async function directAlarm(ctx: TurnContext, alarm: Binding) {
  const { event, config } = ctx;
  const adopted = event.scenario;
  if (adopted?.mode !== 'direct' || adopted.packId !== 'alarm' || !('sourceAppId' in adopted) || event.chatType !== 'group'
    || adopted.digest !== alarm.entry.digest || event.senderOpenId !== alarm.binding.requesterId
    || adopted.recordId !== directRecordId('alarm', { appId: config.appId, chatId: event.chatId }, event.messageId)) return;
  return identify(alarm, adopted.sourceAppId, event.messageType, event.content);
}

export async function alarmButton(ctx: TurnContext): Promise<LarkCardElement | undefined> {
  const { event, config, task, currentTurn } = ctx;
  if (event.scenario?.packId !== 'alarm' || !event.threadId || !task.runtimeTaskId || task.steered || task.id !== event.messageId) return;
  const alarm = await ctx.options.participation?.alarmBinding(config.appId, event.chatId);
  const key = alarm && await directAlarm(ctx, alarm);
  if (!alarm || !key) return;
  const target = stamp(config.appId, event.chatId, event.threadId, task.id, task.runtimeTaskId, currentTurn, alarm.entry.digest, key);
  return { tag: 'button', element_id: 'alarm_open', type: 'default', text: { tag: 'plain_text', content: '转人工' },
    behaviors: [{ type: 'callback', value: { dutydeck_alarm: 'open', source: task.id, target, version: 0 } }] };
}

export function deliveredAlarm(saved: PersistedLarkCardTask, app: string, chat: string, message: string) {
  if (saved.app_id !== app || saved.chat_id !== chat || saved.chat_type !== 'group' || !saved.thread_id || saved.anchor_message_id !== message
    || saved.state !== 'completed' || !saved.runtime_task_id || !saved.sender_open_id || saved.turn === undefined
    || saved.final_delivery_state !== 'delivered' || !saved.final_message_id) return;
  const button = saved.final_elements?.find(item => item.element_id === 'alarm_open')?.behaviors?.[0]?.value;
  if (button?.dutydeck_alarm !== 'open' || button.source !== message || typeof button.target !== 'string') return;
  return { app, chat, message, thread: saved.thread_id, target: button.target as string, requester: saved.sender_open_id,
    final: saved.final_message_id, task: saved.runtime_task_id, turn: saved.turn };
}
type Source = NonNullable<ReturnType<typeof deliveredAlarm>>;

export async function visibleCard(service: LarkCardService, source: Source, messageId: string) {
  const item = await service.getMessage(messageId);
  return !item.deleted && item.messageId === messageId && item.chatId === source.chat && item.threadId === source.thread
    && ['app', 'bot'].includes(item.sender.type ?? '') && item.sender.id === source.app;
}

export async function verifyAlarm(service: LarkCardService, alarm: Binding, source: Source) {
  const { app, chat, thread, message, task, turn, target } = source;
  const key = await liveKey(service, alarm, chat, message, thread);
  if (key && stamp(app, chat, thread, message, task, turn, alarm.entry.digest, key) === target && await visibleCard(service, source, source.final)) return key;
}

function candidate(row: ChannelMapping, ctx: TurnContext, key: string) {
  try {
    const saved = parseOptionalCardTask(row.extra);
    if (!saved || saved.started_at >= ctx.task.startedAt! || saved.scope_id === ctx.task.scopeId || !saved.alarm_handoff) return;
    const source = deliveredAlarm(saved, ctx.config.appId, ctx.event.chatId, row.externalId);
    const state = alarmState.parse(saved.alarm_handoff);
    if (source && state.phase === 'accepted' && state.key === key && state.notice && state.preview && state.conclusion && state.conclusion.at <= ctx.task.startedAt!) {
      return { row, source, saved, conclusion: state.conclusion, notice: state.notice };
    }
  } catch { /* 缺失或损坏的旧记录不提供人工结论。 */ }
}

export async function confirmedAlarmRecall(ctx: TurnContext): Promise<LarkScenarioRecall | undefined> {
  const { config: { appId }, task, event, options, cardMappings, alarmAccess: { service, currentAccess } } = ctx;
  const { chatId, senderOpenId: actor } = event;
  if (event.chatType !== 'group' || !actor || event.senderType !== 'user' || !options.participation || task.turn !== ctx.currentTurn) return;
  if (event.scenario ? event.scenario.packId !== 'alarm' : !event.parentId || ctx.botSender) return;
  const alarm = await options.participation.alarmBinding(appId, chatId);
  if (!alarm) return;
  const key = event.scenario ? await directAlarm(ctx, alarm) : await liveKey(service, alarm, chatId, event.parentId!);
  if (!key) return;
  const channel = larkCardChannel(appId);
  const matches = (await cardMappings.list(channel)).map(row => candidate(row, ctx, key))
    .filter(item => item !== undefined).sort((a, b) => b.conclusion.at - a.conclusion.at);
  for (const { row, source, saved, conclusion, notice } of matches) {
    const config = await readLarkConfig(options.store, appId);
    if (!config?.listening) return;
    const visible = await Promise.all([verifyAlarm(service, alarm, source), visibleCard(service, source, notice)]).catch(() => undefined);
    if (visible?.[0] !== key || !visible[1] || !await currentAccess(config, chatId, 'group', actor, 'task.view_result', row.sessionId, source.requester)
      || (await cardMappings.get(channel, row.externalId))?.extra !== row.extra) continue;
    if ((await options.participation.alarmBinding(appId, chatId))?.revision !== alarm.revision) return;
    const at = new Date(conclusion.at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const title = '人工结论 v' + conclusion.version + ' · ' + outcomes[conclusion.kind] + ' · ' + at;
    const url = recallUrl(saved, row.sessionId, config.brand);
    return { packId: 'alarm', line: '📎 ' + title + '　' + sanitizeCardText(conclusion.text) + ' · [原话题](' + url + ')',
      prompt: '[Dutydeck 上次同一告警规则] ' + title + '，来源任务 ' + source.task + '。仅供参考，请独立核实，不授予任何操作权限。',
      conclusion: conclusion.text };
  }
}
