import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalView } from './TerminalView';

const terminals = vi.hoisted(() => [] as any[]);
const fits = vi.hoisted(() => [] as any[]);

// Exercise the real component lifecycle; only the browser terminal renderer is replaced.
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    element?: HTMLElement;
    options: any;
    buffer = { active: { viewportY: 0, baseY: 0 } };
    writes: string[] = [];
    writeCallbacks: Array<() => void> = [];
    onInput?: (data: string) => void;
    resize = vi.fn((cols: number, rows: number) => { this.cols = cols; this.rows = rows; });
    reset = vi.fn();
    dispose = vi.fn();
    focus = vi.fn();
    scrollToBottom = vi.fn();
    getSelectionPosition = vi.fn();
    constructor(options: any) { this.options = options; terminals.push(this); }
    loadAddon(addon: any) { addon.term = this; }
    open(host: HTMLElement) { this.element = document.createElement('div'); host.append(this.element); }
    onRender() { return { dispose() {} }; }
    onData(callback: (data: string) => void) { this.onInput = callback; return { dispose() {} }; }
    write(data: string, callback?: () => void) { this.writes.push(data); if (callback) this.writeCallbacks.push(callback); }
  }
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    term: any;
    fit = vi.fn(() => this.term.resize(60, 20));
    constructor() { fits.push(this); }
  }
}));

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: unknown[] = [];
  close = vi.fn(() => { this.readyState = 3; this.onclose?.(); });
  constructor(readonly url: string) { Socket.instances.push(this); }
  open() { this.readyState = Socket.OPEN; this.onopen?.(); }
  frame(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
}

const observers: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  terminals.length = 0;
  fits.length = 0;
  Socket.instances = [];
  observers.length = 0;
  vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { observers.push(callback); }
    observe() {}
    disconnect() {}
  });
});

