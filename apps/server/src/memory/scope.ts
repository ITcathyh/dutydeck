import type { LarkGroupMemoryScope } from '@dutydeck/shared';
import { LarkMemoryError } from './model.js';

/**
 * 一次记忆访问：`pool` 决定读写哪份账本，`chatId` 是发起访问的聊天（群池据此做懒迁移）。
 * 入口一律用 larkMemoryScope 按会话类型构造，不要手写 pool。
 */
export interface LarkMemoryScope { appId: string; chatId: string; pool: string }

/** 群共享池的标识；飞书 chat_id 都是 oc_ / ou_ 开头，不会与它冲突。 */
export const larkGroupMemoryPool = 'groups';

export type { LarkGroupMemoryScope } from '@dutydeck/shared';

export const isLarkGroupMemoryScope = (value: unknown): value is LarkGroupMemoryScope => value === 'shared' || value === 'per-group';
export const normalizeLarkGroupMemoryScope = (value: unknown): LarkGroupMemoryScope => value === 'per-group' ? 'per-group' : 'shared';
/** 按群独立池的标识前缀；飞书 chat_id 是 oc_ 开头，私聊池（chatId）与它不会冲突。 */
const perGroupPoolPrefix = 'group_';

const memoryChatIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
/**
 * 入口一律用它按会话类型和机器人的群记忆范围构造 scope，不要手写 pool。
 * 群 ID 会拼进池标识并用作视图目录名，不合法（含 `/`、`.` 等）直接拒绝，防路径穿越。
 */
export function larkMemoryScope(appId: string, chatId: string, chatType: string, groupScope: LarkGroupMemoryScope = 'shared'): LarkMemoryScope {
  if (chatType !== 'group') return { appId, chatId, pool: chatId };
  if (groupScope !== 'per-group') return { appId, chatId, pool: larkGroupMemoryPool };
  if (!memoryChatIdPattern.test(chatId)) throw new LarkMemoryError('MEMORY_SCOPE_INVALID', '群 ID 包含非法字符，无法建立按群独立的记忆。', 400);
  return { appId, chatId, pool: `${perGroupPoolPrefix}${chatId}` };
}

/** 由池标识还原 scope（后台作业恢复用）：按群池还原出群 ID，其余池的 chatId 就是池标识。 */
export function larkMemoryScopeOfPool(scope: Pick<LarkMemoryScope, 'appId' | 'pool'>): LarkMemoryScope {
  return { appId: scope.appId, pool: scope.pool, chatId: isLarkPerGroupMemoryPool(scope) ? scope.pool.slice(perGroupPoolPrefix.length) : scope.pool };
}

/** 本机器人各群共用的池（groupMemoryScope=shared）。 */
export const isLarkGroupMemoryPool = (scope: Pick<LarkMemoryScope, 'pool'>) => scope.pool === larkGroupMemoryPool;

/** 某个群独占的池（groupMemoryScope=per-group）。 */
export const isLarkPerGroupMemoryPool = (scope: Pick<LarkMemoryScope, 'pool'>) => scope.pool.startsWith(perGroupPoolPrefix);
/** 群聊产生的池（共用或按群）：多人可写，写入要挡注入指令；操作入口按群白名单。 */
export const isLarkGroupChatMemoryPool = (scope: Pick<LarkMemoryScope, 'pool'>) => isLarkGroupMemoryPool(scope) || isLarkPerGroupMemoryPool(scope);
