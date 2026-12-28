import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DriverRecoveryError, PromptNotWrittenError } from '@dutydeck/shared';
import { chunkTextByUtf8Bytes, discardClaudeDraft, ownedClaudeComposer, ownedClaudeComposerWithWrap, ownsClaudeDraft, writeClaudeFamilyInput } from './claude-family.js';
import { createCodexAdapter } from './codex.js';
import { INPUT_ECHO_SETTLE_MS, INPUT_ECHO_TIMEOUT_MS, INPUT_QUIET_MS, INPUT_QUIET_TIMEOUT_MS } from './input-settle.js';
import type { PtyLike } from '../types.js';

/** A pane whose output clock advances whenever it echoes what we typed. */
class EchoingBackend implements PtyLike {
  outputAt: number;
  echo = true;
  echoDelayMs = 0;
  readonly processKey: object;
  readonly writes: Array<{ at: number; data: string }> = [];
  protected draft = '';

  constructor(outputAt: number, processKey: object = {}) {
    this.outputAt = outputAt;
    this.processKey = processKey;
  }
  lastOutputAt(): number { return this.outputAt; }
  readScreen(): string { return `──────────\n❯${this.draft ? ` ${this.draft}` : ''}\n──────────\n? for shortcuts`; }
  write(data: string): void { this.record(data); }
  sendText(text: string): void { this.record(text); }
  sendSpecialKeys(...keys: string[]): void { this.record(keys.join('+')); }
  pasteText(text: string): void { this.record(text); }
  private record(data: string): void {
    this.writes.push({ at: Date.now(), data });
    if (!this.echo) return;
    const echo = () => {
      this.draft = data === 'Enter' || data === '\r' ? '' : this.draft + data;
      this.outputAt = Date.now();
    };
    if (this.echoDelayMs === 0) echo();
    else setTimeout(echo, this.echoDelayMs);
  }
}

class CodexEchoingBackend extends EchoingBackend {
  override readScreen(): string {
    const draft = this.draft ? this.draft.replaceAll('\n', '\n  ') : 'Ask Codex to do anything';
    return `──────────\n› ${draft}\n──────────\ncustom-model · /fixture`;
  }
}

async function run(write: Promise<void>, ms = 30_000): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await write;
}

/** Claude's first write to a process adds a 200ms settle and an 80ms chunk throttle. */
async function warmedClaudeProcess(): Promise<object> {
  const processKey = {};
  await run(writeClaudeFamilyInput(new EchoingBackend(Date.now() - 60_000, processKey), 'warm up'));
  return processKey;
}

describe('user input waits for a quiet screen and its echo', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('Claude writes at once when the screen has already been quiet for the whole quiet window', async () => {
    const processKey = await warmedClaudeProcess();
    const start = Date.now();
    const backend = new EchoingBackend(start - INPUT_QUIET_MS, processKey);
    await run(writeClaudeFamilyInput(backend, 'hello'));
    expect(backend.writes.map(write => write.data)).toEqual(['hello', 'Enter']);
    expect(backend.writes[0]!.at).toBe(start);
    // Exactly the timing without these waits: one 30ms chunk tick, then the fixed 500ms before Enter.
    expect(backend.writes[1]!.at - start).toBe(30 + 500);
  });

  it('Claude waits only for the rest of the quiet window, extended by new output', async () => {
    const processKey = await warmedClaudeProcess();
    let start = Date.now();
    const partlyQuiet = new EchoingBackend(start - 200, processKey);
    await run(writeClaudeFamilyInput(partlyQuiet, 'hello'));
    expect(partlyQuiet.writes[0]!.at - start).toBe(INPUT_QUIET_MS - 200);

    start = Date.now();
    const busy = new EchoingBackend(start, processKey);
    setTimeout(() => { busy.outputAt = Date.now(); }, 300);
    await run(writeClaudeFamilyInput(busy, 'hello'));
    expect(busy.writes[0]!.at - start).toBe(300 + INPUT_QUIET_MS);
  });

  it('Claude submits once the echo has been stable for 300ms', async () => {
    const processKey = await warmedClaudeProcess();
    const start = Date.now();
    const backend = new EchoingBackend(start - INPUT_QUIET_MS, processKey);
    backend.echoDelayMs = 400;
    await run(writeClaudeFamilyInput(backend, 'hello'));
    expect(backend.writes.at(-1)).toEqual({ at: start + 400 + INPUT_ECHO_SETTLE_MS, data: 'Enter' });
  });

  it('a screen that never settles delays input by the bounded timeouts only', async () => {
    const start = Date.now();
    const backend = new EchoingBackend(start);
    const redraw = setInterval(() => { backend.outputAt = Date.now(); }, 100);
    try {
      await run(writeClaudeFamilyInput(backend, 'hello'));
    } finally {
      clearInterval(redraw);
    }
    const typed = backend.writes[0]!;
    const enter = backend.writes.at(-1)!;
    // 200ms first-write settle, then the quiet timeout.
    expect(typed.at - start).toBe(200 + INPUT_QUIET_TIMEOUT_MS);
    expect(enter.data).toBe('Enter');
    // 80ms first-write chunk tick, the fixed 500ms, then the echo timeout.
    expect(enter.at - typed.at).toBe(80 + 500 + INPUT_ECHO_TIMEOUT_MS);
  });

  it('does not submit after the echo timeout without a complete owned composer', async () => {
    const start = Date.now();
    const backend = new EchoingBackend(start - 60_000);
    backend.echo = false;
    const pending = writeClaudeFamilyInput(backend, 'hello');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes[0]!.at - start).toBe(200);
    expect(backend.writes.map(write => write.data)).toEqual(['hello']);
  });

  it('Claude warms up once per CLI process, not once per submission wrapper', async () => {
    const processKey = {};
    let start = Date.now();
    const first = new EchoingBackend(start - 60_000, processKey);
    await run(writeClaudeFamilyInput(first, 'first'));
    expect(first.writes[0]!.at - start).toBe(200);
    expect(first.writes.at(-1)!.at - start).toBe(200 + 80 + 500);

    start = Date.now();
    const second = new EchoingBackend(start - 60_000, processKey);
    await run(writeClaudeFamilyInput(second, 'second'));
    expect(second.writes[0]!.at - start).toBe(0);
    expect(second.writes.at(-1)!.at - start).toBe(30 + 500);

    start = Date.now();
    const respawned = new EchoingBackend(start - 60_000);
    await run(writeClaudeFamilyInput(respawned, 'third'));
    expect(respawned.writes[0]!.at - start).toBe(200);
  });

  it('slows only the first eight writes of a new Claude process', async () => {
    const start = Date.now();
    const backend = new EchoingBackend(start - 60_000);
    await run(writeClaudeFamilyInput(backend, 'x'.repeat(96 * 12)));
    const gaps = backend.writes.slice(1).map((write, index) => write.at - backend.writes[index]!.at);
    expect(gaps.slice(0, 8)).toEqual(Array(8).fill(80));
    expect(gaps.slice(8, 11)).toEqual(Array(3).fill(30));
    expect(gaps.at(-1)).toBe(30 + 500);
  });

  it('Codex pastes at once on a quiet screen and presses Enter once the echo settles', async () => {
    let start = Date.now();
    const quiet = new CodexEchoingBackend(start - INPUT_QUIET_MS);
    await run(Promise.resolve(createCodexAdapter().writeInput(quiet, 'line 1\nline 2')));
    expect(quiet.writes).toEqual([
      { at: start, data: 'line 1\nline 2' },
      { at: start + INPUT_ECHO_SETTLE_MS, data: 'Enter' },
    ]);

    start = Date.now();
    const busy = new CodexEchoingBackend(start);
    await run(Promise.resolve(createCodexAdapter().writeInput(busy, 'hi')));
    expect(busy.writes[0]!.at - start).toBe(INPUT_QUIET_MS);
  });

  it('keeps the previous timing on a backend without an output clock', async () => {
    const writes: string[] = [];
    let draft = '';
    const readScreen = () => `──────────\n❯${draft ? ` ${draft}` : ''}\n──────────\n? for shortcuts`;
    const claude = writeClaudeFamilyInput({ write: data => {
      writes.push(data);
      draft = data === '\r' ? '' : draft + data;
    }, readScreen }, 'hello');
    await vi.advanceTimersByTimeAsync(800);
    await claude;
    expect(writes.at(-1)).toBe('\r');
    draft = '';
    const codex = Promise.resolve(createCodexAdapter().writeInput({
      readScreen: () => `Codex\n› ${draft}\nContext 100% left`,
      write: data => { writes.push(data); draft = data.slice('\x1b[200~'.length, -'\x1b[201~'.length); },
    }, 'hi'));
    await vi.advanceTimersByTimeAsync(200);
    await codex;
    expect(writes.at(-1)).toBe('\r');
  });
});

