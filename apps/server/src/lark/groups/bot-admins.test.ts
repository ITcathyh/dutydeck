import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { agentConfigSchema, type RepositoryBundle } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { buildApp } from '../../app.js';
import { deleteLarkConfig, saveLarkConfig } from '../../bots/config.js';
import { principalId } from '../../bots/projection.js';
import { createPluginManagementAuthorizer } from '../../plugins/management-auth.js';
import { LarkGroupManager } from './management.js';

const appId = 'cli_one', base = `/api/lark/bots/${appId}/admins`, ownerToken = 'synthetic-owner';
const noGates = { terminalWrite: false, highRisk: false, groupToolsSend: false };

describe('机器人管理员名单', () => {
  let dir: string, repos: RepositoryBundle, manager: LarkGroupManager, app: FastifyInstance, time: Date;
  let onPolicyChanged: ReturnType<typeof vi.fn<() => Promise<void>>>, getContactUser: ReturnType<typeof vi.fn>, batchGetIdByEmail: ReturnType<typeof vi.fn>;
  const people: Record<string, string> = { ou_alice: 'Alice', ou_bob: 'Bob' };
  const createManager = (bundle: RepositoryBundle) => new LarkGroupManager(bundle, { now: () => time, onPolicyChanged, client: config => ({
    checkBotInChat: async () => true,
    getChatPreflightInfo: async () => ({ name: '项目群', chatStatus: 'normal' }),
    getBotInfo: async () => ({ appName: config.appId, openId: 'ou_bot' }),
    checkApplicationIdentity: async () => ({ verified: true, reportedAppId: config.appId, tenantKey: 'synthetic-tenant' }),
    listChats: async () => ({ items: [{ chatId: 'oc_one', name: '项目群', external: false }], hasMore: false }),
    listChatMembers: async () => ({ items: Object.keys(people).map(openId => ({ memberId: openId, openId, name: people[openId], memberType: 'user' })), hasMore: false, securityLimited: false }),
    getUserEmails: async () => [], getContactUser, batchGetIdByEmail
  }) as any });
  const call = async (method: 'GET' | 'POST' | 'DELETE', url = base, payload?: object, headers: Record<string, string> = { authorization: `Bearer ${ownerToken}` }) => {
    const response = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() };
  };
  const add = (user: string) => call('POST', base, { user });
  const interruptAsBob = () => manager.authorize(appId, 'oc_one', 'ou_bob', 'run.interrupt', undefined, { taskRequesterOpenId: 'ou_alice' });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dutydeck-bot-admins-'));
    repos = createRepositories(join(dir, 'state.sqlite')); time = new Date('2026-09-07T00:00:00.000Z');
    onPolicyChanged = vi.fn(async () => {});
    getContactUser = vi.fn(async (openId: string) => people[openId] ? { openId, name: people[openId] } : undefined);
    batchGetIdByEmail = vi.fn(async (email: string) => email === 'bob@example.test' ? 'ou_bob' : undefined);
    await repos.agents.save(agentConfigSchema.parse({ id: 'agent', name: 'agent', command: process.execPath, cwd: dir, protocol: 'pipe' }));
    await saveLarkConfig(repos.config, repos.agents, { appId, appSecret: 'synthetic', defaultAgentId: 'agent', workspace: dir, fullTrustConfirmed: true });
    manager = createManager(repos);
    app = await buildApp({ listAgents: async () => [] } as any, { lark: { config: repos.config, agents: repos.agents, groupManager: manager, listeningDisabled: true,
      authorizeOwner: createPluginManagementAuthorizer({ authEnabled: true, mode: 'token', getToken: async () => ownerToken, getPasswordHash: async () => null }) } });
  });
  afterEach(async () => { await app.close(); repos.close(); await rm(dir, { recursive: true, force: true }); });

  describe('已接入群管理', () => {
    beforeEach(async () => { await manager.sync(appId); await manager.save(appId, 'oc_one', { expectedRevision: 0, patch: {} }); onPolicyChanged.mockClear(); });

    it('添加后立即按管理员判断，移除后下一次操作立即失效', async () => {
      expect(await call('GET')).toEqual({ status: 200, body: { managed: true, admins: [] } });
      expect(await manager.botAdmin(appId, 'ou_bob')).toBe(false);
      expect((await interruptAsBob())?.allowed).toBe(false);

      const added = await add('ou_bob');
      expect(added).toMatchObject({ status: 200, body: { added: true, admin: { openId: 'ou_bob', name: 'Bob', revision: 1 }, admins: [{ openId: 'ou_bob' }] } });
      expect(onPolicyChanged).toHaveBeenCalledTimes(1);
      expect(await manager.botAdmin(appId, 'ou_bob')).toBe(true);
      expect(await interruptAsBob()).toMatchObject({ allowed: true });
      expect((await manager.authorize(appId, 'oc_one', 'ou_bob', 'channel_bot.update'))?.allowed).toBe(true);
      // 不在这个群里的管理员不能操作群里的任务。
      delete people.ou_bob;
      expect((await interruptAsBob())?.allowed).toBe(false);
      people.ou_bob = 'Bob';
      // 高危操作和终端写入另有授权，不随管理员附带。
      for (const action of ['high_risk.execute', 'terminal.write'] as const) expect((await manager.authorize(appId, 'oc_one', 'ou_bob', action))?.allowed).toBe(false);
      // 群里的后续操作会登记身份，不能把姓名写回 open_id。
      expect((await call('GET')).body.admins).toEqual([expect.objectContaining({ name: 'Bob' })]);

      const { principalId: id, revision } = added.body.admin;
      expect(await call('DELETE', `${base}/${id}?expectedRevision=${revision}`)).toEqual({ status: 200, body: { managed: true, admins: [] } });
      expect(onPolicyChanged).toHaveBeenCalledTimes(2);
      expect(await manager.botAdmin(appId, 'ou_bob')).toBe(false);
      expect((await interruptAsBob())?.allowed).toBe(false);
    });

    it('邮箱解析成功才添加，重启后名单还在', async () => {
      expect(await add(' bob@example.test ')).toMatchObject({ status: 200, body: { added: true, admin: { openId: 'ou_bob', name: 'Bob' } } });
      expect(batchGetIdByEmail).toHaveBeenCalledWith('bob@example.test');
      const reopened = createRepositories(join(dir, 'state.sqlite'));
      try { expect(await createManager(reopened).botAdmin(appId, 'ou_bob')).toBe(true); } finally { reopened.close(); }
    });

    it.each([
      ['别的应用的 open_id 或机器人', 'ou_foreign', undefined, 400, 'LARK_USER_NOT_FOUND', '机器人也不能当管理员'],
      ['飞书明确说 open_id 跨应用', 'ou_bob', { code: 99992361 }, 400, 'LARK_USER_NOT_FOUND', '所属应用'],
      ['不在通讯录可见范围', 'ou_bob', { code: 41050 }, 400, 'LARK_USER_NOT_VISIBLE', '可见范围'],
      ['缺少通讯录权限', 'ou_bob', { code: 99991672 }, 409, 'LARK_CONTACT_PERMISSION_REQUIRED', '通讯录权限'],
      ['网络失败', 'ou_bob', {}, 502, 'LARK_USER_LOOKUP_FAILED', '没有添加'],
      ['邮箱查不到', 'nobody@example.test', undefined, 400, 'LARK_USER_NOT_FOUND', '邮箱'],
      ['只写了邮箱前缀', 'bob', undefined, 400, 'INVALID_INPUT', '完整邮箱'],
      ['空值', ' ', undefined, 400, 'INVALID_INPUT', '请填写']
    ] as const)('%s时不添加并说明原因', async (_name, user, failure, status, code, message) => {
      if (failure) getContactUser.mockRejectedValue(Object.assign(new Error('lookup failed'), failure));
      expect(await add(user)).toEqual({ status, body: { error: expect.objectContaining({ code, message: expect.stringContaining(message) }) } });
      expect((await call('GET')).body.admins).toEqual([]);
      expect(onPolicyChanged).not.toHaveBeenCalled();
    });

    it('重复添加不改动；并发添加只有一次生效', async () => {
      const results = await Promise.all([add('ou_bob'), add('bob@example.test'), add('ou_bob')]);
      expect(results.map(result => result.status)).toEqual([200, 200, 200]);
      expect(results.filter(result => result.body.added)).toHaveLength(1);
      expect(await add('ou_bob')).toMatchObject({ status: 200, body: { added: false, admin: { revision: 1 }, admins: [{ openId: 'ou_bob' }] } });
      expect(onPolicyChanged).toHaveBeenCalledTimes(1);
    });

    it('批准高风险操作要另外允许，移除后重新添加不带回来', async () => {
      const highRisk = async () => (await manager.authorize(appId, 'oc_one', 'ou_bob', 'high_risk.execute'))?.allowed;
      const { revision } = (await add('ou_bob')).body.admin;
      expect(await highRisk()).toBe(false);
      expect(await manager.highRiskOpenIds(appId, 'oc_one')).toEqual([]);
      expect(await call('POST', base, { user: 'ou_bob', highRisk: true, expectedRevision: revision })).toMatchObject({ status: 200, body: { added: false, admin: { highRisk: true, revision: 2 } } });
      expect(onPolicyChanged).toHaveBeenCalledTimes(2);
      expect(await highRisk()).toBe(true);
      expect(await manager.highRiskOpenIds(appId, 'oc_one')).toEqual(['ou_bob']);
      // 不带这一项再添加一次不会收回，也不改动。
      expect(await add('ou_bob')).toMatchObject({ body: { added: false, admin: { highRisk: true, revision: 2 } } });
      const id = principalId(appId, 'ou_bob');
      await call('DELETE', `${base}/${id}?expectedRevision=2`);
      // 旧页面上的「允许」不会把已经移除的人加回来。
      expect(await call('POST', base, { user: 'ou_bob', highRisk: true, expectedRevision: 2 })).toMatchObject({ status: 409, body: { error: { code: 'LARK_BOT_ADMIN_CONFLICT' } } });
      expect(await manager.botAdmin(appId, 'ou_bob')).toBe(false);
      expect(await add('ou_bob')).toMatchObject({ body: { added: true, admin: { highRisk: false } } });
      expect(await highRisk()).toBe(false);
    });

    it('修订号过期时拒绝移除，已经移除的说明不在名单里', async () => {
      const { principalId: id } = (await add('ou_bob')).body.admin;
      const role = (await repos.roleAssignments.listByScope((await manager.owner(appId))!.channelBotId))[0]!;
      await repos.roleAssignments.update(role.id, { expectedRevision: 1, actionGates: { ...noGates, highRisk: true } });
      expect(await call('DELETE', `${base}/${id}?expectedRevision=1`)).toMatchObject({ status: 409, body: { error: { code: 'LARK_BOT_ADMIN_CONFLICT' } } });
      expect(await manager.botAdmin(appId, 'ou_bob')).toBe(true);
      expect((await call('DELETE', `${base}/${id}`)).status).toBe(400);
      expect((await call('DELETE', `${base}/${id}?expectedRevision=2`)).status).toBe(200);
      expect(await call('DELETE', `${base}/${id}?expectedRevision=3`)).toMatchObject({ status: 404, body: { error: { code: 'LARK_BOT_ADMIN_NOT_FOUND' } } });
      // 重新添加沿用原记录，但不带回以前的高风险授权。
      expect(await add('ou_bob')).toMatchObject({ body: { added: true, admin: { principalId: id, revision: 4 } } });
      expect(await repos.roleAssignments.get(role.id)).toMatchObject({ state: 'active', actionGates: noGates });
    });

    it('已过期的管理员不列出，重新添加后长期有效', async () => {
      const { channelBotId } = (await manager.owner(appId))!;
      await repos.roleAssignments.create({ id: 'old', channelBotId, principalId: principalId(appId, 'ou_bob'), role: 'admin', operateScope: 'none', actionGates: noGates, expiresAt: '2026-09-08T00:00:00.000Z' });
      expect((await call('GET')).body.admins).toMatchObject([{ expiresAt: '2026-09-08T00:00:00.000Z' }]);
      time = new Date('2026-09-09T00:00:00.000Z');
      expect((await call('GET')).body.admins).toEqual([]);
      expect((await add('ou_bob')).body.admin).not.toHaveProperty('expiresAt');
      expect(await manager.botAdmin(appId, 'ou_bob')).toBe(true);
    });

    it('任务凭证和没有安装管理员凭据的请求都读不到、改不了', async () => {
      const { principalId: id } = (await add('ou_bob')).body.admin;
      const denied: Array<Record<string, string>> = [{}, { authorization: 'Bearer v1.session' }, { authorization: 'Bearer group-admin' },
        ...['x-dutydeck-tool-turn', 'x-dutydeck-work-turn', 'x-dutydeck-result-turn'].map(name => ({ authorization: `Bearer ${ownerToken}`, [name]: 'turn' }))];
      for (const headers of denied) {
        expect((await call('GET', base, undefined, headers)).status).toBe(403);
        expect((await call('POST', base, { user: 'ou_alice' }, headers)).status).toBe(403);
        expect((await call('DELETE', `${base}/${id}?expectedRevision=1`, undefined, headers)).status).toBe(403);
      }
      expect((await call('GET')).body.admins).toMatchObject([{ openId: 'ou_bob', revision: 1 }]);
    });

    it('没有接入安装管理员判断时一律拒绝', async () => {
      const bare = await buildApp({ listAgents: async () => [] } as any, { lark: { config: repos.config, agents: repos.agents, groupManager: manager, listeningDisabled: true } });
      try { expect((await bare.inject({ method: 'POST', url: base, payload: { user: 'ou_bob' } })).statusCode).toBe(403); } finally { await bare.close(); }
    });

    it('核对身份期间机器人被删除时不留下授权', async () => {
      getContactUser.mockImplementationOnce(async (openId: string) => { await deleteLarkConfig(repos.config, appId); return { openId, name: 'Bob' }; });
      const { channelBotId } = (await manager.owner(appId))!;
      expect((await add('ou_bob')).status).toBe(409);
      expect(await repos.roleAssignments.listByScope(channelBotId)).toEqual([]);
    });
  });

  it('没接入群管理的机器人不改判断方式，也不能设置管理员', async () => {
    expect(await call('GET')).toEqual({ status: 200, body: { managed: false, admins: [] } });
    expect(await add('ou_bob')).toMatchObject({ status: 409, body: { error: { code: 'LARK_GROUP_SYNC_REQUIRED' } } });
    expect(getContactUser).not.toHaveBeenCalled();
    expect(await manager.botAdmin(appId, 'ou_bob')).toBeUndefined();
    expect((await call('GET', '/api/lark/bots/cli_absent/admins')).status).toBe(404);
  });
});
