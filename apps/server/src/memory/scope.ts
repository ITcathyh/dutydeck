import type { LarkGroupMemoryScope } from '@dutydeck/shared';
import { LarkMemoryError } from './model.js';

/**
 * 一次记忆访问：`pool` 决定读写哪份账本，`chatId` 是发起访问的聊天（群池据此做懒迁移）。
 * 给群里看或给 Agent 用的入口用 LarkMemoryStore.scopeFor 取得：它在 larkMemoryScope 之上把已确认的外部群固定到本群自己的池，
 * 并把此刻确认不了是内部群的限制为只看本群的条目。
 */
export interface LarkMemoryScope {
  appId: string; chatId: string; pool: string;
  /** 用群共享池，但此刻确认不了本群是内部群：只能看到和删除本群记下的条目。写入不变，仍记来源群。 */
  ownOnly?: true;
}

/** 群共享池的标识；飞书 chat_id 都是 oc_ / ou_ 开头，不会与它冲突。 */
export const larkGroupMemoryPool = 'groups';

export type { LarkGroupMemoryScope } from '@dutydeck/shared';

export const isLarkGroupMemoryScope = (value: unknown): value is LarkGroupMemoryScope => value === 'shared' || value === 'per-group';
/** 按群独立池的标识前缀；飞书 chat_id 是 oc_ 开头，私聊池（chatId）与它不会冲突。 */
const perGroupPoolPrefix = 'group_';

const memoryChatIdPattern = /^[A-Za-z0-9_-]{1,100}$/;
/**
 * 只按会话类型和机器人的群记忆范围算出 scope，不看是不是外部群；不要手写 pool。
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
