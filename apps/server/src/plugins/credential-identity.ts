import { canonicalExecutionJson, RuntimeError, type CredentialRequester, type RepositoryBundle } from '@dutydeck/shared';
import type { TurnAuthority } from '../agent-host/turn-authority.js';
import { isAutomatedRequest } from '../agent-host/automated-request.js';

export interface CredentialTurn {
  sessionId: string; runId: string; taskId: string; attemptId: string;
  botAppId: string; chatId: string; chatType: 'group' | 'p2p'; workspaceRoot: string;
}
export interface CredentialAuthority {
  turn: CredentialTurn;
  /** 本轮原始消息的真人发送者；核实不了时没有，refusal 说明原因。 */
  requester?: CredentialRequester;
  refusal?: string;
  /** 确认是定时、自动续作或另一个机器人发起的，而不是核实失败。 */
  automated?: boolean;
  /**
   * 并入了别人的插话。请求人本人的身份因此不能用（requester 为空）；身份固定为机器主人时，
   * 用这里的原请求人和中途补充的人判断能不能执行。
   */
  mixed?: { requester?: CredentialRequester; automated?: boolean; contributors: CredentialRequester[]; /** 有补充者核实不了是真人。 */ unverified: boolean };
  /** 这一轮、它的请求人或并入的插话有任何变化时抛错。 */
  assertCurrent(): Promise<void>;
}
type TaskRequest = NonNullable<NonNullable<ReturnType<RepositoryBundle['execution']['getAcceptedTask']>>['request']>;
/** 渠道侧给出一条原始消息的作者；代发的、原文出自别人的返回 undefined。continues 是审批通过后续跑所接续的任务。 */
type RequestAuthor = { openId: string; bot: boolean; continues?: string };
export type RequestAuthorReader = (appId: string, messageId: string) => Promise<RequestAuthor | undefined>;

export class CredentialTurns {
  constructor(private readonly execution: RepositoryBundle['execution'], private readonly turns: Pick<TurnAuthority, 'resolveChannelTurn'>,
    private readonly runtime: { getActiveTaskContext(id: string): { taskId: string; attemptId?: string; actorId?: string } | undefined },
    private readonly readAuthor: RequestAuthorReader) {}

  async resolve(token?: string, presented?: string): Promise<CredentialAuthority> {
    const read = async () => {
      const active = await this.turns.resolveChannelTurn(token, presented, id => this.runtime.getActiveTaskContext(id));
      const { session, channel, taskId, attemptId } = active;
      const task = this.execution.getAcceptedTask(taskId)?.task;
      const attempt = this.execution.getAttempt({ sessionId: session.id, runId: session.runId, taskId, attemptId });
      if (task?.status !== 'running' || task.currentAttemptId !== attemptId || !attempt || attempt.outcome || attempt.state === 'reconcile_required') {
        throw new RuntimeError('CREDENTIAL_TURN_EXPIRED', '这一轮已经结束，不能再取外部凭据。', 403);
      }
      if (session.state === 'interrupting') throw new RuntimeError('CREDENTIAL_TURN_STOPPED', '这一轮正在停止，不能再取外部凭据。', 403);
      const turn: CredentialTurn = { sessionId: session.id, runId: session.runId, taskId, attemptId, botAppId: channel.appId, chatId: channel.chatId,
        chatType: channel.chatType, workspaceRoot: session.workspaceSourceCwd ?? session.cwd };
      return { turn, ...await this.requester(turn, active.actorId) };
    };
    const current = await read();
    const snapshot = canonicalExecutionJson(current);
    return { ...current, assertCurrent: async () => {
      if (canonicalExecutionJson(await read()) !== snapshot) throw new RuntimeError('CREDENTIAL_TURN_EXPIRED', '这一轮的请求人发生了变化，请重新执行命令。', 403);
    } };
  }

