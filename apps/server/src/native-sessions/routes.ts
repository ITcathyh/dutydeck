import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RuntimeError } from '@dutydeck/shared';
import { z } from 'zod';
import type { NativeSessionImports } from './service.js';

export interface NativeSessionRouteOptions {
  service: Pick<NativeSessionImports, 'list' | 'import' | 'history'>;
  /** 本机所有者校验；列表会露出目录和首句任务，未通过一律拒绝。 */
  authorize(request: FastifyRequest): Promise<boolean> | boolean;
}

const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(30) });
const importBody = z.object({
  nativeSessionId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(256).optional(),
  confirmExited: z.boolean().optional()
}).strict();

export function registerNativeSessionRoutes(app: FastifyInstance, options?: NativeSessionRouteOptions) {
  const service = async (request: FastifyRequest) => {
    if (!options || !await options.authorize(request)) throw new RuntimeError('NATIVE_SESSION_OWNER_REQUIRED', '只有本机所有者能查看和导入终端里的会话。', 403);
    return options.service;
  };
  app.get('/api/native-sessions', async (request, reply) => {
    const native = await service(request);
    void reply.header('cache-control', 'no-store');
    return native.list(listQuery.parse(request.query).limit);
  });
  app.post('/api/native-sessions/import', async request => {
    const native = await service(request);
    return native.import(importBody.parse(request.body));
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/imported-history', async (request, reply) => {
    const native = await service(request);
    void reply.header('cache-control', 'no-store');
    return native.history(request.params.id);
  });
}
