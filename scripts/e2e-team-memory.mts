// 团队记忆页面的浏览器验收：开启开关并保存 → 确认一条约定 → 处理一组说法冲突 → 刷新后状态还在。
// 边界：群消息与整理结果直接写进存储，不调用模型和飞书；Chromium、Fastify HTTP、SQLite、Runtime 与 Web 构建产物都是真实的。
import { defaultDriverProviders } from '../apps/server/src/driver-providers.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig, TeamMemoryOperation } from '@dutydeck/shared';
import { buildApp } from '../apps/server/src/app.js';
import { readLarkConfig, saveLarkConfig } from '../apps/server/src/bots/config.js';
import { chatFactsKey } from '../apps/server/src/bots/group-facts.js';
import { TeamMemoryOrganizer } from '../apps/server/src/team-memory/organizer.js';
import { TeamMemory, type TeamMemoryChannel } from '../apps/server/src/team-memory/service.js';
import { ArtifactLogger, captureBrowserArtifacts, createCleanup, getGitMetadata, resolveArtifactDir, runLarkScenario } from './lark-e2e-shared.mts';

const scenario = 'e2e-team-memory';
const startTime = Date.now();
const results: string[] = [];
const passed = (message: string) => { results.push(message); console.log(`PASS ${message}`); };
const artifactDir = await resolveArtifactDir(scenario);
const logger = new ArtifactLogger(artifactDir);
const gitMeta = await getGitMetadata();

let directory: string | undefined;
let repos: ReturnType<typeof createRepositories> | undefined;
let runtime: DutydeckRuntime | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let organizer: TeamMemoryOrganizer | undefined;
let browser: import('@playwright/test').Browser | undefined;
let context: import('@playwright/test').BrowserContext | undefined;
const doCleanup = createCleanup(async (isFailure, step) => {
  await step('captureBrowserArtifacts', () => captureBrowserArtifacts(context, artifactDir, { isFailure }));
  await step('browser.close', () => browser?.close());
  await step('organizer.close', () => organizer?.close());
  await step('app.close', () => app?.close());
  await step('runtime.shutdown', () => runtime?.shutdown());
  await step('repos.close', () => repos?.close());
  await step('rm', () => directory && rm(directory, { recursive: true, force: true }));
}, logger);

async function writeResultFile(passedFlag: boolean, err?: Error) {
  await writeFile(resolve(artifactDir, 'result.json'), JSON.stringify({
    scenario, boundary: 'synthetic_lark', testedAt: new Date().toISOString(), node: process.version,
    gitCommit: gitMeta.commit, gitDirty: gitMeta.dirty, passed: passedFlag, durationMs: Date.now() - startTime, results,
    externalBoundaries: 'seeded team memory items, no model or Feishu calls; real Chromium/Fastify/SQLite/Runtime/Web build',
    artifactDir, ...(err ? { error: err.stack || err.message } : {})
  }, null, 2) + '\n', 'utf8').catch(() => {});
}

