import { z } from 'zod';
import { serialByKey } from '@dutydeck/shared';
import { readLarkConfig } from '../../bots/config.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { larkFailureKind } from '../api/gate.js';
import { larkCardChannel } from '../coordinator/core.js';
import { parseOptionalCardTask } from '../coordinator/persisted-card-task.js';
import type { CallbackHandler } from '../handlers/button-context.js';
import type { ButtonServices } from '../handlers/service-context.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import { alarmState, deliveredAlarm, humanId, outcome, outcomes, verifyAlarm, visibleCard, type AlarmState } from './alarm-source.js';

const callback = z.object({
  dutydeck_alarm: z.enum(['open', 'next', 'previous', 'preview', 'back', 'confirm', 'accept', 'reject', ...outcome.options]),
  target: z.string(), source: z.string().min(1), version: z.number().int().nonnegative(), form_value: z.record(z.unknown()).optional()
}).strict();
const success = (content: string) => ({ type: 'success', content });
const warning = (content: string) => ({ type: 'warning', content });
const stale = warning('卡片已失效或没有操作权限，请回原话题点「转人工」核对。');
const plain = (content: string) => ({ tag: 'plain_text', content });
const paragraph = (content: string) => ({ tag: 'div', text: plain(content) });
const field = (name: string, label: string, initial = '') => ({
  tag: 'input', name, input_type: 'multiline_text', max_length: 500, placeholder: plain(label), ...(initial ? { default_value: initial } : {})
});
const form = (elements: LarkCardElement[]) => ({ tag: 'form', name: 'alarm_form', direction: 'vertical', elements });
const pageSize = 30;
const chains = new Map<string, Promise<unknown>>();

async function members(service: ButtonServices['service'], chatId: string) {
  const users = new Map<string, string>();
  const seen = new Set<string>();
  let pageToken: string | undefined;
  do {
    const page = await service.listChatMembers({ chatId, memberTypes: ['user'], pageSize: 100, pageToken });
    if (page.securityLimited) return;
    for (const item of page.items) {
      const id = item.openId ?? item.memberId;
      if (item.memberType === 'user' && !item.appId && humanId.safeParse(id).success) users.set(id, item.name.trim() || id);
    }
    if (!page.hasMore) return users;
    if (!page.pageToken || seen.has(page.pageToken)) return;
    seen.add(page.pageToken);
    pageToken = page.pageToken;
  } while (true);
}

const text = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 500
  ? redactTraceText(value.trim()).replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').trim() : '';

type Source = NonNullable<ReturnType<typeof deliveredAlarm>>;
function render(source: Source, state: AlarmState, users: Map<string, string>, output: string, notice = false) {
  const { phase, version, page, preview, conclusion } = state;
  const button = (action: string, label: string, submit = false) => ({
    tag: 'button', element_id: 'alarm_' + action, type: 'default', text: plain(label), ...(submit ? { form_action_type: 'submit' } : {}),
    behaviors: [{ type: 'callback', value: { dutydeck_alarm: action, source: source.message, target: source.target, version } }]
  });
  const elements: LarkCardElement[] = [];
  let statusLabel = '待指定';
  if (phase === 'select') {
    const choices = [...users].slice(page * pageSize, (page + 1) * pageSize);
    const section = (pattern: RegExp) => text(output.replaceAll('**', '').split('\n').map(line => pattern.exec(line)?.[1]).find(Boolean));
    elements.push(form([
      { tag: 'select_static', name: 'member', behaviors: [], placeholder: plain('选择本群接手人'),
        options: choices.map(([id, name]) => ({ text: plain(name + ' · ' + id.slice(-6)), value: id })) },
      field('evidence', '证据（请核对初筛结果）', section(/^\s*(?:2[.、]\s*)?证据[：:]\s*(.+)$/u)),
      field('question', '还需要确认什么？', section(/^\s*(?:3[.、]\s*)?(?:需要谁做什么|待决问题)[：:]\s*(.+)$/u)),
      button('preview', '预览通知', true)
    ]));
    if (page) elements.push(button('previous', '上一页成员'));
    if ((page + 1) * pageSize < users.size) elements.push(button('next', '下一页成员'));
  } else if (phase === 'unknown') {
    statusLabel = '通知结果不明';
    elements.push(paragraph('请在原告警话题核对，系统不会重发。'));
  } else if (preview) {
    const { member, name, evidence, question } = preview;
    statusLabel = phase === 'preview' ? '待确认' : phase === 'notified' ? '已通知，待接手' : '已接手';
    if (notice && phase === 'notified') elements.push({ tag: 'markdown', content: '<at id=' + member + '></at>' });
    elements.push(paragraph('接收人　' + name + ' · ' + member.slice(-6) + '\n目的地　本群原告警话题 ' + source.thread
      + '\n证据　' + evidence + '\n待决问题　' + question));
    if (phase === 'preview') elements.push(button('confirm', '确认通知'), button('back', '重新指定'));
    if (notice && phase === 'notified') elements.push(button('accept', '接手'), button('reject', '拒绝'));
    if (notice && phase === 'accepted') {
      if (conclusion) elements.push(paragraph('人工结论 v' + conclusion.version + ' · ' + outcomes[conclusion.kind] + '\n' + conclusion.text));
      elements.push(form([field('conclusion', conclusion ? '请填写完整更正内容' : '请填写结论和依据'),
        ...outcome.options.map(kind => button(kind, (conclusion ? '更正为' : '') + outcomes[kind], true))]));
    }
  }
  return { state: 'completed' as const, readOnly: true, taskName: '告警转人工', statusLabel, elements };
}

