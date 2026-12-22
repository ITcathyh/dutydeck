import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ConfigRepository } from '@dutydeck/shared';
import { currentProcessIdentity } from '@dutydeck/storage/helpers';
import { LarkAppCreationJobManager } from './app-creation.js';
import { configureLarkOpenPlatformApp, LARK_COMMON_TENANT_SCOPES, LARK_REQUIRED_EVENTS, LarkOpenPlatformConfigurationError } from './configurator.js';
import { OpenPlatformRequestError, OpenPlatformSessionError, OpenPlatformSessionExpiredError, type ConnectedOpenPlatformSession, type ConnectOpenPlatformSessionOptions } from './session.js';
import { readLarkConfig, saveLarkConfig } from '../../bots/config.js';
import '../../../../../tests/support/wait-for-defaults.js';

const id = 'dfe543ed-a565-46af-8f04-552fd038df58';
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
function harness() {
  const records = new Map<string, string>();
  const config: ConfigRepository = {
    get: vi.fn(async key => records.get(key)),
    set: vi.fn(async (key, value) => { records.set(key, value); }),
    compareAndSet: vi.fn(async (key, expected, value) => { if (records.get(key) !== expected) return false; records.set(key, value); return true; }),
  };
  const postJson = vi.fn(async (path: string, _body?: unknown): Promise<unknown> => {
    if (path.includes('upsert_by_template')) return { data: { ClientID: 'cli_created' } };
    if (path.includes('/secret/')) {
      expect(JSON.parse(records.get(`lark.app_creation.${id}`)!)).toMatchObject({ appId: 'cli_created' });
      return { data: { secret: 'test-private-secret' } };
    }
    throw new Error('unexpected endpoint');
  });
  const postForm = vi.fn(async (_path: string, _body: FormData): Promise<unknown> => ({ data: { url: 'https://example.invalid/icon.png' } }));
  const connected: ConnectedOpenPlatformSession = { source: 'qr_login', client: { apiOrigin: 'https://open.feishu.cn', postJson, postForm }, owner: { userId: 'private-user', userName: 'Alice', tenantId: 'private-tenant', tenantName: 'Acme' } };
  const connect = vi.fn(async (options: ConnectOpenPlatformSessionOptions = {}) => {
    await options.onQrUpdate?.({ status: 'waiting_for_scan', qrPayload: 'private-qr-token' });
    return connected;
  });
  const configure = vi.fn<typeof configureLarkOpenPlatformApp>(async () =>
    ({ status: 'ready', scopeCount: 16, skippedScopes: [], eventCount: 1, callbackCount: 1, versionId: 'v1' }));
  const syncSlashCommands = vi.fn(async (_input: { appId: string; appSecret: string }) => ({ created: [], updated: [] }));
  const options = { config, connect, configure, syncSlashCommands, qrDataUrl: vi.fn(async () => 'data:image/png;base64,private-qr') };
  const manager = new LarkAppCreationJobManager(options);
  return { records, config, connected, connect, configure, syncSlashCommands, postJson, postForm, options, manager };
}

it('creates once, durably saves credentials privately and configures creator visibility', async () => {
  const h = harness();
  const [first, second] = await Promise.all([h.manager.start(id, 'My Bot'), h.manager.start(id, 'My Bot')]);
  expect(first.id).toBe(id);
  expect(second.id).toBe(id);
  await h.manager.wait(id);
  const job = await h.manager.get(id);
  expect(job).toMatchObject({ status: 'completed', botSaved: true, appId: 'cli_created', accountName: 'Alice', tenantName: 'Acme' });
  expect(h.connect).toHaveBeenCalledOnce();
  expect(h.connect.mock.calls[0]![0]).toMatchObject({ forceLogin: false });
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
  expect(h.postJson.mock.calls[0]![1]).toMatchObject({
    cid: id, appManifestTemplateID: 'developer_console',
    createAppUserCustomField: { i18n: { zh_cn: { name: 'My Bot', description: 'dutydeck bot 助手' } } }
  });
  expect(h.postForm.mock.calls[0]![1].get('uploadType')).toBe('4');
  expect(h.configure).toHaveBeenCalledWith(h.connected.client, 'cli_created', { creatorUserId: 'private-user', newApp: true, onStep: expect.any(Function) });
  expect(await readLarkConfig(h.config, 'cli_created')).toMatchObject({ name: 'My Bot', appSecret: 'test-private-secret', listening: false });
  for (const value of [JSON.stringify(job), h.records.get(`lark.app_creation.${id}`)!]) {
    for (const secret of ['test-private-secret', 'private-user', 'private-tenant', 'private-qr']) expect(value).not.toContain(secret);
  }
  const restarted = new LarkAppCreationJobManager(h.options);
  expect(await restarted.start(id, 'Ignored duplicate name')).toMatchObject({ status: 'completed', name: 'My Bot' });
  expect(h.connect).toHaveBeenCalledOnce();
});

