import { historyDetailQuery, queryKeys } from '../queries';
import { useEffect } from 'react';
import { notifyManager, onlineManager, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { HistoryTurnSummary } from '../api';

const pendingReleases = new WeakSet<QueryClient>();

function scheduleRelease(client: QueryClient) {
  if (pendingReleases.has(client)) return;
  pendingReleases.add(client);
  const release = () => {
    pendingReleases.delete(client);
    const cache = client.getQueryCache();
    notifyManager.batch(() => {
      for (const detail of cache.findAll({ queryKey: queryKeys.allHistoryDetails() })) {
        if (detail.getObserversCount() === 0) cache.remove(detail);
      }
    });
  };
  // A viewport change mounts and unmounts many readers together. Wait for all
  // their observers to switch before scanning the cache once.
  queueMicrotask(() => {
    if (onlineManager.isOnline()) { release(); return; }
    const unsubscribe = onlineManager.subscribe(online => {
      if (!online) return;
      unsubscribe();
      release();
    });
  });
}

/** Only completed, server-backed turn details use this cache; live events keep their own lifetime. */
export function useHistoryDetail(sessionId: string, summary: HistoryTurnSummary | undefined, enabled: boolean) {
  const client = useQueryClient();
  const reading = enabled && Boolean(summary);
  const first = summary?.firstSequence, last = summary?.lastSequence;
  const query = useQuery(historyDetailQuery(sessionId, summary, reading));

  useEffect(() => {
    scheduleRelease(client);
    return () => scheduleRelease(client);
  }, [client, reading, sessionId, first, last]);

  return { ...query, data: reading ? query.data : undefined };
}
