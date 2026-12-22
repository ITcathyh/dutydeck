import type { ImportedSessionHistory, NativeSessionImportResult, NativeSessionList } from '@dutydeck/shared';
import { json, send } from './client';

export const nativeSessionRequests = {
  /** 本机终端里的 Claude Code、Codex 会话；目录和首句任务是敏感信息，不进浏览器缓存。 */
  nativeSessions: (limit: number) => json<NativeSessionList>(`/api/native-sessions?limit=${limit}`, { cache: 'no-store' }),
  importNativeSession: (input: { nativeSessionId: string; agentId?: string; confirmExited?: boolean }) =>
    send<NativeSessionImportResult>('POST', '/api/native-sessions/import', input),
  importedHistory: (sessionId: string) => json<ImportedSessionHistory>(`/api/sessions/${encodeURIComponent(sessionId)}/imported-history`, { cache: 'no-store' })
};
