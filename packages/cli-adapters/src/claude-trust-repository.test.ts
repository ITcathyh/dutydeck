import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { prepareClaudeFamilyInput } from './adapters/claude-family.js';

// 版面取自 Claude Code 2.1.357 的真实画面，目录换成用例里真实建出来的仓库。
const fixture = (name: string) => readFileSync(new URL(`./fixtures/claude-trust/2.1.357-${name}.txt`, import.meta.url), 'utf8');
const shown = { repository: '/workspace/sample-repo', opened: '/workspace/sample-worktree' };
const rule = '─'.repeat(120);
const composer = ['▐▛███▛█   Claude Code v2.1.357', rule, '❯\u00a0', rule, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents'].join('\n');
const select = (screen: string) => screen.replace(' ❯ No, exit\n   Yes', '   No, exit\n ❯ Yes');
/** 放不下时和真实画面一样，每段从字符中间折行，行首画竖线。 */
const page = (repository: string, opened?: string) => {
  const rows = [repository, ...(opened ? [`Opened from ${opened}`] : [])];
  const body = rows.some(row => row.length > 118) ? rows.flatMap(row => row.match(/.{1,116}/g)!.map(part => ` │ ${part}`)) : rows.map(row => ` ${row}`);
  return fixture('repository-from-worktree').replace(` ${shown.repository}\n Opened from ${shown.opened}`, body.join('\n'));
};

let base: string, repo: string, worktree: string, submodule: string, longMain: string, longLinked: string, bareLinked: string;
const originalPath = process.env.PATH;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'claude-trust-')));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...args], { stdio: 'pipe' });
  const init = (path: string) => { mkdirSync(path, { recursive: true }); git(path, 'init', '-q'); git(path, 'commit', '-q', '--allow-empty', '-m', 'a'); return path; };
  repo = init(join(base, 'repo')); mkdirSync(join(repo, 'sub'));
  worktree = join(base, 'worktree'); git(repo, 'worktree', 'add', '-q', worktree); mkdirSync(join(worktree, 'deep'));
  const library = init(join(base, 'library'));
  git(repo, 'submodule', 'add', '-q', library, 'vendor/library'); submodule = join(repo, 'vendor/library'); mkdirSync(join(submodule, 'inner'));
  const long = join(base, 'a-repository-with-a-very-long-name-that-goes-past-the-right-edge/of-the-terminal/so-that-claude-has-to-wrap-it-somehow');
  longMain = init(join(long, 'main')); longLinked = join(long, 'linked'); git(longMain, 'worktree', 'add', '-q', longLinked);
  git(base, 'clone', '-q', '--bare', library, 'bare.git'); bareLinked = join(base, 'bare-linked'); git(join(base, 'bare.git'), 'worktree', 'add', '-q', bareLinked);
  symlinkSync(repo, join(base, 'repo-link')); symlinkSync(worktree, join(base, 'worktree-link'));
});
afterEach(() => { process.env.PATH = originalPath; });
afterAll(() => rmSync(base, { recursive: true, force: true }));

async function prepare(screen: string, cwd: string, permissionMode: 'ask' | 'approve-reads' | 'full-trust' = 'full-trust', afterDown?: string) {
  const keys: string[] = [];
  const backend = {
    screen, write: (data: string) => { keys.push(data); }, readScreen: () => backend.screen,
    sendSpecialKeys: (...sent: string[]) => { keys.push(...sent); backend.screen = sent[0] === 'Down' ? afterDown ?? select(backend.screen) : composer; },
  };
  const outcome = await prepareClaudeFamilyInput(backend, { sessionId: 'sid', cwd, permissionMode }).then(() => 'ready', error => String(error.message));
  return { keys, outcome };
}
const accepted = { keys: ['Down', 'Enter'], outcome: 'ready' };
const refused = { keys: [], outcome: 'Claude 停在目录信任页，要信任的是整个仓库，没能确认它就是本会话目录所属的仓库，这条消息没有执行。请打开终端核对页面上的目录，选择同意后重新发送；同一个仓库只需确认一次。' };

