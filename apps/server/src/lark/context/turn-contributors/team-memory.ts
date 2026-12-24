import { withLarkContextReadTimeout } from '../../agent-tools/context-read-timeout.js';
import type { TurnContext, TurnContributor, TurnPrompt } from './types.js';

/** 本群开着团队记忆时，按这一轮的问题带上相关条目；私聊不自动带。读不到只少这一项。 */
export function teamMemoryContributor({ config, event, materialPrompt, options, log, task }: TurnContext, prompt: TurnPrompt) {
  return {
    async preparePrompt() {
      if (event.chatType !== 'group' || !options.teamMemory) return;
      try { prompt.teamMemory = await withLarkContextReadTimeout(options.teamMemory.memory.inject(config, event.chatId, materialPrompt.slice(0, 2_000)), '团队记忆读取', 5_000); }
      catch (error) { log.warn({ error, taskId: task.id }, '读取团队记忆失败，本轮不带'); }
    }
  } satisfies TurnContributor;
}
