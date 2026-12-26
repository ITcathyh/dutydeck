import { randomUUID } from 'node:crypto';
import { RuntimeError, serialByKey, type ApprovalRule, type ApproverRole, type ConfigRepository, type ChannelMappingRepository, type ExternalOperation, type OperationContent } from '@dutydeck/shared';
import { executionTaskId } from '@dutydeck/shared/execution';
import { matchOperationRules, possibleOperationRules } from '@dutydeck/shared/role-boundary';
import { hasRiskDenial, secretGuardFinding } from '@dutydeck/shared/secret-guard';
import { testRegexWithTimeout } from '@dutydeck/acp-client/regex-timeout';
import { allowedHighRiskActor, defaultHighRiskPattern } from '../../policy/high-risk.js';
import { operationDigest } from '../../policy/role-boundary.js';
import type { LarkRiskRequest } from '../agent-tools/command.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import { categoryApprovers, turnContributors } from './category-approvers.js';
import type { CoordinatorState } from './state.js';
import type { ButtonSource } from '../handlers/button-context.js';
import type { LarkNoticePlace } from '../groups/external-withhold.js';
import type { LarkRuntime } from '../listener/runtime.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { isLarkMessageUnupdatable } from '../cards/renderer-errors.js';
import { larkCardDateTime } from '../cards/status.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { clipCardField, escapeCardInline, textFence } from '../../bots/card/card-elements.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { findLarkThreadContinuation, findPersistedLarkSession } from '../session/resolver.js';

const maxRejectionNoticeAttempts = 5;
/** 一张卡连续更新失败多少次后不再试；点击时会重新核对，卡面旧一点不影响结果。 */
const maxCardUpdateAttempts = 10;
/** 确认人要看到完整内容才能批准，超过这个长度的操作不发卡，让 Agent 拆小或写成脚本。 */
const maxOperationLength = 3_000;
/** 批准后留给会话收尾并开始续跑的时间。 */
const continuationWindowMs = 60 * 60_000;
const approverRoleLabels: Record<ApproverRole, string> = { bot_admin: '机器人管理员', group_operator: '能处理本群任务的成员', group_high_risk: '有本群高危授权的成员' };

type Status = 'pending' | 'approved' | 'rejected' | 'expired' | 'ended' | 'started' | 'undeliverable'
  /** 确认规则改了，这条确认不再算数。 */
  | 'superseded';
