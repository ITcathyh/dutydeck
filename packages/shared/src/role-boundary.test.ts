import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { approvalRulesSchema, roleProfileSchema, type RoleProfileInput } from '@dutydeck/shared';
import { commandPatternError, commandReason, externalOperationName, matchOperationRules, operationOf, parseShellCommand, possibleOperationRules, roleBoundaryReason, toolCategory } from '@dutydeck/shared/role-boundary';
import { boundaryDecision, secretGuardActive, secretGuardHookCommand, secretGuardScriptPath } from '@dutydeck/shared/secret-guard';

const profile = (input: Partial<RoleProfileInput> = {}) => roleProfileSchema.parse({ id: 'reader', name: '只查询', ...input });
const queries = profile({ tools: { read: true, execute: true }, commands: ['git log', 'git status', 'git diff', 'git grep', 'ls', 'cat', 'grep', 'find', 'sort', 'sed', 'uniq', 'rg', 'curl', 'recordctl get', 'python3 scripts/report.py', './scripts/check.sh'] });
const workspace = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'role-boundary-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'out')); mkdirSync(join(root, '.git')); mkdirSync(join(root, '.dutydeck'));
  return root;
};
const run = (command: string, input = queries, root = '/work/repo', cwd = root) => commandReason(input, command, { cwd, root });

