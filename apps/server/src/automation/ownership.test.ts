import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, waitFixture } from './waits.test-helpers.js';

afterEach(cleanup);

const hourly = { name: '每小时巡检', prompt: '检查一次', trigger: { kind: 'interval' as const, everySeconds: 3_600, anchorAt: '2026-09-12T00:00:00.000Z' }, timezone: 'Asia/Shanghai',
  dstPolicy: { gap: 'skip' as const, overlap: 'first' as const }, condition: { kind: 'always' as const }, mode: 'session' as const };

async function groupFixture(ownership: Record<string, unknown> | null = {}) {
  const f = await waitFixture();
  const created = await f.service.createSchedule(f.main.id, { ...hourly, ...(ownership ? { ownership: { scope: 'group', ...ownership } } : {}) } as never, 'ou_alice');
  const definition = (actor = 'installation_owner') => f.service.getScheduleDefinition(f.main.id, created.id, actor);
  const update = async (patch: Record<string, unknown>, actor: string) => Object.keys(patch).join() === 'enabled' && patch.enabled ? f.enable(created.id, actor) : f.service.updateSchedule(f.main.id, created.id, { expectedRevision: (await definition()).revision, ...patch }, actor);
  const runNext = async () => {
    const before = f.dispatched.length;
    await f.advance(60);
    const next = f.dispatched[before];
    if (next) { f.settle(next.id); await f.tick(); }
    return next;
  };
  let manualRuns = 0;
  const manual = async (actor: string) => f.service.runSchedule(f.main.id, created.id, { expectedRevision: (await definition()).revision, idempotencyKey: `manual-${++manualRuns}` }, actor);
  return { ...f, get service() { return f.service; }, id: created.id, definition, update, runNext, manual };
}

describe('personal schedules', () => {
  it('behave as before: another group member cannot see or touch them, and losing access disables them', async () => {
    const f = await groupFixture(null);
    expect((await f.definition()).ownership).toBeUndefined();
    await f.update({ enabled: true }, 'ou_alice');
    f.deniedSessions.add(f.main.id);
    await expect(f.service.listBySession(f.main.id, 'ou_bob')).rejects.toMatchObject({ code: 'SESSION_AUTOMATION_FORBIDDEN' });
    await expect(f.service.updateSchedule(f.main.id, f.id, { expectedRevision: 2, enabled: false }, 'ou_bob')).rejects.toMatchObject({ code: 'SESSION_AUTOMATION_FORBIDDEN' });
    await f.runNext();
    expect(f.dispatched).toHaveLength(0);
    f.deniedSessions.clear();
    expect(await f.definition()).toMatchObject({ enabled: false, ownership: { scope: 'personal' } });
  });

  it('records who changed them last', async () => {
    const f = await groupFixture(null);
    await f.update({ enabled: true }, 'ou_alice');
    f.now.value = new Date('2026-09-12T00:05:00.000Z');
    await f.update({ prompt: '换个检查方式' }, 'ou_bob');
    expect((await f.definition()).ownership).toEqual({ scope: 'personal', lastChange: { actorId: 'ou_bob', at: '2026-09-12T00:05:00.000Z', action: '修改' } });
  });
});

it('a person who loses access while running someone else\'s personal schedule by hand does not stop it', async () => {
  let left = 1;
  const f = await waitFixture({ extra: { authorize: async (_sessionId, actorId) => actorId !== 'ou_bob' || left-- > 0 } });
  const created = await f.service.createSchedule(f.main.id, hourly as never, 'ou_alice');
  await f.enable(created.id);
  const run = await f.service.runSchedule(f.main.id, created.id, { expectedRevision: (await f.view(created.id)).revision, idempotencyKey: 'manual' }, 'ou_bob');
  expect(run).toMatchObject({ runStatus: 'error' });
  expect(await f.view(created.id)).toMatchObject({ enabled: true });
  await f.advance(60);
  expect(f.dispatched).toMatchObject([{ actor: 'ou_alice' }]);
});

