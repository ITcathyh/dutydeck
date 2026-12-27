import type { SqliteDriverCheck, SqliteDriverCheckOptions } from '@dutydeck/storage';
import type { AutostartCommandOutput } from '../autostart/autostart.js';

export const UNIT = 'dutydeck-test.service';
export const UNIT_EXEC = '/opt/node22/bin/node';
export const UNIT_SCRIPT = '/opt/dutydeck/dist/cli.js';

type Verb = 'show' | 'start' | 'stop' | 'restart';

/** 假的 user systemd：记录每次 systemctl 调用，按 world 回答 show，并在 start/stop/restart 时执行注入的副作用。 */
export interface World {
  loaded?: boolean;
  subState?: string;
  killMode?: string;
  mainPid?: number;
  environment?: string;
  workingDirectory?: string;
  /** ExecStart 里入口脚本之后的参数，默认 `start --foreground`。 */
  args?: string;
  /** TriggeredBy：socket 激活时是配套的 .socket unit。 */
  triggeredBy?: string;
  fail?: Partial<Record<Verb, AutostartCommandOutput>>;
  on?: Partial<Record<Exclude<Verb, 'show'>, () => Promise<void>>>;
}

export function systemctl(world: World) {
  const calls: string[] = [];
  const run = async (command: string, args: readonly string[]): Promise<AutostartCommandOutput> => {
    calls.push([command, ...args].join(' '));
    const verb = args[1] as Verb;
    const failure = world.fail?.[verb];
    if (failure) return failure;
    if (verb === 'show') {
      return {
        status: 0,
        stderr: '',
        stdout: [
          `LoadState=${world.loaded === false ? 'not-found' : 'loaded'}`,
          `SubState=${world.subState ?? 'running'}`,
          `MainPID=${world.mainPid ?? 0}`,
          ...(world.killMode ? [`KillMode=${world.killMode}`] : []),
          ...(world.triggeredBy ? [`TriggeredBy=${world.triggeredBy}`] : []),
          `Environment=${world.environment ?? `PATH=/usr/bin DUTYDECK_SUPERVISOR=systemd DUTYDECK_SYSTEMD_UNIT=${UNIT}`}`,
          `WorkingDirectory=${world.workingDirectory ?? ''}`,
          `ExecStart={ path=${UNIT_EXEC} ; argv[]=${UNIT_EXEC} ${UNIT_SCRIPT} ${world.args ?? 'start --foreground'} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`
        ].join('\n') + '\n'
      };
    }
    await world.on?.[verb as Exclude<Verb, 'show'>]?.();
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

export const passingSqlite = (options?: SqliteDriverCheckOptions): SqliteDriverCheck => ({ ok: true, execPath: options?.execPath ?? process.execPath });