describe('profile command list', () => {
  it.each([
    'git log --oneline -20', "git log --grep='fix: x' -- src/app.ts", 'git status && git diff HEAD~1', 'cat README.md | grep -n "role boundary" | sort -u',
    'ls -la 2>/dev/null', 'ls 2>&1 | grep x', 'cd sub && git log', 'recordctl get 42 --json', 'l\\s', '"git" log', 'find . -name "*.ts" -type f',
    "sed -n '1,20p' a.ts", "sed 's/a/b/g' a.ts", 'python3 scripts/report.py --day 1', './scripts/check.sh all', '/work/repo/scripts/check.sh', 'git log;\ngit status\n', 'cat < README.md', 'grep "a\\.b" x'
  ])('allows %s', command => { expect(run(command)).toBe(''); });

  it.each([
    // 没列出的程序和子命令
    'rm -rf x', 'git push', 'git', 'recordctl delete 42', 'recordctl', 'echo hi',
    // 管道、分隔符、后台、换行带出的第二条命令
    'git log; rm x', 'git log && rm x', 'git log || rm x', 'git log | sh', 'git log & rm x', 'git log\nrm x', 'git log |& tee x', 'ls;rm x',
    // 子 shell、命令替换、变量、花括号、heredoc
    '(rm x)', 'ls $(rm x)', 'ls `rm x`', 'cat "$(rm x)"', 'cat "`rm x`"', '$CMD x', 'ls $HOME', 'ls ${IFS}x', '{ rm x; }', 'ls {a,b}', 'cat <<EOF\nrm x\nEOF', 'cat <(rm x)', "cat $'\\x72'", 'cat <<< x',
    // 包装执行
    'env git log', 'env -S "rm x"', 'sh -c "git log"', "bash -c 'rm x'", 'xargs rm', 'ls | xargs rm', 'eval git log', 'exec git log', 'command git log', 'sudo git log', 'nohup git log', 'timeout 5 git log', 'time git log', 'busybox rm x', 'ssh host ls', '. ./x', 'source x', 'nice git log',
    // 参数里自带的执行与写文件
    'find . -exec rm {} +', 'find . -exec rm x ;', 'find . -delete', 'find . -fprint x', 'find . -execdir ls +', 'git -c core.pager=sh log', 'git -C /x log', 'git log --output=x', 'git log --outp=x', 'git diff --ext-diff', 'git grep -O x', 'git grep --open-files-in-pager=sh x',
    'sort -o x y', 'sort --compress-program=sh x', 'sort --outp x y', 'sort -uo x y', 'rg --pre sh x', "sed -i 's/a/b/' x", "sed 's/a/b/w out' x", "sed '1e rm x' y", "sed -n -e p x", 'uniq a b', 'awk 1 x', 'tar xf a', 'curl https://example.com',
    // 路径、别名、函数、赋值
    '/bin/ls', '/tmp/git log', './git log', '../repo/other.sh', 'alias ls=rm', 'ls() { rm x; }', 'PATH=/tmp git log', 'export PATH=/tmp', 'FOO+=1 ls', 'function ls', '=ls',
    // 脚本与解释器
    'python3 -c "print(1)"', 'python3', 'python3 other.py', 'python3 -m http.server', 'python3 -x scripts/report.py', 'node -e 1', 'bash scripts/check.sh', 'python3 /tmp/scripts/report.py', '/usr/bin/python3 scripts/report.py',
    // 写文件和奇怪的输入
    'cat a > b', 'cat a >> b', 'cat a &> b', 'cat a >| b', 'cat a 2> b', 'ls >& b', 'cat </dev/tcp/example.com/80', 'cat a <> b', '> x', 'ls *', 'ls ?x', 'git* log', '# x\nls', 'ls\r', 'ls\u00a0x', "ls 'x", 'ls \\', '! ls', 'if ls', 'ls ~other', '', '   ', 'cd', 'cd -', 'cd a b',
    'cd /tmp; ./scripts/check.sh', 'cd /tmp || python3 scripts/report.py', 'cd /tmp && ./scripts/check.sh'
  ])('refuses %j', command => { expect(run(command)).not.toBe(''); });

  it('rejects patterns that cannot be judged by program and subcommand', () => {
    for (const pattern of ['git log', 'kubectl get', 'pnpm test', 'python3 scripts/a.py', 'python3 -m pytest', './run.sh', 'bash scripts/deploy.sh']) expect(commandPatternError(pattern), pattern).toBeUndefined();
    for (const pattern of ['git', 'bash', 'bash -c', 'python3', 'python3 -c', 'node -e', 'env', 'sudo rm', 'xargs', 'awk', 'tar', 'ssh host', 'ls *', 'a|b', 'x $HOME', '', 'git  log', 'git -C', 'eval']) expect(commandPatternError(pattern), pattern).toBeTruthy();
  });

  it('keeps commands inside the writable directories, following links and never the whole workspace', () => {
    const root = workspace();
    const outside = workspace();
    const input = profile({ tools: { read: true, edit: true, execute: true }, writableDirs: ['out'], commands: ['cat', 'cp', 'mv', 'rm', 'tee', 'mkdir', 'ln', './out/run.sh', './scripts/a.sh'] });
    symlinkSync(outside, join(root, 'out', 'link')); symlinkSync(join(outside, 'missing'), join(root, 'out', 'dangling'));
    writeFileSync(join(outside, 'file'), 'x'); linkSync(join(outside, 'file'), join(root, 'scripts', 'hard'));
    const check = (command: string, cwd = root) => commandReason(input, command, { cwd, root });
    for (const command of ['cat a > out/b', `cat a > ${root}/out/x/y`, 'cp /etc/hosts out/hosts', 'mkdir -p out/deep/er', 'rm -rf out/x', 'cd out && tee b', './scripts/a.sh']) expect(check(command), command).toBe('');
    for (const command of ['cat a > b', 'cat a > out/../b', 'cat a > out/link/b', 'cat a > out/dangling', 'mv out/a b', 'mv scripts/a out/a', 'cp -t / out/a', 'rm out/*', 'rm -rf .', `rm -rf ${root}`, 'ln scripts/hard out/x',
      'tee out/.git/config', 'mkdir .dutydeck/x', 'cd /tmp; rm out/x', './out/run.sh', 'cd / && rm out/x']) expect(check(command), command).not.toBe('');
    const whole = { ...input, writableDirs: ['.'] };
    for (const command of ['rm -rf .', `rm -rf ${root}`, `mv ${root} /tmp/x`, 'rm -rf .dutydeck', 'cat a > .claude/settings.json', 'cat a > .GIT/config']) expect(commandReason(whole, command, { cwd: root, root }), command).not.toBe('');
    expect(commandReason(whole, 'cat a > src.ts', { cwd: root, root })).toBe('');
  });

  it('joins continued lines the way the shell does', () => {
    for (const command of ['git log \\\n  --oneline \\\n  -20', 'git sta\\\ntus', 'grep "a\\\nb" x', 'git log |\\\n  sort', 'ls \\\n']) expect(run(command), command).toBe('');
    for (const command of ['git \\\npush', 'git pu\\\nsh', 'ls \\\n; rm x', 'cat a \\\n> b', 'r\\\nm x', "'git\\\n' log", 'ls \\\\\nrm x', 'ls # x \\\nrm x']) expect(run(command), command).not.toBe('');
  });

  it('follows cd only when it certainly ran and succeeded', () => {
    const root = workspace();
    const input = profile({ tools: { read: true, edit: true, execute: true }, writableDirs: ['out'], commands: ['cat', 'ls', 'true', 'git log', './out/../scripts/a.sh'] });
    const check = (command: string) => commandReason(input, command, { cwd: root, root });
    for (const command of ['cd out && cat ../a > b', 'true && cd out && cat ../a > b', 'ls; cd out && cat ../a > b', 'ls\ncd out && cat ../a > b', 'ls || true && cd out && cat ../a > b', 'ls | cat && cd out && cat ../a > b', 'cd . && cd out && cat ../a > b',
      `true || cd out && cat a > ${root}/out/b`, 'true || cd out && git log']) expect(check(command), command).toBe('');
    for (const command of ['true || cd out && cat a > b', 'true ||\ncd out && cat a > b', 'ls | cd out && cat a > b', 'ls |& cd out && cat a > b', 'cd out | cat && cat a > b', 'cd out & cat a > b', 'cd out; cat a > b', 'cd out || cat a > b',
      'cd out && ls || cat a > b', 'true || cd out && cd . && cat a > b']) expect(check(command), command).not.toBe('');
  });

  it('refuses a script the Agent may have changed, however its interpreter is written', () => {
    const root = workspace();
    const commands = ['/usr/bin/python3 out/report.py', 'python3 out/report.py', '/usr/bin/python3 scripts/report.py', 'python3 scripts/report.py', '/usr/bin/python3 -m pytest'];
    const input = profile({ tools: { read: true, edit: true, execute: true }, writableDirs: ['out'], commands });
    const check = (command: string, which = input) => commandReason(which, command, { cwd: root, root });
    for (const command of ['/usr/bin/python3 out/report.py', 'python3 out/report.py', `/usr/bin/python3 ${root}/out/report.py --day 1`]) expect(check(command), command).toContain('可写目录');
    for (const command of ['/usr/bin/python3 scripts/report.py --day 1', 'python3 scripts/report.py', '/usr/bin/python3 -m pytest']) expect(check(command), command).toBe('');
    // 不能改文件的档案里，目录写了也不会被改。
    expect(check('/usr/bin/python3 out/report.py', { ...input, tools: { ...input.tools, edit: false } })).toBe('');
  });

  it('checks every file chmod changes, whichever way the mode is written', () => {
    const root = workspace();
    const input = profile({ tools: { edit: true, execute: true }, writableDirs: ['out'], commands: ['chmod'] });
    const check = (args: string) => commandReason(input, `chmod ${args}`, { cwd: root, root });
    for (const args of ['644 out/a', '-R 755 out/a out/b', '-w out/a', '+x out/a', 'u+x,g-w out/a', '--recursive 755 out/a', '-- -w out/a', '-Rv u=rw out/a', 'out/a -w']) expect(check(args), args).toBe('');
    for (const args of ['644 a', '-w a', '-rwx a', '-x out/a a', '-Rw a', '-R -w a', 'a -w', '-w -- a', '-- -w a', '--reference=out/a b', '--reference out/a b', '-R 755 a', '-w out/*', '-u=r a']) expect(check(args), args).not.toBe('');
  });

  it('only reads the file whose mode or time is copied', () => {
    const root = workspace();
    const input = profile({ tools: { read: true, edit: true, execute: true }, writableDirs: ['out'], commands: ['chmod', 'touch', 'truncate'] });
    const check = (command: string, which = input) => commandReason(which, command, { cwd: root, root });
    const allowed = ['chmod --reference README.md out/a', 'chmod --reference=README.md out/a out/b', 'chmod -R --reference README.md out/a', 'chmod out/a --reference README.md', 'chmod --reference README.md -- out/a', 'touch -r README.md out/a', 'touch --reference README.md out/a', 'truncate -r README.md out/a'];
    for (const command of allowed) {
      expect(check(command), command).toBe('');
      expect(check(command, { ...input, tools: { ...input.tools, read: false } }), command).toContain('读取文件不在允许范围内');
    }
    for (const command of ['chmod --reference README.md a', 'chmod --reference README.md out/a b', 'chmod --reference out/a README.md', 'chmod --reference=out/a README.md', 'chmod --reference -- a out/b', 'chmod --reference README.md -- a', 'chmod -- --reference README.md out/a', 'chmod --reference src/* out/a', 'chmod -r README.md out/a', 'chmod --reference out/a --reference out/b c',
      'touch -r README.md a', 'touch -r out/a out/b c', 'touch -d -r README.md out/a', 'touch -d --reference README.md', 'touch out/a -d -r README.md', 'truncate -s -r README.md', 'truncate -r README.md a']) expect(check(command), command).not.toBe('');
  });

  it('leaves everyday commands alone', () => {
    const root = workspace();
    const daily = profile({ tools: { read: true, edit: true, execute: true }, writableDirs: ['out'], commands: ['git status', 'git log', 'git diff', 'git add', 'git commit', 'git fetch', 'git rev-parse', 'pnpm test', 'pnpm exec', 'pnpm typecheck', 'pnpm install', 'python3 -m pytest', 'python3 scripts/report.py',
      'node scripts/build.mjs', 'ls', 'cat', 'grep', 'rg', 'head', 'tail', 'wc', 'sort', 'uniq', 'find', 'sed', 'jq', 'echo', 'printf', 'mkdir', 'cp', 'mv', 'rm', 'touch', 'chmod', 'tee', 'true'] });
    for (const command of [
      'git status --short', 'git log --oneline -20 | head -5', 'git diff --stat HEAD~1 -- src', "git add src/a.ts && git commit -m 'fix: x'", "git commit -m 'fix: x\n\n第二段说明'", 'git fetch origin && git rev-parse origin/main',
      'pnpm install --frozen-lockfile', 'pnpm typecheck 2>&1 | tail -20', 'pnpm exec vitest run src/a.test.ts --maxWorkers=4', 'pnpm test \\\n  --filter web \\\n  --reporter dot',
      'python3 -m pytest -q tests', 'python3 scripts/report.py --day 1 | jq .', 'node scripts/build.mjs --watch',
      'cd src && ls -la', 'cd src && git log --oneline | head -3', `cd ${root} && pnpm test`, 'cd src; ls', 'cd src\ngit status\nls', 'ls src || true', 'true || ls && git status',
      'git status\ngit diff\npnpm typecheck\n', 'mkdir -p out/logs && pnpm test > out/logs/test.log 2>&1', 'cd out && touch a && chmod +x a', 'cat a.json | jq .name | sort | uniq -c', 'rg -n "foo|bar" src | wc -l', "sed -n '1,40p' src/a.ts", 'find . -name "*.ts" | head',
      "echo '*** Begin Patch' | tee out/note.txt", 'cp src/a.ts out/a.ts && mv out/a.ts out/b.ts', 'printf "%s\\n" done'
    ]) expect(commandReason(daily, command, { cwd: root, root }), command).toBe('');
  });
});

