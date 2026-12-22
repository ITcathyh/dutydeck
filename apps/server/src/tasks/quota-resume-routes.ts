import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RuntimeError, type ConfigRepository, type PolicyAction, type PolicyDecision, type QuotaResumeView } from '@dutydeck/shared';
import { cancelQuotaResume, readQuotaResume } from './quota-resume.js';

export interface QuotaResumeRouteOptions { store: ConfigRepository }
type RequireSessionExecution = (request: FastifyRequest, sessionId: string, boundary: 'session', action: PolicyAction) => Promise<PolicyDecision | undefined>;

/** Web 查看和取消会话已排期的自动继续。排期本身只由原请求人在飞书结果卡上决定。 */
export function registerQuotaResumeRoutes(app: FastifyInstance, requireSessionExecution: RequireSessionExecution, { store }: QuotaResumeRouteOptions) {
  app.get<{ Params: { id: string } }>('/api/sessions/:id/quota-resume', async (request): Promise<QuotaResumeView> => {
    await requireSessionExecution(request, request.params.id, 'session', 'task.view_result');
    const record = (await readQuotaResume(store, request.params.id))?.record;
    return record?.status === 'waiting' || record?.status === 'submitting'
      ? { state: record.status, dueAt: new Date(record.dueAt!).toISOString() } : { state: 'none' };
  });
  app.delete<{ Params: { id: string } }>('/api/sessions/:id/quota-resume', async (request): Promise<QuotaResumeView> => {
    await requireSessionExecution(request, request.params.id, 'session', 'run.interrupt');
    if (!await cancelQuotaResume(store, request.params.id, '在 Web 上取消')) throw new RuntimeError('QUOTA_RESUME_NOT_SCHEDULED', '自动继续已经开始、已取消或不存在，请刷新后查看。', 409);
    return { state: 'none' };
  });
}
