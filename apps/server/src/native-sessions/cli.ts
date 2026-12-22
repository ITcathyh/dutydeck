import type { NativeSessionImportResult, NativeSessionList, NativeSessionSummary } from '@dutydeck/shared';
import { executeLocalRuntimeRequest, type LocalRuntimeRequestDependencies } from '../cli/local-runtime-request.js';

export interface NativeSessionsCliInput {
  /** 不给就是列出。 */
  nativeSessionId?: string;
  agentId?: string;
  confirmExited?: boolean;
  limit?: string;
  url?: string;
  database?: string;
  json?: boolean;
}

export class NativeSessionsCliError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'NativeSessionsCliError'; }
}

const terminalLabels: Record<NativeSessionSummary['terminal'], string> = { running: '原终端仍在使用', exited: '原终端已退出', unknown: '无法确认原终端是否退出' };
// 目录名和首句来自文件，去掉控制字符，不让它们改写用户的终端。
const plain = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

function formatList(list: NativeSessionList): string {
  if (!list.supported) return '没有可用的 Claude Code 或 Codex 终端 Agent，先在 Dutydeck 里添加一个。\n';
  const rows = list.sessions.map(session => [
    `${session.nativeSessionId}  ${session.agents[0]?.name ?? session.client}  ${new Date(session.lastActivityAt).toLocaleString()}`,
    `  目录：${plain(session.cwd)}${session.directoryExists ? '' : '（已不存在，不能导入）'}`,
    `  首句：${session.title ? plain(session.title) : '没有识别到'}`,
    `  状态：${session.importedSessionId ? `已导入为 ${session.importedSessionId}` : terminalLabels[session.terminal]}`,
  ].join('\n'));
  return `${[
    rows.join('\n\n') || '没有找到可以导入的终端会话。',
    ...(list.skipped ? [`已跳过 ${list.skipped} 个损坏或无法识别的会话文件。`] : []),
    ...(list.hasMore ? ['还有更早的会话没有列出，可以加大 --limit。'] : []),
    ...(rows.length ? ['导入：dutydeck session import <原生会话编号>'] : []),
  ].join('\n\n')}\n`;
}

export async function runNativeSessionsCli(input: NativeSessionsCliInput, dependencies: LocalRuntimeRequestDependencies & { env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  // Agent 的命令行里带着会话编号：终端会话的目录和首句任务只给本机所有者看。
  if ((dependencies.env ?? process.env).dutydeck_session_id) {
    throw new NativeSessionsCliError('NATIVE_SESSION_OWNER_REQUIRED', 'Agent 会话里不能查看或导入终端会话，请在你自己的终端里执行。');
  }
  if (!input.nativeSessionId && (input.agentId || input.confirmExited)) {
    throw new NativeSessionsCliError('NATIVE_SESSION_ID_REQUIRED', '导入要写原生会话编号；不带编号只会列出本机终端里的会话。');
  }
  const result = await executeLocalRuntimeRequest({
    url: input.url, database: input.database,
    ...(input.nativeSessionId ? { method: 'POST', endpoint: '/api/native-sessions/import',
      body: { nativeSessionId: input.nativeSessionId, ...(input.agentId ? { agentId: input.agentId } : {}), ...(input.confirmExited ? { confirmExited: true } : {}) } }
      : { method: 'GET', endpoint: `/api/native-sessions${input.limit ? `?limit=${encodeURIComponent(input.limit)}` : ''}` }),
    errorSpec: {
      databaseRequired: 'NATIVE_SESSIONS_DATABASE_REQUIRED', daemonUnavailable: 'NATIVE_SESSIONS_DAEMON_UNAVAILABLE',
      localRuntimeRequired: 'NATIVE_SESSIONS_LOCAL_RUNTIME_REQUIRED', requestFailed: 'NATIVE_SESSIONS_REQUEST_FAILED',
      requestFailedMessage: (status, message) => message ?? `请求失败（HTTP ${status}）`,
    },
    createError: (code, message) => new NativeSessionsCliError(code, code === 'NATIVE_SESSION_UNVERIFIED' ? `${message}确认已退出后，加上 --confirm-exited 重新执行。` : message),
  }, dependencies);
  if (input.json) return `${JSON.stringify(result)}\n`;
  if (!input.nativeSessionId) return formatList(result as NativeSessionList);
  const { session, created } = result as NativeSessionImportResult;
  return `${created ? '已导入' : '之前已经导入过'}：${session.id}\n在 Dutydeck 里给它发下一条消息，就会接着原来的上下文继续；现在还没有启动 Agent。不要再在原终端里打开这个会话。\n`;
}