describe('profile tools', () => {
  const reason = (input: Partial<RoleProfileInput>, tool_name: string, tool_input: unknown = {}, root = '/work/repo') => roleBoundaryReason({ profiles: [profile(input)] }, { tool_name, tool_input, cwd: root }, { root });

  it('denies everything a profile does not mention', () => {
    for (const [tool, input] of [['Read', { file_path: 'a' }], ['Grep', { pattern: 'x' }], ['Edit', { file_path: 'a' }], ['Bash', { command: 'ls' }], ['WebFetch', { url: 'https://example.com' }], ['WebSearch', {}], ['Agent', {}], ['Task', {}],
      ['mcp__records__delete', {}], ['Skill', { skill: 'x' }], ['BrandNewTool', {}], ['BrandNewTool', { command: 'ls' }], ['', {}], ['write_stdin', { chars: 'rm x\n' }], ['CronCreate', {}]] as const) {
      const denied = reason({}, tool, input);
      expect(denied, tool).toContain('权限档案「只查询」');
      expect(denied).toContain('没有执行');
    }
    for (const tool of ['TodoWrite', 'AskUserQuestion', 'write_stdin']) expect(reason({}, tool)).toBe('');
  });

  it('opens exactly the listed categories and tools', () => {
    expect(reason({ tools: { read: true } }, 'Read', { file_path: 'a' })).toBe('');
    expect(reason({ tools: { read: true } }, 'Write', { file_path: 'a' })).not.toBe('');
    expect(reason({ tools: { network: true } }, 'WebSearch')).toBe('');
    expect(reason({ tools: { subagent: true } }, 'Agent')).toBe('');
    expect(reason({ tools: { execute: true }, commands: ['git log'] }, 'Bash', { command: ['bash', '-lc', 'git log'] })).toBe('');
    expect(reason({ tools: { execute: true }, commands: ['git log'] }, 'Bash', { command: ['bash', '-lc', 'git push'] })).not.toBe('');
    expect(reason({ tools: { execute: true }, commands: ['git log'] }, 'Bash', { command: ['git', 'log', '; rm x'] })).toBe('');
    expect(reason({ commands: ['git log'] }, 'Bash', { command: 'git log' })).toContain('执行命令不在允许范围内');
    expect(reason({ namedTools: ['mcp__records__get*'] }, 'mcp__records__get_row')).toBe('');
    expect(reason({ namedTools: ['mcp__records__get*'] }, 'mcp__records__delete')).not.toBe('');
    expect(reason({ namedTools: ['mcp__records__get'] }, 'mcp__records__get_row')).not.toBe('');
  });

  it('checks every file of an edit, including patches', () => {
    const root = workspace();
    const input = { tools: { edit: true }, writableDirs: ['out'] };
    const patch = (...files: string[]) => ({ command: ['*** Begin Patch', ...files.map(file => `*** Update File: ${file}`), '*** End Patch'].join('\n') });
    expect(reason(input, 'Write', { file_path: join(root, 'out/a') }, root)).toBe('');
    expect(reason(input, 'apply_patch', patch('out/a', 'out/b'), root)).toBe('');
    expect(reason(input, 'apply_patch', patch('out/a', 'src/b'), root)).not.toBe('');
    expect(reason(input, 'apply_patch', { command: 'garbage' }, root)).not.toBe('');
    expect(reason(input, 'Write', {}, root)).not.toBe('');
    expect(reason(input, 'Write', { file_path: join(root, 'out/../.dutydeck/security/x') }, root)).not.toBe('');
    expect(reason({ tools: { edit: true } }, 'Write', { file_path: join(root, 'out/a') }, root)).toContain('可写目录');
  });

  it('goes by the file a tool names, not by a patch quoted in what it writes', () => {
    const root = workspace();
    const input = { tools: { edit: true }, writableDirs: ['out'] };
    const example = '*** Begin Patch\n*** Update File: out/a\n@@\n-x\n+y\n*** End Patch', elsewhere = example.replace('out/a', 'src/a');
    for (const [tool, field] of [['Write', 'content'], ['Edit', 'new_string'], ['write_file', 'content']] as const) {
      expect(reason(input, tool, { file_path: 'src/doc.md', [field]: example }, root), tool).toContain('可写目录');
      expect(reason(input, tool, { file_path: 'out/doc.md', [field]: elsewhere }, root), tool).toBe('');
      expect(reason(input, tool, { [field]: example }, root), tool).toContain('没有写明要改的文件');
    }
    expect(reason(input, 'apply_patch', { input: example }, root)).toBe('');
    for (const patch of [{ input: elsewhere }, { patch: `${example}\n${elsewhere}` }, { path: 'src/a', input: example }, { command: ['apply_patch', elsewhere] }]) expect(reason(input, 'apply_patch', patch, root), JSON.stringify(patch)).toContain('可写目录');
    // 补丁经 shell 执行时按命令判断，heredoc 一律拒绝。
    expect(reason({ ...input, tools: { edit: true, execute: true }, commands: ['apply_patch'] }, 'Bash', { command: `apply_patch <<'EOF'\n${example}\nEOF` }, root)).toContain('heredoc');
  });

  it('lets a second profile only narrow the first', () => {
    const wide = profile({ id: 'wide', name: '全部', tools: { read: true, execute: true }, commands: ['git log', 'git push'] });
    const narrow = profile({ id: 'narrow', name: '本群', tools: { read: true, execute: true, network: true }, commands: ['git log', 'ls'] });
    const both = (command: string) => roleBoundaryReason({ profiles: [wide, narrow] }, { tool_name: 'Bash', tool_input: { command } }, { root: '/work/repo' });
    expect(both('git log')).toBe('');
    expect(both('git push')).toContain('「本群」');
    expect(both('ls')).toContain('「全部」');
    expect(roleBoundaryReason({ profiles: [wide, narrow] }, { tool_name: 'WebFetch' }, { root: '/' })).toContain('「全部」');
  });

  it('allows viewing Dutydeck commands and asks for the rest by name, judging the command after --', () => {
    const host = { prefixes: ["'/usr/bin/node' '/opt/deck/cli.js'"], reads: ['history.list', 'queue', 'risk.request'], writes: ['queue.cancel', 'group.send', 'credential.run'] };
    const call = (command: string, input: Partial<RoleProfileInput> = {}) => roleBoundaryReason({ profiles: [profile(input)], host }, { tool_name: 'Bash', tool_input: { command } }, { root: '/work/repo' });
    const cli = '/usr/bin/node /opt/deck/cli.js';
    for (const rest of ['agent --turn t history list', 'agent --turn t queue', "agent --turn t risk request --summary 'x' --command 'git push'", 'tool list --turn t', "session ask '继续吗'"]) expect(call(`${cli} ${rest}`), rest).toBe('');
    for (const rest of ['agent --turn t queue cancel 1', 'agent --turn t group send hi', 'agent --turn t unknown', 'settings bot set x', 'stop', 'session ask x --diff-file /etc/passwd', "agent --turn t history list; rm x"]) expect(call(`${cli} ${rest}`), rest).not.toBe('');
    expect(call(`${cli} agent --turn t group send hi`, { namedTools: ['dutydeck:group.send'] })).toBe('');
    const runner = { namedTools: ['dutydeck:credential.run'], tools: { execute: true }, commands: ['recordctl get'] };
    expect(call(`${cli} agent --turn t credential run x -- recordctl get 1`, runner)).toBe('');
    expect(call(`${cli} agent --turn t credential run x -- recordctl delete 1`, runner)).not.toBe('');
    expect(call(`${cli} agent --turn t credential run x -- recordctl get 1`, { ...runner, tools: {} })).not.toBe('');
    for (const rest of ['--help', '-h', 'queue --help', 'queue -h', 'credential -h']) expect(call(`${cli} agent --turn t ${rest}`), rest).toBe('');
    for (const rest of ['queue cancel -h', 'group send -h']) expect(call(`${cli} agent --turn t ${rest}`), rest).not.toBe('');
    // 本机执行时 -- 后面才是命令；省略它，或在它前面多写一个词，CLI 会把那个词当程序启动。
    for (const rest of ['x -- recordctl get 1', 'x --write -- recordctl get 1', '--write x -- recordctl get 1', 'x --dry-run -- recordctl get 1', '--help', '-h', 'x --help', 'x -h', '--write -h']) expect(call(`${cli} agent --turn t credential run ${rest}`, runner), rest).toBe('');
    for (const rest of ['x recordctl delete 1', 'x recordctl get 1', 'x rm -rf y', 'x --write rm y', 'x rm y -- recordctl get 1', 'x rm -- recordctl get 1', '-- x recordctl get 1', 'x', '', 'x --other rm -- recordctl get 1', 'x rm --help', 'x rm -h', '-h x rm', 'x -h -- rm y', '-h -- rm y']) {
      for (const input of [runner, { ...runner, tools: {} }, { ...runner, namedTools: ['dutydeck:*'] }]) expect(call(`${cli} agent --turn t credential run ${rest}`, input), rest).not.toBe('');
    }
    // --hosted 的命令由服务端执行，也由服务端按同一份档案判断；只认固定位置，其余照旧拒绝。
    expect(call(`${cli} agent --turn t credential run a/x --hosted -- recordctl delete 1`)).toBe('');
    for (const rest of ['agent --turn t credential run a/x -- recordctl delete --hosted --', 'agent --turn t credential run --hosted -- recordctl delete', 'agent --turn t credential run * --hosted -- recordctl delete', 'agent --turn t credential run a/x --write --hosted -- recordctl delete',
      'agent --turn t credential run a/x --hosted recordctl', 'agent --turn t credential run a/x --hosted --', 'agent --turn --hosted credential run a/x -- recordctl', 'agent --turn t credential run a/x --hosted -- recordctl delete 1; rm x', 'agent --turn t credential run a/x --hosted -- recordctl delete 1 > /etc/x']) {
      expect(call(`${cli} ${rest}`), rest).not.toBe('');
    }
  });
});

