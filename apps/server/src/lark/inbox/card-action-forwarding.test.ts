import { createTestLarkStorage } from '../coordinator/test-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import { LarkLongConnectionListener } from '../listener/listener.js';
import { LarkMessageCoordinator } from '../coordinator/coordinator.js';
import { cardActionRoute, normalizeCardCallback } from './card-action-forwarding.js';
import { parseCardActionForwarding } from '../../bots/card-action-forwarding.js';
import { readLarkConfig, saveLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { targetGuard } from '../../../../../tests/support/target-server.js';

// Keep the real SDK parser and dispatcher; only the network connection is isolated.
const sdk = vi.hoisted(() => ({ dispatcher: undefined as LarkSdk.EventDispatcher | undefined }));
vi.mock('@larksuiteoapi/node-sdk', async importOriginal => ({
  ...await importOriginal<typeof LarkSdk>(),
  WSClient: class {
    constructor(private readonly options: { onReady(): void }) {}
    async start({ eventDispatcher }: { eventDispatcher: LarkSdk.EventDispatcher }) { sdk.dispatcher = eventDispatcher; this.options.onReady(); }
    close() {}
  }
}));

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });
const forwarding = { owner: 'sample-service', url: 'http://127.0.0.1:1/callback', token: 'private-forward-token', legacyActions: ['ack', 'investigate'] };
const click = (value: unknown = { owner: forwarding.owner, action: 'ack' }, eventId = 'ev_click') => ({
  schema: '2.0', header: { event_id: eventId, event_type: 'card.action.trigger', app_id: 'untrusted-app' },
  event: { token: 'callback-token', operator: { open_id: 'ou_operator', user_id: 'u1', union_id: 'on1' },
    context: { open_message_id: 'om_card', open_chat_id: 'oc_chat' }, action: { tag: 'button', value, form_value: { text: 'keep me' } } }
});