describe('personal schedules from before the upgrade', () => {
  // 旧版本没有归属记录；升级后改过一次的只多一条「最后由谁改过」，里面没有确认信息。
  const records = { 'no ownership record': undefined, 'a personal record without confirmations': { version: 1, scope: 'personal', identityRule: 'confirmer', lastChange: { actorId: 'ou_alice', at: '2026-09-11T00:00:00.000Z', action: '修改' } } };
  it.each(Object.entries(records))('keep running on time and by hand with %s', async (_label, record) => {
    const f = await waitFixture();
    const at = '2026-09-11T00:00:00.000Z';
    const id = 'schedule_before_upgrade';
    await f.repositories.config.set(`session_automation/schedule/${id}`, JSON.stringify({ schemaVersion: 1, id, revision: 3, generation: 3, sessionId: f.main.id, actorId: 'ou_alice', ...hourly,
      enabled: true, nextDueAt: '2026-09-12T01:00:00.000Z', createdAt: at, updatedAt: at }));
    if (record) await f.repositories.config.set(`session_automation/ownership/${id}`, JSON.stringify({ ...record, scheduleId: id }));
    await f.restart();
    await f.advance(60);
    expect(f.dispatched).toMatchObject([{ actor: 'ou_alice', prompt: '检查一次' }]);
    f.settle(f.dispatched[0]!.id);
    await f.advance(60);
    expect(f.dispatched).toHaveLength(2);
    f.settle(f.dispatched[1]!.id);
    await f.tick();
    await f.service.runSchedule(f.main.id, id, { expectedRevision: (await f.view(id)).revision, idempotencyKey: 'manual' }, 'installation_owner');
    expect(f.dispatched).toHaveLength(3);
    // 改了内容也不用别人确认：个人计划照原来的规则由修改的人承担。
    f.settle(f.dispatched[2]!.id);
    await f.tick();
    await f.service.updateSchedule(f.main.id, id, { expectedRevision: (await f.view(id)).revision, prompt: '检查两次' }, 'ou_alice');
    await f.advance(60);
    expect(f.dispatched[3]).toMatchObject({ actor: 'ou_alice', prompt: '检查两次' });
  });
});

