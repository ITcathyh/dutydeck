import { insideAgentSession } from '../cli/agent-session.js';
import { executeLocalRuntimeRequest, type LocalRuntimeRequestDependencies } from '../cli/local-runtime-request.js';

export const teamMemoryOperations = ['list', 'show', 'confirm', 'reject', 'drop', 'end', 'delete', 'status', 'organize', 'backfill'] as const;
export type TeamMemoryOperationName = (typeof teamMemoryOperations)[number];
export interface TeamMemoryCliInput { app?: string; status?: string; kind?: string; query?: string; limit?: string; offset?: string; expectedRevision?: string; note?: string; days?: string; chat?: string; dryRun?: boolean; url?: string; database?: string }

export async function runTeamMemoryCli(operation: TeamMemoryOperationName, number: string | undefined, input: TeamMemoryCliInput, dependencies: LocalRuntimeRequestDependencies = {}) {
  // 这里用的是安装管理员的凭据，能看到各群原话并改动条目；Agent 只能用 dutydeck agent team-memory。
  if (insideAgentSession()) throw Object.assign(new Error('只有安装管理员能在宿主机终端管理团队记忆，Agent 会话里不能用。查询和指出不对请用 dutydeck agent team-memory。'), { code: 'TEAM_MEMORY_OWNER_REQUIRED' });
  const base = `/api/lark/bots/${encodeURIComponent(input.app ?? '')}/team-memory`;
  const item = `${base}/${encodeURIComponent((number ?? '').replace(/^#/, ''))}`;
  let endpoint = item, method = 'POST', body: unknown;
  switch (operation) {
    case 'list': {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries({ status: input.status, kind: input.kind, q: input.query, limit: input.limit, offset: input.offset })) if (value !== undefined) query.set(key, value);
      endpoint = `${base}${query.size ? `?${query}` : ''}`; method = 'GET'; break;
    }
    case 'show': method = 'GET'; break;
    case 'status': endpoint = `${base}-status`; method = 'GET'; break;
    case 'organize': endpoint = `${base}/organize`; break;
    case 'backfill': endpoint = `${base}/backfill`; body = { days: Number(input.days), dryRun: input.dryRun === true, ...(input.chat ? { chatId: input.chat } : {}) }; break;
    default:
      body = { ...(input.expectedRevision ? { expectedRevision: Number(input.expectedRevision) } : {}), ...(input.note ? { note: input.note } : {}) };
      if (operation === 'delete') method = 'DELETE'; else endpoint = `${item}/${operation}`;
  }
  return executeLocalRuntimeRequest({ url: input.url, database: input.database, endpoint, method, body,
    errorSpec: { databaseRequired: 'TEAM_MEMORY_DATABASE_REQUIRED', daemonUnavailable: 'TEAM_MEMORY_DAEMON_UNAVAILABLE', localRuntimeRequired: 'TEAM_MEMORY_LOCAL_REQUIRED', requestFailed: 'TEAM_MEMORY_REQUEST_FAILED', requestFailedMessage: (status, message) => message ?? `HTTP ${status}` },
    createError: (code, message) => Object.assign(new Error(message), { code }) }, dependencies);
}
