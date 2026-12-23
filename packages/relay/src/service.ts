import { relayMessageMaxLength, RelayError, type RelayAskChoice, type RelayAskQuestion, type RelayEventPublisher } from './types.js';
import { RelayAskBroker, type RelayAskContext, type RelayAskOutcome } from './ask-broker.js';
import { RelayCapabilityRegistry, relayBearerToken } from './capability.js';

export { relayMessageMaxLength };

export interface RelaySendInput { text?: string }
export interface RelayAskInput { requestId?: string; question?: string; questionBody?: string; diff?: string; supersedes?: string; timeoutMs?: number; choices?: RelayAskChoice[]; multiple?: boolean; questions?: RelayAskQuestion[] }
export interface RelayAnswerInput { answer?: string; handledBy?: string }

function requireAskInput(input: unknown): asserts input is RelayAskInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RelayError('RELAY_INVALID_ASK', '提问请求必须是对象。', 400);
  }
  const fields = ['requestId', 'question', 'questionBody', 'diff', 'supersedes', 'timeoutMs', 'choices', 'multiple', 'questions'];
  if (Object.keys(input).some(key => !fields.includes(key))) {
    throw new RelayError('RELAY_INVALID_ASK', '提问请求仅支持 requestId、question、questionBody、diff、supersedes、timeoutMs、choices、multiple、questions。', 400);
  }
  const record = input as Record<string, unknown>;
  if (record.question !== undefined && typeof record.question !== 'string') {
    throw new RelayError('RELAY_QUESTION_REQUIRED', '提问内容必须是字符串。', 400);
  }
  if (record.questionBody !== undefined && typeof record.questionBody !== 'string') throw new RelayError('RELAY_QUESTION_REQUIRED', '问题正文必须是字符串。', 400);
  if (record.timeoutMs !== undefined && typeof record.timeoutMs !== 'number') {
    throw new RelayError('RELAY_INVALID_TIMEOUT', '超时必须是整数毫秒。', 400);
  }
  if (record.multiple !== undefined && typeof record.multiple !== 'boolean') {
    throw new RelayError('RELAY_INVALID_MULTIPLE', 'multiple 必须是布尔值。', 400);
  }
}

function requireText(value: string | undefined, code: string, label: string) {
  const text = value?.trim();
  if (!text) throw new RelayError(code, `${label}不能为空。`, 400);
  if (text.length > relayMessageMaxLength) {
    throw new RelayError(code, `${label}超过 ${relayMessageMaxLength} 字符上限。`, 413);
  }
  return text;
}

/**
 * 回传通道服务层。路由层只负责取 token / 解 body，语义全在这里，
 * 便于不经 HTTP 直接单测。
 */
export class RelayService {
  constructor(
    private readonly capabilities: RelayCapabilityRegistry,
    private readonly publisher: RelayEventPublisher,
    private readonly broker: RelayAskBroker
  ) {}

  /** 非阻塞推送：消息进事件流，立刻返回 */
  async send(authorization: string | undefined, sessionId: string | undefined, input: RelaySendInput) {
    const capability = await this.capabilities.resolve(relayBearerToken(authorization), sessionId);
    const text = requireText(input.text, 'RELAY_MESSAGE_REQUIRED', '回传内容');
    await this.publisher.publish(capability.sessionId, { kind: 'send', text });
    return { ok: true as const, sessionId: capability.sessionId, delivered: true as const };
  }

  /** 阻塞提问：Promise 直到被回答/超时/取消才 resolve（HTTP 响应因此被扣住） */
  async ask(authorization: string | undefined, sessionId: string | undefined, input: unknown, context: RelayAskContext = {}): Promise<RelayAskOutcome> {
    const capability = await this.capabilities.resolve(relayBearerToken(authorization), sessionId);
    requireAskInput(input);
    const question = requireText(input.question, 'RELAY_QUESTION_REQUIRED', '提问内容');
    return this.broker.register({
      sessionId: capability.sessionId, question, timeoutMs: input.timeoutMs,
      ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
      ...(input.diff === undefined ? {} : { diff: input.diff }),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.questionBody === undefined ? {} : { questionBody: requireText(input.questionBody, 'RELAY_QUESTION_REQUIRED', '问题正文') }),
      // 不能用 truthy：choices:null 必须进 broker 的校验抛 400，而不是被静默当成普通提问登记。
      ...(input.choices !== undefined ? { choices: input.choices } : {}),
      ...(input.multiple === true ? { multiple: true } : {}),
      ...(input.questions !== undefined ? { questions: input.questions } : {})
    }, context);
  }

  /** 同步验签，供路由在首次 await 前绑定任务和终态监听；存活校验仍走 resolveSession。 */
  verifySession(authorization: string | undefined, sessionId?: string) {
    return this.capabilities.verify(relayBearerToken(authorization), sessionId);
  }

  /** 从 token 反解会话 id，并校验会话仍可接收消息 */
  resolveSession(authorization: string | undefined, sessionId?: string) {
    return this.capabilities.resolve(relayBearerToken(authorization), sessionId);
  }

  /**
   * 用户回答。**不需要会话 token**——回答来自 Web/IM 侧的人类用户，
   * 走的是 app.ts 的常规访问认证（远程访问要 access token，loopback 豁免），
   * 与「CLI 子进程持会话凭证」是两套身份，不要混用。
   */
  answer(sessionId: string, askId: string, input: RelayAnswerInput, beforeClaim?: () => Promise<void>) {
    const answer = requireText(input.answer, 'RELAY_ANSWER_REQUIRED', '回答内容');
    return this.broker.answer(askId, answer, { sessionId, beforeClaim, handledBy: input.handledBy });
  }

  async listPending(sessionId: string) {
    await this.broker.refreshPending(sessionId);
    return { asks: this.broker.listPending(sessionId).filter(record => !record.diff) };
  }
}
