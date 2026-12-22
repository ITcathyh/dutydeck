import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProcStat } from '@dutydeck/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeProcessRecords, observeTerminal, scanNativeProcesses, type NativeProcess, type ProcessSnapshot } from './processes.js';

const ID = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
let root: string;
const stops: Array<() => void> = [];
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'dd-import-proc-'))); });
afterEach(() => { for (const stop of stops.splice(0)) stop(); rmSync(root, { recursive: true, force: true }); });

const codex = (patch: Partial<NativeProcess> = {}): NativeProcess => ({ pid: 1, client: 'codex', args: ['codex'], cwd: '/elsewhere', transcripts: [], dutydeck: false, ...patch });
const state = async (snapshot: Partial<ProcessSnapshot>, client: 'claude' | 'codex' = 'codex') =>
  (await observeTerminal({ client, nativeSessionId: ID, cwd: root }, { complete: true, processes: [], ...snapshot }, [])).state;

describe('判断原终端是否退出', () => {
  it('打开着会话文件或命令行带编号就是在用；同目录对不上号的进程只算判断不了', async () => {
    const file = (id: string) => `/x/sessions/rollout-2026-01-02T03-04-05-${id}.jsonl`;
    expect(await state({})).toBe('exited');
    expect(await state({ complete: false })).toBe('unknown');
    expect(await state({ processes: [codex({ transcripts: [file(ID)] })] })).toBe('running');
    expect(await state({ processes: [codex({ args: ['codex', 'resume', ID] })] })).toBe('running');
    expect(await state({ processes: [codex()] })).toBe('exited');
    expect(await state({ processes: [codex({ cwd: root })] })).toBe('unknown');
    expect(await state({ processes: [codex({ cwd: undefined })] })).toBe('unknown');
    expect(await state({ processes: [codex({ cwd: root, transcripts: [file(OTHER)] })] })).toBe('exited');
    expect(await state({ processes: [codex({ cwd: root, dutydeck: true })] })).toBe('exited');
    // 后台服务在终端退出后可能仍开着文件：既不能说还在用，也不能说已退出。
    expect(await state({ processes: [codex({ args: ['codex', 'app-server'], transcripts: [file(ID)] })] })).toBe('unknown');
    expect(await state({ processes: [codex({ cwd: root })] }, 'claude')).toBe('exited');
  });

  it.skipIf(process.platform !== 'linux')('Claude 的进程登记要对上启动时间；别的机器或容器登记的判断不了', async () => {
    mkdirSync(join(root, 'sessions'));
    const start = parseProcStat(readFileSync(`/proc/${process.pid}/stat`, 'utf8'))!.start;
    const save = (patch: object) => writeFileSync(join(root, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: ID, procStart: start, ...patch }));
    const life = async () => (await claudeProcessRecords(root)).map(record => record.life);
    save({}); expect(await life()).toEqual(['alive']);
    save({ procStart: '1' }); expect(await life()).toEqual(['dead']);
    save({ pidDomain: 'linux:another-machine:pid:[1]' }); expect(await life()).toEqual(['unknown']);
    writeFileSync(join(root, 'sessions', `${process.pid}.json`), '{"pid":'); expect(await life()).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux')('从真实进程读到启动参数、目录和打开的会话文件', async () => {
    const script = join(root, 'codex.js'), rollout = join(root, `rollout-2026-01-02T03-04-05-${ID}.jsonl`);
    writeFileSync(script, 'process.stdout.write("ready"); setInterval(() => {}, 1000);');
    const fd = openSync(rollout, 'a');
    const child = spawn(process.execPath, [script], { cwd: root, env: { dutydeck_session_id: 'ses_1' }, stdio: ['ignore', 'pipe', 'ignore', fd] });
    closeSync(fd); stops.push(() => child.kill('SIGKILL'));
    await new Promise(resolve => child.stdout!.once('data', resolve));
    const found = (await scanNativeProcesses()).processes.find(item => item.pid === child.pid);
    expect(found).toMatchObject({ client: 'codex', cwd: root, transcripts: [rollout], dutydeck: true });
    expect(await state({ processes: [found!] })).toBe('running');
  });
});
