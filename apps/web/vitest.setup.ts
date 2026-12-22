import { afterEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// vitest 未开启 globals，@testing-library/react 的自动清理不会生效，这里手动挂上。
// 少了它，前一个用例的 DOM 会残留在 document.body，后续 screen.getBy* 会命中旧节点。
afterEach(() => {
  cleanup();
});

// Testing Library 的 findBy*/waitFor 自带 1000ms 超时（不受 vi.waitFor 的默认值影响）；
// 多 worker 并行的高负载下条件可能晚几百毫秒成立，曾出现整批 3 例超时、单跑全绿的 flake。
// 统一放到 10s：条件成立即返回，happy path 不增加耗时，真正挂死的用例仍会失败。
configure({ asyncUtilTimeout: 10_000 });
