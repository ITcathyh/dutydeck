import type { AutomationScheduler } from './scheduler.js';
import {
  installationOwnerTaskActor,
  makeId,
  parseLarkSourceId,
  readStoredSessionSchedule,
  RuntimeError,
  scheduleOwnershipInputSchema,
  scheduleOwnershipRecordSchema,
  scheduleMention,
  scheduleTransferInputSchema,
  sessionScheduleSchema,
  type ConfigRepository,
  type PublicScheduleOwnership,
  type ScheduleOwnershipInput,
  type ScheduleOwnershipRecord,
  type ScheduleTransferInput,
  type Session,
  type SessionSchedule
} from '@dutydeck/shared';
import { iso, NOTICE_MAX_ATTEMPTS, plus, scheduleKey } from './store.js';

export const OWNERSHIP_PREFIX = 'session_automation/ownership/';
const ownershipKey = (scheduleId: string) => `${OWNERSHIP_PREFIX}${scheduleId}`;
const TRANSFER_TTL_MS = 7 * 24 * 60 * 60_000;

type Stored<T> = { raw: string; value: T };
export type Companion = { key: string; expected: string | undefined; value: string };

/** 计划是否归本群：归群的按「能不能在本群操作」判断，不看来源任务是谁发起的。读不懂的记录按个人处理，权限只会更严。 */
export async function isGroupSchedule(store: Pick<ConfigRepository, 'get'>, scheduleId: string): Promise<boolean> {
  const raw = await store.get(ownershipKey(scheduleId));
  if (!raw) return false;
  try { return scheduleOwnershipRecordSchema.parse(JSON.parse(raw)).scope === 'group'; } catch { return false; }
}

/** 归群计划这次能不能执行：可以就带上（可能已换成负责人的）计划，不行就说明原因。 */
export type EnsuredIdentity = { stored: Stored<SessionSchedule>; refused?: undefined } | { refused: { code: string; status: number; reason: string } };

/** 确认名单最多留 100 人；超出时先去掉最早的，但负责人和执行人的确认始终保留，否则他们会被当成没确认过。 */
function confirmers(ids: string[], keep: Array<string | undefined>) {
  const unique = [...new Set(ids)];
  let excess = unique.length - 100;
  return unique.filter(id => keep.includes(id) || excess-- <= 0);
}

type Dependencies = Pick<AutomationScheduler, 'clock' | 'disableSchedule' | 'options' | 'store' | 'warn'>;

export class AutomationOwnership {
  constructor(private readonly automation: Dependencies) {}

  private get store() { return this.automation.store; }

  read(scheduleId: string) { return this.store.getRecord(ownershipKey(scheduleId), value => scheduleOwnershipRecordSchema.parse(value)); }
  list() { return this.store.listRecords(OWNERSHIP_PREFIX, value => scheduleOwnershipRecordSchema.parse(value)); }
  isGroup(scheduleId: string) { return isGroupSchedule(this.automation.options.repositories.config, scheduleId); }

  publicOwnership(schedule: SessionSchedule, record: ScheduleOwnershipRecord): PublicScheduleOwnership {
    const transfer = record.transfer && record.transfer.expiresAt > iso(this.automation.clock()) && record.transfer.generation === schedule.generation ? record.transfer : undefined;
    return { scope: record.scope,
      ...(record.scope === 'group' ? { ...(record.responsibleId ? { responsibleId: record.responsibleId } : {}), accepted: Boolean(record.acceptedAt), identityRule: record.identityRule, ...(schedule.actorId ? { runsAs: schedule.actorId } : {}), confirmed: this.confirmedBy(record, schedule.actorId) } : {}),
      ...(transfer ? { transfer: { id: transfer.id, to: transfer.to, targetId: transfer.targetId, identityRule: transfer.identityRule, waitingFor: transfer.parties.filter(item => !item.approvedAt).map(item => item.actorId), expiresAt: transfer.expiresAt } } : {}),
      ...(record.lastChange ? { lastChange: record.lastChange } : {}) };
  }

  private confirmedBy(record: ScheduleOwnershipRecord, actorId: string | undefined) { return Boolean(actorId) && record.content.confirmedBy.includes(actorId!); }

  /** 执行内容改了：之前的确认都不再算数。 */
  revise(record: ScheduleOwnershipRecord): ScheduleOwnershipRecord { return { ...record, content: { version: record.content.version + 1, confirmedBy: [] } }; }

