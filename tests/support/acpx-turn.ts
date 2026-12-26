import { vi } from 'vitest';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export function createAcpxTurn() {
  const result = deferred<{ status: string; stopReason: string }>();
  let wake = deferred<void>(); let closed = false;
  const queue: unknown[] = [];
  const push = (event: unknown) => { queue.push(event); wake.resolve(); };
  const finish = (outcome = { status: 'completed', stopReason: 'end_turn' }) => { result.resolve(outcome); closed = true; wake.resolve(); };
  const turn = {
    result: result.promise, cancel: vi.fn(async () => undefined),
    events: { async *[Symbol.asyncIterator]() {
      while (!closed || queue.length) {
        if (queue.length) { yield queue.shift(); continue; }
        await wake.promise; wake = deferred<void>();
      }
    } }
  };
  return { turn, push, finish };
}
