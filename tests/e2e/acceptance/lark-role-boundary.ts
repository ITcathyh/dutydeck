import { expect, type TestInfo } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchIsolatedTestServer, type TestServerInstance } from './harness';
import { syntheticLark } from './lark-restart';

const appId = 'cli_0000000000000001';

/** 真实服务、真实 PreToolUse Hook 与长连接协议；Agent 是假 CLI，飞书是本地假平台。 */
export async function verifyRoleBoundary(info: TestInfo) {
  const { createRepositories } = await import('@dutydeck/storage');
  const platform = await syntheticLark();
  let server: TestServerInstance | undefined;
  let repos: ReturnType<typeof createRepositories> | undefined;
  try {
    server = await launchIsolatedTestServer({
      prefix: 'dd-role-', listenLark: true,
      beforeLaunch: async ({ dataDir, binDir, sourceRepo }) => {
        writeFileSync(join(binDir, 'recordctl'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(join(dataDir, 'ran.log'))}\n`, { mode: 0o755 });
        repos = createRepositories(join(dataDir, 'dutydeck.db'), { newDatabaseAuthority: 'ledger_v1' });
        await repos.config.set('role.profile.records', JSON.stringify({ id: 'records', name: '记录助手', tools: { read: true, edit: false, execute: true, network: false, subagent: false },
          namedTools: [], commands: ['recordctl get', 'recordctl delete'], writableDirs: [], revision: 1, updatedAt: '2026-01-01T00:00:00.000Z' }));
        await repos.config.set('lark.bots', JSON.stringify([{
          appId, appSecret: 'synthetic', listening: true, name: 'Test bot', defaultAgentId: 'claude-code', workspace: sourceRepo, fullTrustConfirmed: true, permissionMode: 'full-trust',
          riskControlMode: 'off', completionReactionOnly: false, silentProgress: false, memoryEnabled: false, groupToolsEnabled: false, allowedUsers: [{ openId: 'ou_requester' }],
          roleProfileId: 'records', approvalRules: [{ id: 'delete-records', category: { id: 'delete-records', name: '删除记录' }, commands: ['recordctl delete'], approvers: { users: [{ openId: 'ou_approver', name: 'Approver' }] } }]
        }]));
        return { extraEnv: { LARK_OPEN_API_BASE_URL: platform.base } };
      }
    });
    const instance = server, ran = () => existsSync(join(instance.dataDir, 'ran.log')) ? readFileSync(join(instance.dataDir, 'ran.log'), 'utf8').trim().split('\n') : [];
    const replies = (target: string) => JSON.stringify(platform.cards.filter(card => card.target === target).map(card => card.content));
    await expect.poll(platform.connections).toBe(1);

    // 名单里的命令照常执行；没列出的命令在完全信任下也被 Hook 拦下。
    platform.mention('om_allowed', 'look it up [[run: recordctl get 1]]');
    await expect.poll(() => replies('om_allowed'), { timeout: 60_000 }).toContain('TOOL_RAN exit=0');
    platform.mention('om_blocked', 'publish it [[run: touch forbidden]]');
    await expect.poll(() => replies('om_blocked'), { timeout: 60_000 }).toContain('TOOL_BLOCKED');
    expect(replies('om_blocked')).toContain('记录助手');
    expect(existsSync(join(instance.sourceRepo, 'forbidden'))).toBe(false);
    expect(ran()).toEqual(['get 1']);

    // 需要确认的操作先不执行，只私聊给指定的人。
    platform.mention('om_delete', 'clean up [[run: recordctl delete 42]]');
    await expect.poll(() => platform.cards.filter(card => card.receiver).map(card => card.receiver), { timeout: 60_000 }).toEqual(['ou_approver']);
    const approval = platform.cards.find(card => card.receiver)!;
    expect(JSON.stringify(approval.content)).toContain('recordctl delete 42');
    await expect.poll(() => replies('om_delete'), { timeout: 60_000 }).toContain('Approver 确认');
    const value = (decision: string) => approval.content.body.elements.flatMap((item: any) => item.behaviors ?? []).map((item: any) => item.value).find((item: any) => item.decision === decision);
    const approve = value('approve');
    const record = async () => JSON.parse(await repos!.config.get(`lark.risk-approval.${appId}.${approve.risk_request}`) ?? '{}');

    // 发起人自己点不算数。
    platform.click('ou_requester', approval.id, approve);
    await new Promise(done => setTimeout(done, 1_000));
    expect((await record()).status).toBe('pending');
    platform.click('ou_approver', approval.id, approve);
    await expect.poll(ran, { timeout: 90_000 }).toEqual(['get 1', 'delete 42']);
    await expect.poll(async () => (await record()).category?.consumed?.at).toBeGreaterThan(0);
    await expect.poll(() => approval.content.header.title.content).toContain('已批准 · Approver');
    await expect.poll(async () => (await repos!.execution.getTaskExecution((await record()).continuationTaskId))?.task.status, { timeout: 60_000 }).toBe('completed');

    // 批准只管那一次：同样的命令再来一遍要重新确认。
    platform.mention('om_again', 'once more [[run: recordctl delete 42]]');
    await expect.poll(() => platform.cards.filter(card => card.receiver).length, { timeout: 60_000 }).toBe(2);
    expect(ran()).toEqual(['get 1', 'delete 42']);

    // 卡片在服务重启后仍能处理。续跑本身的重启恢复在 category-approvals.test.ts 覆盖。
    const second = platform.cards.filter(card => card.receiver)[1]!;
    const again = second.content.body.elements.flatMap((item: any) => item.behaviors ?? []).map((item: any) => item.value).find((item: any) => item.decision === 'reject');
    await instance.restart();
    await expect.poll(platform.connections).toBe(2);
    platform.click('ou_approver', second.id, again);
    await expect.poll(() => second.content.header.title.content).toBe('已拒绝 · Approver');
    await expect.poll(() => platform.texts.join('\n')).toContain('Approver 拒绝了这次「删除记录」操作，没有执行。');
    expect(ran()).toEqual(['get 1', 'delete 42']);
  } finally {
    if (server) await info.attach('server.log', { body: server.serverLog.join(''), contentType: 'text/plain' });
    await info.attach('cards.json', { body: JSON.stringify(platform.cards, null, 1), contentType: 'application/json' });
    repos?.close();
    try { await server?.cleanup(); } finally { await platform.close(); }
  }
}
