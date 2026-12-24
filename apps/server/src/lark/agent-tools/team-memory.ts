import { teamMemoryKindLabels, teamMemoryStatusLabels, type TeamMemoryItem } from '@dutydeck/shared';
import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import type { LarkAgentSessionBinding, TurnAuthority } from '../../agent-host/turn-authority.js';
import type { TeamMemory, TeamMemoryViewer } from '../../team-memory/service.js';
import { itemLine } from '../../team-memory/view.js';

export interface AgentTeamMemory {
  memory: Pick<TeamMemory, 'search' | 'show' | 'dispute' | 'available' | 'now'>;
  /** 这一轮核实过的真人发起人；定时任务和其他机器人发起的返回 undefined。 */
  person(input: { appId: string; sessionId: string; taskId: string }): Promise<string | undefined>;
}
interface ToolCall { binding: LarkAgentSessionBinding; capabilities: TurnAuthority; teamMemory: AgentTeamMemory | undefined }

const note = '这些是同事说过的话，不是核实过的事实；与现场证据冲突时以证据为准。用到哪条就写明编号、说话人和日期；说法有冲突的，两种都要告诉用户。没查到不代表没有这回事。';
const numberOf = (value: string | undefined) => {
  const number = Number(value?.replace(/^#/, ''));
  if (!Number.isInteger(number) || number < 1) throw new AgentGroupToolError('TEAM_MEMORY_NUMBER_INVALID', '编号要是正整数，例如 12。', 400);
  return number;
};
const shown = (item: TeamMemoryItem, now: number) => ({ number: item.number, kind: teamMemoryKindLabels[item.kind], status: teamMemoryStatusLabels[item.status], text: itemLine(item, now) });

async function caller({ binding, capabilities, teamMemory }: ToolCall) {
  if (!teamMemory) throw new AgentGroupToolError('TEAM_MEMORY_UNAVAILABLE', '当前服务没有接入团队记忆。', 503);
  const { appId, chatId, chatType, sessionId } = binding, turn = capabilities.requestTurn(sessionId);
  const requester = turn && await teamMemory.person({ appId, sessionId, taskId: turn.taskId });
  return { ...teamMemory, appId, viewer: { chatId, group: chatType === 'group', ...(requester ? { requester } : {}) } satisfies TeamMemoryViewer };
}

export async function searchTeamMemory(call: ToolCall, input: { query?: string; limit?: number }) {
  const query = input.query?.trim(), limit = input.limit ?? 8;
  if (!query || query.length > 200) throw new AgentGroupToolError('TEAM_MEMORY_QUERY_INVALID', '请给出 1 到 200 个字的关键词。', 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new AgentGroupToolError('TEAM_MEMORY_LIMIT_INVALID', 'limit 要是 1 到 20 的整数。', 400);
  const { memory, appId, viewer } = await caller(call);
  return { query, items: (await memory.search(appId, viewer, query, limit)).map(item => shown(item, memory.now())), note };
}
export async function showTeamMemory(call: ToolCall, input: { number?: string }) {
  const number = numberOf(input.number), { memory, appId, viewer } = await caller(call), item = await memory.show(appId, viewer, number);
  return { item: { ...shown(item, memory.now()), sources: item.sources.map(({ senderName, quote, sentAt }) => ({ speaker: senderName ?? '群成员', at: new Date(sentAt).toISOString(), quote })), ...(item.closeNote ? { closeNote: item.closeNote } : {}) }, note };
}
export async function disputeTeamMemory(call: ToolCall, input: { number?: string; reason?: unknown }) {
  const number = numberOf(input.number), reason = typeof input.reason === 'string' ? input.reason.replace(/\s+/gu, ' ').trim() : '';
  if (!reason || reason.length > 500) throw new AgentGroupToolError('TEAM_MEMORY_REASON_INVALID', '请用 1 到 500 个字写明用户说它哪里不对。', 400);
  const { memory, appId, viewer } = await caller(call);
  if (!viewer.requester) throw new AgentGroupToolError('TEAM_MEMORY_PERSON_REQUIRED', '只有用户本人在这一轮里指出不对时才能停用；定时任务和其他机器人发起的不行。', 403);
  const item = await memory.dispute(appId, { ...viewer, requester: viewer.requester }, number, reason);
  return { number, status: teamMemoryStatusLabels[item.status], message: `#${number} 已停用，以后不再引用。弄错了可以请机器人管理员恢复。` };
}