describe('Claude Code 2.1.357 repository trust page', () => {
  it('full-trust accepts the repository that Git resolves for the session folder', async () => {
    expect(await prepare(page(repo), join(repo, 'sub'))).toEqual(accepted);
    expect(await prepare(page(repo, worktree), worktree)).toEqual(accepted);
    expect(await prepare(page(repo, join(worktree, 'deep')), join(worktree, 'deep'))).toEqual(accepted);
    expect(await prepare(select(page(repo, worktree)), worktree)).toEqual({ keys: ['Enter'], outcome: 'ready' });
  });

  it('accepts a path wrapped over several rows only when every row adds up', async () => {
    const wrapped = page(longMain, longLinked);
    expect(wrapped).toContain(' │ ');
    expect(await prepare(wrapped, longLinked)).toEqual(accepted);
    expect(await prepare(page(`${longMain}x`, longLinked), longLinked)).toEqual(refused);
    expect(await prepare(page(longMain, `${longLinked}x`), longLinked)).toEqual(refused);
  });

  it('treats a submodule as its own repository, never as the one that contains it', async () => {
    expect(await prepare(page(submodule), join(submodule, 'inner'))).toEqual(accepted);
    expect(await prepare(page(repo), join(submodule, 'inner'))).toEqual(refused);
  });

  it('compares resolved paths when the session folder is reached through a link', async () => {
    expect(await prepare(page(repo), join(base, 'repo-link/sub'))).toEqual(accepted);
    expect(await prepare(page(repo, worktree), join(base, 'worktree-link'))).toEqual(accepted);
    expect(await prepare(page(join(base, 'repo-link')), join(repo, 'sub'))).toEqual(refused);
  });

  it('presses nothing when the page and Git disagree', async () => {
    for (const [screen, cwd] of [
      [page(base), join(repo, 'sub')], [page(join(repo, 'sub')), join(repo, 'sub')], [page(longMain), join(repo, 'sub')],
      [page(repo, repo), worktree], [page(repo, join(worktree, 'deep')), worktree], [page(repo), worktree],
      [page(repo, join(repo, 'sub')), join(repo, 'sub')], [page(worktree, worktree), worktree],
      [page(join(base, 'bare.git'), bareLinked), bareLinked], [page(base), base], [page(repo), join(base, 'missing')],
    ] as const) expect(await prepare(screen, cwd), `${cwd}\n${screen}`).toEqual(refused);
  });

  it('checks again when the page changes after Down, and does not confirm another repository', async () => {
    const own = fixture('folder').replace('/workspace/sample-project', repo);
    expect(await prepare(own, repo, 'full-trust', select(page(longMain, longLinked)))).toEqual({ ...refused, keys: ['Down'] });
    expect(await prepare(page(repo, worktree), worktree, 'full-trust', select(page(longMain, longLinked)))).toEqual({ ...refused, keys: ['Down'] });
  });

  it('presses nothing when Git cannot answer in time', async () => {
    const bin = join(base, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\ntrap "" TERM\nsleep 8\n'); chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${originalPath}`;
    const started = Date.now();
    expect(await prepare(page(repo), join(repo, 'sub'))).toEqual(refused);
    expect(Date.now() - started).toBeLessThan(7_500);
  }, 15_000);

  it('leaves the choice to a person outside full-trust and for a repository that includes the home folder', async () => {
    for (const mode of ['ask', 'approve-reads'] as const) {
      expect(await prepare(page(repo, worktree), worktree, mode)).toEqual({ keys: [], outcome: 'Claude 停在目录信任页，要信任的是整个仓库，不只是本会话的目录，这条消息没有执行。请打开终端核对页面上的目录，选择同意后重新发送；同一个仓库只需确认一次。' });
    }
    const home = page(repo, join(repo, 'sub')).replace('Trust this repository?', 'Trust this repository and your home folder?').replace('Yes, I trust this repository', 'Yes, I trust this repository and my home folder');
    for (const mode of ['ask', 'full-trust'] as const) for (const screen of [home, select(home)]) {
      expect(await prepare(screen, join(repo, 'sub'), mode)).toEqual({ keys: [], outcome: 'Claude 停在目录信任页，要信任的是整个仓库和你的家目录，Dutydeck 不会替你同意，这条消息没有执行。请打开终端核对页面上的目录，选择同意后重新发送；同一个仓库只需确认一次。' });
    }
  });
});
