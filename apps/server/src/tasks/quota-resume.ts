import { randomUUID } from 'node:crypto';
import type { ConfigRepository } from '@dutydeck/shared';

/**
 * 额度失败后「到点接着跑」的登记，每个会话只留最近一次失败的那一条：同一会话里再有新任务，旧的那条就不该再续。
 * offered 等发起人点按钮；waiting 已排期；submitting 正在往原会话提交；cancelling 已取消、原卡还没重绘；
 * started 已交出新的一轮；cancelled 已取消；stopped 同样的失败反复出现或等得太久，不再自动续。
 */
export interface QuotaResumeRecord {
  version: 1;
  id: string;
  status: 'offered' | 'waiting' | 'submitting' | 'cancelling' | 'started' | 'cancelled' | 'stopped';
  appId: string;
  sessionId: string;
  agentId: string;
  /** 失败的那一轮：runtime 任务与执行，以及它在飞书里的原消息和轮次。 */
  taskId: string;
  attemptId: string;
  cardTaskId: string;
  turn: number;
  requester: string;
  kind: 'reset' | 'throttle';
  /** Claude 可能自己续跑：排期后先结束它的进程，released 表示已确认退出。 */
  selfContinues: boolean;
  released?: true;
  resetsAt?: number;
  dueAt?: number;
  /** 这条请求第几次自动续跑，从 1 开始；续跑的那一轮又失败时加一。 */
  ordinal: number;
  /** 到点后会话一直不空闲或提交不出去，从什么时候开始的。 */
  blockedSince?: number;
  /** 正在提交的进程；不是当前进程说明上一个进程半路退出。 */
  boot?: string;
  submittingAt?: number;
  /** 代发的那条「继续」消息，续跑的一轮以它为任务标识。 */
  resumeMessageId?: string;
  note?: string;
}

const prefix = 'quota_resume.';
export const quotaResumeId = () => randomUUID();
export type StoredQuotaResume = { raw: string; record: QuotaResumeRecord };

export async function readQuotaResume(store: Pick<ConfigRepository, 'get'>, sessionId: string): Promise<StoredQuotaResume | undefined> {
  const raw = await store.get(prefix + sessionId);
  return raw ? { raw, record: JSON.parse(raw) as QuotaResumeRecord } : undefined;
}

/** 按读到的原文比较后写入；期间被改过就不写，返回 undefined。 */
export async function writeQuotaResume(store: ConfigRepository, expected: string | undefined, record: QuotaResumeRecord): Promise<StoredQuotaResume | undefined> {
  const raw = JSON.stringify(record);
  return await store.compareAndSet?.(prefix + record.sessionId, expected, raw) ? { raw, record } : undefined;
}

/** 还没了结的登记（已排期、提交中、等重绘）。 */
export async function openQuotaResumes(store: ConfigRepository): Promise<StoredQuotaResume[]> {
  const open: QuotaResumeRecord['status'][] = ['waiting', 'submitting', 'cancelling'];
  const rows = store.listByJsonField ? await store.listByJsonField(prefix, { field: 'status', values: open }) : await store.list?.(prefix) ?? [];
  return rows.map(row => ({ raw: row.value, record: JSON.parse(row.value) as QuotaResumeRecord })).filter(row => open.includes(row.record.status));
}

/**
 * 取消已排期的续跑；已经在提交、已取消或没有排期时返回 false。原卡由飞书侧对账重绘。
 * id 是核对权限时读到的那条登记：核对期间会话已换成别的任务的登记时不动它，返回 false。
 */
export async function cancelQuotaResume(store: ConfigRepository, sessionId: string, note: string, id?: string): Promise<boolean> {
  for (;;) {
    const current = await readQuotaResume(store, sessionId);
    if (current?.record.status !== 'waiting' || id !== undefined && current.record.id !== id) return false;
    if (await writeQuotaResume(store, current.raw, { ...current.record, status: 'cancelling', note })) return true;
  }
}

/** 同一个 Agent 的续跑至少隔这么久启动一个：同一账号的任务常常在同一时刻恢复。 */
export const QUOTA_RESUME_SPACING_MS = 60_000;
export async function claimQuotaResumeSlot(store: ConfigRepository, agentId: string, now: number): Promise<boolean> {
  const key = `quota_resume_slot.${agentId}`, last = await store.get(key);
  // 时钟回拨时上次的时间在将来，不能因此一直等下去。
  if (last && Math.abs(now - Number(last)) < QUOTA_RESUME_SPACING_MS) return false;
  return await store.compareAndSet?.(key, last, String(now)) === true;
}
