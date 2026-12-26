export class LarkServiceError extends Error {
  constructor(public readonly code: string, message: string, public readonly statusCode = 400, public readonly details?: Record<string, unknown>) {
    super(message); this.name = 'LarkServiceError';
  }
  /** 飞书业务码；没有或不是数字时为 NaN，与 Number(details.upstreamCode) 同义。 */
  get upstreamCode(): number { return Number(this.details?.upstreamCode); }
}

/** 飞书给出业务码就是明确拒收；没有业务码（超时、断线）或服务端出错时可能已经送达。 */
export const isLarkSendRejected = (error: unknown) => error instanceof LarkServiceError
  && (Number.isFinite(error.upstreamCode) && !(Number(error.details?.upstreamHttpStatus) >= 500) || error.code === 'LARK_CARD_BUDGET_EXCEEDED');
