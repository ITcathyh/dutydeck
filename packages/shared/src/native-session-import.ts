import type { Session } from './session-model.js';

/** 从本机终端导入的会话编号前缀，后接 64 位十六进制摘要。 */
export const importedSessionIdPrefix = 'ses_import_';
export const isImportedSessionId = (id: string) => id.startsWith(importedSessionIdPrefix);

export type NativeSessionClient = 'claude' | 'codex';
/** 原终端是否还在用这个会话；unknown 表示判断不了，不能当作已退出。 */
export type NativeTerminalState = 'running' | 'exited' | 'unknown';

/** 本机终端里已有的一个原生会话。目录和首句任务属于敏感信息，只给本机所有者，不写日志。 */
export interface NativeSessionSummary {
  client: NativeSessionClient;
  nativeSessionId: string;
  /** 能续接它的 Agent，第一个是默认选择。 */
  agents: Array<{ id: string; name: string }>;
  cwd: string;
  directoryExists: boolean;
  lastActivityAt: string;
  /** 首句任务，已截断；识别不到时没有。 */
  title?: string;
  terminal: NativeTerminalState;
  /** 已导入时对应的 Dutydeck 会话。 */
  importedSessionId?: string;
}

export interface NativeSessionList {
  sessions: NativeSessionSummary[];
  /** 损坏或无法识别、已跳过的文件数。 */
  skipped: number;
  /** 还有更早的会话没有列出。 */
  hasMore: boolean;
  /** 没有可用的 Claude Code 或 Codex 终端 Agent 时为 false。 */
  supported: boolean;
}

export interface NativeSessionImportResult { session: Session; created: boolean }

export interface ImportedSessionHistory {
  client: NativeSessionClient;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  /** false 表示更早或过长的内容没有列出，仍在原终端会话里。 */
  complete: boolean;
  /** 原路径上的文件已经不是导入的那个会话，不展示任何内容。 */
  mismatch?: true;
  /** 记录里夹着别的会话的内容，已略过。 */
  mixed?: true;
}