it('renders the real default QR on the first app-creation scan', async () => {
  const h = harness();
  const manager = new LarkAppCreationJobManager({ ...h.options, qrDataUrl: undefined });
  h.connect.mockImplementation(async options => {
    await options?.onQrUpdate?.({ status: 'waiting_for_scan', qrPayload: 'app-creation-qr-fixture' });
    const waiting = await manager.get(id);
    const { default: QRCode } = await import('qrcode');
    expect(waiting?.qrDataUrl).toBe(await QRCode.toDataURL('app-creation-qr-fixture'));
    return h.connected;
  });
  await manager.start(id, 'My Bot');
  await manager.wait(id);
  expect(await manager.get(id)).toMatchObject({ status: 'completed' });
});

it('distinguishes a confirmed scan followed by a session failure from icon upload failure', async () => {
  const login = harness();
  login.connect.mockImplementation(async options => {
    await options?.onQrUpdate?.({ qrPayload: 'qr', status: 'scan_confirmed' });
    throw new OpenPlatformSessionError('console', new Error('private-credential-canary'));
  });
  await login.manager.start(id, 'Bot'); await login.manager.wait(id);
  expect(await login.manager.get(id)).toMatchObject({ status: 'failed', scanConfirmed: true, retryable: true, error: expect.stringContaining('扫码后无法建立飞书开放平台会话') });
  expect(JSON.stringify(await login.manager.get(id))).not.toContain('private-credential-canary');
  expect(login.postForm).not.toHaveBeenCalled();

  const icon = harness();
  icon.postForm.mockRejectedValueOnce(new Error('private-credential-canary'));
  await icon.manager.start(id, 'Bot'); await icon.manager.wait(id);
  expect(await icon.manager.get(id)).toMatchObject({ status: 'failed', retryable: true, error: expect.stringContaining('登录已完成，但机器人图标上传失败') });
  expect(icon.postJson).not.toHaveBeenCalled();
});

it.each(['login', 'qr', 'upload'] as const)('cancels during %s without creating after an awaited callback returns', async stage => {
  const h = harness();
  const gate = deferred<void>();
  if (stage === 'login') h.connect.mockImplementation(async () => { await gate.promise; return h.connected; });
  if (stage === 'qr') h.options.qrDataUrl.mockImplementation(async () => { await gate.promise; return 'data:image/png;base64,late'; });
  if (stage === 'upload') h.postForm.mockImplementation(async () => { await gate.promise; return { data: { url: 'icon' } }; });
  await h.manager.start(id, 'Bot');
  await vi.waitFor(() => expect(stage === 'upload' ? h.postForm : stage === 'qr' ? h.options.qrDataUrl : h.connect).toHaveBeenCalled());
  expect(await h.manager.cancel(id)).toMatchObject({ status: 'cancelled' });
  gate.resolve();
  await h.manager.wait(id);
  expect(h.postJson).not.toHaveBeenCalled();
  expect(await h.manager.get(id)).toMatchObject({ status: 'cancelled' });
  expect(await h.manager.get(id)).not.toHaveProperty('qrDataUrl');
});

