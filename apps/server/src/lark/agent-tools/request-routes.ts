import { toolNeeds } from '../../agent-host/tool-table.js';
import { registerToolFamily } from '../../agent-host/routes.js';
import { agentSettingsRequestSchema } from './settings.js';
/**
 * 飞书会话里的 Agent 替这一轮发起人办事，用户说人话就行，不用记命令：
 * - 定时任务（schedule request）：计划建好先停用，宿主在原话题发确认卡，用户点「启用」才开始。计划、执行身份、权限与回报位置
 *   都和用户在这里发 /schedule 相同。
 * - 其他 / 命令（command）：交给这个机器人的消息处理器，按用户在原话题自己发这条命令处理（见 lark/agent-tools/command.ts）。
 * - dutydeck agent 的查看类（views）和写入类（actions）：参数换成同一条 / 命令交给消息处理器，查看类的结果交回给 Agent，不发卡。
 * 都只能在正在执行的这一轮、以这一轮发起人的身份做；定时或自动续作触发的一轮仅能请求停用自身周期计划。必须使用宿主在本轮提供的任务尝试凭证。
 */
import { runAgentScheduleRequest } from './schedule-request.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RuntimeError, resolveScheduleDeadline, scheduleIdentityRules, scheduleTransferInputSchema, type PublicSessionSchedule } from '@dutydeck/shared';
import { visibleSchedules } from '../cards/schedule-command.js';
import { resolveActorTurn } from '../../agent-host/turn-authority.js';
import type { LarkAgentToolsService } from './tools.js';
import { AgentCommandParamError, agentCommandUnavailable, agentActionCommand, larkAgentViews, type LarkAgentViewName } from './command.js';
import type { SessionAutomationService } from '../../automation/session-automation.js';


/** 拦截 Hook 提交的待确认操作；类别由服务端按当前规则判断，这里不接受自报。 */
const operationSchema = z.object({ kind: z.enum(['command', 'tool']), name: z.string().max(300), text: z.string().max(64_000), cwd: z.string().max(4096),
  description: z.string().transform(value => value.replace(/\s+/g, ' ').trim().slice(0, 200)).optional(), useId: z.string().max(200).optional() }).strict();
const commandSchema = z.object({ command: z.string().trim().min(1).max(4000) }).strict();

export interface AgentRequestToolsOptions {
  runtime: { getActiveTaskContext(sessionId: string): { taskId: string; actorId?: string; attemptId?: string } | undefined };
  activeRiskApproval?(sessionId: string, taskId: string, attempt: string): Promise<boolean>;
  /** 定时或自动续作触发的一轮不能再代办，免得每次到点又建一个计划、又发一条命令。 */
  automatedTask(taskId: string): boolean;
  waitForListener?(appId: string): boolean | Promise<boolean>;
  tools: Pick<LarkAgentToolsService, 'requestContext' | 'capabilities' | 'commands'>;
  automation: Pick<SessionAutomationService, 'requestSchedule'> & Partial<Pick<SessionAutomationService, 'requestScheduleStop' | 'listBySession' | 'listGroupSchedules' | 'proposeTransfer' | 'updateSchedule'>>;
  /** 回报位置定为这一轮请求的那条消息，和用户在那里发 /schedule 一样。 */
  prepareDelivery(sessionId: string, taskId: string, scheduleId: string): Promise<void>;
  /** 把确认卡发到计划的回报位置；同一计划重复调用只发一张。 */
  sendConfirmation(schedule: PublicSessionSchedule): Promise<void>;
  /** 归属转移的双方确认卡。 */
  sendTransfer?(schedule: PublicSessionSchedule): Promise<void>;
}

async function visibleSchedule(automation: AgentRequestToolsOptions['automation'], sessionId: string, actorId: string, id: string) {
  const { listBySession } = automation;
  if (!listBySession) throw new RuntimeError('SESSION_AUTOMATION_UNAVAILABLE', '当前实例不支持更新计划。', 503);
  const current = (await visibleSchedules({ listBySession: listBySession.bind(automation), listGroupSchedules: automation.listGroupSchedules?.bind(automation) }, sessionId, actorId)).find(item => item.id === id);
  if (!current) throw new RuntimeError('SESSION_AUTOMATION_SCHEDULE_NOT_FOUND', '本事项没有这个可见的计划。', 404);
  return current;
}

