import { afterEach, expect, it, vi } from 'vitest';
import { executeLocalRuntimeRequest } from './local-runtime-request.js';

afterEach(() => vi.restoreAllMocks());

const errorSpec = { databaseRequired: 'db', daemonUnavailable: 'daemon', localRuntimeRequired: 'local', requestFailed: 'failed' };
const createError = (code: string, message: string) => Object.assign(new Error(message), { code });
const request = (method: string, fetcher: typeof fetch) => executeLocalRuntimeRequest(
  { url: 'http://127.0.0.1:4310', database: '/tmp/runtime.db', method, endpoint: '/api/x', errorSpec, createError },
  { fetcher, readToken: () => undefined }
);
const unanswered = (async (_url: unknown, init?: RequestInit) => { init!.signal!.throwIfAborted(); }) as unknown as typeof fetch;

it('says a change may already have taken effect when the runtime does not answer in time', async () => {
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
  await expect(request('PUT', unanswered)).rejects.toMatchObject({ code: 'failed', message: expect.stringContaining('may already have taken effect') });
  await expect(request('GET', unanswered)).rejects.toMatchObject({ name: 'TimeoutError' });
});

it('keeps the original error when the request fails for another reason', async () => {
  const refused = new TypeError('fetch failed');
  await expect(request('PUT', async () => { throw refused; })).rejects.toBe(refused);
});