it('refuses cancellation once template creation starts', async () => {
  const h = harness(); const gate = deferred<unknown>();
  h.postJson.mockImplementationOnce(() => gate.promise);
  await h.manager.start(id, 'Bot');
  await vi.waitFor(() => expect(h.postJson).toHaveBeenCalledOnce());
  await expect(h.manager.cancel(id)).rejects.toMatchObject({ statusCode: 409 });
  gate.resolve({ data: { ClientID: 'cli_created' } });
  await h.manager.wait(id);
});

it.each([
  ['network', new Error('secret=private-upstream-value'), false],
  ['server', new OpenPlatformRequestError('private-upstream-value', 503), false],
  ['timeout', new OpenPlatformRequestError('timeout', 408), false],
  ['business', new OpenPlatformRequestError('rejected', 200, 17), true],
  ['not found', new OpenPlatformRequestError('rejected', 404), true],
] as const)('treats %s creation failure conservatively', async (_label, failure, retryable) => {
  const h = harness(); h.postJson.mockRejectedValueOnce(failure);
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable });
  expect(JSON.stringify(await h.manager.get(id))).not.toContain('private-upstream-value');
  if (!retryable) await expect(h.manager.retry(id)).rejects.toMatchObject({ statusCode: 409 });
});

it('reports a half-expired console session as retryable with the re-scan message', async () => {
  // 建应用后配置阶段，管理接口返回 passport 登出信号：configurator 透传 session_expired。
  const h = harness();
  h.configure.mockRejectedValueOnce(new LarkOpenPlatformConfigurationError('session_expired', '飞书开放平台登录已失效，请重新扫码。'));
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({
    status: 'failed', botSaved: true, retryable: true,
    error: expect.stringContaining('飞书开放平台登录已失效，请重新扫码。（session_expired）'),
  });

  // 直接打 client（读 secret）撞上会话层抛出的 OpenPlatformSessionExpiredError 时同样可重试。
  const direct = harness();
  direct.postJson.mockImplementation(async (path: string) => {
    if (path.includes('upsert_by_template')) return { data: { ClientID: 'cli_created' } };
    if (path.includes('/secret/')) throw new OpenPlatformSessionExpiredError();
    throw new Error('unexpected endpoint');
  });
  await direct.manager.start(id, 'Bot'); await direct.manager.wait(id);
  expect(await direct.manager.get(id)).toMatchObject({
    status: 'failed', appId: 'cli_created', retryable: true,
    error: expect.stringContaining('飞书开放平台登录已失效，请重新扫码。'),
  });
});