  /** 原始请求和它的真人或机器人发送者；只认渠道消息直接派发的请求，键的格式见 lark/coordinator/turn-request.ts。 */
  private async author(appId: string, request?: TaskRequest): Promise<RequestAuthor | undefined> {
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
  private async lineage(turn: CredentialTurn, request: TaskRequest): Promise<{ request?: TaskRequest; taskIds: Set<string> }> {
    const taskIds = new Set([turn.taskId]);
    let current: TaskRequest | undefined = request;
    for (;;) {
      const previous: string | undefined = (await this.author(turn.botAppId, current))?.continues;
      if (!previous) return { request: current, taskIds };
      const task: ReturnType<RepositoryBundle['execution']['getAcceptedTask']> = taskIds.has(previous) ? undefined : this.execution.getAcceptedTask(previous);
      if (task?.task.sessionId !== turn.sessionId) return { taskIds };
      taskIds.add(previous); current = task.request;
    }
  }

  /** 并入这一轮（续跑时包括它接续的那几轮）的、不是原请求人发出的插话。投递结果未知也按已送达处理。 */
  private interjections(turn: CredentialTurn, taskIds: Set<string>, actor: TaskRequest['actor']): Array<TaskRequest | undefined> {
    return this.execution.getSessionExecutions(turn.sessionId).filter(({ steering }) => steering && steering.state !== 'not_delivered'
      && (steering.target.attemptId === turn.attemptId || steering.target.taskId !== turn.taskId && taskIds.has(steering.target.taskId)))
      .map(({ steering }) => this.execution.getAcceptedTask(steering!.taskId)?.request)
      .filter(request => canonicalExecutionJson(request?.actor ?? null) !== canonicalExecutionJson(actor));
  }

  private async requester(turn: CredentialTurn, activeActor?: string): Promise<Omit<CredentialAuthority, 'turn' | 'assertCurrent'>> {
    const accepted = this.execution.getAcceptedTask(turn.taskId)?.request;
    const { request, taskIds } = accepted ? await this.lineage(turn, accepted) : { request: undefined, taskIds: new Set<string>() };
    if (!request) return { refusal: '这一轮没有可核实的请求记录。' };
    const base = await this.origin(turn, request, activeActor);
    // 插话并入后，活动轮次仍挂在原请求人名下，但 Agent 已经可能在替插话的人做事。
    const others = this.interjections(turn, taskIds, request.actor);
    if (!others.length) return base;
    const contributors = new Map<string, CredentialRequester>();
    let unverified = false;
    for (const other of others) {
      const author = await this.author(turn.botAppId, other);
      if (author && !author.bot && !author.continues) contributors.set(author.openId, { appId: turn.botAppId, openId: author.openId });
      else unverified = true;
    }
    // 核实期间又有新的插话并入时重新来过，返回前不会漏掉。
    if (this.interjections(turn, taskIds, request.actor).length !== others.length) return this.requester(turn, activeActor);
    return { refusal: '这一轮并入了其他人的插话，分不清接下来的操作是谁要求的。请需要操作的人单独发一条新消息。',
      mixed: { ...(base.requester ? { requester: base.requester } : {}), ...(base.automated ? { automated: true } : {}), contributors: [...contributors.values()], unverified } };
  }

  /** 只看最初的请求，不考虑插话。 */
  private async origin(turn: CredentialTurn, request: TaskRequest, activeActor?: string): Promise<Pick<CredentialAuthority, 'requester' | 'refusal' | 'automated'>> {
    if (isAutomatedRequest(request)) return { refusal: '这一轮是定时或自动触发的，没有可核实的请求人。', automated: true };
    const { actor } = request;
    if (actor.kind !== 'channel' || actor.appId !== turn.botAppId || actor.id !== activeActor) return { refusal: '这一轮不是由飞书用户直接发起的，没有可核实的请求人。' };
    const author = await this.author(turn.botAppId, request);
    if (!author) return { refusal: '无法确认这一轮的原始消息由请求人本人发出（可能是代发或较早的记录）。' };
    return author.bot ? { refusal: '这一轮由另一个机器人发起，没有可核实的请求人。', automated: true } : { requester: { appId: turn.botAppId, openId: actor.id } };
  }
}