describe('group-owned schedules', () => {
  it('make the first member who confirms responsible and run as whoever confirmed', async () => {
    const f = await groupFixture();
    await expect(f.update({ enabled: true }, 'installation_owner')).rejects.toMatchObject({ code: 'SCHEDULE_OWNERSHIP_MEMBER_REQUIRED' });
    await f.update({ enabled: true }, 'ou_bob');
    expect((await f.definition()).ownership).toMatchObject({ scope: 'group', responsibleId: 'ou_bob', accepted: true, runsAs: 'ou_bob', lastChange: { actorId: 'ou_bob', action: '启用' } });
    expect(await f.runNext()).toMatchObject({ actor: 'ou_bob' });
  });

  it('are only confirmed from a card that shows the current content, however they are enabled', async () => {
    const f = await groupFixture();
    const direct = async (actor: string) => f.service.updateSchedule(f.main.id, f.id, { expectedRevision: (await f.definition()).revision, enabled: true }, actor);
    const unseen = { code: 'SCHEDULE_CONFIRMATION_REQUIRED' };
    await expect(direct('ou_alice')).rejects.toMatchObject(unseen);
    const shown = (await f.definition()).revision;
    await f.update({ prompt: '别人刚改过的内容' }, 'ou_bob');
    await expect(f.enable(f.id, 'ou_alice', f.main.id, shown)).rejects.toMatchObject({ code: 'SESSION_AUTOMATION_REVISION_CONFLICT' });
    expect(await f.definition()).toMatchObject({ enabled: false, ownership: { confirmed: false } });
    await f.enable(f.id, 'ou_alice');
    // 确认过同一份内容的人停用后可以直接重新启用；没确认过的人、以及内容又改过之后都不行。
    await f.update({ enabled: false }, 'ou_bob');
    await expect(direct('ou_bob')).rejects.toMatchObject(unseen);
    expect(await direct('ou_alice')).toMatchObject({ enabled: true });
    await f.update({ completionCondition: '全部完成' }, 'ou_bob');
    await expect(direct('ou_alice')).rejects.toMatchObject(unseen);
    await expect(f.service.updateSchedule(f.main.id, f.id, { expectedRevision: (await f.definition()).revision, prompt: '改完直接启用', enabled: true }, 'ou_alice')).rejects.toMatchObject(unseen);
  });

  it('keep the confirmation of the responsible person however many members confirm later', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_alice');
    for (let index = 0; index < 101; index++) {
      const member = `ou_member${index}`;
      f.members.add(member);
      await f.update({ enabled: false }, 'ou_bob');
      await f.update({ enabled: true }, member);
    }
    expect((await f.definition()).ownership).toMatchObject({ runsAs: 'ou_member100', confirmed: true });
    f.members.delete('ou_member100');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_alice' });
    expect(await f.definition()).toMatchObject({ enabled: true });
  });

  it('need the named responsible person to confirm first', async () => {
    const f = await groupFixture({ responsibleId: 'ou_carol' });
    await expect(f.update({ enabled: true }, 'ou_alice')).rejects.toMatchObject({ code: 'SCHEDULE_OWNERSHIP_RESPONSIBLE_REQUIRED' });
    await f.update({ enabled: true }, 'ou_carol');
    expect((await f.definition()).ownership).toMatchObject({ responsibleId: 'ou_carol', accepted: true });
  });

  it('can be seen, edited and stopped by members who cannot operate the original task', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_alice');
    f.deniedSessions.add(f.main.id);
    expect((await f.service.listBySession(f.main.id, 'ou_bob')).schedules.map(item => item.id)).toEqual([f.id]);
    const elsewhere = f.session('ses_topic2', 'cli_app:oc_chat:group:thread:om_other');
    const stranger = f.session('ses_other_chat', 'cli_app:oc_elsewhere:group:thread:om_x');
    expect((await f.service.listGroupSchedules(elsewhere.id, 'ou_bob')).map(item => item.id)).toEqual([f.id]);
    expect(await f.service.listGroupSchedules(stranger.id, 'ou_bob')).toEqual([]);
    await f.update({ enabled: false }, 'ou_bob');
    expect(await f.definition()).toMatchObject({ enabled: false, ownership: { lastChange: { actorId: 'ou_bob', action: '停用' } } });
    await expect(f.update({ enabled: true }, 'ou_outsider')).rejects.toMatchObject({ code: 'SESSION_AUTOMATION_FORBIDDEN' });
  });

  it('stop for confirmation when their content changes, and the confirmer becomes the executor', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_alice');
    await f.update({ name: '新名字' }, 'ou_bob');
    expect((await f.definition()).enabled).toBe(true);
    await f.update({ prompt: '改成检查两次' }, 'ou_bob');
    expect(await f.definition()).toMatchObject({ enabled: false, ownership: { runsAs: 'ou_alice', responsibleId: 'ou_alice' } });
    await f.runNext();
    expect(f.dispatched).toHaveLength(0);
    await f.update({ enabled: true }, 'ou_carol');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_carol', prompt: expect.stringContaining('改成检查两次') });
  });

  it('are taken over by the responsible person who confirmed the same content when the executor leaves, and say so once', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_bob');
    await f.update({ enabled: false }, 'ou_alice');
    await f.update({ enabled: true }, 'ou_alice');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_alice' });
    f.members.delete('ou_alice');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_bob' });
    expect(await f.definition()).toMatchObject({ enabled: true, ownership: { runsAs: 'ou_bob', confirmed: true, lastChange: { action: '接手执行' } } });
    await f.runNext();
    expect(f.notices.filter(item => item.text.includes('改由负责人'))).toEqual([{ kind: 'problem', text: expect.stringContaining('{@ou_bob}') }]);
  });

  it('pause and ask the responsible person instead of running, as them, content they never confirmed', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_bob');
    await f.update({ prompt: '改成需要更高权限的操作' }, 'ou_alice');
    await f.update({ enabled: true }, 'ou_alice');
    f.members.delete('ou_alice');
    await f.runNext();
    await f.tick();
    expect(f.dispatched).toHaveLength(0);
    expect(await f.definition()).toMatchObject({ enabled: false, disabledReason: expect.stringMatching(/负责人 \{@ou_bob\} 还没有确认过现在的内容/) });
    expect(f.notices).toEqual([{ kind: 'disabled', text: expect.stringContaining('{@ou_bob}') }]);
    // 手动执行同样不能借负责人的身份。
    await expect(f.manual('ou_bob')).rejects.toMatchObject({ code: 'SCHEDULE_CONTENT_UNCONFIRMED' });
    expect(f.dispatched).toHaveLength(0);
    await f.update({ enabled: true }, 'ou_bob');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_bob', prompt: expect.stringContaining('更高权限') });
  });

  it.each([{ prompt: '改成检查两次' }, { trigger: { kind: 'interval', everySeconds: 7_200, anchorAt: '2026-09-12T00:00:00.000Z' } }, { completionCondition: '全部完成' }])('cannot be started by hand after an unconfirmed change: %j', async patch => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_alice');
    expect((await f.definition()).ownership).toMatchObject({ confirmed: true });
    await f.update(patch, 'installation_owner');
    expect(await f.definition()).toMatchObject({ enabled: false, ownership: { runsAs: 'ou_alice', confirmed: false } });
    for (const actor of ['installation_owner', 'ou_alice', 'ou_carol']) await expect(f.manual(actor)).rejects.toMatchObject({ code: 'SCHEDULE_CONTENT_UNCONFIRMED' });
    expect(f.dispatched).toHaveLength(0);
    await f.update({ enabled: true }, 'ou_carol');
    await f.manual('installation_owner');
    expect(f.dispatched).toMatchObject([{ actor: 'ou_carol' }]);
  });

  it('can still be started by hand while merely stopped or renamed after someone confirmed them', async () => {
    const f = await groupFixture();
    await expect(f.manual('installation_owner')).rejects.toMatchObject({ code: 'SCHEDULE_CONTENT_UNCONFIRMED' });
    await f.update({ enabled: true }, 'ou_alice');
    await f.update({ name: '新名字' }, 'ou_bob');
    await f.update({ enabled: false }, 'ou_bob');
    expect(await f.definition()).toMatchObject({ enabled: false, ownership: { confirmed: true } });
    await f.manual('installation_owner');
    expect(f.dispatched).toMatchObject([{ actor: 'ou_alice' }]);
  });

  it('pause and explain when both the executor and the responsible person are gone', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_bob');
    f.members.delete('ou_bob');
    await f.runNext();
    await f.tick();
    expect(f.dispatched).toHaveLength(0);
    expect(await f.definition()).toMatchObject({ enabled: false, disabledReason: expect.stringContaining('已经没有本群的操作权限') });
    expect(f.notices).toEqual([{ kind: 'disabled', text: expect.stringContaining('负责人') }]);
  });

  it('do not switch people when the permission check itself fails', async () => {
    let failing = false;
    const f = await waitFixture({ extra: { authorizeGroup: async () => { if (failing) throw new Error('平台暂时不可用'); return true; } } });
    const created = await f.service.createSchedule(f.main.id, { ...hourly, ownership: { scope: 'group' } }, 'ou_alice');
    await f.enable(created.id);
    failing = true;
    await f.advance(60);
    expect(f.dispatched).toHaveLength(0);
    failing = false;
    expect(await f.view(created.id)).toMatchObject({ enabled: true, ownership: { runsAs: 'ou_alice' } });
    await f.advance(10);
    expect(f.dispatched[0]).toMatchObject({ actor: 'ou_alice' });
  });

  it('always run as the responsible person when that rule is chosen', async () => {
    const f = await groupFixture({ responsibleId: 'ou_bob', identityRule: 'responsible' });
    await f.update({ enabled: true }, 'ou_bob');
    await f.update({ enabled: false }, 'ou_alice');
    await expect(f.update({ enabled: true }, 'ou_alice')).rejects.toMatchObject({ code: 'SCHEDULE_OWNERSHIP_RESPONSIBLE_REQUIRED' });
    await f.update({ enabled: true }, 'ou_bob');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_bob' });
  });

  it('run a manual start as the confirmed executor, never as whoever clicked', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_bob');
    await f.service.runSchedule(f.main.id, f.id, { expectedRevision: (await f.definition()).revision, idempotencyKey: 'manual-1' }, 'ou_carol');
    expect(f.dispatched).toMatchObject([{ actor: 'ou_bob' }]);
  });

  it('are refused outside a group and for dedicated workspaces', async () => {
    const f = await waitFixture();
    const direct = f.session('ses_p2p', 'cli_app:oc_direct:p2p');
    await expect(f.service.createSchedule(direct.id, { ...hourly, ownership: { scope: 'group' } }, 'ou_alice')).rejects.toMatchObject({ code: 'SCHEDULE_OWNERSHIP_GROUP_REQUIRED' });
    await expect(f.service.createSchedule(f.main.id, { ...hourly, ownership: { scope: 'group' } }, 'installation_owner')).rejects.toMatchObject({ code: 'SCHEDULE_OWNERSHIP_MEMBER_REQUIRED' });
  });

  it('also apply to waits: only a responsible person who confirmed the same content carries on', async () => {
    const f = await waitFixture();
    const wait = await f.create({ kind: 'reply' }, { ownership: { scope: 'group' } });
    await f.enable(wait.id, 'ou_bob');
    await f.service.updateSchedule(f.main.id, wait.id, { expectedRevision: (await f.view(wait.id)).revision, enabled: false }, 'ou_alice');
    await f.enable(wait.id, 'ou_alice');
    f.members.delete('ou_alice');
    await f.observe(f.message({ senderOpenId: 'ou_carol' }));
    expect(f.dispatched).toMatchObject([{ actor: 'ou_bob' }]);

    f.members.add('ou_alice');
    const changed = await f.create({ kind: 'reply' }, { ownership: { scope: 'group' } });
    await f.enable(changed.id, 'ou_bob');
    await f.service.updateSchedule(f.main.id, changed.id, { expectedRevision: (await f.view(changed.id)).revision, prompt: '改一下要求' }, 'ou_alice');
    await f.enable(changed.id, 'ou_alice');
    f.members.delete('ou_alice');
    await f.observe(f.message({ senderOpenId: 'ou_carol' }));
    expect(f.dispatched).toHaveLength(1);
    expect(await f.view(changed.id)).toMatchObject({ enabled: false, disabledReason: expect.stringContaining('还没有确认过现在的内容') });
  });
});

