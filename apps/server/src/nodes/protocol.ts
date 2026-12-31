import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { z } from 'zod';
import { nodeCapabilities, nodeDispatchInputSchema, nodeInfoSchema, taskStatuses, workspaceModes } from '@dutydeck/shared';

/** 本版本能说的协议范围；双方取都支持的最高版本，没有交集就拒绝并提示升级哪一边。 */
export const nodeProtocol = { min: 1, max: 1 } as const;
export const NODE_CONNECT_PATH = '/api/node-link/connect';
export const NODE_JOIN_PATH = '/api/node-link/join';
/** 主服务自己调用的接口。转发给浏览器的请求总是落在 /api/ 下，碰不到它们。 */
export const NODE_SYNC_PATH = '/node/v1/sync';
export const NODE_DISPATCH_PATH = '/node/v1/dispatch';
/** 这套数据库作为远端机器时的安装编号，存在配置里。 */
export const INSTALLATION_KEY = 'nodes.link.installation_id';

export type ProtocolRange = { min: number; max: number };
export const protocolRangeSchema = z.object({ min: z.number().int().min(1).max(1_000), max: z.number().int().min(1).max(1_000) });
export function negotiateProtocol(remote: ProtocolRange, local: ProtocolRange = nodeProtocol): { version: number } | { message: string } {
  const version = Math.min(remote.max, local.max);
  if (version >= remote.min && version >= local.min) return { version };
  return { message: remote.max < local.min
    ? '这台机器上的 Dutydeck 版本太旧，主服务不再支持它的连接协议。请在这台机器上运行 dutydeck update 后重试。'
    : '主服务的 Dutydeck 版本太旧，不支持这台机器的连接协议。请先升级主服务。' };
}

/** 两边各持有一对 Ed25519 密钥：私钥从不离开本机，对方只保存公钥。密钥都用 base64url 的 DER。 */
export interface KeyPair { publicKey: string; privateKey: string }
export function createKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url')
  };
}
const key = z.string().regex(/^[A-Za-z0-9_-]{40,200}$/);
export const publicKeySchema = key.refine(value => {
  try { return createPublicKey({ key: Buffer.from(value, 'base64url'), type: 'spki', format: 'der' }).asymmetricKeyType === 'ed25519'; }
  catch { return false; }
}, 'Invalid Ed25519 public key');
export const privateKeySchema = key;
export const publicKeyFingerprint = (publicKey: string) => createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest().subarray(0, 16).toString('base64url');

export interface HandshakeFacts { protocol: number; nodeId: string; installationId: string; nodeNonce: string; mainNonce: string }
/** 签名内容带上角色和双方的随机数：一边的签名不能拿去冒充另一边，也不能重放到下一次连接。 */
const transcript = (role: 'main' | 'node', facts: HandshakeFacts) => Buffer.from(JSON.stringify(['dutydeck-node-link', role, facts.protocol, facts.nodeId, facts.installationId, facts.nodeNonce, facts.mainNonce]));
export const signHandshake = (role: 'main' | 'node', facts: HandshakeFacts, privateKey: string) =>
  sign(null, transcript(role, facts), createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), type: 'pkcs8', format: 'der' })).toString('base64url');
export const verifyHandshake = (role: 'main' | 'node', facts: HandshakeFacts, publicKey: string, signature: string) => {
  try { return verify(null, transcript(role, facts), createPublicKey({ key: Buffer.from(publicKey, 'base64url'), type: 'spki', format: 'der' }), Buffer.from(signature, 'base64url')); }
  catch { return false; }
};
export const createNonce = () => randomBytes(24).toString('base64url');

/** 加入口令 = 一次性随机串 + 主服务公钥指纹；机器据指纹确认换到的公钥确实来自签发口令的主服务。 */
export function createJoinCode(mainPublicKey: string) {
  const secret = randomBytes(24).toString('base64url');
  return { code: `${secret}.${publicKeyFingerprint(mainPublicKey)}`, hash: hashJoinSecret(secret) };
}
export const hashJoinSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');
export function parseJoinCode(code: string): { secret: string; fingerprint: string } | undefined {
  const match = /^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{22})$/.exec(code.trim());
  return match ? { secret: match[1]!, fingerprint: match[2]! } : undefined;
}

const nonce = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
export const nodeIdSchema = z.string().regex(/^node-[a-f0-9]{8}$/);
export const joinRequestSchema = z.object({ secret: z.string().regex(/^[A-Za-z0-9_-]{32}$/), publicKey: publicKeySchema, name: z.string().max(255), protocol: protocolRangeSchema }).strict();
export const joinResponseSchema = z.object({ nodeId: nodeIdSchema, name: z.string().min(1).max(80), publicKey: publicKeySchema });

export const nodeHandshakeMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), protocol: protocolRangeSchema, nodeId: nodeIdSchema, installationId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/), nonce }).strict(),
  z.object({ type: z.literal('auth'), signature }).strict()
]);
export const mainHandshakeMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('challenge'), protocol: z.number().int(), nonce, signature }),
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('reject'), code: z.string().max(100), message: z.string().max(1_000) })
]);
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const HANDSHAKE_MAX_BYTES = 4_096;

/** 一次心跳最多核对这么多项。 */
export const MAX_SYNC_DISPATCHES = 200;
export const syncRequestSchema = z.object({ dispatches: z.array(z.string().max(64)).max(MAX_SYNC_DISPATCHES) }).strict();
export const dispatchOutcomeSchema = z.object({
  id: z.string().max(64),
  state: z.enum(['accepted', 'failed', 'unknown']),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
  taskStatus: z.enum(taskStatuses).optional(),
  workspaceMode: z.enum(workspaceModes).optional(),
  error: z.string().max(2_000).optional()
});
export type DispatchOutcome = z.infer<typeof dispatchOutcomeSchema>;
export const syncResponseSchema = z.object({ info: nodeInfoSchema, dispatches: z.array(dispatchOutcomeSchema).max(MAX_SYNC_DISPATCHES) });
export const dispatchRequestSchema = z.object({ createdAt: z.string().datetime(), input: nodeDispatchInputSchema }).strict();
/** 主服务保留完整派活记录的时间，也是任务最多等多久；之后只留编号、内容摘要和去向，旧编号不会再当作新任务执行。 */
export const DISPATCH_RETENTION_MS = 30 * 24 * 60 * 60_000;

export const nodeCapabilitySchema = z.enum(nodeCapabilities);
