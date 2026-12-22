import { onlineManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import App from '../app/App';
import { SessionDeliveryPanel } from '../inspector/SessionDeliveryPanel';
import { SessionInsightPanel } from '../insight/SessionInsightPanel';
import type { Session } from '../api';
import { queryKeys, sessionUsageQuery } from './index';

const session: Session = { id: 's1', agentId: 'a', cwd: '/workspace', state: 'idle', runId: 'r1', createdAt: '', updatedAt: '' };
let client: QueryClient;

beforeEach(() => {
  client = new QueryClient();
  onlineManager.setOnline(false);
});

afterEach(() => {
  cleanup();
  client.clear();
  onlineManager.setOnline(true);
});

it('uses foreground polling and reports read failures on both session lists', () => {
  render(<QueryClientProvider client={client}>
    <App/>
    <SessionInsightPanel sessionId={session.id} onCompareSessionChange={() => {}} onClose={() => {}}/>
  </QueryClientProvider>);
  for (const queryKey of [['sessions'], ['sessions', null]]) {
    const query = client.getQueryCache().find({ queryKey, exact: true });
    expect.soft(query?.options).toMatchObject({ retry: false, refetchInterval: 15_000, refetchIntervalInBackground: false });
  }
  expect(client.getQueryCache().find({ queryKey: ['tasks', undefined], exact: true })?.options.retry).toBe(false);
});

it('shares the workbench usage query while keeping its foreground refresh rate', () => {
  function WorkbenchUsage() { useQuery(sessionUsageQuery(session.id)); return null; }
  render(<QueryClientProvider client={client}>
    <WorkbenchUsage/>
    <SessionDeliveryPanel session={session} tasks={[]} onClose={() => {}}/>
  </QueryClientProvider>);
  const query = client.getQueryCache().find({ queryKey: queryKeys.sessionUsage(session.id), exact: true });
  expect(query?.getObserversCount()).toBe(2);
  expect(query?.options)
    .toMatchObject({ retry: false, refetchInterval: 15_000, refetchIntervalInBackground: false });
});