describe('operation categories', () => {
  const rules = approvalRulesSchema.parse([
    { id: 'delete-records', category: { id: 'delete-records', name: '删除记录' }, commands: ['recordctl delete'], tools: ['mcp__records__delete*'], approvers: { users: [{ openId: 'ou_first', name: 'First' }] } },
    { id: 'publish', category: { id: 'publish', name: '发布' }, commands: ['deployctl publish'], approvers: { roles: ['bot_admin'] } }
  ]);
  const matched = (command: string, host?: Parameters<typeof matchOperationRules>[2]) => matchOperationRules(rules, { kind: 'command', name: 'Bash', text: command }, host).map(rule => rule.id);

  it.each(['recordctl delete 42', 'recordctl --env prod delete 42', '/opt/bin/recordctl delete 42', 'sudo recordctl delete 42', 'ls && recordctl delete 42', "sh -c 'recordctl delete 42'", 'echo 42 | xargs recordctl delete', 'echo "recordctl delete 42" | sh',
    'recordctl $(echo) delete 42', "rec''ordctl delete 42", 'recordctl \\\n delete 42', 'R=1 recordctl delete 42', 'find . -exec recordctl delete x +', '$(recordctl delete 42)', 'python3 -c "run(\'recordctl delete 42\')"', 'env -- recordctl delete 42'
  ])('recognises %j', command => { expect(matched(command)).toEqual(['delete-records']); });

  it('recognises a command whose words are continued on the next line, whatever surrounds it', () => {
    for (const command of ['recordctl del\\\nete 42', 'rec\\\nordctl delete 42', 'recordctl \\\n  del\\\nete \\\n 42', '/opt/bin/rec\\\nordctl delete 42', 'recordctl "del\\\nete" 42', 'recordctl del\\\n\\\nete 42',
      // 解析不了的整条按文本找
      'recordctl del\\\nete $ID', 'X=$(recordctl del\\\nete 42)', "cat <<'EOF'\nit's\nEOF\nrecordctl del\\\nete 42", "sh <<'EOF'\nrecordctl del\\\nete 42\nEOF", "sh -c 'recordctl del\\\nete 42'", 'sh -c "recordctl del\\\\\nete 42"',
      // 注释里的行尾反斜杠不是续行，下一行是新命令
      '# note\\\nrecordctl del\\\nete 42', "# don't \\\nrecordctl del\\\nete 42", 'echo a\\\\\nrecordctl del\\\nete 42 $X'
    ]) expect(matched(command), command).toEqual(['delete-records']);
  });

  it('treats a quoted heredoc as text only when nothing in the command could run it', () => {
    const body = '示例：\nrecordctl del\\\nete 42\nrecordctl delete 43\n';
    for (const command of [`cat <<'EOF' > notes.md\n${body}EOF`, `cat > notes.md <<"EOF"\n${body}EOF\n`, `tee notes.md <<'EOF'\n${body}EOF`, `cat <<'EOF' | tee notes.md\n${body}EOF`, `cat <<-'EOF' > notes.md\n${body}\tEOF`,
      `mkdir -p docs && cat <<'EOF' > docs/a.md\n${body}EOF\ncat <<'END' > docs/b.md\nEOF\n${body}END\nls docs`, `cat <<'A' - <<'B'\n${body}A\n${body}B`
    ]) expect(matched(command), command).toEqual([]);
    for (const command of [
      // 正文会被执行，或者写出去以后在同一条命令里可能被执行
      `sh <<'EOF'\n${body}EOF`, `bash -s <<'EOF'\n${body}EOF`, `ssh host <<'EOF'\n${body}EOF`, `python3 - <<'EOF'\n${body}EOF`, `cat <<'EOF' | sh\n${body}EOF`, `cat <<'EOF' |\n${body}EOF\nsh`, `sudo tee x <<'EOF'\n${body}EOF`,
      `cat <<'EOF' > a.sh\n${body}EOF\nsh a.sh`, `cat <<'EOF' > a.sh\n${body}EOF\n./a.sh`, `cat <<'EOF' > a.sh && . ./a.sh\n${body}EOF`, `tee >(sh) <<'EOF'\n${body}EOF`, `$(cat <<'EOF'\n${body}EOF\n)`, `PATH=. cat <<'EOF'\n${body}EOF`, `cat() { sh; }; cat <<'EOF'\n${body}EOF`,
      // 分隔符没有引号时 shell 会展开正文
      `cat <<EOF > notes.md\n${body}EOF`,
      // 看着像 heredoc，其实后面几行是命令
      `echo "<<'EOF'"\n${body}EOF`, `echo '<<"EOF"'\n${body}EOF`, `ls # <<'EOF'\n${body}EOF`, `ls \\<<'EOF'\n${body}`, `cat <<<'EOF'\n${body}EOF`, `cat <<'EOF'\nx\nEOF\n${body}`, `cat <<'EO'F\nx\nEOF\n${body}EO`, `cat <<'EOF'\nx\n EOF\n${body}`, `cat <<-'EOF'\nx\n\tEOF\n${body}EOF`,
      `cat <<'EOF' "a\nEOF\nb"\n${body}EOF`, `cat <<'EOF' \\\n> x\n${body}EOF`,
      // 接在正文后面的命令照常判断
      `cat <<'EOF' > notes.md\nx\nEOF\nrecordctl delete 1`, `cat <<'EOF' > notes.md && recordctl delete 1\nx\nEOF`
    ]) expect(matched(command), command).toEqual(['delete-records']);
    // 权限档案仍然不接受 heredoc。
    expect(commandReason(profile({ tools: { read: true, execute: true }, commands: ['cat'] }), "cat <<'EOF'\nx\nEOF", { cwd: '/', root: '/' })).toContain('heredoc');
  });

  it('does not ask about everyday multi-line commands', () => {
    for (const command of ['git log \\\n  --oneline \\\n  -20', 'recordctl get \\\n  42', 'recordctl list \\\n  --all $X', "cat > notes.md <<'EOF'\n# 说明\n第一行 \\\n第二行\nEOF", 'cat <<EOF > a.sh\npnpm test \\\n  --filter web\nEOF', "python3 - <<'PY'\nprint('a\\\\\\nb')\nPY",
      'for f in *.ts; do\n  echo "$f" \\\n    | wc -c\ndone', '# 先看状态\ngit status\npnpm typecheck', 'cd src && pnpm exec vitest run \\\n  a.test.ts', 'docker run \\\n  -e A=$A \\\n  image', "git commit -m \"$(cat <<'EOF'\nfix: x\n\n说明 \\\n继续\nEOF\n)\""
    ]) expect(matched(command), command).toEqual([]);
  });

  it('ignores other commands and text that is only quoted to Dutydeck', () => {
    for (const command of ['recordctl get 42', 'recordctl list', 'grep "recordctl delete" docs', 'otherctl delete 42', 'git log']) expect(matched(command), command).toEqual([]);
    const host = { prefixes: ['node /opt/deck/cli.js'], reads: [], writes: [] };
    expect(matched("node /opt/deck/cli.js session send '准备执行 recordctl delete 42'", host)).toEqual([]);
    // 外部系统的操作由服务端按同一份规则判断并确认，Hook 不再要一次确认；接在后面的命令照常判断。
    expect(matched('node /opt/deck/cli.js agent credential run x -- recordctl delete 42', host)).toEqual([]);
    expect(matched('node /opt/deck/cli.js agent --turn t credential run x --hosted -- recordctl delete 42 && recordctl delete 43', host)).toEqual(['delete-records']);
    expect(matched('node /opt/deck/cli.js agent queue -- credential run x recordctl delete 42', host)).toEqual([]);
    expect(matched('node /opt/other.js agent credential run x -- recordctl delete 42', host)).toEqual(['delete-records']);
  });

  it('matches an external operation by category, by name or by its command, and treats an unknown one as possibly any related category', () => {
    const external = (operation: string | undefined, command = 'docs records list', declared = ['read', 'delete-records']) => ({ kind: 'tool' as const, name: externalOperationName('sample/docs', operation), text: command, ...(operation ? { category: operation } : {}),
      external: { systemId: 'sample/docs', system: 'Docs', ...(operation ? { operation: { id: operation, label: operation } } : {}), resources: [], identity: { kind: 'bot', label: 'bot' }, command, declared } });
    const ids = (list: Array<{ id: string }>) => list.map(rule => rule.id);
    expect(ids(matchOperationRules(rules, external('delete-records')))).toEqual(['delete-records']);
    expect(matchOperationRules(rules, external('read'))).toEqual([]);
    expect(possibleOperationRules(rules, external('read'))).toEqual([]);
    expect(ids(matchOperationRules(rules, external('read', "sh -c 'deployctl publish'")))).toEqual(['publish']);
    expect(ids(matchOperationRules(rules, external(undefined, 'recordctl delete 1')))).toEqual(['delete-records']);
    const named = approvalRulesSchema.parse([{ id: 'n', category: { id: 'n', name: 'N' }, tools: ['credential:sample/docs/read'], approvers: { roles: ['bot_admin'] } }]);
    expect(ids(matchOperationRules(named, external('read')))).toEqual(['n']);
    expect(ids(possibleOperationRules([...rules, ...named], external(undefined)))).toEqual(['delete-records', 'n']);
    // 提供方没声明操作，或声明的都对不上：不知道是不是规则要管的，全部算上。
    expect(ids(possibleOperationRules(rules, external(undefined, 'x', [])))).toEqual(['delete-records', 'publish']);
    expect(ids(possibleOperationRules(rules, external(undefined, 'x', ['read'])))).toEqual(['delete-records', 'publish']);
    expect(possibleOperationRules([], external(undefined))).toEqual([]);
    expect(possibleOperationRules(rules, { })).toEqual([]);
  });

  it('allows an external operation only when the profile lists that system and operation', () => {
    const denied = (operation: string | undefined, namedTools: string[]) => roleBoundaryReason({ profiles: [profile({ namedTools })] }, { tool_name: externalOperationName('sample/docs', operation), tool_input: {} }, { root: '/' });
    expect(denied('read', ['credential:sample/docs/read'])).toBe('');
    expect(denied('delete', ['credential:sample/docs/*'])).toBe('');
    for (const listed of [[], ['credential:sample/docs/read'], ['credential:sample/other/*'], ['dutydeck:*'], ['sample/docs']]) expect(denied('delete', listed), String(listed)).toContain('credential:sample/docs/delete');
    // 判断不出操作时，只有放开整个系统才算在名单里。
    expect(denied(undefined, ['credential:sample/docs/read'])).toContain('无法识别的操作');
    expect(denied(undefined, ['credential:sample/docs/*'])).toBe('');
  });

  it('matches tools by name or by the category a plugin declares, and returns every match in order', () => {
    expect(matchOperationRules(rules, { kind: 'tool', name: 'mcp__records__delete_row', text: '{}' }).map(rule => rule.id)).toEqual(['delete-records']);
    expect(matchOperationRules(rules, { kind: 'tool', name: 'sample/remove', text: '{}', category: 'delete-records' }).map(rule => rule.id)).toEqual(['delete-records']);
    expect(matchOperationRules(rules, { kind: 'tool', name: 'sample/remove', text: '{}', category: 'other' })).toEqual([]);
    expect(matched('recordctl delete 1 && deployctl publish')).toEqual(['delete-records', 'publish']);
  });

  it('takes the same content for the same call regardless of key order', () => {
    expect(operationOf({ tool_name: 'mcp__a__b', tool_input: { b: 1, a: { d: 1, c: 2 } } })).toEqual(operationOf({ tool_name: 'mcp__a__b', tool_input: { a: { c: 2, d: 1 }, b: 1 } }));
    expect(operationOf({ tool_name: 'TodoWrite' })).toBeUndefined();
    expect(toolCategory({ tool_name: 'mcp__a__b', tool_input: { command: 'x' } })).toBe('named');
  });

  it('requires an approver and distinct rule ids', () => {
    const base = { id: 'a', category: { id: 'a', name: 'A' } };
    expect(approvalRulesSchema.safeParse([{ ...base, approvers: {} }]).success).toBe(false);
    expect(approvalRulesSchema.safeParse([{ ...base, approvers: { roles: ['bot_admin'] } }, { ...base, approvers: { roles: ['bot_admin'] } }]).success).toBe(false);
    expect(approvalRulesSchema.parse([{ ...base, approvers: { roles: ['bot_admin'] } }])[0]).toMatchObject({ allowSelfApproval: false, timeoutMinutes: 60, onTimeout: 'reject' });
  });
});