describe('ownership transfer', () => {
  it('needs both sides to confirm in person and keeps the old ownership running until then', async () => {
    const f = await groupFixture(null);
    await f.update({ enabled: true }, 'ou_alice');
    const { ownership } = await f.service.proposeTransfer(f.main.id, f.id, { to: 'group', responsibleId: 'ou_bob' }, 'ou_alice');
    expect(ownership).toMatchObject({ scope: 'personal', transfer: { targetId: 'ou_bob', waitingFor: ['ou_alice', 'ou_bob'] } });
    const transfer = ownership!.transfer!.id;
    await expect(f.service.decideTransfer(f.id, transfer, 'ou_carol', true)).rejects.toMatchObject({ code: 'SCHEDULE_TRANSFER_FORBIDDEN' });
    expect(await f.service.decideTransfer(f.id, transfer, 'ou_bob', true)).toMatchObject({ result: 'waiting' });
    expect(await f.runNext()).toMatchObject({ actor: 'ou_alice' });
    expect((await f.definition()).ownership?.scope).toBe('personal');
    expect(await f.service.decideTransfer(f.id, transfer, 'ou_alice', true)).toMatchObject({ result: 'done', schedule: { enabled: true, ownership: { scope: 'group', responsibleId: 'ou_bob', runsAs: 'ou_alice' } } });
    await expect(f.service.decideTransfer(f.id, transfer, 'ou_alice', true)).rejects.toMatchObject({ code: 'SCHEDULE_TRANSFER_STALE' });
    f.members.delete('ou_alice');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_bob' });
    // 双方在转移时确认的是当时的内容；之后别人改过，负责人就不再自动接手。
    await f.update({ prompt: '换个检查方式' }, 'ou_carol');
    await f.update({ enabled: true }, 'ou_carol');
    f.members.delete('ou_carol');
    expect(await f.runNext()).toBeUndefined();
    expect(await f.definition()).toMatchObject({ enabled: false, disabledReason: expect.stringContaining('{@ou_bob}') });
  });

  it('goes back to one person with the responsible person and the new owner both agreeing', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_bob');
    const { ownership } = await f.service.proposeTransfer(f.main.id, f.id, { to: 'personal', ownerId: 'ou_carol' }, 'ou_alice');
    await f.service.decideTransfer(f.id, ownership!.transfer!.id, 'ou_carol', true);
    expect(await f.service.decideTransfer(f.id, ownership!.transfer!.id, 'ou_bob', true)).toMatchObject({ result: 'done', schedule: { ownership: { scope: 'personal' } } });
    expect(await f.runNext()).toMatchObject({ actor: 'ou_carol' });
  });

  it('changes the responsible person only after the new one accepts', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_alice');
    const { ownership } = await f.service.proposeTransfer(f.main.id, f.id, { to: 'group', responsibleId: 'ou_carol' }, 'ou_bob');
    expect(ownership).toMatchObject({ responsibleId: 'ou_alice', transfer: { waitingFor: ['ou_carol'] } });
    await f.service.decideTransfer(f.id, ownership!.transfer!.id, 'ou_carol', true);
    expect((await f.definition()).ownership).toMatchObject({ responsibleId: 'ou_carol', runsAs: 'ou_carol' });
  });

  it('is void once rejected, expired, edited, or when a party lost access', async () => {
    const f = await groupFixture(null);
    await f.update({ enabled: true }, 'ou_alice');
    const propose = async () => (await f.service.proposeTransfer(f.main.id, f.id, { to: 'group', responsibleId: 'ou_bob' }, 'ou_alice')).ownership!.transfer!.id;
    const stale = { code: 'SCHEDULE_TRANSFER_STALE' };

    let transfer = await propose();
    expect(await f.service.decideTransfer(f.id, transfer, 'ou_bob', false)).toMatchObject({ result: 'rejected' });
    await expect(f.service.decideTransfer(f.id, transfer, 'ou_alice', true)).rejects.toMatchObject(stale);

    transfer = await propose();
    await f.update({ prompt: '内容变了' }, 'ou_alice');
    await expect(f.service.decideTransfer(f.id, transfer, 'ou_bob', true)).rejects.toMatchObject(stale);

    transfer = await propose();
    await f.service.decideTransfer(f.id, transfer, 'ou_bob', true);
    f.members.delete('ou_bob');
    await expect(f.service.decideTransfer(f.id, transfer, 'ou_alice', true)).rejects.toMatchObject({ code: 'SESSION_AUTOMATION_FORBIDDEN' });
    await expect(f.service.proposeTransfer(f.main.id, f.id, { to: 'group', responsibleId: 'ou_bob' }, 'ou_alice')).rejects.toMatchObject({ code: 'SCHEDULE_OWNERSHIP_TARGET_FORBIDDEN' });

    f.members.add('ou_bob');
    f.now.value = new Date('2026-09-20T00:00:00.000Z');
    await expect(f.service.decideTransfer(f.id, transfer, 'ou_alice', true)).rejects.toMatchObject(stale);
    expect((await f.definition()).ownership).toMatchObject({ scope: 'personal' });
    expect((await f.definition()).ownership).not.toHaveProperty('transfer');
  });
});