it('keeps the submitted version and forbids retry when the post-commit status read expires', async () => {
  const h = harness();
  const calls: string[] = [];
  const versions: Array<{ versionId: string; appVersion: string; versionStatus: number }> = [];
  let lastBody: Record<string, any> | undefined;
  let expired = false;
  let commits = 0;
  h.connected.client.postJson = vi.fn(async (path: string, body?: Record<string, any>): Promise<any> => {
    calls.push(path);
    if (path.includes('/manifest/upsert_by_template')) return { data: { ClientID: 'cli_created' } };
    if (path.includes('/secret/')) return { data: { secret: 'synthetic-secret' } };
    if (path.includes('/scope/all/')) return { data: { appScopeList: LARK_COMMON_TENANT_SCOPES.map((name, index) => ({ id: `scope-${index}`, name, status: 5 })) } };
    if (path.includes('/scope/update/') || path.includes('/robot/switch/') || path.includes('/event/switch/')) return { code: 0 };
    if (path.includes('/event/')) return { data: { eventMode: 4, appEvents: [...LARK_REQUIRED_EVENTS] } };
    if (path.includes('/callback/')) return { data: { callbackMode: 4, callbacks: ['card.action.trigger'] } };
    if (path.includes('/privilege/all/')) return { data: { privileges: [] } };
    if (path.includes('/app_version/list/')) {
      if (commits === 1 && !expired) { expired = true; throw new OpenPlatformSessionExpiredError(); }
      return { data: { versions: structuredClone(versions) } };
    }
    if (path.includes('/app_version/create/')) {
      lastBody = body;
      const versionId = `version-${versions.length + 1}`;
      versions.push({ versionId, appVersion: body!.appVersion, versionStatus: 0 });
      return { data: { versionId } };
    }
    if (path.includes('/app_version/detail/')) return { data: { versionId: versions.at(-1)!.versionId, versionStatus: 0,
      visibleRange: { whiteList: lastBody!.visibleSuggest, blackList: lastBody!.blackVisibleSuggest },
      changeAppShareConfig: { b2cShareSplitConfigSuggest: { b2cGroupChatShareEnable: false, b2cP2PChatShareEnable: false, b2cP2PChatNeedAudit: false } } } };
    if (path.includes('/approval_nodes/get/')) return { data: { applyInstanceInfo: { applyNodes: [{ nodeName: 'automatic', nodeType: 'Auto approved', nodeUser: [] }] } } };
    if (path.includes('/publish/commit/')) { commits++; versions.at(-1)!.versionStatus = 2; return { code: 0 }; }
    throw new Error(`Unexpected synthetic endpoint: ${path}`);
  });
  const manager = new LarkAppCreationJobManager({ ...h.options, configure: configureLarkOpenPlatformApp });
  await manager.start(id, 'Review Bot'); await manager.wait(id);
  expect(commits).toBe(1);
  expect(versions).toHaveLength(1);
  expect(await manager.get(id)).toMatchObject({ status: 'failed', retryable: false, appId: 'cli_created', versionId: 'version-1', publishAttempted: true,
    error: expect.stringContaining('发布结果待确认') });
  await expect(manager.retry(id)).rejects.toMatchObject({ statusCode: 409 });
  expect(await manager.start(id, 'Ignored duplicate name')).toMatchObject({ status: 'failed', versionId: 'version-1', publishAttempted: true });
  expect(commits).toBe(1);
  expect(versions.map(version => version.appVersion)).toEqual(['0.0.1']);
  expect(calls.filter(path => path.includes('/manifest/upsert_by_template'))).toHaveLength(1);
});

it('does not recreate after a successful response without an app ID', async () => {
  const h = harness(); h.postJson.mockResolvedValueOnce({ code: 0, data: {} });
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable: false });
  await h.manager.start(id, 'Bot');
  expect(h.connect).toHaveBeenCalledOnce();
});

it('retries secret retrieval after restart using the same app and original owner', async () => {
  const h = harness(); h.postJson.mockImplementationOnce(async () => ({ data: { appId: 'cli_created' } })).mockRejectedValueOnce(new Error('secret read failed'));
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', appId: 'cli_created', retryable: true });
  const restarted = new LarkAppCreationJobManager(h.options);
  await restarted.retry(id); await restarted.wait(id);
  expect(await restarted.get(id)).toMatchObject({ status: 'completed', botSaved: true });
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
});

it('refuses a different scanned owner on retry', async () => {
  const h = harness(); h.postJson.mockImplementationOnce(async () => ({ data: { appId: 'cli_created' } })).mockRejectedValueOnce(new Error());
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  h.connected.owner.userId = 'another-owner';
  await h.manager.retry(id); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable: true });
  expect(h.configure).not.toHaveBeenCalled();
  expect(h.postJson).toHaveBeenCalledTimes(2);
});

it('preserves an already-saved app and never replays uncertain configuration', async () => {
  const h = harness();
  await saveLarkConfig(h.config, undefined, { stage: 'lark', appId: 'cli_created', appSecret: 'user-edited-secret', name: 'Edited Bot', listening: false });
  h.configure.mockRejectedValueOnce(new Error('private publish error'));
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', botSaved: true, retryable: false });
  expect(await readLarkConfig(h.config, 'cli_created')).toMatchObject({ name: 'Edited Bot', appSecret: 'user-edited-secret' });
  expect(h.postJson.mock.calls.some(([path]) => path.includes('/secret/'))).toBe(false);
  await expect(h.manager.retry(id)).rejects.toMatchObject({ statusCode: 409 });
});

