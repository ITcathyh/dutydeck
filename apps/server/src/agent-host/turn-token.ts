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

  private turnTokens(sessionId: string, taskId: string, attemptId: string) {
    const digest = createHmac('sha256', this.signingSecret).update(`dutydeck-final-turn-v1\0${sessionId}\0${taskId}\0${attemptId}`).digest();
    // 模型要逐字抄写，只取 128 位。以 - 开头时加前缀，避免命令审批把 --turn 的值当成选项。
    const short = digest.subarray(0, 16).toString('base64url');
    // 升级时仍在执行的轮次可能持有原短凭证或完整凭证。
    const tokens = [short, digest.toString('base64url')];
    if (short.startsWith('-')) tokens.unshift(`t${short}`);
    return tokens;
  }

  finalTurnToken(sessionId: string, taskId: string, attemptId: string) {
    return this.turnTokens(sessionId, taskId, attemptId)[0]!;
  }

  private matchesTurn(sessionId: string, taskId: string, attemptId: string, presented?: string) {
    const actual = Buffer.from(typeof presented === 'string' ? presented : '');
    return this.turnTokens(sessionId, taskId, attemptId)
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