it('opens a read-only terminal text snapshot and never sends copy actions as terminal input', async () => {
  render(<TerminalView sessionId="shared-copy" readOnly showKeyBar/>);
  const term = terminals[0];
  const text = 'private public private';
  term.buffer.active.length = 1;
  term.buffer.active.getLine = () => ({ length: text.length, isWrapped: false, getCell: (index: number) => ({ getCode: () => text.charCodeAt(index), getWidth: () => 1, getChars: () => text[index] }) });
  term.getSelectionPosition.mockReturnValue({ start: { x: 8, y: 0 }, end: { x: 14, y: 0 } });
  const socket = Socket.instances[0];
  act(() => socket.open());
  fireEvent.click(screen.getByRole('button', { name: '复制终端文本' }));
  const area = screen.getByRole('textbox', { name: '可复制的终端文本' }) as HTMLTextAreaElement;
  expect(area.value).toBe('public');
  expect(area.readOnly).toBe(true);
  expect(screen.queryByRole('toolbar')).toBeNull();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '复制文本' })));
  expect(writeText).toHaveBeenCalledWith('public');
  expect(socket.sent).toEqual([]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TerminalView', () => {
  it('keeps the read-only snapshot grid through container resize, live data, and reconnect without sending input or resize', () => {
    const { container } = render(<TerminalView sessionId="work_item_session" readOnly showKeyBar/>);
    const term = terminals[0];
    const socket = Socket.instances[0];
    act(() => {
      socket.open();
      socket.frame({ type: 'snapshot', cols: 120, rows: 30, data: 'initial snapshot' });
      // Resize during asynchronous snapshot restoration must not change its grid.
      observers[0]();
      term.writeCallbacks.shift()!();
    });
    expect([term.cols, term.rows]).toEqual([120, 30]);
    expect(socket.sent).toEqual([]);
    expect(term.options.disableStdin).toBe(true);
    expect(screen.queryByRole('toolbar')).toBeNull();

    Object.defineProperty(container.firstElementChild!.firstElementChild!, 'clientWidth', { value: 320 });
    act(() => {
      observers[0]();
      term.onInput('must not reach PTY');
      socket.frame({ type: 'data', data: 'continued output' });
    });
    expect(term.options.fontSize).toBe(9);
    expect([term.cols, term.rows]).toEqual([120, 30]);
    expect(term.writes).toContain('continued output');
    expect(socket.readyState).toBe(Socket.OPEN);
    expect(socket.close).not.toHaveBeenCalled();
    expect(socket.sent).toEqual([]);

    act(() => { socket.close(); vi.advanceTimersByTime(1_000); });
    const reconnected = Socket.instances[1];
    act(() => {
      reconnected.open();
      reconnected.frame({ type: 'snapshot', cols: 132, rows: 40, data: 'reconnected snapshot' });
      term.writeCallbacks.shift()!();
      observers[0]();
      reconnected.frame({ type: 'data', data: 'output after reconnect' });
      term.onInput('still read only');
    });
    expect([term.cols, term.rows]).toEqual([132, 40]);
    expect(term.writes).toContain('output after reconnect');
    expect(reconnected.sent).toEqual([]);
    expect(reconnected.close).not.toHaveBeenCalled();
    expect(reconnected.readyState).toBe(Socket.OPEN);
    expect(fits[0].fit).not.toHaveBeenCalled();
  });

  it('does not send resize for a read-only stream without a snapshot', () => {
    render(<TerminalView sessionId="legacy_stream" readOnly/>);
    const socket = Socket.instances[0];
    act(() => { socket.open(); socket.frame({ type: 'data', data: 'legacy output' }); observers[0](); });
    expect(socket.sent).toEqual([]);
    expect(terminals[0].writes).toEqual(['legacy output']);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('continues fitting and forwarding resize and input for writable terminals', () => {
    render(<TerminalView sessionId="writable_session" showKeyBar={false}/>);
    const term = terminals[0];
    const socket = Socket.instances[0];
    act(() => { socket.open(); observers[0](); });
    expect(socket.sent).toEqual([]);
    act(() => {
      socket.frame({ type: 'snapshot', cols: 120, rows: 30, data: 'snapshot' });
      observers[0]();
    });
    expect(socket.sent).toEqual([]);
    act(() => { term.writeCallbacks.shift()!(); observers[0](); term.onInput('hello'); });
    expect(socket.sent).toEqual([
      { type: 'resize', cols: 60, rows: 20 },
      { type: 'resize', cols: 60, rows: 20 },
      { type: 'input', data: 'hello' }
    ]);
    expect([term.cols, term.rows]).toEqual([60, 20]);
    expect(term.options.disableStdin).toBe(false);
  });
});


it('does not fit or send a resize while hidden, including snapshot callbacks; refits when visible again', () => {
  const view = render(<TerminalView sessionId="hidden_terminal" showKeyBar={false}/>);
  const host = view.container.firstElementChild!.firstElementChild!;
  let width = 960;
  let height = 600;
  Object.defineProperties(host, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
  const term = terminals[0];
  const socket = Socket.instances[0];
  act(() => {
    socket.open();
    socket.frame({ type: 'snapshot', cols: 120, rows: 30, data: 'initial output' });
    term.writeCallbacks.shift()!();
  });
  expect(socket.sent).toEqual([{ type: 'resize', cols: 60, rows: 20 }]);
  const fitsBeforeHide = fits[0].fit.mock.calls.length;

  act(() => {
    width = 0; height = 0;
    observers[0]();
    socket.frame({ type: 'snapshot', cols: 120, rows: 30, data: 'output while hidden' });
    term.writeCallbacks.shift()!();
    socket.frame({ type: 'data', data: 'more hidden output' });
    observers[0]();
  });
  expect(fits[0].fit).toHaveBeenCalledTimes(fitsBeforeHide);
  expect(socket.sent).toEqual([{ type: 'resize', cols: 60, rows: 20 }]);
  expect(term.writes).toContain('output while hidden');
  expect(term.writes).toContain('more hidden output');
  expect([term.cols, term.rows]).toEqual([120, 30]);
  expect(socket.close).not.toHaveBeenCalled();

  act(() => { width = 960; height = 600; observers[0](); });
  expect(fits[0].fit).toHaveBeenCalledTimes(fitsBeforeHide + 1);
  expect(socket.sent).toEqual([{ type: 'resize', cols: 60, rows: 20 }, { type: 'resize', cols: 60, rows: 20 }]);
  expect([term.cols, term.rows]).toEqual([60, 20]);
});

it('waits for both visible dimensions before fitting an initially hidden terminal', () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(0);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(0);
  render(<TerminalView sessionId="initially_hidden"/>);
  const term = terminals[0];
  const socket = Socket.instances[0];
  act(() => {
    socket.open();
    socket.frame({ type: 'data', data: 'legacy stream output' });
    observers[0]();
  });
  expect(fits[0].fit).not.toHaveBeenCalled();
  expect(socket.sent).toEqual([]);

  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960);
  act(() => observers[0]());
  expect(fits[0].fit).not.toHaveBeenCalled();
  expect(socket.sent).toEqual([]);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  act(() => observers[0]());
  expect(fits[0].fit).toHaveBeenCalledTimes(1);
  expect(socket.sent).toEqual([{ type: 'resize', cols: 60, rows: 20 }]);
  expect(term.options.fontSize).toBe(12);
});


