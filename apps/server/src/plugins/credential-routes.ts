import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { RuntimeError } from '@dutydeck/shared';
import { z } from 'zod';
import { registerToolFamily } from '../agent-host/routes.js';
import { toolNeeds } from '../agent-host/tool-table.js';
import { agentGroupToolBearerToken } from '../agent-host/turn-authority.js';
import { AgentGroupToolError } from '../agent-host/turn-token.js';
import { credentialLoginCallbackPath } from './credential-authorization.js';
import type { PluginCredentialService } from './credential-service.js';
import { hasPluginTaskCredentials } from './management-auth.js';

export interface PluginCredentialRoutes { service: PluginCredentialService; authorize(request: FastifyRequest): Promise<boolean>; log: { warn(details: Record<string, unknown>, message: string): void } }
const providerId = z.string().min(1).max(129);
const issueSchema = z.object({ provider: providerId, access: z.enum(['read', 'write']), hosted: z.boolean().default(false), command: z.array(z.string()).max(10_000).default([]), cwd: z.string().max(4096).optional() }).strict();
const list = (max: number) => z.array(z.string().min(1).max(256)).min(1).max(max);
const delegateSchema = z.object({ provider: providerId, resources: list(200), operations: list(16).optional(), restricted: list(16).optional(), days: z.number().int().min(1).max(90).default(30),
  chats: list(100).optional(), allowAutomated: z.boolean().default(false) }).strict();
const finishSchema = z.object({ useId: z.string().min(1).max(64), exitCode: z.number().int().min(0).max(255) }).strict();
const nonceCookie = 'dutydeck_credential_nonce';
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const cookie = (request: FastifyRequest) => request.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(`${nonceCookie}=`))?.slice(nonceCookie.length + 1);
const page = (title: string, body: string) => `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;

export function registerPluginCredentialRoutes(app: FastifyInstance, options: PluginCredentialRoutes) {
  const { service } = options;
  /** 只放行带固定文案的错误；其余一律换成通用提示，不带原始内容。 */
  const known = (error: unknown): error is RuntimeError | AgentGroupToolError => error instanceof AgentGroupToolError || error instanceof RuntimeError && error.code.startsWith('CREDENTIAL_');
  const unavailable = () => new RuntimeError('CREDENTIAL_UNAVAILABLE', '外部凭据服务暂时不可用，请稍后重试。', 503);
  const guarded = <T>(work: (request: FastifyRequest) => Promise<T>) => async (request: FastifyRequest, reply: FastifyReply) => {
    void reply.header('cache-control', 'no-store');
    try { return await work(request); }
    catch (error) {
      if (known(error) || error instanceof z.ZodError) throw error;
      options.log.warn({ kind: error instanceof Error ? error.name : 'unknown' }, '外部凭据请求处理失败');
      throw unavailable();
    }
  };
  const credentials = (request: FastifyRequest) => [agentGroupToolBearerToken(request.headers.authorization), typeof request.headers['x-dutydeck-work-turn'] === 'string' ? request.headers['x-dutydeck-work-turn'] : undefined] as const;
  registerToolFamily(app, [toolNeeds.credential], {
    'credential.list': guarded(request => service.list(...credentials(request))),
    'credential.run': guarded(request => service.issue(...credentials(request), issueSchema.parse(request.body))),
    'credential.revoke': guarded(request => service.revokeOwn(...credentials(request), z.object({ provider: providerId }).strict().parse(request.body).provider)),
    'credential.delegate': guarded(request => service.requestDelegation(...credentials(request), delegateSchema.parse(request.body))),
    'credential.undelegate': guarded(request => service.revokeOwnDelegation(...credentials(request), z.object({ id: z.string().min(1).max(64) }).strict().parse(request.body).id)),
    credentialFinish: guarded(async request => {
      const { useId, exitCode } = finishSchema.parse(request.body);
      await service.finish(...credentials(request), useId, exitCode);
      return { ok: true };
    })
  }, { logLevel: 'silent' });

  const managed = <T>(work: (request: FastifyRequest) => Promise<T>) => guarded(async request => {
    if (hasPluginTaskCredentials(request) || !await options.authorize(request)) throw new RuntimeError('CREDENTIAL_MANAGEMENT_DENIED', '查看或撤销他人的授权需要安装管理员权限。', 403);
    return work(request);
  });
  app.get('/api/plugins/credentials', managed(() => service.overview()));
  app.delete('/api/plugins/credentials/:id', managed(request => service.revokeById((request.params as { id: string }).id)));

  const delegated = (displayName: string) => page('已确认', `<p>已允许别人在你确认的范围内，用你的身份操作「${escapeHtml(displayName)}」。随时可以让机器人撤销。</p>`);
  const browser = (work: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (request: FastifyRequest, reply: FastifyReply) => {
    void reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'").type('text/html; charset=utf-8');
    try { return await work(request, reply); }
    catch (error) {
      const shown = known(error) ? error : unavailable();
      return reply.code(shown.statusCode).send(page('授权没有完成', `<p>${escapeHtml(shown.message)}</p>`));
    }
  };
  app.register(async scope => {
    if (!scope.hasContentTypeParser('application/x-www-form-urlencoded')) scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
    scope.get<{ Params: { token: string } }>('/credential-authorizations/:token', { logLevel: 'silent' }, browser(async (request, reply) => {
      // 链接预览只看到页面，不创建登录状态。
      if (request.method === 'HEAD') return reply.send('');
      const { token } = request.params as { token: string };
      const item = service.authorizations.describe(token);
      if (!item) throw new RuntimeError('CREDENTIAL_AUTHORIZATION_INVALID', '授权链接已失效。请回到原来的话题，让机器人重新执行一次。', 404);
      const secure = (await service.authorizations.origin(token)).startsWith('https:');
      const nonce = randomBytes(32).toString('base64url');
      // 表单要带上本站来源供服务端核对，之后的跳转不再带来源地址。
      return reply.header('referrer-policy', 'same-origin').header('set-cookie', `${nonceCookie}=${nonce}; Path=/api/credential-authorizations; Max-Age=1800; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`)
        .send(item.delegation ? page(`允许别人用你的身份操作「${item.displayName}」`, `<p>确认后，符合下面条件的人让机器人操作时，会以<strong>你的身份</strong>写入，外部系统里的记录会显示是你。</p>
