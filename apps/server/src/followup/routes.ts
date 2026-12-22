import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RuntimeError, saveFollowupPatrolSchema } from '@dutydeck/shared';
import { hasPluginTaskCredentials } from '../plugins/management-auth.js';
import type { FollowupPatrols } from './patrol.js';

export interface FollowupRoutesOptions {
  service: Pick<FollowupPatrols, 'view' | 'save' | 'preview'>;
  /** 只有安装管理员能看和改；任务凭证一律拒绝，Agent 不能替人开启巡检。 */
  authorize(request: FastifyRequest): Promise<boolean>;
}
export function registerFollowupRoutes(app: FastifyInstance, { service, authorize }: FollowupRoutesOptions) {
  type Request = FastifyRequest<{ Params: { appId: string; chatId: string } }>;
  const scope = async (request: Request) => {
    if (hasPluginTaskCredentials(request) || !await authorize(request)) throw new RuntimeError('FOLLOWUP_FORBIDDEN', '查看和修改待办巡检需要安装管理员权限。', 403);
    const { appId, chatId } = request.params;
    if (!/^oc_[A-Za-z0-9_-]{1,124}$/.test(chatId) || !/^[A-Za-z0-9_-]{1,128}$/.test(appId)) throw new RuntimeError('FOLLOWUP_INVALID', '群或机器人编号不对。', 400);
    return { appId, chatId };
  };
  const base = '/api/lark/groups/:appId/:chatId/followup-patrol';
  app.get(base, async (request: Request, reply) => { void reply.header('cache-control', 'no-store'); return { patrol: await service.view(await scope(request)) }; });
  app.put(base, async (request: Request) => {
    const target = await scope(request), body = saveFollowupPatrolSchema.safeParse(request.body);
    if (!body.success) throw new RuntimeError('FOLLOWUP_INVALID', body.error.issues.map(issue => `${issue.path.join('.')}：${issue.message}`).join('；'), 400);
    return { patrol: await service.save(target, body.data.settings, body.data.expectedRevision) };
  });
  app.post(`${base}/preview`, async (request: Request) => ({ patrol: await service.preview(await scope(request)) }));
}