  private async allowed(schedule: Pick<SessionSchedule, 'sessionId'>, actorId: string | undefined, group: boolean) {
    try { await (group ? this.store.requireGroupAuthorized(schedule.sessionId, actorId) : this.store.requireAuthorized(schedule.sessionId, actorId)); return true; }
    catch (error) { if (error instanceof RuntimeError && error.statusCode === 403) return false; throw error; }
  }

  private assertGroupSession(session: Session, mode: SessionSchedule['mode']) {
    if (session.source !== 'lark' || parseLarkSourceId(session.sourceId).chatType !== 'group') throw new RuntimeError('SCHEDULE_OWNERSHIP_GROUP_REQUIRED', '只有飞书群里的计划可以归本群所有', 400);
    if (mode === 'independent') throw new RuntimeError('SCHEDULE_OWNERSHIP_MODE_UNSUPPORTED', '独立计划绑定创建人的专用工作区，不能归本群所有；请改用每次新会话', 400);
  }

  prepare(session: Session, scheduleId: string, mode: SessionSchedule['mode'], raw: ScheduleOwnershipInput, actorId?: string): ScheduleOwnershipRecord {
    const input = scheduleOwnershipInputSchema.parse(raw);
    this.assertGroupSession(session, mode);
    if (!actorId || actorId === installationOwnerTaskActor) throw new RuntimeError('SCHEDULE_OWNERSHIP_MEMBER_REQUIRED', '归本群的计划要由本群成员在飞书里创建', 403);
    return scheduleOwnershipRecordSchema.parse({ version: 1, scheduleId, scope: 'group', identityRule: input.identityRule, ...(input.responsibleId ? { responsibleId: input.responsibleId } : {}),
      lastChange: { actorId, at: iso(this.automation.clock()), action: '创建' } });
  }

  /**
   * 归群计划点「确认启用」：确认的人从此承担执行身份。负责人没亲自确认过之前只有他能启用；
   * 约定用负责人身份执行的，始终只有他能启用。Web 安装管理员不是群成员，不能替群里确认。
   * shown：是从写着当前版本内容的确认卡上点的。不是的话，只有确认过这份内容的人才能直接启用。
   */
  confirm(record: ScheduleOwnershipRecord, actorId: string | undefined, shown: boolean): ScheduleOwnershipRecord {
    if (record.scope !== 'group') return record;
    if (!actorId || actorId === installationOwnerTaskActor) throw new RuntimeError('SCHEDULE_OWNERSHIP_MEMBER_REQUIRED', '归本群的计划要由本群成员在飞书里确认启用；这里可以查看、修改和停用', 403);
    if (record.responsibleId && record.responsibleId !== actorId && (!record.acceptedAt || record.identityRule === 'responsible')) {
      throw new RuntimeError('SCHEDULE_OWNERSHIP_RESPONSIBLE_REQUIRED', '这个计划需要负责人本人确认后才能启用', 403);
    }
    if (!shown && !this.confirmedBy(record, actorId)) throw new RuntimeError('SCHEDULE_CONFIRMATION_REQUIRED', '启用后会用你的身份执行，请先在确认卡上核对现在的内容再点「确认启用」', 409);
    const responsible = !record.responsibleId || record.responsibleId === actorId;
    return { ...record, responsibleId: record.responsibleId ?? actorId, content: { ...record.content, confirmedBy: confirmers([...record.content.confirmedBy, actorId], [record.responsibleId, actorId]) }, ...(responsible ? { acceptedAt: record.acceptedAt ?? iso(this.automation.clock()) } : {}) };
  }

  /** 修改计划时一并写入的归属记录；没有归属记录且没有操作人的旧路径不写。 */
  change(scheduleId: string, stored: Stored<ScheduleOwnershipRecord> | undefined, next: ScheduleOwnershipRecord | undefined, actorId: string | undefined, action: string): Companion | undefined {
    if (!stored && !next && !actorId) return undefined;
    const value = scheduleOwnershipRecordSchema.parse({ ...(next ?? stored?.value ?? { version: 1, scheduleId, scope: 'personal' }),
      ...(actorId ? { lastChange: { actorId, at: iso(this.automation.clock()), action } } : {}) });
    return { key: ownershipKey(scheduleId), expected: stored?.raw, value: JSON.stringify(value) };
  }

