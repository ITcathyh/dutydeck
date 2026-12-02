import type { NormalizedDriverEvent } from '@dutydeck/shared';
import { claudeRateLimits, permissionDisplayText } from '@dutydeck/shared';
import { eventContentText, normalizeEventContent } from '@dutydeck/shared';

const RISK_TEXT_MAX_DEPTH = 64;
const RISK_TEXT_MAX_SIZE = 1_000_000;
/** Tool-call strings for the high-risk pattern. `undefined` when the input is nested or sized beyond what is checked. */
export function flattenRiskText(value: unknown): string | undefined {
  const output: string[] = [];
  const pending: Array<[unknown, number]> = [[value, 0]];
  let size = 0;
  while (pending.length) {
    const [item, depth] = pending.pop()!;
    size += typeof item === 'string' ? item.length + 1 : 1;
    if (size > RISK_TEXT_MAX_SIZE) return undefined;
    if (typeof item === 'string') { output.push(item); continue; }
    if (!item || typeof item !== 'object') continue;
    if (depth >= RISK_TEXT_MAX_DEPTH) return undefined;
    const children = Array.isArray(item) ? item : Object.values(item);
    if (size + children.length > RISK_TEXT_MAX_SIZE) return undefined;
    for (let index = children.length - 1; index >= 0; index--) pending.push([children[index], depth + 1]);
  }
  return output.join('\n');
}

const statusMap: Record<string, 'pending' | 'running' | 'completed' | 'failed'> = { pending: 'pending', in_progress: 'running', running: 'running', completed: 'completed', failed: 'failed' };
// claude-agent-acp 在上下文压缩时把进度横幅伪装成 agent_message_chunk 文本（"Compacting..." /
// "\n\nCompacting completed." / "\n\nCompacting failed: ..."）。这些不是 Agent 的回复内容，
// 归一化为 status 事件——Web 时间线与飞书卡片均跳过 status，避免把压缩进度渲染成一条消息。
const compactionPhase = (text: unknown): 'start' | 'completed' | 'failed' | undefined => {
  if (typeof text !== 'string') return undefined;
  if (text === 'Compacting...') return 'start';
  if (text === '\n\nCompacting completed.') return 'completed';
  if (text.startsWith('\n\nCompacting failed')) return 'failed';
  return undefined;
};
export function normalizeAcpxEvent(input: unknown): NormalizedDriverEvent | undefined {
  if (typeof input === 'string') { try { return normalizeAcpxEvent(JSON.parse(input)); } catch { return { type: 'raw_terminal', data: { text: input }, raw: input }; } }
  if (!input || typeof input !== 'object') return;
  const event = input as Record<string, any>; const update = event.params?.update ?? event.update ?? event.data?.update ?? event; const kind = update.sessionUpdate ?? event.tag ?? event.type;
  if (kind === 'text_delta' || kind === 'agent_message_chunk' || kind === 'text' || kind === 'agent_thought_chunk' || kind === 'thinking') {
    const content = update.content ?? event.content;
    const parts = normalizeEventContent(content ?? { type: 'text', text: event.text ?? event.message ?? '' });
    const text = eventContentText(parts);
    const phase = parts.every(part => part.type === 'text') ? compactionPhase(text) : undefined;
    if (phase) return { type: 'status', data: { state: 'compaction', phase, ...(phase === 'failed' ? { detail: text.slice('\n\nCompacting failed'.length).replace(/^[:\s]+/, '').trim() || undefined } : {}) } };
    return { type: event.stream === 'thought' || kind === 'agent_thought_chunk' || kind === 'thinking' ? 'thinking' : 'text', data: { text, ...(parts.some(part => part.type !== 'text') ? { parts } : {}) } };
  }
  if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_result') {
    const complete = statusMap[update.status] ?? (kind === 'tool_result' ? 'completed' : 'running');
    const content = update.content ?? event.content;
    const parts = content === undefined ? undefined : normalizeEventContent(content);
    return { type: complete === 'completed' || complete === 'failed' ? 'tool_result' : 'tool_call', data: {
      id: update.toolCallId ?? event.toolCallId ?? event.id, name: update.title ?? event.title ?? event.name ?? 'tool',
      input: update.rawInput ?? event.rawInput ?? event.input,
      output: update.rawOutput ?? event.rawOutput ?? event.output,
      ...(parts?.length ? { parts } : {}), status: complete
    } };
  }
  if (kind === 'permission_request' || kind === 'permission_escalation') return { type: 'permission_request', data: { id: event.requestId ?? event.id ?? update.toolCallId, toolCallId: update.toolCallId, ...permissionFacts({ ...update, title: update.title ?? event.toolTitle }), options: update.options ?? [], status: 'pending' } };
  if (kind === 'usage_update') {
    const rateLimits = claudeRateLimits(event.rateLimit ?? update._meta?.['_claude/rateLimit'], new Date().toISOString());
    return { type: 'status', data: { state: 'usage', used: update.used, size: update.size, breakdown: event.breakdown, cost: update.cost, ...(rateLimits ? { rateLimits } : {}) } };
  }
  if (kind === 'available_commands_update') return { type: 'status', data: { state: 'commands', availableCommands: event.availableCommands ?? update.availableCommands ?? [] } };
  if (kind === 'error') return { type: 'error', data: { message: event.message ?? event.error?.message ?? 'Agent error', detail: event } };
  if (kind === 'done' || kind === 'completed' || kind === 'result' || event.result?.stopReason) return { type: 'completed', data: { stopReason: event.stopReason ?? event.result?.stopReason ?? 'end_turn' } };
  if (kind === 'status') return { type: 'status', data: { state: event.text ?? event.state ?? 'running', ...event } };
  return { type: 'raw_terminal', data: { text: JSON.stringify(input) }, raw: JSON.stringify(input) };
}
export function permissionFacts(tool: any, secrets: string[] = []) {
  const input = tool?.rawInput ?? tool?.input;
  const fields = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const clean = (value: unknown, limit?: number) => permissionDisplayText(value, secrets, limit);
  const cwd = clean(fields.cwd ?? fields.workdir ?? fields.working_directory);
  const resource = clean(fields.path ?? fields.file_path ?? fields.url ?? tool?.locations?.[0]?.path);
  const rawCommand = fields.command ?? fields.cmd;
  const command = clean(rawCommand);
  // 展示文本与字符串原文逐字相同，说明没有被脱敏、截断或去掉控制字符；数组形式的命令没有展示文本。
  const commandExact = typeof rawCommand === 'string' && command !== '' && command === rawCommand;
  // 审批卡的意图摘要按执行端声明的工具类别拼；涉及多个文件时带上数量。
  const kind = clean(tool?.kind, 40);
  const resourceCount = Array.isArray(tool?.locations) && tool.locations.length > 1 ? tool.locations.length : undefined;
  return {
    title: clean(fields.description) || clean(tool?.title) || 'Agent 请求执行受控操作',
    ...(cwd || resource || command || kind ? { operation: { source: 'acp_tool_call' as const, ...(kind ? { kind } : {}), ...(cwd ? { cwd } : {}), ...(resource ? { resource, ...(resourceCount ? { resourceCount } : {}) } : {}), ...(command ? { command, ...(commandExact ? { commandExact: true as const } : {}) } : {}) } } : {})
  };
}