<ul>${item.delegation.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
<p>超出范围的操作会被拒绝。到期前会提醒你续期，也可以随时让机器人撤销。机器人运行在管理员的机器上，请确认你信任这位管理员。</p>
<form method="post" action="/api/credential-authorizations/${encodeURIComponent(token)}/start"><input type="hidden" name="nonce" value="${nonce}"><button>用飞书登录并确认</button></form>`) : page(`授权访问「${item.displayName}」`, `<p>先用飞书登录确认是你本人，再到「${escapeHtml(item.displayName)}」完成授权。</p>
<p>授权后，只有你自己在飞书里向这个机器人发起的任务会用到它；随时可以让机器人撤销。机器人运行在管理员的机器上，请确认你信任这位管理员。</p>
<form method="post" action="/api/credential-authorizations/${encodeURIComponent(token)}/start"><input type="hidden" name="nonce" value="${nonce}"><button>用飞书登录并继续</button></form>`));
    }));
    scope.post<{ Params: { token: string } }>('/api/credential-authorizations/:token/start', { logLevel: 'silent' }, browser(async (request, reply) => {
      const { token } = request.params as { token: string }, nonce = cookie(request);
      if (!nonce || (request.body as { nonce?: unknown } | undefined)?.nonce !== nonce || request.headers.origin !== await service.authorizations.origin(token)) {
        throw new RuntimeError('CREDENTIAL_AUTHORIZATION_INVALID', '请重新打开私信里的链接。', 403);
      }
      return reply.code(303).header('location', await service.authorizations.startLogin(token, nonce)).send();
    }));
    const query = (request: FastifyRequest) => Object.fromEntries(Object.entries(request.query as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length <= 4096).slice(0, 20));
    scope.get(credentialLoginCallbackPath, { logLevel: 'silent', exposeHeadRoute: false }, browser(async (request, reply) => {
      const { state, code } = query(request);
      const next = await service.authorizations.finishLogin(state, cookie(request), code);
      return 'location' in next ? reply.code(303).header('location', next.location).send() : reply.send(delegated(next.confirmed));
    }));
    scope.get('/api/credential-authorizations/provider/callback', { logLevel: 'silent', exposeHeadRoute: false }, browser(async (request, reply) => {
      const { displayName, delegated: confirmed } = await service.authorizations.finishProvider(query(request), cookie(request));
      if (confirmed) return reply.send(delegated(displayName));
      return reply.send(page('授权完成', `<p>已授权访问「${escapeHtml(displayName)}」。回到原来的话题回复「继续」即可，已经执行过的操作不会自动重做。</p>`));
    }));
  });
}
