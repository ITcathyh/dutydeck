import { type AgentEvent, isChildDiagnostic } from '@dutydeck/shared';
import type { TraceEntry } from './renderer-errors.js';

export function compactTraceEntries(events: AgentEvent[]): TraceEntry[] {
  const result: TraceEntry[] = [];
  const tools = new Map<string, TraceEntry>();
  const permissions = new Map<string, TraceEntry>();
  // 只在第一次合并时复制原事件数组；后续追加写自有缓冲，避免每个 chunk 全量复制。
  const partBuffers = new WeakMap<TraceEntry, any[]>();
  const capacityRetried = new Set(events.filter(event => event.type === 'status' && (event.data as any)?.state === 'capacity_retry').map(event => (event.data as any).causeAttemptId).filter((value): value is string => typeof value === 'string'));
  for (let event of events) {
    if (event.type === 'error' && event.attemptId && capacityRetried.has(event.attemptId) && (event.data as any)?.code === 'codex_capacity') continue;
    if (event.type === 'status' && isChildDiagnostic(event.data)) event = { ...event, type: 'tool_result' };
    if (event.type === 'task' || event.type === 'completed' || event.type === 'status') continue;
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, any> : { value: event.data };
    // 恢复期间写给 Web 时间线的说明可能早已过期，不能拼进 Agent 的回答。
    if (event.type === 'text' && (data.role === 'user' || data.source === 'lark_redispatch')) continue;
    // 账本只留每轮最近几屏的内容，更早的整屏帧只剩空壳（compacted），不是一段空白输出。
    if (event.type === 'raw_terminal' && data.compacted === true) continue;
    // 只有对象形态的 JSON 才可能是状态帧；普通终端文本不走 JSON.parse，免得每帧每条都抛一次异常。
    if (event.type === 'raw_terminal' && typeof data.text === 'string' && /^\s*\{/.test(data.text)) {
      try {
        const raw = JSON.parse(data.text);
        if (raw && typeof raw === 'object' && raw.type === 'status') continue;
      } catch { /* Non-JSON terminal output remains a visible execution record. */ }
    }
    const previous = result.at(-1);
    const role = data.role ?? 'assistant';
    if ((event.type === 'text' || event.type === 'thinking') && previous?.type === event.type && (previous.data.role ?? 'assistant') === role
      && previous.data.nativeTurnId === data.nativeTurnId && previous.data.nativeSource === data.nativeSource) {
      if (previous.data.parts || data.parts) {
        let parts = partBuffers.get(previous);
        if (!parts) {
          parts = [...(Array.isArray(previous.data.parts) ? previous.data.parts : [{ type: 'text', text: previous.data.text ?? '' }])];
          partBuffers.set(previous, parts);
        }
        const incoming = Array.isArray(data.parts) ? data.parts : [{ type: 'text', text: data.text ?? '' }];
        for (const part of incoming) {
          const last = parts.at(-1);
          if (part?.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: last.text + part.text };
          else parts.push(part);
        }
        previous.data.parts = parts;
      }
      previous.data.text = `${previous.data.text ?? ''}${data.text ?? ''}`;
      continue;
    }
    if ((event.type === 'tool_call' || event.type === 'tool_result') && data.id) {
      const existing = tools.get(String(data.id));
      if (!existing) {
        const terminal = /completed|failed|error|cancelled|rejected/.test(String(data.status ?? '').toLowerCase()) || event.type === 'tool_result';
        const entry = { type: event.type, data: { ...data, startedAt: data.startedAt ?? event.timestamp, ...(terminal ? { completedAt: data.completedAt ?? event.timestamp } : {}) }, timestamp: event.timestamp };
        tools.set(String(data.id), entry);
        result.push(entry);
        continue;
      }
      const incomingName = String(data.name ?? '').trim();
      const existingName = String(existing.data.name ?? '').trim();
      const incomingGeneric = !incomingName || /^(?:tool|tool call)$/i.test(incomingName);
      existing.type = event.type;
      existing.data = {
        ...existing.data,
        ...data,
        name: incomingGeneric ? existingName || incomingName || 'tool' : incomingName,
        input: data.input ?? existing.data.input,
        output: data.output ?? existing.data.output,
        startedAt: existing.data.startedAt ?? existing.timestamp,
        ...(/completed|failed|error|cancelled|rejected/.test(String(data.status ?? '').toLowerCase()) || event.type === 'tool_result' ? { completedAt: data.completedAt ?? event.timestamp } : {})
      };
      existing.timestamp = event.timestamp;
      continue;
    }
    if (event.type === 'permission_request' && data.id) {
      const permissionId = String(data.id);
      const existing = permissions.get(permissionId);
      if (existing) {
        existing.data = { ...existing.data, ...data };
        existing.timestamp = event.timestamp;
      } else {
        const entry = { type: event.type, data: { ...data }, timestamp: event.timestamp };
        permissions.set(permissionId, entry);
        result.push(entry);
      }
      continue;
    }
    result.push({ type: event.type, data: { ...data }, timestamp: event.timestamp });
  }
  return result;
}
