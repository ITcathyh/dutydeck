import type { LarkCommandRoute } from '../commands/commands.js';
import type { LarkGroup, LarkTask } from '../coordinator/coordinator.js';
import type { LarkCommandPrompt } from '../coordinator/core.js';
import type { CommandServices } from './service-context.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';

export interface CommandContext extends CommandServices {
  route: Extract<LarkCommandRoute, { kind: 'intent' }>;
  event: LarkMessageEvent;
  config: StoredLarkConfig;
  group: LarkGroup;
  scopeId: string;
  sessionId?: string;
  latestTask?: LarkTask;
  acknowledgement?: LarkTask['acknowledgement'];
  replyCard(title: string, markdown: string, options?: { elements?: LarkCardElement[]; failed?: boolean }): Promise<{ messageId: string } | undefined>;
}

export type ChatCommandHandler = (ctx: CommandContext) => Promise<string | LarkCommandPrompt>;