async function stub(handle: (request: IncomingMessage, response: ServerResponse, body: any) => void) {
  const guard = targetGuard(request => request.method === 'POST' && request.url === '/callback');
  const server = createServer(async (request, response) => {
    if (!guard.accept(request, response)) return;
    let raw = ''; for await (const chunk of request) raw += chunk;
    let body: unknown;
    try { body = JSON.parse(raw); } catch { response.destroy(); return; }
    handle(request, response, body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}/callback`;
}
const reply = (response: ServerResponse, status: number, value: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };

async function listener(url: string) {
  const config = { appId: 'cli_trusted', appSecret: 'fake', listening: true, permissionMode: 'ask', preInjectPrompt: '',
    cardActionForwarding: { ...forwarding, url } } as StoredLarkConfig;
  const handleAction = vi.spyOn(LarkMessageCoordinator.prototype, 'handleAction').mockResolvedValue({ type: 'success', content: '内置动作已执行。' });
  const runtime = { listSessions: vi.fn(async () => []), getSession: vi.fn(), subscribe: vi.fn(() => vi.fn()), send: vi.fn(), dispatch: vi.fn() };
  const fetcher: typeof fetch = async (input, init) => {
    const target = String(input);
    if (target.includes('/tenant_access_token/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fake', expire: 7200 }));
    if (target.includes('/bot/v3/info')) return new Response(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot' } }));
    return fetch(input, init);
  };
  const connection = new LarkLongConnectionListener({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }, { ...createTestLarkStorage(config), fetcher, runtime: runtime as any });
  await connection.start(config);
  cleanups.push(() => connection.stop());
  return { connection, config, handleAction, runtime, invoke: (event = click()) => sdk.dispatcher!.invoke(event, { needCheck: false }) };
}

describe('card forwarding via the SDK dispatcher and real HTTP', () => {
  it('keeps the complete SDK event and trusted app ID; delegates duplicates to the receiver', async () => {
    const requests: any[] = [];
    const url = await stub((request, response, body) => {
      requests.push({ body, authorization: request.headers.authorization, contentType: request.headers['content-type'] });
      reply(response, requests.length === 1 ? 202 : 200, { status: requests.length === 1 ? 'accepted' : 'duplicate', event_id: body.event.event_id });
    });
    const h = await listener(url);
    expect(await h.invoke()).toMatchObject({ toast: { type: 'success', content: '已受理。' } });
    expect(await h.invoke()).toMatchObject({ toast: { type: 'success', content: expect.stringContaining('已接收') } });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ authorization: `Bearer ${forwarding.token}`, contentType: 'application/json',
      body: { version: 1, app_id: 'cli_trusted', event: { ...click().event, event_id: 'ev_click', app_id: 'untrusted-app', schema: '2.0' } } });
    expect(h.handleAction).not.toHaveBeenCalled(); expect(h.runtime.send).not.toHaveBeenCalled(); expect(h.runtime.dispatch).not.toHaveBeenCalled();
  });

  it('routes legacy actions, preserves built-in deduplication, and rejects unknown owners and conflicts', async () => {
    const requests: any[] = [];
    const url = await stub((_request, response, body) => { requests.push(body); reply(response, 202, { status: 'accepted', event_id: body.event.event_id }); });
    const h = await listener(url);
    await h.invoke(click({ action: 'investigate' }, 'ev_legacy'));
    const builtin = click({ action: 'cancel', task_id: 'task1' }, 'ev_builtin');
    expect(await h.invoke(builtin)).toMatchObject({ toast: { content: '内置动作已执行。' } });
    await h.invoke(builtin);
    await h.invoke(click({ dutydeck_confirm: 'confirm' }, 'ev_confirm'));
    await h.invoke(click({ dutydeck_help_page: '1', page: '2' }, 'ev_help'));
    await h.invoke(click({ dockmux_workflow: 'approve' }, 'ev_compat'));
    for (const value of [{ owner: 'unknown', action: 'ack' }, { owner: forwarding.owner, taskId: 'task1', action: 'ack' }, { owner: forwarding.owner, dutydeck_confirm: 'confirm' }]) {
      expect(await h.invoke(click(value))).toMatchObject({ toast: { type: 'error' } });
    }
    expect(requests).toHaveLength(1); expect(h.handleAction).toHaveBeenCalledTimes(4);
    await h.connection.start({ ...h.config, cardActionForwarding: undefined });
    expect(await h.invoke(click(undefined, 'ev_disabled'))).toMatchObject({ toast: { content: '内置动作已执行。' } });
    await h.invoke(click({ owner: 'any-owner', task_id: 't', action: 'cancel' }, 'ev_disabled_task'));
    expect(h.handleAction).toHaveBeenCalledTimes(6);
    expect(requests).toHaveLength(1);
  });

  it.each([
    [401, { status: 'accepted', event_id: 'ev_click' }], [204, undefined],
    [200, { status: 'accepted', event_id: 'ev_click' }], [202, { status: 'duplicate', event_id: 'ev_click' }],
    [202, { status: 'accepted', event_id: 'wrong-event' }], [202, { status: 'accepted' }], [202, 'bad json']
  ])('does not accept HTTP %s with invalid receipt %j, and retries the same event on redelivery', async (status, receipt) => {
    let attempts = 0;
    const url = await stub((_request, response, body) => {
      attempts++;
      if (attempts > 1) reply(response, 202, { status: 'accepted', event_id: body.event.event_id });
      else if (receipt === 'bad json') { response.writeHead(status); response.end('not-json'); }
      else reply(response, status, receipt);
    });
    const h = await listener(url);
    expect(await h.invoke()).toMatchObject({ toast: { type: 'error' } });
    expect(await h.invoke()).toMatchObject({ toast: { type: 'success' } });
    expect(attempts).toBe(2); expect(h.handleAction).not.toHaveBeenCalled();
  });

  it('times out within the callback budget without claiming non-execution or automatically retrying', async () => {
    let attempts = 0;
    const url = await stub(() => { attempts++; });
    const h = await listener(url);
    const started = performance.now();
    expect(await h.invoke()).toMatchObject({ toast: { type: 'warning', content: expect.stringContaining('结果待确认') } });
    expect(performance.now() - started).toBeLessThan(2_800);
    expect(attempts).toBe(1); expect(h.handleAction).not.toHaveBeenCalled();
  });

  it('refuses redirects and never sends the token to the redirect target', async () => {
    let leaked = false;
    const target = await stub((_request, response) => { leaked = true; reply(response, 202, {}); });
    const url = await stub((_request, response) => { response.writeHead(307, { Location: target }); response.end(); });
    const h = await listener(url);
    expect(await h.invoke()).toMatchObject({ toast: { type: 'error' } });
    expect(leaked).toBe(false);
  });

  it('rejects a missing event ID before contacting the receiver', async () => {
    let requests = 0;
    const url = await stub((_request, response) => { requests++; reply(response, 202, {}); });
    const h = await listener(url);
    expect(await h.invoke(click(undefined, ''))).toMatchObject({ toast: { type: 'error', content: expect.stringContaining('event_id') } });
    expect(requests).toBe(0); expect(h.handleAction).not.toHaveBeenCalled();
  });

  it('routes a legacy Card 1.0 flat action_value callback to the built-in action with top-level ids', async () => {
    // 旧版 Card 1.0 扁平信封：action_value 是 JSON 字符串，
    // message_id/chat_id 在顶层、没有 event.context；外层按 harness 夹具包 v2 信封，
    // 真实 SDK RequestHandle.parse 会把 header/event 平铺后再交给注册 handler。
    const requests: any[] = [];
    const url = await stub((_request, response, body) => {
      requests.push(body);
      reply(response, 202, { status: 'accepted', event_id: body.event?.event_id });
    });
    const h = await listener(url);
    const flatValue = { dutydeck_workflow: 'approve', request_id: 'req_x', generation: 'g1' };
    const flatEvent = {
      schema: '2.0',
      header: { event_id: 'ev_flat', event_type: 'card.action.trigger', app_id: 'cli_trusted' },
      event: {
        type: 'card.action.trigger',
        action_tag: 'button',
        action_value: JSON.stringify(flatValue),
        operator: { open_id: 'ou_operator', user_id: 'u1', union_id: 'on1' },
        message_id: 'om_flat',
        chat_id: 'oc_flat'
      }
    };
    const result = await h.invoke(flatEvent);
    expect(result).toMatchObject({ toast: { type: 'success', content: '内置动作已执行。' } });
    expect(h.handleAction).toHaveBeenCalledExactlyOnceWith(flatValue, 'ou_operator', { messageId: 'om_flat', chatId: 'oc_flat', receivedAt: expect.any(Number) });
    // 内置标记命中后 pipeline 直接 continue，扁平回调不得被转发到外部接收方。
    expect(requests).toHaveLength(0);
  });
});

describe('normalizeCardCallback 兼容旧版 Card 1.0 扁平 action_value 信封', () => {
  const builtinValue = { dutydeck_workflow: 'approve', request_id: 'req_x', generation: 'g1' };
  const flatEvent = (overrides: Record<string, unknown> = {}) => ({
    type: 'card.action.trigger',
    event_id: 'ev_flat',
    action_tag: 'button',
    action_value: JSON.stringify(builtinValue),
    operator: { open_id: 'ou_operator' },
    message_id: 'om_flat',
    chat_id: 'oc_flat',
    ...overrides
  });

  it('parses a flat JSON action_value and preserves top-level message_id/chat_id for the listener fallback', () => {
    const normalized = normalizeCardCallback(flatEvent());
    expect(normalized.action.value).toEqual(builtinValue);
    expect(normalized.message_id).toBe('om_flat');
    expect(normalized.chat_id).toBe('oc_flat');
    expect(normalized.operator).toEqual({ open_id: 'ou_operator' });
  });

  it('accepts a flat action_value that is already an object', () => {
    const normalized = normalizeCardCallback(flatEvent({ action_value: builtinValue }));
    expect(normalized.action.value).toEqual(builtinValue);
  });

  it('falls back to the top-level event.action_value when action exists but has no value key', () => {
    const normalized = normalizeCardCallback({
      event_id: 'ev_no_value',
      action: { tag: 'button' },
      action_value: JSON.stringify({ action: 'ack', task_id: 'task_flat' })
    });
    expect(normalized.action.value).toEqual({ action: 'ack', task_id: 'task_flat' });
  });

  it('prefers an explicit action.value over a legal flat action_value', () => {
    const explicit = { dutydeck_confirm: 'confirm' };
    const normalized = normalizeCardCallback(flatEvent({ action: { value: explicit } }));
    expect(normalized.action.value).toEqual(explicit);
    expect(normalized.action.value).not.toHaveProperty('dutydeck_workflow');
  });

  it('does not rescue a malformed or null explicit value with a legal flat action_value (I-5 terminal semantics)', () => {
    for (const badExplicit of ['{bad json', null]) {
      const normalized = normalizeCardCallback(flatEvent({ action: { value: badExplicit } }));
      expect(normalized.action.value).toBeUndefined();
    }
  });

  it('does not rescue a malformed behaviors[].value with a legal flat action_value belonging to another button (R3-01 symmetric I-5)', () => {
    // 对称组合：显式终态键在 action.behaviors 中某个 item 的 value 上且是坏 JSON；
    // 顶层 action_value 复用 flatEvent 的合法 workflow-approve 值（属于另一个按钮），
    // 显式键存在即终态，坏 JSON 解析为 undefined，不得回退救回顶层合法值。
    const normalized = normalizeCardCallback(flatEvent({
      action: {
        tag: 'button',
        behaviors: [
          { type: 'open_url', default_url: 'https://example.invalid/card-help' },
          { type: 'callback', value: '{not-json' }
        ]
      }
    }));
    expect(normalized.action.value).toBeUndefined();
    // 坏的显式值原样保留在归一化 action 上，证明终态取自 behaviors 而非顶层信封。
    expect(normalized.action.behaviors[1]?.value).toBe('{not-json');
    expect(normalized.action.behaviors[0]?.value).toBeUndefined();
  });

  it('returns undefined without throwing when the flat action_value itself is malformed JSON', () => {
    const normalized = normalizeCardCallback(flatEvent({ action_value: '{not-json' }));
    expect(normalized.action.value).toBeUndefined();
  });

  it('is deep-equal across two consecutive normalizations (listener and event-pipeline each normalize once)', () => {
    const once = normalizeCardCallback(flatEvent());
    const twice = normalizeCardCallback(once);
    expect(twice).toEqual(once);
    expect(twice.action.value).toEqual(builtinValue);
  });

  it('covers the wrapped envelope where the flat fields live inside raw.event and event_id comes from header', () => {
    const normalized = normalizeCardCallback({
      schema: '2.0',
      header: { event_id: 'ev_wrapped', event_type: 'card.action.trigger' },
      event: {
        type: 'card.action.trigger',
        action_tag: 'button',
        action_value: JSON.stringify(builtinValue),
        operator: { open_id: 'ou_operator' },
        message_id: 'om_flat',
        chat_id: 'oc_flat'
      }
    });
    expect(normalized.event_id).toBe('ev_wrapped');
    expect(normalized.action.value).toEqual(builtinValue);
    expect(normalized.message_id).toBe('om_flat');
    expect(normalized.chat_id).toBe('oc_flat');
  });

  it('tries raw.action_value when raw.event exists but carries no flat action_value', () => {
    const normalized = normalizeCardCallback({
      event_id: 'ev_hybrid',
      event: { action: { tag: 'button' } },
      action_value: JSON.stringify(builtinValue)
    });
    expect(normalized.action.value).toEqual(builtinValue);
  });
});

it('validates local HTTP/HTTPS destinations and precisely reserves existing built-in actions', () => {
  for (const url of ['http://127.0.0.1:8000/callback', 'http://localhost:8000', 'http://[::1]:8000', 'https://receiver.example/callback']) {
    expect(parseCardActionForwarding({ ...forwarding, url })).toHaveProperty('url');
  }
  for (const url of ['http://example.com', 'http://127.0.0.2', 'ftp://localhost', 'https://user:password@example.com', 'https://example.com/#fragment']) {
    expect(() => parseCardActionForwarding({ ...forwarding, url })).toThrow();
  }
  for (const action of ['cancel', 'retry', 'steer_inject', 'detail', 'resolve_retry', 'dutydeck_custom']) {
    expect(() => parseCardActionForwarding({ ...forwarding, legacyActions: [action] })).toThrow();
  }
  expect(parseCardActionForwarding(null)).toBeUndefined();
  expect(cardActionRoute({ owner: 'unknown', task_id: 't' }, forwarding)).toBe('conflict');
  expect(cardActionRoute({ owner: 'unknown', task_id: 't' })).toBe('builtin');
  expect(cardActionRoute({ owner: 'unknown' })).toBe('builtin');
});

it('reloads forwarding credentials after closing and reopening the persistent configuration database', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-card-forwarding-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, 'test.sqlite');
  const first = createRepositories(database);
  try {
    await saveLarkConfig(first.config, undefined, { appId: 'cli_persistent', appSecret: 'fake', permissionMode: 'ask', cardActionForwarding: forwarding });
  } finally { first.close(); }
  const restarted = createRepositories(database);
  try {
    expect(await readLarkConfig(restarted.config, 'cli_persistent')).toMatchObject({ cardActionForwarding: forwarding });
    await saveLarkConfig(restarted.config, undefined, { originalAppId: 'cli_persistent', cardActionForwarding: null });
  } finally { restarted.close(); }
  const disabled = createRepositories(database);
  try { expect(await readLarkConfig(disabled.config, 'cli_persistent')).not.toHaveProperty('cardActionForwarding'); }
  finally { disabled.close(); }
});

it('refuses a corrupt persisted forwarding configuration before starting any network connection', async () => {
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  await repos.config.set('lark.bots', JSON.stringify([{ appId: 'cli_invalid', appSecret: 'fake', listening: true, cardActionForwarding: { owner: 'sample-service', url: 'http://remote.example', token: 'private-corrupt-token' } }]));
  const config = (await readLarkConfig(repos.config, 'cli_invalid'))!;
  const fetcher = vi.fn(async () => { throw new Error('Unexpected network'); });
  const connection = new LarkLongConnectionListener({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }, { fetcher });
  await expect(connection.start(config)).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
  expect(fetcher).not.toHaveBeenCalled(); expect(connection.listening).toBe(false);
  expect(config.cardActionForwardingError).not.toContain('private-corrupt-token');
});