  /**
   * 执行之前（到点、等到事件或手动）核对执行身份。个人计划原样返回，沿用原来的检查；归群计划的执行人要有本群权限并亲自确认过现在的内容，
   * 失去权限时换成同样确认过现在内容的负责人并在群里说明。都不满足就停用，请负责人核对后重新启用。
   */
  async ensureIdentity(stored: Stored<SessionSchedule>): Promise<EnsuredIdentity> {
    const ownership = await this.read(stored.value.id);
    if (ownership?.value.scope !== 'group') return { stored };
    const { value: record } = ownership;
    const schedule = stored.value;
    const refuse = async (code: string, status: number, reason: string): Promise<EnsuredIdentity> => { await this.automation.disableSchedule(stored, reason); return { refused: { code, status, reason } }; };
    if (await this.allowed(schedule, schedule.actorId, true)) return this.confirmedBy(record, schedule.actorId) ? { stored }
      : refuse('SCHEDULE_CONTENT_UNCONFIRMED', 409, `现在的内容还没有本群成员确认。请本群有权限的成员核对后发送 /schedule enable ${schedule.id} 确认启用`);
    const responsible = record.acceptedAt ? record.responsibleId : undefined;
    if (!responsible || responsible === schedule.actorId || !await this.allowed(schedule, responsible, true)) {
      const who = record.responsibleId ? `负责人 ${scheduleMention(record.responsibleId)} ${record.acceptedAt ? '也已经没有本群的操作权限' : '还没有亲自确认接手'}` : '还没有负责人';
      return refuse('SESSION_AUTOMATION_FORBIDDEN', 403, `执行人 ${schedule.actorId ? scheduleMention(schedule.actorId) : ''} 已经没有本群的操作权限，${who}。本群有权限的成员可以指定新的负责人后重新启用`);
    }
    if (!this.confirmedBy(record, responsible)) return refuse('SCHEDULE_CONTENT_UNCONFIRMED', 409, `执行人 ${schedule.actorId ? scheduleMention(schedule.actorId) : ''} 已经没有本群的操作权限，负责人 ${scheduleMention(responsible)} 还没有确认过现在的内容。请负责人核对后发送 /schedule enable ${schedule.id} 确认启用，之后用负责人的身份执行`);
    const now = iso(this.automation.clock());
    const next = sessionScheduleSchema.parse({ ...schedule, actorId: responsible, revision: schedule.revision + 1, updatedAt: now });
    const updated = scheduleOwnershipRecordSchema.parse({ ...record, transfer: undefined, lastChange: { actorId: responsible, at: now, action: '接手执行' },
      notice: { id: makeId('takeover'), attempts: 0, text: `『${schedule.name}』的执行人 ${scheduleMention(schedule.actorId ?? '')} 已经没有本群的操作权限，从这次起改由负责人 ${scheduleMention(responsible)} 的身份执行。` } });
    if (!await this.commit(stored, next, ownership, updated)) return { refused: { code: 'SESSION_AUTOMATION_REVISION_CONFLICT', status: 409, reason: '计划刚刚被改过，请重试' } };
    this.automation.warn({ scheduleId: schedule.id }, '归群计划的执行人失去权限，已由负责人接手');
    return { stored: { raw: JSON.stringify(next), value: next } };
  }

  private async commit(stored: Stored<SessionSchedule>, next: SessionSchedule, ownership: Stored<ScheduleOwnershipRecord> | undefined, record: ScheduleOwnershipRecord) {
    const config = this.store.requireStore();
    if (!config.compareAndSetBatch) throw new RuntimeError('SESSION_AUTOMATION_STORAGE_UNAVAILABLE', 'Schedule ownership requires atomic batch storage', 503);
    const id = stored.value.id;
    return config.compareAndSetBatch([{ key: scheduleKey(id), expected: stored.raw }, { key: ownershipKey(id), expected: ownership?.raw }],
      [{ key: scheduleKey(id), value: JSON.stringify(next) }, { key: ownershipKey(id), value: JSON.stringify(scheduleOwnershipRecordSchema.parse(record)) }]);
  }

