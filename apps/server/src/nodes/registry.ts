import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { nodeInfoSchema, nodeNameSchema, RuntimeError, type ConfigRepository, type NodeInfo } from '@dutydeck/shared';
import { createJoinCode, createKeyPair, hashJoinSecret, nodeIdSchema, privateKeySchema, publicKeySchema, type KeyPair } from './protocol.js';

const REGISTRY_KEY = 'nodes.registry';
export const JOIN_CODE_TTL_MS = 10 * 60_000;
const MAX_NODES = 64;
const MAX_JOIN_CODES = 20;

const nodeRecordSchema = z.object({
  id: nodeIdSchema, name: nodeNameSchema, publicKey: publicKeySchema, createdAt: z.string(),
  /** 首次连上时记下的安装编号；同一份凭据被复制到另一套数据库上时拒绝连接，避免一次派活在两台机器上各跑一遍。 */
  installationId: z.string().optional(), lastSeenAt: z.string().optional(), info: nodeInfoSchema.optional()
});
export type NodeRecord = z.infer<typeof nodeRecordSchema>;
const registrySchema = z.object({
  version: z.literal(1), identity: z.object({ publicKey: publicKeySchema, privateKey: privateKeySchema }),
  joinCodes: z.array(z.object({ hash: z.string(), name: nodeNameSchema.optional(), expiresAt: z.number() })), nodes: z.array(nodeRecordSchema)
});
type Registry = z.infer<typeof registrySchema>;

/**
 * 主服务登记的远端机器。整份记录放在一个配置键里，由本进程独占写入：先在内存里改，再落盘，
 * 落盘失败就退回原值。口令只存哈希；兑换时先删口令再登记，同一个口令并发兑换只有一次成功。
 */
export class NodeRegistry {
  private state: Registry;
  private saving: Promise<unknown> = Promise.resolve();

  private constructor(private readonly config: ConfigRepository, state: Registry, private readonly now: () => number) { this.state = state; }

  static async load(config: ConfigRepository, now: () => number = Date.now): Promise<NodeRegistry> {
    const stored = await config.get(REGISTRY_KEY);
    return new NodeRegistry(config, stored ? registrySchema.parse(JSON.parse(stored)) : { version: 1, identity: createKeyPair(), joinCodes: [], nodes: [] }, now);
  }

  get identity(): KeyPair { return this.state.identity; }
  list(): readonly NodeRecord[] { return this.state.nodes; }
  find(id: string): NodeRecord | undefined { return this.state.nodes.find(node => node.id === id); }

  private update<T>(change: (draft: Registry) => T): Promise<T> {
    const run = this.saving.then(async () => {
      const draft = structuredClone(this.state);
      const result = change(draft);
      await this.config.set(REGISTRY_KEY, JSON.stringify(draft));
      this.state = draft;
      return result;
    });
    this.saving = run.catch(() => {});
    return run;
  }

  createJoinCode(name?: string): Promise<{ code: string; expiresAt: string }> {
    return this.update(draft => {
      const now = this.now();
      const { code, hash } = createJoinCode(draft.identity.publicKey);
      draft.joinCodes = draft.joinCodes.filter(item => item.expiresAt > now);
      if (draft.joinCodes.length >= MAX_JOIN_CODES) throw new RuntimeError('NODE_JOIN_CODES_FULL', '还没用掉的加入口令太多，请等它们过期后再签发。', 429);
      const expiresAt = now + JOIN_CODE_TTL_MS;
      draft.joinCodes.push({ hash, ...(name ? { name } : {}), expiresAt });
      return { code, expiresAt: new Date(expiresAt).toISOString() };
    });
  }

  redeem(input: { secret: string; publicKey: string; name: string }, reserved: (id: string) => boolean): Promise<NodeRecord> {
    // 先只读比对：未登录的请求带着错误口令打进来时不写库。
    const hash = hashJoinSecret(input.secret);
    const valid = (state: Registry) => state.joinCodes.find(item => item.hash === hash && item.expiresAt > this.now());
    const refused = () => new RuntimeError('NODE_JOIN_CODE_INVALID', '加入口令无效：可能已经用过、已过期，或抄错了。请在主服务上重新签发一个。', 401);
    if (!valid(this.state)) return Promise.reject(refused());
    return this.update(draft => {
      const code = valid(draft);
      if (!code) throw refused();
      if (draft.nodes.length >= MAX_NODES) throw new RuntimeError('NODE_LIMIT_REACHED', `最多接入 ${MAX_NODES} 台机器，请先移除不用的。`, 409);
      draft.joinCodes = draft.joinCodes.filter(item => item !== code);
      let id: string;
      do id = `node-${randomBytes(4).toString('hex')}`; while (reserved(id) || draft.nodes.some(node => node.id === id));
      const offered = nodeNameSchema.safeParse(input.name.slice(0, 80));
      const node: NodeRecord = { id, name: code.name ?? (offered.success ? offered.data : id), publicKey: input.publicKey, createdAt: new Date(this.now()).toISOString() };
      draft.nodes.push(node);
      return node;
    });
  }

  private change(id: string, patch: (node: NodeRecord) => void): Promise<NodeRecord | undefined> {
    return this.update(draft => {
      const node = draft.nodes.find(item => item.id === id);
      if (node) patch(node);
      return node;
    });
  }
  rename(id: string, name: string) { return this.change(id, node => { node.name = name; }); }
  bindInstallation(id: string, installationId: string) { return this.change(id, node => { node.installationId ??= installationId; }); }
  recordSeen(id: string, at: number, info?: NodeInfo) { return this.change(id, node => { node.lastSeenAt = new Date(at).toISOString(); if (info) node.info = info; }); }
  remove(id: string): Promise<boolean> {
    return this.update(draft => {
      const before = draft.nodes.length;
      draft.nodes = draft.nodes.filter(node => node.id !== id);
      return draft.nodes.length < before;
    });
  }
}
