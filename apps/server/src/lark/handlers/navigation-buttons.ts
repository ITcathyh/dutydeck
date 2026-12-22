import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { larkPermissionMode, readLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../api/client.js';
import { parseLarkHelpPageValue, renderLarkCommandHelp } from '../commands/commands.js';
import { larkPluginCommandHelp } from '../commands/plugin-commands.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { filledTaskAnswers, submitTaskAnswers } from '../workflow/task-answers.js';
import type { CallbackHandler } from './button-context.js';

export const helpPage: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  const pageValue = parseLarkHelpPageValue(workflow);
  if (!pageValue) return { type: 'error', content: '无法识别帮助页码。' };
  if (!context?.messageId || !context.chatId || !operatorOpenId || !ctx.reconcileConfig) {
    return { type: 'error', content: '帮助卡片已失效，请重新发送 /help。' };
  }
  try {
    const config = await readLarkConfig(ctx.store, ctx.reconcileConfig.appId);
    if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法查看命令帮助。' };
    if (!await ctx.isOperatorAllowed(config, operatorOpenId, context.chatId)) {
      return { type: 'warning', content: '当前账号无权使用命令帮助。' };
    }
    const pluginCommands = larkPluginCommandHelp({ botAppId: config.appId, ...(config.workspace ? { cwd: config.workspace } : {}) });
    const help = renderLarkCommandHelp(ctx.larkRouteCapabilities(), { page: pageValue.page, ...(pluginCommands.length ? { pluginCommands } : {}) });
    await ctx.service.update({ messageId: context.messageId, taskId: context.messageId, taskName: help.title,
      state: 'completed', readOnly: true, permissionMode: larkPermissionMode(config), markdown: help.text, elements: help.elements });
    return { type: 'success', content: `帮助第 ${help.page}/${help.totalPages} 页。` };
  } catch (error) {
    ctx.log.warn({ error }, '翻页命令帮助失败');
    return { type: 'error', content: '翻页失败，请稍后重试或重新发送 /help。' };
  }
};

export const taskPage: CallbackHandler = async (ctx, { workflow, operatorOpenId, context }) => {
  const action = workflow.dutydeck_task_dashboard;
  const view = workflow.view ?? 'all';
  const page = workflow.page;
  const requestId = action === 'open' && typeof workflow.request_id === 'string' ? workflow.request_id : undefined;
  if (action !== 'page' && !(action === 'open' && view === 'pending' && requestId) && !(action === 'answer' && view === 'pending')
    || (view !== 'all' && view !== 'pending') || typeof page !== 'number'
    || !Number.isSafeInteger(page) || page < 1) return { type: 'error', content: '无法识别任务列表页码。' };
  if (!context?.messageId || !context.chatId || !operatorOpenId || !ctx.reconcileConfig) {
    return { type: 'error', content: '任务列表已失效，请重新发送 /tasks。' };
  }
  try {
    const { appId } = ctx.reconcileConfig;
    const { messageId } = context;
    const originKey = `lark.task_dashboard.${appId}.${messageId}`;
    const saved = await ctx.store.get(originKey);
    if (!saved) return { type: 'warning', content: '任务列表已失效，请重新发送 /tasks。' };
    const event = JSON.parse(saved) as LarkMessageEvent;
    if (event.chatId !== context.chatId || event.senderOpenId !== operatorOpenId || view === 'pending' && event.chatType !== 'p2p') {
      return { type: 'warning', content: '请发送 /tasks 查看你自己的任务列表。' };
    }
    const config = await readLarkConfig(ctx.store, appId, { readOnly: event.chatType === 'p2p' });
    if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法刷新任务列表。' };
    const submissionKey = `${appId}:${messageId}`;
    // 提交途中重绘会盖掉逐条结果，也会让同一张表单被再交一次。
    if (ctx.taskAnswerSubmissions.has(submissionKey)) return { type: 'warning', content: '上一批回答还在提交，请稍候。' };
    const refresh = (results?: string) => ctx.queuePrivateTaskDashboard(appId, messageId, async isCurrent => {
      const send = async () => {
        if (!isCurrent() || await ctx.store.get(originKey) !== saved) return;
        const currentConfig = await readLarkConfig(ctx.store, appId, { readOnly: true });
        if (!isCurrent() || !currentConfig?.listening) return;
        const elements = await ctx.taskDashboard(event, currentConfig, page, view, requestId, results);
        const beforeSend = async () => {
          if (!isCurrent() || await ctx.store.get(originKey) !== saved
            || !isDeepStrictEqual(currentConfig, await readLarkConfig(ctx.store, appId, { readOnly: true })) || !isCurrent()) {
            throw new LarkServiceError('LARK_WRITE_OBSOLETE', '任务列表已失效或有更新的刷新请求。', 409);
          }
        };
        if (!isCurrent()) return;
        await ctx.service.update({ messageId, taskId: event.messageId, taskName: '任务导航',
          state: 'completed', readOnly: true, permissionMode: larkPermissionMode(currentConfig), elements, beforeSend });
      };
      if (!results) return send();
      // 结果写到卡上（或改发一张）之后才放开这张卡，免得后来的刷新把结果顶掉。
      try { await send(); }
      catch (error) {
        // 回答已经提交，结果不能随刷新失败丢掉：另发一张。
        ctx.log.warn({ error }, '批量作答结果写回任务列表失败，改为单独回复');
        await ctx.service.reply({ messageId, taskId: event.messageId, taskName: '任务导航', state: 'completed', readOnly: true,
          permissionMode: larkPermissionMode(config), elements: [{ tag: 'markdown', content: results }],
          idempotencyKey: `task_answers_${randomUUID()}`.slice(0, 50) });
      } finally { ctx.taskAnswerSubmissions.delete(submissionKey); }
    });
    if (action === 'answer') {
      const submissions = filledTaskAnswers(workflow.items, workflow.form_value);
      if (!submissions) return { type: 'error', content: '无法识别提交内容，请刷新任务列表后重填。' };
      // 什么都没填时不动卡片。
      if (!submissions.length) return { type: 'warning', content: '没有填写任何回答，什么都没有提交。' };
      ctx.taskAnswerSubmissions.add(submissionKey);
      // 先回执再提交：逐条核权限和改原卡要多次访问飞书，超过回调时限。
      void submitTaskAnswers({ workflows: ctx.workflows, runtime: ctx.runtime, appId, actorId: operatorOpenId }, submissions)
        .then(refresh)
        .catch(error => {
          ctx.taskAnswerSubmissions.delete(submissionKey);
          ctx.log.warn({ error }, '批量作答失败');
        });
      return { type: 'success', content: `正在提交 ${submissions.length} 条回答，结果会显示在这张卡片上。` };
    }
    if (event.chatType === 'p2p') {
      refresh();
      return { type: 'success', content: '正在刷新任务列表。若卡片未更新，可点刷新或重发 /tasks。' };
    }
    const elements = await ctx.taskDashboard(event, config, page, view, requestId);
    await ctx.service.update({ messageId, taskId: event.messageId, taskName: '任务导航',
      state: 'completed', readOnly: true, permissionMode: larkPermissionMode(config), elements });
    return { type: 'success', content: '任务列表已更新。' };
  } catch (error) {
    ctx.log.warn({ error }, '刷新任务列表失败');
    return { type: 'error', content: '刷新失败，请稍后重试或重新发送 /tasks。' };
  }
};
