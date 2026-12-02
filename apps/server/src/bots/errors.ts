export class LarkServiceError extends Error {
  constructor(public readonly code: string, message: string, public readonly statusCode = 400, public readonly details?: Record<string, unknown>) {
    super(message); this.name = 'LarkServiceError';
  }
  /** 飞书业务码；没有或不是数字时为 NaN，与 Number(details.upstreamCode) 同义。 */
  get upstreamCode(): number { return Number(this.details?.upstreamCode); }
}
