import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ConfigRepository } from '@dutydeck/shared';

export const groupToolsSigningSecretConfigKey = 'lark.group_tools.signing_secret';

export class AgentGroupToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AgentGroupToolError';
  }

  response() {
    return { error: { ...this.details, code: this.code, message: this.message } };
  }
}

export class TurnTokens {
  constructor(protected readonly signingSecret = randomBytes(32).toString('base64url')) {}

  private turnDigest(sessionId: string, taskId: string, attemptId: string) {
    return createHmac('sha256', this.signingSecret).update(`dutydeck-final-turn-v1\0${sessionId}\0${taskId}\0${attemptId}`).digest();
  }

  /** 模型要逐字抄写它，所以只取 128 位，抄错的机会更少。 */
  finalTurnToken(sessionId: string, taskId: string, attemptId: string) {
    return this.turnDigest(sessionId, taskId, attemptId).subarray(0, 16).toString('base64url');
  }

  private matchesTurn(sessionId: string, taskId: string, attemptId: string, presented?: string) {
    const actual = Buffer.from(typeof presented === 'string' ? presented : '');
    // 升级时仍在执行的一轮，提示词里还是原来的完整长度。
    return [this.finalTurnToken(sessionId, taskId, attemptId), this.turnDigest(sessionId, taskId, attemptId).toString('base64url')]
      .some(token => actual.length === token.length && timingSafeEqual(actual, Buffer.from(token)));
  }

  assertFinalTurn(sessionId: string, taskId: string, attemptId: string, presented?: string) {
    if (!this.matchesTurn(sessionId, taskId, attemptId, presented)) throw new AgentGroupToolError('FINAL_TURN_EXPIRED', '最终答复凭证不属于当前任务轮次，请使用本轮提供的命令。', 403);
  }

  workbenchTurnToken(sessionId: string, taskId: string, attemptId: string) {
    return this.finalTurnToken(sessionId, taskId, attemptId);
  }

  assertWorkbenchTurn(sessionId: string, taskId: string, attemptId: string | undefined, presented?: string) {
    if (!attemptId || !this.matchesTurn(sessionId, taskId, attemptId, presented)) throw new AgentGroupToolError('WORK_ITEM_TURN_EXPIRED', '工具凭证不属于当前任务尝试：可能抄错了字符，或用了之前某一轮的。凭证没有失效，不要换别的办法，请从本轮消息开头逐字重新复制完整的 agent --turn 命令前缀再试。', 403);
  }
}

export async function loadOrCreateGroupToolsSigningSecret(configs: ConfigRepository) {
  const existing = (await configs.get(groupToolsSigningSecretConfigKey))?.trim();
  if (existing) return existing;
  const created = randomBytes(32).toString('base64url');
  await configs.set(groupToolsSigningSecretConfigKey, created);
  return created;
}
