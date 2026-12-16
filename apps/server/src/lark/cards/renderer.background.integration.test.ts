import { afterEach, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapter, pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { PtyCliDriver } from '@dutydeck/pty-driver';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { createRepositories } from '@dutydeck/storage';
import type { AgentConfig } from '@dutydeck/shared';
import type { SessionBackend } from '@dutydeck/session-backends';
import { defaultDriverProviders } from '../../driver-providers.js';
import { buildLarkCard } from './layout.js';
import { renderLarkProcessElements, renderLarkResultElements } from './renderer.js';
import { eventsForRuntimeTask, isLarkBackgroundSnapshot } from './task-events.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it('renders scoped Claude background details through the PTY driver, SQLite and a database reopen', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dutydeck-background-card-'));
  const project = join(cwd, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(project, { recursive: true });
  const path = join(cwd, 'state.db');
  const repos = createRepositories(path, { newDatabaseAuthority: 'ledger_v1' });
  const screen = '\x1b[2J\x1b[H❯ \r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)';
  let inputNumber = 0;
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(), driverIdleTimeoutMs: 0,
    probe: () => ({ protocol: 'pty-cli', available: true, pause: false, resume: true }),
    ptyDriverFactory: (agent, _protocol, onEvent, onExit, sid) => {
      let output: (data: string) => void;
      let stopped = false;
      const backend: SessionBackend = {
        kind: 'pty', spawn() {}, write() {}, resize() {}, interrupt() {},
        kill() { stopped = true; }, onExit() {},
        onData(fn) { output = fn; queueMicrotask(() => output(screen)); }
      };
      const transcript = join(project, `${pinnedSessionUuid(sid!)}.jsonl`);
      const adapter = createCliAdapter('claude-code');
      const driver = new PtyCliDriver({
        agent, sessionId: sid!, onEvent, onExit, backend,
        timings: { quiescenceMs: 50, spinnerGuardMs: 100 },
        adapter: {
          ...adapter, prepareInput: undefined,
          writeInput(_backend, prompt) {
            const first = ++inputNumber === 1;
            const inputId = `input-${inputNumber}`;
            const toolId = `tool-${inputNumber}`;
            const assistantId = `call-${inputNumber}`;
            const resultId = `result-${inputNumber}`;
            const answerId = `answer-${inputNumber}`;
            const notice = (id: string, state: string) => ({
              type: 'queue-operation', operation: 'enqueue',
              content: `<task-notification><task-id>${id}</task-id><status>${state}</status></task-notification>`
            });
            const records = [
              { type: 'user', uuid: inputId, message: { role: 'user', content: prompt } },
              ...(first ? [] : [notice('native-shell', 'completed')]),
              { type: 'assistant', uuid: assistantId, parentUuid: inputId, message: { role: 'assistant', content: [
                { type: 'tool_use', id: toolId, name: first ? 'Bash' : 'Agent', input: { description: 'synthetic private tool details' } }
              ] } },
              { type: 'user', uuid: resultId, parentUuid: assistantId, toolUseResult: first
                ? { backgroundTaskId: 'native-shell' } : { isAsync: true, agentId: 'native-agent' },
              message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'launched' }] } },
              ...(first ? [] : [notice('native-agent', 'failed')]),
              { type: 'assistant', uuid: answerId, parentUuid: resultId, message: {
                role: 'assistant', content: [{ type: 'text', text: first ? 'First answer' : 'Second answer' }], stop_reason: 'end_turn'
              } },
              { type: 'system', subtype: 'turn_duration', uuid: `end-${inputNumber}`, parentUuid: answerId }
            ];
            appendFileSync(transcript, records.map(record => JSON.stringify({ ...record, timestamp: new Date().toISOString() }) + '\n').join(''));
            output(screen);
          }
        }
      });
      driver.isStopped = async () => stopped;
      return driver;
    }
  });
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }), () => repos.close(), () => runtime.shutdown());
  const agent: AgentConfig = {
    id: 'claude-code', name: 'Claude', command: 'unused', args: [], protocol: 'pty-cli', cwd,
    env: { CLAUDE_CONFIG_DIR: cwd }, permissionMode: 'full-trust', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false
  };
  await runtime.initialize([agent]);
  const session = await runtime.start({ agentId: agent.id, cwd, permissionMode: 'full-trust' });
  const first = await runtime.send(session.id, 'first request');
  const second = await runtime.send(session.id, 'second request');
  expect(first.status).toBe('completed');
  expect(second.status).toBe('completed');

  const reopened = createRepositories(path);
  cleanups.push(() => reopened.close());
  const saved = await reopened.events.list(session.id);
  const firstEvents = eventsForRuntimeTask(saved, first.id);
  const secondEvents = eventsForRuntimeTask(saved, second.id);
  const latest = secondEvents.filter(isLarkBackgroundSnapshot).at(-1);
  expect(latest).toMatchObject({
    taskId: second.id, attemptId: second.currentAttemptId, data: {
      nativeInputId: 'input-2', receiptInputId: 'input-2',
      tasks: expect.arrayContaining([
        expect.objectContaining({ originInputId: 'input-1', attributedInputId: 'input-1', state: 'completed' }),
        expect.objectContaining({ originInputId: 'input-2', attributedInputId: 'input-2', state: 'failed' })
      ])
    }
  });
  const firstCard = renderLarkResultElements(firstEvents);
  const secondCard = renderLarkResultElements(secondEvents);
  expect(firstCard.find(element => element.element_id === 'background_work')?.content).toMatch(/^截至 .+ · 主回合已结束 · 后台子任务运行中（1）$/);
  expect(firstCard.find(element => element.element_id === 'final_output')?.content).toBe('First answer');
  expect(secondCard.find(element => element.element_id === 'background_work')?.content).toContain('失败 1 项');
  expect(secondCard.find(element => element.element_id === 'final_output')?.content).toBe('Second answer');
  const process = buildLarkCard({
    cardKind: 'process', state: 'completed', elements: renderLarkProcessElements(secondEvents, {}, true)
  });
  const background = JSON.stringify(process.body.elements.filter((element: Record<string, unknown>) =>
    element.element_id === 'background_work' || element.element_id === 'background_work_details'));
  expect(background).toContain('background_work_details');
  expect(background).toContain('子 Agent · 失败');
  expect(background).not.toMatch(/后台命令 · 已完成|已确认完成|synthetic private tool details|native-agent|答案已发出/);
}, 20_000);
