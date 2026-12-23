import type { ConfigRepository } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { jsonSha256 } from '../../platform/hash.js';
import type { LarkCardService } from '../api/client.js';
import { isLarkDeterministicFailure } from '../api/gate.js';
import { sendLarkPrivateText } from '../delivery/private-text.js';
import type { LarkGroupManager } from './management.js';

/** 内容本来要发到哪里，以及没发成时私信给谁。sessionId 给出时附上网页入口。 */
export interface LarkNoticePlace { appId: string; chatId: string; chatType?: string; openId?: string; senderType?: string; sessionId?: string }
export interface ExternalWithholdDeps {
  store: ConfigRepository;
  groups?: Pick<LarkGroupManager, 'externalStatus'>;
  client(config: StoredLarkConfig): Pick<LarkCardService, 'callOpenApi'>;
  log?: { warn(details: unknown, message: string): void };
}
/** 同一条提醒的私信暂时发不出去时最多试几次。 */
const maxTellAttempts = 5;

/**
 * 这个群此刻明确是外部群、且当前设置不许在里面响应。任务开始后群才变成外部群、或管理员收回放行时，据此不再把内容发进群。
 * 私聊、身份未知、查询失败都返回 false：内容必须照常送达，不能因为查不到就丢。
 */
export async function externalGroupDenied(deps: Pick<ExternalWithholdDeps, 'store' | 'groups' | 'log'>, { appId, chatId, chatType = 'group' }: Pick<LarkNoticePlace, 'appId' | 'chatId' | 'chatType'>, readOnly = false): Promise<boolean> {
  if (chatType === 'p2p' || !deps.groups) return false;
  try {
    const config = await readLarkConfig(deps.store, appId);
    return Boolean(config && (await deps.groups.externalStatus(config, chatId, { readOnly })).denied);
  } catch (error) {
    deps.log?.warn({ error, chatId }, '核对群是不是外部群失败，按可以发送处理');
    return false;
  }
}

/** 私信发起人。平台明确拒绝（例如对方没和机器人私聊过）时只记日志；暂时发不出去时抛出。机器人或网页发起的没有人可私信。 */
export async function tellLarkRequester(service: Pick<LarkCardService, 'callOpenApi'>, requester: Pick<LarkNoticePlace, 'openId' | 'senderType'>, idempotencyKey: string, text: string, log?: ExternalWithholdDeps['log']) {
  if (!requester.openId?.startsWith('ou_') || isBotSenderType(requester.senderType)) return;
  try { await sendLarkPrivateText(service, requester.openId, text, idempotencyKey); }
  catch (error) {
    if (!isLarkDeterministicFailure(error)) throw error;
    log?.warn({ error, openId: requester.openId }, '内容没有发进外部群，私信发起人也被飞书拒绝');
  }
}

/**
 * 服务主动要发进群里的一条提醒：群此刻是不许响应的外部群时不发，改为私信发起人，同一个 key 只说一次（落库，重启后也不重复）。
 * 返回 false 表示照常发进群。私信暂时发不出去时抛出，由调用方按原来的方式重试；试满次数后不再说，仍返回 true。
 * text 由调用方保证不带命令、问题或结果的原文。
 */
export async function withholdLarkNotice(deps: ExternalWithholdDeps, place: LarkNoticePlace, key: string, text: string): Promise<boolean> {
  if (!await externalGroupDenied(deps, place)) return false;
  const digest = jsonSha256([place.appId, key]).slice(0, 40), marker = `lark.withheld.${place.appId}.${digest}`;
  const seen = await deps.store.get(marker);
  const attempts = seen === 'done' ? maxTellAttempts : Number(seen ?? 0);
  if (attempts >= maxTellAttempts) return true;
  const config = await readLarkConfig(deps.store, place.appId);
  if (!config) return true;
  const base = config.webBaseUrl?.replace(/\/$/, '');
  try {
    await tellLarkRequester(deps.client(config), place, `withheld_${digest}`,
      `${text}\n\n这条提醒没有发到群里：那个群现在有其他租户的成员，按当前设置机器人不在外部群里响应。${place.sessionId ? base ? `\n\n在网页里查看：${base}/sessions/${encodeURIComponent(place.sessionId)}` : '\n\n请联系机器人管理员在网页控制台查看。' : ''}`, deps.log);
  } catch (error) {
    await deps.store.set(marker, String(attempts + 1));
    if (attempts + 1 < maxTellAttempts) throw error;
    deps.log?.warn({ error, chatId: place.chatId }, '内容没有发进外部群，私信发起人多次失败，不再重试');
    return true;
  }
  await deps.store.set(marker, 'done');
  return true;
}
