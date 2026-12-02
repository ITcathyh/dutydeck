// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import redactedAutomationReport from '../fixtures/automation-report.redacted.md?raw';
import { CodeBlock, MarkdownContent } from './MarkdownContent';

// vitest 未开 globals，React 的 act 需要这个全局标志，否则每次 await act 都会告警。
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom 26 已移除 navigator.clipboard 与 document.execCommand，两组测试都要自行注入。
function setClipboard(value: { writeText?: unknown } | undefined) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true });
}

function mockExecCommand(impl: (command: string) => boolean) {
  Object.defineProperty(document, 'execCommand', {
    value: vi.fn(impl),
    configurable: true,
    writable: true
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('CodeBlock 复制按钮', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (document as Partial<Document> & { execCommand?: unknown }).execCommand;
  });

  // click 处理器是 async：在 act 内推进时间并 flush 微任务，保证 React 提交状态更新。
  async function advance(ms = 0) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  async function click(name: string) {
    fireEvent.click(screen.getByRole('button', { name }));
    await advance();
  }

  it('Clipboard API 成功时显示已复制，1.5s 后复位，且不走 execCommand', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    mockExecCommand(() => true);

    render(<CodeBlock code="const a = 1" className="language-ts"/>);
    await click('复制代码');

    expect(writeText).toHaveBeenCalledWith('const a = 1');
    expect(document.execCommand).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '代码已复制' }).textContent).toContain('已复制');

    await advance(1_499);
    expect(screen.queryByRole('button', { name: '复制代码' })).toBeNull();
    await advance(1);
    expect(screen.getByRole('button', { name: '复制代码' }).textContent).toContain('复制');
  });

  it('writeText 被拒绝时退回 textarea + execCommand，成功后显示已复制并清理临时 DOM', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    setClipboard({ writeText });
    mockExecCommand(() => {
      // 此时临时 textarea 已挂载且选中，校验拷贝内容后再返回成功。
      expect(document.querySelector('textarea')?.value).toBe('const a = 1');
      return true;
    });

    render(<CodeBlock code="const a = 1" className="language-ts"/>);
    await click('复制代码');

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(screen.getByRole('button', { name: '代码已复制' })).toBeTruthy();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('Clipboard API 不存在且 execCommand 返回 false 时不得显示成功', async () => {
    setClipboard(undefined);
    mockExecCommand(() => false);

    render(<CodeBlock code="echo hi" className="language-bash"/>);
    await click('复制代码');

    const failed = screen.getByRole('button', { name: '代码复制失败，点击重试' });
    expect(failed.textContent).toContain('复制失败');
    expect(document.querySelector('textarea')).toBeNull();

    // 失败反馈同样 1.5s 后复位，按钮恢复正常文案。
    await advance(1_500);
    expect(screen.getByRole('button', { name: '复制代码' }).textContent).toContain('复制');
  });

  it('execCommand 抛错时显示复制失败，并在 finally 清理临时 textarea', async () => {
    setClipboard(undefined);
    mockExecCommand(() => { throw new Error('boom'); });

    render(<CodeBlock code="boom" className="language-ts"/>);
    await click('复制代码');

    expect(screen.getByRole('button', { name: '代码复制失败，点击重试' })).toBeTruthy();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('execCommand 本身不存在时显示复制失败', async () => {
    setClipboard(undefined);

    render(<CodeBlock code="no-api" className="language-ts"/>);
    await click('复制代码');

    expect(screen.getByRole('button', { name: '代码复制失败，点击重试' })).toBeTruthy();
  });

  it('失败后可再次点击重试，重试成功显示已复制', async () => {
    setClipboard(undefined);
    let attempt = 0;
    mockExecCommand(() => { attempt += 1; return attempt === 2; });

    render(<CodeBlock code="retry me" className="language-text"/>);
    await click('复制代码');
    expect(screen.getByRole('button', { name: '代码复制失败，点击重试' })).toBeTruthy();

    // 不用等 1.5s 复位，失败状态下直接重试。
    await click('代码复制失败，点击重试');
    expect(attempt).toBe(2);
    expect(screen.getByRole('button', { name: '代码已复制' })).toBeTruthy();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('再次点击会清掉上一次的重置定时器，反馈不会提前消失', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    mockExecCommand(() => true);

    render(<CodeBlock code="timer" className="language-ts"/>);
    await click('复制代码');
    await advance(800);

    await click('代码已复制');
    // 旧定时器若未被清掉，会在首次点击后的 1500ms（即再走 700ms）提前复位。
    await advance(700);
    expect(screen.getByRole('button', { name: '代码已复制' })).toBeTruthy();
    await advance(800);
    expect(screen.getByRole('button', { name: '复制代码' })).toBeTruthy();
  });

  it('卸载时清掉尚未触发的重置定时器', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const { unmount } = render(<CodeBlock code="unmount" className="language-ts"/>);
    await click('复制代码');
    // 组件唯一的 1500ms 定时器就是反馈重置定时器，按延迟定位。
    const timerIndex = setTimeoutSpy.mock.calls.findIndex(call => call[1] === 1_500);
    expect(timerIndex).toBeGreaterThanOrEqual(0);
    const timerId = setTimeoutSpy.mock.results[timerIndex].value;

    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timerId);
    await advance(2_000);
  });

  it('较早请求晚失败时保留最新成功反馈及其完整显示时间', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    setClipboard({ writeText: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise) });
    mockExecCommand(() => false);
    render(<StrictMode><CodeBlock code="race"/></StrictMode>);

    await click('复制代码');
    await click('复制代码');
    await act(async () => { second.resolve(); });
    await advance(800);
    await act(async () => { first.reject(new Error('denied')); });
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(screen.getByRole('button', { name: '代码已复制' })).toBeTruthy();
    await advance(699);
    expect(screen.getByRole('button', { name: '代码已复制' })).toBeTruthy();
    await advance(1);
    expect(screen.getByRole('button', { name: '复制代码' })).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['resolve', 'reject'] as const)('pending 请求卸载后 %s 不创建反馈定时器', async outcome => {
    const pending = deferred<void>();
    setClipboard({ writeText: vi.fn().mockReturnValue(pending.promise) });
    mockExecCommand(() => false);
    const { unmount } = render(<StrictMode><CodeBlock code="pending"/></StrictMode>);
    await click('复制代码');
    unmount();
    // jsdom 的 textarea focus 会调度自己的任务；只记录组件的反馈定时器。
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    await act(async () => {
      if (outcome === 'resolve') pending.resolve();
      else pending.reject(new Error('denied'));
    });
    expect(setTimeoutSpy.mock.calls.filter(call => call[1] === 1_500)).toHaveLength(0);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('legacy 复制后还原被临时 textarea 替换的 Selection Range', async () => {
    setClipboard(undefined);
    mockExecCommand(() => {
      const temporary = document.createRange();
      temporary.selectNodeContents(document.querySelector('textarea')!);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(temporary);
      return true;
    });
    render(<><p data-testid="selection">keep this selection</p><CodeBlock code="selection"/></>);
    const text = screen.getByTestId('selection').firstChild!;
    const range = document.createRange();
    range.setStart(text, 5);
    range.setEnd(text, 9);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);

    await click('复制代码');

    const restored = document.getSelection()!.getRangeAt(0);
    expect(restored.startContainer).toBe(text);
    expect(restored.endContainer).toBe(text);
    expect(restored.startOffset).toBe(5);
    expect(restored.endOffset).toBe(9);
    expect(document.getSelection()!.toString()).toBe('this');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('legacy 复制结束后还原之前的焦点', async () => {
    setClipboard(undefined);
    mockExecCommand(() => true);

    render(<>
      <input aria-label="外部输入框" defaultValue="keep-focus"/>
      <CodeBlock code="focus" className="language-ts"/>
    </>);
    const input = screen.getByLabelText('外部输入框');
    input.focus();
    expect(document.activeElement).toBe(input);

    await click('复制代码');

    expect(document.activeElement).toBe(input);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('在 MarkdownContent 渲染的围栏代码块上同样可用', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    render(<MarkdownContent>{'```ts\nconst a = 1\n```'}</MarkdownContent>);
    await click('复制代码');

    expect(writeText).toHaveBeenCalledWith('const a = 1');
    expect(screen.getByRole('button', { name: '代码已复制' })).toBeTruthy();
  });
});

describe('GFM reports', () => {
  it('renders semantic headers and local table scrolling alongside code, lists and safe links', () => {
    const report = '| 阶段 | 解释 |\n| --- | --- |\n| 到期至任务开始 | 同会话排队和启动 |\n\n- 检查结果\n\n[证据](https://example.com/report)\n\n`inline`\n\n```text\n长代码保留\n```';
    const { container } = render(<div className="markdown"><MarkdownContent>{report}</MarkdownContent></div>);
    const table = screen.getByRole('table');
    expect(table.querySelectorAll('thead th')).toHaveLength(2);
    expect(table.querySelector('tbody td')?.textContent).toBe('到期至任务开始');
    expect(table.parentElement?.className).toBe('markdown-table-scroll');
    expect(screen.getByRole('region', { name: '表格，可横向滚动' }).getAttribute('tabindex')).toBe('0');
    expect(container.querySelector('ul li')?.textContent).toBe('检查结果');
    expect(screen.getByRole('link', { name: '证据' }).getAttribute('href')).toBe('https://example.com/report');
    expect(screen.getByRole('button', { name: '复制代码' })).toBeTruthy();
  });

  it('keeps raw HTML disabled and dangerous links inert with GFM enabled', () => {
    const { container } = render(<MarkdownContent>{'| 列 |\n| --- |\n| <img src=x onerror=alert(1)> |\n\n<script>alert(1)</script>\n\n[危险](javascript:alert(1))'}</MarkdownContent>);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('危险').getAttribute('href')).not.toMatch(/^javascript:/);
  });

  it.each([undefined, 'share'] as const)('never auto-loads markdown images (variant %s): http(s) become click-through links, others stay text', variant => {
    const source = ['![秘密](https://attacker.example/p.png?d=SECRET)', '[![徽章](https://img.example/b.svg)](https://example.com/ci)',
      '![本地](/api/sessions/s1/x.png) ![脚本](javascript:alert(1)) ![](data:image/png;base64,AAAA)', '![引用][r]', '[r]: https://attacker.example/r.png'].join('\n\n');
    const { container } = render(<MarkdownContent variant={variant}>{source}</MarkdownContent>);
    expect(container.querySelector('img')).toBeNull();
    expect(document.head.querySelector('link[rel="preload"]')).toBeNull();
    const image = screen.getByRole('link', { name: '图片：秘密' });
    expect(image.getAttribute('href')).toBe('https://attacker.example/p.png?d=SECRET');
    expect(image.getAttribute('target')).toBe('_blank');
    expect(image.getAttribute('rel')).toBe('noreferrer');
    expect(screen.getByRole('link', { name: '图片：徽章' }).getAttribute('href')).toBe('https://example.com/ci');
    expect(screen.getByRole('link', { name: '图片：引用' }).getAttribute('href')).toBe('https://attacker.example/r.png');
    expect(container.textContent).toContain('图片：本地 图片：脚本 图片：未命名');
    expect(screen.getAllByRole('link')).toHaveLength(3);
  });
});

describe('CJK emphasis and table line breaks', () => {
  it('parses bold next to Chinese punctuation and turns <br> into a line break without enabling raw HTML', () => {
    const { container } = render(<MarkdownContent>{'该报警分级判定为**「抖动」**，未投递卡片。\n\n| 状态 |\n| --- |\n| 自动认领完成<br>人工无观测<br/>（`no_observation`） |'}</MarkdownContent>);
    expect(container.querySelector('strong')?.textContent).toBe('「抖动」');
    expect(container.textContent).not.toContain('**');
    const cell = container.querySelector('tbody td')!;
    expect(cell.querySelectorAll('br')).toHaveLength(2);
    expect(cell.textContent).toBe('自动认领完成\n人工无观测\n（no_observation）');
    expect(container.textContent).not.toContain('<br');
  });

  it('share tables keep short columns on one line, mark the index and title columns, and break long paths only after / . _ -', () => {
    const table = ['| # | 维度 | 详情说明 | 数据来源 |', '|---|---|---|---|',
      '| 1 | 基本信息 | 核心服务触发 critical 告警但持续仅 1min 且异常时序仅 1 条，无 24h 重复与并发扩散 | `.state/classification_results.ndjson` |',
      '| 2 | 卡片投递 | 分级为「抖动」而非「重要」，不进入 RCA 队列与卡片投递链路 | ingress/chatter/ledger-2026 |'].join('\n');
    const { container } = render(<MarkdownContent variant="share">{table}</MarkdownContent>);
    const columnClasses = [...container.querySelectorAll('tbody tr:first-child td')].map(cell => cell.className);
    expect(columnClasses[0]).toContain('share-nowrap');
    expect(columnClasses[0]).toContain('share-cell-index');
    expect(columnClasses[1]).toContain('share-nowrap');
    expect(columnClasses[1]).toContain('share-cell-title');
    expect(columnClasses[2]).not.toContain('share-nowrap');
    const code = container.querySelector('tbody code')!;
    expect(code.querySelectorAll('wbr')).toHaveLength(3);
    expect(code.innerHTML).toBe('.state/<wbr>classification_<wbr>results.<wbr>ndjson');
    expect(code.textContent).toBe('.state/classification_results.ndjson');
    expect(container.querySelectorAll('tbody tr:nth-child(2) td')[3]!.querySelectorAll('wbr')).toHaveLength(3);
    // 短数字不插断点
    expect(container.querySelector('tbody td.share-cell-index wbr')).toBeNull();
  });

  it('share tables mark the value column (short, unwrapped, right-aligned) and a plain 1..n index for the phone card title row', () => {
    const long = '，新浪财经转引野村月报；是否含极速版、火山版未明确';
    const table = ['| # | 指标 | 数据 | 时间与来源 |', '|---|---|---:|---|',
      `| 1 | 抖音 DAU | **7.14 亿** | 2026 年 7 月${long} |`, '| 2 | 站内分享渗透（视频、评论） | **21.08%** | 同一内部周报 |'].join('\n');
    const { container } = render(<MarkdownContent variant="share">{table}</MarkdownContent>);
    const cells = [...container.querySelectorAll('tbody tr:first-child td')];
    expect(cells[0]!.className).toContain('share-cell-seq');
    expect(cells[1]!.className).toContain('share-cell-title');
    expect(cells[2]!.className).toContain('share-cell-value');
    expect(cells[3]!.className).not.toContain('share-cell-value');
    expect(cells[3]!.getAttribute('data-label')).toBe('时间与来源');
    cleanup();
    // 列顺序任意：数值列在最后、序号不是 1..n 时照样识别；没有右对齐短列时不标数值列。
    const reordered = render(<MarkdownContent variant="share">{['| # | 项目 | 说明 | 金额 |', '|---|---|---|---:|', `| 3 | 甲 | 说明${long} | 12 |`, '| 7 | 乙 | 短 | 5 |'].join('\n')}</MarkdownContent>);
    const row = [...reordered.container.querySelectorAll('tbody tr:first-child td')];
    expect(row[0]!.className).toContain('share-cell-index');
    expect(row[0]!.className).not.toContain('share-cell-seq');
    expect(row[3]!.className).toContain('share-cell-value');
    cleanup();
    const plain = render(<MarkdownContent variant="share">{['| 指标 | 数据 | 来源 |', '|---|---|---|', `| 甲 | 1 | 说明${long} |`].join('\n')}</MarkdownContent>);
    expect(plain.container.querySelector('.share-cell-value')).toBeNull();
  });
});

// 来自 2026-10-26 只读采样中真实计划最终输出的结构；全部项目名、路径、版本、正文已替换。
// 这里只验证该脱敏结构的渲染，不声称是线上原文端到端验收。
describe('redacted real automation report structure', () => {
  it('keeps its two-column, five-row table and inline code semantic', () => {
    const { container } = render(<div className="markdown"><MarkdownContent>{redactedAutomationReport}</MarkdownContent></div>);
    const table = screen.getByRole('table');
    expect(table.querySelectorAll('thead th')).toHaveLength(2);
    expect(table.querySelectorAll('tbody tr')).toHaveLength(5);
    expect(table.querySelectorAll('tbody td')).toHaveLength(10);
    expect(table.querySelectorAll('code')).toHaveLength(6);
    expect(container.textContent).toContain('/workspace/example-project');
  });
});