async function runTest() {
  directory = await mkdtemp(join(tmpdir(), 'dutydeck-team-memory-e2e-'));
  const workspace = join(directory, 'project');
  await mkdir(workspace, { recursive: true });
  repos = createRepositories(join(directory, 'state.sqlite'), { mode: 'runtime', newDatabaseAuthority: 'ledger_v1' });
  runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders() });
  // 命令只会被 Web 的模型探测调用，必须立即退出。
  const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: ['-e', 'process.exit(0)'], protocol: 'acp', cwd: workspace, env: {}, permissionMode: 'ask', timeout: 30, capabilities: { pause: false, resume: true }, builtin: false };
  await repos.agents.save(agent);
  await runtime.initialize([agent]);

  const appId = 'cli_memory', chatId = 'oc_memory';
  await saveLarkConfig(repos.config, repos.agents, { appId, appSecret: 'synthetic_cli_memory', name: '记忆助手', defaultAgentId: agent.id, workspace, fullTrustConfirmed: true, listening: true });
  await repos.config.set(chatFactsKey(appId, chatId), JSON.stringify({ name: '示例值班群', external: false, observedAt: new Date().toISOString() }));
  const store = repos.teamMemory, now = Date.now();
  let sequence = 0;
  const record = (operation: Omit<TeamMemoryOperation, 'sources'> & { content: string }) => {
    const messageId = `om_memory_${++sequence}`;
    store.enqueue([{ appId, chatId, messageId, senderId: 'ou_alice', text: operation.content, topic: messageId, sentAt: now }], now);
    return store.commit({ appId, messageIds: [messageId], names: { ou_alice: '成员甲' }, chatNames: { [chatId]: '示例值班群' }, now,
      operations: [{ ...operation, sources: [messageId] }] })!.added[0]!;
  };
  const rule = record({ op: 'new', kind: 'rule', content: '示例环境扩容超过一倍要先在群里说一声。' });
  const earlier = record({ op: 'new', kind: 'fact', content: '示例日报每天 9 点生成。' });
  const later = record({ op: 'conflict', target: earlier, kind: 'fact', content: '示例日报每天 10 点生成。' });

  const channel: TeamMemoryChannel = {
    bots: async () => [(await readLarkConfig(repos!.config, appId))!], bot: async () => readLarkConfig(repos!.config, appId),
    refresh: async () => {}, isAdmin: async () => false, names: async () => ({}), history: async () => []
  };
  const memory = new TeamMemory({ store, config: repos.config, channel, log: { warn() {} } });
  organizer = new TeamMemoryOrganizer(memory, { refusal: async () => undefined, resolve: async () => ({ agentId: agent.id, ready: true }), run: async () => '{"items":[]}' });
  app = await buildApp(runtime, {
    webRoot: resolve('apps/web/dist'),
    auth: { mode: 'local', localOnly: true, getToken: async () => null },
    lark: { config: repos.config, agents: repos.agents, runtime, listeningDisabled: true },
    teamMemory: { memory, organizer, authorize: async () => true }
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing acceptance server address');
  const base = `http://127.0.0.1:${address.port}`;

  const { chromium, expect } = await import('@playwright/test');
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  if (process.env.CI) await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  const open = async () => {
    await page.goto(base);
    await page.getByRole('button', { name: /^机器人/ }).first().click();
    await page.getByRole('button').filter({ has: page.locator('strong', { hasText: /^记忆助手$/ }) }).click();
  };
  const entry = (number: number) => page.getByRole('listitem', { name: `条目 #${number}`, exact: true });
  const enabled = page.getByRole('checkbox', { name: '启用团队记忆' });

  await open();
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  // 条目面板按已保存的开关自动展开。
  await expect(entry(rule)).toContainText('待管理员确认');
  assert.equal((await readLarkConfig(repos.config, appId))?.teamMemoryEnabled, true);
  passed('开启团队记忆并保存后，条目面板展开');

  await page.getByRole('button', { name: `确认 #${rule}`, exact: true }).click();
  await expect(entry(rule)).toContainText('使用中');
  passed('确认一条约定后状态变为使用中');

  const conflict = page.getByRole('group', { name: `说法冲突 #${earlier} #${later}` });
  await conflict.getByRole('button', { name: `保留这条 #${later}`, exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await expect(entry(later)).toContainText('使用中');
  await expect(entry(earlier)).toContainText('已移除');
  passed('冲突组里保留一条后，另一条移除');

  await page.reload();
  await open();
  await expect(enabled).toBeChecked();
  await expect(entry(rule)).toContainText('使用中');
  await expect(entry(later)).toContainText('使用中');
  await expect(entry(earlier)).toContainText('已移除');
  await expect(page.getByRole('group', { name: /^说法冲突/ })).toHaveCount(0);
  passed('刷新后开关和条目状态保持不变');
}

await runLarkScenario({ scenario, timeoutMs: 150_000, artifactDir, runTest, doCleanup, writeResultFile });
