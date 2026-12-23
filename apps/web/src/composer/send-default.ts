import { useSyncExternalStore } from 'react';
import type { SendMode } from './Composer';
import type { ComposerDraft } from './composer-draft';

/** 执行中发消息默认怎么送：只保存在当前浏览器。「中断并发送」不能记成默认。 */
export type BusySendDefault = 'queue' | 'steer';
export const SEND_DEFAULT_STORAGE_KEY = 'dutydeck.send-default';

const listeners = new Set<() => void>();
// 存储不可用时只在本次打开的页面内生效。
let memoryValue: BusySendDefault | undefined;

export function readBusySendDefault(): BusySendDefault {
  if (memoryValue) return memoryValue;
  try { return window.localStorage.getItem(SEND_DEFAULT_STORAGE_KEY) === 'steer' ? 'steer' : 'queue'; }
  catch { return 'queue'; }
}

export function writeBusySendDefault(value: BusySendDefault): void {
  try {
    window.localStorage.setItem(SEND_DEFAULT_STORAGE_KEY, value);
    memoryValue = undefined;
  } catch { memoryValue = value; }
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === SEND_DEFAULT_STORAGE_KEY) listener(); };
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(listener); window.removeEventListener('storage', onStorage); };
}

export const useBusySendDefault = () => useSyncExternalStore(subscribe, readBusySendDefault, (): BusySendDefault => 'queue');

/** 草稿里选过的方式优先，否则用默认；当前 Agent 插不了话时改为排队，先出计划的消息也只能排队。 */
export function effectiveSendMode(draft: ComposerDraft, preferred: BusySendDefault, steerable: boolean): { mode: SendMode; steerUnavailable: boolean } {
  const chosen = draft.followDefault ? preferred : draft.mode;
  if (chosen === 'steer' && draft.planFirst) return { mode: 'queue', steerUnavailable: false };
  const steerUnavailable = chosen === 'steer' && !steerable;
  return { mode: steerUnavailable ? 'queue' : chosen, steerUnavailable };
}