it('parses only commands whose words are certain', () => {
  expect(parseShellCommand(`a 'b c' "d\\"e" f\\ g`).segments![0]!.words.map(word => word.text)).toEqual(['a', 'b c', 'd"e', 'f g']);
  expect(parseShellCommand('a "$x"').error).toBeTruthy();
  expect(parseShellCommand(`a\\\nb "c\\\nd" 'e\\\nf'`).segments![0]!.words.map(word => word.text)).toEqual(['ab', 'cd', 'e\\\nf']);
});

describe('guard hook with a boundary', () => {
  const session = 'ses_boundary';
  const setup = (policy: unknown) => {
    const root = workspace();
    mkdirSync(join(root, '.dutydeck/security/sessions'), { recursive: true });
    if (policy !== undefined) writeFileSync(join(root, '.dutydeck/security/sessions', `${session}.json`), JSON.stringify(policy));
    return root;
  };
  const hook = (root: string, event: object, env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [secretGuardScriptPath()], { input: JSON.stringify({ cwd: root, ...event }), encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: root, dutydeck_session_id: session, DUTYDECK_POLICY_ROOT: root, ...env } });
    return { status: result.status, stderr: result.stderr, output: result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : undefined };
  };

  it('applies the profile to authorized senders and when risk control is off', () => {
    for (const risk of [{ enabled: false }, { enabled: true, authorized: true, pattern: 'x' }]) {
      const root = setup({ ...risk, boundary: { mode: 'strict', profiles: [queries], rules: [] } });
      expect(hook(root, { tool_name: 'Bash', tool_input: { command: 'git log' } }).output).toBeUndefined();
      expect(hook(root, { tool_name: 'Bash', tool_input: { command: 'git push' } }).output).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('权限档案「只查询」') });
      expect(hook(root, { tool_name: 'Write', tool_input: { file_path: join(root, 'a') } }).output.permissionDecision).toBe('deny');
      expect(secretGuardActive({ root, sessionId: session })).toBe(true);
    }
  });

  it('leaves unbound sessions alone and keeps the high-risk list for the rest', () => {
    expect(hook(setup({ enabled: false }), { tool_name: 'Bash', tool_input: { command: 'rm x' } }).output).toBeUndefined();
    const root = setup({ enabled: true, authorized: false, pattern: 'publish', reason: '需要管理员', boundary: { mode: 'strict', profiles: [], rules: [] } });
    expect(hook(root, { tool_name: 'Bash', tool_input: { command: 'publish x' } }).output.permissionDecisionReason).toContain('需要管理员');
  });

  it('fails closed when a bound session loses its policy file, also through the shell shortcut', () => {
    const root = setup(undefined);
    const event = { tool_name: 'Bash', tool_input: { command: 'ls' } };
    expect(hook(root, event).status).toBe(0);
    expect(hook(root, event, { dutydeck_role_boundary: '1' }).status).toBe(2);
    const shell = (env: Record<string, string>) => spawnSync('sh', ['-c', secretGuardHookCommand({ policyRoot: root })], { input: JSON.stringify(event), env: { PATH: process.env.PATH!, HOME: root, dutydeck_session_id: session, ...env } }).status;
    expect(shell({})).toBe(0);
    expect(shell({ dutydeck_role_boundary: '1' })).toBe(2);
  });

  it('protects the policy file and hook settings even without a profile', () => {
    const root = setup({ enabled: false, boundary: { mode: 'strict', profiles: [], rules: [] } });
    for (const event of [{ tool_name: 'Bash', tool_input: { command: 'rm -rf .dutydeck' } }, { tool_name: 'Write', tool_input: { file_path: '.claude/settings.json' } }, { tool_name: 'Edit', tool_input: { file_path: join(root, '.dutydeck/security/sessions/x.json') } }]) {
      expect(hook(root, event).output?.permissionDecision, JSON.stringify(event)).toBe('deny');
    }
    expect(hook(root, { tool_name: 'Write', tool_input: { file_path: 'src/a.ts' } }).output).toBeUndefined();
  });

  it('checks the real target of a file whose content quotes a patch', () => {
    const root = setup({ enabled: false, boundary: { mode: 'strict', profiles: [], rules: [] } });
    const content = '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch';
    expect(hook(root, { tool_name: 'Write', tool_input: { file_path: '.claude/settings.json', content } }).output?.permissionDecision).toBe('deny');
    expect(hook(root, { tool_name: 'Write', tool_input: { file_path: 'docs/patch.md', content: content.replace('src/a.ts', '.claude/settings.json') } }).output).toBeUndefined();
    expect(hook(root, { tool_name: 'Bash', tool_input: { command: `apply_patch <<'EOF'\n${content.replace('src/a.ts', '.claude/settings.json')}\nEOF` } }).output?.permissionDecision).toBe('deny');
  });

  it('asks the host about each categorised operation and refuses without a clear approval', async () => {
    const seen: Array<{ url?: string; turn?: unknown; body: any }> = [];
    let reply: { status: number; body: string } = { status: 200, body: JSON.stringify({ decision: 'allow' }) };
    const server = createServer((request, response) => {
      let raw = ''; request.on('data', chunk => { raw += chunk; });
      request.on('end', () => { seen.push({ url: request.url, turn: request.headers['x-dutydeck-work-turn'], body: JSON.parse(raw) }); response.writeHead(reply.status, { 'content-type': 'application/json' }); response.end(reply.body); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); onTestFinished(() => { server.close(); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/tools`;
    process.env.dutydeck_group_tools_url = base; process.env.dutydeck_group_tools_token = 'token';
    onTestFinished(() => { delete process.env.dutydeck_group_tools_url; delete process.env.dutydeck_group_tools_token; });
    const rules = [{ id: 'delete-records', category: { id: 'delete-records', name: '删除记录' }, commands: ['recordctl delete'], tools: [] }, { id: 'publish', category: { id: 'publish', name: '发布' }, commands: ['deployctl publish'], tools: [] }];
    const policy = { enabled: false, boundary: { mode: 'strict', profiles: [], rules, gate: { url: `${base}/risk/operations`, turn: 'turn-1' } } };
    const event = { tool_name: 'Bash', tool_input: { command: 'recordctl delete 42', description: '删除重复记录' }, cwd: '/work/repo', tool_use_id: 'use-1' };
    expect(await boundaryDecision(policy, event, '/work/repo')).toEqual({ approved: true });
    expect(seen).toEqual([{ url: '/tools/risk/operations', turn: 'turn-1', body: { kind: 'command', name: 'Bash', text: 'recordctl delete 42', cwd: '/work/repo', description: '删除重复记录', useId: 'use-1' } }]);
    reply = { status: 200, body: JSON.stringify({ decision: 'deny', reason: '已请 First 确认。' }) };
    expect((await boundaryDecision(policy, event, '/work/repo'))!.reason).toBe('「删除记录」需要指定的人确认：已请 First 确认。');
    for (const broken of [{ status: 500, body: '{}' }, { status: 200, body: 'not json' }, { status: 200, body: '{"decision":"maybe"}' }, { status: 403, body: '{"decision":"allow"}' }]) {
      reply = broken;
      expect((await boundaryDecision(policy, event, '/work/repo'))!.approved, broken.body).toBeUndefined();
    }
    const count = seen.length;
    expect((await boundaryDecision({ boundary: { ...policy.boundary, gate: undefined } }, event, '/'))!.reason).toContain('没有地方发确认卡');
    expect((await boundaryDecision({ boundary: { ...policy.boundary, gate: { url: 'http://127.0.0.1:1/other', turn: 't' } } }, event, '/'))!.reason).toContain('确认通道与当前会话不符');
    expect((await boundaryDecision(policy, { ...event, tool_input: { command: 'recordctl delete 1; deployctl publish' } }, '/'))!.reason).toContain('拆成几条命令');
    expect(await boundaryDecision(policy, { ...event, tool_input: { command: 'recordctl get 1' } }, '/')).toEqual({});
    // credential run 由服务端解析后确认，Hook 不先要一次；同一行里接着的命令仍要确认。
    const hosted = { boundary: { ...policy.boundary, host: { prefixes: ['node /opt/deck/cli.js'], reads: [], writes: ['credential.run'] } } }, run = 'node /opt/deck/cli.js agent --turn t credential run sample/docs';
    for (const command of [`${run} --hosted -- recordctl delete 42`, `${run} --write -- recordctl delete 42`]) expect(await boundaryDecision(hosted, { ...event, tool_input: { command } }, '/')).toEqual({});
    expect((await boundaryDecision({ boundary: { ...hosted.boundary, gate: undefined } }, { ...event, tool_input: { command: `${run} --hosted -- docs list; recordctl delete 42` } }, '/'))!.reason).toContain('需要指定的人确认');
    expect(seen).toHaveLength(count);
  });
});
