import { createInterface } from 'node:readline';
import { constants } from 'node:fs';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { claudeProjectDirCandidates, codexSessionsRoot } from '@dutydeck/cli-adapters/paths';
import { claudeInputText, codexInputText, findRolloutBySessionId, lastCodexSessionMarker } from '@dutydeck/pty-driver';
import type { NativeSessionClient } from '@dutydeck/shared';

export interface NativeSessionFile { client: NativeSessionClient; path: string; nativeSessionId: string; size: number; mtimeMs: number }
export interface NativeSessionHead {
  cwd: string;
  title?: string;
  /** 首句里带有 Dutydeck 会话指纹：它本来就是 Dutydeck 启动的。 */
  dutydeckSessionId?: string;
}
/** ignored：不是终端里的交互会话，或还没有对话；unreadable：损坏或无法识别。 */
export type NativeSessionDescription = NativeSessionHead | 'ignored' | 'unreadable';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const nativeSessionIdPattern = new RegExp(`^${UUID}$`, 'i');
const CLAUDE_FILE = new RegExp(`^(${UUID})\\.jsonl$`, 'i');
const CODEX_FILE = new RegExp(`^rollout-.*?-(${UUID})(?:_[0-9a-f-]{36}|\\.\\d+)?\\.jsonl$`, 'i');
const HEAD_CHUNK = 64 * 1024;
/** 首句任务之前可能有很长的系统说明；超过这个范围还找不到就不再往后读。 */
const HEAD_LIMIT = 1024 * 1024;
const TITLE_LENGTH = 120;

async function filesIn(directory: string, pattern: RegExp, client: NativeSessionClient): Promise<NativeSessionFile[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(entries.map(async entry => {
    const id = entry.isFile() ? pattern.exec(entry.name)?.[1] : undefined;
    if (!id) return undefined;
    const path = join(directory, entry.name);
    // 列目录之后文件可能已被删除。
    const info = await stat(path).catch(() => undefined);
    return info ? { client, path, nativeSessionId: id.toLowerCase(), size: info.size, mtimeMs: info.mtimeMs } : undefined;
  }));
  return files.filter(file => file !== undefined);
}

async function directoriesBelow(root: string, depth: number): Promise<string[]> {
  if (!depth) return [root];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const nested = [];
  for (const entry of entries) if (entry.isDirectory()) nested.push(...await directoriesBelow(join(root, entry.name), depth - 1));
  return nested;
}

/** 数据目录下全部原生会话文件，最近活动的在前。 */
export async function nativeSessionFiles(client: NativeSessionClient, dataRoot: string): Promise<NativeSessionFile[]> {
  const directories = client === 'claude' ? await directoriesBelow(join(dataRoot, 'projects'), 1)
    : await directoriesBelow(codexSessionsRoot({ CODEX_HOME: dataRoot }), 3);
  const files: NativeSessionFile[] = [];
  for (const directory of directories) files.push(...await filesIn(directory, client === 'claude' ? CLAUDE_FILE : CODEX_FILE, client));
  if (client === 'codex') {
    const root = codexSessionsRoot({ CODEX_HOME: dataRoot });
    const generations = new Map<string, string | undefined>();
    for (const file of files) {
      const id = file.nativeSessionId;
      if (!generations.has(id)) generations.set(id, file.path);
      else generations.set(id, findRolloutBySessionId(root, id) ?? generations.get(id));
    }
    return files.filter(file => file.path === generations.get(file.nativeSessionId)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function withFile<T>(path: string, read: (handle: FileHandle) => Promise<T>): Promise<T> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return await read(handle); } finally { await handle.close(); }
}

/** 从头逐块读出完整的 JSONL 记录；调用方找到需要的内容就停，读入量不随文件大小增长。 */
async function* headRecords(handle: FileHandle): AsyncGenerator<any> {
  let pending = Buffer.alloc(0);
  for (let position = 0; position < HEAD_LIMIT;) {
    const chunk = Buffer.allocUnsafe(HEAD_CHUNK);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (!bytesRead) break;
    position += bytesRead;
    pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
    let start = 0;
    for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10, start)) {
      const line = pending.toString('utf8', start, end);
      start = end + 1;
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry && typeof entry === 'object') yield entry;
    }
    pending = pending.subarray(start);
  }
}

