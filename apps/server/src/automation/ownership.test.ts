import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, waitFixture } from './waits.test-helpers.js';

afterEach(cleanup);

const hourly = { name: '每小时巡检', prompt: '检查一次', trigger: { kind: 'interval' as const, everySeconds: 3_600, anchorAt: '2026-09-12T00:00:00.000Z' }, timezone: 'Asia/Shanghai',
  dstPolicy: { gap: 'skip' as const, overlap: 'first' as const }, condition: { kind: 'always' as const }, mode: 'session' as const };

async function groupFixture(ownership: Record<string, unknown> | null = {}) {
  const f = await waitFixture();
  const created = await f.service.createSchedule(f.main.id, { ...hourly, ...(ownership ? { ownership: { scope: 'group', ...ownership } } : {}) } as never, 'ou_alice');
  const definition = (actor = 'installation_owner') => f.service.getScheduleDefinition(f.main.id, created.id, actor);
  const update = async (patch: Record<string, unknown>, actor: string) => f.service.updateSchedule(f.main.id, created.id, { expectedRevision: (await definition()).revision, ...patch }, actor);
  const runNext = async () => {
    const before = f.dispatched.length;
    await f.advance(60);
    const next = f.dispatched[before];
    if (next) { f.settle(next.id); await f.tick(); }
    return next;
  };
  return { ...f, get service() { return f.service; }, id: created.id, definition, update, runNext };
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

describe('group-owned schedules', () => {
  it('make the first member who confirms responsible and run as whoever confirmed', async () => {
    const f = await groupFixture();
    await expect(f.update({ enabled: true }, 'installation_owner')).rejects.toMatchObject({ code: 'SCHEDULE_OWNERSHIP_MEMBER_REQUIRED' });
    await f.update({ enabled: true }, 'ou_bob');
    expect((await f.definition()).ownership).toMatchObject({ scope: 'group', responsibleId: 'ou_bob', accepted: true, runsAs: 'ou_bob', lastChange: { actorId: 'ou_bob', action: '启用' } });
    expect(await f.runNext()).toMatchObject({ actor: 'ou_bob' });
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

  it('are taken over by the accepted responsible person when the executor leaves, and say so once', async () => {
    const f = await groupFixture();
    await f.update({ enabled: true }, 'ou_bob');
    await f.update({ prompt: '检查两次' }, 'ou_alice');
    await f.update({ enabled: true }, 'ou_alice');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_alice' });
    f.members.delete('ou_alice');
    expect(await f.runNext()).toMatchObject({ actor: 'ou_bob' });
    expect(await f.definition()).toMatchObject({ enabled: true, ownership: { runsAs: 'ou_bob', lastChange: { action: '接手执行' } } });
    await f.runNext();
    expect(f.notices.filter(item => item.text.includes('改由负责人'))).toEqual([{ kind: 'problem', text: expect.stringContaining('{@ou_bob}') }]);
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

  it('also apply to waits: the responsible person carries on when the creator has left', async () => {
    const f = await waitFixture();
    const wait = await f.create({ kind: 'reply' }, { ownership: { scope: 'group' } });
    await f.enable(wait.id, 'ou_bob');
    const { revision } = await f.view(wait.id);
    await f.service.updateSchedule(f.main.id, wait.id, { expectedRevision: revision, prompt: '改一下要求' }, 'ou_alice');
    await f.enable(wait.id, 'ou_alice');
    f.members.delete('ou_alice');
    await f.observe(f.message({ senderOpenId: 'ou_carol' }));
    expect(f.dispatched).toMatchObject([{ actor: 'ou_bob', prompt: expect.stringContaining('改一下要求') }]);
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