it.each(['scope_verification_failed', 'privilege_read_failed', 'privilege_update_failed', 'privilege_verification_failed', 'draft_read_failed', 'draft_visibility_mismatch', 'approval_prediction_failed', 'approval_prediction_unreadable', 'publish_requires_review'] as const)('resumes the same saved app after %s', async code => {
  const h = harness();
  h.configure.mockRejectedValueOnce(new LarkOpenPlatformConfigurationError(code, '必需应用权限未加入待发布草稿'));
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({
    status: 'failed', botSaved: true, retryable: true,
    error: expect.stringContaining(`必需应用权限未加入待发布草稿（${code}）`),
  });
  const restarted = new LarkAppCreationJobManager(h.options);
  await restarted.retry(id); await restarted.wait(id);
  expect(await restarted.get(id)).toMatchObject({ status: 'completed', appId: 'cli_created' });
  expect(h.configure).toHaveBeenCalledTimes(2);
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('/secret/'))).toHaveLength(1);
});

it('preserves a submitted review as a distinct terminal state without replaying publication', async () => {
  const h = harness();
  h.configure.mockImplementationOnce(async (_client, _appId, options) => {
    await options?.onStep?.('scope_update', { skippedScopes: ['im:pin'] });
    await options?.onStep?.('publish_commit', { versionId: 'review-version' });
    throw new LarkOpenPlatformConfigurationError('publish_pending_review', '应用版本已提交，正在等待飞书管理员审核');
  });
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  const restarted = new LarkAppCreationJobManager(h.options);
  expect(await restarted.get(id)).toMatchObject({ status: 'pending_review', appId: 'cli_created', botSaved: true, retryable: false });
  expect(await restarted.get(id)).not.toHaveProperty('error');
  const setup = {
    publication: 'pending_review', messageReception: 'unverified', slashCommands: 'pending_review',
    features: { pin: 'unavailable', urgent: 'pending_review', taskChannel: 'pending_review' },
  };
  expect(await restarted.getSetup('cli_created')).toEqual({ setup });
  expect(await restarted.getSetup('cli_different')).toEqual({ setup: null });
  expect(await restarted.start(id, 'Duplicate request')).toMatchObject({ status: 'pending_review', versionId: 'review-version', skippedScopes: ['im:pin'], setup });
  await expect(restarted.retry(id)).rejects.toMatchObject({ statusCode: 409 });
  expect(h.configure).toHaveBeenCalledOnce();
  expect(h.syncSlashCommands).not.toHaveBeenCalled();
});

it.each(['version_create_failed', 'version_verification_failed', 'publish_failed', 'publish_verification_failed', 'publish_verification_pending', 'unknown_future_failure'])(
  'never replays an uncertain configuration failure: %s', async code => {
    const h = harness();
    h.configure.mockRejectedValueOnce(new LarkOpenPlatformConfigurationError(code, '配置未完成'));
    await h.manager.start(id, 'Bot'); await h.manager.wait(id);
    expect(await h.manager.get(id)).toMatchObject({ status: 'failed', botSaved: true, retryable: false });
    await expect(h.manager.retry(id)).rejects.toMatchObject({ statusCode: 409 });
  },
);

it.each(['creating', 'configuring'] as const)('recovers interrupted %s fail-closed without external writes', async status => {
  const h = harness();
  h.records.set(`lark.app_creation.${id}`, JSON.stringify({ id, name: 'Bot', status, retryable: false, appId: 'cli_created', createdAt: 'now', updatedAt: 'now' }));
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable: false });
  await expect(h.manager.retry(id)).rejects.toMatchObject({ statusCode: 409 });
  expect(h.connect).not.toHaveBeenCalled();
  expect(h.postJson).not.toHaveBeenCalled();
});

