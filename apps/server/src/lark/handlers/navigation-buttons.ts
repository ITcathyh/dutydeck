import { isDeepStrictEqual } from 'node:util';
import { larkPermissionMode, readLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../api/client.js';
import { parseLarkHelpPageValue, renderLarkCommandHelp } from '../commands/commands.js';
import { larkPluginCommandHelp } from '../commands/plugin-commands.js';
import type { LarkMessageEvent } from '../listener/listener.js';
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
  if (action !== 'page' && !(action === 'open' && view === 'pending' && requestId)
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
    if (event.chatType === 'p2p') {
      ctx.queuePrivateTaskDashboard(appId, messageId, async isCurrent => {
        if (!isCurrent() || await ctx.store.get(originKey) !== saved) return;
        const currentConfig = await readLarkConfig(ctx.store, appId, { readOnly: true });
        if (!isCurrent() || !currentConfig?.listening) return;
        const elements = await ctx.taskDashboard(event, currentConfig, page, view, requestId);
        const beforeSend = async () => {
          if (!isCurrent() || await ctx.store.get(originKey) !== saved
            || !isDeepStrictEqual(currentConfig, await readLarkConfig(ctx.store, appId, { readOnly: true })) || !isCurrent()) {
            throw new LarkServiceError('LARK_WRITE_OBSOLETE', '任务列表已失效或有更新的刷新请求。', 409);
          }
        };
        if (!isCurrent()) return;
        await ctx.service.update({ messageId, taskId: event.messageId, taskName: '任务导航',
          state: 'completed', readOnly: true, permissionMode: larkPermissionMode(currentConfig), elements, beforeSend });
      });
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
