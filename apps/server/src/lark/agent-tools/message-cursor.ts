import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import type { LarkChatMessage } from '../api/client.js';

export class GroupMessageCursor {
  private constructor(readonly createTime: number, readonly messageId: string) {}

  static parse(value?: string) {
    if (!value) return undefined;
    try {
      const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { v?: number; t?: number; id?: string };
      if (decoded.v !== 1 || !Number.isFinite(decoded.t) || decoded.t! < 0 || typeof decoded.id !== 'string') throw new Error('invalid cursor');
      return new GroupMessageCursor(decoded.t!, decoded.id);
    } catch {
      throw new AgentGroupToolError('INVALID_GROUP_CURSOR', 'after 必须使用 messages 或 wait 返回的 cursor。', 400);
    }
  }

  static fromMessage(message: Pick<LarkChatMessage, 'createTime' | 'messageId'>) {
    return new GroupMessageCursor(Number(message.createTime) || 0, message.messageId);
  }

  static at(createTime: number) {
    return new GroupMessageCursor(createTime, '');
  }

  includes(message: LarkChatMessage) {
    const time = Number(message.createTime) || 0;
    return time > this.createTime || (time === this.createTime && message.messageId > this.messageId);
  }

  encode() {
    return Buffer.from(JSON.stringify({ v: 1, t: this.createTime, id: this.messageId })).toString('base64url');
  }
}