describe('Claude composer ownership around the first terminal write', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const box = (draft = '', status: string[] = []) => [
    '──────────', `❯${draft ? ` ${draft}` : ''}`, '──────────', ...status, '? for shortcuts',
  ].join('\n');
  const updatedBox = (draft = '') => box(draft, ['[model] │ workspace', 'Context ░░░░░░░░░░ 0%'])
    .replace('? for shortcuts', '  • updated to 2.1.351 · /changelog');
  const palette = '──────────\n❯ /compact\n──────────\n/compact  Free up context by summarizing the conversation so far\n/clear  Clear conversation';

  class ComposerBackend implements PtyLike {
    readonly processKey = {};
    readonly writes: string[] = [];
    outputAt = Date.now() - 60_000;
    onWrite?: (data: string) => void;
    constructor(public screen = box()) {}
    readScreen(): string { return this.screen; }
    lastOutputAt(): number { return this.outputAt; }
    write(data: string): void { this.record(data); }
    sendText(data: string): void { this.record(data); }
    sendSpecialKeys(...keys: string[]): void { for (const key of keys) this.record(key); }
    private record(data: string): void { this.writes.push(data); this.onWrite?.(data); }
  }

  async function finish(pending: Promise<void>): Promise<void> {
    await vi.advanceTimersByTimeAsync(15_000);
    await pending;
  }
  function bare(screen?: string): ComposerBackend {
    const backend = new ComposerBackend(screen);
    Object.assign(backend, { sendText: undefined, sendSpecialKeys: undefined });
    return backend;
  }

  it('accepts a minimal ordinary prompt before and after bare-PTY keyed input', async () => {
    const initial = 'Claude Code v2.1.267 (mock)\r\n❯ \r\n';
    const backend = bare(initial);
    backend.onWrite = data => {
      if (data === 'business body') backend.screen = 'Claude Code v2.1.267 (mock)\n❯ business body';
    };
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await finish(pending);
    expect(backend.writes).toEqual(['business body', '\r']);
  });

  it('accepts its own single-line draft on a minimal resumed screen', async () => {
    const initial = 'Claude Code v2.1.267 (mock)\n✳ Worked for 1s\n❯';
    const backend = new ComposerBackend(initial);
    backend.onWrite = data => {
      if (data === 'business body') backend.screen = 'Claude Code v2.1.267 (mock)\n✳ Worked for 1s\n❯ business body';
    };
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await finish(pending);
    expect(backend.writes).toEqual(['business body', 'Enter']);
  });

  it.each([
    ['human draft', 'Claude Code v2.1.267 (mock)\n❯ unfinished human draft'],
    ['slash palette', 'Claude Code v2.1.267 (mock)\n❯\n/compact  Free up context'],
    ['historical prompt', 'Claude Code v2.1.267 (mock)\n❯ old request\nprevious answer'],
  ])('rejects a minimal %s without writing', async (_name, screen) => {
    const backend = new ComposerBackend(screen);
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toBeInstanceOf(PromptNotWrittenError);
    expect(backend.writes).toEqual([]);
  });

  it('turns a foreign minimal draft after a bare-PTY paste into unknown without final Enter', async () => {
    const backend = bare('Claude Code v2.1.267 (mock)\n❯');
    backend.onWrite = data => {
      if (data.includes('business body')) backend.screen = 'Claude Code v2.1.267 (mock)\n❯ foreign draft';
    };
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual(['business body']);
  });

  it.each([
    ['ordinary empty composer', box()],
    ['native placeholder', box('Try "refactor <filepath>"')],
    ['permission footer', box().replace('? for shortcuts', '⏵⏵ bypass permissions on (shift+tab to cycle)')],
    ['two statusLine rows', box('', ['Context 18%', 'custom status'])],
    ['transient paste expansion hint', box().replace('? for shortcuts', 'paste again to expand')],
    ['version notice in place of the mode footer', updatedBox()],
    ['feature count in place of the mode footer', updatedBox().replace('updated to 2.1.351', '15 new features')],
  ])('accepts the %s immediately before writing', async (_name, screen) => {
    const backend = new ComposerBackend(screen);
    backend.onWrite = data => {
      if (data === 'business body') backend.screen = screen.replace(/^❯.*$/m, '❯ business body');
    };
    await finish(writeClaudeFamilyInput(backend, 'business body'));
    expect(backend.writes).toEqual(['business body', 'Enter']);
  });

  it.each([
    ['human draft', box('unfinished human draft')],
    ['compact draft', box('/compact')],
    ['slash palette', palette],
    ['historical prompt only', '❯ old request\nprevious answer'],
  ])('rejects %s after the quiet wait without writing business bytes', async (_name, screen) => {
    const backend = new ComposerBackend(screen);
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toBeInstanceOf(PromptNotWrittenError);
    expect(backend.writes).toEqual([]);
  });

  it.each(['/compact', 'unfinished human draft'])('notices %s appearing during the quiet wait', async draft => {
    const backend = new ComposerBackend();
    backend.outputAt = Date.now();
    setTimeout(() => { backend.screen = box(draft); backend.outputAt = Date.now(); }, 400);
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).rejects.toBeInstanceOf(PromptNotWrittenError);
    expect(backend.writes).toEqual([]);
  });

  it('requires a current screen reader instead of submitting blindly', async () => {
    const writes: string[] = [];
    const pending = writeClaudeFamilyInput({ write(data) { writes.push(data); } }, 'business body');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toBeInstanceOf(PromptNotWrittenError);
    expect(writes).toEqual([]);
  });

  it('turns a foreign composer after the first tmux chunk into unknown and stops later chunks', async () => {
    const backend = new ComposerBackend();
    backend.onWrite = data => {
      if (data === 'first') { backend.onWrite = undefined; backend.screen = palette; }
    };
    const pending = writeClaudeFamilyInput(backend, 'first\nsecond');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual(['first']);
  });

  it('turns a foreign composer after a soft newline into unknown without typing the next line', async () => {
    const backend = new ComposerBackend();
    backend.onWrite = data => {
      if (data === 'Enter') { backend.onWrite = undefined; backend.screen = box('/compact'); }
    };
    const pending = writeClaudeFamilyInput(backend, 'first\nsecond');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toBeInstanceOf(DriverRecoveryError);
    expect(backend.writes).toEqual(['first', '\\', 'Enter']);
  });

  it('turns a slash palette after a bare-PTY paste into unknown without final Enter', async () => {
    const backend = bare();
    backend.onWrite = data => {
      if (data.includes('business body')) { backend.onWrite = undefined; backend.screen = palette; }
    };
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual(['business body']);
  });

  it('rejects a paste summary even when it follows Dutydeck multiline chunks', async () => {
    const backend = new ComposerBackend();
    backend.onWrite = data => {
      if (data === 'first') backend.screen = box('[Pasted text #1 +1 lines]').replace('? for shortcuts', 'paste again to expand');
    };
    const pending = writeClaudeFamilyInput(backend, 'first\nsecond');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual(['first']);
  });

  it('preserves every byte and avoids pausing in a slash name at any position in a chunk', () => {
    for (let prefixLength = 0; prefixLength < 96; prefixLength++) {
      const prefix = 'x'.repeat(prefixLength) + '。';
      const line = prefix + '/charts/📊' + '界'.repeat(40) + ' /' + 'z'.repeat(130);
      const chunks = chunkTextByUtf8Bytes(line);
      expect(chunks.join('')).toBe(line);
      expect(chunks.every(chunk => chunk.length > 0 && Buffer.byteLength(chunk) <= 96)).toBe(true);
      let typed = '';
      for (const chunk of chunks) {
        typed += chunk;
        expect(typed).not.toMatch(/。\/[a-z]+$/);
      }
    }
  });

  it('keeps inline slash completions out of the draft when typing a path across a chunk boundary', async () => {
    const backend = new ComposerBackend();
    const prefix = '界'.repeat(30) + ' ';
    const prompt = prefix + '/charts/reports and /comp' + '\nnext';
    let draft = '';
    const submitted: string[] = [];
    backend.onWrite = data => {
      if (data === 'Enter') {
        if (draft.endsWith('\\')) draft = draft.slice(0, -1) + '\n';
        else submitted.push(draft);
      } else {
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(96);
        draft += data;
      }
      // The native cursor sits before the displayed completion. Strict tmux capture returns no proof.
      backend.screen = /\/(?:c|ch|cha|char|chart|charts|comp)$/.test(draft) ? '' : box(draft);
    };
    const pending = writeClaudeFamilyInput(backend, prompt);
    void pending.catch(() => {});
    await finish(pending);
    expect(submitted).toEqual([prompt]);
  });

  it.each([0, 20, 60, 88])('never pauses on an unfinished @mention, whose file list would hide the footer, after %i characters', async prefixLength => {
    const backend = new ComposerBackend();
    const prompt = `${'x'.repeat(prefixLength)} @_user_1请先核对最近一次上线后的群聊记录再把结果整理好发到群里。@_user_2 你好 @值班人\n请@alice 看下\ncc @某机器人`;
    let draft = '';
    const submitted: string[] = [];
    backend.onWrite = data => {
      if (data !== 'Enter') draft += data;
      else if (draft.endsWith('\\')) draft = draft.slice(0, -1) + '\n';
      else submitted.push(draft.trimEnd());
      // Claude replaces the footer with matching files until the mention is finished.
      backend.screen = /(?:^|[\s。、？！])@[^\s。、？！\\]*$/.test(draft) ? box(draft).replace('? for shortcuts', '    + a.md\n    + b.md\n    + c.md\n    + d.md') : box(draft);
    };
    const pending = writeClaudeFamilyInput(backend, prompt);
    void pending.catch(() => {});
    await finish(pending);
    expect(submitted).toEqual([prompt]);
  });

  it('does not press soft Enter until a slash name and its newline marker both echo', async () => {
    const backend = new ComposerBackend();
    backend.onWrite = () => { backend.screen = box('see /comp'); };
    const outcome = writeClaudeFamilyInput(backend, 'see /comp\nnext').catch(error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual(['see /comp\\']);
  });

  it('accepts its own chunked multiline echo and submits exactly once', async () => {
    const backend = new ComposerBackend();
    let draft = '';
    backend.onWrite = data => {
      if (data === 'Enter' && draft) { draft += '\n'; backend.screen = box(draft); }
      else if (data !== 'Enter' && data !== '\\') { draft += data; backend.screen = box(draft); }
    };
    await finish(writeClaudeFamilyInput(backend, 'first\n\nsecond'));
    expect(backend.writes).toEqual(['first', '\\', 'Enter', '\\', 'Enter', 'second', 'Enter']);
  });

  it('accepts the compact placeholder but rejects a multiline paste summary', async () => {
    const compact = new ComposerBackend();
    compact.onWrite = data => {
      if (data === '/compact') compact.screen = box('/compact  <optional custom summarization instructions>');
    };
    await finish(writeClaudeFamilyInput(compact, '/compact'));
    expect(compact.writes).toEqual(['/compact', 'Enter']);

    const pasted = bare();
    pasted.onWrite = data => {
      if (data === 'first') pasted.screen = box('[Pasted text #1 +1 lines]');
    };
    const pending = writeClaudeFamilyInput(pasted, 'first\nsecond');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(pasted.writes).toEqual(['first']);
  });

  it('waits for the native cursor to reappear after a soft newline before writing the next line', async () => {
    const backend = new ComposerBackend();
    let draft = '';
    backend.onWrite = data => {
      if (data === 'Enter' && draft.endsWith('\\')) {
        draft = draft.slice(0, -1) + '\n';
        backend.screen = '';
        setTimeout(() => { backend.screen = box(draft); }, 200);
      } else if (data !== 'Enter') {
        draft += data;
        backend.screen = box(draft);
      }
    };
    await finish(writeClaudeFamilyInput(backend, 'first\nsecond'));
    expect(backend.writes).toEqual(['first', '\\', 'Enter', 'second', 'Enter']);
  });

  it('reserves and restores the expanded input viewport around a successful write', async () => {
    const backend = new ComposerBackend();
    let draft = '';
    let begins = 0, restores = 0;
    Object.assign(backend, { beginExpandedInput: async () => { begins++; return async () => { restores++; }; } });
    backend.onWrite = data => {
      if (data === 'Enter' && draft) draft += '\n';
      else if (data !== 'Enter') draft += data;
      backend.screen = box(draft);
    };
    await finish(writeClaudeFamilyInput(backend, 'first\nsecond'));
    expect({ begins, restores }).toEqual({ begins: 1, restores: 1 });
    expect(backend.writes).toEqual(['first', '\\', 'Enter', 'second', 'Enter']);
  });

  it('restores the viewport after an unconfirmed write without retrying it', async () => {
    const backend = new ComposerBackend();
    let begins = 0, restores = 0;
    const requested: number[][] = [];
    Object.assign(backend, { beginExpandedInput: async (...size: number[]) => { begins++; requested.push(size); return async () => { restores++; }; } });
    backend.onWrite = () => { backend.onWrite = undefined; backend.screen = box('foreign'); };
    const pending = writeClaudeFamilyInput(backend, 'business body');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    // 复核失败后自愈逻辑再申请一次扩展视口；两次申请都对称归还，写入本身不重试。
    expect({ begins, restores }).toEqual({ begins: 2, restores: 2 });
    // 两次都按最长一行申请宽度，而不是整段草稿的字节数；高度按行数的两倍留足。
    expect(requested).toEqual([[19, 22], [19, 22]]);
    expect(backend.writes).toEqual(['business body']);
  });

  it('re-expands the viewport and accepts the draft when the first ownership check fails', async () => {
    const backend = new ComposerBackend();
    let begins = 0, restores = 0;
    Object.assign(backend, {
      beginExpandedInput: async () => {
        begins++;
        // 外层预留时屏幕保持空白；自愈的第二次申请才模拟 TUI 重排出完整草稿。
        if (begins === 2) backend.screen = box('business body');
        return async () => { restores++; };
      },
    });
    // 键入后屏幕不回显，常规复核窗口内始终看不到归属草稿。
    backend.onWrite = () => { backend.onWrite = undefined; };
    await finish(writeClaudeFamilyInput(backend, 'business body'));
    expect({ begins, restores }).toEqual({ begins: 2, restores: 2 });
    expect(backend.writes).toEqual(['business body', 'Enter']);
  });

  it('rejects a bare-PTY viewport containing only the owned long input tail', async () => {
    const visibleTail = 'VERIFY_CLAUDE_SKILL_DELIVERY';
    const prompt = `a long routing prefix that scrolled away ${visibleTail}`;
    const backend = bare();
    backend.onWrite = data => {
      if (data === prompt) backend.screen = box(visibleTail);
    };
    const pending = writeClaudeFamilyInput(backend, prompt);
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual([prompt]);
  });

  it('rejects foreign text after the bare-PTY keyed echo', async () => {
    const backend = bare();
    backend.onWrite = data => {
      if (data === 'business body') backend.screen = box('business body\nforeign draft');
    };
    const pending = writeClaudeFamilyInput(backend, 'business body');
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).rejects.toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual(['business body']);
  });

  it('polls fresh final evidence when the first final read still shows the old empty composer', async () => {
    const backend = new ComposerBackend();
    backend.onWrite = data => {
      if (data === 'business body') {
        backend.screen = box();
        setTimeout(() => { backend.screen = box(data); }, 600);
      }
    };
    await finish(writeClaudeFamilyInput(backend, 'business body'));
    expect(backend.writes).toEqual(['business body', 'Enter']);
  });

  it('accepts exact semantic leading and trailing whitespace', async () => {
    const prompt = '  business body \t';
    const backend = new ComposerBackend();
    backend.onWrite = data => { if (data === prompt) backend.screen = box(prompt); };
    await finish(writeClaudeFamilyInput(backend, prompt));
    expect(backend.writes).toEqual([prompt, 'Enter']);
  });

  it('finishes a multiline write when the version notice replaces the mode footer before a soft Enter', async () => {
    const backend = new ComposerBackend();
    let draft = '';
    backend.onWrite = data => {
      if (data === 'Enter' && !draft.endsWith('\\')) return;
      draft = data === 'Enter' ? draft.slice(0, -1) + '\n' : draft + data;
      backend.screen = draft === 'first' ? box(draft) : updatedBox(draft);
    };
    await finish(writeClaudeFamilyInput(backend, 'first\nsecond'));
    expect(draft).toBe('first\nsecond');
    expect(backend.writes).toEqual(['first', '\\', 'Enter', 'second', 'Enter']);
  });

  it.each(['• 15 new features · /changelog', 'A new release is available', ''])(
    'uses the live cursor and exact multiline draft when the mode footer changes to %j', async notice => {
      const backend = new ComposerBackend();
      let draft = '';
      backend.onWrite = data => {
        if (data === 'Enter' && !draft.endsWith('\\')) return;
        draft = data === 'Enter' ? draft.slice(0, -1) + '\n' : draft + data;
      };
      backend.readScreen = (onCursor?: (row: number) => void) => {
        if (!draft) return box();
        const screen = updatedBox(draft).replace(/• updated.*/, notice);
        onCursor?.(draft.split('\n').length + 2);
        return '\nprevious answer\n' + screen;
      };
      const prompt = 'first\n' + 'x'.repeat(120);
      const pending = writeClaudeFamilyInput(backend, prompt);
      void pending.catch(() => {});
      await finish(pending);
      expect(draft).toBe(prompt);
      expect(backend.writes).toEqual(['first', '\\', 'Enter', 'x'.repeat(96), 'x'.repeat(24), 'Enter']);
    });

  it.each([
    ['a different draft', box('foreign')],
    ['a silent edit', box('first!')],
    ['a partial echo', box('firs').replace('? for shortcuts', 'Release highlights')],
    ['a broken border', box('first').slice(1)],
    ['a stale prompt', box('first') + '\n──────────\n❯ draft\n──────────'],
    ['a permission request', box('first').replace('? for shortcuts', 'Permission required')],
    ['a confirmation', box('first').replace('? for shortcuts', 'Press Enter to continue')],
    ['a yes/no prompt', box('first').replace('? for shortcuts', 'Continue? (y/N)')],
    ['a slash menu', box('first').replace('? for shortcuts', '/clear    Clear conversation')],
    ['a selection', box('first').replace('? for shortcuts', '❯ 1. Yes')],
    ['a held input', box('first').replace('? for shortcuts', 'Removed 1 invisible character · review and press Enter to send')],
  ])('does not submit with a cursor and %s', async (_name, screen) => {
    const backend = new ComposerBackend();
    backend.readScreen = (onCursor?: (row: number) => void) => {
      onCursor?.(1);
      return backend.writes.length ? screen : box();
    };
    const outcome = writeClaudeFamilyInput(backend, 'first').catch(error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).toEqual(['first']);
  });

  it('does not reuse cursor proof after a redraw moves or hides the cursor', async () => {
    for (const row of [0, 3, undefined]) {
      const backend = new ComposerBackend();
      backend.readScreen = (onCursor?: (row: number) => void) => {
        if (!backend.writes.length) onCursor?.(1);
        else if (row !== undefined) onCursor?.(row);
        return box(backend.writes.length ? 'first' : '').replace('? for shortcuts', 'Release highlights');
      };
      const outcome = writeClaudeFamilyInput(backend, 'first').catch(error => error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await outcome).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
      expect(backend.writes).toEqual(['first']);
    }
  });

  it('still requires an exact version notice and the current owned draft', () => {
    expect(ownedClaudeComposer(updatedBox('first') + ' Extra text', 'first')).toBe(false);
    expect(ownedClaudeComposer(updatedBox('first').replace('2.1.351', 'unknown'), 'first')).toBe(false);
    expect(ownedClaudeComposer(updatedBox('first changed'), 'first')).toBe(false);
    expect(ownedClaudeComposer(updatedBox('first').replace('[model] │ workspace', 'Enter to confirm'), 'first')).toBe(false);
  });

  it.each(['✘ Auto-update failed · Try claude doctor or npm i -g @anthropic-ai/claude-code', "You've used 88% of your weekly limit · resets 8am (Etc/UTC)",
    '✘ Auto-update failed · Try claude doctor or npm i -g @anthropic-ai/claude-code\n   Ctrl+Y to paste deleted text'])('continues a multiline write with a notice below the mode footer: %s', async text => {
    const backend = new ComposerBackend();
    const notice = `\n   ${text}`;
    let draft = '';
    backend.onWrite = data => {
      draft += data === 'Enter' ? '\n' : data;
      backend.screen = box(draft) + notice;
    };
    await finish(writeClaudeFamilyInput(backend, 'first\nsecond'));
    expect(backend.writes).toEqual(['first', '\\', 'Enter', 'second', 'Enter']);
    if (text.endsWith('claude-code')) expect(ownedClaudeComposer(box('first') + notice + ' Extra text', 'first')).toBe(false);
  });

  // 2.1.358 shows this while an API key overrides a claude.ai login; the cursor may be hidden, so only the footer locates the box.
  it('starts writing without a cursor when the claude.ai connectors notice is below the mode footer', async () => {
    const backend = new ComposerBackend();
    const notice = '\n  ⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another auth source is set and takes precedence ov…';
    let draft = '';
    backend.screen = box('') + notice;
    backend.onWrite = data => { draft += data === 'Enter' ? '' : data; backend.screen = box(draft) + notice; };
    await finish(writeClaudeFamilyInput(backend, 'first'));
    expect(backend.writes).toEqual(['first', 'Enter']);
  });

  it('accepts the native non-breaking prompt separator without trimming the draft', async () => {
    const prompt = '  business body ';
    const backend = new ComposerBackend();
    backend.onWrite = data => { if (data === prompt) backend.screen = box(prompt).replace('❯ ', '❯ '); };
    await finish(writeClaudeFamilyInput(backend, prompt));
    expect(backend.writes).toEqual([prompt, 'Enter']);
  });

  it('removes only the two native continuation-indent spaces', () => {
    expect(ownedClaudeComposer(box('first\n  second').replace('❯ ', '❯ '), 'first\nsecond', true)).toBe(true);
    expect(ownedClaudeComposer(box('first\n    second').replace('❯ ', '❯ '), 'first\n  second', true)).toBe(true);
    expect(ownedClaudeComposer(box('first\n    second').replace('❯ ', '❯ '), 'first\nsecond', true)).toBe(false);
  });

  // 前一列是键入的内容，后一列是 tmux 3.3a 里实拍到的画面。
  it.each([
    ['前面⚠️后面', '前面⚠️ 后面'], ['前面⚠️ 后面', '前面⚠️  后面'], ['前面1️⃣后面', '前面1️⃣ 后面'], ['前面🏳️‍🌈后面', '前面🏳️‍🌈 后面'],
    ['前面👍🏽后面', '前面👍后面'], ['前面👩🏽‍⚕️ 后面', '前面👩 后面'], ['前面👨‍👩‍👧 后面', '前面👨‍👩‍👧 后面'],
  ])('认得出终端画法不同的图标：%s', (typed, shown) => {
    expect(ownedClaudeComposer(box(shown), typed)).toBe(true);
    expect(ownedClaudeComposer(box(`${shown}多的字`), typed)).toBe(false);
    expect(ownedClaudeComposer(box(shown.replace('后', '')), typed)).toBe(false);
  });

  it('没有图标时，数字和符号后面的空格照旧要一致', () => {
    expect(ownedClaudeComposer(box('第 1  项 #'), '第 1 项 #')).toBe(false);
    expect(ownedClaudeComposer(box('第 1 项 #'), '第 1 项 #')).toBe(true);
  });

  it('accepts only the intermediate pre-repaint soft-newline row from the recorded first-turn failure', async () => {
    vi.useRealTimers();
    const logical = [
      '<dutydeck_routing>',
      '  你运行在一个 IM 桥接的会话中：用户看不到你的终端，只能看到你回传的内容。',
      '  多行或长内容用引号 / heredoc 包裹，避免被拆成多条消息。',
      '  需要向用户回传内容时，直接输出文本即可（本会话未启用专用回传命令）。',
    ];
    const expected = logical.map(line => `${line}\\\n`).join('');
    const border = '─'.repeat(120);
    // The fourth soft Enter has returned, but Claude has not painted its blank
    // continuation row yet: only the last soft-newline backslash is visible.
    const captured = [
      border, `❯ ${logical[0]}`,
      ...logical.slice(1, 3).map(line => `  ${line}`),
      `  ${logical[3]}\\`,
      border, '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    expect(await ownedClaudeComposerWithWrap(captured, expected, false)).toBe(true);
    expect(await ownedClaudeComposerWithWrap(captured, expected, true)).toBe(false);
    const foreign = captured.replace(`${logical[3]}\\`, `${logical[3]}\\foreign`);
    expect(foreign).not.toBe(captured);
    expect(await ownedClaudeComposerWithWrap(foreign, expected, false)).toBe(false);
  });

  it('joins only full-width native physical rows, including wide characters', async () => {
    vi.useRealTimers();
    const asciiWrap = box('abcdef\n  gh').replace('❯ ', '❯ ');
    expect(await ownedClaudeComposerWithWrap(asciiWrap, 'abcdefgh', true)).toBe(true);
    expect(await ownedClaudeComposerWithWrap(asciiWrap, 'abcdef\ngh', true)).toBe(false);
    expect(await ownedClaudeComposerWithWrap(box('abc\n  gh').replace('❯ ', '❯ '), 'abc\ngh', true)).toBe(true);
    expect(await ownedClaudeComposerWithWrap(box('一二三\n  四').replace('❯ ', '❯ '), '一二三四', true)).toBe(true);
  });

  it('treats the native empty NBSP composer as an intermediate lag, never a final draft', () => {
    const screen = box().replace('❯', '❯ ');
    expect(ownedClaudeComposer(screen, 'business body', false)).toBe(true);
    expect(ownedClaudeComposer(screen, 'business body', true)).toBe(false);
  });

  it.each(['', ' \t'])('rejects an empty or whitespace-only prompt without writing: %j', async prompt => {
    const backend = new ComposerBackend();
    const pending = writeClaudeFamilyInput(backend, prompt);
    await expect(pending).rejects.toBeInstanceOf(PromptNotWrittenError);
    expect(backend.writes).toEqual([]);
  });

  it('rejects unverifiable trailing whitespace before a hard newline without writing', async () => {
    const backend = new ComposerBackend();
    const pending = writeClaudeFamilyInput(backend, 'first  \nsecond');
    await expect(pending).rejects.toBeInstanceOf(PromptNotWrittenError);
    expect(backend.writes).toEqual([]);
  });

  it.each([
    ['one', 'curl a \\\n  -H b'], ['several', 'a \\\\\\\nb'], ['a line of its own', 'a\n\\\nb'], ['the end of the message', 'see\nC:\\work\\']
  ])('keeps the backslash that ends a pasted line apart from its own line-break marker: %s', async (_name, prompt) => {
    // Claude 按回车时吃掉光标前的一个反斜杠并换行，正文自己的反斜杠留在画面上。
    const backend = bare();
    let draft = '', submitted: string | undefined;
    backend.onWrite = data => {
      if (data !== '\r') draft += data;
      else if (draft.endsWith('\\')) draft = `${draft.slice(0, -1)}\n`;
      else submitted = draft.trimEnd();
      backend.screen = box(draft);
    };
    await finish(writeClaudeFamilyInput(backend, prompt));
    expect(submitted).toBe(prompt);
  });

  it('still refuses to submit when a pasted line lost its own backslash', async () => {
    expect(ownedClaudeComposer(box('a \nb'), 'a \\\\\nb', true)).toBe(false);
    expect(ownedClaudeComposer(box('a \\\nb'), 'a \\\\\nb', true)).toBe(true);
    expect(ownedClaudeComposer(box('a \\\\\nb'), 'a \\\\\nb', true)).toBe(true);
  });

  it.each([
    ['empty', 'business body', box()],
    ['strict prefix', 'business body', box('business')],
    ['semantic whitespace removed', 'business body', box('businessbody')],
    ['semantic blank line removed', 'first\n\nsecond', box('first\nsecond')],
    ['semantic blank line added', 'first\nsecond', box('first\n\nsecond')],
    ['leading whitespace stripped', '  business body', box('business body')],
    ['leading whitespace added', 'business body', box('  business body')],
    ['trailing whitespace stripped', 'business body  ', box('business body')],
    ['trailing whitespace added', 'business body', box('business body  ')],
    ['suffix only', 'business body', box('body')],
    ['foreign paste summary', 'first\nsecond', box('[Pasted text #7 +2 lines]')],
  ])('rejects an %s composer instead of guessing ownership before final Enter', async (_name, prompt, visible) => {
    const backend = bare();
    backend.onWrite = () => { backend.onWrite = undefined; backend.screen = visible; };
    const pending = writeClaudeFamilyInput(backend, prompt);
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes.at(-1)).not.toBe('\r');
  });

  it('accepts only the exact business /compact palette produced by its own draft', async () => {
    const backend = bare();
    backend.onWrite = () => { backend.onWrite = undefined; backend.screen = palette; };
    await finish(writeClaudeFamilyInput(backend, '/compact'));
    expect(backend.writes.at(-1)).toBe('\r');
  });

  it('accepts only the exact native compact command menu', () => {
    const menu = [
      'previous answer', '',
      '❯ /compact Free up context by summarizing the conversation so far',
      '/autocompact Set how full the context gets before auto-summarizing',
      '', '⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    expect(ownedClaudeComposer(menu, '/compact', true)).toBe(true);
    expect(ownedClaudeComposer(menu.replace('Free up context', 'Free up context!'), '/compact', true)).toBe(false);
    expect(ownedClaudeComposer(menu.replace('❯ /compact', '❯ /autocompact'), '/compact', true)).toBe(false);
    expect(ownedClaudeComposer(menu.replace('/autocompact', '/clear'), '/compact', true)).toBe(false);
  });

  it('accepts the Claude 2.1.295 aligned compact menu above its owned composer', async () => {
    const border = '─'.repeat(120);
    const menu = [
      '  ❯ /compact                    Free up context by summarizing the conversation so far',
      '    /autocompact                Set how full the context gets before auto-summarizing',
      border, '❯ /compact ', border, '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    const backend = bare();
    backend.onWrite = () => { backend.onWrite = undefined; backend.screen = menu; };
    await finish(writeClaudeFamilyInput(backend, '/compact'));
    expect(backend.writes).toEqual(['/compact', '\r']);
    expect(ownedClaudeComposer(menu.replace('Free up context', 'Free up context!'), '/compact', true)).toBe(false);
    expect(ownedClaudeComposer(menu.replace('❯ /compact', '❯ /clear'), '/compact', true)).toBe(false);
    expect(ownedClaudeComposer(menu.replace('/autocompact', '/clear'), '/compact', true)).toBe(false);
  });

  it('classifies custom screen read failures by the first real write', async () => {
    for (const afterWrite of [false, true]) {
      const writes: string[] = [];
      let reads = 0;
      const pending = writeClaudeFamilyInput({
        processKey: {}, lastOutputAt: () => Date.now() - 60_000,
        readScreen: () => { if (afterWrite && reads++ > 0) throw new Error('EIO'); if (!afterWrite) throw new Error('EIO'); return box(); },
        write(data) { writes.push(data); },
      }, 'business body');
      const outcome = pending.then(() => undefined, error => error);
      await vi.advanceTimersByTimeAsync(15_000);
      const error = await outcome;
      expect(error).toBeInstanceOf(afterWrite ? DriverRecoveryError : PromptNotWrittenError);
      expect(writes.length > 0).toBe(afterWrite);
      expect(writes.at(-1)).not.toBe('\r');
    }
  });

  it('keeps first-write warmup until a real backend write succeeds', async () => {
    const processKey = {};
    const rejected = new EchoingBackend(Date.now() - 60_000, processKey);
    rejected.readScreen = () => box('human draft');
    const first = writeClaudeFamilyInput(rejected, 'business body');
    const firstOutcome = first.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await firstOutcome).toBeInstanceOf(PromptNotWrittenError);

    const start = Date.now();
    const second = new EchoingBackend(start - 60_000, processKey);
    await run(writeClaudeFamilyInput(second, 'business body'));
    expect(second.writes[0]!.at - start).toBe(200);
  });

  it('accepts exact single-line text continued across minimal renderer rows', async () => {
    const prompt = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.repeat(3);
    const backend = new ComposerBackend('Claude Code v2.1.267 (mock)\n❯');
    let draft = '';
    backend.onWrite = data => {
      if (data === 'Enter') return;
      draft += data;
      const rows = (`❯ ${draft}`).match(/.{1,24}/g) ?? [];
      backend.screen = `Claude Code v2.1.267 (mock)\n${rows.join('\n')}`;
    };
    await finish(writeClaudeFamilyInput(backend, prompt));
    expect(backend.writes.at(-1)).toBe('Enter');
  });

  it('counts the explicit soft-newline marker as its own visible input', async () => {
    const backend = new ComposerBackend();
    let draft = '';
    backend.onWrite = data => {
      if (data === '\\') { draft += '\\'; backend.screen = box(draft); return; }
      if (data === 'Enter' && draft.endsWith('\\')) { draft = `${draft.slice(0, -1)}\n`; backend.screen = box(draft); return; }
      if (data !== 'Enter') { draft += data; backend.screen = box(draft); }
    };
    await finish(writeClaudeFamilyInput(backend, 'first\n\nsecond'));
    expect(backend.writes).toEqual(['first', '\\', 'Enter', '\\', 'Enter', 'second', 'Enter']);
  });

  // Seen below the mode footer of 2.1.357; the first one used to stop every message half-typed.
  const trailingNotices = [
    "You've used 88% of your weekly limit · resets 8am (Asia/Singapore)",
    "tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking",
  ];
  const cursorBackend = (below: string) => {
    const backend = new ComposerBackend();
    let draft = '';
    backend.onWrite = data => { draft = data === 'Enter' ? '' : draft + data; };
    backend.readScreen = (onCursor?: (row: number) => void) => { onCursor?.(1); return box(draft, ['[model] │ workspace', 'Context 0%']).replace('? for shortcuts', '⏵⏵ bypass permissions on (shift+tab to cycle)') + `\n${below}`; };
    return backend;
  };
  it.each(trailingNotices)('keeps typing when a notice appears below the mode footer: %s', async notice => {
    const backend = cursorBackend(notice);
    await finish(writeClaudeFamilyInput(backend, 'first'));
    expect(backend.writes).toEqual(['first', 'Enter']);
  });
  it.each(['Removed 1 invisible character · review and press Enter to send', 'Continue? (y/N)', '❯ 1. Yes', '/clear    Clear conversation'])(
    'does not mistake a question below the mode footer for a notice: %s', async line => {
      const backend = cursorBackend(line);
      const outcome = writeClaudeFamilyInput(backend, 'first').catch(error => error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await outcome).toBeInstanceOf(PromptNotWrittenError);
      expect(backend.writes).toEqual([]);
    });

  it('counts the time spent checking the composer towards the pause between writes', async () => {
    const backend = new ComposerBackend();
    const at: number[] = [];
    let draft = '', checked = 0;
    backend.onWrite = data => { at.push(Date.now()); draft += data; };
    backend.readScreen = (async () => { await new Promise(resolve => setTimeout(resolve, 25)); return box(draft); }) as never;
    Object.assign(backend, { noteCheck: (ms: number) => { checked += ms; } });
    await finish(writeClaudeFamilyInput(backend, 'warm up'));
    draft = ''; at.length = 0; checked = 0;
    await finish(writeClaudeFamilyInput(backend, 'x'.repeat(96 * 3)));
    expect(at.slice(1, 3).map((time, index) => time - at[index]!)).toEqual([30, 30]);
    expect(checked).toBe(4 * 25);
  });

  it('waits for Claude to finish redrawing an enlarged screen before calling the composer occupied', async () => {
    const backend = new ComposerBackend('──────────\n──────────\n❯');
    Object.assign(backend, { beginExpandedInput: async () => async () => {} });
    let draft = '';
    backend.onWrite = data => { draft += data; backend.screen = box(draft); };
    setTimeout(() => { backend.screen = box(); }, 900);
    await finish(writeClaudeFamilyInput(backend, 'first'));
    expect(backend.writes).toEqual(['first', 'Enter']);
  });

  // Herdr and a bare PTY report no cursor and drop blanks at the end of a row.
  it.each(['看一下 @lisi', '目录是 C:\\', '第一行\n看一下 @lisi'])('submits a message ending in a mention or backslash when the screen cannot show the space typed after it: %j', async prompt => {
    const backend = new ComposerBackend();
    let draft = '';
    backend.onWrite = data => { draft += data === 'Enter' ? '\n' : data; backend.screen = box(draft.replace(/\\\n/g, '\n')).replace(/[^\S\n]+$/gm, ''); };
    await finish(writeClaudeFamilyInput(backend, prompt));
    expect(backend.writes.filter(data => data !== 'Enter').join('')).toBe(`${prompt.replace('\n', '\\')} `);
    expect(backend.writes.at(-1)).toBe('Enter');
  });

  it.each(['看一下 @lis', '看一下 @lisi 等等', '看一下 @lisi\n'])('never submits without a cursor when the draft is %j instead of the typed mention', async shown => {
    const backend = new ComposerBackend();
    backend.onWrite = () => { backend.screen = box(shown); };
    const outcome = writeClaudeFamilyInput(backend, '看一下 @lisi').catch(error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).not.toContain('Enter');
  });

  it('still requires the space after a mention when the cursor can prove it', async () => {
    const backend = new ComposerBackend();
    backend.readScreen = (onCursor?: (row: number) => void) => { onCursor?.(1); return backend.screen; };
    backend.onWrite = () => { backend.screen = box('看一下 @lisi'); };
    const outcome = writeClaudeFamilyInput(backend, '看一下 @lisi').catch(error => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(backend.writes).not.toContain('Enter');
  });

  describe('clearing its own draft', () => {
    const prompt = '[用户请求]\n看一下 @docs/a.md\n\tif (a\\b) 结束';
    const idle = () => false;
    const cleared = (backend: ComposerBackend, after: string) => { backend.onWrite = data => { if (data === 'C-c') backend.screen = after; }; };

    it.each([
      ['a prefix', '[用户请求]\n  看一下 @doc', true],
      ['a draft whose tab and backslash Claude swallowed', '[用户请求]\n  看一下 @docs/a.md\n  if (ab) 结束', true],
      ['a draft with characters missing', '[用户请求]\n  看一下 @docs/a.md\n  if (a 结束', true],
      ['a draft someone added to', '[用户请求]\n  看一下 @docs/a.md 等等', false],
      ['only the tail, because the head was already submitted', '  if (a\\b) 结束', false],
      ['a paste summary', '[Pasted text #1 +3 lines]', false],
      ['nothing', '', false],
    ])('recognises %s', (_name, draft, owned) => {
      expect(ownsClaudeDraft(box(draft), prompt)).toBe(owned);
      // A completion list can replace everything below the box.
      expect(ownsClaudeDraft(box(draft).replace('? for shortcuts', '+ docs/a.md\n+ docs/b.md'), prompt)).toBe(owned);
    });

    it('presses Ctrl-C once and waits until the exit hint is gone', async () => {
      const backend = new ComposerBackend(box('[用户请求]'));
      cleared(backend, box().replace('? for shortcuts', 'ctrl+c again to exit'));
      setTimeout(() => { backend.screen = box(); }, 1_200);
      const done = discardClaudeDraft(backend, prompt, idle);
      const start = Date.now();
      let finishedAt = 0;
      void done.then(() => { finishedAt = Date.now(); });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await done).toBe(true);
      expect(finishedAt - start).toBeGreaterThanOrEqual(1_200);
      expect(backend.writes).toEqual(['C-c']);
    });

    it('sends the Ctrl-C byte on a backend without named keys', async () => {
      const backend = new ComposerBackend(box('[用户请求]'));
      Object.assign(backend, { sendSpecialKeys: undefined });
      backend.onWrite = data => { if (data === '\x03') backend.screen = box(); };
      const done = discardClaudeDraft(backend, prompt, idle);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await done).toBe(true);
      expect(backend.writes).toEqual(['\x03']);
    });

    it('leaves the terminal alone when Claude is busy or the draft is not ours', async () => {
      const busy = new ComposerBackend(box('[用户请求]'));
      expect(await discardClaudeDraft(busy, prompt, () => true)).toBe(false);
      const human = new ComposerBackend(box('手写的草稿'));
      expect(await discardClaudeDraft(human, prompt, idle)).toBe(false);
      expect([...busy.writes, ...human.writes]).toEqual([]);
    });

    it('reports failure without pressing again when the composer does not empty', async () => {
      const backend = new ComposerBackend(box('[用户请求]'));
      const done = discardClaudeDraft(backend, prompt, idle);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await done).toBe(false);
      expect(backend.writes).toEqual(['C-c']);
    });
  });
});
