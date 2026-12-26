import { waitFor as waitForImpl } from '@testing-library/react';

// 10s 超时由 apps/web/vitest.setup.ts 统一配置，这些套件把默认轮询间隔从 50ms 缩短到 5ms。
export const waitFor: typeof waitForImpl = (callback, options) => waitForImpl(callback, { interval: 5, ...options });
