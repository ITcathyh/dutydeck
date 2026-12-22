import { canonicalExecutionJson, RuntimeError, type CredentialRequester, type RepositoryBundle } from '@dutydeck/shared';
import type { TurnAuthority } from '../agent-host/turn-authority.js';
import { isAutomatedRequest } from '../agent-host/automated-request.js';
import { TurnPeople, type RequestAuthorReader, type TurnRequest } from '../agent-host/turn-people.js';

export interface CredentialTurn {
  sessionId: string; runId: string; taskId: string; attemptId: string;
  botAppId: string; chatId: string; chatType: 'group' | 'p2p'; workspaceRoot: string;
  /** 插件绑定按这个群找；不写就是 chatId。待办巡检的私信卡用它沿用巡检所在群的规则。 */
  bindingChatId?: string;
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

export class CredentialTurns {
  private readonly people: TurnPeople;
  constructor(private readonly execution: RepositoryBundle['execution'], private readonly turns: Pick<TurnAuthority, 'resolveChannelTurn'>,
    private readonly runtime: { getActiveTaskContext(id: string): { taskId: string; attemptId?: string; actorId?: string } | undefined },
    readAuthor: RequestAuthorReader) { this.people = new TurnPeople(execution, readAuthor); }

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

  private async requester(turn: CredentialTurn, activeActor?: string): Promise<Omit<CredentialAuthority, 'turn' | 'assertCurrent'>> {
    const { botAppId: appId, sessionId, taskId, attemptId } = turn, scope = { appId, sessionId, taskId, attemptId };
    const { request, taskIds } = await this.people.lineage(scope);
    if (!request) return { refusal: '这一轮没有可核实的请求记录。' };
    const base = await this.origin(turn, request, activeActor);
    // 插话并入后，活动轮次仍挂在原请求人名下，但 Agent 已经可能在替插话的人做事。
    const others = await this.people.contributors(scope, request, taskIds);
    if (!others) return base;
    return { refusal: '这一轮并入了其他人的插话，分不清接下来的操作是谁要求的。请需要操作的人单独发一条新消息。',
      mixed: { ...(base.requester ? { requester: base.requester } : {}), ...(base.automated ? { automated: true } : {}), contributors: others.openIds.map(openId => ({ appId, openId })), unverified: others.unverified } };
  }

  /** 只看最初的请求，不考虑插话。 */
  private async origin(turn: CredentialTurn, request: TurnRequest, activeActor?: string): Promise<Pick<CredentialAuthority, 'requester' | 'refusal' | 'automated'>> {
    if (isAutomatedRequest(request)) return { refusal: '这一轮是定时或自动触发的，没有可核实的请求人。', automated: true };
    const { actor } = request;
    if (actor.kind !== 'channel' || actor.appId !== turn.botAppId || actor.id !== activeActor) return { refusal: '这一轮不是由飞书用户直接发起的，没有可核实的请求人。' };
    const author = await this.people.author(turn.botAppId, request);
    if (!author) return { refusal: '无法确认这一轮的原始消息由请求人本人发出（可能是代发或较早的记录）。' };
    return author.bot ? { refusal: '这一轮由另一个机器人发起，没有可核实的请求人。', automated: true } : { requester: { appId: turn.botAppId, openId: actor.id } };
  }
}
