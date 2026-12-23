import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { prepareClaudeFamilyInput } from './adapters/claude-family.js';
import type { PtyLike } from './types.js';

// Claude Code 2.1.357 在独立 tmux 里的真实画面（capture-pane 原样），只把路径换成占位值。
const page = (name: string) => readFileSync(new URL(`./fixtures/claude-trust/2.1.357-${name}.txt`, import.meta.url), 'utf8');
const cwd = '/workspace/sample-project';
const longCwd = '/workspace/samples/long/a-directory-with-a-very-long-name-that-goes-past-the-right-edge/of-the-terminal/so-that-claude-has-to-wrap-it-somehow/project';
const rule = '─'.repeat(120);
const composer = ['▐▛███▛█   Claude Code v2.1.357', rule, '❯\u00a0', rule, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents'].join('\n');
const select = (screen: string) => screen.replace(' ❯ No, exit\n   Yes', '   No, exit\n ❯ Yes');

async function prepare(screen: string, directory: string, permissionMode: 'ask' | 'approve-reads' | 'full-trust', onKey?: (backend: { screen: string }, key: string) => void) {
  vi.useFakeTimers();
  try {
    const keys: string[] = [];
    const backend = {
      screen, write: (data: string) => { keys.push(data); }, readScreen: () => backend.screen,
      sendSpecialKeys: (...sent: string[]) => {
        keys.push(...sent);
        if (onKey) onKey(backend, sent[0]!);
        else if (sent[0] === 'Down') backend.screen = select(backend.screen);
        else if (sent[0] === 'Enter') backend.screen = composer;
      },
    } satisfies PtyLike & { screen: string };
    let outcome = 'pending';
    prepareClaudeFamilyInput(backend, { sessionId: 'sid', cwd: directory, permissionMode }).then(() => { outcome = 'ready'; }, error => { outcome = String(error.message); });
    await vi.advanceTimersByTimeAsync(1_000);
    const early = outcome;
    await vi.advanceTimersByTimeAsync(30_000);
    return { keys, early, outcome };
  } finally { vi.useRealTimers(); }
}

describe('Claude Code 2.1.357 trust page', () => {
  it.each([
    ['one line', page('folder'), cwd],
    ['a wrapped path', page('folder-wrapped'), longCwd],
    ['a wrapped path without the box drawing', page('folder-wrapped').replace(/^─+$/m, '').replaceAll('│', ' '), longCwd],
    ['a 60-column terminal', page('folder-60-columns'), cwd],
  ])('full-trust picks Yes for its own folder and only then confirms (%s)', async (_label, screen, directory) => {
    expect(await prepare(screen, directory, 'full-trust')).toMatchObject({ early: 'ready', keys: ['Down', 'Enter'] });
  });

  it('confirms at once when Yes is already selected', async () => {
    expect(await prepare(page('folder-yes-selected'), cwd, 'full-trust')).toMatchObject({ early: 'ready', keys: ['Enter'] });
  });

  it.each(['ask', 'approve-reads'] as const)('%s leaves the choice to a person and says what to do', async mode => {
    for (const [screen, directory] of [[page('folder'), cwd], [page('folder-wrapped'), longCwd]] as const) {
      const result = await prepare(screen, directory, mode);
      expect(result.keys).toEqual([]);
      expect(result.early).toBe('Claude 正在确认此目录是否可信（目录信任页），这条消息没有执行。请通过终端确认目录，选择同意后重新发送。');
    }
  });

  it.each([
    ['a repository above the session folder', page('repository-from-subdirectory'), '/workspace/sample-repo/sub'],
    ['the main repository of a worktree', page('repository-from-worktree'), '/workspace/sample-worktree'],
    ['a repository that includes the home folder', page('repository-with-home'), '/home/user/sample-project'],
  ])('never confirms trust for %s, and says why', async (_label, screen, directory) => {
    for (const mode of ['full-trust', 'ask'] as const) for (const shown of [screen, select(screen)]) {
      const result = await prepare(shown, directory, mode);
      expect(result.keys).toEqual([]);
      expect(result.early).toBe('Claude 停在目录信任页，要信任的是整个仓库，不只是本会话的目录，Dutydeck 不会替你同意，这条消息没有执行。请打开终端核对仓库目录，选择同意后重新发送；同一个仓库只需确认一次。');
    }
  });

  it.each([
    ['another folder', page('folder').replace(cwd, '/workspace/secret-other')],
    ['a parent folder', page('folder').replace(cwd, '/workspace')],
    ['a row after the path', page('folder').replace(cwd, `${cwd}\n An earlier Yes doesn't cover it.`)],
    ['a row after the explanation', page('folder').replace('permissions\n', 'permissions\n Yes lets it pre-approve tools, add folders and run header commands.\n')],
    ['another refusal choice', page('folder').replace('No, exit', 'No, continue without its permissions')],
    ['another approval choice', page('folder').replace('Yes, I trust this folder', 'Yes, I trust this folder and its repository')],
    ['both choices marked', page('folder').replace('   Yes, I', ' ❯ Yes, I')],
    ['neither choice marked', page('folder').replace('❯', ' ')],
    ['a missing footer', page('folder').replace('enter to confirm · esc to cancel', '')],
    ['content below the footer', `${page('folder')}\nmore output`],
    ['content above the title', `quoted page\n${page('folder')}`],
    ['another question', page('folder').replace('Trust this folder?', 'Trust this plugin directory?')],
  ])('presses nothing on an unverified page with %s and names it as the trust page', async (_label, screen) => {
    const result = await prepare(screen, cwd, 'full-trust');
    expect(result).toMatchObject({ keys: [], early: 'pending' });
    expect(result.outcome).toBe('Claude 启动尚未就绪（最后屏幕：目录信任页未能核对），请打开终端处理启动确认后再发送任务。');
  });

  it('does not press Enter when the page changes to a wider scope after Down', async () => {
    const result = await prepare(page('folder'), cwd, 'full-trust', backend => { backend.screen = select(page('repository-from-worktree')); });
    expect(result.keys).toEqual(['Down']);
    expect(result.early).toContain('要信任的是整个仓库');
  });
});
