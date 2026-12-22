// 一轮任务是应谁的要求做的：最初的请求人，加上中途插话补充的人。只读本地账本和收件记录，不访问飞书。
import { canonicalExecutionJson, type RepositoryBundle } from '@dutydeck/shared';
import { isAutomatedRequest } from './automated-request.js';

export type TurnRequest = NonNullable<NonNullable<ReturnType<RepositoryBundle['execution']['getAcceptedTask']>>['request']>;
/** 渠道侧给出一条原始消息的作者；代发的、原文出自别人的返回 undefined。continues 是审批通过后续跑所接续的任务。 */
type RequestAuthor = { openId: string; bot: boolean; continues?: string };
export type RequestAuthorReader = (appId: string, messageId: string) => Promise<RequestAuthor | undefined>;
export interface TurnScope { appId: string; sessionId: string; taskId: string; /** 只算并入这一次执行的插话；不写就算上这个任务的每一次执行。 */ attemptId?: string }
export interface TurnContributors { openIds: string[]; /** 有补充者核实不了是真人本人。 */ unverified: boolean }
interface Lineage { request?: TurnRequest; taskIds: Set<string> }

export class TurnPeople {
  constructor(private readonly execution: Pick<RepositoryBundle['execution'], 'getAcceptedTask' | 'getSessionExecutions'>, private readonly readAuthor: RequestAuthorReader) {}

  /** 原始请求和它的真人或机器人发送者；只认渠道消息直接派发的请求，键的格式见 lark/coordinator/turn-request.ts。 */
  async author(appId: string, request?: TurnRequest): Promise<RequestAuthor | undefined> {
    if (!request || isAutomatedRequest(request) || request.actor.kind !== 'channel' || request.actor.appId !== appId) return undefined;
    const prefix = `lark:${appId}:`;
    const messageId = request.namespace === 'runtime' && request.key.startsWith(prefix) ? /^(.+):\d+$/.exec(request.key.slice(prefix.length))?.[1] : undefined;
    const author = messageId ? await this.readAuthor(appId, messageId) : undefined;
    return author?.openId === request.actor.id ? author : undefined;
  }

  /**
   * 审批通过后的续跑由宿主提交，不是谁新发的消息：沿着它回到最初那条请求，请求人和插话的人都在那里核实，
   * 免得一次批准把核实不了的人变成核实过的，或漏掉当时插话的人。返回最初的请求和途经的任务。
   */
  async lineage(scope: TurnScope): Promise<Lineage> {
    const taskIds = new Set([scope.taskId]);
    let current = this.execution.getAcceptedTask(scope.taskId)?.request;
    for (;;) {
      const previous: string | undefined = (await this.author(scope.appId, current))?.continues;
      if (!previous) return { request: current, taskIds };
      const task: ReturnType<RepositoryBundle['execution']['getAcceptedTask']> = taskIds.has(previous) ? undefined : this.execution.getAcceptedTask(previous);
      if (task?.task.sessionId !== scope.sessionId) return { taskIds };
      taskIds.add(previous); current = task.request;
    }
  }

  /** 并入这一轮（续跑时包括它接续的那几轮）的、不是原请求人发出的插话。投递结果未知也按已送达处理。 */
  private interjections({ sessionId, taskId, attemptId }: TurnScope, taskIds: Set<string>, actor: TurnRequest['actor']): Array<TurnRequest | undefined> {
    return this.execution.getSessionExecutions(sessionId).filter(({ steering }) => steering && steering.state !== 'not_delivered' && taskIds.has(steering.target.taskId)
      && (!attemptId || steering.target.taskId !== taskId || steering.target.attemptId === attemptId))
      .map(({ steering }) => this.execution.getAcceptedTask(steering!.taskId)?.request)
      .filter(request => canonicalExecutionJson(request?.actor ?? null) !== canonicalExecutionJson(actor));
  }

  /** 中途补充的人；没有插话时返回 undefined。 */
  async contributors(scope: TurnScope, request: TurnRequest, taskIds: Set<string>): Promise<TurnContributors | undefined> {
    for (;;) {
      const others = this.interjections(scope, taskIds, request.actor);
      if (!others.length) return undefined;
      const openIds = new Set<string>();
      let unverified = false;
      for (const other of others) {
        const author = await this.author(scope.appId, other);
        if (author && !author.bot && !author.continues) openIds.add(author.openId);
        else unverified = true;
      }
      // 核实期间又有新的插话并入时重新来过，返回前不会漏掉。
      if (this.interjections(scope, taskIds, request.actor).length === others.length) return { openIds: [...openIds], unverified };
    }
  }

  /** 从任务编号一步查到中途补充的人；找不到请求记录时按核实不了处理。 */
  async contributorsOf(scope: TurnScope): Promise<TurnContributors> {
    const { request, taskIds } = await this.lineage(scope);
    return request ? await this.contributors(scope, request, taskIds) ?? { openIds: [], unverified: false } : { openIds: [], unverified: true };
  }
}
