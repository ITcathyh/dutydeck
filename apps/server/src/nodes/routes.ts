import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { nodeDispatchInputSchema, nodeNameSchema, RuntimeError, type NodeLinkStatus } from '@dutydeck/shared';
import { registerUpgradeRoute } from '../terminal/terminal-ws.js';
import type { NodeChatTasks } from './chat-tasks.js';
import type { NodeDispatchQueue } from './dispatches.js';
import type { NodeHub } from './hub.js';
import { joinRequestSchema, negotiateProtocol, NODE_CONNECT_PATH, NODE_JOIN_PATH } from './protocol.js';
import type { NodeRegistry } from './registry.js';

export interface NodeRouteOptions {
  registry: NodeRegistry;
  hub: NodeHub;
  dispatches: NodeDispatchQueue;
  link: { start(): void; stop(): void; status(): NodeLinkStatus };
  authorize(request: FastifyRequest): Promise<boolean>;
  /** 命令行据此核对这个地址上的服务用的是不是它要改的数据库。 */
  databaseIdentity?: string;
  /** 从飞书派给其他机器的任务。 */
  chat?: Pick<NodeChatTasks, 'start' | 'close'>;
  /** 不监听飞书的实例不更新飞书卡片。 */
  chatEnabled?: boolean;
}

export function registerNodeRoutes(app: FastifyInstance, { registry, hub, dispatches, link, authorize, databaseIdentity, chat, chatEnabled }: NodeRouteOptions, reservedIds: string[]) {
  const owner = async (request: FastifyRequest) => {
    if (!await authorize(request)) throw new RuntimeError('NODE_OWNER_REQUIRED', '管理机器需要安装管理员权限。', 403);
  };
  const manage = { onRequest: owner };
  app.get('/api/nodes', manage, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { nodes: hub.summaries(), dispatches: dispatches.list(), link: link.status(), databaseIdentity };
  });
  app.post('/api/nodes/join-codes', manage, async (request, reply) => {
    const { name } = z.object({ name: nodeNameSchema.optional() }).strict().parse(request.body ?? {});
    reply.header('Cache-Control', 'no-store');
    return registry.createJoinCode(name);
  });
  app.patch<{ Params: { id: string } }>('/api/nodes/:id', manage, async request => {
    const { name } = z.object({ name: nodeNameSchema }).strict().parse(request.body);
    if (!await registry.rename(request.params.id, name)) throw new RuntimeError('NODE_NOT_FOUND', '没有这台机器，可能已经被移除。', 404);
    return hub.summaries().find(node => node.id === request.params.id);
  });
  app.delete<{ Params: { id: string } }>('/api/nodes/:id', manage, async request => {
    const { id } = request.params;
    if (!await registry.remove(id)) throw new RuntimeError('NODE_NOT_FOUND', '没有这台机器，可能已经被移除。', 404);
    hub.disconnect(id);
    await dispatches.nodeRemoved(id);
    return { removed: true };
  });
  app.post<{ Params: { id: string } }>('/api/nodes/:id/dispatches', manage, async (request, reply) => {
    const { waitForNode, ...input } = nodeDispatchInputSchema.extend({ waitForNode: z.boolean().default(false) }).parse(request.body);
    return reply.code(202).send(await dispatches.create(request.params.id, input, waitForNode));
  });
  app.delete<{ Params: { id: string } }>('/api/nodes/dispatches/:id', manage, async request => dispatches.cancel(request.params.id));

  // 口令本身就是凭据，这个接口不要求登录（见 app.ts 的豁免规则）。
  app.post(NODE_JOIN_PATH, { bodyLimit: 4_096 }, async (request, reply) => {
    if (request.headers.origin !== undefined) throw new RuntimeError('ORIGIN_NOT_ALLOWED', '加入口令只能由 dutydeck node join 使用。', 403);
    const input = joinRequestSchema.parse(request.body);
    const protocol = negotiateProtocol(input.protocol);
    if ('message' in protocol) throw new RuntimeError('NODE_PROTOCOL_UNSUPPORTED', protocol.message, 409);
    const node = await registry.redeem(input, id => reservedIds.includes(id));
    reply.header('Cache-Control', 'no-store');
    return { nodeId: node.id, name: node.name, publicKey: registry.identity.publicKey };
  });
  registerUpgradeRoute(app, {
    matches: request => request.url === NODE_CONNECT_PATH,
    handle: (request, socket, head) => hub.handleUpgrade(request, socket, head)
  });
  app.addHook('onListen', async () => { link.start(); if (chatEnabled) chat?.start(); });
  app.addHook('preClose', async () => { link.stop(); hub.close(); await chat?.close(); });
}
