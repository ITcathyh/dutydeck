import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import { createSecretRedactor } from './stream-redactor.js';

/**
 * 看守进程和命令同组，读描述符 3：本进程不论怎样退出（包括被 SIGKILL），管道关闭后它结束整组，
 * 命令不会带着凭据变成孤儿。
 */
const launcher = '( trap "" TERM HUP INT; read -r _ <&3; kill -KILL 0 ) </dev/null >/dev/null 2>&1 & exec 3<&-; exec "$@"';
/** 交给 /bin/sh 的参数；命令逐个参数传入，不经过 shell 解析。描述符 3 必须是管道。 */
export const guardedCommand = (command: string[]) => ['-c', launcher, 'sh', ...command];

const outputLimit = 1024 * 1024;

/** 在宿主里执行一条带凭据的命令：干净环境、固定目录、没有 stdin，输出先抹掉凭据再返回。没能启动时抛错。 */
export async function runGuardedCommand(command: string[], env: NodeJS.ProcessEnv, secrets: string[], options: { signal: AbortSignal; timeoutMs: number }) {
  const child = spawn('/bin/sh', guardedCommand(command), { cwd: '/', env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const kill = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已经全部退出 */ } };
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
  options.signal.addEventListener('abort', kill, { once: true });
  if (options.signal.aborted) kill();
  const collect = (stream: NodeJS.ReadableStream) => {
    const redactor = createSecretRedactor(secrets), chunks: Buffer[] = [];
    let size = 0;
    const add = (chunk: Buffer) => { if (size < outputLimit) chunks.push(chunk.subarray(0, outputLimit - size)); size += chunk.length; };
    stream.on('data', (chunk: Buffer) => add(redactor.push(chunk)));
    return () => { add(redactor.end()); return `${Buffer.concat(chunks).toString('utf8')}${size > outputLimit ? '\n[输出过长，已截断]\n' : ''}`; };
  };
  const stdout = collect(child.stdout!), stderr = collect(child.stderr!);
  try {
    // 没能启动时两个等待都会失败；这一个只用来限时排空，失败由下一行抛出。
    const closed = once(child, 'close').catch(() => undefined);
    const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
    kill();
    // 脱离进程组的后代可能一直占着管道，不无限等。
    let drain: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise(done => { drain = setTimeout(done, 2_000); })]);
    clearTimeout(drain); child.stdout!.destroy(); child.stderr!.destroy();
    return { exitCode: timedOut ? 124 : code ?? 128 + (signal ? constants.signals[signal] : 0), stdout: stdout(), stderr: stderr(), timedOut };
  } finally { clearTimeout(timer); options.signal.removeEventListener('abort', kill); }
}