export async function registerAgentRequestTools(app: FastifyInstance, options: AgentRequestToolsOptions) {
  const turnContext = async (request: FastifyRequest, allowAutomated = false) => {
    const { binding, sessionId, actorId, taskId } = await resolveActorTurn(request, 'request', options.runtime,
      options.tools.capabilities, token => options.tools.requestContext(token), allowAutomated ? undefined : options.automatedTask);
    return { appId: binding.appId, sessionId, actorId, taskId };
  };
  const requireListener = async (request: FastifyRequest, appId: string, settings = false) => {
    const ready = options.waitForListener?.(appId) ?? true;
    if (ready === true) return;
    if (!await ready) throw agentCommandUnavailable(settings);
    await turnContext(request);
  };
  registerToolFamily<{ Params: { id: string; name: string }; Querystring: { page?: string }; Body: Record<string, unknown> | undefined }>(app, [toolNeeds.humanRequest, toolNeeds.scheduledRequest], {
    riskStatus: async request => {
      const { sessionId, taskId } = await turnContext(request);
      return { approved: await options.activeRiskApproval?.(sessionId, taskId, String(request.headers['x-dutydeck-work-turn'])) === true };
    },
    'risk.request': async request => {
      const { appId, ...turn } = await turnContext(request);
      const body = z.object({ summary: z.string().trim().min(1).regex(/^[^\r\n]+$/, '请用一句话说明目的和原因'), command: z.string().min(1).refine(value => Boolean(value.trim())) }).strict().parse(request.body);
      await requireListener(request, appId);
      return options.tools.commands.riskRequest(appId, { ...turn, ...body, turnToken: String(request.headers['x-dutydeck-work-turn']) });
    },
    riskOperation: async request => {
      const { appId, ...turn } = await turnContext(request);
      const { useId, description, ...operation } = operationSchema.parse(request.body);
      await requireListener(request, appId);
      const attemptId = options.runtime.getActiveTaskContext(turn.sessionId)?.attemptId;
      return options.tools.commands.riskRequest(appId, { ...turn, turnToken: String(request.headers['x-dutydeck-work-turn']),
        command: operation.text, summary: description ?? '', operation: { ...operation, ...(useId ? { useId } : {}), attemptId } });
    },
    'schedule.stop-self': async request => {
      z.object({}).strict().parse(request.body ?? {});
      const { sessionId, taskId, actorId } = await turnContext(request, true);
      const active = options.runtime.getActiveTaskContext(sessionId);
      if (!active?.attemptId || active.taskId !== taskId || !options.automation.requestScheduleStop) throw new RuntimeError('SESSION_AUTOMATION_TASK_REVOKED', 'Only an active scheduled task may request self stop', 403);
      return options.automation.requestScheduleStop(sessionId, taskId, active.attemptId, actorId);
    },
    'command': async request => {
      const { appId, ...turn } = await turnContext(request);
      const { command } = commandSchema.parse(request.body);
      await requireListener(request, appId);
      return await options.tools.commands.run(appId, { ...turn, command });
    },
    'action': async request => {
      const { appId, ...turn } = await turnContext(request);
      const { dryRun, ...params } = request.body ?? {};
      if (dryRun !== undefined && typeof dryRun !== 'boolean') throw new AgentCommandParamError('INVALID_ARGUMENT', '--dry-run 不带值。', [{ name: '--dry-run', reason: '不带值' }]);
      const { command, members } = agentActionCommand(request.params.name, params);
      await requireListener(request, appId);
      return await options.tools.commands.run(appId, { ...turn, command, action: request.params.name, dryRun: dryRun === true, ...(members ? { members } : {}) });
    },
    'view': async request => {
      const { appId, ...turn } = await turnContext(request);
      const view = request.params.name as LarkAgentViewName;
      if (!larkAgentViews.includes(view)) throw new AgentCommandParamError('AGENT_ACTION_UNKNOWN', `没有 ${request.params.name} 这个查看命令。`, [{ name: '<命令>', reason: `可用：${larkAgentViews.join('、')}` }]);
      const page = request.query.page === undefined ? undefined : Number(request.query.page);
      if (page !== undefined && (!Number.isInteger(page) || page < 1)) throw new AgentCommandParamError('INVALID_ARGUMENT', '--page 要是从 1 开始的整数。', [{ name: '--page', reason: '要是从 1 开始的整数' }]);
      await requireListener(request, appId);
      return await options.tools.commands.view(appId, { ...turn, view, ...(page !== undefined ? { page } : {}) });
    },
    'settings.show': async request => {
      const { appId, ...turn } = await turnContext(request);
      await requireListener(request, appId, true);
      return options.tools.commands.settings(appId, { ...turn, action: 'show' });
    },
    'settings.set': async request => {
      const { appId, ...turn } = await turnContext(request);
      const body = agentSettingsRequestSchema.parse(request.body);
      await requireListener(request, appId, true);
      return options.tools.commands.settings(appId, { ...turn, action: 'set', ...body });
    },
    'schedule.update': async request => {
      const { sessionId, actorId } = await turnContext(request);
      const body = z.object({ prompt: z.string().trim().min(1).optional(), name: z.string().trim().min(1).optional(),
        every: z.number().int().positive().optional(), cron: z.string().min(1).optional(), at: z.string().min(1).optional(),
        mode: z.enum(['session', 'fresh']).optional(), until: z.string().trim().min(1).max(2_000).optional(), deadline: z.string().trim().min(1).optional(),
        dryRun: z.boolean().optional() }).strict().parse(request.body);
      if ([body.every, body.cron, body.at].filter(value => value !== undefined).length > 1) throw new RuntimeError('SCHEDULE_REQUEST_INVALID', '--every、--cron、--at 只选一个。', 400);
      if (!options.automation.listBySession || !options.automation.updateSchedule) throw new RuntimeError('SESSION_AUTOMATION_UNAVAILABLE', '当前实例不支持更新计划。', 503);
      const current = await visibleSchedule(options.automation, sessionId, actorId, request.params.id);
      const { every, cron, at, dryRun, until, deadline, ...rest } = body;
      let deadlineAt: string | undefined;
      if (deadline !== undefined) {
        // 与新建一致按北京时间解释，不随计划时区变化；错误提示也写的是北京时间。
        try { deadlineAt = resolveScheduleDeadline(deadline, 'Asia/Shanghai'); }
        catch { throw new AgentCommandParamError('INVALID_ARGUMENT', '--deadline 要写北京时间 YYYY-MM-DDTHH:mm。', [{ name: '--deadline', reason: '格式 YYYY-MM-DDTHH:mm' }]); }
      }
      const fields = { ...rest, ...(until !== undefined ? { completionCondition: until } : {}), ...(deadlineAt ? { deadlineAt } : {}) };
      const trigger = every !== undefined ? { kind: 'interval' as const, everySeconds: every * 60, anchorAt: new Date().toISOString() }
        : cron !== undefined ? { kind: 'cron' as const, expression: cron } : at !== undefined ? { kind: 'at' as const, localDateTime: at } : undefined;
      if (!trigger && Object.values(fields).every(value => value === undefined)) throw new RuntimeError('SCHEDULE_REQUEST_INVALID', '请提供要修改的时间或内容。', 400);
      const patch = { ...fields, ...(trigger ? { trigger } : {}), expectedRevision: current.revision, enabled: false };
      if (dryRun) return { dryRun: true, scheduleId: current.id, needsConfirmation: true, effect: '更新原计划并暂停，用户确认启用后执行。' };
      const schedule = await options.automation.updateSchedule(current.sessionId, current.id, patch, actorId);
      await options.sendConfirmation(schedule);
      return { scheduleId: schedule.id, updated: true, pendingConfirmation: true, message: '已更新原计划并发确认卡，用户确认启用后执行。' };
    },
    'schedule.transfer': async request => {
      const { sessionId, actorId } = await turnContext(request);
      const body = z.object({ to: z.enum(['group', 'personal']), person: z.string().trim().min(1).optional(), runAs: z.enum(scheduleIdentityRules).optional() }).strict().parse(request.body);
      if (body.to === 'personal' && body.runAs) throw new AgentCommandParamError('INVALID_ARGUMENT', '--run-as 只能用在转给本群时。', [{ name: '--run-as', reason: '只能和 --to group 一起用' }]);
      if (!options.automation.proposeTransfer || !options.sendTransfer) throw new RuntimeError('SESSION_AUTOMATION_UNAVAILABLE', '当前实例不支持转移计划。', 503);
      const current = await visibleSchedule(options.automation, sessionId, actorId, request.params.id);
      const schedule = await options.automation.proposeTransfer(current.sessionId, current.id, scheduleTransferInputSchema.parse(body.to === 'group'
        ? { to: 'group', ...(body.person ? { responsibleId: body.person } : {}), ...(body.runAs ? { identityRule: body.runAs } : {}) } : { to: 'personal', ...(body.person ? { ownerId: body.person } : {}) }), actorId);
      await options.sendTransfer(schedule);
      return { scheduleId: schedule.id, pendingConfirmation: true, message: '已发转移确认卡，交出方和接手方都点确认后才生效；在那之前计划照原样运行。' };
    },
    'schedule.create': async request => {
      const { sessionId, taskId, actorId } = await turnContext(request);
      return runAgentScheduleRequest({ automation: options.automation,
        prepareDelivery: id => options.prepareDelivery(sessionId, taskId, id), sendConfirmation: options.sendConfirmation
      }, { sessionId, requestId: taskId, actorId }, request.body);
    }
  });
}
