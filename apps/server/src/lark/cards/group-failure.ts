import { groupSafeReason } from '../../platform/group-reason.js';

/** 失败回执里的原因：私聊照原文，群里只放写好的中文说明，否则用 fallback。 */
export const larkFailureText = (chatType: string | undefined, error: unknown, fallback: string) => {
  const message = error instanceof Error ? error.message : String(error);
  return chatType === 'p2p' ? message : groupSafeReason(message, fallback);
};