interface Recipient { openId: string; name: string; uuid: string; cardId?: string; attempted?: boolean; rendered?: string; updateFailures?: number }
/** 按类别确认的那一次操作。command 保存完整内容，digest 认定是不是同一件事。 */
export interface CategoryApproval {
  ruleId: string; name: string; digest: string; kind: 'command' | 'tool'; tool: string; cwd: string; onTimeout: ApprovalRule['onTimeout'];
  external?: ExternalOperation;
  /** 插件声明的类别和宿主解析出的资源：前者用来按当前规则重新匹配，后者写在卡上。 */
  declared?: string; resources?: string[];
  /** 申请时已经中途插话补充的人：写在卡上。能不能批准按点击那一刻的名单算。 */
  contributors?: Array<{ openId: string; name: string }>;
  /** 判断不出属于哪一类，按可能涉及的规则处理。 */
  uncertain?: boolean;
  /** 已经放行的那一次调用；有值后不再放行第二次。 */
  consumed?: { useId?: string; at: number };
}
export interface RiskApproval extends Omit<LarkRiskRequest, 'turnToken' | 'operation'> {
  category?: CategoryApproval;
  appId: string; scopeId: string; event: LarkMessageEvent; requester: string; chat: string; link: string;
  status: Status; createdAt: number; expiresAt: number; recipients: Recipient[]; continuationTaskId: string;
  runId?: string; startedAttempt?: string;
  /** 同一轮又有了新申请时，还有通知或旧卡没处理完的上一条另存一份，这里是它的编号。 */
  archived?: string;
  rejectionNoticeFailures?: number; rejectionNoticeAbandoned?: boolean;
  decision?: { actor: string; name: string; at: number; approved: boolean; /** 做决定那一刻中途补充过的人。 */ contributors?: string[] }; waiting?: boolean; notified?: boolean;
}
export const riskApprovalKey = (appId: string, taskId: string) => `lark.risk-approval.${appId}.${taskId}`;
const recordKey = (r: RiskApproval) => riskApprovalKey(r.appId, r.archived ? `${r.taskId}:${r.archived}` : r.taskId);
/** 另存的旧申请用自己的锁，处理它不耽误同一轮的新申请。 */
const lockKey = (r: RiskApproval) => r.archived ?? r.taskId;
export const riskMessageId = (id: string) => 'risk_approval_' + id;
/** 续跑任务的请求键里带着它接续的那条确认；键由服务端生成，Agent 改不了。 */
const continuedApproval = (appId: string, key: string | undefined) => key?.startsWith(`lark:${appId}:${riskMessageId('')}`) ? key.slice(`lark:${appId}:${riskMessageId('')}`.length).replace(/:\d+$/, '') : undefined;
export function readRiskApproval(store: ConfigRepository, appId: string, taskId: string) {
  return store.get(riskApprovalKey(appId, taskId)).then(raw => raw ? JSON.parse(raw) as RiskApproval : undefined);
}
export const riskContinuationText = (r: RiskApproval) => r.category ? [
  `${r.decision!.actor ? `${r.decision!.name} 批准了` : '等待确认的时间已到，按规则自动放行了'}这一次「${r.category.name}」操作。请原样执行下面这一${r.category.external ? '条 dutydeck agent 命令（前面照常带上本轮的 --turn）' : r.category.kind === 'command' ? '条命令' : `次 ${r.category.tool} 调用`}，只放行一次；内容${r.category.cwd ? '或目录' : ''}有任何变化都要重新确认。`,
  ...(r.category.cwd ? [`执行目录：${r.category.cwd}`] : []), textFence(r.command), '执行后继续完成原请求。'
].join('\n') : `管理员 ${r.decision!.name} 已批准本次请求中的高危操作（${r.summary}）。继续完成原请求；本轮的高危命令已放行。`;
export async function riskOriginalSession(r: RiskApproval, config: StoredLarkConfig, runtime: Pick<LarkRuntime, 'listSessions' | 'listAgents'>, mappings: ChannelMappingRepository) {
  const current = await findPersistedLarkSession(runtime, config, r.event.chatId, r.event.chatType, r.scopeId, mappings)
    ?? await findLarkThreadContinuation(runtime, config, r.event, r.scopeId, mappings);
  return current?.id === r.sessionId && current.runId === r.runId && !current.archivedAt && !['stopped', 'failed'].includes(current.state);
}
/** 当前规则里管这次操作的那一条。没有命中但判断不出类别时，取可能涉及的那条，known 为假。 */
function currentRule(config: StoredLarkConfig, operation: OperationContent) {
  const [known] = matchOperationRules(config.approvalRules, operation);
  return { rule: known ?? possibleOperationRules(config.approvalRules, operation)[0], known: Boolean(known) };
}
const recordedOperation = ({ category, command }: RiskApproval): OperationContent => {
  const { kind, tool, cwd, declared, external } = category!;
  return { kind, name: tool, text: command, cwd, ...(declared ? { category: declared } : {}), ...(external ? { external } : {}) };
};
/** 拒绝，以及类别确认到期、作废或发不出去，要在原话题里告诉发起人一次。 */
const needsNotice = (r: RiskApproval) => (r.status === 'rejected' || r.status === 'superseded' || ['expired', 'undeliverable'].includes(r.status) && r.category !== undefined) && !r.notified && !r.rejectionNoticeAbandoned;
const renderedStatus = (r: RiskApproval) => r.status + (r.waiting && r.status === 'approved' ? ':waiting' : '');
/** 决定已经落库，但还有通知没送到，或卡片没更新成最新状态。 */
const unfinished = (r: RiskApproval) => needsNotice(r) || r.recipients.some(user => user.cardId && user.rendered !== renderedStatus(r));
/** 对账还要接着处理的记录。 */
const isOpen = (r: RiskApproval) => ['pending', 'approved'].includes(r.status) || unfinished(r);
/** 收到卡的人里，有没有人在这份确认人名单上。 */
const reached = (r: RiskApproval, names: Map<string, string>) => r.recipients.some(user => user.cardId && names.has(user.openId));
/** 同上，卡还没发完时，还没轮到的人也算。 */
const reaches = (r: RiskApproval, names: Map<string, string>) => reached(r, names) || r.recipients.some(user => !user.attempted && names.has(user.openId));
const unavailable = () => new RuntimeError('RISK_APPROVER_UNREACHABLE', '没有可送达的管理员', 409);
function label(r: RiskApproval) {
  switch (r.status) {
    case 'approved': case 'started': return `已批准 · ${r.decision!.name} · ${larkCardDateTime(r.decision!.at)}`;
    case 'rejected': return `已拒绝 · ${r.decision!.name}`;
    case 'expired': return r.category && !r.decision ? '到期没有人确认，已拒绝' : '已过期，请重新发起';
    case 'superseded': return '确认规则或确认人已变化，这次确认已作废';
    case 'ended': return '原会话已结束，请重新发起';
    default: return r.category ? `「${r.category.name}」待确认` : '高危操作待批准';
  }
}
function card(r: RiskApproval) {
  const plain = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
  const elements: Record<string, unknown>[] = [];
  if (r.category) {
    const { external, uncertain } = r.category;
    elements.push(plain('发起人：' + r.requester), plain('群：' + r.chat), ...(r.link ? [{ tag: 'markdown', content: `[原消息](${r.link})` }] : []),
      ...(r.category.contributors ? [plain('中途补充的人：' + r.category.contributors.map(person => person.name).join('、'))] : []),
      plain('操作类别：' + r.category.name), ...(r.summary ? [plain('Agent 的说明：' + r.summary)] : []),
      ...(external ? [...(uncertain ? [plain('没能判断这次操作属于哪一类，所以按这条规则请你确认，请看完整命令。')] : []),
        plain('外部系统：' + external.system), plain('操作：' + (external.operation?.label ?? '没能判断')), plain('资源：' + (external.resources.join('、') || '没能判断')), plain('使用的身份：' + external.identity.label)]
        : r.category.kind === 'tool' ? [plain('工具：' + r.category.tool), ...(r.category.resources?.length ? [plain('资源：' + r.category.resources.join('、'))] : [])] : []),
      ...(r.category.cwd ? [plain('执行目录：' + r.category.cwd)] : []),
      { tag: 'markdown', content: `${external || r.category.kind === 'command' ? '命令' : '参数'}：\n\n` + textFence(r.command) });
    if (r.status === 'pending') {
      elements.push(plain('可以确认的人：' + r.recipients.map(user => user.name).join('、')),
        plain(`有效至：${larkCardDateTime(r.expiresAt)}，到期没有人处理会${r.category.onTimeout === 'approve' ? '自动放行' : '自动拒绝'}`));
      for (const [value, text] of [['approve', '批准这一次'], ...(external ? [] : [['approve_session', '本会话允许相同操作']]), ['reject', '拒绝']] as Array<[string, string]>) elements.push({ tag: 'button',
        type: value === 'approve' ? 'primary' : 'default', text: { tag: 'plain_text', content: text },
        behaviors: [{ type: 'callback', value: { risk_request: r.taskId, decision: value } }] });
    } else if (r.status === 'approved' && r.waiting) elements.push(plain('等会话里的任务结束后继续'));
  } else if (r.status === 'pending') {
    elements.push(plain('发起人：' + r.requester), plain('群：' + r.chat),
      { tag: 'markdown', content: `[原消息](${r.link})` }, plain('要做：' + r.summary),
      { tag: 'markdown', content: '命令：\n\n' + textFence(clipCardField(r.command, 600)) },
      plain('有效至：' + larkCardDateTime(r.expiresAt)));
    for (const [value, text] of [['approve', '批准本次'], ['reject', '拒绝']]) elements.push({ tag: 'button',
      type: value === 'approve' ? 'primary' : 'default', text: { tag: 'plain_text', content: text },
      behaviors: [{ type: 'callback', value: { risk_request: r.taskId, decision: value } }] });
  } else if (r.status === 'approved' && r.waiting) elements.push(plain('等会话里的后台任务结束后继续'));
  return { schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: label(r) } }, body: { elements } };
}

