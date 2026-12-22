import { createHash } from 'node:crypto';
import { z } from 'zod';
import { RuntimeError, createSessionScheduleInputSchema, describeScheduleTrigger, localDateTimeIn, parseWaitDuration, previewSessionSchedule, resolveScheduleDeadline, scheduleIdentityRules, scheduleWaitInputSchema,
  type PublicSessionSchedule, type ScheduleWaitInput } from '@dutydeck/shared';
import { AgentCommandParamError, agentParamIssues } from './command.js';
import type { SessionAutomationService } from '../../automation/session-automation.js';

const waitKinds = ['reply', 'session', 'task', 'ci', 'pr', 'lark-task'] as const;
const waitTargets = { reply: 'messageId', session: 'sessionId', task: 'taskId', ci: undefined, pr: 'pullRequest', 'lark-task': 'taskGuid' } as const;

const requestSchema = z.object({
  additional: z.boolean().optional(),
  prompt: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
  every: z.number().int().min(1).max(525_600).optional(),
  cron: z.string().trim().min(1).optional(),
  at: z.string().trim().min(1).optional(),
  /** fresh：每次在新会话里执行，不带本对话历史；session：接着本对话做。不填时新建的循环计划用 fresh，一次性（--at）沿用本对话；更新同名计划时不改它的模式。 */
  mode: z.enum(['session', 'fresh']).optional(),
  /** 「一直跟进直到…」的完成条件，和截止的北京时间。 */
  until: z.string().trim().min(1).max(2_000).optional(),
  deadline: z.string().trim().min(1).optional(),
  /** 等一件事发生再继续；和 --every/--cron/--at 互斥，必须给最长等待时间。 */
  wait: z.enum(waitKinds).optional(),
  target: z.string().trim().min(1).optional(),
  from: z.string().trim().min(1).optional(),
  workflow: z.string().trim().min(1).optional(),
  result: z.enum(['any', 'success', 'failed', 'merged', 'closed']).optional(),
  maxWait: z.string().trim().min(1).optional(),
  onTimeout: z.enum(['wake', 'notify']).optional(),
  repeat: z.boolean().optional(),
  maxFires: z.number().int().optional(),
  /** 归本群所有。 */
  group: z.boolean().optional(),
  responsible: z.string().trim().min(1).optional(),
  runAs: z.enum(scheduleIdentityRules).optional(),
  dryRun: z.boolean().optional()
}).strict().superRefine((input, context) => {
  const issue = (path: string, message: string) => context.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  if ([input.every, input.cron, input.at].filter(value => value !== undefined).length !== (input.wait ? 0 : 1)) issue('trigger', input.wait ? '等事件发生时不能再写 --every、--cron 或 --at，最长等多久用 --max-wait' : '--every、--cron、--at 只选一个');
  if (input.wait && (!input.maxWait || !parseWaitDuration(input.maxWait))) issue('maxWait', '必填，写最长等多久，例如 90m、8h、3d，不超过 30 天');
  if (!input.wait) for (const key of ['target', 'from', 'workflow', 'result', 'maxWait', 'onTimeout', 'repeat', 'maxFires'] as const) if (input[key] !== undefined) issue(key, '只能和 --wait 一起用');
  if (!input.group) for (const key of ['responsible', 'runAs'] as const) if (input[key] !== undefined) issue(key, '只能和 --group 一起用');
});
const scheduleParam = (key: string) => key === 'trigger' ? '--every/--cron/--at' : `--${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;

/** 命令参数换成等待条件；这一种等待用不上的参数直接拒绝，不静默忽略。 */
function waitInput(body: z.infer<typeof requestSchema>): ScheduleWaitInput | undefined {
  if (!body.wait) return undefined;
  const reject = (name: string, reason: string) => new AgentCommandParamError('INVALID_ARGUMENT', `${name}：${reason}`, [{ name, reason }], '运行 dutydeck agent schedule create --help 看用法。');
  const allowed = { reply: ['target', 'from'], session: ['target'], task: ['target'], ci: ['workflow', 'result'], pr: ['target', 'result'], 'lark-task': ['target'] }[body.wait];
  for (const key of ['target', 'from', 'workflow', 'result'] as const) if (body[key] !== undefined && !allowed.includes(key)) throw reject(scheduleParam(key), `不能用在 --wait ${body.wait} 上`);
  if (['session', 'task', 'lark-task'].includes(body.wait) && !body.target) throw reject('--target', '必填，写要等的会话、任务或飞书任务的编号');
  const targetKey = waitTargets[body.wait];
  const parsed = scheduleWaitInputSchema.safeParse({
    kind: { reply: 'reply', session: 'session_end', task: 'task_end', ci: 'ci', pr: 'pull_request', 'lark-task': 'lark_task' }[body.wait],
    ...(targetKey && body.target ? { [targetKey]: body.target } : {}), ...(body.from ? { fromOpenId: body.from } : {}), ...(body.workflow ? { workflow: body.workflow } : {}),
    ...(body.result ? body.wait === 'pr' ? { state: body.result } : { result: body.result } : {}),
    ...(body.onTimeout ? { onTimeout: body.onTimeout } : {}), ...(body.repeat ? { repeat: true } : {}), ...(body.maxFires !== undefined ? { maxFires: body.maxFires } : {})
  });
  if (parsed.success) return parsed.data;
  const names: Record<string, string> = { ...(targetKey ? { [targetKey]: '--target' } : {}), fromOpenId: '--from', state: '--result' };
  const params = agentParamIssues(parsed.error, key => names[key] ?? scheduleParam(key));
  throw new AgentCommandParamError('INVALID_ARGUMENT', params.map(param => `${param.name}：${param.reason}`).join('；'), params, '运行 dutydeck agent schedule create --help 看用法。');
}

export function parseAgentScheduleRequest(raw: unknown) {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) {
    const params = agentParamIssues(parsed.error, scheduleParam);
    throw new AgentCommandParamError('INVALID_ARGUMENT', params.map(param => `${param.name}：${param.reason}`).join('；'), params, '运行 dutydeck agent schedule create --help 看用法。');
  }
  const { dryRun, ...body } = parsed.data;
  const wait = waitInput(body);
  // 等待就是一次性的计划：触发时间是最长等待时间，等到了就提前触发。
  const trigger = wait ? { kind: 'at' as const, localDateTime: localDateTimeIn(new Date(Date.now() + parseWaitDuration(body.maxWait!)! * 1_000), 'Asia/Shanghai') }
    : body.every !== undefined ? { kind: 'interval' as const, everySeconds: body.every * 60, anchorAt: new Date().toISOString() }
    : body.cron !== undefined ? { kind: 'cron' as const, expression: body.cron } : { kind: 'at' as const, localDateTime: body.at! };
  const invalid = (param: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return new AgentCommandParamError('SCHEDULE_REQUEST_INVALID', message, [{ name: param, reason: message }]);
  };
  let deadlineAt: string | undefined;
  try { deadlineAt = body.deadline ? resolveScheduleDeadline(body.deadline, 'Asia/Shanghai') : undefined; }
  catch (error) { throw invalid('--deadline', error); }
  let input: ReturnType<typeof createSessionScheduleInputSchema.parse>;
  let next: ReturnType<typeof previewSessionSchedule>;
  try {
    input = createSessionScheduleInputSchema.parse({ ...(body.additional ? { additional: true } : {}), name: body.name ?? body.prompt.slice(0, 100), prompt: body.prompt, trigger,
      timezone: 'Asia/Shanghai', dstPolicy: { gap: 'skip', overlap: 'first' }, condition: { kind: 'always' }, ...(body.mode ? { mode: body.mode } : {}),
      ...(body.until ? { completionCondition: body.until } : {}), ...(deadlineAt ? { deadlineAt } : {}), ...(wait ? { wait } : {}),
      ...(body.group ? { ownership: { scope: 'group', ...(body.responsible ? { responsibleId: body.responsible } : {}), ...(body.runAs ? { identityRule: body.runAs } : {}) } } : {}) });
    next = previewSessionSchedule({ id: 'preview', ...input }, new Date());
    if (!next) throw new Error('这个时间规则之后不会再触发（一次性时间已过或落在夏令时跳过的时段，或 cron 永远不匹配），请换一个时间');
  }
  catch (error) { throw invalid(scheduleParam(body.every !== undefined ? 'every' : body.cron !== undefined ? 'cron' : 'at'), error); }
  return { body, dryRun, input, next };
}

export interface LarkScheduleMessageOrigin { appId: string; chatId: string; messageId: string; replyInThread: boolean }
export interface LarkScheduleRequests {
  prepareDelivery(sessionId: string, origin: LarkScheduleMessageOrigin, scheduleId: string): Promise<void>;
  sendConfirmation(schedule: PublicSessionSchedule, notice?: string, requestId?: string): Promise<void>;
}

export async function runAgentScheduleRequest(options: {
  automation: Pick<SessionAutomationService, 'requestSchedule'> & Partial<Pick<SessionAutomationService, 'listBySession'>>;
  prepareDelivery(scheduleId: string): Promise<void>;
  sendConfirmation(schedule: PublicSessionSchedule, notice?: string, requestId?: string): Promise<void>;
}, origin: { sessionId: string; requestId: string; actorId: string }, raw: unknown) {
  const { sessionId, requestId, actorId } = origin;
  const { body, dryRun, input, next } = parseAgentScheduleRequest(raw);
  const newMode = body.mode === undefined && input.trigger.kind !== 'at' ? 'fresh' as const : undefined;
  if (dryRun && options.automation.listBySession && input.trigger.kind !== 'at' && !input.additional) {
    const active = (await options.automation.listBySession(sessionId, actorId)).schedules.filter(schedule => schedule.enabled && schedule.trigger.kind !== 'at');
    if (active.length) throw new RuntimeError('MATTER_SCHEDULE_EXISTS', `本事项已有生效的循环计划：${active.map(schedule => `${schedule.name}（${schedule.id}）`).join('、')}。修改请用 schedule update <编号>；确需再建请加 --additional。`, 409);
  }
  if (dryRun && input.wait) return { dryRun: true, needsConfirmation: true, schedule: { name: input.name, prompt: input.prompt, wait: input.wait, timezone: input.timezone, ...(next ? { waitUntil: next.localLabel } : {}), ...(input.ownership ? { ownership: input.ownership } : {}) },
    effect: '在本轮请求消息下发确认卡；用户点「确认启用」后开始等，等到了在本对话里接着做，到最长等待时间仍没等到则按设置说明。预演不核对要等的对象是否存在。' };
  if (dryRun) return { dryRun: true, needsConfirmation: true, schedule: { name: input.name, prompt: input.prompt, when: describeScheduleTrigger(input.trigger, input.timezone), timezone: input.timezone, ...(next ? { nextRunAt: next.localLabel } : {}) },
    confirmCard: { title: '定时任务', body: `**做什么**：${input.prompt}\n**什么时候**：${describeScheduleTrigger(input.trigger, input.timezone)}\n${input.completionCondition ? `**直到**：${input.completionCondition}\n` : ''}${input.deadlineAt ? `**截止**：${new Date(input.deadlineAt).toLocaleString('zh-CN', { timeZone: input.timezone, hour12: false })}\n` : ''}点「启用」后开始，不点不会执行。` },
    effect: `在本轮请求消息下发启用卡；计划先建成停用状态，用户点「启用」后才开始，结果发回当前对话。修改已有计划请用 schedule update <编号>；生效循环计划不会被创建请求改动，已停用同名计划保留兼容更新。${(input.mode ?? newMode) === 'fresh' ? '每次在新会话里执行，不带本对话历史。' : ''}` };
  // 同一条消息里同样的请求重试时拿回同一个计划，不会再建一个、再发一张卡；已停用同名计划保留兼容更新。
  const { schedule, updated } = await options.automation.requestSchedule(sessionId, input, actorId, {
    key: `agent-request:${createHash('sha256').update(JSON.stringify([requestId, body])).digest('hex')}`, newMode,
    prepareDelivery: id => options.prepareDelivery(id)
  });
  const unchanged = updated !== undefined && !updated.changed;
  if (unchanged && schedule.enabled) {
    return { pendingConfirmation: false, updated: false, scheduleId: schedule.id, message: '本对话已有同名定时任务，设置相同且仍在启用，没有改动。' };
  }
  if (schedule.enabled) return { pendingConfirmation: false, scheduleId: schedule.id, message: '用户已经启用了这个定时任务。' };
  const notice = !updated ? undefined
    : updated.changed ? `已更新本对话里同名的现有任务「${schedule.name}」，没有新建。${updated.wasEnabled ? '原任务已暂停，' : ''}点「确认启用」后按下面的设置执行。`
      : `本对话已有同名任务「${schedule.name}」，设置相同，尚未启用，没有改动。点「确认启用」后开始执行。`;
  // 命中同名计划时卡片按请求去重：没有改动时修订号不变，只按修订去重会吞掉这次请求的卡；同一请求重试仍只发一张。
  try { await options.sendConfirmation(schedule, notice, updated ? requestId : undefined); }
  catch (error) {
    return { saved: true, pendingConfirmation: true, scheduleId: schedule.id, confirmationDelivery: 'failed' as const,
      warning: { code: 'SCHEDULE_CONFIRMATION_DELIVERY_FAILED', message: error instanceof Error ? error.message : String(error) },
      message: `计划已保存但确认卡未送达，当前停用，不会执行。可在本轮用相同参数重试补发确认卡，不要修改参数重复创建；也可告诉用户在当前对话发送 /schedule enable ${schedule.id} 手动启用。` };
  }
  if (unchanged) return { pendingConfirmation: true, updated: false, scheduleId: schedule.id, message: '本对话已有同名定时任务，设置相同但尚未启用，没有改动；已重新发确认卡，用户点「启用」后才开始。只回一句已重新发卡，不要说已更新或新建了任务，也不要让用户发命令。' };
  if (updated) return { pendingConfirmation: true, updated: true, scheduleId: schedule.id, message: '已更新同名的现有任务并发确认卡，用户点「启用」后按新设置执行。只回一句已更新现有任务并发卡，不要说新建了任务，也不要让用户发命令。' };
  if (schedule.wait) return { pendingConfirmation: true, scheduleId: schedule.id, waitingFor: schedule.wait.description, until: schedule.wait.until, message: '已发确认卡，用户点「确认启用」后开始等，等到了会在本对话里唤醒你接着做。只回一句已发卡和在等什么，然后结束本轮，不要自己轮询或后台等待。' };
  return { pendingConfirmation: true, scheduleId: schedule.id, message: '已发确认卡，用户点「启用」后才开始。只回一句已发卡，不要说已设置，也不要让用户发命令。' };
}