it('retries a failed local save without creating another app', async () => {
  const h = harness();
  const save = vi.fn(saveLarkConfig).mockRejectedValueOnce(new Error('disk unavailable'));
  const manager = new LarkAppCreationJobManager({ ...h.options, save });
  await manager.start(id, 'Bot'); await manager.wait(id);
  expect(await manager.get(id)).toMatchObject({ status: 'failed', retryable: true, appId: 'cli_created' });
  expect(await manager.get(id)).not.toHaveProperty('botSaved');
  await manager.retry(id); await manager.wait(id);
  expect(await manager.get(id)).toMatchObject({ status: 'completed', botSaved: true });
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
});

it('recovers a pre-creation restart with a fresh QR, while GET remains read-only remotely', async () => {
  const h = harness();
  h.records.set(`lark.app_creation.${id}`, JSON.stringify({ id, name: 'Bot', status: 'waiting_for_scan', retryable: false, createdAt: 'now', updatedAt: 'now' }));
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable: true });
  expect(h.connect).not.toHaveBeenCalled();
  await h.manager.retry(id); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'completed' });
});

it('shares one active request across managers in the same process and refreshes foreign terminal state', async () => {
  const h = harness();
  const gate = deferred<void>();
  h.connect.mockImplementation(async options => {
    await options?.onQrUpdate?.({ status: 'waiting_for_scan', qrPayload: 'private-qr' });
    await gate.promise;
    return h.connected;
  });
  const other = new LarkAppCreationJobManager(h.options);
  const results = await Promise.all([h.manager.start(id, 'Bot'), other.start(id, 'Bot')]);
  expect(results.map(job => job.id)).toEqual([id, id]);
  await vi.waitFor(async () => expect(await other.get(id)).toMatchObject({ status: 'waiting_for_scan', retryable: false }));
  await expect(other.retry(id)).rejects.toMatchObject({ statusCode: 409 });
  await expect(h.manager.retry(id)).rejects.toMatchObject({ statusCode: 409 });
  expect(h.connect).toHaveBeenCalledOnce();
  expect(JSON.stringify(await other.get(id))).not.toContain('runner');
  gate.resolve();
  await Promise.all([h.manager.wait(id), other.wait(id)]);
  expect(await other.get(id)).toMatchObject({ status: 'completed', botSaved: true });
  expect(await h.manager.get(id)).toMatchObject({ status: 'completed', botSaved: true });
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
});

it('recognizes a live foreign process, then CAS-claims one safe retry after that process exits', async () => {
  const h = harness();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  try {
    h.records.set(`lark.app_creation.${id}`, JSON.stringify({
      id, name: 'Bot', status: 'waiting_for_scan', retryable: false, createdAt: 'now', updatedAt: 'now',
      runner: { pid: child.pid, instanceId: 'foreign-manager' },
    }));
    const other = new LarkAppCreationJobManager(h.options);
    expect(await h.manager.get(id)).toMatchObject({ status: 'waiting_for_scan', retryable: false });
    expect(await other.start(id, 'Bot')).toMatchObject({ status: 'waiting_for_scan' });
    await expect(h.manager.retry(id)).rejects.toMatchObject({ statusCode: 409 });
    expect(h.connect).not.toHaveBeenCalled();
    const exited = once(child, 'exit');
    child.kill();
    await exited;
    const recovered = await Promise.all([h.manager.get(id), other.get(id)]);
    for (const job of recovered) expect(job).toMatchObject({ status: 'failed', retryable: true });
    const gate = deferred<void>();
    h.connect.mockImplementation(async () => { await gate.promise; return h.connected; });
    const claims = await Promise.allSettled([h.manager.retry(id), other.retry(id)]);
    expect(claims.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(claims.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(h.connect).toHaveBeenCalledOnce();
    gate.resolve();
    await Promise.all([h.manager.wait(id), other.wait(id)]);
    expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
    expect(await h.manager.get(id)).toMatchObject({ status: 'completed', slashCommands: 'configured' });
    expect(await other.get(id)).toMatchObject({ status: 'completed' });
  } finally {
    child.kill();
  }
});

it('treats a runner recorded under this same PID by an earlier process as exited (containers reuse PIDs)', async () => {
  const h = harness();
  const record = (status: string, runner: object) => h.records.set(`lark.app_creation.${id}`, JSON.stringify({ id, name: 'Bot', status, retryable: false, createdAt: 'now', updatedAt: 'now', runner }));
  // 旧版本写的记录只有 PID 和实例编号。
  record('creating', { pid: process.pid, instanceId: 'previous-daemon' });
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable: false });
  // 新记录：PID 相同，但进程启动时间不同，租约也还没过期。
  record('waiting_for_scan', { pid: process.pid, instanceId: 'previous-daemon', process: 'previous-process', identity: { ...currentProcessIdentity(), start: '1' }, heartbeatAt: new Date().toISOString() });
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable: true });
  await h.manager.retry(id); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'completed' });
});

