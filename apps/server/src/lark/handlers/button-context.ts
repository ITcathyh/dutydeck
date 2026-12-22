import type { LarkCardActionName, LarkCardActionValue } from '../../bots/card/card-actions.js';
import type { LarkTask } from '../coordinator/coordinator.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { ButtonServices } from './service-context.js';

export type ButtonSource = { messageId?: string; chatId?: string; actionTag?: string; option?: string; /** 点按钮的人和本机器人各自所在的租户。 */ senderTenantKey?: string; tenantKey?: string };
export type ButtonResult = { type: string; content: string };
export type CallbackHandler = (ctx: ButtonServices, input: {
  key: string;
  workflow: Record<string, unknown>;
  operatorOpenId?: string;
  context?: ButtonSource;
}) => Promise<ButtonResult>;

export type StoredButtonHandler = (ctx: ButtonServices, parsed: LarkCardActionValue, operator?: string, source?: ButtonSource) => Promise<ButtonResult>;
export type TaskButtonHandler = (ctx: ButtonServices, input: {
  task: LarkTask;
  taskId: string;
  action: LarkCardActionName;
  actionTurn: number;
  target?: string;
  actionStale(): boolean;
  currentConfig: StoredLarkConfig;
  effectiveConfig: StoredLarkConfig;
  operatorOpenId?: string;
}) => Promise<ButtonResult>;
