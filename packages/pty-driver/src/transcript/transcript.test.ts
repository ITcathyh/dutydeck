/**
 * Tests for transcript event extraction (Claude jsonl + Codex rollout).
 *
 * Uses real temp directories and files; the tailer polls at a fast interval
 * so the suite stays quick while exercising the actual fs-watching path.
 *
 * Run: pnpm vitest run packages/pty-driver/src/transcript/transcript.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedDriverEvent } from '@dutydeck/shared';
import { pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { ClaudeTranscriptTailer, claudeApiError, claudeUsageLimitMayContinue, claudeUsageLimitWithoutContinue, mapClaudeEntry, resolveClaudeTranscriptPath } from './claude.js';
import { CodexTranscriptTailer, resolveCodexRolloutPath } from './codex.js';
import { createTranscriptTailer } from './index.js';
import { JsonlTailer } from './tail.js';

/** 等轮询读到期望事件，再 flush 一次让迟到的重复事件也落进来，后面的精确断言照旧。 */
async function settle(tailer: { flush(): Promise<void> }, ready: () => boolean): Promise<void> {
  await vi.waitFor(() => { if (!ready()) throw new Error('transcript events not yet emitted'); }, { timeout: 5_000, interval: 10 });
  await tailer.flush();
}

let tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dutydeck-transcript-${prefix}-`));
  tempRoots.push(dir);
  return dir;
}

beforeEach(() => {
  tempRoots = [];
});

afterEach(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
});

function collect(source: { onEvent(cb: (e: NormalizedDriverEvent) => void): void }): NormalizedDriverEvent[] {
  const events: NormalizedDriverEvent[] = [];
  source.onEvent(e => events.push(e));
  return events;
}

function sourceId(path: string, offset: number, rawLine: string, eventIndex: number): string {
  return createHash('sha256')
    .update(path)
    .update('\0')
    .update(String(offset))
    .update('\0')
    .update(rawLine)
    .update('\0')
    .update(String(eventIndex))
    .digest('hex');
}

describe('ClaudeTranscriptTailer (explicit path)', () => {
  it('ignores API request snapshots without replaying historical tools or changing turn boundaries', async () => {
    const dir = makeTempDir('claude-request-snapshots');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');
    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 60_000 });
    const events = collect(tailer);
    const append = async (...entries: unknown[]) => {
      appendFileSync(file, entries.map(entry => JSON.stringify(entry) + '\n').join(''));
      await tailer.flush();
    };
    // Sanitized shape from Claude's persisted API request blobs: historical
    // messages carry roles, but have no native transcript UUID or timestamp.
    const snapshot = (role: string, content: unknown) => ({
      type: 'api-request-blob', sessionId: 'session', hash: 'snapshot-hash', message: { role, content },
    });
    tailer.start();
    try {
      await tailer.flush();
      let received = false;
      const receipt = tailer.waitForInput('current prompt', new AbortController().signal).then(() => { received = true; });
      await append(snapshot('user', [{ type: 'text', text: 'current prompt' }]));
      expect(received).toBe(false);
      await append({ type: 'user', uuid: 'input', message: { role: 'user', content: 'current prompt' } });
      await receipt;
      const snapshots = [
        snapshot('assistant', [{ type: 'tool_use', id: 'old-tool', name: 'Bash', input: { command: 'git status' } }]),
        snapshot('assistant', [{ type: 'thinking', thinking: 'old thought' }, { type: 'text', text: 'old answer' }]),
        snapshot('user', [{ type: 'tool_result', tool_use_id: 'other-old-tool', content: 'old result' }]),
      ];
      for (const entry of snapshots) expect(mapClaudeEntry(entry)).toBeUndefined();
      await append(...snapshots);
      expect(events).toEqual([]);
      expect(tailer.hasTurnTerminal()).toBe(false);
      await append(
        { type: 'assistant', uuid: 'call', parentUuid: 'input', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'current-tool', name: 'Bash', input: { command: 'git status' } }] } },
        { type: 'user', uuid: 'result', parentUuid: 'call', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'current-tool', content: 'clean' }] } },
        { type: 'assistant', uuid: 'final', parentUuid: 'result', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'current answer' }] } },
      );
      expect(events.map(event => [event.type, event.data.id ?? event.data.text])).toEqual([
        ['tool_call', 'current-tool'], ['tool_result', 'current-tool'], ['text', 'current answer'],
      ]);
      await append(snapshot('user', [{ type: 'text', text: 'old prompt' }]));
      expect(tailer.hasTurnTerminal()).toBe(true);
    } finally { tailer.stop(); }
  });

  it('maps a provider synthetic placeholder to a structured retryable error', () => {
    const entry = {
      type: 'assistant',
      isApiErrorMessage: false,
      message: {
        role: 'assistant',
        model: '<synthetic>',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'No response requested.' }],
      },
    };

    expect(mapClaudeEntry(entry)).toEqual([{
      type: 'error',
      data: {
        message: 'Claude 未产生模型回复，请重试此任务。',
        code: 'provider_no_model_reply',
        retryable: true,
      },
    }]);
    expect(mapClaudeEntry({ ...entry, isApiErrorMessage: true })).toBeUndefined();
    expect(mapClaudeEntry({ ...entry, isSidechain: true })).toBeUndefined();
    expect(mapClaudeEntry({
      ...entry,
      message: { ...entry.message, model: 'claude-opus-4-8', content: [{ type: 'text', text: 'real answer' }] },
    })).toEqual([{ type: 'text', data: { text: 'real answer' } }]);
    const syntheticToolUse = {
      ...entry,
      message: {
        ...entry.message,
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: '先执行检查' },
          { type: 'tool_use', id: 'toolu_synthetic', name: 'Bash', input: { command: 'true' } },
        ],
      },
    };
    expect(mapClaudeEntry(syntheticToolUse)).toEqual([
      { type: 'text', data: { text: '先执行检查' } },
      { type: 'tool_call', data: { id: 'toolu_synthetic', name: 'Bash', input: { command: 'true' }, status: 'running' } },
    ]);
    expect(mapClaudeEntry({ ...syntheticToolUse, isApiErrorMessage: true })).toBeUndefined();
    expect(mapClaudeEntry({ ...syntheticToolUse, isSidechain: true })).toBeUndefined();
  });

  it('flushes complete records once and retains a partial line for the next flush', async () => {
    const dir = makeTempDir('claude-flush');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');
    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 60_000 });
    const events = collect(tailer);
    tailer.start();
    try {
      const rawLine = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: '完整总结🙂' } });
      const record = rawLine + '\n';
      appendFileSync(file, record.slice(0, -2));
      await tailer.flush();
      expect(events).toEqual([]);
      appendFileSync(file, record.slice(-2));
      await tailer.flush();
      await tailer.flush();
      expect(events).toEqual([{
        type: 'text',
        data: { text: '完整总结🙂' },
        sourceId: sourceId(file, 0, rawLine, 0),
      }]);
    } finally { tailer.stop(); }
  });

  it('maps assistant thinking/text/tool_use and user tool_result in order', async () => {
    const dir = makeTempDir('claude-explicit');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');

    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    appendFileSync(file, JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'let me think about this' },
          { type: 'text', text: 'Here is the answer.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/a/b.ts' } },
        ],
      },
    }) + '\n');
    await settle(tailer, () => events.length >= 3);

    expect(events.map(e => e.type)).toEqual(['thinking', 'text', 'tool_call']);
    expect(events[0]!.data).toEqual({ text: 'let me think about this' });
    expect(events[1]!.data).toEqual({ text: 'Here is the answer.' });
    expect(events[2]!.data).toEqual({
      id: 'toolu_1',
      name: 'Read',
      input: { file_path: '/a/b.ts' },
      status: 'running',
    });

    appendFileSync(file, JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file contents here' },
        ],
      },
    }) + '\n');
    await settle(tailer, () => events.length >= 4);

    expect(events.map(e => e.type)).toEqual(['thinking', 'text', 'tool_call', 'tool_result']);
    expect(events[3]!.data).toEqual({
      id: 'toolu_1',
      status: 'completed',
      output: 'file contents here',
    });

    tailer.stop();
  });

  it('maps failed tool_result and array-form tool_result content', async () => {
    const dir = makeTempDir('claude-failed');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');

    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    appendFileSync(file, JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_err',
          is_error: true,
          content: [{ type: 'text', text: 'ENOENT: no such file' }],
        }],
      },
    }) + '\n');
    await settle(tailer, () => events.length >= 1);

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('tool_result');
    expect(events[0]!.data.status).toBe('failed');
    expect(events[0]!.data.output).toBe('ENOENT: no such file');

    tailer.stop();
  });

  it('buffers a half-written line and emits only once the newline arrives', async () => {
    const dir = makeTempDir('claude-halfline');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');

    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    appendFileSync(file, '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"HALFW');
    // flush() drains through the current end of file, so the partial line has
    // definitely been read (and must have been held back) before asserting.
    await tailer.flush();
    expect(events).toHaveLength(0);

    appendFileSync(file, 'RITE"}]}}\n');
    await settle(tailer, () => events.length >= 1);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('text');
    expect(events[0]!.data.text).toBe('HALFWRITE');

    tailer.stop();
  });

  it('skips malformed lines and sidechain / API-error entries', async () => {
    const dir = makeTempDir('claude-skip');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');

    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    appendFileSync(file, 'this is not json\n');
    appendFileSync(file, JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      message: { role: 'assistant', content: [{ type: 'text', text: 'subagent chatter' }] },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'assistant',
      isApiErrorMessage: true,
      error: 'rate_limit',
      message: { role: 'assistant', content: [{ type: 'text', text: 'rate limited' }] },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'real answer' }] },
    }) + '\n');
    await settle(tailer, () => events.length >= 1);

    expect(events).toHaveLength(1);
    expect(events[0]!.data.text).toBe('real answer');

    tailer.stop();
  });

  it('polls until a not-yet-created transcript file appears', async () => {
    const dir = makeTempDir('claude-lazy');
    const file = join(dir, 'future-session.jsonl');

    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    // 先确定性跑完一轮「文件尚未创建」的扫描（建立出生等待语义），再创建文件；
    // 后续事件由 settle 的条件等待收口，不再固定 sleep 等轮询周期。
    await tailer.flush();
    writeFileSync(file, JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first line after creation' }] },
    }) + '\n');
    await settle(tailer, () => events.length >= 1);

    expect(events).toHaveLength(1);
    expect(events[0]!.data.text).toBe('first line after creation');

    tailer.stop();
  });

  it('emits nothing after stop()', async () => {
    const dir = makeTempDir('claude-stop');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');

    // Stop must end polling itself: flush() would read the file on demand and
    // prove nothing, so a fake clock crosses poll periods instead.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
      const events = collect(tailer);
      tailer.start();
      tailer.stop();

      appendFileSync(file, JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'after stop' }] },
      }) + '\n');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(events).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The six API-error shapes observed in real Claude Code transcripts: the
// `error` enum, the HTTP status when the CLI had one, and the CLI's own text.
const apiErrorRecord = (error: string, text: string, apiErrorStatus?: number) => ({
  type: 'assistant', uuid: `uuid-${error}`, isApiErrorMessage: true, error,
  ...(apiErrorStatus ? { apiErrorStatus } : {}),
  message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
});
const apiErrorForms = [
  { name: 'rate_limit', record: apiErrorRecord('rate_limit', "You've hit your session limit · resets 9:40pm (Asia/Shanghai)", 429),
    hint: 'Claude 额度已用完，约在 9:40pm (Asia/Shanghai) 重置。重置后回复「继续」让它接着做，不要重发原消息：用 claude.ai 订阅登录时，Claude Code 可能已在重置后自动继续这一轮。', code: 'claude_api_rate_limit' },
  { name: 'server_error', record: apiErrorRecord('server_error', 'API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment. If it persists, check https://status.claude.com.', 529),
    hint: 'Claude 上游暂时不可用（过载、服务端错误或网络中断），Claude Code 已在内部重试过。请稍后重发。', code: 'claude_api_server_error' },
  { name: 'authentication_failed', record: apiErrorRecord('authentication_failed', 'Please run /login · API Error: 401 OAuth access token has expired. Re-authenticate to continue.', 401),
    hint: 'Claude 登录或凭据已失效，重试无效。请到开发机上重新登录 Claude Code（/login），或检查网关凭据。', code: 'claude_api_authentication_failed' },
  { name: 'model_not_found', record: apiErrorRecord('model_not_found', "There's an issue with the selected model (gemini-3.7-flash-high). It may not exist or you may not have access to it.", 404),
    hint: 'Claude 拒绝了这次请求，模型或请求配置有误，重试无效。请检查 Agent 配置或 /new 的 --model 参数。', code: 'claude_api_model_not_found' },
  { name: 'invalid_request (context too long)', record: apiErrorRecord('invalid_request', 'Prompt is too long'),
    hint: '本会话上下文已超出模型上限，重试无效。请用 /new 开新会话（加 --handoff 可带上交接信息）。', code: 'claude_context_too_long' },
  { name: 'unknown', record: apiErrorRecord('unknown', 'API Error: 400 Request contains an invalid argument.', 400),
    hint: 'Claude 拒绝了这次请求，模型或请求配置有误，重试无效。请检查 Agent 配置或 /new 的 --model 参数。', code: 'claude_api_unknown' },
];

describe('Claude API-error records', () => {
  it.each(apiErrorForms)('maps $name to an actionable hint plus the original first line', ({ record, hint, code }) => {
    const raw = record.message.content[0]!.text;
    expect(claudeApiError(record)).toEqual({
      type: 'error',
      data: { message: `${hint}\n原文：${raw}`, code, retryable: code === 'claude_api_server_error' },
      sourceId: `claude-api-error:${record.uuid}`,
    });
    // Still not model output: the plain mapper never emits it.
    expect(mapClaudeEntry(record)).toBeUndefined();
  });

  // Synthetic bodies: auto-continue applies only to claude.ai usage limits, which carry a reset time.
  it.each([
    ['billing_error', 'Credit balance is too low', 400],
    ['rate_limit', 'API Error: 429 Too Many Requests', 429],
  ] as const)('keeps the plain hint for %s without a reset time', (error, text, status) => {
    expect(claudeApiError(apiErrorRecord(error, text, status))?.data).toMatchObject({
      code: `claude_api_${error}`, retryable: false,
      message: `Claude 上游限流或额度已用尽。请等额度恢复后再重发，或换用其他模型。\n原文：${text}`,
    });
  });

  // Same criterion as the 「继续」 hint: Lark hides the retry button only for this kind.
  it.each([
    ['rate_limit', "You've hit your session limit · resets 9:40pm (Asia/Shanghai)", 429, true],
    ['rate_limit', 'API Error: 429 Too Many Requests', 429, false],
    ['billing_error', 'Credit balance is too low · resets 9:40pm', 400, false],
    ['server_error', 'API Error: 529 Overloaded. resets soon', 529, false],
  ] as const)('reports whether a %s error (%s) may be continued by Claude itself', (error, text, status, expected) => {
    expect(claudeUsageLimitMayContinue(claudeApiError(apiErrorRecord(error, text, status))?.data)).toBe(expected);
  });

  // The hint and the Lark retry decision read the same quoted line, so they always agree.
  it.each([
    ['a reset time on a later line', "You've hit your session limit\nresets 9:40pm (Asia/Shanghai)"],
    ['a reset time past the quoted 300 characters', `You've hit your session limit ${'x'.repeat(300)} · resets 9:40pm`],
  ])('keeps the plain rate-limit hint for %s', (_name, text) => {
    const data = claudeApiError(apiErrorRecord('rate_limit', text, 429))!.data;
    expect(String(data.message)).toMatch(/^Claude 上游限流或额度已用尽。请等额度恢复后再重发，或换用其他模型。\n原文：/);
    expect(claudeUsageLimitMayContinue(data)).toBe(false);
  });

  it('replaces the continue advice with the plain one for a stopped session, keeping the quoted line', () => {
    const text = "You've hit your session limit · resets 9:40pm (Asia/Shanghai)";
    const data = claudeApiError(apiErrorRecord('rate_limit', text, 429))!.data;
    expect(claudeUsageLimitWithoutContinue(data)).toEqual({ ...data,
      message: `Claude 上游限流或额度已用尽，额度约在 9:40pm (Asia/Shanghai) 重置。请等额度恢复后再重发，或换用其他模型。\n原文：${text}` });
    const gateway = claudeApiError(apiErrorRecord('rate_limit', 'API Error: 429 Too Many Requests', 429))!.data;
    expect(claudeUsageLimitWithoutContinue(gateway)).toBe(gateway);
  });

  it('quotes only a redacted first line of at most 300 characters', () => {
    const text = `Failed to authenticate. API Error: 401 Bearer sk-ant-api03-secretsecret token=abc123 ${'x'.repeat(400)}\n{"second":"line"}`;
    const message = String(claudeApiError(apiErrorRecord('authentication_failed', text, 401))?.data.message);
    const quoted = message.split('原文：')[1]!;
    expect(quoted).not.toContain('sk-ant');
    expect(quoted).not.toContain('abc123');
    expect(quoted).not.toContain('second');
    expect(quoted).toContain('Bearer [REDACTED]');
    expect(Array.from(quoted)).toHaveLength(301);
    expect(quoted.endsWith('…')).toBe(true);
  });

  it('ignores ordinary and sidechain entries', () => {
    expect(claudeApiError({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 500' }] } })).toBeUndefined();
    expect(claudeApiError({ ...apiErrorForms[0]!.record, isSidechain: true })).toBeUndefined();
  });

  it('maps a compact boundary to the same compaction status the ACP driver reports', () => {
    expect(mapClaudeEntry({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 221_751 } }))
      .toEqual([{ type: 'status', data: { state: 'compaction', phase: 'completed' } }]);
  });

  const tailFile = async (records: unknown[]) => {
    const dir = makeTempDir('claude-api-error');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');
    const tailer = new ClaudeTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 60_000 });
    const events = collect(tailer);
    tailer.start();
    appendFileSync(file, records.map(record => JSON.stringify(record) + '\n').join(''));
    await tailer.flush();
    tailer.stop();
    return { tailer, events };
  };
  const toolUse = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } };
  const toolResult = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } };
  const answer = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

  it('holds the last error back as the turn failure when no model output follows', async () => {
    const { tailer, events } = await tailFile([toolUse, toolResult, apiErrorForms[0]!.record]);
    expect(events.map(event => event.type)).toEqual(['tool_call', 'tool_result']);
    expect(tailer.takeTurnError()).toEqual(claudeApiError(apiErrorForms[0]!.record));
    // Taking it clears it: the next turn starts clean.
    expect(tailer.takeTurnError()).toBeUndefined();
  });

  it('drops an error superseded by later model output', async () => {
    const { tailer, events } = await tailFile([apiErrorForms[1]!.record, answer('real answer')]);
    expect(events.map(event => event.type)).toEqual(['text']);
    expect(tailer.takeTurnError()).toBeUndefined();
  });

  it('drops an error that directly follows a text step, which the runtime already completes', async () => {
    const { tailer } = await tailFile([answer('partial answer'), apiErrorForms[1]!.record]);
    expect(tailer.takeTurnError()).toBeUndefined();
  });
});