  /** 换执行身份的说明没送到就隔几分钟再试，最多三次。 */
  async sendNotice(schedule: SessionSchedule, record: ScheduleOwnershipRecord) {
    const notice = record.notice;
    const now = this.automation.clock();
    if (!notice || !this.automation.options.onScheduleProblem || schedule.deletedAt || notice.attempts >= NOTICE_MAX_ATTEMPTS || notice.nextAttemptAt && notice.nextAttemptAt > iso(now)) return;
    const stored = await this.read(schedule.id);
    if (stored?.value.notice?.id !== notice.id) return;
    const attempts = notice.attempts + 1;
    const claimed = scheduleOwnershipRecordSchema.parse({ ...stored.value, notice: { ...notice, attempts, nextAttemptAt: plus(now, 60_000 * attempts) } });
    if (!await this.store.replace(ownershipKey(schedule.id), stored.raw, claimed)) return;
    try { await this.automation.options.onScheduleProblem(schedule, { occurrenceId: notice.id, text: notice.text }); }
    catch { this.automation.warn({ scheduleId: schedule.id, attempts }, '归群计划换执行人的说明发送失败'); return; }
    await this.store.replace(ownershipKey(schedule.id), JSON.stringify(claimed), scheduleOwnershipRecordSchema.parse({ ...claimed, notice: undefined }));
  }

  private async load(scheduleId: string) {
    const stored = await this.store.getRecord(scheduleKey(scheduleId), readStoredSessionSchedule);
    if (!stored || stored.value.deletedAt) throw new RuntimeError('SESSION_AUTOMATION_SCHEDULE_NOT_FOUND', '找不到这个计划', 404);
    return { stored, ownership: await this.read(scheduleId) };
  }

  /** 发起转移：只记下请求。双方都亲自确认之前，计划照原来的归属和身份继续运行。 */
  async propose(scheduleId: string, raw: ScheduleTransferInput, actorId: string): Promise<void> {
    const input = scheduleTransferInputSchema.parse(raw);
    const { stored, ownership } = await this.load(scheduleId);
    const schedule = stored.value;
    const group = ownership?.value.scope === 'group';
    await this.store.requireScheduleAuthorized(schedule, actorId);
    this.assertGroupSession(await this.store.requireSession(schedule.sessionId), schedule.mode);
    if (!group && input.to === 'personal') throw new RuntimeError('SCHEDULE_OWNERSHIP_UNCHANGED', '这个计划本来就归个人', 409);
    const targetId = (input.to === 'group' ? input.responsibleId : input.ownerId) ?? actorId;
    if (targetId === installationOwnerTaskActor) throw new RuntimeError('SCHEDULE_OWNERSHIP_MEMBER_REQUIRED', '请指定本群成员', 400);
    if (!await this.allowed(schedule, targetId, input.to === 'group')) throw new RuntimeError('SCHEDULE_OWNERSHIP_TARGET_FORBIDDEN', '指定的人没有操作这个计划的权限，不能接手', 403);
    // 交出的一方：个人计划是所有者本人；归群计划换回个人时是负责人（他已失去权限时由新所有者一人确认即可）；归群计划只换负责人不需要交出方。
    let current: string | undefined;
    if (!group) {
      current = schedule.actorId;
      if (!current || current === installationOwnerTaskActor) throw new RuntimeError('SCHEDULE_OWNERSHIP_MEMBER_REQUIRED', '这个计划由 Web 安装管理员持有。请先由本群成员在飞书里停用再启用，归到本人名下后再转', 409);
    } else if (input.to === 'personal' && ownership.value.responsibleId && ownership.value.acceptedAt && await this.allowed(schedule, ownership.value.responsibleId, true)) current = ownership.value.responsibleId;
    const now = this.automation.clock();
    const parties = [...new Set([current, targetId])].filter((id): id is string => Boolean(id)).map(id => ({ actorId: id }));
    const record = scheduleOwnershipRecordSchema.parse({ ...(ownership?.value ?? { version: 1, scheduleId, scope: 'personal' }),
      transfer: { id: makeId('transfer'), to: input.to, targetId, identityRule: input.to === 'group' ? input.identityRule ?? ownership?.value.identityRule ?? 'confirmer' : 'confirmer',
        requestedBy: actorId, requestedAt: iso(now), expiresAt: plus(now, TRANSFER_TTL_MS), generation: schedule.generation, parties } });
    const saved = ownership ? await this.store.replace(ownershipKey(scheduleId), ownership.raw, record) : await this.store.createRecord(ownershipKey(scheduleId), record);
    if (!saved) throw new RuntimeError('SESSION_AUTOMATION_REVISION_CONFLICT', '计划刚刚被改过，请重试', 409);
  }

