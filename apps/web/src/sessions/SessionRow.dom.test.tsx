import { render, screen } from '@testing-library/react';
import { describe, expect, it, beforeEach } from 'vitest';
import type { RunSummary, Session } from '../api';
import { SessionRow, contextBadgePercent } from './SessionRow';
import { isAttentionUnread, observeAttention, observeResults, resetUnreadResults } from './unread-results';

const makeSession = (state: string, archivedAt?: string): Session => ({
  id: 'session-1',
  agentId: 'codex',
  state,
  cwd: '/tmp/dutydeck-project',
  runId: 'run-1',
  createdAt: '2026-08-27T00:00:00.000Z',
  updatedAt: '2026-08-27T00:00:00.000Z',
  ...(archivedAt ? { archivedAt } : {})
});

// 侧栏一行有四样东西描述同一个状态：文案、文字色、圆点色、圆点呼吸动画。
// 它们曾各判各的（只有文案看 archivedAt），于是归档的失败任务显示成
// 「已归档」+ 失败红。这组用例守的是「四样东西出自同一个判断」。
//
// 2026-09-04：行精简为单行后，状态文案不再占视觉宽度，改用 sr-only 留在可访问树
// （理由见 SessionRow 头注释）。取值不按「第 N 个 span」定位——那是位置约定，行内
// 一旦调整顺序就会静默取到别的元素（现在 sr-only 已有两个：状态词与身份）。
//
// 判据是结构性的「除 sr-only 外还带别的类」，不枚举 text-danger 之类的颜色名：
// 枚举会在新增一档状态色时漏掉，find 返回 undefined，错误信息指向取值失败而不是
// 真正的问题。身份那个 span 只有 sr-only 一个类，不会被误取。
// 语义没有变：判断仍然只有 sessions/status.tsx:sidebarStatusVisual 一处，这组断言照旧盯它。
function renderRow(session: Session) {
  const { container } = render(<SessionRow session={session} active={false} onSelect={() => {}}/>);
  const row = container.querySelector('button')!;
  const dot = row.querySelector('span[aria-hidden="true"]')!;
  const label = [...row.querySelectorAll('span.sr-only')].find(span => span.className.trim() !== 'sr-only')!;
  const identity = [...row.querySelectorAll('span.sr-only')].find(span => span.className.trim() === 'sr-only')!;
  return { dot, label, identity };
}

describe('SessionRow 归档态状态视觉', () => {
  // 五行矩阵守的是同一件事：文案、文字色、圆点色、呼吸动画出自同一个状态判断。
  // 每行的断言强度与原独立用例完全一致（含各自的否定断言）。
  const archivedAt = '2026-08-30T00:00:00.000Z';
  it.each<[string, string, string | undefined, (visual: ReturnType<typeof renderRow>) => void]>([
    ['归档 + failed：文案「已归档」，文字与圆点都不再是失败红', 'failed', archivedAt, ({ dot, label }) => {
      expect(label.textContent).toBe('已归档');
      expect(label.className).not.toMatch(/text-danger\b/);
      expect(label.className).toContain('text-sidebar-text-muted');
      expect(dot.className).not.toMatch(/bg-danger-solid\b/);
      expect(dot.className).toContain('bg-neutral-solid');
    }],
    ['归档 + thinking：圆点不呼吸，不暗示任务还在跑', 'thinking', archivedAt, ({ dot, label }) => {
      expect(label.textContent).toBe('已归档');
      expect(dot.className).not.toContain('ui-status-pulse');
      expect(dot.className).toContain('bg-neutral-solid');
    }],
    ['归档 + waiting_for_permission：不留 warning 色，也不呼吸', 'waiting_for_permission', archivedAt, ({ dot, label }) => {
      expect(label.textContent).toBe('已归档');
      expect(label.className).not.toContain('--status-warning');
      expect(dot.className).not.toContain('--status-attention-solid');
      expect(dot.className).not.toContain('ui-status-pulse');
    }],
    ['未归档 + failed：失败提示照旧是红的，别把正常告警一起修没了', 'failed', undefined, ({ dot, label }) => {
      expect(label.textContent).toBe('失败');
      expect(label.className).toContain('text-danger');
      expect(dot.className).toContain('bg-danger-solid');
    }],
    ['未归档 + thinking：以静态蓝点表达进行中', 'thinking', undefined, ({ dot, label }) => {
      expect(label.textContent).toBe('执行中');
      expect(dot.className).not.toContain('ui-status-pulse');
      expect(dot.className).toContain('bg-info-solid');
    }]
  ])('%s', (_title, state, archived, assertVisual) => {
    assertVisual(renderRow(makeSession(state, archived)));
  });
});

