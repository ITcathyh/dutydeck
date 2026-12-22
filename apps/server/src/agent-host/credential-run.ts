import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { guardedCommand } from '../platform/guarded-command.js';
import { secretRedactionStream } from '../platform/stream-redactor.js';
import { AgentCliError, type Options } from './tool-table.js';

interface Hosted { hosted: { exitCode: number; stdout: string; stderr: string; info: Record<string, unknown> } }
interface Issued { useId: string; env: Record<string, string>; publicEnv: Record<string, string>; clear: string[] }
type Request = (name: 'issue' | 'finish', body?: Record<string, unknown>) => Promise<unknown>;
const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
/**
 * 向宿主取一次凭据，只放进这一个子进程的环境，返回它的退出码。
 * 子进程单独成组：命令结束后清掉同组残留进程，免得它们继续带着凭据运行。
 */
export async function runCredentialCommand(args: unknown[], options: Options, request: Request, base: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [file, ...rest] = args[1] as string[];
  if (!file?.trim()) throw new AgentCliError('INVALID_ARGUMENT', '-- 后面要写要执行的命令。', [{ name: '<command...>', reason: '必填' }]);
  if (process.platform === 'win32') throw new AgentCliError('CREDENTIAL_PLATFORM_UNSUPPORTED', 'Windows 上暂不支持 credential run。');
  const answer = await request('issue') as Issued | Hosted;
  if ('hosted' in answer) {
    // 宿主已经执行完；最后一行 stderr 告诉 Agent 应谁的要求、用谁的身份，供它填写提出人等字段。
    const { exitCode, stdout, stderr, info } = answer.hosted;
    process.stdout.write(stdout);
    process.stderr.write(`${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}[dutydeck] ${JSON.stringify(info)}\n`);
    return exitCode;
  }
  // --hosted 会免去工具审批，绝不能因此在本机启动任意命令。
  if (options.hosted) throw new AgentCliError('CREDENTIAL_NOT_HOSTED', '这个外部系统不由宿主执行，请去掉 --hosted。');
  const issued = answer;
  const env: NodeJS.ProcessEnv = { ...base };
  // 先删掉继承来的同名变量，提供方这次没给的值不会退回主人自己的登录。
  for (const name of issued.clear) delete env[name];
  Object.assign(env, issued.publicEnv, issued.env);
  const secrets = Object.values(issued.env);
  const child = spawn('/bin/sh', guardedCommand([file, ...rest]), { env, detached: true, stdio: ['inherit', 'pipe', 'pipe', 'pipe'] });
  const killGroup = (signal: NodeJS.Signals) => { if (child.pid) try { process.kill(-child.pid, signal); } catch { /* 已经全部退出 */ } };
  const handlers = forwarded.map(signal => [signal, () => killGroup(signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  // 下游提前关闭输出（例如接了 head）时结束命令，不让它在后台继续。
  const copy = (source: NodeJS.ReadableStream, target: NodeJS.WriteStream) => pipeline(source, secretRedactionStream(secrets), target, { end: false }).catch(() => killGroup('SIGTERM'));
  const copies = [copy(child.stdout!, process.stdout), copy(child.stderr!, process.stderr)];
  let code = 1;
  try {
    const [exit, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
    code = exit ?? 128 + (signal ? constants.signals[signal] : 0);
    killGroup('SIGKILL');
    await Promise.all(copies);
  } catch (error) {
    throw new AgentCliError('CREDENTIAL_COMMAND_FAILED', `命令没能启动：${(error as NodeJS.ErrnoException).code ?? '未知原因'}`);
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    // 回报失败不影响命令结果；宿主会在本轮结束时作废凭据。
    await request('finish', { useId: issued.useId, exitCode: code }).catch(() => undefined);
  }
  return code;
}