it('falls back to the heartbeat lease when the recorded process cannot be observed', async () => {
  const h = harness();
  let now = Date.parse('2026-11-07T00:00:00.000Z');
  const manager = new LarkAppCreationJobManager({ ...h.options, now: () => new Date(now) });
  h.records.set(`lark.app_creation.${id}`, JSON.stringify({
    id, name: 'Bot', status: 'configuring', retryable: false, createdAt: 'now', updatedAt: 'now',
    runner: { pid: 4242, instanceId: 'remote', process: 'remote-process', identity: { ...currentProcessIdentity(), host: 'another-host' }, heartbeatAt: '2026-11-07T00:00:00.000Z' },
  }));
  now += 60_000;
  expect(await manager.get(id)).toMatchObject({ status: 'configuring' });
  now += 61_000;
  expect(await manager.get(id)).toMatchObject({ status: 'failed', retryable: false });
});

it('renews the runner lease while a run is in progress', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const h = harness(); const gate = deferred<void>();
    let now = Date.parse('2026-11-07T00:00:00.000Z');
    const manager = new LarkAppCreationJobManager({ ...h.options, now: () => new Date(now) });
    h.connect.mockImplementation(async () => { await gate.promise; return h.connected; });
    await manager.start(id, 'Bot');
    await vi.waitFor(() => expect(h.connect).toHaveBeenCalledOnce());
    const lease = () => JSON.parse(h.records.get(`lark.app_creation.${id}`)!).runner?.heartbeatAt;
    expect(lease()).toBe('2026-11-07T00:00:00.000Z');
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(lease()).toBe('2026-11-07T00:00:30.000Z'));
    gate.resolve(); await manager.wait(id);
    expect(await manager.get(id)).toMatchObject({ status: 'completed' });
  } finally { vi.useRealTimers(); }
});

it('honors cancellation from another instance before the original run creates an app', async () => {
  const h = harness(); const gate = deferred<void>();
  h.postForm.mockImplementation(async () => { await gate.promise; return { data: { url: 'icon' } }; });
  await h.manager.start(id, 'Bot');
  await vi.waitFor(() => expect(h.postForm).toHaveBeenCalledOnce());
  const other = new LarkAppCreationJobManager(h.options);
  expect(await other.cancel(id)).toMatchObject({ status: 'cancelled' });
  gate.resolve(); await h.manager.wait(id);
  expect(await h.manager.get(id)).toMatchObject({ status: 'cancelled' });
  expect(h.postJson).not.toHaveBeenCalled();
});

it('refuses a repository without atomic compare-and-set before login or external writes', async () => {
  const h = harness();
  const manager = new LarkAppCreationJobManager({ ...h.options, config: { get: h.config.get, set: h.config.set } });
  await expect(manager.start(id, 'Bot')).rejects.toMatchObject({ statusCode: 503 });
  expect(h.connect).not.toHaveBeenCalled();
  expect(h.records.size).toBe(0);
});