describe('JsonlTailer checkpoint and restore', () => {
  const textEntry = (text: string) => ({ text });
  const mapText = (entry: { text?: unknown }) => typeof entry.text === 'string'
    ? [{ type: 'text' as const, data: { text: entry.text } }]
    : undefined;

  it('keeps normal start-at-end behavior and only tails later records', async () => {
    const dir = makeTempDir('normal-tail');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${JSON.stringify(textEntry('history'))}\n`);
    const tailer = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
    const events = collect(tailer);

    tailer.start();
    expect(events).toEqual([]);
    appendFileSync(file, `${JSON.stringify(textEntry('new'))}\n`);
    await tailer.flush();

    expect(events).toHaveLength(1);
    expect(events[0]!.data).toEqual({ text: 'new' });
    tailer.stop();
  });

  it('checkpoints an existing UTF-8 partial line at its preceding newline and restores it once', async () => {
    const dir = makeTempDir('existing-partial-recovery');
    const file = join(dir, 'session.jsonl');
    const history = `${JSON.stringify(textEntry('history'))}\n`;
    const partialRecord = Buffer.from(`${JSON.stringify(textEntry('later 🙂'))}\n`, 'utf8');
    const emojiStart = partialRecord.indexOf(Buffer.from('🙂', 'utf8'));
    const partialLength = emojiStart + 2;
    writeFileSync(file, Buffer.concat([Buffer.from(history), partialRecord.subarray(0, partialLength)]));

    const first = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
    const firstEvents = collect(first);
    first.start();
    await first.flush();
    const cursor = first.checkpoint();
    expect(firstEvents).toEqual([]);
    expect(cursor).toEqual({ path: file, offset: Buffer.byteLength(history) });
    first.stop();

    appendFileSync(file, partialRecord.subarray(partialLength));
    const recovered = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
    const recoveredEvents = collect(recovered);
    recovered.restore(cursor);
    recovered.start();
    await recovered.flush();

    expect(recoveredEvents.map(event => event.data.text)).toEqual(['later 🙂']);
    expect(recovered.checkpoint()).toEqual({ path: file, offset: Buffer.byteLength(history) + partialRecord.length });
    recovered.stop();
  });

  it('replays records appended while stopped from its complete-line checkpoint', async () => {
    const dir = makeTempDir('offline-recovery');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');
    const first = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
    const firstEvents = collect(first);
    first.start();
    appendFileSync(file, `${JSON.stringify(textEntry('before restart'))}\n`);
    await first.flush();
    const cursor = first.checkpoint();
    first.stop();

    appendFileSync(file, `${JSON.stringify(textEntry('while offline one'))}\n`);
    appendFileSync(file, `${JSON.stringify(textEntry('while offline two'))}\n`);
    const recovered = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
    const recoveredEvents = collect(recovered);
    recovered.restore(cursor);
    recovered.start();
    await recovered.flush();

    expect(firstEvents.map(event => event.data.text)).toEqual(['before restart']);
    expect(recoveredEvents.map(event => event.data.text)).toEqual(['while offline one', 'while offline two']);
    recovered.stop();
  });

  it('uses stable IDs for replay while distinguishing duplicate records by byte offset', async () => {
    const dir = makeTempDir('replay-ids');
    const file = join(dir, 'session.jsonl');
    const rawLine = JSON.stringify(textEntry('same text'));
    writeFileSync(file, `${rawLine}\n${rawLine}\n`);

    const replay = async () => {
      const tailer = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
      const events = collect(tailer);
      tailer.restore({ path: file, offset: 0 });
      tailer.start();
      await tailer.flush();
      tailer.stop();
      return events;
    };
    const first = await replay();
    const second = await replay();

    expect(first.map(event => event.sourceId)).toEqual(second.map(event => event.sourceId));
    expect(first[0]!.sourceId).toBe(sourceId(file, 0, rawLine, 0));
    expect(first[1]!.sourceId).not.toBe(first[0]!.sourceId);
  });

  it('does not checkpoint a partial UTF-8 line and decodes it after the remaining bytes arrive', async () => {
    const dir = makeTempDir('utf8-checkpoint');
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, '');
    const tailer = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
    const events = collect(tailer);
    const bytes = Buffer.from(`${JSON.stringify(textEntry('中文🙂'))}\n`, 'utf8');
    const emojiStart = bytes.indexOf(Buffer.from('🙂', 'utf8'));

    tailer.start();
    appendFileSync(file, bytes.subarray(0, emojiStart + 2));
    await tailer.flush();
    expect(events).toEqual([]);
    expect(tailer.checkpoint()).toEqual({ path: file, offset: 0 });

    appendFileSync(file, bytes.subarray(emojiStart + 2));
    await tailer.flush();
    expect(events[0]!.data).toEqual({ text: '中文🙂' });
    expect(tailer.checkpoint()).toEqual({ path: file, offset: bytes.length });
    tailer.stop();
  });

  it('starts a path-less cursor at the beginning of a transcript created later', async () => {
    const dir = makeTempDir('pathless-recovery');
    const file = join(dir, 'session.jsonl');
    const tailer = new JsonlTailer({ resolvePath: () => file, mapEntry: mapText });
    const events = collect(tailer);

    tailer.restore({ offset: 0 });
    tailer.start();
    writeFileSync(file, `${JSON.stringify(textEntry('first record'))}\n`);
    await tailer.flush();

    expect(events.map(event => event.data.text)).toEqual(['first record']);
    tailer.stop();
  });

  it('rejects a path-less cursor with a non-zero offset', () => {
    const tailer = new JsonlTailer({ resolvePath: () => undefined, mapEntry: mapText });

    expect(() => tailer.restore({ offset: 1 })).toThrow('Invalid transcript cursor');
  });

  it('rejects recovery into another transcript or a truncated transcript', () => {
    const dir = makeTempDir('invalid-recovery');
    const original = join(dir, 'original.jsonl');
    const other = join(dir, 'other.jsonl');
    writeFileSync(original, `${JSON.stringify(textEntry('original'))}\n`);
    writeFileSync(other, `${JSON.stringify(textEntry('other'))}\n`);

    const wrongPath = new JsonlTailer({ resolvePath: () => other, mapEntry: mapText });
    expect(() => wrongPath.restore({ path: original, offset: 0 })).toThrow('cursor path');

    const truncated = new JsonlTailer({ resolvePath: () => original, mapEntry: mapText });
    expect(() => truncated.restore({
      path: original,
      offset: Buffer.byteLength(`${JSON.stringify(textEntry('original'))}\n`) + 1,
    })).toThrow('before cursor offset');
  });
});

describe('ClaudeTranscriptTailer (directory resolution + switching)', () => {
  it('resolves the newest jsonl by cwd project key and switches to a newer file', async () => {
    const configDir = makeTempDir('claude-config');
    const cwd = makeTempDir('claude-cwd');
    process.env.CLAUDE_CONFIG_DIR = configDir;

    const projectKey = cwd.replace(/[^A-Za-z0-9-]/g, '-');
    const projectDir = join(configDir, 'projects', projectKey);
    mkdirSync(projectDir, { recursive: true });

    const oldFile = join(projectDir, 'old-session.jsonl');
    const midFile = join(projectDir, 'mid-session.jsonl');
    writeFileSync(oldFile, JSON.stringify({ type: 'summary' }) + '\n');
    writeFileSync(midFile, JSON.stringify({ type: 'summary' }) + '\n');
    const now = Date.now() / 1000;
    utimesSync(oldFile, now - 10_000, now - 10_000);
    utimesSync(midFile, now - 5_000, now - 5_000);

    expect(resolveClaudeTranscriptPath(cwd)).toBe(midFile);

    const tailer = new ClaudeTranscriptTailer({ cwd, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();
    await vi.waitFor(() => expect(tailer.checkpoint().path).toBe(midFile), { timeout: 5_000, interval: 10 });
    await tailer.flush();

    // Appending to the resolved file produces events.
    appendFileSync(midFile, JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'from mid session' }] },
    }) + '\n');
    await settle(tailer, () => events.some(e => e.data.text === 'from mid session'));
    expect(events.map(e => e.data.text)).toContain('from mid session');

    // A newer jsonl appears (session switch): the tailer follows it.
    const newFile = join(projectDir, 'new-session.jsonl');
    writeFileSync(newFile, JSON.stringify({ type: 'summary' }) + '\n');
    utimesSync(newFile, now + 10_000, now + 10_000);
    await vi.waitFor(() => expect(tailer.checkpoint().path).toBe(newFile), { timeout: 5_000, interval: 10 });
    await tailer.flush();

    appendFileSync(newFile, JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'from new session' }] },
    }) + '\n');
    await settle(tailer, () => events.some(e => e.data.text === 'from new session'));
    expect(events.map(e => e.data.text)).toContain('from new session');

    // Appending to the old file after the switch does not emit. flush() 确定性
    // 跑一轮切换后的扫描：若 tailer 仍错挂 midFile，这轮就会读出 stale 并让断言失败。
    appendFileSync(midFile, JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'stale mid append' }] },
    }) + '\n');
    await tailer.flush();
    expect(events.map(e => e.data.text)).not.toContain('stale mid append');

    tailer.stop();
  });
});

/**
 * Regression: two dutydeck sessions sharing one cwd must never see each other's
 * transcript.
 *
 * The project dir is keyed by cwd ALONE, so N sessions in one repo write N
 * jsonl files into ONE directory. Resolving by mtime there returns whoever
 * wrote last — a sibling, most of the time. Observed end-to-end before the
 * fix, in both directions:
 *   - three sessions racing at spawn: all three saw ZERO assistant text and
 *     were failed as "Agent 未返回最终输出", while all three on-disk
 *     transcripts were perfectly correct;
 *   - the same three staggered by 3s: all three reported `completed` and two
 *     of them displayed the third's answer verbatim. That one is the more
 *     dangerous shape — it lies successfully.
 */
describe('ClaudeTranscriptTailer (同 cwd 多会话隔离)', () => {
  it('reads answers and background work together when the real resolver first discovers a new transcript', async () => {
    const cwd = realpathSync(makeTempDir('claude-late-background'));
    const env = { CLAUDE_CONFIG_DIR: cwd };
    const sessionId = 'ses_late_background';
    const records = readFileSync(new URL('../fixtures/claude-background-agent/transcript.jsonl', import.meta.url), 'utf8')
      .trimEnd().split('\n');
    const pendingAt = records.findIndex(line => JSON.parse(line).pendingBackgroundAgentCount === 1);
    expect(pendingAt).toBeGreaterThan(0);
    const tailer = new ClaudeTranscriptTailer({ cwd, env, sessionId, pollIntervalMs: 60_000 });
    const events = collect(tailer);
    const answers = () => events.filter(event => event.type === 'text').map(event => event.data.text);
    try {
      expect(resolveClaudeTranscriptPath(cwd, env, sessionId)).toBeUndefined();
      tailer.start();
      const projectDir = join(cwd, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
      mkdirSync(projectDir, { recursive: true });
      const file = join(projectDir, `${pinnedSessionUuid(sessionId)}.jsonl`);
      writeFileSync(file, records.slice(0, pendingAt + 1).join('\n') + '\n');
      await tailer.flush();
      expect(answers()).toEqual(['Plain answer.', 'Launched a background agent; waiting for it.']);
      expect(tailer.pendingBackgroundWork()).toBe(1);

      appendFileSync(file, records.slice(pendingAt + 1).join('\n') + '\n');
      await tailer.flush();
      expect(answers()).toEqual(['Plain answer.', 'Launched a background agent; waiting for it.', 'FINAL: background result merged.']);
      expect(tailer.pendingBackgroundWork()).toBe(0);
      const consumed = [...events];
      await tailer.flush();
      expect(events).toEqual(consumed);
    } finally { tailer.stop(); }
  });

  /** A first-prompt entry carrying the session marker, as the CLI records it. */
  const markerEntry = (sessionId: string) => JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: `<dutydeck_session_id>${sessionId}</dutydeck_session_id>\nhello` }] },
  }) + '\n';
  const assistantEntry = (text: string) => JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }) + '\n';

  function setupTwoSessions() {
    const configDir = makeTempDir('claude-isolation-config');
    const cwd = makeTempDir('claude-isolation-cwd');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const projectDir = join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(projectDir, { recursive: true });
    // Pinned ids: dutydeck passes `--session-id <uuid>` and Claude names the
    // file after it (cli-adapters/adapters/claude-family.ts buildArgs).
    const mine = '11111111-1111-4111-8111-111111111111';
    const sibling = '22222222-2222-4222-8222-222222222222';
    const mineFile = join(projectDir, `${mine}.jsonl`);
    const siblingFile = join(projectDir, `${sibling}.jsonl`);
    writeFileSync(mineFile, markerEntry(`ses_${mine}`));
    writeFileSync(siblingFile, markerEntry(`ses_${sibling}`));
    // The sibling wrote LAST — exactly the state that made the mtime pick
    // hand our tailer the sibling's file.
    const now = Date.now() / 1000;
    utimesSync(mineFile, now - 10, now - 10);
    utimesSync(siblingFile, now, now);
    return { cwd, mine, sibling, mineFile, siblingFile };
  }

  it('按 session id 定位到自己的 jsonl，而不是目录里最新的那个', () => {
    const { cwd, mine, mineFile, siblingFile } = setupTwoSessions();
    expect(resolveClaudeTranscriptPath(cwd, process.env, `ses_${mine}`)).toBe(mineFile);
    // 不传 session id 时才退回「取最新」——这条固定住那个退化路径的语义，
    // 免得有人以为无 id 也安全。
    expect(resolveClaudeTranscriptPath(cwd)).toBe(siblingFile);
  });

  it('目标步骤的非 UUID 会话 id 也直接定位到钉住的 jsonl', () => {
    const { cwd } = setupTwoSessions();
    const work = `ses_work_${'c'.repeat(64)}`;
    const projectDir = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
    // 文件里没有 marker：只有按钉住的 UUID 直接找才能命中。
    const file = join(projectDir, `${pinnedSessionUuid(work)}.jsonl`);
    writeFileSync(file, assistantEntry('验收结论：通过'));
    expect(resolveClaudeTranscriptPath(cwd, process.env, work)).toBe(file);
  });

  it('CLI 拒绝了钉住的 id 时，靠首轮 marker 找回自己的 transcript', () => {
    const { cwd, mine } = setupTwoSessions();
    // Claude 撞到同名会话会自己铸一个 id：文件名不再是我们钉的那个，
    // 但首轮 prompt 里的 marker 仍然是我们的。
    const configDir = process.env.CLAUDE_CONFIG_DIR!;
    const projectDir = join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
    rmSync(join(projectDir, `${mine}.jsonl`));
    const cliMinted = join(projectDir, '33333333-3333-4333-8333-333333333333.jsonl');
    writeFileSync(cliMinted, markerEntry(`ses_${mine}`));
    utimesSync(cliMinted, Date.now() / 1000 - 100, Date.now() / 1000 - 100); // 故意做成最旧
    expect(resolveClaudeTranscriptPath(cwd, process.env, `ses_${mine}`)).toBe(cliMinted);
  });

  it('两条会话各自只收到自己的 assistant text', async () => {
    const { cwd, mine, sibling, mineFile, siblingFile } = setupTwoSessions();
    const mineTailer = new ClaudeTranscriptTailer({ cwd, sessionId: `ses_${mine}`, pollIntervalMs: 25 });
    const siblingTailer = new ClaudeTranscriptTailer({ cwd, sessionId: `ses_${sibling}`, pollIntervalMs: 25 });
    const mineEvents = collect(mineTailer);
    const siblingEvents = collect(siblingTailer);
    mineTailer.start();
    siblingTailer.start();
    await vi.waitFor(() => {
      expect(mineTailer.checkpoint().path).toBe(mineFile);
      expect(siblingTailer.checkpoint().path).toBe(siblingFile);
    }, { timeout: 5_000, interval: 10 });
    await Promise.all([mineTailer.flush(), siblingTailer.flush()]);

    appendFileSync(mineFile, assistantEntry('MINE answer'));
    appendFileSync(siblingFile, assistantEntry('SIBLING answer'));
    await settle(mineTailer, () => mineEvents.some(e => e.data.text === 'MINE answer'));
    await settle(siblingTailer, () => siblingEvents.some(e => e.data.text === 'SIBLING answer'));

    const mineTexts = mineEvents.map(e => e.data.text);
    const siblingTexts = siblingEvents.map(e => e.data.text);
    expect(mineTexts).toContain('MINE answer');
    expect(mineTexts).not.toContain('SIBLING answer');
    expect(siblingTexts).toContain('SIBLING answer');
    expect(siblingTexts).not.toContain('MINE answer');

    mineTailer.stop();
    siblingTailer.stop();
  });

  it('会话自己的 transcript 还没落盘时，绝不临时借用兄弟会话的', async () => {
    // 这是 burst 场景：两条会话几乎同时 spawn，兄弟的文件先出现。
    // 旧实现会立刻挂上兄弟的文件，于是本会话的时间线里出现别人的回答。
    const configDir = makeTempDir('claude-pending-config');
    const cwd = makeTempDir('claude-pending-cwd');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const projectDir = join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(projectDir, { recursive: true });
    const sibling = '22222222-2222-4222-8222-222222222222';
    const siblingFile = join(projectDir, `${sibling}.jsonl`);
    writeFileSync(siblingFile, markerEntry(`ses_${sibling}`));

    const mine = '11111111-1111-4111-8111-111111111111';
    const tailer = new ClaudeTranscriptTailer({ cwd, sessionId: `ses_${mine}`, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();
    // 先确定性跑一轮「自己的钉住文件尚不存在」的扫描。
    await tailer.flush();
    appendFileSync(siblingFile, assistantEntry('SIBLING answer'));
    // 兄弟文件有新内容后再跑一轮：带 sessionId 的解析器必须继续拒绝借用兄弟会话。
    await tailer.flush();
    expect(events.map(e => e.data.text)).not.toContain('SIBLING answer');

    // 自己的文件出现后必须接上——resolve 会重试，不是一次失败就永久放弃。
    const mineFile = join(projectDir, `${mine}.jsonl`);
    writeFileSync(mineFile, markerEntry(`ses_${mine}`));
    await vi.waitFor(() => expect(tailer.checkpoint().path).toBe(mineFile), { timeout: 5_000, interval: 10 });
    await tailer.flush();
    appendFileSync(mineFile, assistantEntry('MINE answer'));
    await settle(tailer, () => events.some(e => e.data.text === 'MINE answer'));
    expect(events.map(e => e.data.text)).toContain('MINE answer');

    tailer.stop();
  });
});

describe('CodexTranscriptTailer (explicit path)', () => {
  it('maps reasoning, tool calls/outputs, and task_complete final text', async () => {
    const dir = makeTempDir('codex-explicit');
    const file = join(dir, 'rollout-2026-08-27T10-00-00-01234567-89ab-cdef-0123-456789abcdef.jsonl');
    writeFileSync(file, '');

    const tailer = new CodexTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    appendFileSync(file, JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'planning the fix' }],
      },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_1',
        name: 'shell',
        arguments: '{"command":["ls"]}',
      },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_1',
        output: '{"output":"file1\\nfile2","metadata":{}}',
      },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn_1', last_agent_message: 'All done.' },
    }) + '\n');
    await settle(tailer, () => events.length >= 4);

    expect(events.map(e => e.type)).toEqual(['thinking', 'tool_call', 'tool_result', 'text']);
    expect(events[0]!.data).toEqual({ text: 'planning the fix' });
    expect(events[1]!.data).toEqual({
      id: 'call_1',
      name: 'shell',
      input: { command: ['ls'] },
      status: 'running',
    });
    expect(events[2]!.data).toEqual({
      id: 'call_1',
      status: 'completed',
      output: 'file1\nfile2',
    });
    expect(events[3]!.data).toEqual({ text: 'All done.' });

    tailer.stop();
  });

  it('maps custom_tool_call / local_shell_call / web_search_call and old-schema final phase', async () => {
    const dir = makeTempDir('codex-misc');
    const file = join(dir, 'rollout-x.jsonl');
    writeFileSync(file, '');

    const tailer = new CodexTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    appendFileSync(file, JSON.stringify({
      type: 'response_item',
      payload: { type: 'custom_tool_call', call_id: 'c_1', name: 'view_image', input: '{"image":42}' },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'response_item',
      payload: { type: 'local_shell_call', call_id: 'c_2', action: { command: ['echo', 'hi'] } },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'response_item',
      payload: { type: 'web_search_call', call_id: 'c_3', action: { query: 'dutydeck' } },
    }) + '\n');
    appendFileSync(file, JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final',
        content: [{ type: 'output_text', text: 'final answer text' }],
      },
    }) + '\n');
    await settle(tailer, () => events.length >= 4);

    expect(events.map(e => e.type)).toEqual(['tool_call', 'tool_call', 'tool_call', 'text']);
    expect(events[0]!.data.name).toBe('view_image');
    expect(events[1]!.data.name).toBe('shell');
    expect(events[2]!.data.name).toBe('web_search');
    expect(events[3]!.data.text).toBe('final answer text');

    tailer.stop();
  });

  it('buffers a half-written rollout line', async () => {
    const dir = makeTempDir('codex-halfline');
    const file = join(dir, 'rollout-y.jsonl');
    writeFileSync(file, '');

    const tailer = new CodexTranscriptTailer({ cwd: dir, transcriptPath: file, pollIntervalMs: 25 });
    const events = collect(tailer);
    tailer.start();

    appendFileSync(file, '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"t","last_agent_message":"PART');
    // flush 确定性读到 EOF：没有换行的半行必须留在缓冲里，与 Claude 半行用例同一手法。
    await tailer.flush();
    expect(events).toHaveLength(0);

    appendFileSync(file, 'IAL"}}\n');
    await settle(tailer, () => events.length >= 1);
    expect(events).toHaveLength(1);
    expect(events[0]!.data.text).toBe('PARTIAL');

    tailer.stop();
  });
});

describe('resolveCodexRolloutPath', () => {
  it('reads the first answer when the session-scoped resolver initially has no file', async () => {
    const home = makeTempDir('codex-late-first-answer');
    const sessionId = 'ses_first_answer';
    const env = { CODEX_HOME: home };
    const tailer = new CodexTranscriptTailer({ cwd: home, env, sessionId, pollIntervalMs: 10_000 });
    const events = collect(tailer);
    try {
      tailer.start();
      expect(tailer.checkpoint()).toEqual({ offset: 0 });
      const nativeId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const day = join(home, 'sessions', '2026', '09', '25');
      mkdirSync(day, { recursive: true });
      const file = join(day, `rollout-2026-09-25T10-00-00-${nativeId}.jsonl`);
      writeFileSync(join(home, 'history.jsonl'), JSON.stringify({ session_id: nativeId, text: `[dutydeck-session:${sessionId}]` }) + '\n');
      const content = JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'first', last_agent_message: 'FIRST_COMPLETE_ANSWER' } }) + '\n';
      writeFileSync(file, content);
      await tailer.flush();
      expect(events.filter(event => event.type === 'text').map(event => event.data.text)).toEqual(['FIRST_COMPLETE_ANSWER']);
      expect(tailer.checkpoint()).toEqual({ path: file, offset: Buffer.byteLength(content) });
      await tailer.flush();
      expect(events.filter(event => event.type === 'text')).toHaveLength(1);
    } finally { tailer.stop(); }
  });

  it('picks the newest rollout under CODEX_HOME/sessions/YYYY/MM/DD', () => {
    const home = makeTempDir('codex-home');
    process.env.CODEX_HOME = home;
    const dayDir = join(home, 'sessions', '2026', '08', '27');
    mkdirSync(dayDir, { recursive: true });

    const older = join(dayDir, 'rollout-2026-08-27T09-00-00-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jsonl');
    const newer = join(dayDir, 'rollout-2026-08-27T10-30-00-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl');
    writeFileSync(older, '{}\n');
    writeFileSync(newer, '{}\n');
    const now = Date.now() / 1000;
    utimesSync(older, now - 10_000, now - 10_000);
    utimesSync(newer, now - 1_000, now - 1_000);

    expect(resolveCodexRolloutPath('/any/cwd')).toBe(newer);
  });

  it('returns undefined when no sessions dir exists', () => {
    const home = makeTempDir('codex-empty');
    process.env.CODEX_HOME = home;
    expect(resolveCodexRolloutPath('/any/cwd')).toBeUndefined();
  });

  /**
   * Codex's rollout root is GLOBAL — the path encodes no cwd — so every
   * concurrent session competes to be "newest", including sessions in other
   * repos. Same hazard as the Claude project dir, one degree worse.
   *
   * Note what these two cover and what they do not: the id→file mapping and
   * the refusal to guess. Recovering the CLI's own id from history.jsonl is
   * session-id/codex.ts's job and is tested there; end-to-end behaviour
   * against a real `codex` binary is NOT verified here (only the Claude path
   * has E2E evidence).
   */
  it('给了 session id 就按 id 定位 rollout，不受「谁最后写」影响', () => {
    const home = makeTempDir('codex-scoped');
    process.env.CODEX_HOME = home;
    const dayDir = join(home, 'sessions', '2026', '08', '27');
    mkdirSync(dayDir, { recursive: true });
    const mineId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const mine = join(dayDir, `rollout-2026-08-27T09-00-00-${mineId}.jsonl`);
    const sibling = join(dayDir, 'rollout-2026-08-27T10-30-00-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl');
    // history.jsonl 是 session-id 反查的第一来源：一行一次提交，带 marker。
    writeFileSync(join(home, 'history.jsonl'),
      JSON.stringify({ session_id: mineId, ts: 1, text: '<dutydeck_session_id>ses_deadbeef-1111-4111-8111-111111111111</dutydeck_session_id> hi' }) + '\n');
    writeFileSync(mine, JSON.stringify({ type: 'session_meta', payload: { session_id: mineId, cwd: '/any/cwd' } }) + '\n');
    writeFileSync(sibling, '{}\n');
    const now = Date.now() / 1000;
    utimesSync(mine, now - 10_000, now - 10_000);
    utimesSync(sibling, now, now);   // 兄弟最后写 —— 旧实现会挑中它

    expect(resolveCodexRolloutPath('/any/cwd', process.env, 'ses_deadbeef-1111-4111-8111-111111111111')).toBe(mine);
    expect(resolveCodexRolloutPath('/any/cwd')).toBe(sibling);   // 无 id 才退回取最新
  });

  it('认不出这条会话时返回 undefined，而不是退回去猜一个最新的', () => {
    const home = makeTempDir('codex-unknown');
    process.env.CODEX_HOME = home;
    const dayDir = join(home, 'sessions', '2026', '08', '27');
    mkdirSync(dayDir, { recursive: true });
    const sibling = join(dayDir, 'rollout-2026-08-27T10-30-00-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl');
    writeFileSync(sibling, '{}\n');
    // 没有 history.jsonl、rollout 里也没有我们的 marker → 无从确认身份。
    // 此时「没有 transcript」是安全的（退回屏幕识别兜底），
    // 「挑一个最新的」则会把别人的话写进这条会话的时间线。
    expect(resolveCodexRolloutPath('/any/cwd', process.env, 'ses_deadbeef-1111-4111-8111-111111111111')).toBeUndefined();
  });
});

describe('createTranscriptTailer', () => {
  it('returns a Claude tailer for claude-code, Codex for codex, undefined otherwise', () => {
    const cwd = makeTempDir('factory');
    expect(createTranscriptTailer('claude-code', { cwd })).toBeInstanceOf(ClaudeTranscriptTailer);
    expect(createTranscriptTailer('codex', { cwd })).toBeInstanceOf(CodexTranscriptTailer);
    expect(createTranscriptTailer('gemini', { cwd })).toBeUndefined();
    expect(createTranscriptTailer('aiden', { cwd })).toBeUndefined();
  });
});
