import { queryOptions } from '@tanstack/react-query';
import { api } from '../api';
import { queryKeys } from './keys';

export const projectMemoriesQuery = () => queryOptions({
  queryKey: queryKeys.projectMemories(),
  queryFn: api.projectMemories
});

export const projectMemoryBindingQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.projectMemoryBinding(sessionId),
  queryFn: () => api.projectMemoryBinding(sessionId)
});

export const managedMemoryQuery = (sessionId: string, projectId: string, query: string, isLark: boolean) => queryOptions({
  queryKey: queryKeys.managedMemory(sessionId, projectId, query),
  queryFn: () => isLark ? api.memoryPool(sessionId, query) : api.projectMemory(projectId, query)
});

export const sessionMemoryQuery = (sessionId: string) => queryOptions({
  queryKey: queryKeys.sessionMemory(sessionId),
  queryFn: () => api.sessionMemory(sessionId),
  refetchInterval: 5_000
});
