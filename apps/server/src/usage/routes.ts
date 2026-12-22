import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RuntimeError } from '@dutydeck/shared';
import type { ContextUsage, SessionUsageSnapshot } from '@dutydeck/shared';
import type { AccountQuotas } from './accounts.js';
import type { UsageLedger } from './ledger.js';

export interface UsageRouteOptions {
  ledger: UsageLedger;
  snapshot?(sessionId: string): Promise<SessionUsageSnapshot>;
  /** 会话列表摘要附带的最近上下文占用（全部会话一次取出），只读已有用量事件。 */
  contexts?(): Promise<ReadonlyMap<string, ContextUsage>>;
  /** 各 Agent 账号的窗口用量。 */
  accounts?: Pick<AccountQuotas, 'list'>;
  /** 安装管理员校验；汇总与上限跨所有 Bot，未授权一律 403。 */
  authorize(request: FastifyRequest): Promise<boolean> | boolean;
}

const appId = z.string().trim().min(1).max(128);
const botTarget = { scope: z.literal('bot'), appId };
const groupTarget = { scope: z.literal('group'), appId, chatId: z.string().trim().regex(/^oc_/, '群 ID 以 oc_ 开头').max(128) };
const userTarget = { scope: z.literal('user'), appId, actorId: z.string().trim().regex(/^ou_/, '成员 ID 以 ou_ 开头').max(128) };
// 没给的指标保持原值，null 清除。
const limits = {
  monthlyCostUsd: z.number().positive().max(1_000_000).nullable().optional(),
  monthlyTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  monthlyTasks: z.number().int().positive().max(1_000_000_000).nullable().optional()
};
const capTarget = z.discriminatedUnion('scope', [z.object(botTarget).strict(), z.object(groupTarget).strict(), z.object(userTarget).strict()]);
const capBody = z.discriminatedUnion('scope', [z.object({ ...botTarget, ...limits }).strict(), z.object({ ...groupTarget, ...limits }).strict(), z.object({ ...userTarget, ...limits }).strict()]);

const day = z.string().trim().max(10).optional();
const text = z.string().trim().min(1).max(256).optional();
const reportQuery = z.object({ from: day, to: day, model: text, agentId: text, appId: text, origin: text }).strict();
const taskQuery = reportQuery.extend({ limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).default(0) });

export function registerUsageRoutes(app: FastifyInstance, options: UsageRouteOptions, requireSessionView: (request: FastifyRequest, sessionId: string) => Promise<unknown>) {
  const authorize = async (request: FastifyRequest) => {
    if (!await options.authorize(request)) throw new RuntimeError('USAGE_OWNER_REQUIRED', '安装管理员授权后才能查看用量汇总和设置上限', 403);
  };

  app.get('/api/usage/summary', async request => {
    await authorize(request);
    return options.ledger.summary();
  });

  app.get('/api/usage/accounts', async request => {
    await authorize(request);
    return { accounts: await options.accounts?.list() ?? [] };
  });

  app.get('/api/usage/report', async request => {
    await authorize(request);
    return options.ledger.report(reportQuery.parse(request.query));
  });

  app.get('/api/usage/tasks', async request => {
    await authorize(request);
    const { limit, offset, ...query } = taskQuery.parse(request.query);
    return options.ledger.tasks(query, { limit, offset });
  });

  app.put('/api/usage/caps', async request => {
    await authorize(request);
    return options.ledger.setCap(capBody.parse(request.body));
  });

  app.delete('/api/usage/caps', async request => {
    await authorize(request);
    return { deleted: await options.ledger.deleteCap(capTarget.parse(request.query)) };
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/usage', async request => {
    await requireSessionView(request, request.params.id);
    const [usage, snapshot] = await Promise.all([options.ledger.sessionUsage(request.params.id), options.snapshot?.(request.params.id)]);
    return { ...usage, ...(snapshot ? { snapshot } : {}) };
  });
}
