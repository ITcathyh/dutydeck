import type { NodeDispatch, NodeDispatchInput, NodeLinkStatus, NodeSummary } from '@dutydeck/shared';
import { json } from './client';

export type NodesOverview = { nodes: NodeSummary[]; dispatches: NodeDispatch[]; link: NodeLinkStatus };

const headers = { 'content-type': 'application/json' };
/** 机器登记在主服务上：不论当前正在看哪台机器，这些请求都发给主服务。 */
export const nodesApi = {
  overview: () => json<NodesOverview>('/api/nodes', { cache: 'no-store' }, null),
  createJoinCode: (name?: string) => json<{ code: string; expiresAt: string }>('/api/nodes/join-codes', { method: 'POST', headers, body: JSON.stringify(name ? { name } : {}) }, null),
  rename: (id: string, name: string) => json<NodeSummary>(`/api/nodes/${encodeURIComponent(id)}`, { method: 'PATCH', headers, body: JSON.stringify({ name }) }, null),
  remove: (id: string) => json<{ removed: true }>(`/api/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' }, null),
  dispatch: (nodeId: string, input: NodeDispatchInput, waitForNode: boolean) => json<NodeDispatch>(`/api/nodes/${encodeURIComponent(nodeId)}/dispatches`, { method: 'POST', headers, body: JSON.stringify({ ...input, waitForNode }) }, null),
  cancelDispatch: (id: string) => json<NodeDispatch>(`/api/nodes/dispatches/${encodeURIComponent(id)}`, { method: 'DELETE' }, null)
};
