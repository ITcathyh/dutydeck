import { randomBytes } from 'node:crypto';
import type { ConfigRepository } from '@dutydeck/shared';

const prefix = 'plugin.credentials.use.';
/** 一次取用外部凭据的审计记录；不含凭据、命令和参数。 */
export interface CredentialUse {
  id: string; provider: string; displayName: string; identity?: 'bot' | 'requester' | 'owner' | 'delegate'; access: 'read' | 'write';
  /** 应谁的要求：本轮核实过的真人请求人；机器人账号模式或自动触发时可能没有。 */
  requesterOpenId?: string; requesterName?: string; automated?: boolean;
  /** 中途插话补充的人；只有机器主人代写会在这种情况下继续执行。 */
  contributors?: Array<{ openId: string; name?: string }>;
  /** 用谁的身份：只在代写时有，和请求人分开记。 */
  actingAs?: { openId: string; name?: string };
  /** 宿主解析出的操作类别和资源；命令不由宿主执行时没有。 */
  operation?: { id: string; label: string }; resources?: string[];
  appId: string; chatId: string; sessionId: string; taskId: string; attemptId: string;
  /** issued：已签发、命令还没回报；unreported：到本轮结束也没回报。 */
  result: 'issued' | 'succeeded' | 'failed' | 'unreported' | 'refused';
  code?: string; exitCode?: number; startedAt: string; finishedAt?: string;
}
const key = (use: Pick<CredentialUse, 'id' | 'taskId'>) => `${prefix}${use.taskId}.${use.id}`;
/** 编号按时间递增，列表天然按先后排列；随机部分足够长，不能被猜到。 */
export const credentialUseId = (now = Date.now()) => `${now.toString(36).padStart(9, '0')}-${randomBytes(16).toString('hex')}`;
export const saveCredentialUse = (config: ConfigRepository, use: CredentialUse) => config.set(key(use), JSON.stringify(use));
export async function taskCredentialUses(config: ConfigRepository, taskId: string): Promise<CredentialUse[]> {
  return (await config.list?.(`${prefix}${taskId}.`) ?? []).map(row => JSON.parse(row.value) as CredentialUse);
}
export async function recentCredentialUses(config: ConfigRepository, limit = 100): Promise<CredentialUse[]> {
  return (await config.list?.(prefix) ?? []).map(row => JSON.parse(row.value) as CredentialUse)
    .sort((left, right) => right.id.localeCompare(left.id)).slice(0, limit);
}
/** 固定保留最近这么多条；还在使用或所属任务没结束的不删，也不占这个数。 */
export const credentialUseLimit = 5_000;
export async function pruneCredentialUses(config: ConfigRepository, inUse: (use: CredentialUse) => boolean, now: number, limit = credentialUseLimit): Promise<number> {
  const rows = (await config.list?.(prefix) ?? []).map(row => ({ ...row, use: JSON.parse(row.value) as CredentialUse })).filter(row => !inUse(row.use))
    .sort((left, right) => right.use.id.localeCompare(left.use.id));
  // 服务曾异常退出时，已结束任务里的记录会停在「已签发」，先补上结局。
  for (const row of rows) if (!row.use.finishedAt) {
    row.use = { ...row.use, result: 'unreported', finishedAt: new Date(now).toISOString() };
    const value = JSON.stringify(row.use);
    if (await config.compareAndSet?.(row.key, row.value, value)) row.value = value;
  }
  let removed = 0;
  for (const row of rows.slice(limit)) if (await config.remove?.(row.key, row.value).catch(() => false)) removed++;
  return removed;
}
/** 结果卡上的一行：这一轮实际用过谁的身份。没有用过返回 undefined。 */
export function credentialUseSummary(uses: CredentialUse[]): string | undefined {
  const seen = new Map<string, { text(contributors: string[]): string; write: boolean; operations: Set<string>; contributors: Set<string> }>();
  for (const use of uses) {
    if (use.result === 'refused' || !use.identity) continue;
    const acting = use.actingAs;
    const requester = use.requesterOpenId ? use.requesterName ?? use.requesterOpenId : '自动触发的任务';
    const id = `${use.provider} ${use.identity} ${acting ? `${acting.openId} ${use.requesterOpenId}` : ''}`;
    const item = seen.get(id) ?? { write: false, operations: new Set<string>(), contributors: new Set<string>(), text: acting
      ? (contributors: string[]) => `应 ${requester} 的要求${contributors.length ? `（${contributors.join('、')} 中途补充）` : ''}，用 ${acting.name ?? acting.openId} 的身份访问${use.displayName}`
      : () => `${use.displayName}用${use.identity === 'bot' ? '机器人账号' : '请求人本人'}` };
    for (const person of use.contributors ?? []) item.contributors.add(person.name ?? person.openId);
    item.write ||= use.access === 'write';
    if (use.operation) item.operations.add(use.operation.label);
    seen.set(id, item);
  }
  return seen.size ? `外部系统身份：${[...seen.values()].map(item => `${item.text([...item.contributors])}（${item.operations.size ? [...item.operations].join('、') : item.write ? '含写入' : '只读'}）`).join('；')}` : undefined;
}