/**
 * 单行改造撤掉了 Agent 名、飞书来源、更新时间等视觉槽位（分工见 SessionRow 头注释）。
 *
 * 撤出视觉层不等于可以只留在 `title` 属性里：规范 §7.3 明文禁止把信息只放在 hover
 * tooltip 中，键盘与读屏用户拿不到 hover。这组用例守的是「身份进了可访问树」，
 * 防止有人以「反正 title 里有」为由把这个 sr-only span 删掉。
 */
describe('SessionRow 身份信息的可达性', () => {
  // 刻意不叫 makeSession：文件顶部已有一个同名但签名不同的（按 state 传参）。
  // 同名会在 describe 作用域里遮蔽它，而 renderRow 用的是外层那个——两者一旦混用，
  // 取到的 session 与用例意图不符，且不会有任何报错。
  const sessionWith = (extra: Partial<Session> = {}): Session => ({
    id: 'session-1', agentId: 'codex', state: 'idle', cwd: '/tmp/dutydeck-project',
    runId: 'run-1', createdAt: '2026-08-27T00:00:00.000Z', updatedAt: '2026-08-27T00:00:00.000Z', ...extra
  });
  const agent = { id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'full-trust' } as const;

  it('Agent 名进可访问树，不只待在 title 属性里', () => {
    const { container } = render(<SessionRow session={sessionWith()} agent={agent} active={false} onSelect={() => {}}/>);
    const row = container.querySelector('button')!;
    expect(row.textContent).toContain('Codex');
    // title 仍然给鼠标用户，但它是补充而非唯一载体，两者都要在。
    expect(row.getAttribute('title')).toContain('Codex');
  });

  it('飞书来源的任务报出机器人名，本地任务不凭空提飞书', () => {
    const lark = render(<SessionRow session={sessionWith({ source: 'lark' })} agent={agent} botName="值班机器人" active={false} onSelect={() => {}}/>);
    expect(lark.container.querySelector('button')!.textContent).toContain('值班机器人');
    const local = render(<SessionRow session={sessionWith()} agent={agent} active={false} onSelect={() => {}}/>);
    expect(local.container.querySelector('button')!.textContent).not.toContain('飞书');
  });

  it('归档任务在可访问树里标明只读', () => {
    const { container } = render(<SessionRow session={sessionWith({ archivedAt: '2026-08-30T00:00:00.000Z' })} agent={agent} active={false} onSelect={() => {}}/>);
    expect(container.querySelector('button')!.textContent).toContain('只读');
  });

  it('身份文本不占视觉宽度：它在 sr-only 里，不是可见的第三列', () => {
    const { identity } = renderRow(sessionWith({ state: 'idle' }));
    expect(identity.className.trim()).toBe('sr-only');
  });

  it('优先展示自定义会话名称，未命名时回退到 summary prompt 与 fallback', () => {
    const withCustomName = render(<SessionRow session={sessionWith({ name: '自定义重构' })} summary={{ sessionId: 'session-1', taskId: 't1', prompt: '原始指令', status: 'completed', queuedCount: 0, updatedAt: '' }} active={false} onSelect={() => {}}/>);
    expect(withCustomName.container.querySelector('button')!.textContent).toContain('自定义重构');

    const withoutCustomName = render(<SessionRow session={sessionWith()} summary={{ sessionId: 'session-1', taskId: 't1', prompt: '原始指令', status: 'completed', queuedCount: 0, updatedAt: '' }} active={false} onSelect={() => {}}/>);
    expect(withoutCustomName.container.querySelector('button')!.textContent).toContain('原始指令');

    const fallbackOnly = render(<SessionRow session={sessionWith()} active={false} onSelect={() => {}}/>);
    expect(fallbackOnly.container.querySelector('button')!.textContent).toContain('尚未获取任务目标');
  });
});

