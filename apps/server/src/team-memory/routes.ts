import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RuntimeError, teamMemoryKinds, teamMemoryStatuses, type TeamMemoryAction } from '@dutydeck/shared';
import { z } from 'zod';
import { hasPluginTaskCredentials } from '../plugins/management-auth.js';
import { parseOrThrow } from '../platform/route-validation.js';
import type { TeamMemoryOrganizer } from './organizer.js';
import type { TeamMemory } from './service.js';
import { searchResult } from './view.js';

export interface TeamMemoryRoutesOptions {
  memory: Pick<TeamMemory, 'searchForOwner' | 'now' | 'list' | 'get' | 'act' | 'bot' | 'backfill'>;
  organizer: Pick<TeamMemoryOrganizer, 'overview' | 'organize'>;
  /** 原话来自各个群，只有安装管理员能看和改；任务凭证一律拒绝。 */
  authorize(request: FastifyRequest): Promise<boolean>;
}
const listSchema = z.object({ status: z.string().optional().transform(value => value?.split(',').filter(Boolean)).pipe(z.array(z.enum(teamMemoryStatuses)).optional()), kind: z.enum(teamMemoryKinds).optional(), q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).strict();
const searchSchema = z.object({
  q: z.string({ required_error: '请给出关键词。' }).trim().min(1, '请给出关键词。').max(200, '关键词不能超过 200 个字。'),
  limit: z.string().regex(/^0*([1-9]|1\d|20)$/, '请输入 1 到 20 之间的整数。').default('8').transform(Number)
}).strict();
const actionSchema = z.object({ expectedRevision: z.number().int().min(1).optional(), note: z.string().trim().min(1).max(500).optional() }).strict();
const backfillSchema = z.object({ days: z.number().int().min(1).max(90), dryRun: z.boolean().default(false), chatId: z.string().regex(/^oc_[A-Za-z0-9_-]{1,124}$/).optional() }).strict();
const invalid = 'TEAM_MEMORY_INVALID';
const owner = { id: 'installation_owner', name: '安装管理员' };

export function registerTeamMemoryRoutes(app: FastifyInstance, { memory, organizer, authorize }: TeamMemoryRoutesOptions) {
  type Request = FastifyRequest<{ Params: { appId: string; number: string } }>;
  const bot = async (request: Request) => {
    if (hasPluginTaskCredentials(request) || !await authorize(request)) throw new RuntimeError('TEAM_MEMORY_FORBIDDEN', '查看和管理团队记忆需要安装管理员权限。', 403);
    const { appId } = request.params;
    await memory.bot(appId);
    return appId;
  };
  const numberOf = (request: Request) => parseOrThrow(invalid, z.coerce.number().int().min(1), request.params.number);
  const base = '/api/lark/bots/:appId/team-memory';
  app.get(`${base}-search`, async (request: Request, reply) => {
    void reply.header('cache-control', 'no-store');
    const appId = await bot(request), { q, limit } = parseOrThrow(invalid, searchSchema, request.query);
    return searchResult(q, await memory.searchForOwner(appId, q, limit), memory.now());
  });
  app.get(base, async (request: Request, reply) => {
    void reply.header('cache-control', 'no-store');
    const appId = await bot(request), { status, kind, q, limit, offset } = parseOrThrow(invalid, listSchema, request.query);
    return memory.list(appId, { ...(status?.length ? { statuses: status } : {}), ...(kind ? { kind } : {}), ...(q ? { query: q } : {}), limit, offset });
  });
  app.get(`${base}-status`, async (request: Request, reply) => { void reply.header('cache-control', 'no-store'); return organizer.overview(await bot(request)); });
  app.get(`${base}/:number`, async (request: Request, reply) => { void reply.header('cache-control', 'no-store'); return { item: await memory.get(await bot(request), numberOf(request)) }; });
  app.post(`${base}/backfill`, async (request: Request) => { const appId = await bot(request); return memory.backfill(appId, parseOrThrow(invalid, backfillSchema, request.body)); });
  app.post(`${base}/organize`, async (request: Request, reply) => reply.code(202).send(await organizer.organize(await bot(request))));
  const act = (action: TeamMemoryAction) => async (request: Request) => {
    const appId = await bot(request), number = numberOf(request), { expectedRevision, note } = parseOrThrow(invalid, actionSchema, request.body ?? {});
    memory.act(appId, number, action, owner, { ...(expectedRevision ? { expected: { [number]: expectedRevision } } : {}), ...(note ? { note } : {}) });
    return { item: await memory.get(appId, number) };
  };
  for (const action of ['confirm', 'reject', 'end', 'drop'] as const) app.post(`${base}/:number/${action}`, act(action));
  app.delete(`${base}/:number`, act('delete'));
}