describe('首配后的原生斜杠命令同步', () => {
  it('发布确认通过后用新应用自己的凭据同步一次，新建的机器人立刻就有命令菜单', async () => {
    const h = harness();
    await h.manager.start(id, 'My Bot');
    await h.manager.wait(id);
    expect(await h.manager.get(id)).toMatchObject({ status: 'completed' });
    // 权限要等版本确认发布之后才对 tenant token 生效，所以必须排在 configure 之后。
    expect(h.syncSlashCommands).toHaveBeenCalledExactlyOnceWith({ appId: 'cli_created', appSecret: 'test-private-secret' });
    expect(h.syncSlashCommands.mock.invocationCallOrder[0]!).toBeGreaterThan(h.configure.mock.invocationCallOrder[0]!);
  });

  it.each(['application:app_slash_command:read', 'application:app_slash_command:write'])('企业权限目录缺少 %s 时不发同步请求', async missing => {
    const h = harness();
    h.configure.mockResolvedValueOnce({ status: 'ready', scopeCount: 15, skippedScopes: [missing], eventCount: 1, callbackCount: 1, versionId: 'v1' });
    await h.manager.start(id, 'My Bot');
    await h.manager.wait(id);
    expect(await h.manager.get(id)).toMatchObject({ status: 'completed', slashCommands: 'skipped_scope' });
    expect(h.syncSlashCommands).not.toHaveBeenCalled();
  });

  it('同步失败不改变建应用的结论：应用仍然是已完成，只是暂时没有命令菜单', async () => {
    const h = harness();
    h.syncSlashCommands.mockRejectedValueOnce(new Error('private upstream failure'));
    await h.manager.start(id, 'My Bot');
    await h.manager.wait(id);
    const job = await h.manager.get(id);
    expect(job).toMatchObject({ status: 'completed', retryable: false, slashCommands: 'failed' });
    expect(job!.error).toBeUndefined();
    expect(JSON.stringify(job)).not.toContain('private upstream failure');
  });

  it('审核中时不同步：版本没生效，写命令必然 403', async () => {
    const h = harness();
    h.configure.mockRejectedValueOnce(new LarkOpenPlatformConfigurationError('publish_pending_review', '应用版本已提交，正在等待飞书管理员审核'));
    await h.manager.start(id, 'My Bot');
    await h.manager.wait(id);
    expect(await h.manager.get(id)).toMatchObject({ status: 'pending_review' });
    expect(h.syncSlashCommands).not.toHaveBeenCalled();
  });
});

it('honors explicit login on start and safe retry while keeping request IDs idempotent', async () => {
  const h = harness();
  h.connect.mockRejectedValueOnce(new OpenPlatformSessionError('qr_login'));
  await h.manager.start(id, 'Bot', { forceLogin: true }); await h.manager.wait(id);
  expect(h.connect).toHaveBeenLastCalledWith(expect.objectContaining({ forceLogin: true }));
  await h.manager.start(id, 'Bot', { forceLogin: false });
  expect(h.connect).toHaveBeenCalledOnce();
  await h.manager.retry(id, { forceLogin: true }); await h.manager.wait(id);
  expect(h.connect).toHaveBeenLastCalledWith(expect.objectContaining({ forceLogin: true }));
  expect(await h.manager.get(id)).toMatchObject({ status: 'completed' });
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
});

it.each([false, true])('rejects a changed cached or freshly scanned owner during retry (forceLogin=%s)', async forceLogin => {
  const h = harness();
  h.postJson.mockResolvedValueOnce({ data: { ClientID: 'cli_created' } }).mockRejectedValueOnce(new Error('secret temporarily unavailable'));
  await h.manager.start(id, 'Bot'); await h.manager.wait(id);
  h.connected.source = forceLogin ? 'qr_login' : 'cache';
  h.connected.owner.tenantId = 'different-tenant';
  await h.manager.retry(id, { forceLogin }); await h.manager.wait(id);
  expect(h.connect).toHaveBeenLastCalledWith(expect.objectContaining({ forceLogin }));
  expect(await h.manager.get(id)).toMatchObject({ status: 'failed', retryable: true, error: expect.stringContaining('同一账号和企业') });
  expect(h.configure).not.toHaveBeenCalled();
  expect(h.postJson.mock.calls.filter(([path]) => path.includes('upsert_by_template'))).toHaveLength(1);
});
