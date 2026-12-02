import { larkHistoryScopes, larkPermissionNextStep } from './history-permission.js';
import type { ToolContext } from './tool-types.js';
import { LarkServiceError, type LarkChatMessage } from '../api/client.js';
import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import { parseLarkMessageContent } from '../inbox/message-content.js';

export const maxMessageLimit = 50;

const operationScopes = {
  peers: ['im:chat.members:read'],
  members: ['im:chat.members:read'],
  messages: larkHistoryScopes,
  message: ['im:message:readonly'],
  send: ['im:message'],
  reply: ['im:message', 'im:message:readonly']
} as const;

export function authorizationError(context: ToolContext, operation: keyof typeof operationScopes, error: LarkServiceError) {
  const requiredScopes = [...operationScopes[operation]];
  const authorizationUrl = typeof error.details?.consoleUrl === 'string'
    ? error.details.consoleUrl
    : `https://open.larkoffice.com/app/${encodeURIComponent(context.appId)}/auth`;
  const instruction = `当前机器人「${context.config.name ?? context.appId}」缺少飞书 bot 权限：${requiredScopes.join('、')}。${larkPermissionNextStep}bot 身份不能通过 lark-cli auth login 补权；不要向用户索要 App Secret 或访问令牌。授权地址：${authorizationUrl}`;
  return new AgentGroupToolError('GROUP_TOOL_AUTHORIZATION_REQUIRED', instruction, 403, {
    requiredScopes,
    authorizationUrl,
    instruction,
    upstream: error.message
  });
}

export function groupLarkError(operation: string, error: LarkServiceError) {
  return new AgentGroupToolError('GROUP_TOOL_LARK_ERROR', error.message, error.statusCode, {
    operation,
    ...(error.details?.upstreamCode !== undefined ? { upstreamCode: error.details.upstreamCode } : {})
  });
}

export async function renderMessageContent(message: LarkChatMessage): Promise<string> {
  try {
    // 合并转发（merge_forward）消息不自动展开，只返回带 message_id 的占位提示；
    // Agent 如需查看转发内容，可调用 group message <message_id> 工具拉取。
    const parsed = await parseLarkMessageContent(message.messageType, message.rawContent, {
      messageId: message.messageId
    });
    return parsed.text;
  } catch { return message.rawContent; }
}

export const normalizeLimit = (value?: number) => {
  const resolved = value ?? 20;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > maxMessageLimit) throw new AgentGroupToolError('INVALID_GROUP_MESSAGE_LIMIT', `limit 必须是 1-${maxMessageLimit} 的整数。`, 400);
  return resolved;
};

export function parseTimestampMs(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid timestamp');
    return value <= 1e11 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value !== 'string') throw new Error('Invalid timestamp type');
  const trimmed = value.trim();
  if (!trimmed) throw new Error('Empty timestamp');
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) throw new Error('Invalid timestamp');
    return num <= 1e11 ? Math.floor(num * 1000) : Math.floor(num);
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) throw new Error('Invalid date format');
  return ms;
}

/** 截断到 limit 个字符以内（含省略号），不切断代理对。 */
export const clip = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  const end = /[\uD800-\uDBFF]/.test(text[limit - 2]!) ? limit - 2 : limit - 1;
  return `${text.slice(0, end)}…`;
};

export const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
export type ToolOperation = keyof typeof operationScopes;
