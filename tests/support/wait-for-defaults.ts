import { afterAll, vi } from 'vitest';

// 统一的 vi.waitFor 默认值，替代各测试文件里复制的两段包装（先 import fast-wait-for，
// 再在模块体里把默认 timeout 改成 10s）：
// - interval 5ms：等待的条件几乎都是读内存或 SQLite，一次检查远小于 1ms，默认 50ms 会在
//   条件成立后空等；
// - timeout 10_000ms：跨真实 coordinator / runtime / 子进程管线时，共享高负载下条件可能
//   晚几百毫秒成立，Vitest 默认 1000ms 会误判 flaky。条件成立即返回，happy path 不增加耗时。
// 调用处显式传入的 interval / timeout（含数字形式的 timeout）优先。
const originalWaitFor = vi.waitFor;
afterAll(() => { vi.waitFor = originalWaitFor; });
vi.waitFor = ((callback: Parameters<typeof vi.waitFor>[0], options?: Parameters<typeof vi.waitFor>[1]) =>
  originalWaitFor(callback, {
    interval: 5,
    timeout: 10_000,
    ...(typeof options === 'number' ? { timeout: options } : options),
  })) as typeof vi.waitFor;