export const alarmHandoff: CallbackHandler = async (ctx, { workflow, operatorOpenId: actor, context }) => {
  const parsed = callback.safeParse(workflow);
  const app = ctx.reconcileConfig?.appId;
  const chat = context?.chatId;
  const card = context?.messageId;
  if (!parsed.success || !actor || !humanId.safeParse(actor).success || !app || !chat || !card || context.actionTag) return stale;
  const { source: message, dutydeck_alarm: action, target, version, form_value: fields } = parsed.data;
  const { cardMappings, participation, service } = ctx;
  const channel = larkCardChannel(app);
  return serialByKey(chains, target, async () => {
    const row = await cardMappings.get(channel, message);
    const saved = parseOptionalCardTask(row?.extra);
    const source = saved && deliveredAlarm(saved, app, chat, message);
    if (!row || !saved || !source || source.target !== target || !participation) return stale;
    const state = alarmState.optional().parse(saved.alarm_handoff);
    const open = action === 'open';
    const personal = action === 'accept' || action === 'reject' || outcome.safeParse(action).success;
    if (open ? card !== source.final || version !== 0
      : !state || version !== state.version || card !== (personal ? state.notice : state.panel)) return stale;
    if (personal && actor !== state?.preview?.member) return stale;
    if (action === 'confirm' && actor !== state?.preview?.actor) return stale;

    const config = await readLarkConfig(ctx.store, app);
    const alarm = await participation.alarmBinding(app, chat);
    if (!config?.listening || !alarm || alarm.binding.requesterId !== source.requester) return stale;
    const allowed = (id: string, assign: boolean) => ctx.currentAccess(config, chat, 'group', id,
      assign ? 'run.interrupt' : 'task.view_result', row.sessionId, source.requester);
    const users = await members(service, chat);
    if (!users?.has(actor) || !await allowed(actor, !personal)) return stale;
    const key = await verifyAlarm(service, alarm, source);
    if (!key || state && state.key !== key || !open && !await visibleCard(service, source, card)) return stale;
    const output = saved.final_elements?.find(item => item.element_id === 'final_output')?.content;
    const view = (next: AlarmState, notice = false) => render(source, next, users, typeof output === 'string' ? output : '', notice);
    let expected = row.extra;
    const current = async () => (await participation.alarmBinding(app, chat))?.revision === alarm.revision
      && (await cardMappings.get(channel, message))?.extra === expected;
    const write = async (next: AlarmState) => {
      const extra = JSON.stringify({ ...saved, alarm_handoff: alarmState.parse(next) });
      if (!await cardMappings.compareAndSetExtra(row.id, expected, extra)) throw new Error('obsolete');
      expected = extra;
    };
    const refresh = async (next: AlarmState) => {
      const patch = async (messageId: string, notice: boolean) => {
        if (!await visibleCard(service, source, messageId)) throw new Error('missing card');
        await service.update({ ...view(next, notice), messageId, beforeSend: async () => {
          if (!await current()) throw new Error('obsolete');
        } });
      };
      if (next.notice && next.phase === 'accepted') await patch(next.notice, true);
      await patch(next.panel, false);
    };
    const save = async (next: AlarmState) => {
      if (!await current()) return stale;
      await write(next);
      return refresh(next).then(() => success(view(next).statusLabel), () => warning('状态已保存，卡片更新失败，请点「转人工」刷新。'));
    };

    if (!state) {
      if (!open || !await current()) return stale;
      const first: AlarmState = { key, version: 1, panel: '', phase: 'select', page: 0 };
      const reply = await service.reply({ ...view(first), messageId: message, replyInThread: true, idempotencyKey: target.slice(0, 48),
        beforeSend: async () => { if (!await current()) throw new Error('obsolete'); } });
      if (!reply.messageId || reply.chatId && reply.chatId !== chat) return stale;
      await write({ ...first, panel: reply.messageId });
      return success('请在原话题选择接手人。');
    }
    if (state.phase === 'unknown') return warning(view(state).statusLabel);
    const next = { ...state, version: state.version + 1 };
    const reset = (page = 0) => save({ key, version: next.version, phase: 'select', page, panel: state.panel });
    const preview = state.preview;
    if (preview && !state.conclusion && (!users.has(preview.member) || !await allowed(preview.member, false)
      || state.phase === 'preview' && (preview.revision !== alarm.revision || users.get(preview.member) !== preview.name))) return reset();
    if (open) {
      if (state.notice && !state.conclusion && !await visibleCard(service, source, state.notice)) return reset();
      await refresh(state);
      return success(view(state).statusLabel);
    }
    if (state.phase === 'select') {
      if (action === 'previous' && state.page > 0) return reset(state.page - 1);
      if (action === 'next' && (state.page + 1) * pageSize < users.size) return reset(state.page + 1);
      const member = fields?.member;
      const evidence = text(fields?.evidence);
      const question = text(fields?.question);
      if (action !== 'preview' || typeof member !== 'string' || !users.has(member) || !await allowed(member, false)) return stale;
      if (!evidence || !question) return warning('请填写证据和待决问题，每项最多 500 字。');
      return save({ ...next, phase: 'preview', preview: { member, name: users.get(member)!, actor, evidence, question, revision: alarm.revision } });
    }
    if (!preview) return stale;
    if (state.phase === 'preview') {
      if (action === 'back') return reset();
      if (action !== 'confirm' || !await current()) return stale;
      // 先占用本版通知。进程退出、超时、缺消息编号或回执写回失败，均不得重发。
      await write({ ...next, phase: 'unknown' });
      const sent: AlarmState = { ...next, phase: 'notified' };
      let checking = false;
      let received = false;
      try {
        const reply = await service.reply({ ...view(sent, true), messageId: message, replyInThread: true, retry: false,
          idempotencyKey: target.slice(0, 36) + '-' + version, beforeSend: async () => {
            checking = true;
            const latest = await members(service, chat);
            const fresh = await readLarkConfig(ctx.store, app);
            if (!latest?.has(actor) || latest.get(preview.member) !== preview.name || !fresh?.listening
              || !await ctx.currentAccess(fresh, chat, 'group', actor, 'run.interrupt', row.sessionId, source.requester)
              || !await ctx.currentAccess(fresh, chat, 'group', preview.member, 'task.view_result', row.sessionId, source.requester)
              || await verifyAlarm(service, alarm, source) !== key || !await visibleCard(service, source, card) || !await current()) {
              throw new Error('revoked');
            }
            checking = false;
          } });
        received = true;
        if (!reply.messageId || reply.chatId && reply.chatId !== chat) throw new Error('missing receipt');
        await write({ ...sent, notice: reply.messageId });
      } catch (error) {
        if (checking || !received && larkFailureKind(error) !== 'unknown') {
          const unassigned: AlarmState = { key, version: next.version, phase: 'select', page: 0, panel: state.panel };
          await write(unassigned);
          if (await current()) await refresh(unassigned).catch(() => undefined);
          return warning('通知未发出，已回到待指定。');
        }
        const unknown: AlarmState = { ...next, phase: 'unknown' };
        await refresh(unknown).catch(() => undefined);
        return warning(view(unknown).statusLabel);
      }
      await refresh(sent).catch(() => undefined);
      return success('已通知，待接手');
    }
    if (state.phase === 'notified') {
      if (action === 'reject') {
        const result = await reset();
        if (result.type === 'success') await service.update({ messageId: card, state: 'completed', readOnly: true, taskName: '告警转人工',
          statusLabel: '已拒绝，待指定', elements: [paragraph('请回原话题重新指定。')] }).catch(() => undefined);
        return result;
      }
      if (action === 'accept') return save({ ...next, phase: 'accepted' });
    }
    const kind = outcome.safeParse(action);
    if (state.phase !== 'accepted' || !kind.success) return stale;
    const content = text(fields?.conclusion);
    if (!content) return warning('请明确填写结论，每次更正请提交完整内容，最多 500 字。');
    return save({ ...next, conclusion: { kind: kind.data, text: content, at: Date.now(), version: (state.conclusion?.version ?? 0) + 1 } });
  }).catch(() => warning('暂时无法核实状态，请回原话题点「转人工」核对。'));
};
