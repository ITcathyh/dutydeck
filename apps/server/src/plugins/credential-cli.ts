import type { Command } from 'commander';
import { insideAgentSession } from '../cli/agent-session.js';

/** 安装管理员查看和撤销各请求人的外部系统授权；本人用 dutydeck agent credential。 */
export function registerCredentialGrantCli(program: Command) {
  const root = program.command('credential-grant').description('Inspect and revoke external-system authorizations of individual requesters as installation owner');
  const request = async (method: 'GET' | 'DELETE', path: string, options: { url?: string; database?: string }) => {
    if (insideAgentSession()) throw new Error('CREDENTIAL_MANAGEMENT_DENIED: 只有安装管理员能在宿主机终端查看和撤销他人的授权，Agent 会话里不能用。请求人自己的授权用 dutydeck agent credential。');
    const { executeLocalRuntimeRequest } = await import('../cli/local-runtime-request.js');
    return executeLocalRuntimeRequest({ method, endpoint: path, url: options.url, database: options.database,
      errorSpec: { databaseRequired: 'CREDENTIAL_DATABASE_REQUIRED', daemonUnavailable: 'CREDENTIAL_DAEMON_UNAVAILABLE', localRuntimeRequired: 'CREDENTIAL_LOCAL_RUNTIME_REQUIRED', requestFailed: 'CREDENTIAL_REQUEST_FAILED' },
      createError: (code, message) => new Error(`${code}: ${message}`) });
  };
  const target = (command: Command) => command.option('--url <url>', 'Runtime URL').option('--database <path>', 'Runtime database for target discovery');
  const print = (value: unknown) => { process.stdout.write(`${JSON.stringify(value)}\n`); };
  const overview = async (options: { url?: string; database?: string }) => await request('GET', '/api/plugins/credentials', options) as { grants: unknown[]; delegations: unknown[]; uses: unknown[] };
  target(root.command('list').description('List active authorizations')).action(async options => print((await overview(options)).grants));
  target(root.command('delegations').description('List people who let others write as them, with resources, operations and expiry')).action(async options => print((await overview(options)).delegations));
  target(root.command('uses').description('List the latest 100 uses: who, which system, whose identity, read or write, result')).action(async options => print((await overview(options)).uses));
  target(root.command('revoke <id>').description('Revoke one authorization or delegation by its id')).action(async (id: string, options) => print(await request('DELETE', `/api/plugins/credentials/${encodeURIComponent(id)}`, options)));
}
