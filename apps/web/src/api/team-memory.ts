import type { TeamMemoryBackfill, TeamMemoryKind, TeamMemoryList, TeamMemoryOrganizeStart, TeamMemoryOverview, TeamMemoryStatus, TeamMemoryView } from '@dutydeck/shared';
import { json, send } from './client';

export type TeamMemoryFilters = { statuses?: readonly TeamMemoryStatus[]; kind?: TeamMemoryKind; q?: string; limit?: number; offset?: number };
export type TeamMemoryItemAction = 'confirm' | 'reject' | 'end' | 'drop' | 'delete';

type ItemResult = { item: TeamMemoryView };
const base = (appId: string) => `/api/lark/bots/${encodeURIComponent(appId)}/team-memory`;

export const teamMemoryRequests = {
  teamMemory: (appId: string, { statuses, kind, q, limit, offset }: TeamMemoryFilters) => {
    const query = new URLSearchParams();
    if (statuses?.length) query.set('status', statuses.join(','));
    if (kind) query.set('kind', kind);
    if (q) query.set('q', q);
    if (limit) query.set('limit', String(limit));
    if (offset) query.set('offset', String(offset));
    return json<TeamMemoryList>(`${base(appId)}?${query.toString()}`, { cache: 'no-store' });
  },
  teamMemoryStatus: (appId: string) => json<TeamMemoryOverview>(`${base(appId)}-status`, { cache: 'no-store' }),
  teamMemoryItem: (appId: string, number: number) => json<ItemResult>(`${base(appId)}/${number}`, { cache: 'no-store' }),
  // 每个动作写成一条完整路径，接口契约测试才能逐条核对。
  actTeamMemory: (appId: string, number: number, action: TeamMemoryItemAction, expectedRevision: number) => {
    const one = () => `${base(appId)}/${number}`;
    const body = { expectedRevision };
    switch (action) {
      case 'confirm': return send<ItemResult>('POST', `${one()}/confirm`, body);
      case 'reject': return send<ItemResult>('POST', `${one()}/reject`, body);
      case 'end': return send<ItemResult>('POST', `${one()}/end`, body);
      case 'drop': return send<ItemResult>('POST', `${one()}/drop`, body);
      case 'delete': return send<ItemResult>('DELETE', one(), body);
    }
  },
  organizeTeamMemory: (appId: string) => json<TeamMemoryOrganizeStart>(`${base(appId)}/organize`, { method: 'POST' }),
  backfillTeamMemory: (appId: string, body: { days: number; dryRun: boolean }) => send<TeamMemoryBackfill>('POST', `${base(appId)}/backfill`, body)
};