/** Codex 会话记录第一条写明的会话编号。 */
const codexSessionId = (entry: any): string | undefined => {
  const id = entry.type === 'session_meta' ? entry.payload?.id ?? entry.payload?.session_id : undefined;
  return typeof id === 'string' ? id.toLowerCase() : undefined;
};
const claudeSessionId = (entry: any): string | undefined =>
  (entry.type === 'user' || entry.type === 'assistant') && typeof entry.sessionId === 'string' ? entry.sessionId.toLowerCase() : undefined;

/** CLI 自己以用户身份写入的说明和斜杠命令记录，不是用户说的话。 */
export const isNativeScaffolding = (text: string) =>
  /^\s*(?:<\/?(?:[a-z0-9]*[_-][a-z0-9_-]*|instructions|permissions instructions|skill)(?:\s[^>]*)?>|# AGENTS\.md instructions|Caveat: The messages below)/i.test(text);

function titleOf(text: string): string | undefined {
  const characters = [...text.slice(0, TITLE_LENGTH * 8).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim()];
  if (!characters.length) return undefined;
  return characters.length > TITLE_LENGTH ? `${characters.slice(0, TITLE_LENGTH).join('')}…` : characters.join('');
}

async function describeClaude(file: NativeSessionFile, handle: FileHandle): Promise<NativeSessionDescription> {
  let parsed = false, conversation = false, cwd: string | undefined, title: string | undefined, dutydeckSessionId: string | undefined;
  for await (const entry of headRecords(handle)) {
    parsed = true;
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    if (entry.isSidechain === true || entry.entrypoint !== undefined && entry.entrypoint !== 'cli') return 'ignored';
    if (claudeSessionId(entry) !== file.nativeSessionId) continue;
    conversation = true;
    if (typeof entry.cwd === 'string') cwd ??= entry.cwd;
    const text = claudeInputText(entry);
    if (text === undefined) continue;
    dutydeckSessionId ??= lastCodexSessionMarker(text)?.sessionId;
    if (dutydeckSessionId) break;
    if (!isNativeScaffolding(text)) title = titleOf(text);
    if (cwd && title) break;
  }
  if (!parsed) return 'unreadable';
  if (!conversation) return 'ignored';
  // Claude 按启动目录存放会话，对不上时它自己也续接不了。
  if (!cwd || !claudeProjectDirCandidates(cwd, { CLAUDE_CONFIG_DIR: dirname(dirname(dirname(file.path))) }).includes(dirname(file.path))) return 'unreadable';
  return { cwd, title, dutydeckSessionId };
}

async function describeCodex(file: NativeSessionFile, handle: FileHandle): Promise<NativeSessionDescription> {
  let cwd: string | undefined, fallback: string | undefined, input = false;
  for await (const entry of headRecords(handle)) {
    const payload = entry.payload;
    if (cwd === undefined) {
      if (codexSessionId(entry) !== file.nativeSessionId || typeof payload?.cwd !== 'string') return 'unreadable';
      // exec、IDE 和子 Agent 的会话不是用户在终端里开的。
      if (payload.source !== undefined && payload.source !== 'cli') return 'ignored';
      cwd = payload.cwd as string;
      continue;
    }
    const text = codexInputText(entry);
    if (text === undefined) {
      if (input && entry.type === 'response_item' && payload?.type === 'message' && payload.role === 'assistant') break;
      continue;
    }
    const dutydeckSessionId = lastCodexSessionMarker(text)?.sessionId;
    if (dutydeckSessionId) return { cwd, dutydeckSessionId };
    // 界面事件里的是用户原话；模型记录里还混着 CLI 注入的说明，只作兜底。
    if (entry.type === 'event_msg') return { cwd, title: isNativeScaffolding(text) ? undefined : titleOf(text) };
    if (isNativeScaffolding(text)) continue;
    input = true;
    fallback ??= titleOf(text);
  }
  return cwd === undefined ? 'unreadable' : input ? { cwd, title: fallback } : 'ignored';
}

export async function describeNativeSession(file: NativeSessionFile): Promise<NativeSessionDescription> {
  try { return await withFile(file.path, handle => file.client === 'claude' ? describeClaude(file, handle) : describeCodex(file, handle)); }
  catch { return 'unreadable'; }
}

interface Tail { entries: any[]; partial: boolean }
async function tailOf(handle: FileHandle, end: number, bytes: number): Promise<Tail & { offset: number }> {
  const start = Math.max(0, end - bytes);
  const buffer = Buffer.alloc(end - start);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
  const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
  if (start) lines.shift();
  const entries = lines.flatMap(line => { try { const entry = JSON.parse(line); return entry && typeof entry === 'object' ? [entry] : []; } catch { return []; } });
  return { entries, partial: start > 0, offset: start ? start + buffer.indexOf(10) + 1 : 0 };
}

/** 读取文件 end 之前最多 bytes 字节里的完整记录；partial 表示前面还有内容没读。 */
export function tailRecords(path: string, end: number, bytes: number): Promise<Tail> {
  return withFile(path, handle => tailOf(handle, end, bytes));
}

/**
 * 同上，但先在同一个已打开的文件上核对会话编号：路径上的文件可能已换成别的会话。
 * 读出的记录也逐条核对，不属于这个会话的略过，mixed 表示略过了内容。
 */
export function sessionTail(file: Pick<NativeSessionFile, 'client' | 'path' | 'nativeSessionId' | 'size'>, bytes: number): Promise<Tail & { mixed: boolean } | 'mismatch'> {
  return withFile(file.path, async handle => {
    const own = await ownSessionIds(file, handle);
    if (!own) return 'mismatch';
    const { entries, partial, offset } = await tailOf(handle, file.size, bytes);
    let foreign = false;
    if (file.client === 'codex' && partial && entries.length && !codexSessionId(entries[0])) {
      // 只解析窗口之前的会话说明，确定窗口开头的消息归属。
      const lines = createInterface({ input: handle.createReadStream({ start: 0, end: offset - 1, autoClose: false }) });
      foreign = true;
      for await (const line of lines) {
        if (!line.includes('session_meta')) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const id = entry && codexSessionId(entry);
        if (id) foreign = !own.has(id);
      }
    }
    const kept = entries.filter(entry => {
      const id = file.client === 'codex' ? codexSessionId(entry) : claudeSessionId(entry);
      // Claude 每条消息都写着编号；Codex 只在会话说明里写，它之后的内容都属于那个会话。
      if (id !== undefined) foreign = !own.has(id);
      else if (file.client === 'claude') foreign = false;
      return !foreign;
    });
    return { entries: kept, partial, mixed: kept.length < entries.length };
  });
}

/** 这份记录里算作本会话的编号；第一个编号对不上时返回空。Codex 分叉出的会话在开头还带着上级会话的说明，继承来的对话也算本会话。 */
async function ownSessionIds(file: Pick<NativeSessionFile, 'client' | 'nativeSessionId'>, handle: FileHandle): Promise<Set<string> | undefined> {
  const own = new Set<string>();
  for await (const entry of headRecords(handle)) {
    if (file.client === 'claude') {
      if (claudeSessionId(entry) === file.nativeSessionId) return own.add(file.nativeSessionId);
      continue;
    }
    const id = codexSessionId(entry);
    if (!own.size && id !== file.nativeSessionId) return undefined;
    if (id) own.add(id);
    if (codexInputText(entry) !== undefined) break;
  }
  return own.size ? own : undefined;
}
