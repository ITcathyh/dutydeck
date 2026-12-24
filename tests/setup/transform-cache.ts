import { readFileSync } from 'node:fs';
import type { RuntimeRPC, WorkerGlobalState } from 'vitest';

// Vitest 3 asks the parent for the same source after every module reset.
// Keep only the transforms and resolved paths. Each file still evaluates its
// own modules and gets its own mock registry. Watch runs need invalidation.
const worker = globalThis as typeof globalThis & {
  __vitest_worker__?: WorkerGlobalState;
  __ddTransforms?: Map<string, { code: string } | { externalize: string }>;
  __ddResolutions?: Map<string, { id: string }>;
};
const state = worker.__vitest_worker__;
if (state && !state.config.watch && !state.config.coverage.enabled) {
  const cache = worker.__ddTransforms ??= new Map();
  const resolutions = worker.__ddResolutions ??= new Map();
  const rpc = state.rpc;
  const fetch = async (id: string, mode: Parameters<RuntimeRPC['fetch']>[1]) => {
    const key = mode + ':' + id;
    const hit = cache.get(key);
    if (hit) return hit;
    const result = await rpc.fetch(id, mode);
    // Vite uses root-relative URLs for workspace imports, absolute paths for test files.
    if (result.id && !result.externalize && /^\/(packages|apps|plugins|builtin-plugins|tests)\//.test(id)) {
      const value = { code: readFileSync(result.id, 'utf8') };
      cache.set(key, value);
      return value;
    }
    if (result.externalize) cache.set(key, { externalize: result.externalize });
    return result;
  };
  const resolveId: RuntimeRPC['resolveId'] = async (id, importer, mode) => {
    const key = mode + ':' + importer + '\0' + id;
    const hit = resolutions.get(key);
    if (hit) return hit;
    const value = await rpc.resolveId(id, importer, mode);
    if (value?.id.startsWith(state.config.root + '/')) resolutions.set(key, value);
    return value;
  };
  state.rpc = new Proxy(rpc, {
    get: (target, prop) => prop === 'fetch' ? fetch : prop === 'resolveId' ? resolveId : Reflect.get(target, prop)
  });
}
