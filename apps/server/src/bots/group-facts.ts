// 一个群的名字和是否外部群，以及这个群单独的设置。都存在 config KV：没同步过、没有群绑定的群也要能判断，
// 重启后不丢。写入方是群同步与单群核验（lark/groups/management.ts）、机器人入群事件和外部发送人的消息。

import { LarkServiceError } from './errors.js';
import { larkGroupOptionsSchema, type ConfigRepository, type GroupExternalStatus, type LarkGroupOptions, type StoredLarkConfig } from '@dutydeck/shared';

export interface LarkChatFacts {
  name?: string;
  /** 平台没给这个标记时缺省，按未知处理，不当作内部群。 */
  external?: boolean;
  /** 私聊不分内外部，也不会变，核对一次就够。 */
  p2p?: true;
  /** 从没读到过、最近一次核对也失败；不挡下一次核对，留给体检提示。 */
  unread?: true;
  observedAt: string;
  /** external 是更早一次读到的（这次没给标记）时，记那一次的时间；缺省就是 observedAt。 */
  externalAt?: string;
}

/** 群身份核验结果的有效期；过期后下次用到时重新核验。 */
export const groupFactTtlMs = 60 * 60_000;
/** external 这个标记是什么时候从平台读到的。 */
export const externalReadAt = (facts: LarkChatFacts) => Date.parse(facts.externalAt ?? facts.observedAt);
/** 有效期内核实过是内部群。给看其他群的内容前用它判断；能不能响应、发不发消息不看有效期，见 groupExternalStatus。 */
export const confirmedInternal = (facts: LarkChatFacts | undefined, now: Date) => facts?.external === false && !facts.p2p && externalReadAt(facts) > now.getTime() - groupFactTtlMs;

export const allChatFactsPrefix = 'lark.chat-facts.';
export const chatFactsPrefix = (appId: string) => `${allChatFactsPrefix}${appId}.`;
export const chatFactsKey = (appId: string, chatId: string) => chatFactsPrefix(appId) + chatId;
export const groupOptionsPrefix = (appId: string) => `lark.group-options.${appId}.`;
export const groupOptionsKey = (appId: string, chatId: string) => groupOptionsPrefix(appId) + chatId;
export const externalNoticeKey = (appId: string, chatId: string) => `lark.external-notice.${appId}.${chatId}`;

/** 私聊过机器人的其他租户的人；只记这些人，查别的群的历史结论时据此拒绝。 */
export const foreignUserKey = (appId: string, openId: string) => `lark.foreign-user.${appId}.${openId}`;

export function parseChatFacts(raw: string | undefined): LarkChatFacts | undefined {
  try { const value = raw ? JSON.parse(raw) as LarkChatFacts : undefined; return typeof value?.observedAt === 'string' ? value : undefined; } catch { return undefined; }
}
/** 读不懂的记录按没有单独设置处理：外部群于是回到机器人设置，默认不响应。 */
export function parseGroupOptions(raw: string | undefined): LarkGroupOptions {
  try { const parsed = larkGroupOptionsSchema.safeParse(raw ? JSON.parse(raw) : {}); return parsed.success ? parsed.data : {}; } catch { return {}; }
}
export const readChatFacts = async (repository: Pick<ConfigRepository, 'get'>, appId: string, chatId: string) => parseChatFacts(await repository.get(chatFactsKey(appId, chatId)));
export const readGroupOptions = async (repository: Pick<ConfigRepository, 'get'>, appId: string, chatId: string) => parseGroupOptions(await repository.get(groupOptionsKey(appId, chatId)));

export const externalGroupDeniedReason = '本机器人不在外部群服务，请联系管理员开启。';
/** 任务开始后群才变成外部群、或放行被收回：结果和过程不再发进群里。 */
export const externalResultWithheldReason = '群里有其他租户的成员，按当前设置结果没有发到群里';
const externalResultWithheldCode = 'LARK_RESULT_WITHHELD';
export const externalResultWithheld = () => new LarkServiceError(externalResultWithheldCode, externalResultWithheldReason, 403);
export const isExternalResultWithheld = (error: unknown) => error instanceof LarkServiceError && error.code === externalResultWithheldCode;

/**
 * 是不是外部群、此刻要不要因此不响应。
 * 未知时不拒绝：应用缺权限或查询失败不能让一直在用的内部群停摆；发送人来自别的租户的消息由入口另行拒绝。
 */
export function groupExternalStatus(config: Pick<StoredLarkConfig, 'externalGroupAccess'>, facts: LarkChatFacts | undefined, options: LarkGroupOptions): GroupExternalStatus {
  const state = facts?.p2p || facts?.external === false ? 'internal' : facts?.external ? 'external' : 'unknown';
  return { state, ...(options.externalAccess ? { override: options.externalAccess } : {}),
    denied: state === 'external' && !externalGroupAllowed(config, options) };
}
export const externalGroupAllowed = (config: Pick<StoredLarkConfig, 'externalGroupAccess'>, options: LarkGroupOptions) =>
  (options.externalAccess ?? config.externalGroupAccess ?? 'deny') === 'allow';