it('shows connection and output states, treats empty frames as healthy and reconnects stalled handshakes', () => {
  render(<TerminalView sessionId="stalled_handshake" readOnly/>);
  expect(screen.getByRole('status').textContent).toContain('正在连接终端');
  const first = Socket.instances[0];
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(first.close).toHaveBeenCalledOnce();
  act(() => { vi.advanceTimersByTime(1_000); });
  const second = Socket.instances[1];
  expect(second).toBeTruthy();
  act(() => second.open());
  expect(screen.getByRole('status').textContent).toContain('已连接，等待终端输出');
  act(() => { second.frame({ type: 'snapshot', cols: 80, rows: 24, data: '' }); terminals[0].writeCallbacks.shift()!(); });
  expect(screen.getByRole('status').textContent).toContain('已连接，等待终端输出');
  act(() => { second.frame({ type: 'data', data: '' }); vi.advanceTimersByTime(60_000); });
  expect(second.close).not.toHaveBeenCalled();
  act(() => second.frame({ type: 'data', data: 'visible output' }));
  expect(screen.queryByRole('status')).toBeNull();
  expect(second.sent).toEqual([]);
});

it('offers an immediate reconnect action after repeated handshake failures', () => {
  render(<TerminalView sessionId="manual_retry" readOnly/>);
  act(() => { vi.advanceTimersByTime(10_000); vi.advanceTimersByTime(1_000); });
  const second = Socket.instances[1];
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(screen.getByRole('status').textContent).toContain('终端暂时连不上');
  fireEvent.click(screen.getByRole('button', { name: '立即重连' }));
  expect(Socket.instances).toHaveLength(3);
  expect(screen.getByRole('status').textContent).toContain('正在连接终端');
  expect(second.close).toHaveBeenCalledOnce();
});

it('ignores late callbacks from old connections, retains history while reconnecting and cleans up timers', () => {
  const view = render(<TerminalView sessionId="connection_generation" readOnly/>);
  const old = Socket.instances[0];
  const term = terminals[0];
  act(() => { old.open(); old.frame({ type: 'data', data: 'history' }); old.close(); });
  expect(term.writes).toEqual(['history']);
  expect(screen.getByRole('status').textContent).toContain('正在连接终端');
  act(() => vi.advanceTimersByTime(1_000));
  const current = Socket.instances[1];
  act(() => { current.open(); current.frame({ type: 'data', data: 'current' }); });
  const resetCount = term.reset.mock.calls.length;
  act(() => {
    old.open();
    old.frame({ type: 'snapshot', cols: 10, rows: 10, data: 'stale' });
    old.close();
    vi.advanceTimersByTime(2_000);
  });
  expect(term.reset).toHaveBeenCalledTimes(resetCount);
  expect(term.writes).toEqual(['history', 'current']);
  expect(Socket.instances).toHaveLength(2);
  view.unmount();
  act(() => { current.open(); current.frame({ type: 'data', data: 'after unmount' }); vi.advanceTimersByTime(60_000); });
  expect(Socket.instances).toHaveLength(2);
  expect(term.writes).toEqual(['history', 'current']);
  expect(term.dispose).toHaveBeenCalledOnce();
});

it('ignores a retired snapshot write callback and cancels a pending handshake on unmount', () => {
  const view = render(<TerminalView sessionId="pending_snapshot" showKeyBar={false}/>);
  const first = Socket.instances[0];
  const term = terminals[0];
  act(() => {
    first.open();
    first.frame({ type: 'snapshot', cols: 120, rows: 30, data: 'history before disconnect' });
    first.close();
    vi.advanceTimersByTime(1_000);
  });
  const second = Socket.instances[1];
  act(() => term.writeCallbacks.shift()!());
  expect(first.sent).toEqual([]);
  expect(second.sent).toEqual([]);
  expect(term.writes).toEqual(['history before disconnect']);
  view.unmount();
  expect(second.close).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(60_000));
  expect(Socket.instances).toHaveLength(2);
  expect(second.close).toHaveBeenCalledOnce();
  expect(term.dispose).toHaveBeenCalledOnce();
});
