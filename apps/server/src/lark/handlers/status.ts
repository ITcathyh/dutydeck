import { larkMemoryEnabled } from '../../memory/model.js';
import { larkMemoryScope } from '../../memory/scope.js';
import { renderLarkMemoryStatusLine } from '../memory/render.js';
import { larkCommandEcho } from '../commands/commands.js';
import { replyAgentsWithReview } from './fork-review.js';
import { commandTopicIds, readTopicMute, topicMuteLine } from '../session/topic-mute.js';
import type { ChatCommandHandler } from './command-context.js';

export const handleStatus: ChatCommandHandler = async (ctx) => {
  const { event, config, sessionId, latestTask, replyCard } = ctx;
  const participation = event.chatType === 'group'
    ? await ctx.participation?.describe({ appId: config.appId, chatId: event.chatId }).catch(() => undefined) : undefined;
  const usage = await ctx.usage?.describe(config.appId, event.chatType === 'group' ? event.chatId : undefined).catch(() => undefined);
  const memoryApi = ctx.memoryOptions;
  const memoryLine = memoryApi && larkMemoryEnabled(config)
    ? await (memoryApi.pipeline ?? memoryApi.store).status(larkMemoryScope(config.appId, event.chatId, event.chatType, config.groupMemoryScope)).then(renderLarkMemoryStatusLine).catch(() => undefined) : undefined;
  const topic = event.chatType === 'group' ? commandTopicIds(event, ctx.scopeId) : undefined;
  const mute = topic && await readTopicMute(ctx.store, config.appId, event.chatId, topic).catch(() => undefined);
  const status = [mute && topicMuteLine(mute), await ctx.describeChatStatus(config, sessionId, latestTask, event.chatId, event.chatType), participation, usage, memoryLine].filter(Boolean).join('\n\n');
  await replyCard('任务状态', status);
  return 'handled';
};

export const handleAgents: ChatCommandHandler = async (ctx) => {
  const { config, replyCard } = ctx;
  const agents = await ctx.runtime.listAgents!();
  if (!agents.length) {
    await replyCard('本机可用 Agent', '**这台机器还没有配置任何 Agent。**\n\n请先在 Dutydeck Web 添加 Agent。');
    return 'handled';
  }
  const lines = agents.map(agent => {
    // 版本只来自 Agent 配置里探测到的值；探测不到就说探测不到，不拿命令名冒充版本。
    const version = agent.version?.trim() ? `版本 ${larkCommandEcho(agent.version, 40)}` : '版本未探测到';
    const current = agent.id === config.defaultAgentId ? ' · **本机器人当前默认**' : '';
    return `**${larkCommandEcho(agent.name, 64)}**（\`${larkCommandEcho(agent.id, 64)}\`）\n${version}${current}`;
  });
  await replyAgentsWithReview(ctx, lines.join('\n\n'), agents);
  return 'handled';
};