export class LarkRiskApprovals {
  private readonly locks = new Map<string, Promise<unknown>>();
  constructor(private readonly host: CoordinatorState, private readonly resume: (r: RiskApproval, config: StoredLarkConfig) => Promise<void>,
    /** 见 core.withholdNotice：外部群不许响应时私信发起人并返回 true。 */
    private readonly withhold?: (place: LarkNoticePlace, key: string, text: string) => Promise<boolean>) {}
  /** 「本会话允许相同操作」：会话 → 内容摘要 → 批准人。只放在内存里，服务重启后失效。 */
  private readonly grants = new Map<string, Map<string, string>>();
  private get store() { return this.host.workflowOptions.store; }
  private async save(record: RiskApproval, old: string | undefined, replaced?: RiskApproval) {
    const key = recordKey(record), next = JSON.stringify(record);
    if (!await (replaced ? this.store.compareAndSetBatch!([{ key, expected: old }], [{ key, value: next }, { key: recordKey(replaced), value: JSON.stringify(replaced) }])
      : this.store.compareAndSet!(key, old, next))) throw new RuntimeError('RISK_APPROVAL_CHANGED', '审批记录已更新，请刷新。', 409);
    return next;
  }
  private async authorized(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string, id: string) {
    if (!config.highRiskAllowedUsers.length && !config.highRiskAllowedEmails.length) return false;
    if (!await allowedHighRiskActor(config, id, actor => this.host.service.getUserEmails(actor), this.host.log, 'throw')) return false;
    if (event.chatType !== 'group') return true;
    const group = await this.host.groupManager?.authorize(config.appId, event.chatId, id, 'high_risk.execute', sessionId, { taskRequesterOpenId: event.senderOpenId });
    return group?.allowed ?? !config.managedGroup;
  }
  /**
   * 此刻能确认这条申请的人。再次申请、发卡、点击、到期和使用批准都以这份名单为准：
   * 管它的规则换了就一个都没有；规则不允许本人确认时，发起人和中途补充的人（contributors）不算。
   */
  private async approversOf(r: RiskApproval, config: StoredLarkConfig, contributors: string[]) {
    const { rule } = currentRule(config, recordedOperation(r));
    return rule?.id === r.category!.ruleId ? categoryApprovers(this.host.groupManager, rule, config, r.event, r.actorId, ...contributors) : new Map<string, string>();
  }
  /** 到期能不能自动放行：规则仍这样要求，而且现在的确认人里至少有一个收到过卡。 */
  private async autoReleases(r: RiskApproval, config: StoredLarkConfig, contributors: string[]) {
    const { rule, known } = currentRule(config, recordedOperation(r));
    return known && rule!.onTimeout === 'approve' && reached(r, await this.approversOf(r, config, contributors));
  }
  /** 已经批准的这一条按当前规则还算不算数。批准之后才插话的人不影响已经做出的决定。 */
  private async stillApproved(r: RiskApproval, config: StoredLarkConfig) {
    const { actor, contributors = [] } = r.decision!;
    return actor ? (await this.approversOf(r, config, contributors)).has(actor) : this.autoReleases(r, config, contributors);
  }
  private displayName(id: string) {
    return this.host.service.getContactUser(id, 'open_id').then(user => user?.name || id, () => id);
  }
  /**
   * 执行前核对一次类别操作。已批准且内容一致的那一次放行；否则给确认人发卡并让 Agent 停下。
   * 续跑、会话内长期允许和新申请都在这里判断，规则按服务端当前配置重新匹配，不信 Agent 的自报。
   */
  async operate({ turnToken: _turnToken, operation, ...input }: LarkRiskRequest & { operation: NonNullable<LarkRiskRequest['operation']> }, config: StoredLarkConfig, event: LarkMessageEvent, scopeId: string) {
    const { sessionId, taskId, actorId } = input;
    const deny = (reason: string) => ({ decision: 'deny' as const, reason });
    const { rule, known } = currentRule(config, operation);
    const { external } = operation;
    if (!rule) return { decision: 'unmatched' as const };
    const session = await this.host.runtime.getSession(sessionId);
    if (session?.source !== 'lark' || event.senderOpenId !== actorId || event.senderType !== 'user') return deny('这一轮不是由飞书用户本人发起的，不能申请确认。没有执行。');
    const contributors = await turnContributors(this.host, { appId: config.appId, sessionId, taskId });
    const digest = operationDigest(operation);
    const granted = this.grants.get(sessionId)?.get(digest);
    const sessionAllowed = granted && !contributors.unverified && (await categoryApprovers(this.host.groupManager, rule, config, event, actorId, ...contributors.openIds)).has(granted);
    // 插件工具续跑需要记录获批的那一次调用，即使同时批准了会话内的相同操作。
    if (sessionAllowed && !operation.target) return { decision: 'allow' as const };
    const continuationOf = continuedApproval(config.appId, this.host.runtime.getAcceptedTask?.(taskId)?.request?.key);
    if (continuationOf) {
      const released = await serialByKey(this.locks, continuationOf, async () => {
        const r = await readRiskApproval(this.store, config.appId, continuationOf);
        if (r?.category?.digest !== digest || !r.decision?.approved || !['approved', 'started'].includes(r.status) || r.continuationTaskId !== taskId || r.sessionId !== sessionId) return false;
        const valid = sessionAllowed || await this.stillApproved(r, config);
        // 同一次工具调用可能触发多个 Hook，凭调用编号认作一次；换了编号就是第二次执行。
        if (r.category.consumed) return Boolean(valid && operation.useId && r.category.consumed.useId === operation.useId && r.startedAttempt === operation.attemptId);
        const old = JSON.stringify(r);
        if (!valid) {
          // 批准之后规则改了：这次批准作废，下面马上按新规则重新申请，不用另外通知发起人。
          r.status = 'superseded'; r.waiting = false; r.notified = true;
          await this.save(r, old);
          return false;
        }
        r.category.consumed = { ...(operation.useId ? { useId: operation.useId } : {}), at: Date.now() };
        r.status = 'started'; r.waiting = false; if (operation.attemptId) r.startedAttempt = operation.attemptId;
        await this.save(r, old);
        this.host.log.info({ appId: r.appId, sessionId, taskId, approver: r.decision?.actor, category: r.category.name, digest }, '已放行确认过的一次类别操作');
        return true;
      });
      if (released) return { decision: 'allow' as const };
    }
    if (sessionAllowed) return { decision: 'allow' as const };
    // 发起人不能批准自己提出的操作，所以每个补充的人都要认得出来。
    if (contributors.unverified) return deny('这一轮并入的插话里，有人无法核实是真人本人发出的，不能申请确认。没有执行；请告诉用户，由需要操作的人单独发一条新消息。');
    if (redactTraceText(operation.text) !== operation.text) return deny('内容里含有凭据，不能发给别人确认。没有执行；请改成不带凭据的写法。');
    if (operation.text.length > maxOperationLength) return deny(`内容超过 ${maxOperationLength} 个字符，确认人看不全。没有执行；请拆小${external ? '后分几次执行' : '，或写成脚本后再执行'}。`);
    return serialByKey(this.locks, taskId, async () => {
      const raw = await this.store.get(riskApprovalKey(config.appId, taskId));
      const previous = raw ? JSON.parse(raw) as RiskApproval : undefined;
      const same = previous?.category?.digest === digest;
      if (previous?.status === 'approved' && same) return deny('已经批准，本轮结束后会由 Dutydeck 自动继续。请结束本轮，不要重试。');
      if (previous?.status === 'rejected' && same) return deny(`${previous.decision!.name} 拒绝了这次操作。没有执行，不要重试或换写法。`);
      if (previous && ['pending', 'approved', 'started'].includes(previous.status) && !same) return deny('本轮已有一条操作在等确认，处理完才能申请下一条。没有执行；请告诉用户并结束本轮。');
      const names = await categoryApprovers(this.host.groupManager, rule, config, event, actorId, ...contributors.openIds);
      let r = previous?.status === 'pending' && reaches(previous, await this.approversOf(previous, config, contributors.openIds)) ? previous : undefined;
      if (!r) {
        if (!names.size) return deny(`没有可以确认的人（设置的是${[...rule.approvers.users.map(user => user.name || user.openId), ...rule.approvers.roles.map(role => approverRoleLabels[role])].join('、')}${rule.allowSelfApproval ? '' : '，发起人和中途补充的人不能批准自己提出的操作'}）。没有执行，请让管理员检查确认规则。`);
        const messageId = riskMessageId(taskId), createdAt = Date.now();
        r = { ...input, command: operation.text, summary: redactTraceText(input.summary) === input.summary ? input.summary : '', appId: config.appId, runId: session.runId, event, scopeId, createdAt,
          expiresAt: createdAt + rule.timeoutMinutes * 60_000, status: 'pending',
          category: { ruleId: rule.id, name: rule.category.name, digest, kind: operation.kind, tool: operation.name, cwd: operation.cwd,
            // 连类别都没判断出来的操作不能到期自动放行。
            onTimeout: known ? rule.onTimeout : 'reject', ...(external ? { external } : {}),
            ...(operation.category ? { declared: operation.category } : {}), ...(operation.target?.resources.length ? { resources: operation.target.resources } : {}),
            ...(contributors.openIds.length ? { contributors: await Promise.all(contributors.openIds.map(async openId => ({ openId, name: await this.displayName(openId) }))) } : {}), ...(known ? {} : { uncertain: true }) },
          continuationTaskId: executionTaskId('runtime', sessionId, `lark:${config.appId}:${messageId}:1`),
          requester: await this.displayName(actorId),
          chat: event.chatType === 'group' ? (await this.host.service.getChatPreflightInfo(event.chatId).catch(() => undefined))?.name || event.chatId : '私聊',
          // 取不到原消息链接不影响确认，卡上少一个入口而已。
          link: await this.host.service.getMessageLink(larkMessageAnchor(event)).catch(() => ''),
          recipients: await Promise.all(Array.from(names, async ([openId, name]) => ({ openId, name: name || await this.displayName(openId), uuid: randomUUID() }))) };
        // 换了规则，或收到卡的人都不能确认了：旧申请作废和新申请在同一次写入里完成，中途退出时旧的仍在等待。马上重新申请，不用另外通知发起人。
        // 旧申请剩下的通知和旧卡更新由对账单独处理，成不成功都不耽误这一条。
        const ended: RiskApproval | undefined = previous && { ...previous, ...(previous.status === 'pending' ? { status: 'superseded', notified: true } : {}), archived: randomUUID() };
        await this.save(r, raw, ended && unfinished(ended) ? ended : undefined);
        this.host.log.info({ appId: r.appId, sessionId, taskId, actorId, createdAt, category: r.category!.name, digest }, '已登记类别操作确认申请');
      }
      await this.deliver(r, config, true);
      if (r.status !== 'pending') return deny('确认卡发不出去：确认人可能没有打开过这个机器人。没有执行，请让管理员检查确认规则。');
      return deny(`已请 ${r.recipients.filter(user => user.cardId && names.has(user.openId)).map(user => user.name).join('、')} 确认，最晚 ${larkCardDateTime(r.expiresAt)}。没有执行；请告诉用户正在等确认，然后结束本轮，批准后会自动继续。`);
    });
  }
  async request({ turnToken, operation: _operation, ...input }: LarkRiskRequest, config: StoredLarkConfig, event: LarkMessageEvent, scopeId: string) {
    const { sessionId, taskId, actorId, command } = input;
    const session = await this.host.runtime.getSession(sessionId);
    if (session?.source !== 'lark' || event.senderOpenId !== actorId || event.senderType !== 'user' || config.riskControlMode !== 'enforced')
      throw new RuntimeError('RISK_APPROVAL_UNAVAILABLE', '只有启用强制风控的飞书用户请求可以申请。', 403);
    if (!config.highRiskAllowedUsers.length && !config.highRiskAllowedEmails.length) throw unavailable();
    if (await this.authorized(config, event, sessionId, actorId)) throw new RuntimeError('RISK_ALREADY_ALLOWED', '发起人已有高危操作权限。', 409);
    if (redactTraceText(command) !== command || redactTraceText(input.summary) !== input.summary) throw new RuntimeError('RISK_REQUEST_INELIGIBLE', '申请内容含有凭据信息。', 403);
    if (!hasRiskDenial(session.cwd, sessionId, turnToken, command) || secretGuardFinding({ tool_name: 'Bash', tool_input: { command }, cwd: session.cwd })
      || !await testRegexWithTimeout(config.highRiskPattern || defaultHighRiskPattern, command)) throw new RuntimeError('RISK_REQUEST_INELIGIBLE', '只可申请被高危正则拦截的命令。', 403);
    return serialByKey(this.locks, taskId, async () => {
      let r = await readRiskApproval(this.store, config.appId, taskId);
      if (r?.category) throw new RuntimeError('RISK_APPROVAL_PENDING', `本轮已有一条「${r.category.name}」操作申请过确认，请结束本轮后再申请。`, 409);
      if (!r) {
        const names = new Map(config.highRiskAllowedUsers.map(user => [user.openId, user.name || user.openId]));
        for (const email of config.highRiskAllowedEmails) {
          const id = await this.host.service.batchGetIdByEmail(email).catch(() => undefined);
          if (id && !names.has(id)) names.set(id, (await this.host.service.getContactUser(id, 'open_id').catch(() => undefined))?.name || email);
        }
        if (!names.size) throw unavailable();
        const messageId = riskMessageId(taskId);
        const createdAt = Date.now();
        r = { ...input, appId: config.appId, runId: session.runId, event, scopeId, createdAt, expiresAt: createdAt + 86400000, status: 'pending',
          continuationTaskId: executionTaskId('runtime', sessionId, `lark:${config.appId}:${messageId}:1`),
          requester: (await this.host.service.getContactUser(actorId, 'open_id').catch(() => undefined))?.name || actorId,
          chat: event.chatType === 'group' ? (await this.host.service.getChatPreflightInfo(event.chatId).catch(() => undefined))?.name || event.chatId : '私聊',
          link: await this.host.service.getMessageLink(larkMessageAnchor(event)),
          recipients: Array.from(names, ([openId,name]) => ({ openId, name, uuid: randomUUID() })) };
        await this.save(r, undefined);
        this.host.log.info({ appId: r.appId, sessionId, taskId, actorId, createdAt, summary: r.summary, command }, '已登记高危操作审批申请');
      }
      if (r.status === 'pending') await this.deliver(r, config);
      if (r.status === 'undeliverable') throw unavailable();
      if (r.status !== 'pending') throw new RuntimeError('RISK_APPROVAL_DECIDED', label(r), 409);
      return { pendingApproval: true, approvalId: taskId, approvers: r.recipients.filter(user => user.cardId).map(user => user.name) };
    });
  }
  /** told：发不出去时，调用方会直接告诉 Agent，不用再通知发起人。 */
  private async deliver(r: RiskApproval, config: StoredLarkConfig, told = false) {
    let old = JSON.stringify(r);
    const names = r.category && await this.approversOf(r, config, (await turnContributors(this.host, r)).openIds);
    for (const recipient of r.recipients.filter(user => !user.attempted)) {
      try {
        if (names ? names.has(recipient.openId) : await this.authorized(config, r.event, r.sessionId, recipient.openId)) {
          const response = await this.host.service.callOpenApi('/open-apis/im/v1/messages?receive_id_type=open_id', {
            method: 'POST', body: { receive_id: recipient.openId, msg_type: 'interactive', content: JSON.stringify(card(r)), uuid: recipient.uuid } });
          if (response.data?.message_id) { recipient.cardId = response.data.message_id; recipient.rendered = r.status; }
        }
      } catch (error) { this.host.log.warn({ error, taskId: r.taskId, openId: recipient.openId }, '管理员审批卡私聊发送失败'); }
      recipient.attempted = true;
      old = await this.save(r, old);
    }
    if (!r.recipients.some(user => user.cardId)) { r.status = 'undeliverable'; if (told) r.notified = true; await this.save(r, old); }
  }
  private async sessionIdle(id: string) {
    const session = await this.host.runtime.getSession(id);
    return Boolean(session && !session.archivedAt && ['idle', 'completed', 'interrupted'].includes(session.state));
  }
  private async validSession(r: RiskApproval, config: StoredLarkConfig) {
    const effective = this.host.groupManager?.resolved && r.event.chatType === 'group'
      ? await this.host.groupManager.resolved(config, r.event.chatId, true) : config;
    return riskOriginalSession(r, effective, this.host.runtime, this.host.cardMappings);
  }
  async decide(config: StoredLarkConfig, id: string, decision: unknown, operator?: string, source?: ButtonSource) {
    const result = await serialByKey(this.locks, id, async () => {
      const r = await readRiskApproval(this.store, config.appId, id);
      const forSession = decision === 'approve_session';
      let contributors: string[] = [];
      if (r?.category) {
        const warn = (content: string) => ({ type: 'warning', content });
        const recipient = r.recipients.find(user => user.openId === operator);
        if (!operator || !recipient) return warn(`这次操作只能由 ${r.recipients.map(user => user.name).join('、')} 确认，你的点击没有生效。`);
        if (!recipient.cardId || recipient.cardId !== source?.messageId) return warn('请在机器人私聊发给你的那张确认卡上操作，这次点击没有生效。');
        if (!['approve', 'approve_session', 'reject'].includes(String(decision)) || forSession && r.category.external) return warn('无法识别的操作，没有生效。');
        // 发卡之后还可能有人插话，按点击这一刻的名单核对。
        const { openIds, unverified } = await turnContributors(this.host, r);
        const approvers = await this.approversOf(r, config, openIds);
        contributors = openIds;
        if (r.status === 'pending' && Date.now() < r.expiresAt && !reaches(r, approvers)) {
          const old = JSON.stringify(r);
          r.status = 'superseded'; await this.save(r, old);
          await this.advance(r, config);
          return warn('确认规则改了，或收到卡的人都不能确认了（中途补充过要求的人不能确认自己提出的操作），这次操作不再按这张卡确认，点击没有生效。已通知发起人重新申请。');
        }
        if (!approvers.has(operator)) return warn(openIds.includes(operator) ? '你中途补充过这次任务的要求，不能确认自己提出的操作，点击没有生效。请由其他确认人处理。' : '你现在不是这类操作的确认人，点击没有生效。');
        if (unverified && decision !== 'reject') return warn('这次任务中途并入了核实不了是谁发出的消息，不能批准，点击没有生效。可以拒绝，再请发起人重新发一条消息。');
      } else if (!r || !operator || !['approve','reject'].includes(String(decision))
        || !r.recipients.some(user => user.openId === operator && user.cardId && user.cardId === source?.messageId)
        || !await this.authorized(config, r.event, r.sessionId, operator)) return { type: 'warning', content: '你没有批准高危操作的权限' };
      if (r.status === 'pending') {
        const old = JSON.stringify(r);
        const name = r.recipients.find(user => user.openId === operator)!.name;
        const current = await this.validSession(r, config);
        if (Date.now() >= r.expiresAt) r.status = 'expired';
        else if (!current) r.status = 'ended';
        else {
          r.decision = { actor: operator, name, at: Date.now(), approved: decision === 'approve' || forSession, ...(contributors.length ? { contributors } : {}) };
          r.status = r.decision.approved ? 'approved' : 'rejected';
          if (r.category && r.decision.approved) r.expiresAt = Math.max(r.expiresAt, Date.now() + continuationWindowMs);
        }
        await this.save(r, old);
        if (forSession && r.category && r.status === 'approved') {
          if (this.grants.size >= 1_000) this.grants.delete(this.grants.keys().next().value!);
          const allowed = this.grants.get(r.sessionId) ?? new Map<string, string>();
          this.grants.set(r.sessionId, allowed.set(r.category.digest, operator));
        }
        this.host.log.info({ appId: r.appId, taskId: id, result: r.status, operator, at: r.decision?.at, summary: r.summary, command: r.command }, '高危审批决定已保存');
      }
      await this.advance(r, config);
      return { type: 'info', content: label(r) };
    });
    await this.refreshCards(riskApprovalKey(config.appId, id)).catch(error => this.host.log.warn({ error, taskId: id }, '管理员审批卡更新待重试'));
    return result;
  }
  /** 推进一条申请的状态、通知和续跑；卡片另由 refreshCards 更新。 */
  private async advance(r: RiskApproval, config: StoredLarkConfig) {
    if (this.host.stopped) return;
    let old = JSON.stringify(r);
    let ready = false;
    if (r.status === 'approved' || r.status === 'pending') {
      const task = this.host.runtime.getAcceptedTask?.(r.continuationTaskId)?.task;
      if (r.status === 'pending' && r.recipients.every(user => user.attempted && !user.cardId)) r.status = 'undeliverable';
      else if (Date.now() >= r.expiresAt) {
        const people = r.status === 'pending' && r.category?.onTimeout === 'approve' ? await turnContributors(this.host, r) : undefined;
        if (people && !people.unverified && await this.autoReleases(r, config, people.openIds) && await this.validSession(r, config)) {
          r.decision = { actor: '', name: '到期自动放行', at: Date.now(), approved: true, ...(people.openIds.length ? { contributors: people.openIds } : {}) };
          r.status = 'approved'; r.expiresAt = Date.now() + continuationWindowMs;
          this.host.log.info({ appId: r.appId, taskId: r.taskId, category: r.category!.name }, '类别操作到期无人处理，按规则自动放行');
        } else r.status = 'expired';
      } else if (!await this.validSession(r, config)) r.status = 'ended';
      else if (r.status === 'approved') {
        const awaitingStart = !task || task.status === 'queued';
        // 类别确认只放行一次相同内容，不必像高危续跑那样等后台工作清空、独占会话；会话空闲就接着做。
        const available = r.category ? awaitingStart && await this.sessionIdle(r.sessionId) : awaitingStart && config.riskControlMode === 'enforced'
          && await this.host.runtime.riskContinuationReady?.(r.sessionId, { queued: task?.status === 'queued', expiresAt: r.expiresAt }) === true;
        r.waiting = awaitingStart && !available;
        if (r.category && !awaitingStart) r.status = 'started';
        ready = available && !task;
      } else if (r.recipients.some(user => !user.attempted)) { await this.deliver(r, config); old = JSON.stringify(r); }
      if (old !== JSON.stringify(r)) old = await this.save(r, old);
      if (task?.status === 'queued' && (r.status === 'ended' || r.status === 'expired')) await this.host.runtime.cancelQueued(r.sessionId, task.id, r.actorId);
    }
    if (needsNotice(r)) {
      try {
        const outcome = !r.category ? '管理员拒绝了本次高危操作'
            : r.status === 'rejected' ? `${escapeCardInline(r.decision!.name)} 拒绝了这次「${r.category.name}」操作，没有执行。`
            : r.status === 'superseded' ? `确认规则或确认人变了，这次「${r.category.name}」操作原来的确认作废，没有执行。需要继续时回复一句话，机器人会按现在的规则重新申请。`
            : r.status === 'undeliverable' ? `这次「${r.category.name}」操作的确认卡没能发给任何确认人，没有执行。请让管理员检查确认规则。`
            : r.decision ? `这次「${r.category.name}」操作已批准，但会话一直没有空下来，批准已过期，没有执行。` : `这次「${r.category.name}」操作到期没有人确认，已拒绝，没有执行。`;
        // 私信里不带 Agent 写的说明，里面可能有命令内容。
        const place = { appId: r.appId, chatId: r.event.chatId, chatType: r.event.chatType, openId: r.actorId, senderType: r.event.senderType, sessionId: r.sessionId };
        if (!await this.withhold?.(place, `risk:${r.taskId}:${r.createdAt}:${r.status}`, r.category ? outcome : `${outcome}，没有执行。`)) await this.host.service.replyText({ messageId: larkMessageAnchor(r.event), replyInThread: Boolean(r.event.threadId),
          text: `<at user_id="${r.actorId}"></at> ${outcome}${r.category ? '' : `：${escapeCardInline(r.summary)}`}`, idempotencyKey: `risk-rejected-${r.taskId}${r.category ? `-${r.createdAt}` : ''}` });
        r.notified = true;
      } catch (error) {
        r.rejectionNoticeFailures = (r.rejectionNoticeFailures ?? 0) + 1;
        r.rejectionNoticeAbandoned = r.rejectionNoticeFailures >= maxRejectionNoticeAttempts;
        this.host.log.warn({ error, taskId: r.taskId, attempts: r.rejectionNoticeFailures },
          r.rejectionNoticeAbandoned ? '高危操作拒绝通知已放弃' : '高危操作拒绝通知待重试');
      }
      await this.save(r, old);
    }
    if (ready && Date.now() < r.expiresAt && (r.category ? await this.sessionIdle(r.sessionId)
      : await this.host.runtime.riskContinuationReady?.(r.sessionId, { queued: false, expiresAt: r.expiresAt }) === true)) await this.resume(r, config);
  }
  /**
   * 把一条申请的卡片更新成最新状态。请求飞书时不占申请的锁：更新再慢，也不耽误同一轮的申请、批准和执行；写回结果时才短暂取锁。
   */
  private refreshCards(key: string) {
    return serialByKey(this.locks, `cards:${key}`, async () => {
      const read = async () => { const raw = await this.store.get(key); return raw ? { raw, r: JSON.parse(raw) as RiskApproval } : undefined; };
      const shown = (await read())?.r;
      if (!shown || this.host.stopped) return;
      const rendered = renderedStatus(shown);
      for (const { cardId } of shown.recipients.filter(user => user.cardId && user.rendered !== rendered)) {
        const error = await this.host.service.callOpenApi('/open-apis/im/v1/messages/' + encodeURIComponent(cardId!), { method: 'PATCH', body: { content: JSON.stringify(card(shown)) } }).then(() => undefined, (cause: unknown) => cause ?? new Error('unknown'));
        await serialByKey(this.locks, lockKey(shown), async () => {
          const latest = await read(), user = latest?.r.recipients.find(item => item.cardId === cardId);
          // 期间已经换成新的申请，这张卡随旧申请另行处理。
          if (!latest || !user) return;
          if (error) {
            user.updateFailures = (user.updateFailures ?? 0) + 1;
            const abandoned = isLarkMessageUnupdatable(error) || user.updateFailures >= maxCardUpdateAttempts;
            this.host.log.warn({ error, taskId: shown.taskId, attempts: user.updateFailures }, abandoned ? '管理员审批卡更新已放弃' : '管理员审批卡更新待重试');
            if (!abandoned) { await this.save(latest.r, latest.raw); return; }
          }
          user.rendered = rendered; delete user.updateFailures;
          await this.save(latest.r, latest.raw);
        });
      }
    });
  }
  async reconcile(config: StoredLarkConfig) {
    let pending = 0;
    if (!this.store.list) return 0;
    const each = async (keys: string[], work: (key: string) => Promise<void>) => {
      for (const key of keys) try { await work(key); } catch (error) {
        this.host.log.warn({ error, key, appId: config.appId }, '单条高危审批记录对账失败');
        pending++;
      }
    };
    const rows = new Map((await this.store.list(riskApprovalKey(config.appId, ''))).map(row => [row.key, row.value])), open: string[] = [];
    await each([...rows.keys()], async key => {
      const row = JSON.parse(rows.get(key)!) as RiskApproval;
      if (!isOpen(row)) return;
      await serialByKey(this.locks, lockKey(row), async () => {
        const raw = await this.store.get(key);
        if (raw) await this.advance(JSON.parse(raw) as RiskApproval, config);
      });
      open.push(key);
    });
    // 先推进全部申请，再更新卡片：某张卡更新得慢，不耽误别的申请续跑。
    await each(open, async key => {
      await this.refreshCards(key);
      const raw = await this.store.get(key);
      if (raw && isOpen(JSON.parse(raw) as RiskApproval)) pending++;
    });
    return pending;
  }
}