  /** 一方确认或拒绝。返回 done 表示双方都确认了，新的归属和执行身份已生效。 */
  async decide(scheduleId: string, transferId: string, actorId: string, approve: boolean): Promise<'done' | 'waiting' | 'rejected'> {
    const { stored, ownership } = await this.load(scheduleId);
    const schedule = stored.value;
    const transfer = ownership?.value.transfer;
    const now = iso(this.automation.clock());
    if (!ownership || !transfer || transfer.id !== transferId || transfer.expiresAt <= now) throw new RuntimeError('SCHEDULE_TRANSFER_STALE', '这次转移已经结束或过期，请重新发起', 409);
    if (transfer.generation !== schedule.generation) throw new RuntimeError('SCHEDULE_TRANSFER_STALE', '计划内容在发起转移之后改过，请重新发起', 409);
    const party = transfer.parties.find(item => item.actorId === actorId);
    if (!party && (approve || transfer.requestedBy !== actorId)) throw new RuntimeError('SCHEDULE_TRANSFER_FORBIDDEN', '只有交出方和接手方本人可以确认', 403);
    if (!approve) {
      if (!await this.store.replace(ownershipKey(scheduleId), ownership.raw, scheduleOwnershipRecordSchema.parse({ ...ownership.value, transfer: undefined }))) throw new RuntimeError('SESSION_AUTOMATION_REVISION_CONFLICT', '计划刚刚被改过，请重试', 409);
      return 'rejected';
    }
    const group = ownership.value.scope === 'group';
    const parties = transfer.parties.map(item => item.actorId === actorId ? { ...item, approvedAt: item.approvedAt ?? now } : item);
    // 每次确认都重新核对本人此刻的权限；最后一次确认时双方都要仍然有效。
    const done = parties.every(item => item.approvedAt);
    for (const item of done ? parties : [party!]) {
      if (!await this.allowed(schedule, item.actorId, item.actorId === transfer.targetId ? transfer.to === 'group' : group)) throw new RuntimeError('SESSION_AUTOMATION_FORBIDDEN', '确认的人已经没有操作这个计划的权限', 403);
    }
    if (!done) {
      if (!await this.store.replace(ownershipKey(scheduleId), ownership.raw, scheduleOwnershipRecordSchema.parse({ ...ownership.value, transfer: { ...transfer, parties } }))) throw new RuntimeError('SESSION_AUTOMATION_REVISION_CONFLICT', '计划刚刚被改过，请重试', 409);
      return 'waiting';
    }
    // 归群后仍由原所有者执行的，只有「个人转本群、按确认人执行」这一种；其余都换成接手的人。
    const executor = !group && transfer.to === 'group' && transfer.identityRule === 'confirmer' ? schedule.actorId : transfer.targetId;
    const next = sessionScheduleSchema.parse({ ...schedule, actorId: executor, revision: schedule.revision + 1, generation: schedule.generation + (executor === schedule.actorId ? 0 : 1), updatedAt: now });
    const record = scheduleOwnershipRecordSchema.parse({ ...ownership.value, scope: transfer.to, transfer: undefined, notice: undefined,
      responsibleId: transfer.to === 'group' ? transfer.targetId : undefined, acceptedAt: transfer.to === 'group' ? now : undefined, identityRule: transfer.identityRule,
      // 双方在转移卡上确认的就是现在的内容；发起之后内容变过的转移已经作废。
      content: { ...ownership.value.content, confirmedBy: transfer.to === 'group' ? confirmers([...group ? ownership.value.content.confirmedBy : [], ...parties.map(item => item.actorId)], [transfer.targetId, executor]) : [] },
      lastChange: { actorId, at: now, action: transfer.to === 'personal' ? '转回个人' : group ? '更换负责人' : '转给本群' } });
    if (!await this.commit(stored, next, ownership, record)) throw new RuntimeError('SESSION_AUTOMATION_REVISION_CONFLICT', '计划刚刚被改过，请重试', 409);
    return 'done';
  }
}