describe('SessionRow 上下文占用徽标', () => {
  const summary = (context?: RunSummary['context']): RunSummary => ({ sessionId: 'session-1', taskId: 't', prompt: '整理发布说明', status: 'completed', queuedCount: 0, updatedAt: '', ...(context ? { context } : {}) });
  const ctx = (used: number, size?: number) => ({ used, ...(size ? { size } : {}), observedAt: '2026-11-05T00:00:00.000Z' });
  const renderBadge = (context?: RunSummary['context']) => render(<SessionRow session={makeSession('idle')} summary={summary(context)} active={false} onSelect={() => {}}/>);

  it('占用达到 80% 时显示徽标，文本替代和 title 都说明百分比', () => {
    renderBadge(ctx(820, 1000));
    const badge = screen.getByTestId('context-badge');
    expect(badge.getAttribute('title')).toBe('上下文已用 82%');
    expect(badge.textContent).toContain('上下文已用 82%');
    // 可见的 82% 只是装饰，读屏读 sr-only 的完整说明，不会读成两遍
    expect(badge.querySelector('[aria-hidden="true"]')!.textContent).toBe('82%');
    expect(screen.getByRole('button').getAttribute('title')).toContain('上下文已用 82%');
  });

  it('恰好 80% 显示，79.9% 不显示，超过容量按 100% 封顶', () => {
    expect(contextBadgePercent(ctx(800, 1000))).toBe(80);
    expect(contextBadgePercent(ctx(799, 1000))).toBeUndefined();
    expect(contextBadgePercent(ctx(1500, 1000))).toBe(100);
  });

  it.each([
    ['低于 80%', ctx(500, 1000)],
    ['没有上下文数据', undefined],
    ['缺少容量', ctx(900)],
    ['容量为 0', { used: 900, size: 0, observedAt: '2026-11-05T00:00:00.000Z' }],
  ])('%s 时不显示徽标也不报错', (_name, context) => {
    renderBadge(context);
    expect(screen.queryByTestId('context-badge')).toBeNull();
    expect(screen.getByRole('button').getAttribute('title')).not.toContain('上下文');
  });

  it('没有摘要时不显示徽标', () => {
    render(<SessionRow session={makeSession('idle')} active={false} onSelect={() => {}}/>);
    expect(screen.queryByTestId('context-badge')).toBeNull();
  });
});

describe('SessionRow 未读标记', () => {
  it('有未看结果时读屏能读到，没有时不出现', () => {
    const { rerender } = render(<SessionRow session={makeSession('completed')} active={false} onSelect={() => {}} unread/>);
    expect(screen.getByRole('button', { name: /有未看的结果/ })).toBeTruthy();
    rerender(<SessionRow session={makeSession('completed')} active={false} onSelect={() => {}}/>);
    expect(screen.queryByText('有未看的结果')).toBeNull();
  });
});


describe('SessionRow 需要处理标记', () => {
  beforeEach(() => { localStorage.clear(); resetUnreadResults(); });

  it('显示需要处理点，点击后清除当前状态指纹', async () => {
    const initial = makeSession('waiting_for_answer');
    observeResults([]);
    observeAttention([initial]);
    const changed = { ...initial, updatedAt: '2026-08-28T00:00:00.000Z' };
    observeAttention([changed]);
    const { rerender } = render(<SessionRow session={changed} active={false} needsHandlingUnread={isAttentionUnread(changed.id, changed)} onSelect={() => {}}/>);
    expect(screen.getByTestId('needs-handling-dot')).toBeTruthy();
    await screen.getByRole('button').click();
    expect(isAttentionUnread(changed.id, changed)).toBe(false);
    rerender(<SessionRow session={changed} active={false} needsHandlingUnread={isAttentionUnread(changed.id, changed)} onSelect={() => {}}/>);
    expect(screen.queryByTestId('needs-handling-dot')).toBeNull();
  });
});
