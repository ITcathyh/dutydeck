import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, TaskRecord, ToolRiskPolicy } from '@dutydeck/shared';
import { createRepositories, EVENT_WINDOW_MAX_LIMIT } from './index.js';

function event(sequence: number): AgentEvent {
  return {
    id: `evt_${sequence}`,
    sessionId: 'ses_history',
    sequence,
    type: 'text',
    timestamp: new Date(sequence).toISOString(),
    data: { text: String(sequence) }
  };
}

describe('storage windows and task recovery context', () => {
  it('hard-caps event windows and keeps cursor pages in chronological order', async () => {
    const repos = createRepositories(':memory:');
    for (let sequence = 1; sequence <= 1_500; sequence++) await repos.events.append(event(sequence));

    const capped = await repos.events.listWindow('ses_history', { afterSequence: 250, beforeSequence: 1_400, limit: 50_000 });
    expect(capped).toHaveLength(EVENT_WINDOW_MAX_LIMIT);
    const replay = await repos.events.list('ses_history', 250);
    expect(replay).toHaveLength(1_250);
    expect(replay.slice(0, EVENT_WINDOW_MAX_LIMIT)).toStrictEqual(capped);
    expect(capped[0]?.sequence).toBe(251);
    expect(capped.at(-1)?.sequence).toBe(1_250);

    const backward = await repos.events.listWindow('ses_history', { beforeSequence: 1_400, direction: 'backward', limit: 50 });
    expect(backward.map(item => item.sequence)).toEqual(Array.from({ length: 50 }, (_, index) => 1_350 + index));

    const previous = await repos.events.listWindow('ses_history', { beforeSequence: backward[0]!.sequence, direction: 'backward', limit: 50 });
    expect(previous[0]?.sequence).toBe(1_300);
    expect(previous.at(-1)?.sequence).toBe(1_349);
    repos.close();
  });

  it('reads identical, independent events in every cursor and direction combination', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dutydeck-event-window-'));
    const filename = join(directory, 'test.db');
    const repos = createRepositories(filename);
    try {
      const sessionId = 'ses_history';
      await repos.events.append({ ...event(1), type: 'tool_result', data: { nested: ['结果'] }, raw: 'native output',
        taskId: 'task', attemptId: 'attempt', settlementId: 'settlement' });
      await repos.events.append({ ...event(3), data: null });
      await repos.events.append({ ...event(4), data: ['detail'], raw: '' });
      await repos.events.append({ ...event(5), data: 0 });
      await repos.events.append({ ...event(8), data: false });
      await repos.events.append({ ...event(9), sessionId: 'another-session' });
      const writer = new Database(filename);
      try { writer.prepare("UPDATE events SET source_key=? WHERE id=?").run('internal-only', 'evt_1'); }
      finally { writer.close(); }

      const full = await repos.events.list(sessionId);
      expect(full[0]).toStrictEqual({ ...event(1), type: 'tool_result', data: { nested: ['结果'] }, raw: 'native output',
        taskId: 'task', attemptId: 'attempt', settlementId: 'settlement' });
      expect(full[1]).toStrictEqual({ ...event(3), data: null, raw: null, taskId: null, attemptId: null, settlementId: null });
      for (const afterSequence of [undefined, 1]) for (const beforeSequence of [undefined, 8]) {
        const candidates = full.filter(row => (afterSequence === undefined || row.sequence > afterSequence)
          && (beforeSequence === undefined || row.sequence < beforeSequence));
        for (const direction of ['forward', 'backward'] as const) {
          const page = await repos.events.listWindow(sessionId, { afterSequence, beforeSequence, direction, limit: 2 });
          expect(page).toStrictEqual(direction === 'forward' ? candidates.slice(0, 2) : candidates.slice(-2));
        }
      }
      expect(await repos.events.listRecent(sessionId, 10)).toStrictEqual(full);
      expect(await repos.events.listRecent(sessionId, 2)).toStrictEqual(full.slice(-2));
      expect(await repos.events.listRecent(sessionId, 0)).toEqual([]);
      const scanned: number[] = [];
      const recent = await repos.events.listRecent(sessionId, 2, {
        maxLimit: 5, until(row) { scanned.push(row.sequence); return row.sequence === 4; }
      });
      expect(scanned).toEqual([8, 5, 4]);
      expect(recent).toStrictEqual(full.slice(-4));
      expect(await repos.events.listRecent(sessionId, 2, { maxLimit: 3, until: () => false })).toStrictEqual(full.slice(-3));
      expect(await repos.events.listRecent(sessionId, 2, { maxLimit: 8, until: () => false })).toStrictEqual(full);
      const first = await repos.events.listWindow(sessionId);
      const second = await repos.events.listWindow(sessionId);
      expect(first).toStrictEqual(full);
      expect(first[0]).not.toHaveProperty('source_key');
      expect(first[0]).not.toHaveProperty('sourceKey');
      expect(first[1]).toMatchObject({ data: null, raw: null, taskId: null, attemptId: null, settlementId: null });
      first[0]!.id = 'locally edited';
      (first[0]!.data as { nested: string[] }).nested.push('locally edited');
      expect(second).toStrictEqual(full);
      expect(await repos.events.listWindow(sessionId)).toStrictEqual(full);
      expect(await repos.events.listWindow(sessionId, { afterSequence: 5, beforeSequence: 3 })).toEqual([]);
      expect(await repos.events.listWindow('missing')).toEqual([]);
    } finally {
      repos.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('round-trips the queued execution context as one optional task field', async () => {
    const repos = createRepositories(':memory:');
    const riskPolicy: ToolRiskPolicy = { enabled: true, authorized: true, pattern: 'rm\\s', actorEmail: 'owner@example.com', reason: 'approved' };
    const task: TaskRecord = {
      id: 'task_context',
      sessionId: 'ses_context',
      prompt: 'visible prompt',
      status: 'queued',
      executionContext: { agentPrompt: 'augmented agent prompt', riskPolicy },
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z'
    };
    await repos.tasks.save(task);
    expect((await repos.tasks.listBySession('ses_context'))[0]).toEqual(task);
    repos.close();
  });
});

it('reads identical session fields by ID and in creation order without sharing mutable rows', async () => {
  const repos = createRepositories(':memory:');
  try {
    const base = { id: 'later', agentId: 'agent', state: 'idle' as const, cwd: '/tmp', runId: 'run', createdAt: '2', updatedAt: '2' };
    const full = { ...base, id: 'earlier', createdAt: '1', model: 'model', reasoningEffort: 'low', systemPrompt: 'prompt',
      permissionMode: 'ask' as const, source: 'lark', sourceId: 'source', archivedAt: '2', protocol: 'pty-cli' as const, terminalBackend: 'tmux' as const, error: 'message' };
    await repos.sessions.save(base);
    await repos.sessions.save(full);
    const rows = await repos.sessions.list();
    expect(rows).toStrictEqual([full, { ...base, model: null, reasoningEffort: null, systemPrompt: null, permissionMode: 'ask',
      source: null, sourceId: null, archivedAt: null, protocol: null, terminalBackend: null, error: null }]);
    rows[0]!.model = 'edited';
    expect(await repos.sessions.get(full.id)).toStrictEqual(full);
    expect(await repos.sessions.get('missing')).toBeUndefined();
  } finally { repos.close(); }
});

it('decodes currentAttemptId from single, historical and retry task reads', async () => {
  const repos = createRepositories(':memory:');
  try {
    const task: TaskRecord = { id: 'task_attempt', sessionId: 'ses_attempt', prompt: 'task', status: 'queued',
      currentAttemptId: 'attempt_current', queuePosition: 0, interruptedByActor: 'actor', executionContext: { agentPrompt: 'queued' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await repos.tasks.save(task);
    expect(await repos.tasks.get!(task.id)).toStrictEqual(task);
    expect((await repos.tasks.listBySession(task.sessionId))[0]).toStrictEqual(task);
    expect((await repos.tasks.enqueue!(task, 'back')).task).toStrictEqual(task);
    await repos.tasks.save({ ...task, id: 'legacy', currentAttemptId: undefined });
    expect(await repos.tasks.get!('legacy')).not.toHaveProperty('currentAttemptId');
  } finally { repos.close(); }
});

it('reads only previous terminal task activity and keeps Date.parse semantics for legacy timestamps', async () => {
  const repos = createRepositories(':memory:');
  const previousActivity = () => repos.tasks.getPreviousTaskActivity!('history', 'current');
  const save = (id: string, status: string, updatedAt: string, sessionId = 'history') =>
    repos.tasks.save({ id, sessionId, prompt: id, status, createdAt: '2026-01-01T00:00:00.000Z', updatedAt });
  try {
    await save('current', 'completed', '2026-12-31T00:00:00Z');
    await save('other-session', 'failed', '2026-12-31T00:00:00Z', 'other');
    await save('cancelled', 'cancelled', '2026-12-31T00:00:00Z');
    await save('queued', 'queued', 'not a timestamp');
    expect(await previousActivity()).toBe(-Infinity);

    await save('completed', 'completed', '2026-02-01T00:00:00+02:00');
    expect(await previousActivity()).toBe(Date.parse('2026-01-31T22:00:00Z'));
    await save('interrupted', 'interrupted', '2026-01-31T23:00:00Z');
    expect(await previousActivity()).toBe(Date.parse('2026-01-31T23:00:00Z'));
    await save('failed', 'failed', 'Sat, 31 Jan 2026 23:30:00 GMT');
    expect(await previousActivity()).toBe(Date.parse('2026-01-31T23:30:00Z'));
    await save('malformed-terminal', 'failed', 'not a timestamp');
    expect(await previousActivity()).toBeNaN();
  } finally { repos.close(); }
});
