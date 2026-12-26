import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerPluginBindingRoutes } from './binding-routes.js';

afterEach(() => vi.restoreAllMocks());

it('dispatches only known plugin service actions and preserves authorization and lookup guards', async () => {
  const app = Fastify();
  const calls: string[] = [];
  const host = {
    active: [{ entry: { name: 'sample' }, plugin: { service: {} } }],
    services: Object.fromEntries(['start', 'stop', 'restart'].map(action => [action, async () => {
      calls.push(action);
      return { status: 'running' };
    }]))
  };
  registerPluginBindingRoutes(app, {
    host: host as any,
    authorize: async request => request.headers.authorization === 'Bearer synthetic-owner'
  });
  const send = (action: string, authorized = true, plugin = 'sample') => app.inject({
    method: 'POST',
    url: `/api/plugins/${plugin}/service/${action}`,
    headers: authorized ? { authorization: 'Bearer synthetic-owner' } : {}
  });
  try {
    expect((await send('stauts', false)).statusCode).toBe(403);
    expect((await send('stauts', true, 'absent')).statusCode).toBe(404);
    expect(calls).toEqual([]);
    for (const action of ['start', 'stop', 'restart']) expect((await send(action)).statusCode).toBe(200);
    expect(calls).toEqual(['start', 'stop', 'restart']);
    expect((await send('stauts')).statusCode).toBe(400);
    expect(calls).toEqual(['start', 'stop', 'restart']);
  } finally {
    await app.close();
  }
});

it('shares plugin details across management routes while preserving each response shape', async () => {
  const app = Fastify();
  const slots = [{ id: 'sample-settings', slot: 'settings', title: 'Sample', elements: [] }];
  const configSchema = { token: { type: 'secret' } };
  const diagnostics = [{ plugin: 'sample', message: 'Sample diagnostic' }];
  const serviceStatus = { plugin: 'sample', status: 'running', root: '/plugins/sample', entry: '/plugins/sample/service.mjs', restarts: 0 };
  const status = vi.fn((_plugin: string) => serviceStatus);
  const providers = vi.fn(() => [{ plugin: 'sample' }]);
  const host = {
    active: [{
      entry: { name: 'sample', scope: 'global' },
      plugin: {
        manifest: { version: '1.0.0', bindingConfig: configSchema },
        commands: [], triggers: new Map(), scenarios: [], agents: [], slots, capabilities: ['providers', 'service'],
        service: { spec: { mode: 'manual' }, entry: 'internal-service.mjs' }
      },
      config: { token: 'SYNTHETIC_PRIVATE_VALUE' },
      builtin: false
    }],
    bindings: { list: () => [] },
    businessTools: { listForPlugin: () => [{ id: 'sample/close', kind: 'action', effect: 'write' }] },
    resultTools: { listForPlugin: () => [{ id: 'sample/result' }] },
    ciProviders: { list: providers },
    slotsForPlugin: () => slots,
    store: { get: () => ({ enabled: true }) },
    services: { status },
    diagnostics
  };
  registerPluginBindingRoutes(app, { host: host as any, authorize: async () => true });
  const get = async (url: string) => {
    const response = await app.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  const details = {
    capabilities: ['slots:settings', 'providers', 'service', 'tools.action', 'tools.result', 'ci'],
    permissions: { secrets: ['token'], network: [], filesystem: [], effects: ['write'] },
    slots
  };
  const listed = { name: 'sample', version: '1.0.0', scope: 'global', ...details, service: { mode: 'manual', status: serviceStatus } };
  try {
    expect(await get('/api/plugin-bindings')).toEqual({
      bindings: [],
      packages: [{ ...listed, apiVersion: 'legacy', configSchema, requiredSkills: [], legacyGlobal: ['ci'], tools: [{ id: 'sample/close', effect: 'write' }] }],
      diagnostics
    });
    expect(providers).toHaveBeenCalledTimes(1);
    expect(await get('/api/plugins')).toEqual({ plugins: [{ ...listed, builtin: false, enabled: true, diagnostics }] });
    expect(await get('/api/plugins/sample/capabilities')).toEqual({ plugin: 'sample', ...details });
    expect(status.mock.calls).toEqual([['sample'], ['sample']]);
  } finally {
    await app.close();
  }
});
